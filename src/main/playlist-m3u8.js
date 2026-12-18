'use strict';

const fs = require('node:fs/promises');
const {randomUUID} = require('node:crypto');
const path = require('node:path');
const {createMediaFileReader} = require('./media-file-safety');

const MAX_BYTES = 16 * 1024 * 1024, MAX_LINE = 32768, MAX_ITEMS = 20000;
const marker = '#STILL-SUBSONG:';
function invalid(message = '播放列表包含无效或不安全的本地路径。') {
  return Object.assign(new Error(message), {code: 'ERR_M3U8_INVALID'});
}

function localPath(value, base) {
  if (typeof value !== 'string' || !value || value.length > MAX_LINE || value !== value.trim() || /[\p{Cc}\u2028\u2029]/u.test(value) ||
      /^[\\/]{2}/u.test(value) || value.startsWith('#')) throw invalid();
  const win = process.platform === 'win32';
  const drive = win && /^[a-z]:[\\/]/iu.test(value);
  const tail = drive ? value.slice(2) : value;
  if (tail.includes(':') || (win && !drive && /^[\\/]/u.test(value)) || (!win && value.startsWith('\\'))) throw invalid();
  if (win && tail.split(/[\\/]/u).some(part => part !== '.' && part !== '..' &&
      (/[<>"|?*]|[. ]$/u.test(part) || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/iu.test(part)))) throw invalid();
  if (!base && !path.isAbsolute(value)) throw invalid();
  return base ? path.resolve(base, value) : path.resolve(value);
}

function missingEntry(original, base, subsong = 0) {
  if (!Number.isSafeInteger(subsong) || subsong < 0) throw invalid();
  const file = localPath(original, base && localPath(base));
  return {kind: 'missing', original, _base: path.isAbsolute(original) ? '' : base, _subsong: subsong, _file: file};
}

// Only inspect names and link ancestry. A playlist cannot grant permission to
// open, parse, index or play a referenced file outside the existing library.
async function inspectOptional(reader, file) {
  try {return (await reader.inspect(file)).identity;}
  catch (error) {if (error.code !== 'ENOENT') throw error; return null;}
}

async function readM3U8(filename, {fileSystem = fs} = {}) {
  const file = localPath(filename);
  if (!/^\.m3u8?$/iu.test(path.extname(file))) throw invalid('请选择 .m3u8 或 .m3u 文件。');
  const reader = createMediaFileReader({fileSystem});
  const {bytes} = await reader.read(file, {maxBytes: MAX_BYTES});
  let text;
  try {text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);}
  catch {throw invalid('播放列表必须是有效的 UTF-8 文本。');}
  const entries = [], checked = new Set();
  let subsong = null;
  // Avoid allocating millions of empty strings for a file of newlines.
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\n', start);
    let line = text.slice(start, end < 0 ? text.length : end);
    start = end < 0 ? text.length : end + 1;
    if (end >= 0 && line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length > MAX_LINE || /[\p{Cc}\u2028\u2029]/u.test(line)) throw invalid('播放列表包含超长行或控制字符。');
    if (!line.trim()) continue;
    if (line.startsWith('#STILL-SUBSONG')) {
      if (subsong !== null || !/^#STILL-SUBSONG:\d+$/u.test(line)) throw invalid('子曲目标记无效。');
      subsong = Number(line.slice(marker.length));
      continue;
    }
    if (line.startsWith('#')) continue;
    if (entries.length >= MAX_ITEMS) throw invalid('播放列表最多支持 20000 项。');
    const entry = missingEntry(line, path.dirname(file), subsong ?? 0);
    entries.push(entry);
    checked.add(entry._file);
    subsong = null;
  }
  if (subsong !== null) throw invalid('子曲目标记后缺少路径。');
  for (const target of checked) await inspectOptional(reader, target);
  return {name: path.basename(file, path.extname(file)), entries};
}

async function writeM3U8(filename, items, records, {fileSystem = fs, check = () => {}} = {}) {
  const filePath = localPath(filename), folder = path.dirname(filePath);
  if (path.extname(filePath).toLowerCase() !== '.m3u8') throw invalid('导出文件扩展名必须为 .m3u8。');
  if (items.length > MAX_ITEMS) throw invalid('播放列表最多支持 20000 项。');
  const reader = createMediaFileReader({fileSystem});
  await reader.assertDirectory(folder);
  const before = await inspectOptional(reader, filePath);
  const lines = ['#EXTM3U'], checked = new Set();
  let missingCount = 0, length = 8;
  function append(line) {
    length += Buffer.byteLength(line) + 1;
    if (line.length > MAX_LINE || length > MAX_BYTES) throw invalid('导出播放列表超过大小限制。');
    lines.push(line);
  }
  for (const item of items) {
    const track = item.kind === 'track' ? records.get(item.trackId) : null;
    if (!track && item.kind !== 'missing') throw invalid('曲库条目已改变，请刷新后重试。');
    const original = track ? track.path : item.original;
    const subsong = track ? track.subsong : item._subsong;
    if (!Number.isSafeInteger(subsong) || subsong < 0) throw invalid('子曲目标记无效。');
    checked.add(localPath(original, track ? undefined : folder));
    if (track) {
      const text = [track.artist, track.title].filter(Boolean).join(' - ').replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
      append(`#EXTINF:${track.duration > 0 ? Math.round(track.duration) : -1},${text}`);
    } else {missingCount++; append('#EXTINF:-1,');}
    if (subsong) append(marker + subsong);
    append(original);
  }
  for (const target of checked) await inspectOptional(reader, target);
  const temporary = path.join(folder, `.still-${randomUUID()}.tmp`);
  let handle, created;
  const owned = stat => created && stat?.ino === created.ino && stat.dev === created.dev;
  try {
    check();
    await reader.assertDirectory(folder);
    handle = await fileSystem.open(temporary, 'wx', 0o600);
    created = await handle.stat({bigint: true});
    const bytes = Buffer.from(lines.join('\n') + '\n', 'utf8');
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close(); handle = null;
    const written = await reader.read(temporary, {maxBytes: MAX_BYTES});
    if (!written.bytes.equals(bytes) || await inspectOptional(reader, filePath) !== before) throw invalid('导出目标已改变。');
    const named = await reader.inspect(temporary);
    if (!owned(named.stat) || named.identity !== written.identity) throw invalid('临时播放列表已改变。');
    check();
    await fileSystem.rename(temporary, filePath);
    created = false;
    return {saved: true, filePath, exportedCount: items.length, missingCount};
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (created) {
      const named = await reader.inspect(temporary).catch(() => null);
      if (owned(named?.stat)) await fileSystem.unlink(temporary).catch(() => {});
    }
  }
}

module.exports = {missingEntry, readM3U8, writeM3U8};
