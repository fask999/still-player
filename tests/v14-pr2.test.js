'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {existsSync} = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {Worker} = require('node:worker_threads');
const {once} = require('node:events');
const {DatabaseSync} = require('node:sqlite');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {createMediaFileReader} = require('../src/main/media-file-safety');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');
const {createHifiAnalysis, compareScans, dynamicRange, objective} = require('../src/main/hifi-analysis');
const {createStft} = require('../src/main/hifi-stft');
const {createReportService} = require('../src/main/hifi-report');

const version = 'still-pcm-analysis-v2', old = 'still-pcm-analysis-v1';
const caller = {id: 101}, source = {kind: 'track', id: '0'};
const metric = {algorithmVersion: version, integratedLufs: -16, truePeakDbtp: -1, drScore: 6, plr: 15,
  source: {rate: 48000, layout: ['FL', 'FR']}, range: {startFrame: 1, endFrame: 48001},
  identity: 'private', fileWitness: 'private', key: 'private', pcmSha256: 'private', deviceId: 'private',
  stft: {values: new Float32Array(2)}, levels: {gainDb: {a: -10}}, raw: {path: 'C:\\private\\track.wav'}};
async function directory(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-pr2-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true, maxRetries: 4}));
  return dir;
}
function track(i) {
  return {id: String(i), album: 'album', artist: 'artist', title: 'title', path: __filename, subsong: 0,
    editionKey: 'ed1_test', trackNumber: i + 1, valid: true, supported: true, coverUrl: '', coverThumbnailUrl: '',
    _sourceIdentity: `witness-${i}`};
}
function records(n) {return new Map(Array.from({length: n}, (_, i) => [String(i), track(i)]));}
function measurement(count, job = 'album', key = 'same') {
  const rows = Array.from(records(count).values());
  return {request: {job, segments: rows.map(row => ({witness: row._sourceIdentity})), targetRates: rows.map(() => null)},
    key, version, helperIdentity: 'helper', trackIds: rows.map(row => row.id), measuredAt: new Date().toISOString(),
    value: job === 'album' ? {tracks: rows.map((_, i) => ({...metric, drScore: i + 1})), integratedLufs: -19} : metric};
}
async function legacy(dir, inject = '') {
  const store = createAnalysisStore({dataDir: dir});
  await store.project(records(3));
  await store.save(measurement(3));
  await store.save(measurement(1, 'track'));
  await store.close();
  const db = new DatabaseSync(path.join(dir, 'analysis.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.doesNotMatch(db.prepare('SELECT result_json FROM analysis_result WHERE kind=?').get('album').result_json, /stft/u);
    db.exec(`DROP VIEW quality_edition; DROP VIEW quality_track_flags;
      ALTER TABLE quality_track DROP COLUMN analysis_kind;
      ALTER TABLE quality_track DROP COLUMN dr_score;
      ALTER TABLE quality_track DROP COLUMN plr;
      UPDATE analysis_result SET algorithm_version='${old}';
      DELETE FROM analysis_member WHERE track_id='2';
      PRAGMA user_version=1; ${inject}`);
  } finally {db.close();}
}

test('transactional migration: ambiguous and orphan associations clear; album history remains safe and old measurements are excluded', async t => {
  const dataDir = await directory(t);
  await legacy(dataDir);
  const store = createAnalysisStore({dataDir});
  await store.project(records(3));
  const library = {getTrack: id => track(+id), getSnapshotState: () => ({revision: 1})};
  const handlers = createHandlers({library, analysisStore: store});
  try {
    const history = await handlers['hifi:album']({trackId: '1', historyOnly: true}, caller);
    assert.match(history.measurementRef, /^ref1_/u);
    assert.equal(history.algorithmVersion, old);
    assert.equal(history.historical, true); assert.equal(history.stale, true);
    assert.equal(history.tracks[1].drScore, 2); assert.equal(history.tracks[1].plr, 15);
    assert.doesNotMatch(JSON.stringify(history), /private|pcmSha256|fileWitness|identity|gainDb|stft/iu);
    assert.equal((await store.quality({filter: 'measured'})).total, 0);
    assert.equal((await store.quality({scope: 'tracks'})).items[1].stale, true);
  } finally {handlers.closePlaybackContext(); await store.close();}
  const db = new DatabaseSync(path.join(dataDir, 'analysis.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    const rows = db.prepare('SELECT analysis_kind,analysis_key,lufs,true_peak,dr_score,plr FROM quality_track ORDER BY track_id').all();
    for (const i of [0, 2]) assert.deepEqual(Object.values(rows[i]), Array(6).fill(null));
    assert.deepEqual(Object.values(rows[1]), ['album', 'same', -16, -1, 2, 15]);
    assert.equal(db.prepare('SELECT count(*) n FROM analysis_result').get().n, 2);
  } finally {db.close();}
});

test('unchanged legacy history retains its version without marking its members stale', async t => {
  const dataDir = await directory(t), store = createAnalysisStore({dataDir});
  t.after(() => store.close());
  await store.project(records(2));
  await store.save({...measurement(2), version: old});
  const row = await store.history('album', '0');
  assert.equal(row.algorithmVersion, old);
  assert.equal(row.historical, true); assert.equal(row.stale, false);
  const file = path.join(dataDir, 'history.json');
  const reports = createReportService({allowed: () => true, revision: () => 1, showSaveDialog: () => ({filePath: file})});
  const {measurementRef} = reports.issue(caller, 'album', row, true);
  await reports.save(caller, {measurementRef, format: 'json'});
  const exported = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(exported.algorithmVersion, old);
  assert.equal(exported.historical, true); assert.equal(exported.stale, false);
  assert.equal((await store.quality({filter: 'measured'})).total, 0);
  const changed = records(2);
  changed.get('1')._sourceIdentity = 'different';
  await store.project(changed);
  assert.equal((await store.history('album', '0')).stale, true);
  await store.close();
});

test('mid-backfill abort restores v1 schema and rows; future and WAL-unavailable stores disable without replacement', async t => {
  for (const mode of ['abort', 'future', 'wal']) {
    const dataDir = await directory(t), file = path.join(dataDir, 'analysis.sqlite'), warnings = [];
    await legacy(dataDir, mode === 'abort' ? `CREATE TRIGGER injected BEFORE UPDATE ON quality_track WHEN OLD.track_id='1'
      BEGIN SELECT RAISE(ABORT, 'injected'); END;` : mode === 'future' ? 'PRAGMA user_version=3;' : '');
    if (mode === 'wal') await fs.mkdir(file + '-wal');
    const before = await fs.readFile(file);
    const store = createAnalysisStore({dataDir, record: name => warnings.push(name)});
    await store.project(records(3)); await store.close();
    assert.deepEqual(warnings, ['analysis-store-disabled']);
    assert.deepEqual(await fs.readFile(file), before);
    if (mode === 'wal') await fs.rmdir(file + '-wal');
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, mode === 'future' ? 3 : 1);
      assert.equal(db.prepare('PRAGMA table_info(quality_track)').all().some(row => row.name === 'analysis_kind'), false);
      assert.equal(db.prepare('SELECT count(*) n FROM quality_track WHERE analysis_key IS NOT NULL').get().n, 3);
    } finally {db.close();}
  }
});

