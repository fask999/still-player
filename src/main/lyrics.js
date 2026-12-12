'use strict';

// Original implementation. These parsers do not load ESLyric scripts or native decoders.
const fs = require('node:fs/promises');
const { constants: FS } = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { version: productVersion } = require('../../package.json');
const { createBoundedSerialFetch } = require('./bounded-serial-fetch');
const { sourceUrl: qqSourceUrl, validRecord: validQqRecord, SOURCE: QQ_SOURCE } = require('./qq-lyrics');
const { createEmbeddedLyricsReader } = require('./embedded-lyrics');
const { createMediaFileReader } = require('./media-file-safety');

const supportedFormats = Object.freeze(['lrc', 'yrc', 'qrc', 'txt', 'json', 'srt']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RETRY_AFTER_MS = 30 * 60 * 1000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TIMELINE_MS = 24 * 60 * 60 * 1000;
const TRANSLATION_TOLERANCE_MS = 50;
const NO_MATCH_TTL_MS = 15000;
const SUCCESS = new Set(['ready', 'plain', 'instrumental']);
const LRCLIB_URL = 'https://lrclib.net/api';
const USER_AGENT = `STILL/${productVersion} (desktop music player; read-only public lyrics client)`;

class LyricsError extends Error {
  constructor(message, status = 'parse-error', code = 'INVALID_LYRICS') {
    super(message);
    this.name = 'LyricsError';
    this.status = status;
    this.code = code;
  }
}

function clone(value) { return structuredClone(value); }
function fail(message) { throw new LyricsError(message); }
function ms(value, name = '时间戳') {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0 || number > MAX_TIMELINE_MS) fail(`${name}无效。`);
  return number;
}
function textInput(input) {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) input = decodeLyricBuffer(input);
  if (typeof input !== 'string') fail('歌词内容必须是文本。');
  if (Buffer.byteLength(input, 'utf8') > MAX_FILE_BYTES) fail('歌词文件超过 2 MiB 上限。');
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) fail('歌词文件为空。');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) fail('文件包含二进制数据；加密 QRC 需要先导出为明文。');
  if (/<(?:!doctype\s+html|html\b|body\b)/i.test(text)) fail('收到的是 HTML 页面，无法作为歌词解析。');
  return text;
}

function decodeLyricBuffer(input) {
  const buffer = Buffer.from(input);
  if (buffer.length > MAX_FILE_BYTES) fail('歌词文件超过 2 MiB 上限。');
  if (buffer[0] === 0xFF && buffer[1] === 0xFE) return new TextDecoder('utf-16le', { fatal: true }).decode(buffer.subarray(2));
  if (buffer[0] === 0xFE && buffer[1] === 0xFF) return new TextDecoder('utf-16be', { fatal: true }).decode(buffer.subarray(2));
  // Encrypted QRC containers are not text and must never become an apparent plain lyric.
  if (buffer.includes(0)) fail('文件包含二进制数据；不支持直接解密 QRC。');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch {
    try { return new TextDecoder('gb18030', { fatal: true }).decode(buffer); }
    catch { fail('歌词编码无效。请导出为 UTF-8、UTF-16 或 GB18030 文本。'); }
  }
}

function timestamp(value) {
  const match = /^(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(value);
  if (!match || Number(match[3]) >= 60 || (match[1] && Number(match[2]) >= 60)) fail(`无效歌词时间戳：${value}`);
  return ms(Number(match[1] || 0) * 3600000 + Number(match[2]) * 60000 + Number(match[3]) * 1000 + Number((match[4] || '').padEnd(3, '0')));
}

function metadataLine(line, metadata) {
  const match = /^\[([a-zA-Z][\w-]*):([^\]]*)\]\s*$/.exec(line);
  if (!match) return false;
  const key = match[1].toLowerCase();
  metadata[key] = match[2].trim();
  if (key === 'offset' || key === 'manualoffset') {
    if (!/^[+-]?\d+$/.test(metadata[key]) || Math.abs(Number(metadata[key])) > MAX_TIMELINE_MS) fail('文件内 offset 无效。');
    metadata.offsetMs = Number(metadata[key]);
  }
  return true;
}

// Preserve distinct starts for translation matching even when playback clamps them to zero.
const unclampedLineStarts = new WeakMap();

function finishTimed(lines, format, metadata = {}, durationMs) {
  lines.sort((a, b) => a.startMs - b.startMs);
  if (!lines.some(line => line.text.trim())) fail('未找到有效的歌词正文。');
  const embeddedOffsetMs = metadata.offsetMs || 0;
  const toPlayback = time => Math.max(0, time - embeddedOffsetMs);
  const lastDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : undefined;
  const nextStarts = new Array(lines.length);
  let nextDistinct;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (index < lines.length - 1 && lines[index + 1].startMs > lines[index].startMs) nextDistinct = lines[index + 1].startMs;
    nextStarts[index] = nextDistinct;
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.words?.some(word => word.endMs < word.startMs)) fail('逐词时间戳顺序无效。');
    const fileEnd = line.endMs ?? nextStarts[index];
    // Track duration is already on the playback timeline.
    let end = fileEnd === undefined ? lastDuration : toPlayback(fileEnd);
    if (end === undefined && line.words?.length) {
      const wordEnd = line.words.reduce((latest, word) => Math.max(latest, word.endMs ?? word.startMs), 0);
      end = toPlayback(wordEnd);
    }
    if (line.startMs < embeddedOffsetMs) unclampedLineStarts.set(line, line.startMs - embeddedOffsetMs);
    line.startMs = toPlayback(line.startMs);
    if (end !== undefined && end >= line.startMs) line.endMs = end;
    if (line.words) {
      for (let wordIndex = 0; wordIndex < line.words.length; wordIndex += 1) {
        const word = line.words[wordIndex], nextWord = line.words[wordIndex + 1];
        word.startMs = toPlayback(word.startMs);
        word.endMs = word.endMs === undefined
          ? Math.max(word.startMs, nextWord ? toPlayback(nextWord.startMs) : line.endMs ?? word.startMs)
          : toPlayback(word.endMs);
      }
    }
  }
  const wordCount = lines.reduce((count, line) => count + (line.words?.length || 0), 0);
  return {
    status: 'ready', kind: wordCount ? 'word' : 'line', lines, format, metadata, embeddedOffsetMs,
    timingEvidence: { format, lineTimestamps: lines.length, wordTimestamps: wordCount, wordTiming: wordCount ? 'source-timestamps' : 'none' },
  };
}

function parseLrc(input, options = {}) {
  const text = textInput(input);
  const metadata = Object.create(null);
  const lines = [];
  const plainLines = [];
  let malformed = false;
  for (const raw of text.split('\n')) {
    const rawLine = raw.trim();
    if (!rawLine || metadataLine(rawLine, metadata)) continue;
    const stampMatches = [...rawLine.matchAll(/\[([^\]]+)\]/g)];
    let prefixEnd = 0;
    const starts = [];
    for (const match of stampMatches) {
      if (match.index !== prefixEnd) break;
      if (!/^\d+:/.test(match[1])) break;
      try { starts.push(timestamp(match[1])); }
      catch { malformed = true; }
      prefixEnd = match.index + match[0].length;
    }
    if (!starts.length) {
      if (/^\[\d/.test(rawLine) || /<\d+:/.test(rawLine)) malformed = true;
      else plainLines.push(raw);
      continue;
    }
    const body = rawLine.slice(prefixEnd);
    const tags = [...body.matchAll(/<([^>]+)>/g)].filter(match => /^\d+:/.test(match[1]));
    const words = [];
    let bodyText = body;
    if (tags.length) {
      let previous = -1;
      for (let index = 0; index < tags.length; index += 1) {
        const tag = tags[index];
        const startMs = timestamp(tag[1]);
        if (startMs < previous || startMs < starts[0]) fail('增强 LRC 的词时间戳逆序或早于行时间戳。');
        previous = startMs;
        const next = tags[index + 1];
        const fragment = body.slice(tag.index + tag[0].length, next?.index ?? body.length);
        if (fragment) words.push({ startMs, ...(next ? { endMs: timestamp(next[1]) } : {}), text: fragment });
      }
      bodyText = body.replace(/<\d+:[^>]*>/g, '');
    }
    if (/<\d+:/.test(bodyText)) fail('增强 LRC 的词时间戳损坏。');
    for (let index = 0; index < starts.length; index += 1) {
      // A repeated line stamp is not evidence for shifted word stamps.
      lines.push({ startMs: starts[index], text: bodyText, ...(index === 0 && words.length ? { words } : {}) });
    }
  }
  if (malformed) fail('LRC 中含有损坏的时间戳。');
  if (lines.length) return finishTimed(lines, lines.some(line => line.words?.length) ? 'enhanced-lrc' : 'lrc', metadata, options.durationMs);
  if (!plainLines.some(line => line.trim())) {
    if (metadata.instrumental === 'true') return plainResult('[Instrumental]', metadata);
    fail('歌词只有元数据，没有正文。');
  }
  return plainResult(plainLines.join('\n').trim(), metadata);
}

function parseYrc(input, options = {}) {
  const text = textInput(input);
  const metadata = Object.create(null);
  const lines = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || metadataLine(line, metadata)) continue;
    // YRC may contain JSON credit entries; they are not timed singing words.
    if (/^\{/.test(line)) {
      try { const credit = JSON.parse(line); if (typeof credit.t === 'number' && Array.isArray(credit.c)) continue; } catch { /* rejected below */ }
    }
    const head = /^\[(\d+),(\d+)\]/.exec(line);
    if (!head) fail('YRC 行时间戳无效。');
    const startMs = ms(head[1]);
    const endMs = startMs + ms(head[2], '行时长');
    if (endMs > MAX_TIMELINE_MS) fail('YRC 行结束时间无效。');
    const body = line.slice(head[0].length);
    const tokens = [...body.matchAll(/\((\d+),(\d+),(\d+)\)/g)];
    if (!tokens.length || body.slice(0, tokens[0].index).trim()) fail('YRC 缺少有效的逐词时间戳。');
    const words = tokens.map((token, index) => {
      const wordStart = ms(token[1]);
      const wordEnd = wordStart + ms(token[2], '词时长');
      const wordText = body.slice(token.index + token[0].length, tokens[index + 1]?.index ?? body.length);
      if (wordStart < startMs || wordEnd > endMs || (index && wordStart < Number(tokens[index - 1][1]))) fail('YRC 词时间超出行范围或顺序无效。');
      return { startMs: wordStart, endMs: wordEnd, text: wordText };
    }).filter(word => word.text.length);
    lines.push({ startMs, endMs, text: words.map(word => word.text).join(''), ...(words.length ? { words } : {}) });
  }
  return finishTimed(lines, 'yrc', metadata, options.durationMs);
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code) => {
    if (code.startsWith('#')) {
      const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return point > 0 && point <= 0x10FFFF && !(point >= 0xD800 && point <= 0xDFFF) ? String.fromCodePoint(point) : entity;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[code.toLowerCase()];
  });
}

