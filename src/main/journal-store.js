'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const {Worker} = require('node:worker_threads');
const {isAssetId} = require('./edition-overrides');
const {writeProtectedExport} = require('./hifi-report');
const {evaluateSignalVerdict} = require('./signal-verdict');
const {sanitizePublicAnchor} = require('./journal-anchor');

const JOURNAL_SCHEMA_VERSION = 1;
const MAX_JOURNAL_BODY_CHARS = 2000;
const MAX_JOURNAL_BODY_BYTES = 8192;
const MAX_JOURNAL_EDITION_ASSETS = 100;
const MAX_JOURNAL_ENTRIES = 10000;
const MAX_JOURNAL_TOTAL_BYTES = 80 * 1024 * 1024;
const SNAPSHOT_KEYS = ['deviceDisplayName', 'outputMode', 'sampleRate', 'bitsPerSample', 'transport', 'bitPerfect', 'deemphasisApplied', 'peqPresetName', 'loudnessMode', 'positionSec'];
const OUTPUT_MODES = new Set(['default', 'wasapi-exclusive', 'wasapi-shared', 'alsa-hw']);
const LOUDNESS_MODES = new Set(['off', 'track', 'album']);
const TRANSPORTS = new Set(['PCM', 'DSD', 'DoP', 'owned-stdio']);
const MESSAGES = {
  ERR_STILL_BAD_INPUT: '听音手帐参数无效。',
  ERR_JOURNAL_LIMIT: '听音手帐已达到数量或体积上限，旧记录已保留。',
  ERR_JOURNAL_REVISION: '手帐已被其他窗口更新，请刷新后重试。',
  ERR_JOURNAL_NOT_FOUND: '未找到该手帐条目。',
  ERR_JOURNAL_UNAVAILABLE: '听音手帐当前不可用，原文件已保留。',
  ERR_REPORT_DESTINATION: '导出目标路径无效或不受允许。',
  ERR_REPORT_WRITE: '手帐导出写入失败。'
};