test('same request key in two kinds never duplicates rows and both membership sentinels fail closed at 101', async t => {
  const dataDir = await directory(t), store = createAnalysisStore({dataDir});
  try {
    await store.project(records(100)); await store.save(measurement(100)); await store.save(measurement(1, 'track'));
    const page = await store.quality({scope: 'tracks', filter: 'measured', limit: 200});
    assert.equal(page.items.length, 100); assert.equal(page.total, 100);
    assert.equal(page.items[0].drScore, 6); assert.equal(page.items[99].drScore, 100);
    assert.equal(page.items[99].plr, 15);
    const stale = async () => (await store.history('album', '0')).stale;
    assert.equal(await stale(), false);
    await store.project(records(101)); assert.equal(await stale(), true);
    await store.save(measurement(101)); assert.equal(await stale(), true);
    await store.project(records(100)); assert.equal(await stale(), true);
  } finally {await store.close();}
});

test('unknown worker operations receive a controlled per-id error and never dispatch a write', async t => {
  const file = path.join(await directory(t), 'analysis.sqlite');
  const worker = new Worker(require.resolve('../src/main/analysis-store-worker'), {workerData: {file}});
  async function call(id, op, value) {
    const reply = once(worker, 'message'); worker.postMessage({id, op, value}); return (await reply)[0];
  }
  try {
    assert.deepEqual(await call(1, '__proto__', measurement(1)), {id: 1, error: 'ERR_ANALYSIS_WORKER_OP', fatal: false});
    assert.equal((await call(2, 'quality', {})).result.total, 0);
  } finally {
    const exit = once(worker, 'exit'); worker.postMessage({op: 'close'}); await exit;
  }
  const db = new DatabaseSync(file);
  try {assert.equal(db.prepare('SELECT count(*) n FROM analysis_result').get().n, 0);} finally {db.close();}
});

test('store correlates nonfatal worker errors by id without disabling later or concurrent reads', async t => {
  const dataDir = await directory(t), warnings = [];
  const store = createAnalysisStore({dataDir, record: name => warnings.push(name)});
  await store.project(records(1));
  const send = Worker.prototype.postMessage;
  let inject = true;
  const mock = t.mock.method(Worker.prototype, 'postMessage', function(message, ...rest) {
    if (inject && message.op === 'quality') {
      inject = false;
      return send.call(this, {...message, op: 'unexpected'}, ...rest);
    }
    return send.call(this, message, ...rest);
  });
  try {
    const failed = assert.rejects(store.quality({}), {code: 'ERR_ANALYSIS_WORKER_OP'});
    assert.equal((await store.quality({})).total, 1);
    await failed;
    assert.deepEqual(warnings, []);
  } finally {mock.mock.restore(); await store.close();}
});

test('DR is a custom full-window channel-mean power percentile spread; PLR is gated and nullable', () => {
  const meter = dynamicRange(8000, 2);
  const push = (v, count = 24000) => {for (let i = 0; i < count; i++) meter.push([v, 0]);};
  push(0); assert.equal(meter.finish(), null);
  push(0.5); assert.equal(meter.finish(), null);
  push(0.125); push(0.25); push(1, 23999);
  assert.ok(Math.abs(meter.finish() - 1.7 * 20 * Math.log10(2)) < 1e-9);
  const silence = objective([], true, 0);
  assert.equal(silence.plr, null); assert.equal(silence.drScore, null);
  assert.equal(objective([], true, 1).plr, null);
  const row = objective([0.1, 0.1], true, 0.5, meter.finish());
  assert.equal(row.plr, row.truePeakDbtp - row.integratedLufs);
  assert.equal(row.drAlgorithmVersion, 'still-dr-3s-p95-p10-v1'); assert.equal(row.drStandard, 'still-app-custom');
  assert.doesNotMatch(JSON.stringify(row), /hi-res/iu);
});

