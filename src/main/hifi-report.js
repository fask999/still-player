'use strict';

const fs = require('node:fs/promises');
const {lstatSync, unlinkSync} = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const finite = n => Number.isFinite(n) ? n : null;
const text = value => typeof value !== 'string' || /[\\/]|[a-z]:|[\da-f]{32,}|\{[\da-f-]{36}\}|deviceId/iu.test(value) ? null :
  value.slice(0, 160).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
const version = value => typeof value === 'string' && /^still-pcm-analysis-v\d{1,4}$/u.test(value) ? value : null;
function metrics(row) {
  const rate = finite(row.source?.rate ?? row.measurement?.rate ?? row.sampleRate);
  const startFrame = finite(row.range?.startFrame), endFrame = finite(row.range?.endFrame);
  const layout = row.source?.layout ?? row.channelLayout;
  return {sampleRate: rate, channelLayout: Array.isArray(layout) ? layout.slice(0, 8).map(s =>
    typeof s === 'string' && /^(MONO|UNKNOWN|FL|FR|FC|LFE[12]|RL|RR|RC|SL|SR|FLC|FRC|T[A-Z]{1,3})$/u.test(s) ? s : null) : null,
  range: {startFrame, endFrame, startSec: rate > 0 && startFrame !== null ? startFrame / rate : null,
    endSec: rate > 0 && endFrame !== null ? endFrame / rate : null},
  integratedLufs: finite(row.integratedLufs), truePeakDbtp: finite(row.truePeakDbtp), plr: finite(row.plr), drScore: finite(row.drScore),
  drAlgorithmVersion: row.drAlgorithmVersion === 'still-dr-3s-p95-p10-v1' ? row.drAlgorithmVersion : null,
  drStandard: row.drStandard === 'still-app-custom' ? row.drStandard : null};
}
function compareSnapshot(row, name, titles = []) {
  const safeSide = (side, fallback) => ({
    label: text(fallback) || '样本',
    sampleRate: finite(side?.source?.rate ?? side?.measurement?.rate),
    validBits: finite(side?.source?.validBits),
    channels: finite(side?.source?.channels),
    channelLayout: Array.isArray(side?.source?.layout) ? side.source.layout.slice(0, 8).map(s =>
      typeof s === 'string' && /^(MONO|UNKNOWN|FL|FR|FC|LFE[12]|RL|RR|RC|SL|SR|FLC|FRC|T[A-Z]{1,3})$/u.test(s) ? s : null) : null,
    frames: finite(side?.range?.frames ?? side?.measurement?.frames)
  });
  const timeline = row.diffTimeline && Array.isArray(row.diffTimeline.buckets) ? {
    version: row.diffTimeline.version === 'still-diff-timeline-v1' ? row.diffTimeline.version : null,
    sampleRate: finite(row.diffTimeline.sampleRate),
    bucketCount: finite(row.diffTimeline.bucketCount),
    nonZeroBuckets: row.diffTimeline.buckets.filter(b => Number(b?.differingFrames) > 0).length,
    peakBuckets: row.diffTimeline.buckets
      .filter(b => Number(b?.differingFrames) > 0)
      .sort((x, y) => (Number(y.peakDifference) || 0) - (Number(x.peakDifference) || 0))
      .slice(0, 16)
      .map(b => ({
        startFrameA: finite(b.startFrameA),
        startFrameB: finite(b.startFrameB),
        frameCount: finite(b.frameCount),
        differingFrames: finite(b.differingFrames),
        peakDifference: finite(b.peakDifference),
        rmsDifference: finite(b.rmsDifference)
      }))
  } : null;
  const algorithmVersion = version(row.algorithmVersion ?? row.a?.measurement?.version);
  return {
    kind: 'compare',
    targetName: text(name) || 'A/B 样本对比',
    algorithmVersion,
    status: typeof row.status === 'string' && ['equal', 'different', 'offset', 'unaligned', 'unsupported'].includes(row.status) ? row.status : 'unknown',
    reason: typeof row.reason === 'string' && row.reason.length <= 80 ? text(row.reason) : null,
    precision: typeof row.precision === 'string' && ['canonical-s32', 'decoded-f64'].includes(row.precision) ? row.precision : null,
    offsetFrames: finite(row.offsetFrames),
    overlapFrames: finite(row.overlapFrames),
    differingFrames: finite(row.differingFrames),
    differingSamples: finite(row.differingSamples),
    differingFrameRate: finite(row.differingFrameRate),
    differingSampleRate: finite(row.differingSampleRate),
    peakDifference: finite(row.peakDifference),
    rmsDifference: finite(row.rmsDifference),
    alignmentMethod: typeof row.alignment?.method === 'string' ? text(row.alignment.method) : null,
    alignmentReason: typeof row.alignment?.reason === 'string' ? text(row.alignment.reason) : null,
    sampleA: safeSide(row.a, titles[0] || '样本 A'),
    sampleB: safeSide(row.b, titles[1] || '样本 B'),
    diffTimelineSummary: timeline,
    tracks: [],
    historical: row.historical === true || row.stale === true || (algorithmVersion !== null && algorithmVersion !== 'still-pcm-analysis-v2'),
    stale: row.stale === true,
    fromPersistedCache: row.fromPersistedCache === true,
    limitations: '仅陈述两段脱敏 PCM 样本的客观对齐与数值差异，不含绝对路径或盲听映射，不作主观音质优劣判定。'
  };
}