function journalEnabled() {return process.env.STILL_JOURNAL !== '0';}
function journalFailure(code, message = MESSAGES[code] || MESSAGES.ERR_JOURNAL_UNAVAILABLE) {
  return Object.assign(new Error(message), {code});
}
function badInput() {return journalFailure('ERR_STILL_BAD_INPUT');}
function bounded(value, fallback, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : fallback;
}
function acceptJournalFields(input, required, optional = []) {
  const value = input == null ? {} : input;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badInput();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw badInput();
  const allowed = new Set([...required, ...optional]);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key)) throw badInput();
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, 'value')) throw badInput();
  }
  for (const key of required) if (!Object.hasOwn(value, key)) throw badInput();
  return value;
}
function isEntryId(value) {return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/u.test(value);}
function isEditionKey(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 200 && !/[\p{Cc}\p{Cf}\\/]/u.test(value);
}
function validateJournalBody(value) {
  if (typeof value !== 'string') throw badInput();
  const stripped = value.replace(/[\p{Cc}\p{Cf}]/gu, char => char === '\t' || char === '\n' || char === '\r' ? char : '');
  const text = stripped.trim();
  if (!text || [...text].length > MAX_JOURNAL_BODY_CHARS || Buffer.byteLength(text, 'utf8') > MAX_JOURNAL_BODY_BYTES) throw badInput();
  return text;
}
function cleanText(value, max = 500) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return [...text].slice(0, max).join('');
}
function emptySnapshot() {
  return Object.freeze({deviceDisplayName: null, outputMode: null, sampleRate: null, bitsPerSample: null, transport: null,
    bitPerfect: null, deemphasisApplied: null, peqPresetName: null, loudnessMode: null, positionSec: null});
}
function safeDisplay(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  if (!text || [...text].length > 160) return null;
  if (/[\\/]|deviceId|serial|answer|blind|\babx\b/iu.test(text)) return null;
  if (/^[a-z]:/iu.test(text) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu.test(text)) return null;
  if (/[0-9a-f]{32,}/iu.test(text)) return null;
  return text;
}
function finiteInt(value, min, max) {return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;}
function isPublicSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length > 0 && keys.every(key => typeof key === 'string' && SNAPSHOT_KEYS.includes(key));
}
function fromPublic(value) {
  const position = Number.isFinite(value.positionSec) && value.positionSec >= 0 && value.positionSec <= 86400 * 7
    ? Math.round(value.positionSec * 1000) / 1000 : null;
  return Object.freeze({
    deviceDisplayName: safeDisplay(value.deviceDisplayName),
    outputMode: OUTPUT_MODES.has(value.outputMode) ? value.outputMode : null,
    sampleRate: finiteInt(value.sampleRate, 1, 768000),
    bitsPerSample: finiteInt(value.bitsPerSample, 1, 64),
    transport: TRANSPORTS.has(value.transport) ? value.transport : null,
    bitPerfect: typeof value.bitPerfect === 'boolean' ? value.bitPerfect : null,
    deemphasisApplied: typeof value.deemphasisApplied === 'boolean' ? value.deemphasisApplied : null,
    peqPresetName: safeDisplay(value.peqPresetName),
    loudnessMode: LOUDNESS_MODES.has(value.loudnessMode) ? value.loudnessMode : null,
    positionSec: position
  });
}
function fromPlayer(state) {
  const signal = state.signalPath && typeof state.signalPath === 'object' ? state.signalPath : null;
  const source = signal?.source && typeof signal.source === 'object' ? signal.source : null;
  const output = state.output && typeof state.output === 'object' ? state.output : null;
  const dsd = state.dsdTransport && typeof state.dsdTransport === 'object' ? state.dsdTransport : null;
  let transport = null;
  if (dsd?.route === 'dop') transport = 'DoP';
  else if (dsd && (dsd.source || dsd.route === 'asio-native')) transport = 'DSD';
  else if (source && typeof source.format === 'string' && /^(?:PCM|S\d|U\d|F\d|FLAC|IEEE_FLOAT)/iu.test(source.format)) transport = 'PCM';
  const verdict = evaluateSignalVerdict(state);
  const bitPerfect = verdict.bitPerfect;
  const deemphasis = typeof state.deemphasisApplied === 'boolean' ? state.deemphasisApplied
    : typeof state.pcmProcessing?.deemphasisApplied === 'boolean' ? state.pcmProcessing.deemphasisApplied : null;
  const position = Number.isFinite(state.position) && state.position >= 0 ? state.position : null;
  return fromPublic({
    deviceDisplayName: safeDisplay(output?.name) || safeDisplay(state.deviceDisplayName),
    outputMode: OUTPUT_MODES.has(signal?.mode) ? signal.mode : OUTPUT_MODES.has(output?.mode) ? output.mode : null,
    sampleRate: finiteInt(source?.sampleRate, 8000, 768000),
    bitsPerSample: finiteInt(source?.bitsPerSample, 1, 64),
    transport, bitPerfect, deemphasisApplied: deemphasis,
    peqPresetName: safeDisplay(state.peqPresetName) || safeDisplay(state.pcmPolicy?.peq?.name),
    loudnessMode: LOUDNESS_MODES.has(state.pcmPolicy?.loudness?.mode) ? state.pcmPolicy.loudness.mode : null,
    positionSec: position
  });
}
function sanitizePlaybackSnapshot(input) {
  if (isPublicSnapshot(input)) return fromPublic(input);
  if (!input || typeof input !== 'object' || input.matched !== true || !input.player || typeof input.player !== 'object') return emptySnapshot();
  return fromPlayer(input.player);
}
function playbackIsProven(state, target = {}) {
  if (!state || state.available !== true || !['playing', 'paused'].includes(state.state)) return false;
  if (state.source && state.source !== 'local') return false;
  if (state.controlUncertain || state.stale || state.error || state.conflictingSources) return false;
  const assetId = state.currentTrack?.assetId;
  const assetIds = Array.isArray(target.assetIds) ? target.assetIds : [];
  if (!isAssetId(assetId) || !assetIds.includes(assetId)) return false;
  if (target.targetKind === 'edition' && target.editionKey && state.currentTrack?.editionKey && state.currentTrack.editionKey !== target.editionKey) return false;
  const signal = state.signalPath || state.submittedSignalPath;
  if (!signal || typeof signal !== 'object') return false;
  if (state.submittedSignalPath && (!Number.isSafeInteger(state.submittedSignalPath.token) || state.submittedSignalPath.token < 1 ||
      !Number.isSafeInteger(state.submittedSignalPath.epoch) || state.submittedSignalPath.epoch < 1)) return false;
  return true;
}
function provePlaybackSnapshot(state, target) {
  return sanitizePlaybackSnapshot({matched: playbackIsProven(state, target), player: state});
}
function escapeMarkdown(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, char => {
    if (char === '\n') return '&#10;';
    if (char === '\r') return '&#13;';
    if (char === '\t') return '&#9;';
    return '';
  }).replace(/[&<>`*_{}[\]()#!|~]/gu, char => `&#${char.codePointAt(0)};`);
}
function formatJournalMarkdown(entries) {
  const rows = Array.isArray(entries) ? entries : [];
  const lines = ['# STILL 听音手帐', ''];
  rows.forEach((row, index) => {
    lines.push(`## ${index + 1}. ${escapeMarkdown(row?.titleSnapshot || '手帐')}`, '');
    for (const [key, value] of [['entryId', row?.entryId], ['targetKind', row?.targetKind], ['artist', row?.artistSnapshot],
      ['album', row?.albumSnapshot], ['editionHint', row?.editionHint], ['orphaned', row?.orphaned], ['revision', row?.revision],
      ['createdAt', row?.createdAt], ['updatedAt', row?.updatedAt], ['assetIds', (row?.assetIds || []).join(', ')]]) {
      lines.push(`- **${key}**: ${escapeMarkdown(value ?? '')}`);
    }
    const snap = row?.playbackSnapshot && typeof row.playbackSnapshot === 'object' ? fromPublic(row.playbackSnapshot) : null;
    if (snap && SNAPSHOT_KEYS.some(k => snap[k] !== null)) {
      const snapParts = [];
      if (snap.deviceDisplayName !== null) snapParts.push(`device=${snap.deviceDisplayName}`);
      if (snap.outputMode !== null) snapParts.push(`outputMode=${snap.outputMode}`);
      if (snap.sampleRate !== null) snapParts.push(`sampleRate=${snap.sampleRate}`);
      if (snap.bitsPerSample !== null) snapParts.push(`bitsPerSample=${snap.bitsPerSample}`);
      if (snap.transport !== null) snapParts.push(`transport=${snap.transport}`);
      if (snap.bitPerfect !== null) snapParts.push(`bitPerfect=${snap.bitPerfect}`);
      if (snap.deemphasisApplied !== null) snapParts.push(`deemphasisApplied=${snap.deemphasisApplied}`);
      if (snap.peqPresetName !== null) snapParts.push(`peqPresetName=${snap.peqPresetName}`);
      if (snap.loudnessMode !== null) snapParts.push(`loudnessMode=${snap.loudnessMode}`);
      if (snap.positionSec !== null) snapParts.push(`positionSec=${snap.positionSec}`);
      if (snapParts.length) {
        lines.push(`- **playbackSnapshot**: ${escapeMarkdown(snapParts.join('; '))}`);
      }
    }
    const anchor = sanitizePublicAnchor(row?.anchor);
    if (anchor) {
      lines.push(`- **timeAnchor**: ${escapeMarkdown(`${anchor.sourceKind}; positionSec=${anchor.positionSec}`)}`);
    }
    lines.push('', escapeMarkdown(row?.body || ''), '');
  });
  return lines.join('\n');
}
function reportFailure(error) {
  const type = ['ERR_REPORT_DESTINATION', 'EEXIST', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error?.code) ? 'DESTINATION' : 'WRITE';
  return journalFailure(`ERR_REPORT_${type}`);
}
function createJournalStore({dataDir, persistUIState = true, getRestricted = () => false, maxEntries, maxTotalBytes,
  showSaveDialog, io, now} = {}) {
  const file = typeof dataDir === 'string' && dataDir ? path.join(dataDir, 'journal.sqlite') : null;
  const entryCap = bounded(maxEntries, MAX_JOURNAL_ENTRIES, MAX_JOURNAL_ENTRIES);
  const byteCap = bounded(maxTotalBytes, MAX_JOURNAL_TOTAL_BYTES, MAX_JOURNAL_TOTAL_BYTES);
  let worker, workerWrite = false, sequence = 0, closed = false, corrupted = false, clock = 0, chain = Promise.resolve();
  let done = Promise.resolve();
  const pending = new Map();
  function stamp() {
    if (typeof now === 'function') {
      const value = now();
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) throw badInput();
      return value;
    }
    const ms = Math.max(Date.now(), clock + 1);
    clock = ms;
    return new Date(ms).toISOString();
  }
  function writable() {return Boolean(file) && !closed && !corrupted && journalEnabled() && persistUIState !== false && getRestricted() !== true;}
  function emptyList(unavailable = false) {
    return {items: [], nextCursor: null, total: 0, available: !unavailable, ...(unavailable ? {corrupted: true} : {}),
      readOnly: unavailable || !writable(), enabled: journalEnabled()};
  }
  function publish(row, live) {
    const assetIds = Array.isArray(row.assetIds) ? row.assetIds.filter(isAssetId) : [];
    const playback = row.playbackSnapshot == null ? null : sanitizePlaybackSnapshot(row.playbackSnapshot);
    const anchor = row.anchor ? sanitizePublicAnchor(row.anchor) : null;
    return {entryId: row.entryId, targetKind: row.targetKind, assetIds,
      titleSnapshot: cleanText(row.titleSnapshot), artistSnapshot: cleanText(row.artistSnapshot), albumSnapshot: cleanText(row.albumSnapshot),
      editionHint: cleanText(row.editionHint, 200) || null, body: typeof row.body === 'string' ? row.body : '',
      revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt, playbackSnapshot: playback,
      ...(anchor ? {anchor} : {}),
      orphaned: assetIds.length === 0 || assetIds.every(id => !live.has(id))};
  }
  function failPending(code) {
    for (const entry of pending.values()) entry.reject(journalFailure(code));
    pending.clear();
  }
  function start(write, allowCreate) {
    worker = new Worker(require.resolve('./journal-store-worker'), {
      workerData: {file, write, allowCreate, maxEntries: entryCap, maxTotalBytes: byteCap}
    });
    worker.unref?.();
    workerWrite = write;
    worker.on('message', message => {
      if (!message?.id) {
        if (message?.fatal) {
          if (message.corrupted === true) corrupted = true;
          failPending('ERR_JOURNAL_UNAVAILABLE');
        }
        return;
      }
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.corrupted === true || message.result?.corrupted === true) corrupted = true;
      if (message.error) entry.reject(journalFailure(message.error));
      else entry.resolve(message.result);
    });
    worker.once('error', () => {corrupted = true; failPending('ERR_JOURNAL_UNAVAILABLE');});
    done = new Promise(resolve => worker.once('exit', () => {
      if (pending.size) failPending('ERR_JOURNAL_UNAVAILABLE');
      worker = null;
      resolve();
    }));
  }
  async function stopWorker() {
    if (!worker) return;
    const current = worker;
    const exited = done;
    try {current.postMessage({op: 'close'});} catch {void current.terminate();}
    const timer = setTimeout(() => {void current.terminate().catch(() => {});}, 1000);
    timer.unref?.();
    try {await exited;} finally {clearTimeout(timer);}
    worker = null;
    workerWrite = false;
  }
  async function kind() {
    if (!file) return 'absent';
    try {
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return 'blocked';
      return 'present';
    } catch (error) {
      if (error.code === 'ENOENT') return 'missing';
      return 'blocked';
    }
  }
  function enqueue(work) {
    const run = chain.then(work, work);
    chain = run.then(() => {}, () => {});
    return run;
  }
  async function send(op, value, {write = false, allowCreate = false} = {}) {
    if (closed) throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    if (corrupted) {
      if (op === 'list' || op === 'collect') return {corrupted: true, items: [], entries: []};
      throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    }
    const presence = await kind();
    if (presence === 'blocked') {
      corrupted = true;
      if (op === 'list' || op === 'collect') return {corrupted: true, items: [], entries: []};
      throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    }
    if (presence === 'missing' && !allowCreate) {
      if (op === 'list' || op === 'collect') return {missing: true, items: [], entries: []};
      throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    }
    if (!file || presence === 'absent') throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    if (worker && write && !workerWrite) await stopWorker();
    if (!worker) start(write, allowCreate && presence === 'missing');
    const id = ++sequence;
    const {promise, resolve, reject} = Promise.withResolvers();
    pending.set(id, {resolve, reject});
    try {worker.postMessage({id, op, value});}
    catch (error) {
      pending.delete(id);
      throw error;
    }
    return promise;
  }
  function queued(op, value, options) {return enqueue(() => send(op, value, options));}
  function liveSet(ids) {return new Set(Array.isArray(ids) ? ids.filter(isAssetId) : []);}
  async function list(query = {}) {
    acceptJournalFields(query, [], ['assetId', 'editionKey', 'editionHint', 'anyAssetIds', 'orphanedOnly', 'query', 'cursor', 'limit', 'liveAssetIds', 'entryId']);
    const limit = Object.hasOwn(query, 'limit') ? query.limit : 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw badInput();
    if (query.cursor != null && (typeof query.cursor !== 'string' || query.cursor.length > 512)) throw badInput();
    if (query.assetId != null && !isAssetId(query.assetId)) throw badInput();
    if (query.orphanedOnly != null && typeof query.orphanedOnly !== 'boolean') throw badInput();
    if (query.query != null && (typeof query.query !== 'string' || query.query.length > 200)) throw badInput();
    const result = await queued('list', {...query, limit});
    if (result?.corrupted) return emptyList(true);
    if (result?.missing || !result) return emptyList(false);
    const live = liveSet(query.liveAssetIds);
    return {items: result.items.map(row => publish(row, live)), nextCursor: result.nextCursor, total: result.total,
      available: true, readOnly: !writable(), enabled: journalEnabled(),
      ...(result.anchorCorrupted ? {anchorCorrupted: true} : {})};
  }
  async function getAnchor(entryId) {
    if (!isEntryId(entryId)) throw badInput();
    const result = await queued('getAnchor', {entryId});
    if (result?.corrupted) throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    if (result?.missing || !result?.anchor) return null;
    const raw = result.anchor;
    return {
      ...raw,
      playbackSnapshot: sanitizePlaybackSnapshot(raw.playbackSnapshot)
    };
  }
  async function collect(query = {}) {
    const result = await queued('collect', query);
    if (result?.corrupted) throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    if (result?.missing) return [];
    return (result.entries || []).map(row => publish(row, liveSet(query.liveAssetIds)));
  }
  function requireWrite() {
    if (!writable()) throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
  }
  async function save(input) {
    requireWrite();
    const body = validateJournalBody(input?.body);
    if (!['track', 'edition'].includes(input?.targetKind)) throw badInput();
    const at = stamp();
    if (input.entryId) {
      if (!isEntryId(input.entryId) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw badInput();
      return publish(await queued('update', {entryId: input.entryId, expectedRevision: input.expectedRevision, targetKind: input.targetKind, body, at}, {write: true}), liveSet(input.liveAssetIds));
    }
    if (!Array.isArray(input.assetIds) || input.assetIds.some(id => !isAssetId(id))) throw badInput();
    const assetIds = [...new Set(input.assetIds)];
    if (input.targetKind === 'track' ? assetIds.length !== 1 : assetIds.length < 1 || assetIds.length > MAX_JOURNAL_EDITION_ASSETS) {
      throw journalFailure(assetIds.length > MAX_JOURNAL_EDITION_ASSETS ? 'ERR_JOURNAL_LIMIT' : 'ERR_STILL_BAD_INPUT');
    }
    const created = await queued('insert', {
      targetKind: input.targetKind, assetIds, titleSnapshot: cleanText(input.titleSnapshot), artistSnapshot: cleanText(input.artistSnapshot),
      albumSnapshot: cleanText(input.albumSnapshot), editionHint: cleanText(input.editionHint, 200) || null, body, at,
      playbackSnapshot: input.playbackSnapshot ?? null,
      ...(input.anchor ? {anchor: input.anchor} : {})
    }, {write: true, allowCreate: true});
    return publish(created, liveSet(input.liveAssetIds || assetIds));
  }
  async function remove(input) {
    requireWrite();
    acceptJournalFields(input, ['entryId', 'expectedRevision']);
    if (!isEntryId(input.entryId) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw badInput();
    return queued('delete', {entryId: input.entryId, expectedRevision: input.expectedRevision}, {write: true});
  }
  async function exportJournal(input, {chooser, liveAssetIds} = {}) {
    if (!file || closed || corrupted || !journalEnabled()) throw journalFailure('ERR_JOURNAL_UNAVAILABLE');
    const parsed = acceptJournalFields(input, ['format', 'scope'], ['entryId']);
    if (!['md', 'json'].includes(parsed.format) || !['all', 'entry'].includes(parsed.scope)) throw badInput();
    if (parsed.scope === 'entry' ? !isEntryId(parsed.entryId) : Object.hasOwn(parsed, 'entryId')) throw badInput();
    const choose = chooser || showSaveDialog;
    if (typeof choose !== 'function') throw journalFailure('ERR_REPORT_DESTINATION');
    const rows = await collect({entryId: parsed.scope === 'entry' ? parsed.entryId : undefined, liveAssetIds});
    if (parsed.scope === 'entry' && rows.length !== 1) throw journalFailure('ERR_JOURNAL_NOT_FOUND');
    const bytes = Buffer.from(parsed.format === 'md' ? formatJournalMarkdown(rows) : `${JSON.stringify(rows, null, 2)}\n`);
    let choice;
    try {choice = await choose({defaultPath: `STILL-journal.${parsed.format}`, filters: [{name: 'STILL', extensions: [parsed.format]}]});}
    catch (error) {throw reportFailure(error);}
    if (!choice || choice.canceled || choice.cancelled) return {cancelled: true};
    try {await writeProtectedExport({io, file: choice.filePath, format: parsed.format, dataDir, bytes});}
    catch (error) {throw reportFailure(error);}
    return {saved: true};
  }
  function close() {
    if (closed) return done;
    closed = true;
    const current = worker;
    if (!current) return done;
    const exited = done;
    try {current.postMessage({op: 'close'});} catch {void current.terminate();}
    const timer = setTimeout(() => {void current.terminate().catch(() => {});}, 1000);
    timer.unref?.();
    return exited.finally(() => clearTimeout(timer));
  }
  return {list, save, delete: remove, collect, getAnchor, exportJournal, close, file: () => file};
}

module.exports = {JOURNAL_SCHEMA_VERSION, MAX_JOURNAL_BODY_CHARS, MAX_JOURNAL_BODY_BYTES, MAX_JOURNAL_EDITION_ASSETS,
  MAX_JOURNAL_ENTRIES, MAX_JOURNAL_TOTAL_BYTES, journalEnabled, journalFailure, acceptJournalFields, validateJournalBody,
  sanitizePlaybackSnapshot, provePlaybackSnapshot, formatJournalMarkdown, isEntryId, isEditionKey, createJournalStore};