function decoder(samples, rate = 48000, layout = ['MONO']) {
  const frames = samples.length, data = Buffer.alloc(frames * 8);
  samples.forEach((v, i) => data.writeDoubleLE(v, i * 8));
  let position = 0;
  const take = n => {
    const bytes = data.subarray(position, position + n * 8); position += bytes.length;
    return bytes.length ? bytes : null;
  };
  return {meta: {source: {rate, layout, channels: 1}, range: {frames}, streamRate: rate, streamFormat: 'F64LE'},
    bytesPerFrame: 8, segment: {}, prefix: take, take, finish: () => ({frames})};
}
test('ABX validates signed peaks across prefix and whole overlap, not sparse exact anchors', async () => {
  let seed = 31;
  const a = Float64Array.from({length: 81000}, () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5));
  const shifted = n => Float64Array.from(a, (_, i) => (a[i - n] ?? 0) * 0.5);
  for (const n of [0, 64, -64, 4096, -4096, 16384, -16384]) {
    const r = await compareScans(decoder(a), decoder(shifted(n)), 16384, 'abx');
    assert.equal(r.offsetFrames, n === 0 ? 0 : -n); assert.equal(r.overlapFrames, a.length - Math.abs(n));
    assert.equal(r.alignment.uniquePeak, true); assert.equal(r.alignment.residualOffset, 0);
    assert.ok(r.alignment.confidence >= 0.99); assert.ok(r.alignment.ambiguity < 0.85);
  }
  const decoy = shifted(64);
  for (let i = 0; i < 24; i++) {
    const at = Math.floor(i * (65536 - 8) / 23);
    decoy.set(a.subarray(at, at + 8), at);
  }
  const recovered = await compareScans(decoder(a), decoder(decoy), 16384, 'abx');
  assert.equal(recovered.offsetFrames, -64);
  assert.equal(recovered.alignment.bRange[0], 64);
  const silent = new Float64Array(13000), periodic = Float64Array.from(silent, (_, i) => i % 9 - 4);
  const corrupt = shifted(0); for (let i = 65536; i < corrupt.length; i++) corrupt[i] *= -1;
  for (const [one, two] of [[a, shifted(16385)], [a, a.map(v => -v)], [silent, silent], [periodic, periodic],
    [a, corrupt], [a, a.map(v => v * 1e-9)]]) {
    const r = await compareScans(decoder(one), decoder(two), 16384, 'abx');
    assert.equal(r.status, 'unaligned'); assert.equal(r.offsetFrames, null);
  }
  assert.equal((await compareScans(decoder(a), decoder(shifted(1)), 0, 'abx')).status, 'unaligned');
  assert.equal((await compareScans(decoder(a), decoder(a, 44100), 0, 'abx')).reason, 'sample-rate');
  assert.equal((await compareScans(decoder(a), decoder(a, 48000, ['FC']), 0, 'abx')).reason, 'channel-layout');
});

test('ABX distinguishes independent peaks inside four frames, including endpoints', async () => {
  let seed = 42;
  const noise = Float64Array.from({length: 48000}, () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5));
  const periodic = noise.map((_, i) => i % 3 - 1);
  const near = periodic.map((v, i) => v + noise[i] / 5);
  for (const limit of [0, 1, 2, 3, 4]) {
    const row = await compareScans(decoder(noise), decoder(noise), limit, 'abx');
    assert.equal(row.status, 'equal'); assert.equal(row.alignment.uniquePeak, true);
    for (const samples of [periodic, near]) {
      const result = await compareScans(decoder(samples), decoder(samples), limit, 'abx');
      assert.equal(result.alignment.uniquePeak, false);
      assert.equal(result.status, 'unaligned'); assert.ok(result.alignment.ambiguity > 0.98);
    }
  }
});

test('zero and narrow correction limits still find the true 32-frame peak beyond a false zero', async t => {
  let seed = 107;
  const noise = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32 - 0.5);
  const motif = Float64Array.from({length: 32}, (_, i) => i % 2 ? 0.4 : -0.4);
  // Shuffle the balanced motif so its local sidelobes cannot explain the rejection.
  for (let i = 31; i > 0; i--) {
    const j = Math.floor((noise() + 0.5) * (i + 1));
    [motif[i], motif[j]] = [motif[j], motif[i]];
  }
  const a = Float64Array.from({length: 48000}, (_, i) => motif[i % 32] + 0.69 * noise());
  const b = a.map((_, i) => (a[i - 32] ?? 0) * 0.5);
  const compare = limit => compareScans(decoder(a), decoder(b), limit, 'abx');
  for (const limit of [0, 4, 4096, 16384]) {
    const row = await compare(limit);
    assert.equal(row.status, limit < 32 ? 'unaligned' : 'offset');
    assert.equal(row.offsetFrames, limit < 32 ? null : -32);
    assert.equal(row.alignment.uniquePeak, limit >= 32);
    assert.ok(row.alignment.ambiguity > 0.75 && row.alignment.ambiguity < 0.85);
  }
  let result;
  const invoke = ipc(t, {abxAlignmentEnabled: false, abxPreview: {async start({maxOffsetFrames}) {
    result = await compare(maxOffsetFrames);
    if (!result.alignment.uniquePeak) throw Object.assign(new Error('unaligned'), {code: 'ABX_ALIGNMENT'});
    return {status: 'active'};
  }}});
  const row = await invoke('abxStart', {a: source, b: source, startFrame: 0, endFrame: 48000,
    trials: 2, levelMatch: 'original', maxOffsetFrames: 4096});
  assert.equal(row.code, 'ABX_ALIGNMENT'); assert.equal(result.alignment.maxOffsetFrames, 0);
});