function parseQrc(input, options = {}) {
  let text = textInput(input);
  if (/^<\?xml|^<QrcInfos\b/i.test(text)) {
    // Attribute extraction only: no XML parser, DTD, entities, external URLs, or execution.
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) fail('QRC XML 不允许 DTD 或外部实体。');
    const element = /<Lyric_1\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(text)?.[0];
    if (!element) fail('QRC XML 缺少 Lyric_1。');
    const type = /\bLyricType\s*=\s*(["'])(.*?)\1/i.exec(element)?.[2];
    if (type && type !== '1') fail('不支持此 QRC LyricType。');
    const content = /\bLyricContent\s*=\s*(["'])([\s\S]*?)\1/i.exec(element)?.[2];
    if (content === undefined) fail('QRC XML 缺少 LyricContent。');
    text = decodeXmlEntities(content).replace(/\r\n?/g, '\n');
  }
  const metadata = Object.create(null);
  const lines = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || metadataLine(line, metadata)) continue;
    const head = /^\[(\d+),(\d+)\]/.exec(line);
    if (!head) fail('QRC 需为已解密的明文逐词歌词或 LyricContent XML；不支持加密容器。');
    const startMs = ms(head[1]);
    const endMs = startMs + ms(head[2], '行时长');
    if (endMs > MAX_TIMELINE_MS) fail('QRC 行结束时间无效。');
    const body = line.slice(head[0].length);
    const tokens = [...body.matchAll(/\((\d+),(\d+)\)/g)];
    if (!tokens.length) fail('QRC 缺少有效的逐词时间戳。');
    let cursor = 0;
    const words = tokens.map((token, index) => {
      const fragment = body.slice(cursor, token.index);
      cursor = token.index + token[0].length;
      const wordStart = ms(token[1]);
      const wordEnd = wordStart + ms(token[2], '词时长');
      if (wordStart < startMs || wordEnd > endMs || (index && wordStart < Number(tokens[index - 1][1]))) fail('QRC 词时间超出行范围或顺序无效。');
      return { startMs: wordStart, endMs: wordEnd, text: fragment };
    }).filter(word => word.text.length);
    if (body.slice(cursor).trim()) fail('QRC 存在没有时间戳的尾部正文。');
    lines.push({ startMs, endMs, text: words.map(word => word.text).join(''), ...(words.length ? { words } : {}) });
  }
  return finishTimed(lines, 'qrc', metadata, options.durationMs);
}

function parseSrt(input, options = {}) {
  const text = textInput(input);
  const lines = [];
  for (const block of text.split(/\n\s*\n/)) {
    const rows = block.split('\n');
    if (/^\d+\s*$/.test(rows[0])) rows.shift();
    const match = /^(\d{2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[,.]\d{3})(?:\s+.*)?$/.exec(rows.shift() || '');
    if (!match) fail('SRT cue 时间戳无效。');
    const startMs = timestamp(match[1]);
    const endMs = timestamp(match[2]);
    if (endMs < startMs || !rows.some(row => row.trim())) fail('SRT cue 时长或正文无效。');
    lines.push({ startMs, endMs, text: decodeXmlEntities(rows.join('\n').replace(/<\/?(?:b|i|u|font)\b[^>]*>/gi, '')) });
  }
  return finishTimed(lines, 'srt', {}, options.durationMs);
}

function plainResult(text, metadata = {}) {
  const marker = text.trim().replace(/[\[\]【】。.!！\s]/g, '').toLowerCase();
  if (['instrumental', '纯音乐', '纯音乐请欣赏', '此歌曲为没有填词的纯音乐'].includes(marker) || metadata.instrumental === 'true') {
    return { status: 'instrumental', kind: 'instrumental', lines: [], format: 'plain', metadata, timingEvidence: { format: 'plain', lineTimestamps: 0, wordTimestamps: 0, wordTiming: 'none' } };
  }
  return { status: 'plain', kind: 'plain', lines: [], plainText: text, format: 'plain', metadata, timingEvidence: { format: 'plain', lineTimestamps: 0, wordTimestamps: 0, wordTiming: 'none' } };
}

function lyricString(value) { return typeof value === 'string' ? value : (typeof value?.lyric === 'string' ? value.lyric : ''); }

function attachTranslation(result, translated) {
  if (translated.status === 'ready' && result.status === 'ready') {
    result.lines = alignTranslation(result.lines, translated.lines, { toleranceMs: TRANSLATION_TOLERANCE_MS });
  } else if (translated.status === 'plain') {
    // Preserve untimed translations as a separate text, never pair rows by index.
    result.plainTranslation = translated.plainText;
    if (result.status === 'ready') result.translationWarning = '译文没有可靠的时间戳，已保留完整文本。';
  } else if (translated.status === 'ready' && result.status === 'plain') {
    result.plainTranslation = translated.lines.map(line => line.text).join('\n');
  } else result.translationWarning = '译文没有有效正文或时间戳，未逐行匹配。';
  return result;
}

function parseLyrics(input, options = {}) {
  try {
    const text = textInput(input);
    let result;
    const format = (options.format || '').replace(/^\./, '').toLowerCase();
    // Raw YRC can include JSON credit rows before the first timed row.
    if (/^\[\d+,\d+\]/m.test(text)) {
      const isYrc = /^\[\d+,\d+\]\s*\(\d+,\d+,\d+\)/m.test(text);
      result = isYrc ? parseYrc(text, options) : parseQrc(text, options);
    } else if (format === 'json' || /^\{/.test(text) || /^\[\s*\{/.test(text)) {
      let object;
      try { object = JSON.parse(text); } catch { fail('歌词 JSON 已损坏。'); }
      if (!object || typeof object !== 'object' || Array.isArray(object)) fail('不支持此歌词 JSON 结构。');
      if (object.instrumental === true && !lyricString(object.syncedLyrics) && !lyricString(object.plainLyrics)) result = plainResult('[Instrumental]');
      else {
        const original = lyricString(object.yrc) || lyricString(object.lrc) || lyricString(object.syncedLyrics) || lyricString(object.lyric) || lyricString(object.plainLyrics);
        if (!original) fail('歌词 JSON 缺少可识别的明文 yrc/lrc/lyric/syncedLyrics/plainLyrics 字段。');
        if (/^[0-9a-f]{80,}$/i.test(original.trim())) fail('此 QRC JSON 含加密正文，需要先导出为明文。');
        const { translation: _ignored, ...innerOptions } = options;
        result = parseLyrics(original, { ...innerOptions, format: '' });
        if (result.status === 'parse-error') return result;
        const translated = lyricString(object.ytlrc) || lyricString(object.tlyric) || lyricString(object.translation) || lyricString(object.trans);
        if (translated) {
          const translation = parseLyrics(translated, { durationMs: options.durationMs });
          attachTranslation(result, translation);
        }
        result.containerFormat = 'json';
      }
    } else if (format === 'qrc' || /^<\?xml|^<QrcInfos\b/i.test(text)) result = parseQrc(text, options);
    else if (format === 'yrc') result = parseYrc(text, options);
    else if (format === 'srt' || /\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(text)) result = parseSrt(text, options);
    else result = parseLrc(text, options);
    if (options.translation && ['ready', 'plain'].includes(result.status)) {
      const translated = parseLyrics(options.translation, { durationMs: options.durationMs });
      attachTranslation(result, translated);
    }
    return result;
  } catch (error) {
    return { status: 'parse-error', kind: 'none', lines: [], format: options.format || 'unknown', error: error.message, errorCode: error.code || 'INVALID_LYRICS', timingEvidence: { lineTimestamps: 0, wordTimestamps: 0, wordTiming: 'none' } };
  }
}

// Exact timestamp groups may represent multiple lines. Fuzzy pairing only
// accepts single rows that are uniquely nearest in both directions.
function alignTranslation(original, translated, { toleranceMs = 0 } = {}) {
  const result = clone(original);
  const sourceCounts = new Map(), translations = new Map();
  const sourceZeroStarts = new Set(), translationZeroStarts = new Set();
  const alignmentStart = line => line.startMs === 0 && line.endMs === 0 ? undefined : unclampedLineStarts.get(line) ?? line.startMs;
  for (const [index, line] of result.entries()) {
    const unclampedStart = unclampedLineStarts.get(original[index]);
    if (unclampedStart !== undefined) unclampedLineStarts.set(line, unclampedStart);
    const start = alignmentStart(line);
    if (!Number.isFinite(start) || !line.text.trim()) continue;
    sourceCounts.set(start, (sourceCounts.get(start) || 0) + 1);
    if (line.startMs === 0) sourceZeroStarts.add(start);
  }
  for (const line of translated) {
    const start = alignmentStart(line);
    if (!Number.isFinite(start) || !line.text.trim()) continue;
    if (line.startMs === 0) translationZeroStarts.add(start);
    const group = translations.get(start) || new Set();
    group.add(line.text);
    translations.set(start, group);
  }
  const sortedTimes = map => [...map.keys()].sort((a, b) => a - b);
  const sourceTimes = sortedTimes(sourceCounts), translationTimes = sortedTimes(translations);
  const ambiguousZero = sourceZeroStarts.size > 1 || translationZeroStarts.size > 1;
  // Reserve exact and unique zero-point matches before considering nearby rows.
  const claimedTranslations = new Set(sourceTimes.filter(start => translations.has(start)));
  let zeroBridge;
  if (sourceZeroStarts.size === 1 && translationZeroStarts.size === 1) {
    const [sourceStart] = sourceZeroStarts, [translationStart] = translationZeroStarts;
    if ((sourceStart < 0 && translationStart === 0) || (sourceStart === 0 && translationStart < 0)) {
      zeroBridge = { sourceStart, translationStart };
      claimedTranslations.add(translationStart);
    }
  }
  function nearest(target, times) {
    let start = 0, end = times.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (times[middle] < target) start = middle + 1;
      else end = middle;
    }
    const before = times[start - 1] ?? -Infinity, after = times[start] ?? Infinity;
    const leftGap = target - before, rightGap = after - target;
    if (leftGap === rightGap || Math.min(leftGap, rightGap) > toleranceMs) return undefined;
    return leftGap < rightGap ? before : after;
  }
  for (const line of result) {
    const start = alignmentStart(line);
    if (!Number.isFinite(start) || !line.text.trim()) continue;
    let match;
    if (translations.has(start)) match = start;
    else if (start === zeroBridge?.sourceStart) match = zeroBridge.translationStart;
    else if (toleranceMs > 0 && sourceCounts.get(start) === 1 &&
        !(ambiguousZero && sourceZeroStarts.has(start))) {
      const candidate = nearest(start, translationTimes);
      if (candidate !== undefined && !claimedTranslations.has(candidate) &&
          !(ambiguousZero && translationZeroStarts.has(candidate)) &&
          translations.get(candidate).size === 1 && nearest(candidate, sourceTimes) === start) match = candidate;
    }
    if (match !== undefined) {
      const translation = [...translations.get(match)].filter(text => text.trim() !== line.text.trim()).join('\n');
      if (translation) line.translation = translation;
    }
  }
  return result;
}

function normalized(value) { return String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }
function metadataFingerprint(track) {
  return createHash('sha256').update(JSON.stringify([track.path, track.subsong === undefined ? 0 : track.subsong, track.title, track.artist, track.album, track.duration,
    ...(track.source === 'cue' || track.cueTrack === true ? ['cue-track'] : [])])).digest('hex');
}
function candidateMatchesTrack(record, track) {
  if (!normalized(track.title) || !normalized(track.artist)) return false;
  if (normalized(record.trackName || record.name) !== normalized(track.title) || normalized(record.artistName) !== normalized(track.artist)) return false;
  if (normalized(track.album) && normalized(record.albumName) !== normalized(track.album)) return false;
  if (Number.isFinite(track.duration) && track.duration > 0 && (!Number.isFinite(record.duration) || Math.abs(record.duration - track.duration) > 2)) return false;
  return true;
}
function sameQqVersion(record, expected) {
  return validQqRecord(record) && ['id', 'songmid', 'trackName', 'artistName', 'albumName', 'duration'].every(key => record[key] === expected[key]);
}
function qqMetadata(record) {
  return Object.fromEntries(['provider', 'id', 'songmid', 'trackName', 'artistName', 'albumName', 'duration'].map(key => [key, record[key]]));
}

function recordDocument(record, trackId) {
  if (record?.provider === 'qq') {
    if (!validQqRecord(record) || typeof record.syncedLyrics !== 'string') fail('QQ Music 返回的歌曲记录无效。');
    const parsed = parseLyrics(record.syncedLyrics, { format: 'lrc', durationMs: record.duration * 1000, translation: record.translationLyrics });
    return { ...parsed, ...(record.translationWarning ? { translationWarning: record.translationWarning, translationErrorCode: record.translationErrorCode } : {}), trackId, provider: 'qq', source: QQ_SOURCE, sourceId: record.id, sourceKey: record.id, sourceUrl: qqSourceUrl(record.songmid), title: record.trackName, artist: record.artistName, album: record.albumName, duration: record.duration, local: false, bound: false, fromCache: false, offsetMs: 0 };
  }
  if (!record || typeof record !== 'object' || !Number.isSafeInteger(record.id) || record.id < 1) fail('LRCLIB 返回的歌曲记录无效。');
  const timed = typeof record.syncedLyrics === 'string' && record.syncedLyrics.trim();
  const plain = typeof record.plainLyrics === 'string' && record.plainLyrics.trim();
  let parsed;
  if (timed) parsed = parseLyrics(record.syncedLyrics, { format: 'lrc', durationMs: Number.isFinite(record.duration) ? record.duration * 1000 : undefined });
  else if (plain) parsed = parseLyrics(record.plainLyrics, { format: 'txt' });
  else if (record.instrumental === true) parsed = plainResult('[Instrumental]');
  else parsed = { status: 'parse-error', kind: 'none', lines: [], error: 'LRCLIB 记录没有歌词正文，也未标记为纯音乐。' };
  // hasWordSync is deliberately not trusted: only parsed word timestamps enable word mode.
  return { ...parsed, trackId, provider: 'lrclib', sourceKey: `lrclib:${record.id}`, source: 'LRCLIB', sourceId: record.id, sourceUrl: `https://lrclib.net/api/get/${record.id}`, title: record.trackName || record.name || '', artist: record.artistName || '', album: record.albumName || '', duration: record.duration ?? null, local: false, bound: false, fromCache: false, offsetMs: 0 };
}

function recordCandidate(record) {
  if (record?.provider === 'qq') {
    if (!validQqRecord(record)) fail('QQ Music 搜索结果含无效歌曲记录。');
    // Search provides metadata only; the actual lyric kind is known on preview.
    return { id: record.id, provider: 'qq', sourceKey: record.id, sourceId: record.id, source: QQ_SOURCE, sourceUrl: qqSourceUrl(record.songmid),
      title: record.trackName, artist: record.artistName, album: record.albumName, duration: record.duration,
      kind: 'none', status: 'not-loaded', preview: '' };
  }
  const document = recordDocument(record, '');
  return {
    id: `lrclib:${record.id}`, provider: 'lrclib', sourceKey: `lrclib:${record.id}`, sourceId: record.id, source: 'LRCLIB', sourceUrl: document.sourceUrl,
    title: document.title, artist: document.artist, album: document.album, duration: document.duration,
    instrumental: document.kind === 'instrumental', kind: document.kind, status: document.status, format: document.format,
    preview: document.lines.slice(0, 3).map(line => line.text).join('\n') || document.plainText?.slice(0, 300) || '',
    timingEvidence: document.timingEvidence, ...(document.error ? { error: document.error } : {}),
  };
}

function createLrclibClient({ fetchImpl = globalThis.fetch, apiBaseUrl = LRCLIB_URL, timeoutMs = 8000, minRequestIntervalMs = 700, maxResponseBytes = MAX_RESPONSE_BYTES, maxAttempts = 3, retryBaseMs = 800, retryBudgetMs = 28000 } = {}) {
  const base = new URL(apiBaseUrl.endsWith('/') ? apiBaseUrl : `${apiBaseUrl}/`);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) throw new Error('歌词源必须使用 HTTPS。');
  const timeout = Math.min(30000, Math.max(1, Math.floor(Number(timeoutMs)) || 8000));
  const interval = Math.min(5000, Math.max(0, Math.floor(Number(minRequestIntervalMs)) || 0));
  const byteLimit = Math.min(MAX_RESPONSE_BYTES, Math.max(1, Math.floor(Number(maxResponseBytes)) || MAX_RESPONSE_BYTES));
  const transport = createBoundedSerialFetch({fetchImpl, maxConcurrent: 1, maxQueued: 15,
    timeoutMs: timeout, minRequestIntervalMs: interval, intervalFrom: 'finish'});
  const controllers = new Set();
  const attempts = Math.min(3, Math.max(1, Math.floor(maxAttempts) || 1));
  const backoff = Math.min(5000, Math.max(0, Number(retryBaseMs) || 0));
  const budget = Math.min(30000, Math.max(1, Number(retryBudgetMs) || 28000));
  let retryAt = 0, closed = false;
  const cancelled = code => new LyricsError(code === 'CLOSED' ? '歌词服务已关闭。' : code === 'TIMEOUT' ? 'LRCLIB 请求超时，请稍后重试。' : code === 'BUSY' ? '歌词请求过多，请稍后重试。' : '歌词请求已取消。', 'network-error', code);
  async function request(endpoint, params = {}, { signal, isCurrent = () => true } = {}) {
    if (closed) throw cancelled('CLOSED');
    const lifetime = new AbortController(), deadline = Date.now() + budget;
    controllers.add(lifetime);
    const cancel = () => lifetime.abort(cancelled('CANCELLED'));
    signal?.addEventListener('abort', cancel, {once: true});
    if (signal?.aborted) cancel();
    const timer = setTimeout(() => lifetime.abort(cancelled('TIMEOUT')), budget);
    const guard = async () => {
      if (closed) throw cancelled('CLOSED');
      if (lifetime.signal.aborted) throw lifetime.signal.reason;
      if (!(await isCurrent())) {cancel(); throw cancelled('CANCELLED');}
      if (closed) throw cancelled('CLOSED');
      if (lifetime.signal.aborted) throw lifetime.signal.reason;
    };
    const delay = milliseconds => new Promise((resolve, reject) => {
      if (lifetime.signal.aborted) {reject(lifetime.signal.reason); return;}
      const stop = () => {clearTimeout(wait); reject(lifetime.signal.reason);};
      const wait = setTimeout(() => {lifetime.signal.removeEventListener('abort', stop); resolve();}, milliseconds);
      lifetime.signal.addEventListener('abort', stop, {once: true});
    });
    try {
      const url = new URL(endpoint.replace(/^\//, ''), base);
      for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      for (let attempt = 1; attempt <= attempts; attempt++) {
        await guard();
        const remaining = Math.floor(deadline - Date.now());
        if (remaining <= 0) throw cancelled('TIMEOUT');
        let failure;
        try {
          return await transport.run(async context => {
            await guard(); context.guard();
            if (retryAt > Date.now()) throw new LyricsError(`LRCLIB 请求受限，请在 ${new Date(retryAt).toISOString()} 后重试。`, 'network-error', 'RATE_LIMITED');
            let response;
            try {response = await context.fetch(url.href, {headers: {Accept: 'application/json', 'User-Agent': USER_AGENT}, credentials: 'omit', redirect: 'error'});}
            catch (error) {context.guard(); throw new LyricsError(`无法连接 LRCLIB：${error.message}`, 'network-error', 'NETWORK');}
            if (!response || !Number.isInteger(response.status)) throw new LyricsError('LRCLIB 响应无效。', 'network-error', 'INVALID_RESPONSE');
            if (response.status === 429) {
              const retry = response.headers.get('retry-after');
              const seconds = retry && /^\d+(?:\.\d+)?$/.test(retry.trim()) ? Number(retry) : NaN;
              const now = Date.now();
              const until = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retry);
              const minimum = Number.isFinite(until) && until > now ? Math.min(until, now + MAX_RETRY_AFTER_MS) : now + 60000;
              retryAt = Math.min(now + MAX_RETRY_AFTER_MS, minimum + Math.floor(Math.random() * Math.max(0, minimum - now) * 0.3));
              await context.cancelBody(response);
              throw new LyricsError('LRCLIB 请求受限，请稍后重试。', 'network-error', 'RATE_LIMITED');
            }
            if (response.status === 404 && endpoint !== 'search') {await context.cancelBody(response); return null;}
            if (!response.ok) {await context.cancelBody(response); throw new LyricsError(`LRCLIB 返回 HTTP ${response.status}，请稍后重试。`, 'network-error', `HTTP_${response.status}`);}
            if (Number(response.headers.get('content-length')) > byteLimit) {await context.cancelBody(response); fail('LRCLIB 响应超过大小上限。');}
            let bytes;
            try {bytes = await context.readBody(response, {maxBytes: byteLimit});}
            catch (error) {
              context.guard();
              if (['RESPONSE_TOO_LARGE', 'INVALID_RESPONSE'].includes(error.code)) fail('LRCLIB 响应为空或超过大小上限。');
              throw new LyricsError(`LRCLIB 响应读取失败：${error.message}`, 'network-error', 'NETWORK');
            }
            let body;
            try {body = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));}
            catch {fail('LRCLIB 返回了损坏的 JSON。');}
            await guard(); context.guard();
            return body;
          }, {signal: lifetime.signal, timeoutMs: Math.min(timeout, remaining)}).result;
        } catch (error) {
          if (['TIMEOUT', 'CANCELLED', 'CLOSED', 'BUSY'].includes(error.code)) failure = cancelled(closed ? 'CLOSED' : lifetime.signal.aborted ? lifetime.signal.reason.code : error.code);
          else failure = error;
        }
        await guard();
        const retryable = ['HTTP_408', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'NETWORK', 'TIMEOUT'].includes(failure.code);
        const waitMs = Math.max(interval, backoff * 2 ** (attempt - 1));
        if (!retryable || attempt >= attempts || Date.now() + waitMs >= deadline) throw failure;
        await delay(waitMs);
      }
    } finally {clearTimeout(timer); controllers.delete(lifetime); signal?.removeEventListener('abort', cancel);}
  }
  return {request, close() {closed = true; for (const controller of controllers) controller.abort(cancelled('CLOSED')); transport.close();}};
}
function createLyricsService(options) {
  const { dataDir, getTrack, getSettings = () => ({}) } = options;
  const io = options.fsImpl || fs;
  if (!dataDir || typeof getTrack !== 'function') throw new Error('Lyrics service requires dataDir and getTrack.');
  const folder = path.resolve(dataDir, 'lyrics');
  const statePath = path.join(folder, 'state.json');
  const maxCacheEntries = Number.isSafeInteger(options.maxCacheEntries) ? Math.min(256, Math.max(1, options.maxCacheEntries)) : 256;
  const maxCacheBytes = Number.isSafeInteger(options.maxCacheBytes) ? Math.min(16 * 1024 * 1024, Math.max(MAX_FILE_BYTES, options.maxCacheBytes)) : 16 * 1024 * 1024;
  const maxBindingCacheEntries = Number.isSafeInteger(options.maxBindingCacheEntries) ? Math.min(128, Math.max(0, options.maxBindingCacheEntries)) : 128;
  const maxBindingCacheBytes = Number.isSafeInteger(options.maxBindingCacheBytes) ? Math.min(8 * 1024 * 1024, Math.max(0, options.maxBindingCacheBytes)) : 8 * 1024 * 1024;
  const client = createLrclibClient(options);
  // Explicit injection only: fixture/custom LRCLIB clients never enable a second network source.
  const fallbackClient = options.fallbackClient ?? null;
  if (fallbackClient && !['search', 'get', 'close'].every(key => typeof fallbackClient[key] === 'function')) throw new Error('Invalid fallback lyrics client.');
  const embeddedReader = createEmbeddedLyricsReader({ metadataParser: options.embeddedMetadataParser, fsImpl: options.embeddedFsImpl,
    timeoutMs: options.embeddedTimeoutMs, maxReadBytes: options.embeddedMaxReadBytes, maxReadOperations: options.embeddedMaxReadOperations });
  // bindings is an existence/savedAt index, never a second owner of manual text.
  // Disk keeps the original v1 full-document format; only this bounded LRU owns
  // resident manual bodies. Downloaded documents use the persisted cache.
  const state = { version: 1, bindings: Object.create(null), offsets: Object.create(null), cache: Object.create(null) };
  const bindingBodies = new Map();
  const noMatches = new Map();
  const revisions = new Map();
  const requestScopes = new Map();
  const pending = new Map();
  const manualPending = new Map();
  const searchRevisions = new Map();
  const previewRevisions = new Map();
  const searchCache = new Map();
  const recordCache = new Map();
  // A bounded, short-lived authority index, independent of downloaded-cache
  // preferences. QQ IDs cannot be safely fetched from arbitrary caller metadata.
  const recentCandidates = new Map();
  let initializing, lastOnlineSettings, onlineSettingsVersion = 0;
  let storageTail = Promise.resolve();
  let closed = false, storageWritable = true, storageInvalidated = false, stateIdentity = null;
  let bindingBodyBytes = 0, queuedStorageTasks = 0, activeStorageTasks = 0, activeGraphs = 0;
  const maxStateBytes = maxCacheBytes + 64 * MAX_FILE_BYTES;

  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
  function cancelScope(trackId, channel) {
    const key = JSON.stringify([trackId, channel]);
    requestScopes.get(key)?.abort();
    requestScopes.delete(key);
  }
  function scope(trackId, channel, active) {
    cancelScope(trackId, channel);
    const controller = new AbortController();
    requestScopes.set(JSON.stringify([trackId, channel]), controller);
    return { signal: controller.signal, isCurrent: active };
  }
  const revision = trackId => { cancelScope(trackId, 'resolve'); const value = (revisions.get(trackId) || 0) + 1; revisions.set(trackId, value); return value; };
  const current = (trackId, token) => revisions.get(trackId) === token && !closed;
  const invalidateSelection = trackId => {
    cancelScope(trackId, 'search'); cancelScope(trackId, 'preview');
    searchRevisions.set(trackId, (searchRevisions.get(trackId) || 0) + 1);
    previewRevisions.set(trackId, (previewRevisions.get(trackId) || 0) + 1);
  };
  const offset = trackId => own(state.offsets, trackId) || 0;
  const decorate = (document, trackId, flags = {}) => ({ ...clone(document), trackId, offsetMs: offset(trackId), local: false, bound: false, fromCache: false, ...flags });
  const empty = (trackId, status, extras = {}) => ({ trackId, status, kind: 'none', source: 'LRCLIB', lines: [], offsetMs: offset(trackId), fromCache: false, local: false, bound: false, ...extras });
  function assertTrackId(trackId) { if (typeof trackId !== 'string' || !trackId || trackId.length > 500 || ['__proto__', 'constructor', 'prototype'].includes(trackId)) throw new Error('无效 trackId。'); }
  async function trackFor(trackId) { assertTrackId(trackId); const track = await getTrack(trackId); if (!track) throw new Error('曲目不存在，请先导入音乐。'); return clone(track); }
  async function sameTrack(trackId, track) {
    const latest = await getTrack(trackId);
    return !!latest && metadataFingerprint(latest) === metadataFingerprint(track);
  }
  async function contextCurrent(trackId, token, track) {
    return current(trackId, token) && await sameTrack(trackId, track) && current(trackId, token);
  }
  async function settings() {
    const value = await getSettings();
    const prefs = { onlineEnabled: true, cacheEnabled: true, preferredSource: 'lrclib', ...(value?.lyrics || {}) };
    const onlineSettings = JSON.stringify([prefs.onlineEnabled, prefs.cacheEnabled, prefs.preferredSource]);
    if (onlineSettings !== lastOnlineSettings) {
      noMatches.clear();
      lastOnlineSettings = onlineSettings;
      onlineSettingsVersion++;
    }
    return prefs;
  }
  function onlineBlocked(prefs) {
    return !prefs.onlineEnabled ? 'online-disabled' : prefs.preferredSource !== 'lrclib' ? 'source-disabled' : null;
  }
  async function canCacheNetwork(context) {
    const prefs = await settings();
    return prefs.cacheEnabled && !onlineBlocked(prefs) && !context.signal.aborted && await context.isCurrent() && !context.signal.aborted;
  }
  function reportStorage(event, temporaryGraph) {
    if (typeof options.onBindingCacheState !== 'function') return;
    // Diagnostics contain only detached keys/counts, never documents or graphs.
    try {options.onBindingCacheState({event, indexEntries: Object.keys(state.bindings).length,
      indexedBodies: Object.values(state.bindings).filter(binding => Object.hasOwn(binding, 'document')).length,
      bodyEntries: bindingBodies.size, bodyBytes: bindingBodyBytes, bodyKeys: [...bindingBodies.keys()],
      queuedStorageTasks, activeStorageTasks, activeGraphs,
      ...(temporaryGraph ? {temporaryGraph: new WeakRef(temporaryGraph)} : {})});} catch {}
  }
  function clearBindingBodies() {bindingBodies.clear(); bindingBodyBytes = 0; reportStorage('body-clear');}
  function rememberBinding(trackId, document) {
    const bytes = Buffer.byteLength(JSON.stringify(document));
    if (!maxBindingCacheEntries || bytes > maxBindingCacheBytes) {reportStorage('body-skip'); return;}
    const previous = bindingBodies.get(trackId);
    if (previous) {bindingBodyBytes -= previous.bytes; bindingBodies.delete(trackId);}
    while (bindingBodies.size >= maxBindingCacheEntries || bindingBodyBytes + bytes > maxBindingCacheBytes) {
      const first = bindingBodies.keys().next().value;
      bindingBodyBytes -= bindingBodies.get(first).bytes; bindingBodies.delete(first); reportStorage('body-evict');
    }
    bindingBodies.set(trackId, {document: clone(document), bytes}); bindingBodyBytes += bytes;
    reportStorage('body-load');
  }
  async function boundDocument(trackId, isCurrent = () => !closed) {
    const document = await storageTask(async () => {
      if (closed || !(await isCurrent())) return null;
      if (storageInvalidated) throw storageError('歌词状态身份已失效；原手动绑定保持不变。');
      const indexed = !!own(state.bindings, trackId), cached = bindingBodies.get(trackId);
      // Failed initialization can still resolve local/online lyrics in read-only
      // mode. A known manual binding, however, can never become a cache miss.
      if (!storageWritable && !indexed) return null;
      try {await verifyStateIdentity();}
      catch (error) {
        if (!storageInvalidated && cached && await isCurrent()) {
          bindingBodies.delete(trackId); bindingBodies.set(trackId, cached); reportStorage('body-unavailable');
          return {...clone(cached.document), cacheWarning: `手动歌词来自上次保存的内存副本，状态文件暂不可用：${error.message}`};
        }
        if (!indexed && !storageInvalidated) return null;
        throw error;
      }
      if (!indexed) return null;
      if (cached) {
        if (!(await isCurrent())) return null;
        bindingBodies.delete(trackId); bindingBodies.set(trackId, cached); reportStorage('body-hit');
        return clone(cached.document);
      }
      return withStoredGraph(async loaded => {
        const binding = own(loaded.bindings, trackId);
        if (!validStoredDocument(binding?.document, trackId)) {
          const error = storageError('已索引的手动歌词无法从原状态文件读取。'); invalidateStorage(error); throw error;
        }
        if (!(await isCurrent())) return null;
        await verifyStateIdentity();
        if (!(await isCurrent())) return null;
        const selected = clone(binding.document);
        rememberBinding(trackId, selected);
        return selected;
      });
    });
    return document ? decorate(document, trackId, {local: !!document.local, bound: true}) : null;
  }
  async function superseded(trackId) {
    const binding = await boundDocument(trackId);
    return { ...(binding || empty(trackId, 'not-found', { reason: 'superseded' })), superseded: true };
  }
  function pruneCache(target = state) {
    for (const [id, entry] of Object.entries(target.cache)) {
      let valid = false;
      try {valid = validStoredDocument(entry?.document, id);} catch {}
      if (!valid) delete target.cache[id];
    }
    const storedAt = entry => {
      try {return typeof entry.storedAt === 'number' && Number.isFinite(entry.storedAt) ? entry.storedAt : 0;}
      catch {return 0;}
    };
    const entries = Object.entries(target.cache).sort((a, b) => storedAt(b[1]) - storedAt(a[1]));
    let bytes = 0;
    for (let index = 0; index < entries.length; index += 1) {
      const [key, value] = entries[index];
      const size = Buffer.byteLength(JSON.stringify(value));
      if (index >= maxCacheEntries || bytes + size > maxCacheBytes) delete target.cache[key];
      else bytes += size;
    }
  }
  function storageError(message = '歌词状态仅可读取，无法保存修改。') {return Object.assign(new Error(message), {code: 'LYRICS_STORAGE_READ_ONLY'});}
  function exactInteger(value) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
    throw storageError('歌词文件无法提供精确的身份或大小。');
  }
  function sameFile(left, right) {
    return exactInteger(left.dev) === exactInteger(right.dev) && exactInteger(left.ino) === exactInteger(right.ino);
  }
  function singleLink(info) {return info.nlink === 1n || info.nlink === 1;}
  function timestamp(value) {
    if (typeof value === 'bigint' && value >= BigInt(-Number.MAX_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
    if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return value;
    throw storageError('歌词文件时间超出可表示范围。');
  }
  function sameMtime(left, right) {
    if (left.mtimeNs !== undefined && right.mtimeNs !== undefined) return exactInteger(left.mtimeNs) === exactInteger(right.mtimeNs);
    return timestamp(left.mtimeMs) === timestamp(right.mtimeMs);
  }
  function readOnly(error) {
    storageWritable = false;
    state.recoveryWarning = `歌词状态不可写，已保留原文件：${error.message}`;
  }
  function invalidateStorage(error) {
    storageInvalidated = true; readOnly(error); clearBindingBodies();
    noMatches.clear(); state.cache = Object.create(null); reportStorage('identity-invalid');
  }
  function storageTask(work) {
    queuedStorageTasks++; reportStorage('io-queued');
    const operation = storageTail.then(async () => {
      queuedStorageTasks--; activeStorageTasks++; reportStorage('io-start');
      try {return await work();}
      finally {activeStorageTasks--; reportStorage('io-end');}
    });
    // Never keep an operation's returned document or full temporary parse graph
    // alive through the persistent lane tail, including after a rejected write.
    storageTail = operation.then(() => undefined, () => undefined);
    return operation;
  }
  async function safeDirectory(allowMissing = false) {
    let current = folder;
    while (true) {
      try {
        const stat = await io.lstat(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw storageError('歌词状态目录不是安全的普通目录。');
      } catch (error) {if (!(allowMissing && error.code === 'ENOENT')) throw error;}
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
    }
  }
  async function regular(file) {
    try {
      const info = await io.lstat(file, {bigint: true});
      if (!info.isFile() || info.isSymbolicLink() || !singleLink(info)) throw storageError('歌词状态目标不是独立的普通文件。');
      sameFile(info, info);
      return info;
    } catch (error) {if (error.code === 'ENOENT') return null; throw error;}
  }
  function sameIdentity(left, right) {
    return !left && !right || !!left && !!right && sameFile(left, right) && exactInteger(left.size) === exactInteger(right.size) && sameMtime(left, right);
  }
  async function verifyStateIdentity() {
    await safeDirectory();
    const named = await regular(statePath);
    if (!named && stateIdentity) throw storageError('歌词状态文件暂时不可用，手动绑定索引保持不变。');
    if (!sameIdentity(named, stateIdentity)) {
      const error = storageError('歌词状态文件身份已改变，已停止读取旧缓存及保存修改。');
      invalidateStorage(error); throw error;
    }
  }
  function parseStoredState(bytes) {
    const loaded = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    if (loaded?.version !== 1 || !['bindings', 'offsets', 'cache'].every(key => loaded[key] && typeof loaded[key] === 'object' && !Array.isArray(loaded[key]))) throw storageError('不支持的歌词状态文件。');
    return loaded;
  }
  function publishState(loaded) {
    const bindings = Object.create(null), offsets = Object.create(null), cache = Object.create(null);
    for (const [id, binding] of Object.entries(loaded.bindings)) {
      if (validStoredDocument(binding?.document, id)) bindings[id] = {savedAt: Number.isFinite(binding.savedAt) ? binding.savedAt : 0};
    }
    for (const [id, value] of Object.entries(loaded.offsets)) if (Number.isFinite(value) && Math.abs(value) <= 600000) offsets[id] = Math.round(value);
    pruneCache(loaded);
    for (const [id, entry] of Object.entries(loaded.cache)) if (validStoredDocument(entry?.document, id)) cache[id] = clone(entry);
    state.bindings = bindings; state.offsets = offsets; state.cache = cache;
    // An unrelated offset/cache edit must not evict a warm manual snapshot.
    // Retain only detached bodies proven unchanged in the just-committed graph.
    for (const [id, cached] of bindingBodies) {
      if (!own(bindings, id) || JSON.stringify(cached.document) !== JSON.stringify(own(loaded.bindings, id)?.document)) {
        bindingBodyBytes -= cached.bytes; bindingBodies.delete(id); reportStorage('body-invalidate');
      }
    }
    reportStorage('index-publish');
  }
  async function withStoredGraph(work) {
    await verifyStateIdentity();
    let stored;
    try {stored = await readRegular(statePath, stateIdentity);}
    catch (error) {
      // A read/access failure alone is retryable. A readable replacement is
      // positive identity evidence and permanently invalidates this service.
      try {await verifyStateIdentity();} catch (changed) {if (storageInvalidated) throw changed;}
      throw error;
    }
    let loaded;
    activeGraphs++; reportStorage('graph-open');
    try {
      try {loaded = stored ? parseStoredState(stored.bytes) : {version: 1, bindings: {}, offsets: {}, cache: {}};}
      catch (error) {const invalid = storageError(`歌词状态内容无效，原文件保持不变：${error.message}`); invalidateStorage(invalid); throw invalid;}
      reportStorage('graph-parsed', loaded);
      return await work(loaded);
    } finally {loaded = null; stored = null; activeGraphs--; reportStorage('graph-close');}
  }
  async function readRegular(file, expected, maxBytes = maxStateBytes) {
    await safeDirectory();
    const before = await regular(file);
    if (!before) {
      if (expected) throw storageError('歌词状态文件在读取前已改变。');
      return null;
    }
    if (expected !== undefined && !sameIdentity(before, expected)) throw storageError('歌词状态文件在读取前已改变。');
    const fileBytes = exactInteger(before.size);
    if (fileBytes < 0n || fileBytes > BigInt(maxBytes)) throw storageError('歌词状态文件过大，原文件保持不变。');
    // Only a bounded byte count crosses back to Number for buffer indexing.
    const expectedSize = Number(fileBytes);
    let handle;
    try {
      handle = await io.open(file, FS.O_RDONLY | (FS.O_NOFOLLOW || 0));
      const actual = await handle.stat({bigint: true});
      if (!sameIdentity(actual, before) || !actual.isFile() || !singleLink(actual)) throw storageError('歌词状态文件在读取时已改变。');
      const bytes = Buffer.alloc(Math.min(expectedSize + 1, maxBytes + 1));
      let size = 0;
      while (size < bytes.length) {
        const read = await handle.read(bytes, size, Math.min(65536, bytes.length - size), size);
        if (!read.bytesRead) break;
        size += read.bytesRead;
      }
      if (size !== expectedSize || !sameIdentity(await handle.stat({bigint: true}), before) || !sameIdentity(await regular(file), before)) throw storageError('歌词状态文件在读取时已改变。');
      return {bytes: bytes.subarray(0, size), identity: before};
    } finally {await handle?.close();}
  }
  async function atomicWrite(destination, value, {expected = null, isCurrent = () => !closed} = {}) {
    await safeDirectory();
    if (!sameIdentity(await regular(destination), expected)) throw storageError('歌词状态文件在保存前已改变。');
    const temporary = path.join(folder, `state-${randomUUID()}.tmp`);
    let handle, createdIdentity;
    try {
      handle = await io.open(temporary, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | (FS.O_NOFOLLOW || 0), 0o600);
      createdIdentity = await handle.stat({bigint: true});
      if (!createdIdentity.isFile() || !singleLink(createdIdentity)) throw storageError('歌词状态临时文件无效。');
      sameFile(createdIdentity, createdIdentity);
      await handle.writeFile(value, {encoding: 'utf8'});
      await handle.sync();
      const identity = await handle.stat({bigint: true});
      if (!identity.isFile() || !singleLink(identity) || !sameFile(identity, createdIdentity)) throw storageError('歌词状态临时文件无效。');
      await handle.close(); handle = null;
      if (!(await isCurrent())) return null;
      await safeDirectory();
      if (!sameIdentity(await regular(destination), expected)) throw storageError('歌词状态文件在保存期间已改变。');
      const written = await readRegular(temporary, identity, Buffer.byteLength(value));
      if (!written || !written.bytes.equals(Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8'))) throw storageError('歌词状态临时文件内容在保存期间已改变。');
      if (!(await isCurrent())) return null;
      if (!sameIdentity(await regular(temporary), identity)) throw storageError('歌词状态临时文件在保存期间已改变。');
      if (!sameIdentity(await regular(destination), expected)) throw storageError('歌词状态文件在最终替换前已改变。');
      await io.rename(temporary, destination);
      return identity;
    } finally {
      await handle?.close().catch(() => {});
      // A replaced temporary filename belongs to somebody else. Never unlink
      // it merely because its name was originally generated by this call.
      if (createdIdentity) {
        try {
          await safeDirectory();
          const current = await regular(temporary);
          if (current && sameFile(current, createdIdentity)) await io.unlink(temporary);
        } catch {}
      }
    }
  }
  function commit(mutate, isCurrent = () => !closed) {
    return storageTask(async () => {
      if (!storageWritable) throw storageError();
      if (!(await isCurrent())) return false;
      return withStoredGraph(async next => {
        if (!(await isCurrent())) return false;
        // This is the only full manual graph and it is temporary. Preserve all
        // untouched bindings/offsets and unknown wrapper fields in v1 format.
        mutate(next);
        pruneCache(next);
        let serialized = JSON.stringify(next);
        if (Buffer.byteLength(serialized) > maxStateBytes) {
          next.cache = Object.create(null); serialized = JSON.stringify(next);
          if (Buffer.byteLength(serialized) > maxStateBytes) throw storageError('手动歌词状态超过文件上限，原修改未保存。');
        }
        let identity;
        try {identity = await atomicWrite(statePath, serialized, {expected: stateIdentity, isCurrent});}
        catch (error) {
          try {await verifyStateIdentity();} catch (changed) {if (storageInvalidated) throw changed;}
          throw error;
        }
        if (!identity) return false;
        stateIdentity = identity;
        publishState(next);
        return true;
      });
    });
  }
  function validStoredDocument(document, trackId) {
    if (!document || document.trackId !== trackId || !SUCCESS.has(document.status) || !Array.isArray(document.lines)) return false;
    if (document.plainTranslation !== undefined && typeof document.plainTranslation !== 'string') return false;
    if (document.provider === 'qq' || document.source === QQ_SOURCE || String(document.sourceId).startsWith('qq:')) {
      const mid = /^qq:([A-Za-z0-9]{5,40})$/.exec(String(document.sourceId))?.[1];
      if (!mid || document.provider !== 'qq' || document.source !== QQ_SOURCE || document.sourceKey !== document.sourceId || document.sourceUrl !== qqSourceUrl(mid)) return false;
    } else if (document.provider === 'lrclib' || document.source === 'LRCLIB') {
      // Old snapshots predate provider/sourceKey and retain their numeric ID.
      if (!Number.isSafeInteger(document.sourceId) || document.sourceId < 1 || document.sourceUrl !== `https://lrclib.net/api/get/${document.sourceId}`
        || (document.provider !== undefined && document.provider !== 'lrclib') || (document.sourceKey !== undefined && document.sourceKey !== `lrclib:${document.sourceId}`)) return false;
    }
    if (document.status === 'plain') return document.kind === 'plain' && typeof document.plainText === 'string' && !!document.plainText.trim() && !document.lines.length;
    if (document.status === 'instrumental') return document.kind === 'instrumental' && !document.lines.length;
    if (!['line', 'word'].includes(document.kind) || !document.lines.length) return false;
    const validTime = time => Number.isSafeInteger(time) && Math.abs(time) <= MAX_TIMELINE_MS * 2;
    let words = 0;
    for (const line of document.lines) {
      if (typeof line?.text !== 'string' || (line.translation !== undefined && typeof line.translation !== 'string') || !validTime(line.startMs) || (line.endMs !== undefined && (!validTime(line.endMs) || line.endMs < line.startMs))) return false;
      if (line.words !== undefined) {
        if (!Array.isArray(line.words)) return false;
        for (const word of line.words) {
          if (typeof word?.text !== 'string' || !validTime(word.startMs) || !validTime(word.endMs) || word.endMs < word.startMs) return false;
          words += 1;
        }
      }
    }
    return document.lines.some(line => line.text.trim()) && (document.kind === 'word' ? words > 0 : words === 0);
  }
  async function readState() {
    return readRegular(statePath);
  }
  async function pruneRecoveryCopies(protectedFile, protectedIdentity) {
    const pattern = /^state-corrupt-\d+(?:-[a-f0-9-]{36})?\.json$/;
    const backups = [];
    const directory = await io.opendir(folder);
    let count = 0;
    for await (const item of directory) {
      if (++count > 4096) throw storageError('歌词恢复目录条目过多，无法保证恢复副本数量上限。');
      if (!pattern.test(item.name)) continue;
      const file = path.join(folder, item.name), info = await regular(file);
      if (info) backups.push({file, time: timestamp(info.mtimeMs)});
    }
    backups.sort((a, b) => Number(b.file === protectedFile) - Number(a.file === protectedFile) || b.time - a.time || b.file.localeCompare(a.file));
    for (const item of backups.slice(3)) {
      await safeDirectory();
      if (!sameIdentity(await regular(protectedFile), protectedIdentity)) throw storageError('最新歌词恢复副本已改变，已停止清理旧副本。');
      if (await regular(item.file)) await io.unlink(item.file);
    }
  }
  async function initialize() {
    if (closed) throw new Error('歌词服务已关闭。');
    if (!initializing) initializing = storageTask(async () => {
      let recoveryNotice;
      try {
        await safeDirectory(true);
        await io.mkdir(folder, {recursive: true, mode: 0o700});
        const stored = await readState();
        if (stored) {
          stateIdentity = stored.identity;
          activeGraphs++; reportStorage('graph-open');
          try {
            let loaded;
            try {
              loaded = parseStoredState(stored.bytes);
              reportStorage('graph-parsed', loaded);
            } catch (error) {
              loaded = null;
              // Never move away the sole original. Commit a complete, fsynced
              // recovery copy before replacing corrupt state with an empty file.
              const backup = path.join(folder, `state-corrupt-${Date.now()}-${randomUUID()}.json`);
              const copied = await atomicWrite(backup, stored.bytes);
              if (!copied) throw storageError('歌词恢复副本未保存，原文件保持不变。');
              const verifyBackup = async () => {
                const verified = await readRegular(backup, copied, stored.bytes.length);
                if (!verified || !verified.bytes.equals(stored.bytes)) throw storageError('最新歌词恢复副本不完整，原文件保持不变。');
              };
              await verifyBackup();
              recoveryNotice = `歌词状态文件损坏，已保留副本：${error.message}`;
              // The new independently verified copy and the original both exist.
              // Retention must also run when replacing state keeps failing.
              await pruneRecoveryCopies(backup, copied).catch(() => {recoveryNotice += '；旧恢复副本清理失败，恢复副本数量可能超过 3 份。';});
              await verifyBackup();
              const identity = await atomicWrite(statePath, JSON.stringify(state), {expected: stored.identity});
              if (!identity) throw storageError('歌词状态恢复未保存，原文件保持不变。');
              stateIdentity = identity;
              state.recoveryWarning = recoveryNotice;
            }
            if (loaded) publishState(loaded);
            loaded = null;
          } finally {activeGraphs--; reportStorage('graph-close');}
        }
      } catch (error) {readOnly(error); if (recoveryNotice) state.recoveryWarning += `；${recoveryNotice}`;}
      return {supportedFormats: [...supportedFormats], ...(state.recoveryWarning ? {warning: state.recoveryWarning} : {})};
    });
    return initializing;
  }
  const mediaReader = createMediaFileReader({ fileSystem: io });
  async function readFileDocument(filePath, trackId, durationMs, source) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || (process.platform === 'win32' && /^\\\\/u.test(filePath))) {
      throw new LyricsError('歌词文件路径无效。');
    }
    let bytes;
    try {
      ({ bytes } = await mediaReader.read(filePath, { maxBytes: MAX_FILE_BYTES }));
    } catch (error) {
      if (error?.code === 'ENOENT') throw error;
      if (error?.code === 'ERR_MEDIA_TOO_LARGE' || error?.code === 'ERR_MEDIA_UNSAFE_PATH') {
        throw new LyricsError('歌词文件不是独立的普通文件或超过 2 MiB 上限。');
      }
      throw error;
    }
    const parsed = parseLyrics(bytes, { format: path.extname(filePath).slice(1), durationMs });
    return { ...parsed, trackId, source, sourcePath: filePath, fileName: path.basename(filePath), sourceUrl: null, local: true, bound: false, fromCache: false, offsetMs: offset(trackId) };
  }
  async function attachSidecarTranslation(document, stem, durationMs) {
    if (!['ready', 'plain'].includes(document.status)) return document;
    for (const suffix of ['.translation.lrc', '.trans.lrc', '.zh.lrc', '.translation.txt', '.trans.txt', '.zh.txt']) {
      const candidatePath = `${stem}${suffix}`;
      try {
        const translation = await readFileDocument(candidatePath, document.trackId, durationMs, '本地译文');
        if (!['ready', 'plain'].includes(translation.status)) {
          document.translationWarning = translation.error || '本地译文没有有效正文或时间戳。';
          continue;
        }
        delete document.translationWarning;
        attachTranslation(document, translation);
        document.translationSourcePath = candidatePath;
        break;
      } catch (error) { if (error.code !== 'ENOENT') document.translationWarning = error.message; }
    }
    return document;
  }
  async function localDocument(track, trackId) {
    if (!track.path || typeof track.path !== 'string' || /^https?:\/\//i.test(track.path)) return null;
    if ((track.subsong !== undefined && track.subsong !== 0) || track.source === 'cue' || track.cueTrack === true
      || ['.cue', '.iso'].includes(path.extname(track.path).toLowerCase())) return null;
    const stem = path.join(path.dirname(track.path), path.basename(track.path, path.extname(track.path)));
    let invalid;
    for (const extension of ['yrc', 'qrc', 'lrc', 'srt', 'txt', 'json']) {
      try {
        const document = await readFileDocument(`${stem}.${extension}`, trackId, track.duration ? track.duration * 1000 : undefined, '本地歌词');
        if (SUCCESS.has(document.status)) return attachSidecarTranslation(document, stem, track.duration ? track.duration * 1000 : undefined);
        invalid ||= document;
      } catch (error) {
        if (error.code !== 'ENOENT') invalid ||= empty(trackId, 'parse-error', { source: '本地歌词', sourcePath: `${stem}.${extension}`, local: true, error: error.message });
      }
    }
    return invalid || null;
  }
  async function embeddedDocument(track, trackId, context) {
    const found = await embeddedReader.read(track, context);
    if (!found || found.warning) return found;
    const durationMs = track.duration ? track.duration * 1000 : undefined;
    const ranked = new Map([['word', new Map()], ['line', new Map()], ['plain', new Map()], ['instrumental', new Map()]]);
    for (const { text, lines, tag, invalid } of found.candidates) {
      if (invalid) continue;
      let document;
      try { document = text !== undefined ? parseLyrics(text, { durationMs }) : finishTimed(lines, 'embedded-synced', {}, durationMs); }
      catch { continue; }
      if (!SUCCESS.has(document.status)) continue;
      const candidates = ranked.get(document.kind);
      const key = JSON.stringify([document.lines, document.plainText, document.plainTranslation]);
      if (!candidates.has(key)) candidates.set(key, { ...document, embeddedTag: tag });
    }
    // A shared timing kind does not establish a language/version preference.
    const best = [...ranked.values()].find(candidates => candidates.size);
    if (!best) return { warning: '内嵌歌词正文或时间轴无效，已继续查找其他来源。' };
    if (best.size > 1) return { warning: '内嵌歌词含多个同等精度的不同正文，无法可靠自动选择；可手动导入歌词。' };
    return { ...best.values().next().value, trackId, source: '内嵌歌词', provider: 'embedded', sourceUrl: null,
      local: true, fromCache: false, bound: false, offsetMs: offset(trackId) };
  }
  function lruSet(map, key, value, limit = 64) {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > 8 * 1024 * 1024) return;
    map.delete(key); map.set(key, { value: clone(value), savedAt: Date.now(), bytes });
    let total = [...map.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    while (map.size > limit || total > 8 * 1024 * 1024) {
      const first = map.keys().next().value;
      total -= map.get(first).bytes;
      map.delete(first);
    }
  }
  function lruGet(map, key) {
    const entry = map.get(key);
    if (!entry || Date.now() - entry.savedAt > 10 * 60 * 1000) { map.delete(key); return null; }
    map.delete(key); map.set(key, entry);
    return clone(entry.value);
  }
  function cacheDocument(trackId, track) {
    const entry = own(state.cache, trackId);
    return entry && entry.metadataKey === metadataFingerprint(track) ? decorate(entry.document, trackId, { fromCache: true, cachedAt: entry.storedAt }) : null;
  }
  async function queryRecords(track, query, prefs, context) {
    const params = query ? { q: query } : { track_name: track.title || '', artist_name: track.artist || '', ...(track.album ? { album_name: track.album } : {}) };
    const key = `lrclib:${JSON.stringify(params)}`;
    if (prefs.cacheEnabled) {
      const cached = lruGet(searchCache, key);
      if (cached) return { records: cached, fromCache: true };
    }
    const records = await client.request('search', params, context);
    if (!Array.isArray(records)) fail('LRCLIB 搜索响应不是结果数组。');
    const bounded = records.slice(0, 50);
    if (bounded.some(record => !record || typeof record !== 'object' || !Number.isSafeInteger(record.id) || record.id < 1)) fail('LRCLIB 搜索结果含损坏的歌曲记录。');
    if (bounded.length && await canCacheNetwork(context)) {
      lruSet(searchCache, key, bounded, 32);
      for (const record of bounded) if (Number.isSafeInteger(record?.id)) lruSet(recordCache, `lrclib:${record.id}`, record);
    }
    return { records: bounded, fromCache: false };
  }
  async function queryQqRecords(track, query, prefs, context) {
    const key = `qq:${JSON.stringify(query ? { query } : { title: track.title, artist: track.artist })}`;
    if (prefs.cacheEnabled) {
      const cached = lruGet(searchCache, key);
      if (cached) return { records: cached, fromCache: true };
    }
    const records = await fallbackClient.search(track, context, query ? { query } : {});
    if (!Array.isArray(records) || records.length > 10 || records.some(record => !validQqRecord(record))) fail('QQ Music 搜索结果无效。');
    const bounded = records.map(qqMetadata);
    if (bounded.length && await canCacheNetwork(context)) lruSet(searchCache, key, bounded, 32);
    return { records: bounded, fromCache: false };
  }
  async function automaticDocument(track, trackId, prefs, context) {
    if (!normalized(track.title) || !normalized(track.artist)) return empty(trackId, 'not-found', { reason: 'missing-metadata', error: '自动查询需要曲名和歌手；可手动输入搜索词。' });
    if (track.album && Number.isFinite(track.duration) && track.duration >= 1 && track.duration <= 3600) {
      const record = await client.request('get', { track_name: track.title, artist_name: track.artist, album_name: track.album, duration: track.duration }, context);
      if (record && candidateMatchesTrack(record, track)) return recordDocument(record, trackId);
    }
    const { records, fromCache } = await queryRecords(track, undefined, prefs, context);
    const matches = records.filter(record => candidateMatchesTrack(record, track));
    if (matches.length === 1) return { ...recordDocument(matches[0], trackId), fromCache };
    return empty(trackId, 'not-found', { reason: matches.length > 1 ? 'selection-required' : 'no-match', candidateCount: records.length, error: matches.length > 1 ? '存在多个相符版本，请搜索并预览后选择。' : undefined });
  }
  async function onlineDocument(track, trackId, prefs, context) {
    let primary;
    try { primary = await automaticDocument(track, trackId, prefs, context); }
    catch (error) { primary = empty(trackId, error.status || 'network-error', { error: error.message, errorCode: error.code }); }
    const primaryMiss = primary.reason === 'no-match' && primary.candidateCount === 0;
    const primaryResult = { document: primary, definitiveMiss: primaryMiss };
    if (!fallbackClient || SUCCESS.has(primary.status) || !['not-found', 'network-error', 'parse-error'].includes(primary.status)
      || ['selection-required', 'missing-metadata'].includes(primary.reason) || ['CANCELLED', 'CLOSED'].includes(primary.errorCode)) return primaryResult;
    if (context.signal.aborted || !(await context.isCurrent())) return { document: primary };
    // QQ fallback deliberately requires all metadata. Normalize case/width/space,
    // retaining punctuation and version qualifiers such as Live/Remaster/Cover.
    const strict = value => String(value || '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
    if (!strict(track.title) || !strict(track.artist) || !strict(track.album) || !Number.isFinite(track.duration) || track.duration <= 0) return primaryResult;
    const provenance = { primarySource: 'LRCLIB', primaryStatus: primary.status, ...(primary.errorCode ? { primaryErrorCode: primary.errorCode } : {}) };
    const failed = (status, extras) => empty(trackId, status, { source: QQ_SOURCE, provider: 'qq', ...provenance, ...extras });
    try {
      const records = await fallbackClient.search(track, context);
      if (context.signal.aborted || !(await context.isCurrent())) return { document: primary };
      if (!Array.isArray(records) || records.length > 10 || records.some(record => !validQqRecord(record))) fail('QQ Music 搜索结果无效。');
      const matches = records.filter(record => strict(record.trackName) === strict(track.title) && strict(record.artistName) === strict(track.artist)
        && strict(record.albumName) === strict(track.album) && Math.abs(record.duration - track.duration) <= 2);
      if (matches.length !== 1) return { document: failed('not-found', { reason: matches.length > 1 ? 'selection-required' : 'no-match', candidateCount: records.length }),
        definitiveMiss: primaryMiss && records.length === 0, primaryError: primary.error };
      const record = await fallbackClient.get(matches[0], context);
      if (context.signal.aborted || !(await context.isCurrent())) return { document: primary };
      // Do not trust a custom/injected adapter to substitute a different version.
      if (!sameQqVersion(record, matches[0])) fail('QQ Music 返回了不同的歌曲记录。');
      return { document: { ...recordDocument(record, trackId), ...provenance } };
    } catch (error) { return { document: failed(error.status || 'network-error', { error: error.message, errorCode: error.code }) }; }
  }
  function rememberedMiss(trackId, key) {
    const miss = noMatches.get(trackId);
    if (!miss || miss.key !== key || performance.now() >= miss.expiresAt) {
      noMatches.delete(trackId);
      return null;
    }
    return decorate(miss.document, trackId);
  }
  function rememberMiss(trackId, key, document) {
    noMatches.delete(trackId);
    if (noMatches.size >= 128) noMatches.delete(noMatches.keys().next().value);
    noMatches.set(trackId, { key, document: clone(document), expiresAt: performance.now() + NO_MATCH_TTL_MS });
  }
  async function resolve({ trackId, force = false }, { bypassManual = false, allowOnline = true } = {}) {
    await initialize();
    assertTrackId(trackId);
    if (!bypassManual && manualPending.has(trackId)) return manualPending.get(trackId);
    if (!force && pending.has(trackId)) return pending.get(trackId);
    if (force) noMatches.delete(trackId);
    const token = revision(trackId);
    const operation = (async () => {
      const track = await trackFor(trackId);
      const binding = await boundDocument(trackId, () => contextCurrent(trackId, token, track));
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', {superseded: true, reason: 'track-changed'});
      if (!current(trackId, token)) return superseded(trackId);
      if (binding) return binding;
      const local = await localDocument(track, trackId);
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      if (!current(trackId, token)) return superseded(trackId);
      if (local && SUCCESS.has(local.status)) return decorate(local, trackId, { local: true });
      const context = scope(trackId, 'resolve', () => contextCurrent(trackId, token, track));
      const embedded = await embeddedDocument(track, trackId, context);
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      if (!current(trackId, token)) return superseded(trackId);
      if (embedded && !embedded.warning) return decorate(embedded, trackId, { local: true });
      // Add diagnostics only to the requested result, after any cache writes.
      const withSourceDiagnostics = (document, primaryFailure) => {
        const warnings = embedded?.warning ? { embeddedWarning: embedded.warning } : null;
        if (!local || SUCCESS.has(document.status)) return warnings ? { ...document, ...warnings } : document;
        const error = primaryFailure ?? document.error;
        if (document.status === 'not-found' && !error && document.reason !== 'selection-required') {
          return decorate(local, trackId, { local: true, reason: document.reason, ...warnings });
        }
        const localError = `本地歌词解析失败：${local.error}`;
        return { ...document, ...warnings, error: [error, localError].filter(Boolean).join('\n') };
      };
      const prefs = await settings();
      const settingsAtStart = onlineSettingsVersion;
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      if (!current(trackId, token)) return superseded(trackId);
      const cached = prefs.cacheEnabled ? cacheDocument(trackId, track) : null;
      if (cached && !force) return withSourceDiagnostics(cached);
      const blocked = onlineBlocked(prefs);
      if (blocked || !allowOnline) return withSourceDiagnostics(cached || empty(trackId, 'not-found', { reason: blocked || 'no-match' }));
      const key = metadataFingerprint(track);
      const miss = !force && prefs.cacheEnabled ? rememberedMiss(trackId, key) : null;
      if (miss) return withSourceDiagnostics(miss);
      const { signal } = context;
      const onlineCurrent = async () => !signal.aborted && !onlineBlocked(await settings()) && await context.isCurrent();
      let document, definitiveMiss, primaryError;
      try { ({ document, definitiveMiss, primaryError } = await onlineDocument(track, trackId, force ? { ...prefs, cacheEnabled: false } : prefs, { signal, isCurrent: onlineCurrent })); }
      catch (error) {
        document = empty(trackId, error.status || 'network-error', { error: error.message, errorCode: error.code });
      }
      if (!current(trackId, token)) return superseded(trackId);
      const latestPrefs = await settings();
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      if (!current(trackId, token)) return superseded(trackId);
      if (onlineBlocked(latestPrefs)) return withSourceDiagnostics((latestPrefs.cacheEnabled && cached) || empty(trackId, 'not-found', { reason: onlineBlocked(latestPrefs) }));
      if (SUCCESS.has(document.status) && latestPrefs.cacheEnabled) {
        try {
          await commit(next => { next.cache[trackId] = { metadataKey: key, document: { ...clone(document), fromCache: false }, storedAt: Date.now() }; },
            () => canCacheNetwork(context));
        } catch (error) { document.cacheWarning = `歌词可用，但缓存保存失败：${error.message}`; }
      }
      const publicationPrefs = await settings();
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      if (!current(trackId, token)) return superseded(trackId);
      const offlineCopy = publicationPrefs.cacheEnabled ? cached : null;
      if (onlineBlocked(publicationPrefs)) return withSourceDiagnostics(offlineCopy || empty(trackId, 'not-found', { reason: onlineBlocked(publicationPrefs) }));
      const primaryFailure = local && !document.error && primaryError ? `LRCLIB：${primaryError}` : undefined;
      const refreshErrors = ['parse-error', 'network-error'];
      const isRefreshError = refreshErrors.includes(document.status);
      if (offlineCopy && (isRefreshError || (!SUCCESS.has(document.status) && refreshErrors.includes(document.primaryStatus)))) {
        const usePrimaryRefreshError = local && !isRefreshError;
        document = { ...offlineCopy, refreshStatus: usePrimaryRefreshError ? document.primaryStatus : document.status,
          error: primaryFailure ?? document.error, errorCode: usePrimaryRefreshError ? document.errorCode ?? document.primaryErrorCode : document.errorCode,
          ...(document.primaryStatus ? { primaryStatus: document.primaryStatus, primaryErrorCode: document.primaryErrorCode } : {}) };
      }
      if (definitiveMiss && !offlineCopy && publicationPrefs.cacheEnabled && settingsAtStart === onlineSettingsVersion && !storageInvalidated) rememberMiss(trackId, key, document);
      return withSourceDiagnostics(decorate(document, trackId, { fromCache: !!document.fromCache }), primaryFailure);
    })();
    // Offset acknowledgements can use local and downloaded documents. They
    // must never become the request a foreground resolve joins for network work.
    if (allowOnline) pending.set(trackId, operation);
    try { return await operation; }
    finally {
      if (current(trackId, token)) cancelScope(trackId, 'resolve');
      if (pending.get(trackId) === operation) pending.delete(trackId);
    }
  }
  async function search({ trackId, query, source = 'lrclib' } = {}) {
    await initialize();
    assertTrackId(trackId);
    if (!['lrclib', 'qq'].includes(source)) throw new Error('请选择 LRCLIB 或 QQ Music 歌词来源。');
    if (query !== undefined && (typeof query !== 'string' || query.length > 500)) throw new Error('搜索词需为最多 500 字符的文本。');
    const token = (searchRevisions.get(trackId) || 0) + 1;
    cancelScope(trackId, 'search'); cancelScope(trackId, 'preview');
    searchRevisions.set(trackId, token);
    previewRevisions.set(trackId, (previewRevisions.get(trackId) || 0) + 1);
    recentCandidates.delete(trackId);
    const track = await trackFor(trackId);
    const explicit = typeof query === 'string' ? query.trim() : '';
    if (explicit.length > 500) throw new Error('搜索词最多 500 字符。');
    const result = { trackId, query: explicit || null, provider: source, source: source === 'qq' ? QQ_SOURCE : 'LRCLIB',
      sourceUrl: source === 'qq' ? 'https://y.qq.com/' : 'https://lrclib.net/docs', results: [], fromCache: false };
    const stale = () => ({ ...result, status: 'not-found', superseded: true, reason: 'superseded' });
    const active = () => searchRevisions.get(trackId) === token && !closed;
    const prefs = await settings();
    if (!active()) return stale();
    if (onlineBlocked(prefs)) return { ...result, status: 'not-found', reason: onlineBlocked(prefs) };
    if (source === 'qq' && !fallbackClient) return { ...result, status: 'not-found', reason: 'source-unavailable' };
    if (!explicit && !track.title) return { ...result, status: 'not-found', reason: 'missing-metadata' };
    if (source === 'qq' && !explicit && !track.artist) return { ...result, status: 'not-found', reason: 'missing-metadata' };
    try {
      const context = scope(trackId, 'search', async () => active() && await sameTrack(trackId, track) && active());
      const found = await (source === 'qq' ? queryQqRecords : queryRecords)(track, explicit, prefs, context);
      if (!active() || !(await sameTrack(trackId, track)) || !active()) return stale();
      const latestPrefs = await settings();
      if (!active() || !(await sameTrack(trackId, track)) || !active()) return stale();
      if (onlineBlocked(latestPrefs)) return { ...result, status: 'not-found', reason: onlineBlocked(latestPrefs) };
      const candidates = found.records.map(recordCandidate);
      if (source === 'qq') lruSet(recentCandidates, trackId, { metadataKey: metadataFingerprint(track), records: found.records }, 32);
      return { ...result, status: candidates.length ? 'ready' : 'not-found', results: candidates, fromCache: found.fromCache };
    } catch (error) {
      if (!active() || !(await sameTrack(trackId, track)) || !active()) return stale();
      return { ...result, status: error.status || 'network-error', error: error.message, errorCode: error.code };
    }
  }
  function candidateId(candidate) {
    const value = candidate?.sourceId ?? (/^lrclib:\d+$/.test(String(candidate?.id)) ? String(candidate.id).slice(7) : candidate?.id);
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1 || (candidate?.source && !['lrclib', 'LRCLIB'].includes(candidate.source))
      || (candidate?.provider && candidate.provider !== 'lrclib') || (candidate?.sourceKey && candidate.sourceKey !== `lrclib:${id}`)
      || (String(candidate?.id).includes(':') && candidate.id !== `lrclib:${id}`)) throw new Error('请选择有效的 LRCLIB 搜索结果。');
    return id;
  }
  function selectCandidate(trackId, candidate) {
    const isQq = candidate?.provider === 'qq' || ['qq', QQ_SOURCE].includes(candidate?.source)
      || [candidate?.id, candidate?.sourceId, candidate?.sourceKey].some(value => typeof value === 'string' && value.startsWith('qq:'));
    if (!isQq) return { provider: 'lrclib', id: candidateId(candidate) };
    if (!/^qq:[A-Za-z0-9]{5,40}$/.test(candidate?.sourceId || '') || candidate?.provider !== 'qq' || candidate?.source !== QQ_SOURCE
      || candidate?.id !== candidate.sourceId || candidate?.sourceKey !== candidate.sourceId) throw new Error('请选择有效的 QQ Music 搜索结果，QQ ID 不能作为 LRCLIB ID。');
    const recent = lruGet(recentCandidates, trackId);
    const record = recent?.records.find(record => record.id === candidate.sourceId);
    if (!record) throw Object.assign(new Error('QQ Music 歌词候选已过期，请重新搜索。'), { code: 'LYRICS_CANDIDATE_EXPIRED' });
    const expected = recordCandidate(record);
    if (['id', 'provider', 'source', 'sourceId', 'sourceKey', 'sourceUrl', 'title', 'artist', 'album', 'duration'].some(key => candidate[key] !== expected[key])) throw new Error('QQ Music 歌词候选的 ID 或版本信息不一致，请重新搜索。');
    return { provider: 'qq', id: record.id, record, metadataKey: recent.metadataKey };
  }
  async function candidateDocument({ trackId, candidate, selection, track }, context) {
    const selected = selection || selectCandidate(trackId, candidate), { id, provider } = selected;
    if (provider === 'qq' && selected.metadataKey !== metadataFingerprint(track)) throw Object.assign(new Error('曲目信息已改变，请重新搜索 QQ Music 歌词。'), { code: 'LYRICS_CANDIDATE_EXPIRED' });
    const prefs = await settings();
    const key = provider === 'qq' ? id : `lrclib:${id}`;
    const sourceFields = provider === 'qq' ? { source: QQ_SOURCE, provider: 'qq' } : {};
    let record = prefs.cacheEnabled ? lruGet(recordCache, key) : null;
    if (record && provider === 'qq' && !sameQqVersion(record, selected.record)) { recordCache.delete(key); record = null; }
    const fromCache = !!record;
    if (!record && onlineBlocked(prefs)) return empty(trackId, 'not-found', { ...sourceFields, reason: onlineBlocked(prefs) });
    if (provider === 'qq' && !fallbackClient && !record) return empty(trackId, 'not-found', { ...sourceFields, reason: 'source-unavailable' });
    try {
      if (!record) record = provider === 'qq' ? await fallbackClient.get(clone(selected.record), context) : await client.request(`get/${id}`, {}, context);
      if (!record) return empty(trackId, 'not-found', { ...sourceFields, reason: 'no-match' });
      if (record.id !== id) fail('歌词源返回了不同的歌曲 ID。');
      if (provider === 'qq' && !sameQqVersion(record, selected.record)) fail('QQ Music 返回了不同的歌曲记录。');
      const latestPrefs = await settings();
      if (!fromCache && onlineBlocked(latestPrefs)) return empty(trackId, 'not-found', { ...sourceFields, reason: onlineBlocked(latestPrefs) });
      if (latestPrefs.cacheEnabled && !context.signal.aborted && await context.isCurrent() && !context.signal.aborted) lruSet(recordCache, key, record);
      return decorate(recordDocument(record, trackId), trackId, { preview: true, fromCache });
    } catch (error) { return empty(trackId, error.status || 'network-error', { ...sourceFields, error: error.message, errorCode: error.code }); }
  }
  async function preview({ trackId, candidate }) {
    await initialize();
    assertTrackId(trackId);
    const token = (previewRevisions.get(trackId) || 0) + 1;
    cancelScope(trackId, 'preview');
    previewRevisions.set(trackId, token);
    const track = await trackFor(trackId);
    if (previewRevisions.get(trackId) !== token || closed) return empty(trackId, 'not-found', { preview: true, superseded: true, reason: 'superseded' });
    const document = await candidateDocument({ trackId, candidate, track }, scope(trackId, 'preview', async () => previewRevisions.get(trackId) === token && !closed && await sameTrack(trackId, track)));
    if (previewRevisions.get(trackId) !== token || closed || !(await sameTrack(trackId, track)) || previewRevisions.get(trackId) !== token) return empty(trackId, 'not-found', { preview: true, superseded: true, reason: 'superseded' });
    return document;
  }
  async function bind({ trackId, candidate }) {
    await initialize();
    if (!storageWritable) throw storageError();
    assertTrackId(trackId);
    // Capture the server-owned QQ record before another manual search can
    // invalidate the public selection. The private bind keeps its own lifetime.
    const selection = selectCandidate(trackId, candidate);
    const token = revision(trackId);
    invalidateSelection(trackId);
    const operation = (async () => {
      const track = await trackFor(trackId);
      if (!current(trackId, token)) return superseded(trackId);
      const document = await candidateDocument({ trackId, candidate, selection, track }, scope(trackId, 'resolve', () => contextCurrent(trackId, token, track)));
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      if (!SUCCESS.has(document.status)) return document;
      delete document.preview;
      const committed = await commit(next => { next.bindings[trackId] = { document: { ...document, bound: true }, savedAt: Date.now() }; }, () => contextCurrent(trackId, token, track));
      if (!current(trackId, token)) return superseded(trackId);
      if (!committed || !(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      const bound = await boundDocument(trackId, () => contextCurrent(trackId, token, track));
      if (!current(trackId, token)) return superseded(trackId);
      if (!bound || !(await sameTrack(trackId, track))) return empty(trackId, 'not-found', {superseded: true, reason: 'track-changed'});
      if (!current(trackId, token)) return superseded(trackId);
      noMatches.delete(trackId);
      return bound;
    })();
    manualPending.set(trackId, operation);
    try { return await operation; }
    finally { if (manualPending.get(trackId) === operation) manualPending.delete(trackId); }
  }
  async function importFile({ trackId, path: filePath }) {
    await initialize();
    if (!storageWritable) throw storageError();
    assertTrackId(trackId);
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('请选择本地歌词文件。');
    if (!supportedFormats.includes(path.extname(filePath).slice(1).toLowerCase())) throw new Error('不支持此歌词文件扩展名。');
    const token = revision(trackId);
    invalidateSelection(trackId);
    const operation = (async () => {
      const track = await trackFor(trackId);
      let document;
      try {
        document = await readFileDocument(filePath, trackId, track.duration ? track.duration * 1000 : undefined, '手动导入');
        document = await attachSidecarTranslation(document, path.join(path.dirname(filePath), path.basename(filePath, path.extname(filePath))), track.duration ? track.duration * 1000 : undefined);
      } catch (error) { document = empty(trackId, 'parse-error', { source: '手动导入', local: true, error: error.message, errorCode: error.code }); }
      if (!current(trackId, token)) return superseded(trackId);
      if (!(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      if (!SUCCESS.has(document.status)) return decorate(document, trackId, { local: true });
      const committed = await commit(next => { next.bindings[trackId] = { document: { ...document, bound: true }, savedAt: Date.now() }; }, () => contextCurrent(trackId, token, track));
      if (!current(trackId, token)) return superseded(trackId);
      if (!committed || !(await sameTrack(trackId, track))) return empty(trackId, 'not-found', { superseded: true, reason: 'track-changed' });
      const bound = await boundDocument(trackId, () => contextCurrent(trackId, token, track));
      if (!current(trackId, token)) return superseded(trackId);
      if (!bound || !(await sameTrack(trackId, track))) return empty(trackId, 'not-found', {superseded: true, reason: 'track-changed'});
      if (!current(trackId, token)) return superseded(trackId);
      noMatches.delete(trackId);
      return bound;
    })();
    manualPending.set(trackId, operation);
    try { return await operation; }
    finally { if (manualPending.get(trackId) === operation) manualPending.delete(trackId); }
  }
  async function setOffset({ trackId, offsetMs }) {
    await initialize();
    if (!storageWritable) throw storageError();
    await trackFor(trackId);
    if (typeof offsetMs !== 'number' || !Number.isFinite(offsetMs) || Math.abs(offsetMs) > 600000) throw new Error('偏移量必须在 -600000 到 600000 毫秒之间。');
    const value = Math.round(offsetMs);
    const committed = await commit(next => { if (value === 0) delete next.offsets[trackId]; else next.offsets[trackId] = value; });
    if (!committed) throw Object.assign(new Error('偏移保存请求已取消。'), { code: 'CANCELLED' });
    // Saving and re-reading the current lyric are separate outcomes. Once the
    // transaction committed, a removed track/read failure cannot be reported as
    // a failed save, nor justify returning a body from the previous selection.
    try {
      const generation = revisions.get(trackId);
      const track = await trackFor(trackId);
      const selectionCurrent = async () => !closed && revisions.get(trackId) === generation && !manualPending.has(trackId)
        && !pending.has(trackId) && await sameTrack(trackId, track) && revisions.get(trackId) === generation;
      const bound = await boundDocument(trackId, selectionCurrent);
      const latestTrack = await trackFor(trackId);
      let document;
      if (manualPending.has(trackId) || pending.has(trackId) || revisions.get(trackId) !== generation) document = await resolve({ trackId });
      else if (bound && metadataFingerprint(latestTrack) === metadataFingerprint(track)) document = bound;
      else document = await resolve({ trackId }, { allowOnline: false });
      return { ...document, offsetMs: offset(trackId), offsetCommitted: true };
    } catch {
      return empty(trackId, 'not-found', { reason: 'offset-read-failed', offsetCommitted: true, offsetWarning: '偏移已保存，当前歌词暂时无法重新读取。' });
    }
  }
  async function unbind({ trackId }) {
    await initialize();
    if (!storageWritable) throw storageError();
    await trackFor(trackId);
    const token = revision(trackId);
    invalidateSelection(trackId);
    const operation = (async () => {
      await commit(next => { delete next.bindings[trackId]; }, () => current(trackId, token));
      if (!current(trackId, token)) return superseded(trackId);
      noMatches.delete(trackId);
      pending.delete(trackId);
      return resolve({ trackId }, { bypassManual: true });
    })();
    manualPending.set(trackId, operation);
    try { return await operation; }
    finally { if (manualPending.get(trackId) === operation) manualPending.delete(trackId); }
  }
  async function close() {
    closed = true;
    client.close();
    fallbackClient?.close();
    embeddedReader.close();
    for (const controller of requestScopes.values()) controller.abort();
    requestScopes.clear();
    await storageTail;
    clearBindingBodies();
    recordCache.clear(); searchCache.clear(); recentCandidates.clear(); noMatches.clear();
  }
  return { supportedFormats: [...supportedFormats], initialize, resolve, search, preview, bind, importFile, setOffset, unbind, close };
}

function createSearchingDocument(trackId) {
  return { trackId, status: 'searching', kind: 'none', source: 'LRCLIB', lines: [], offsetMs: 0, fromCache: false, local: false, bound: false };
}

module.exports = { createLyricsService, supportedFormats, parseLyrics, parseLrc, parseYrc, parseQrc, parseSrt, alignTranslation, decodeLyricBuffer, candidateMatchesTrack, createLrclibClient, createSearchingDocument, LyricsError };