function snapshot(kind, row, name, titles = []) {
  if (kind === 'compare') return compareSnapshot(row || {}, name, titles);
  const algorithmVersion = version(row.algorithmVersion ?? row.measurement?.version);
  return {kind, targetName: text(name) || (kind === 'album' ? '专辑' : '曲目'),
    algorithmVersion, ...metrics(row),
    tracks: Array.isArray(row.tracks) ? row.tracks.slice(0, 100).map((item, i) =>
      ({title: text(titles[i]) || `曲目 ${i + 1}`, ...metrics(item || {})})) : [],
    historical: row.historical === true || row.stale === true || (algorithmVersion !== null && algorithmVersion !== 'still-pcm-analysis-v2'),
    stale: row.stale === true,
    fromPersistedCache: row.fromPersistedCache === true,
    limitations: 'DR 为 STILL 自定义 3 秒功率分位差，不是标准 TT DR meter。缺失值为 null；历史测量不保证与当前文件一致。'};
}
function markdown(row) {
  const escape = s => s.replace(/[&<>`*_{}[\]()#!|~]/gu, c => `&#${c.codePointAt(0)};`);
  const lines = ['# STILL', ''];
  function fields(item) {
    for (const [key, value] of Object.entries(item)) {
      if (key === 'tracks') continue;
      const label = value && typeof value === 'object' ? JSON.stringify(value) : String(value);
      lines.push(`- **${key}**: ${escape(label)}`);
    }
  }
  fields(row);
  for (const [index, track] of row.tracks.entries()) {
    lines.push('', `## ${index + 1}`, '');
    fields(track);
  }
  return lines.join('\n') + '\n';
}
const problem = type => Object.assign(new Error(`ERR_REPORT_${type}`), {code: `ERR_REPORT_${type}`});
const same = (a, b) => a === null ? b === null : typeof a?.dev === 'bigint' && typeof a.ino === 'bigint' &&
  a.dev === b?.dev && a.ino === b?.ino;
const normalized = file => process.platform === 'win32' ? file.toLowerCase() : file;
async function statIfPresent(io, name) {
  try {return await io.lstat(name, {bigint: true});} catch (error) {if (error.code !== 'ENOENT') throw error; return null;}
}
async function inspect(io, file, format, dataDir) {
  const reject = () => {throw problem('DESTINATION');};
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file ||
      path.extname(file).toLowerCase() !== '.' + format || /[\p{Cc}:]/u.test(file.slice(path.parse(file).root.length)) ||
      /^\\\\/u.test(file) || /\.(?:flac|mp3|m4a|m4b|mp4|aac|wav|wave|aif|aiff|aifc|ogg|oga|opus|wv|dsf|dff|ape|wma|cue|iso|m3u8?|sqlite(?:-wal|-shm|-journal)?|db)(?:\.(?:md|json))?$/iu.test(path.basename(file))) reject();
  const missing = name => statIfPresent(io, name);
  const chain = [];
  for (let dir = path.dirname(file);;) {
    chain.push(dir);
    if (path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  let parent;
  for (const dir of chain.reverse()) {
    parent = await missing(dir);
    if (!parent?.isDirectory() || parent.isSymbolicLink() || normalized(await io.realpath(dir)) !== normalized(dir)) reject();
  }
  const target = await missing(file);
  if (target && (!target.isFile() || target.isSymbolicLink() || target.nlink !== 1n ||
      normalized(await io.realpath(file)) !== normalized(file))) reject();
  if (dataDir) for (const name of ['library.json', 'analysis.sqlite', 'analysis.sqlite-wal', 'analysis.sqlite-shm', 'analysis.sqlite-journal', 'journal.sqlite', 'journal.sqlite-wal', 'journal.sqlite-shm', 'journal.sqlite-journal']) {
    const internal = path.join(dataDir, name);
    if (normalized(file) === normalized(internal) || (target && same(target, await missing(internal)))) reject();
  }
  return {parent, target};
}
function requireFile(expected, actual) {
  if (!same(expected, actual) || !actual?.isFile() || actual.isSymbolicLink() || actual.nlink !== 1n)
    throw problem('DESTINATION');
}

function requireUnchanged(expected, actual, renamed = false) {
  requireFile(expected, actual);
  // A rename may update ctime. Before moving the original, bind it too.
  if (expected.size !== actual.size || expected.mtimeNs !== actual.mtimeNs ||
      (!renamed && expected.ctimeNs !== actual.ctimeNs)) throw problem('DESTINATION');
}

async function removeOwned(io, name, created) {
  if (!created) return;
  const current = await statIfPresent(io, name);
  if (!current) return;
  requireFile(created, current);
  await io.unlink(name);
}

async function writeAtStart(handle, bytes) {
  for (let pos = 0; pos < bytes.length;) {
    const {bytesWritten} = await handle.write(bytes, pos, bytes.length - pos, pos);
    if (!bytesWritten) throw problem('WRITE');
    pos += bytesWritten;
  }
}

async function writeReport(io, file, format, dataDir, original, bytes, check) {
  const dir = path.dirname(file);
  const previous = original.target;
  if (previous?.size > 16n * 1024n * 1024n) throw problem('DESTINATION');
  const next = previous ? path.join(dir, `.still-${randomUUID()}.tmp`) : file;
  const backup = previous && path.join(dir, `.still-bak-${randomUUID()}.tmp`);
  const inspectTarget = async () => {
    const current = await inspect(io, file, format, dataDir);
    if (!same(original.parent, current.parent)) throw problem('DESTINATION');
    return current.target;
  };
  const verifyOriginal = async () => {
    const target = await inspectTarget();
    if (previous) requireUnchanged(previous, target);
    else if (target) throw problem('DESTINATION');
  };
  await verifyOriginal();
  check();
  // A new destination is bound to this exclusive handle for every write.
  // For replacement, never open the authorized original for writing.
  const handle = await io.open(next, 'wx', 0o600);
  let created, staged, moved, moving = false;
  try {
    try {
      created = await handle.stat({bigint: true});
      requireFile(created, previous ? await statIfPresent(io, next) : await inspectTarget());
      check();
      await writeAtStart(handle, bytes);
      check();
      await handle.sync();
      check();
      staged = await handle.stat({bigint: true});
      requireFile(created, staged);
      if (staged.size !== BigInt(bytes.length)) throw problem('WRITE');
      if (previous) {
        requireUnchanged(staged, await statIfPresent(io, next));
        if (await statIfPresent(io, backup)) throw problem('DESTINATION');
        await verifyOriginal();
        requireUnchanged(previous, await statIfPresent(io, file));
        check();
        moving = true;
        await io.rename(file, backup);
        moved = await statIfPresent(io, backup);
        requireUnchanged(previous, moved, true);
        check();
      } else {
        requireFile(staged, await inspectTarget());
        check();
      }
    } finally {
      // A transient failure of the first stat must not orphan an empty
      // exclusive creation. Retry only through the still-bound handle.
      try {created ??= await handle.stat({bigint: true});}
      finally {await handle.close();}
    }
    check();
    if (previous) {
      // Windows finalizes write timestamps on close.
      requireUnchanged(moved, await statIfPresent(io, backup));
      if (await inspectTarget()) throw problem('DESTINATION');
      requireFile(staged, await statIfPresent(io, next));
      check();
      await io.rename(next, file);
      check();
    }
    const published = await inspectTarget();
    requireFile(staged, published);
    check();
    if (published.size !== BigInt(bytes.length) || !(await io.readFile(file)).equals(bytes))
      throw problem('WRITE');
    if (previous) requireUnchanged(moved, await statIfPresent(io, backup));
    requireUnchanged(published, await inspectTarget());
    check();
    if (previous) {
      // This is the sole irreversible step. Do not yield to a revocation
      // between checking the grant and dropping the original. Rollback
      // before this point never depends on writing another byte.
      requireUnchanged(moved, (io.lstatSync ?? lstatSync)(backup, {bigint: true}));
      check();
      (io.unlinkSync ?? unlinkSync)(backup);
    }
  } catch (error) {
    if (!previous) {
      await removeOwned(io, file, created);
      throw error;
    }
    try {
      if (moving) {
        const retained = await statIfPresent(io, backup);
        if (retained) {
          // If rename moved an unexpected file, return it to the empty
          // slot only. Never replace an unrelated new destination.
          requireUnchanged(moved ?? previous, retained, true);
          const target = await inspectTarget();
          if (target) requireFile(staged, target);
          try {await io.rename(backup, file);}
          catch (restoreError) {
            // If the original is stranded in its sibling, withdraw only
            // our verified publication. A replacement by another writer stays.
            if (target && same(retained, await statIfPresent(io, backup))) await removeOwned(io, file, staged);
            throw restoreError;
          }
          requireUnchanged(retained, await inspectTarget(), true);
        }
      }
    } finally {await removeOwned(io, next, created);}
    throw error;
  }
}

function createReportService({showSaveDialog, dataDir, allowed, revision, io = fs}) {
  const refs = new Map();
  let active;
  function suspend() {revoke();}
  function drain() {return active?.promise ?? Promise.resolve();}
  function revoke(libraryOnly = false) {
    for (const [key, entry] of refs) if (!libraryOnly || entry.libraryDependent) refs.delete(key);
  }
  function enabled() {
    if (allowed()) return true;
    revoke(); return false;
  }
  function issue(caller, kind, value, libraryDependent, name, titles, meta = null) {
    if (!value || !Number.isSafeInteger(caller?.id) || caller.isDestroyed?.() || !enabled()) return value;
    const measurementRef = 'ref1_' + randomUUID();
    const report = snapshot(kind, value, name, titles);
    const events = Array.isArray(value?.events?.items)
      ? value.events.items.map(ev => Object.freeze({...ev}))
      : (Array.isArray(value?.events) ? value.events.map(ev => Object.freeze({...ev})) : null);
    refs.set(measurementRef, {sender: caller.id, libraryDependent, revision: libraryDependent ? revision() : null,
      json: JSON.stringify(report, null, 2), md: markdown(report),
      events, sourceRate: Number.isInteger(value?.source?.rate) ? value.source.rate : null,
      trackId: typeof meta?.trackId === 'string' ? meta.trackId : null});
    if (refs.size > 64) refs.delete(refs.keys().next().value);
    return {...value, measurementRef};
  }
  function getEvent(caller, measurementRef, eventIndex) {
    const entry = refs.get(measurementRef);
    if (!enabled() || !entry || entry.sender !== caller?.id || caller?.isDestroyed?.()) return null;
    if (entry.libraryDependent && entry.revision !== revision()) {
      refs.delete(measurementRef);
      return null;
    }
    if (!Array.isArray(entry.events) || !Number.isSafeInteger(eventIndex) || eventIndex < 0 || eventIndex >= entry.events.length) return null;
    return Object.freeze({event: entry.events[eventIndex], sourceRate: entry.sourceRate, trackId: entry.trackId});
  }
  async function save(caller, {measurementRef, format} = {}) {
    const entry = refs.get(measurementRef);
    const valid = () => {
      if (!enabled() || !entry || refs.get(measurementRef) !== entry || entry.sender !== caller?.id) return false;
      if (caller.isDestroyed?.() || (entry.libraryDependent && entry.revision !== revision())) {
        refs.delete(measurementRef);
        return false;
      }
      return true;
    };
    if (!valid()) throw problem('REFERENCE');
    if (!['md', 'json'].includes(format)) throw problem('DESTINATION');
    if (active) throw problem('WRITE');
    active = Promise.withResolvers();
    const check = () => {if (!valid()) throw problem('WRITE');};
    try {
      const choice = await showSaveDialog({defaultPath: `STILL.${format}`, filters: [{name: 'STILL', extensions: [format]}]});
      check();
      if (choice.canceled || choice.cancelled) return {cancelled: true};
      const file = choice.filePath;
      const original = await inspect(io, file, format, dataDir);
      check();
      await writeReport(io, file, format, dataDir, original, Buffer.from(entry[format]), check);
      return {saved: true};
    } catch (error) {
      throw problem(['ERR_REPORT_DESTINATION', 'EEXIST', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error.code) ? 'DESTINATION' : 'WRITE');
    } finally {
      active.resolve();
      active = null;
    }
  }
  return {issue, getEvent, revoke, suspend, drain, save};
}
async function writeProtectedExport({io = fs, file, format, dataDir, bytes, check = () => {}} = {}) {
  if (!['md', 'json'].includes(format)) throw problem('DESTINATION');
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ''));
  const original = await inspect(io, file, format, dataDir);
  check();
  await writeReport(io, file, format, dataDir, original, body, check);
  return {saved: true};
}
module.exports = {createReportService, snapshot, markdown, writeProtectedExport};