test('ABX uses the complete selection after silent and periodic intros', async () => {
  let seed = 51;
  const silent = new Float64Array(96000), periodic = silent.map((_, i) => (i % 3 - 1) / 16);
  for (const intro of [silent, periodic]) {
    const clip = intro.map((v, i) => i < 65536 ? v : ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5));
    for (const limit of [0, 16384]) {
      assert.equal((await compareScans(decoder(intro), decoder(intro), limit, 'abx')).status, 'unaligned');
      for (const shift of limit ? [0, 16384, -16384] : [0]) {
        const other = clip.map((_, i) => (clip[i - shift] ?? 0) * 0.5);
        const row = await compareScans(decoder(clip), decoder(other), limit, 'abx');
        assert.equal(row.offsetFrames, shift ? -shift : 0); assert.equal(row.alignment.uniquePeak, true);
      }
    }
  }
});

test('known and unknown streaming STFT include Nyquist and merge within budget without phase cancellation', () => {
  assert.throws(() => createStft({rate: 48000, channels: 2, frames: 4096, budget: 128}), {code: 'ERR_HIFI_LIMIT'});
  const length = 2048 + 512 * 514;
  for (const frames of [length, undefined]) {
    const chart = createStft({rate: 48000, channels: 2, frames});
    for (let i = 0; i < length; i++) chart.push([i % 2 ? -1 : 1, 0]);
    const row = chart.finish();
    assert.equal(row.windowFrames, 2048); assert.equal(row.hopFrames, 512);
    assert.equal(row.nyquistHz, 24000); assert.equal(row.freqBoundsHz.at(-1)[1], 24000);
    assert.equal(row.timeBoundsSec.at(-1)[1], length / 48000);
    assert.equal(row.freqScale, 'linear'); assert.equal(row.unit, 'dBFS'); assert.deepEqual(row.scaleRangeDb, [-120, 0]);
    assert.equal(row.aggregationRule, 'channel-mean-power-max-per-bucket');
    assert.ok(row.timeBuckets <= 512 && row.freqBands <= 256 && row.memoryBytesUsed <= 8 * 1024 * 1024);
    assert.equal(row.values.length, row.timeBuckets * row.freqBands);
    assert.ok(Math.abs(row.values.at(-1) + 3.0103) < 1e-4); assert.equal(row.values[0], -120);
    const transferred = structuredClone(row, {transfer: [row.values.buffer]});
    assert.equal(row.values.byteLength, 0); assert.ok(transferred.values.byteLength > 0);
  }
});

test('STFT never shares scalar pending entries, persists only scalars and does not poison any LRU', async () => {
  const file = {path: __filename, witness: (await createMediaFileReader().inspect(__filename)).identity};
  const pending = Promise.withResolvers(), entered = Promise.withResolvers(), saved = [];
  let scans = 0;
  const hifi = createHifiAnalysis({executable: process.execPath, analysisStore: {save: input => saved.push(input)},
    scan: async (_, request) => {
      scans++;
      if (scans === 1) {entered.resolve(); await pending.promise;}
      return {count: 1, ...(request.includeStft ? {stft: metric.stft} : {})};
    }});
  const first = hifi.analyze(file); await entered.promise;
  const chart = await hifi.analyze(file, {includeStft: true, persistTrackIds: ['0']});
  assert.ok(chart.stft); assert.equal(scans, 2); pending.resolve(); await first;
  assert.ok((await hifi.analyze(file, {includeStft: true})).stft); assert.equal(scans, 3);
  assert.equal(saved.length, 1); assert.doesNotMatch(JSON.stringify(saved), /stft/iu);
  for (const run of [() => hifi.analyze(file), () => hifi.probe(file), () => hifi.analyzeAlbum([file]), () => hifi.compare(file, file)]) {
    assert.equal((await run()).stft, undefined); assert.equal((await run()).stft, undefined);
  }
  assert.equal(scans, 6);
  await assert.rejects(hifi.analyzeAlbum([file], {includeStft: true}), {code: 'ERR_HIFI_REQUEST'});
});

