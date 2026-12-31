'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setImmediate: tick} = require('node:timers/promises');
const {ALGORITHM_VERSION, MAX_WAVEFORM_BINS, MAX_WAVEFORM_PAYLOAD_BYTES, DEFAULT_WAVEFORM_BUDGET_BYTES,
  MAX_WAVEFORM_BUDGET_BYTES, createWaveformAggregator, validateWaveformPayload, waveformCacheKey,
  encodeWaveformBase64, decodeWaveformBase64, createWaveformService} = require('../src/main/waveform-spine');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {createHandlers, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const {DEFAULTS, mergeSettings} = require('../src/main/settings');
const sha = data => createHash('sha256').update(data).digest('hex');
const pcm = (samples, channels = 1) => {
  const agg = createWaveformAggregator({totalFrames: samples.length / channels, channels});
  agg.push(samples);
  return agg.finish();
};
const at = ({data}, bin) => [0, 4, 8].map(offset => data.readFloatLE(bin * 12 + offset));

test('equal-time buckets: pulse position, bounded output, silence and interleaved channel power', () => {
  const totalFrames = 100003, pulse = 71432;
  const agg = createWaveformAggregator({totalFrames, channels: 2});
  for (let start = 0; start < totalFrames; start += 173) {
    const block = Buffer.alloc(Math.min(173, totalFrames - start) * 8);
    if (pulse >= start && pulse < start + 173) block.writeInt32LE(-2147483648, (pulse - start) * 8 + 4);
    agg.push(block, 'S32LE');
  }
  const result = agg.finish();
  assert.equal(result.bins, MAX_WAVEFORM_BINS);
  assert.equal(result.data.length, 12288);
  assert.ok(result.data.length <= MAX_WAVEFORM_PAYLOAD_BYTES);
  const hits = Array.from({length: result.bins}, (_, i) => i).filter(i => at(result, i)[0] === -1);
  assert.equal(hits.length, 1);
  assert.ok(Math.abs(hits[0] - pulse * 1024 / totalFrames) <= 1);
  assert.deepEqual(at(result, 0), [0, 0, 0]);
  const short = pcm([1.25, -1.25, 0, 0, 0, 1], 2);
  assert.equal(short.bins, 3);
  assert.deepEqual(at(short, 0), [-1.25, 1.25, 1.25]);
  assert.deepEqual(at(short, 1), [0, 0, 0]);
  assert.equal(at(short, 2)[2], Math.fround(Math.sqrt(0.5)));
  const float = createWaveformAggregator({totalFrames: 1, channels: 1});
  const bytes = Buffer.alloc(8); bytes.writeDoubleLE(-1.5);
  float.push(bytes, 'F64LE');
  assert.deepEqual(at(float.finish(), 0), [-1.5, -1.5, 1.5]);
  assert.throws(() => pcm([NaN]));
  assert.throws(() => createWaveformAggregator({totalFrames: 2, channels: 1}).finish());
});

test('payload rejects malformed dimensions, invalid floats and tampering even with recomputed SHA', () => {
  const valid = pcm([0.5]);
  assert.deepEqual(decodeWaveformBase64(encodeWaveformBase64(valid)), valid);
  assert.equal(decodeWaveformBase64({...encodeWaveformBase64(valid), dataBase64: 'bad'}), null);
  for (const patch of [{bins: 0}, {bins: 1.5}, {bins: 2}, {bins: 1025}, {data: new Uint8Array(valid.data)},
    {sha256: valid.sha256.toUpperCase()}, {sha256: '0'.repeat(64)}]) assert.equal(validateWaveformPayload({...valid, ...patch}), false);
  for (const [index, value] of [[0, 1], [1, -1], [2, -1], [0, NaN], [1, Infinity], [2, -Infinity]]) {
    const data = Buffer.from(valid.data);
    data.writeFloatLE(value, index * 4);
    assert.equal(validateWaveformPayload({bins: 1, data, sha256: sha(data)}), false);
  }
  const args = [sha('file'), sha('range'), 44100, 2, ALGORITHM_VERSION, 1];
  const key = waveformCacheKey(...args);
  for (let i = 0; i < args.length; i++) assert.notEqual(waveformCacheKey(...args.with(i, 'changed')), key);
});

function row(id) {
  const identityHash = sha(id), rangeHash = sha('range');
  return {...pcm([0.5]), assetId: id, identityHash, rangeHash, sampleRate: 44100, channels: 1,
    algorithmVersion: ALGORITHM_VERSION, cacheKey: waveformCacheKey(identityHash, rangeHash, 44100, 1, ALGORITHM_VERSION, 1)};
}

test('SQLite v2 optional STRICT table, read refresh, payload LRU, tampered row and invalid schema isolation', async t => {
  assert.equal(DEFAULT_WAVEFORM_BUDGET_BYTES, 64 * 1024 * 1024);
  assert.equal(MAX_WAVEFORM_BUDGET_BYTES, 128 * 1024 * 1024);
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-spine-'));
  const open = () => createAnalysisStore({dataDir, sealEnabled: false, maxBudgetBytes: 24});
  let store = open(), db;
  t.after(async () => {await store.close(); db?.close(); await fs.rm(dataDir, {recursive: true, force: true});});
  await store.project(new Map(), null, 1);
  const a = row('a'), b = row('b'), c = row('c');
  assert.equal(await store.waveformPut(a), true);
  assert.equal(await store.waveformPut(b), true);
  assert.deepEqual((await store.waveformGet(a.cacheKey)).data, a.data);
  assert.equal(await store.waveformPut(c), true);
  assert.equal(await store.waveformGet(b.cacheKey), null);
  assert.ok(await store.waveformGet(a));
  assert.equal(await store.waveformPut({...a, data: Buffer.alloc(12)}), null);
  assert.equal(await store.waveformPut(b, {signal: AbortSignal.abort()}), null);
  db = new DatabaseSync(path.join(dataDir, 'analysis.sqlite'));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(db.prepare("PRAGMA table_list('waveform_spine')").get().strict, 1);
  assert.equal(db.prepare('SELECT sum(byte_size) AS n FROM waveform_spine').get().n, 24);
  assert.equal(db.prepare('SELECT count(*) AS n FROM analysis_result').get().n, 0);
  db.prepare('UPDATE waveform_spine SET data=? WHERE cache_key=?').run(Buffer.alloc(12), a.cacheKey);
  assert.equal(await store.waveformGet(a.cacheKey), null);
  db.prepare('UPDATE waveform_spine SET sample_rate=48000 WHERE cache_key=?').run(c.cacheKey);
  assert.equal(await store.waveformGet(c.cacheKey), null);
  await store.close();
  db.exec('DROP TABLE waveform_spine; CREATE TABLE waveform_spine(cache_key TEXT PRIMARY KEY) STRICT');
  store = open();
  await store.project(new Map(), null, 2);
  assert.equal(await store.waveformGet(a.cacheKey), null);
  assert.equal(await store.waveformPut(a), null);
  assert.equal(store.confirmedRevision(), 2);
  assert.equal(store.waveformAvailable(), false);
});

const resolveTrack = id => ({path: 'source.wav', assetId: id, resolveSegment: () => ({witness: id, startNs: 0, stopNs: -1})});
const verify = segment => segment;
const request = trackId => ({trackId, requestCompute: true});
const output = samples => ({...pcm(samples), sampleRate: 10000, channels: 1});

test('CUE segments use their own half-open source ranges; DSD and DoP never scan; restricted publication reads only memory', async t => {
  const samples = [1, 1, -1, -1, -1], writes = [], ranges = [];
  let reads = 0, resolved = 0;
  const service = createWaveformService({verify, resolveTrack(id) {
    resolved++;
    if (id === 'dop') return {codec: 'DoP'};
    if (id === 'dsd') return {path: 'disc.dsf'};
    const [startNs, stopNs] = id === 'a' ? [0, 200000] : [200000, 500000];
    return {assetId: id, resolveSegment: () => ({witness: 'same-disc', startNs, stopNs})};
  }, analysisStore: {waveformGet() {reads++; return null;}, waveformPut(row) {writes.push(row); return true;}},
  scan({segment: {startNs, stopNs}}) {
    ranges.push([startNs, stopNs]);
    return output(samples.slice(startNs / 100000, stopNs / 100000));
  }});
  t.after(() => service.close());
  for (const trackId of ['dsd', 'dop']) assert.deepEqual(await service.get(request(trackId)), {status: 'unsupported', reason: 'dsd'});
  for (const trackId of ['a', 'b']) {
    assert.equal((await service.get(request(trackId))).status, 'pending');
    await tick();
    const result = decodeWaveformBase64(await service.get({trackId, memoryOnly: true}));
    assert.equal(result.bins, trackId === 'a' ? 2 : 3);
    assert.equal(at(result, 0)[0], trackId === 'a' ? 1 : -1);
  }
  assert.deepEqual(ranges, [[0, 200000], [200000, 500000]]);
  assert.equal(writes.length, 2);
  assert.notEqual(writes[0].cacheKey, writes[1].cacheKey);
  assert.deepEqual(await service.get({trackId: 'x', memoryOnly: true}), {status: 'unavailable', reason: 'cache-miss'});
  assert.equal(reads, 2); assert.equal(resolved, 4);
});

test('single flight: stale completion, targeted cancellation, 1000 replacements and shutdown leave no partial writes', async () => {
  let active = 0, peak = 0, writes = 0;
  const scans = [];
  const service = createWaveformService({verify, resolveTrack, analysisStore: {waveformGet: () => null, waveformPut() {writes++; return true;}},
    async scan({signal}) {
      const gate = Promise.withResolvers(); scans.push({gate, signal});
      peak = Math.max(peak, ++active);
      await gate.promise; active--;
      return output([1]); // deliberately ignore abort to simulate a late result
    }});
  const first = await service.get(request('first'));
  assert.equal(first.status, 'pending');
  service.cancel('other'); assert.equal(scans[0].signal.aborted, false);
  service.cancel(first.requestId); assert.equal(scans[0].signal.aborted, true);
  const burst = Array.from({length: 1000}, (_, i) => service.get(request(String(i))));
  scans[0].gate.resolve();
  const replies = await Promise.all(burst);
  assert.ok(replies.slice(0, -1).every(result => result.reason === 'cancelled'));
  assert.equal(replies.at(-1).status, 'pending');
  assert.equal(scans.length, 2);
  const closing = service.close();
  assert.equal(scans[1].signal.aborted, true);
  scans[1].gate.resolve(); await closing;
  assert.equal(peak, 1); assert.equal(active, 0); assert.equal(writes, 0);
  assert.equal((await service.get(request('first'))).reason, 'closed');
});

test('strict IPC inputs and restricted modes reject compute without resolving files or opening SQLite', async () => {
  let calls = 0;
  const touch = () => {calls++;};
  for (const options of [{smokeMode: true}, {persistUIState: false}, {getRuntimeState: () => ({readOnly: true})},
    {library: {getTrack: touch, getStatus: () => ({recovered: true})}}]) {
    const handlers = createHandlers({library: {getTrack: touch}, analysisStore: {waveformGet: touch, waveformPut: touch}, ...options});
    const get = handlers['hifi:getWaveform'];
    assert.deepEqual(await get({trackId: 'a'}), {status: 'unavailable', reason: 'cache-miss'});
    assert.throws(() => get(request('a')), {code: 'ERR_WAVEFORM_RESTRICTED'});
    assert.throws(() => handlers['hifi:cancelWaveform']({}));
    for (const bad of [Object.create({trackId: 'a'}), {trackId: 1}, {trackId: ''}, {trackId: 'a', path: 'disc.wav'},
      {trackId: 'a', requestCompute: undefined}, {trackId: 'a', requestCompute: 1}, {get trackId() {touch(); return 'a';}}]) assert.throws(() => get(bad));
    await handlers.waveformService.close();
  }
  assert.equal(calls, 0);
});

test('ABX and HiFi suspension synchronously cancel work and fence new scans', async () => {
  let cancellations = 0;
  const handlers = createHandlers({library: {getTrack: () => null}, localEngine: {capabilities: () => ({hifiAnalysis: 1})},
    hifiAnalysis: {}, abxPreview: {state: () => ({status: 'idle'})}, waveformService: {cancel() {cancellations++;}}});
  const source = {kind: 'track', id: 'a'};
  const start = handlers['hifi:abxStart']({a: source, b: source, startFrame: 0, endFrame: 100, trials: 3, levelMatch: 'original'});
  assert.equal(cancellations, 1);
  assert.throws(() => handlers['hifi:getWaveform'](request('a')), {code: 'ERR_WAVEFORM_RESTRICTED'});
  await assert.rejects(start, {code: 'ABX_INVALID_INPUT'});
  const before = cancellations;
  handlers.cancelHifi({suspend: true});
  assert.equal(cancellations, before + 1);
  assert.throws(() => handlers['hifi:getWaveform'](request('a')), {code: 'ERR_WAVEFORM_RESTRICTED'});
});

test('kill switch and settings default, strict cancel, channel counts and read whitelists', async t => {
  const old = process.env.STILL_WAVEFORM_SPINE;
  t.after(() => {if (old === undefined) delete process.env.STILL_WAVEFORM_SPINE; else process.env.STILL_WAVEFORM_SPINE = old;});
  process.env.STILL_WAVEFORM_SPINE = '0';
  const handlers = createHandlers({library: {}});
  assert.deepEqual(await handlers['hifi:getWaveform'](request('a')), {status: 'unavailable', reason: 'disabled'});
  assert.throws(() => handlers['hifi:cancelWaveform']({requestId: 1}));
  assert.throws(() => handlers['hifi:cancelWaveform']({path: 'x'}));
  assert.deepEqual(handlers['hifi:cancelWaveform']({}), {cancelled: true});
  await handlers.waveformService.close();
  assert.equal(DEFAULTS.appearance.showWaveformSpine, false);
  assert.equal(mergeSettings(DEFAULTS, {appearance: {showWaveformSpine: true}}).appearance.showWaveformSpine, true);
  assert.throws(() => mergeSettings(DEFAULTS, {appearance: {showWaveformSpine: 1}}));
  const preload = await fs.readFile(path.join(__dirname, '../src/main/preload.js'), 'utf8');
  const general = [...preload.split('const channels = new Set([')[1].split(']);')[0].matchAll(/'([^']+)'/gu)].map(match => match[1]);
  assert.equal(new Set(general).size, 94);
  assert.equal(new Set([...general, 'library:importDropped', 'app:window', 'playlist:setTracks', 'playlist:removeTracks']).size, 98);
  assert.ok(general.includes('hifi:getWaveform') && general.includes('hifi:cancelWaveform'));
  assert.equal(SMOKE_READ_CHANNELS.size, 23); assert.equal(RECOVERY_READ_CHANNELS.size, 25);
  for (const channels of [SMOKE_READ_CHANNELS, RECOVERY_READ_CHANNELS]) {
    assert.ok(channels.has('hifi:getWaveform')); assert.ok(!channels.has('hifi:cancelWaveform'));
  }
});