function ipc(t, options = {}) {
  const handlers = createHandlers({library: {getTrack: () => track(0), list: () => ({tracks: [track(0)]}), resolveGStreamerLocation: v => v},
    localEngine: {capabilities: () => ({hifiAnalysis: 1})}, hifiAnalysis: {analyze: () => metric, analyzeAlbum: () => ({tracks: [metric]})}, ...options});
  t.after(() => handlers.closePlaybackContext());
  return (channel, payload = {}, sender = caller) => invokeSafely(handlers['hifi:' + channel], payload, sender);
}
test('IPC feature gates, offset validation, exact compare and all public ABX projections', async t => {
  const sessionId = randomUUID(), trial = {sessionId, trial: 1};
  const input = {a: source, b: source, startFrame: 0, endFrame: 48000, trials: 2, levelMatch: 'original'};
  const data = {...metric, status: 'finished', result: {...metric, trials: [metric]}, offsetFrames: 42};
  for (const enabled of [true, false]) {
    let limit, compare;
    const invoke = ipc(t, {abxAlignmentEnabled: enabled, stftEnabled: enabled, reportExportEnabled: enabled,
      abxPreview: {start: p => {limit = p.maxOffsetFrames; return data;}, state: () => data, answer: () => data,
        preview: () => data, setPaused: () => data, finish: async () => data, cancel: () => data},
      hifiAnalysis: {analyze: (_, opts) => opts.includeStft ? metric : {}, compare: (a, b, opts) => {compare = opts; return {a, b};}}});
    for (const [name, p] of [['abxStart', input], ['abxState', {}], ['abxAnswer', {...trial, choice: 'A'}],
      ['abxPreview', {...trial, choice: 'X'}], ['abxPause', {...trial, paused: true}], ['abxFinish', {sessionId}], ['abxCancel', {sessionId}]]) {
      const response = await invoke(name, p); assert.equal(response.ok, true);
      assert.doesNotMatch(JSON.stringify(response), /private|gainDb|offset|stft|pcmSha256|measurementRef|path/iu);
    }
    assert.equal(limit, enabled ? 16384 : 0);
    await invoke('abxStart', {...input, maxOffsetFrames: 4096}); assert.equal(limit, enabled ? 4096 : 0);
    for (const maxOffsetFrames of [-1, 16385, 0.5, '1', null, undefined]) {
      assert.equal((await invoke('abxStart', {...input, maxOffsetFrames})).ok, false);
      assert.equal((await invoke('compare', {a: source, b: source, maxOffsetFrames})).ok, false);
    }
    await invoke('compare', {a: source, b: source}); assert.equal(compare.maxOffsetFrames, 4096); assert.equal(compare.alignmentMode, 'exact');
    await invoke('compare', {a: source, b: source, maxOffsetFrames: 16384}); assert.equal(compare.maxOffsetFrames, 16384);
    assert.equal((await invoke('analyze', {source, includeStft: true})).ok, enabled);
    assert.equal((await invoke('analyze', {source, includeStft: true, historyOnly: true})).ok, false);
    assert.equal((await invoke('album', {trackId: '0', includeStft: true})).ok, false);
    const row = await invoke('analyze', {source}); assert.equal(Boolean(row.value.measurementRef), enabled);
    if (!enabled) assert.equal((await invoke('exportReport', {format: 'md'})).code, 'ERR_REPORT_REFERENCE');
  }
});

test('ABX probeOnly uses authorized segments without a report, public cache, events or SQLite measurements', async t => {
  const dataDir = await directory(t), file = path.join(dataDir, 'sample.wav');
  await fs.writeFile(file, 'sample');
  const segment = {path: file, witness: (await createMediaFileReader().inspect(file)).identity};
  const store = createAnalysisStore({dataDir});
  const writes = [], scans = [], events = [], options = [];
  const row = {source: {rate: 48000, channels: 2, validBits: 24, format: 'S32LE', container: 'wave'}, range: {frames: 48000}};
  const hifi = createHifiAnalysis({executable: process.execPath, analysisStore: {save: input => writes.push(input)},
    scan: async (_, request) => {
      scans.push(request.job);
      return {...metric, source: {...row.source, path: file}, range: {...row.range, hash: 'private'}};
    }});
  const handlers = createHandlers({analysisStore: store, hifiAnalysis: {...hifi, probe(input, opts) {
    options.push(opts); return hifi.probe(input, opts);
  }}, library: {getTrack: () => track(0), resolveGStreamerLocation: () => segment},
  localEngine: {capabilities: () => ({hifiAnalysis: 1})}, emit: (...args) => events.push(args),
  window: () => null, dialog: {showOpenDialog: () => ({filePaths: [file]})}});
  t.after(async () => {await handlers.closePlaybackContext(); await store.close();});
  const analyze = p => handlers['hifi:analyze'](p, caller);
  const issued = t.mock.method(handlers.reportService, 'issue');
  const chosen = await handlers['hifi:choose']({});
  for (const target of [source, {kind: 'file', id: chosen.id}, source]) {
    assert.deepEqual(await analyze({source: target, probeOnly: true}), row);
  }
  assert.equal(issued.mock.callCount(), 0);
  assert.ok(options.every(opt => opt.fresh && !Object.hasOwn(opt, 'persistTrackIds')));
  await hifi.probe(segment);
  assert.deepEqual(scans, Array(5).fill('probe'));
  assert.deepEqual(writes, []); assert.deepEqual(events, []);
  assert.equal(await analyze({source, historyOnly: true}), null);
  for (const extra of [{probeOnly: 1}, {probeOnly: undefined}, {includeStft: true}, {historyOnly: true}, {path: file}])
    assert.throws(() => analyze({source, probeOnly: true, ...extra}), TypeError);
  await store.close();
  const dbPath = path.join(dataDir, 'analysis.sqlite');
  assert.equal(existsSync(dbPath), false);
  const initializedStore = createAnalysisStore({dataDir});
  const initializedHandlers = createHandlers({analysisStore: initializedStore, hifiAnalysis: hifi,
    library: {getTrack: () => track(0), resolveGStreamerLocation: () => segment},
    localEngine: {capabilities: () => ({hifiAnalysis: 1})}, emit: (...args) => events.push(args),
    window: () => null, dialog: {showOpenDialog: () => ({filePaths: [file]})}});
  t.after(async () => {await initializedHandlers.closePlaybackContext(); await initializedStore.close();});
  await initializedStore.project(new Map());
  assert.deepEqual(await initializedHandlers['hifi:analyze']({source, probeOnly: true}, caller), row);
  assert.equal(await initializedHandlers['hifi:analyze']({source, historyOnly: true}, caller), null);
  await initializedStore.close();
  const db = new DatabaseSync(dbPath, {readOnly: true});
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM analysis_result').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM analysis_member').get().n, 0);
  } finally {db.close();}
});

test('bootstrap exposes the three independent main feature switches', async t => {
  for (const flags of [{}, {stftEnabled: false}, {reportExportEnabled: false}, {abxAlignmentEnabled: false}]) {
    const handlers = createHandlers({...flags, library: {list: () => ({tracks: []})}, settings: {get: () => ({})},
      coordinator: {getState: () => ({state: 'stopped'}), getEngineState: () => ({available: true})}});
    t.after(() => handlers.closePlaybackContext());
    const {capabilities} = await handlers['app:bootstrap']({});
    for (const key of ['stftEnabled', 'reportExportEnabled', 'abxAlignmentEnabled']) assert.equal(capabilities[key], flags[key] ?? true);
  }
});

test('independent track and album history reads each receive a usable report reference', async t => {
  const pending = {track: Promise.withResolvers(), album: Promise.withResolvers()};
  const invoke = ipc(t, {analysisStore: {history: kind => pending[kind].promise}, showSaveDialog: () => ({canceled: true})});
  const trackRead = invoke('analyze', {source, historyOnly: true});
  const albumRead = invoke('album', {trackId: source.id, historyOnly: true});
  pending.album.resolve({tracks: [metric]}); pending.track.resolve(metric);
  const refs = (await Promise.all([trackRead, albumRead])).map(row => row.value.measurementRef);
  assert.notEqual(refs[0], refs[1]);
  for (const measurementRef of refs) {
    assert.ok(measurementRef);
    assert.deepEqual((await invoke('exportReport', {measurementRef, format: 'json'})).value, {cancelled: true});
  }
});

test('replacement cancels only the matching history slot; shutdown cancels both', async t => {
  const handlers = createHandlers({library: {getTrack: () => track(0)}, analysisStore: {history: () => ({plr: 15})}});
  t.after(() => handlers.closePlaybackContext());
  const read = () => handlers['hifi:analyze']({source, historyOnly: true}, caller);
  const album = () => handlers['hifi:album']({trackId: source.id, historyOnly: true}, caller);
  const rows = await Promise.all([read(), album(), read()]);
  assert.equal(rows[0].measurementRef, undefined);
  assert.ok(rows[1].measurementRef && rows[2].measurementRef);
  const later = Promise.all([read(), album()]);
  handlers.cancelHifi({libraryOnly: true});
  assert.ok((await later).every(row => !row.measurementRef));
  const closing = Promise.all([read(), album()]);
  handlers.closePlaybackContext();
  assert.ok((await closing).every(row => !row.measurementRef));
});

test('new analysis and explicit cancellation abort chart jobs and revoke report references', async t => {
  let signal;
  const entered = Promise.withResolvers();
  const invoke = ipc(t, {hifiAnalysis: {analyze: (_, options) => {
    if (!options.includeStft) return metric;
    signal = options.signal; entered.resolve();
    return new Promise(resolve => signal.addEventListener('abort', () => resolve({}), {once: true}));
  }}});
  const chart = invoke('analyze', {source, includeStft: true}); await entered.promise;
  const {value} = await invoke('analyze', {source});
  assert.equal(signal.aborted, true); assert.equal((await chart).value.measurementRef, undefined);
  assert.ok(value.measurementRef); await invoke('cancelAnalysis');
  assert.equal((await invoke('exportReport', {format: 'md', measurementRef: value.measurementRef})).code, 'ERR_REPORT_REFERENCE');
});

test('report snapshots are immutable, sender/revision scoped and redacted in both formats', async t => {
  const dir = await directory(t);
  let revision = 1, choice = {canceled: true};
  const reports = createReportService({allowed: () => true, revision: () => revision, showSaveDialog: () => choice});
  const row = {...metric, tracks: [metric], fromPersistedCache: true, stale: true};
  const {measurementRef} = reports.issue(caller, 'album', row, true, '<b>*bad*\n\x01#', ['C:\\private\\audio.wav']);
  row.integratedLufs = 500;
  const save = (format, sender = caller) => reports.save(sender, {format, measurementRef});
  await assert.rejects(save('json', {id: 202}), {code: 'ERR_REPORT_REFERENCE'});
  assert.deepEqual(await save('json'), {cancelled: true}); assert.deepEqual(await fs.readdir(dir), []);
  for (const format of ['json', 'md']) {
    choice = {filePath: path.join(dir, 'report.' + format)};
    assert.deepEqual(await save(format), {saved: true});
    const output = await fs.readFile(choice.filePath, 'utf8');
    assert.doesNotMatch(output, /private|gainDb|raw|stft|pcmSha256|identity|fileWitness|deviceId|measurementRef|\x01/iu);
    if (format === 'md') {assert.doesNotMatch(output, /<b>|\*bad\*/u); assert.match(output, /&#60;/u);}
    else {
      const report = JSON.parse(output);
      assert.equal(report.integratedLufs, -16); assert.equal(report.tracks[0].plr, 15);
      assert.equal(report.historical, true); assert.equal(report.fromPersistedCache, true);
      assert.equal(report.algorithmVersion, version); assert.equal(report.sampleRate, 48000);
    }
  }
  revision++; await assert.rejects(save('md'), {code: 'ERR_REPORT_REFERENCE'});
});

test('report cancellation during dialog, shutdown, recovery, smoke, read-only and concurrent attempts cannot commit', async t => {
  for (const mode of ['shuttingDown', 'readOnly', 'recovery', 'smoke', 'fatal']) {
    const dialog = Promise.withResolvers(), entered = Promise.withResolvers(), state = {};
    const invoke = ipc(t, {getRuntimeState: () => state, showSaveDialog: () => {entered.resolve(); return dialog.promise;}});
    const {value} = await invoke('album', {trackId: '0'});
    const save = () => invoke('exportReport', {format: 'json', measurementRef: value.measurementRef});
    const first = save(); await entered.promise;
    assert.equal((await save()).code, 'ERR_REPORT_WRITE');
    state[mode] = true; dialog.resolve({canceled: true});
    assert.equal((await first).code, 'ERR_REPORT_WRITE'); assert.equal((await save()).ok, false);
    state[mode] = false; assert.equal((await save()).code, 'ERR_REPORT_REFERENCE');
  }
});

test('report destination checks, hardlinks, parent junctions, identity race and write failure preserve originals', async t => {
  const dataDir = await directory(t), out = path.join(dataDir, 'out.json'), oldPath = path.join(dataDir, 'old.json');
  let filePath, fault;
  const io = {...fs, async open(...args) {
    const handle = await fs.open(...args);
    if (fault === 'swap') {await fs.rename(out, oldPath); await fs.writeFile(out, 'other');}
    if (fault === 'sync' || fault === 'write') {
      const method = fault, original = handle[method].bind(handle);
      handle[method] = async (...args) => {
        handle[method] = original;
        if (method === 'write') await original(args[0], 0, 3, 0);
        throw new Error('injected');
      };
    }
    return handle;
  }};
  const reports = createReportService({io, dataDir, allowed: () => true, revision: () => 1, showSaveDialog: () => ({filePath})});
  const {measurementRef} = reports.issue(caller, 'track', metric, false);
  const save = file => {filePath = file; return reports.save(caller, {measurementRef, format: 'json'});};
  for (const name of ['a.md', 'a.wav', 'a.flac', 'a.cue', 'analysis.sqlite', 'analysis.sqlite-wal', 'analysis.sqlite-shm', 'analysis.sqlite-journal', 'library.json']) {
    const file = path.join(dataDir, name); await fs.writeFile(file, 'keep');
    await assert.rejects(save(file), {code: 'ERR_REPORT_DESTINATION'});
    const alias = file + '.json'; await fs.link(file, alias);
    await assert.rejects(save(alias), {code: 'ERR_REPORT_DESTINATION'});
    assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  }
  const real = path.join(dataDir, 'real'), link = path.join(dataDir, 'link');
  const symbolic = path.join(dataDir, 'symbolic.json');
  try {
    await fs.symlink(path.join(dataDir, 'a.wav'), symbolic, 'file');
    await assert.rejects(save(symbolic), {code: 'ERR_REPORT_DESTINATION'});
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.diagnostic('File symlink privilege unavailable; junction coverage remains mandatory.');
  }
  await fs.mkdir(real); await fs.symlink(real, link, 'junction');
  await assert.rejects(save(path.join(link, 'out.json')), {code: 'ERR_REPORT_DESTINATION'});
  await fs.writeFile(out, 'original');
  for (fault of ['sync', 'write', 'swap']) {
    await assert.rejects(save(out), {code: fault === 'swap' ? 'ERR_REPORT_DESTINATION' : 'ERR_REPORT_WRITE'});
    assert.equal(await fs.readFile(fault === 'swap' ? oldPath : out, 'utf8'), 'original');
    assert.equal((await fs.readdir(dataDir)).some(name => name.endsWith('.tmp')), false);
  }
  assert.equal(await fs.readFile(out, 'utf8'), 'other');
  fault = null;
  assert.deepEqual(await save(out), {saved: true});
  assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).kind, 'track');
});

function reportFixture(io, filePath, allowed = () => true) {
  const reports = createReportService({io, allowed, showSaveDialog: () => ({filePath})});
  const {measurementRef} = reports.issue(caller, 'track', metric, false);
  return {reports, save: () => reports.save(caller, {measurementRef, format: 'json'})};
}

test('exclusive new reports and staged replacements preserve final-window swaps', async t => {
  for (const fault of ['exists', 'open', 'parent', 'temp', 'bound', 'changed', 'duringBackup']) {
    const root = await directory(t), dir = path.join(root, 'dir'), moved = path.join(root, 'original');
    const file = path.join(dir, 'out.json');
    await fs.mkdir(dir);
    if (['open', 'temp', 'changed', 'duringBackup'].includes(fault)) await fs.writeFile(file, 'original');
    const swap = async () => {await fs.rename(file, moved); await fs.writeFile(file, 'other');};
    let temp;
    const {save} = reportFixture({...fs, async open(name, flags, mode) {
      assert.equal(flags, 'wx'); assert.equal(mode, 0o600);
      if (fault === 'exists') await fs.writeFile(file, 'other', {flag: 'wx'});
      if (fault === 'open') await swap();
      if (fault === 'parent') {await fs.rename(dir, moved); await fs.mkdir(dir);}
      if (fault === 'changed') await fs.appendFile(file, '-edited');
      const handle = await fs.open(name, flags, mode);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        if (fault === 'bound') await swap();
        if (fault === 'temp') {
          temp = name; await fs.rename(name, moved); await fs.writeFile(name, 'innocent');
        }
      };
      return handle;
    }, async rename(from, to) {
      if (fault === 'duringBackup' && from === file) await swap();
      return fs.rename(from, to);
    }}, file);
    await assert.rejects(save(), {code: 'ERR_REPORT_DESTINATION'});
    if (fault === 'parent') {
      assert.deepEqual(await fs.readdir(dir), []); assert.deepEqual(await fs.readdir(moved), []);
    } else if (fault === 'temp') {
      assert.equal(await fs.readFile(temp, 'utf8'), 'innocent');
      assert.equal(await fs.readFile(file, 'utf8'), 'original');
    } else {
      assert.equal(await fs.readFile(file, 'utf8'), fault === 'changed' ? 'original-edited' : 'other');
      assert.deepEqual(await fs.readdir(dir), ['out.json']);
      if (['open', 'duringBackup'].includes(fault)) assert.equal(await fs.readFile(moved, 'utf8'), 'original');
    }
  }
});

test('suspension drains writes, backup, publication, verification, cleanup and rollback without residue', async t => {
  const original = Buffer.from([0, 1, 255, 3, 4, 5]);
  for (const existing of [false, true]) for (const stage of ['write', 'sync', 'close', 'verify',
    ...(existing ? ['backup', 'publish', 'unlink'] : [])]) {
    const dir = await directory(t), file = path.join(dir, 'out.json');
    if (existing) await fs.writeFile(file, original);
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const undo = Promise.withResolvers(), finish = Promise.withResolvers();
    let allowed = true, drained = false, blocked = false, published = false;
    const block = async point => {
      if (stage !== point || blocked) return;
      blocked = true; entered.resolve(); await resume.promise;
    };
    const waitForRollback = async () => {undo.resolve(); await finish.promise;};
    const {save, reports} = reportFixture({...fs, async open(...args) {
      const handle = await fs.open(...args);
      for (const method of ['write', 'sync', 'close']) {
        const fn = handle[method].bind(handle);
        handle[method] = async (...values) => {
          const result = await fn(...values);
          await block(method);
          return result;
        };
      }
      return handle;
    }, async rename(from, to) {
      if (from.includes('.still-bak-')) await waitForRollback();
      await fs.rename(from, to);
      if (to === file && !from.includes('.still-bak-')) published = true;
      await block(from === file ? 'backup' : 'publish');
    }, async lstat(name, ...args) {
      if (published && name.includes('.still-bak-')) await block('unlink');
      return fs.lstat(name, ...args);
    }, async readFile(name) {
      if (name === file) await block('verify');
      return fs.readFile(name);
    }, async unlink(name) {
      await waitForRollback();
      return fs.unlink(name);
    }}, file, () => allowed);
    const saving = assert.rejects(save(), {code: 'ERR_REPORT_WRITE'});
    await entered.promise;
    if (stage === 'sync' || stage === 'publish') allowed = false;
    else reports.suspend();
    const draining = reports.drain().then(() => {drained = true;});
    await Promise.resolve(); assert.equal(drained, false);
    resume.resolve(); await undo.promise; assert.equal(drained, false);
    finish.resolve(); await Promise.all([saving, draining]);
    assert.deepEqual(await fs.readdir(dir), existing ? ['out.json'] : []);
    if (existing) assert.deepEqual(await fs.readFile(file), original);
    allowed = true; await assert.rejects(save(), {code: 'ERR_REPORT_REFERENCE'});
  }
});

test('report interruptions and persistent faults preserve the original or its verified sibling', async t => {
  const original = Buffer.from([255, 0, 5, 12, 125]);
  for (const fault of ['write', 'newStat', 'newWrite', 'newSync', 'afterBackup', 'afterPublish', 'rollback', 'failedRestore', 'cleanup', 'external', 'corrupt']) {
    const dir = await directory(t), file = path.join(dir, 'out.json');
    const existing = !fault.startsWith('new');
    if (existing) await fs.writeFile(file, original);
    const fail = () => {throw Object.assign(new Error('persistent disk failure'), {code: 'EIO'});};
    const {save, reports} = reportFixture({...fs, async open(name, ...args) {
      if (existing) assert.notEqual(name, file);
      const handle = await fs.open(name, ...args);
      if (['write', 'newWrite'].includes(fault)) {
        const write = handle.write.bind(handle);
        handle.write = async bytes => {await write(bytes, 0, 3, 0); fail();};
      }
      if (fault === 'newSync') handle.sync = fail;
      if (fault === 'newStat') {
        const stat = handle.stat.bind(handle);
        handle.stat = () => {handle.stat = stat; fail();};
      }
      return handle;
    }, async rename(from, to) {
      if (fault === 'rollback' && to === file || fault === 'failedRestore' && from.includes('.still-bak-')) fail();
      await fs.rename(from, to);
      if (from === file && fault === 'afterBackup') fail();
      if (from !== file && !from.includes('.still-bak-')) {
        if (['afterPublish', 'failedRestore'].includes(fault)) fail();
        if (fault === 'external') {
          await fs.rename(file, path.join(dir, 'moved'));
          await fs.writeFile(file, 'other');
        }
        if (fault === 'corrupt') {
          const bytes = await fs.readFile(file); bytes[0] ^= 1; await fs.writeFile(file, bytes);
        }
      }
    }, unlinkSync: fault === 'cleanup' ? fail : undefined}, file);
    await assert.rejects(save(), {code: fault === 'external' ? 'ERR_REPORT_DESTINATION' : 'ERR_REPORT_WRITE'});
    await reports.drain();
    const names = await fs.readdir(dir);
    if (!existing) {assert.deepEqual(names, []); continue;}
    if (['rollback', 'failedRestore', 'external'].includes(fault)) {
      const backups = names.filter(name => name.startsWith('.still-bak-'));
      assert.equal(backups.length, 1);
      assert.deepEqual(await fs.readFile(path.join(dir, backups[0])), original);
      if (fault === 'external') assert.equal(await fs.readFile(file, 'utf8'), 'other');
      else assert.deepEqual(names, backups);
    } else {
      assert.deepEqual(names, ['out.json']);
      assert.deepEqual(await fs.readFile(file), original);
    }
  }
});
