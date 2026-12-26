'use strict';

const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test, after} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {createMediaFileReader} = require('../src/main/media-file-safety');

const helper = process.env.STILL_HIFI_TEST_EXECUTABLE;
const runtime = process.env.STILL_HIFI_TEST_RUNTIME;
const corpus = process.env.STILL_HIFI_TEST_CORPUS;
const gstLaunch = process.env.STILL_HIFI_TEST_GST_LAUNCH;
const evidenceRoot = process.env.STILL_HIFI_TEST_EVIDENCE;
const native = (name, fn) => test(name, {
  skip: helper && runtime && corpus && gstLaunch ? false :
    'Set STILL_HIFI_TEST_EXECUTABLE, STILL_HIFI_TEST_RUNTIME, STILL_HIFI_TEST_CORPUS and STILL_HIFI_TEST_GST_LAUNCH.'
}, fn);
const appRoot = path.resolve(__dirname, '..');
const localRuntime = runtime || path.resolve(appRoot, '../gstreamer/win32-x64');
const localHelper = helper || ['still-gstreamer.exe', 'win32-x64/still-gstreamer.exe']
  .map(name => path.join(appRoot, 'native/gstreamer/bin', name)).find(file => fs.existsSync(file));
const localNative = (name, fn) => test(name, {timeout: 90000,
  skip: !(localHelper && fs.existsSync(localHelper) && fs.existsSync(localRuntime)) && 'Local GStreamer helper and runtime required'}, async t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'still-local-analysis-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 4}));
  const {runtimeEnvironment} = require('../src/main/gstreamer-runtime').gstreamerRuntime({appRoot, dataDir: dir,
    env: {...process.env, STILL_GSTREAMER_ROOT: localRuntime}});
  return fn(dir, {executable: localHelper, runtimeEnvironment});
});
const near = (actual, expected, tolerance) => assert.ok(
  Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
  `expected ${expected} ± ${tolerance}; observed ${actual}`
);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const root = helper && runtime && corpus && gstLaunch ?
  fs.mkdtempSync(path.join(evidenceRoot || fs.realpathSync.native(os.tmpdir()), 'still-hifi-analysis-')) : null;
const evidence = {};
const reader = createMediaFileReader();
let manifest, hifi, gstEnv;

function init() {
  if (hifi) return;
  const manifestBytes = fs.readFileSync(path.join(corpus, 'manifest.json'));
  const manifestHash = sha(manifestBytes);
  assert.equal(manifestHash, 'e52c233a1a1c3a60ec4fe1f626fe70b480f64756162a0421d9cad23b9e43c238');
  manifest = JSON.parse(manifestBytes);
  const plugins = path.join(runtime, 'lib', 'gstreamer-1.0');
  const scanner = path.join(runtime, 'libexec', 'gstreamer-1.0',
    process.platform === 'win32' ? 'gst-plugin-scanner.exe' : 'gst-plugin-scanner');
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  gstEnv = {[pathKey]: [path.join(runtime, 'bin'), process.env[pathKey]].filter(Boolean).join(path.delimiter),
    GST_PLUGIN_PATH: '', GST_PLUGIN_PATH_1_0: '', GST_PLUGIN_FEATURE_RANK: '',
    GST_PLUGIN_SYSTEM_PATH: plugins, GST_PLUGIN_SYSTEM_PATH_1_0: plugins,
    GST_PLUGIN_SCANNER: scanner, GST_PLUGIN_SCANNER_1_0: scanner, GST_REGISTRY: path.join(root, 'registry.bin')};
  hifi = createHifiAnalysis({executable: helper, runtimeEnvironment: gstEnv});
  evidence.inputs = {manifest: manifestHash, helper: sha(fs.readFileSync(helper)),
    gstLaunch: sha(fs.readFileSync(gstLaunch)), paths: {helper, gstLaunch, runtime, corpus}, files: {}};
}

async function request(file, range = {}) {
  const checked = await reader.inspect(file);
  return {path: checked.path, witness: checked.identity, ...range};
}

function source(id) {
  init();
  const info = manifest.files[id];
  const file = path.join(corpus, info.path);
  const actual = sha(fs.readFileSync(file));
  assert.equal(actual, info.sha256);
  evidence.inputs.files[id] = actual;
  return file;
}

function writeWave(name, samples, {rate = 48000, channels = 2, bits = 24, validBits = bits, mask = 0, float = false, dir = root} = {}) {
  const extensible = Boolean(mask || validBits !== bits);
  const fmt = extensible ? 40 : 16, start = 28 + fmt, width = bits / 8;
  const source = Buffer.alloc(start + samples.length * width + (samples.length * width & 1));
  source.write('RIFF', 0);
  source.writeUInt32LE(source.length - 8, 4);
  source.write('WAVEfmt ', 8);
  source.writeUInt32LE(fmt, 16);
  source.writeUInt16LE(extensible ? 0xfffe : float ? 3 : 1, 20);
  source.writeUInt16LE(channels, 22);
  source.writeUInt32LE(rate, 24);
  source.writeUInt32LE(rate * channels * width, 28);
  source.writeUInt16LE(channels * width, 32);
  source.writeUInt16LE(bits, 34);
  if (extensible) {
    source.writeUInt16LE(22, 36);
    source.writeUInt16LE(validBits, 38);
    source.writeUInt32LE(mask, 40);
    Buffer.from([float ? 3 : 1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113]).copy(source, 44);
  }
  source.write('data', start - 8);
  source.writeUInt32LE(samples.length * width, start - 4);
  for (let i = 0; i < samples.length; i++) {
    const offset = start + i * width;
    const value = samples[i];
    if (float) {
      if (bits === 64) source.writeDoubleLE(value, offset);
      else source.writeFloatLE(value, offset);
    } else {
      source.writeIntLE(Math.round(value * 2 ** (validBits - 1)) * 2 ** (bits - validBits), offset, width);
    }
  }
  const file = path.join(dir, name + '.wav');
  fs.writeFileSync(file, source);
  return file;
}

function tone(seconds, hz, dbfs, {rate = 48000, channels = 2, selected = null, phase = 0, fade = 0} = {}) {
  const frames = Math.round(rate * seconds), amplitude = 10 ** (dbfs / 20);
  return Float64Array.from({length: frames * channels}, (_, index) => {
    const frame = Math.floor(index / channels);
    if (selected !== null && !selected.includes(index % channels)) return 0;
    const envelope = fade ? Math.min(1, frame / fade, (frames - 1 - frame) / fade) : 1;
    return envelope * amplitude * Math.sin(2 * Math.PI * hz * frame / rate + phase);
  });
}

function kWeightReference48(hz, inputDbfs) {
  // Analytic steady-state power response of the published biquads, evaluated
  // on the unit circle without running the production time-domain filter.
  const omega = 2 * Math.PI * hz / 48000;
  const response = coefficients => Math.hypot(
    coefficients[0] + coefficients[1] * Math.cos(omega) + coefficients[2] * Math.cos(2 * omega),
    coefficients[1] * Math.sin(omega) + coefficients[2] * Math.sin(2 * omega));
  const shelf = response([1.53512485958697, -2.69169618940638, 1.19839281085285]) /
    response([1, -1.69065929318241, 0.73248077421585]);
  const rolloff = response([1, -2, 1]) / response([1, -1.99004745483398, 0.99007225036621]);
  return inputDbfs - 0.691 + 20 * Math.log10(shelf * rolloff);
}

function f64Reference(input, sourceRate, targetRate, name) {
  const inputFile = name + '-input.wav', output = name + '.f64le';
  fs.copyFileSync(input, path.join(root, inputFile));
  const args = ['-q', 'filesrc', 'location=' + inputFile, '!', 'wavparse', '!', 'audioconvert',
    'dithering=0', 'noise-shaping=0', '!', `audio/x-raw,format=F64LE,rate=${sourceRate},channels=2,layout=interleaved`,
    '!', 'audioresample', 'quality=10', '!', `audio/x-raw,format=F64LE,rate=${targetRate},channels=2,layout=interleaved`,
    '!', 'filesink', 'location=' + output, 'sync=false'];
  const run = spawnSync(gstLaunch, args, {cwd: root, env: {...process.env, ...gstEnv},
    windowsHide: true, encoding: 'utf8', timeout: 30_000});
  evidence[name] = {args, status: run.status, stdout: run.stdout, stderr: run.stderr, input: sha(fs.readFileSync(input))};
  assert.equal(run.status, 0, run.stderr || String(run.error));
  const bytes = fs.readFileSync(path.join(root, output));
  assert.equal(bytes.length % 16, 0);
  Object.assign(evidence[name], {sha256: sha(bytes), frames: bytes.length / 16});
  return bytes;
}

after(() => {
  if (!root) return;
  if (evidenceRoot) fs.writeFileSync(path.join(root, 'checks.json'), JSON.stringify(evidence, null, 2) + '\n');
  else fs.rmSync(root, {recursive: true, force: true});
});

test('probes never displace album scans and analysis keys retain DSP and range identity', async () => {
  const calls = {probe: 0, album: 0};
  const local = createHifiAnalysis({executable: process.execPath, scan: async (_engine, {job}) => ({count: ++calls[job]})});
  const file = await request(__filename);
  const tracks = Array.from({length: 100}, (_, index) => ({...file, startNs: index * 1000}));
  for (const size of [11, 12, 13, 30, 100]) {
    const album = tracks.slice(0, size);
    const initial = await local.analyzeAlbum(album);
    for (const track of album) await local.probe(track);
    assert.deepEqual(await local.analyzeAlbum(album), initial);
  }
  assert.deepEqual(calls, {probe: 100, album: 5});
  await local.analyzeAlbum(tracks, {dsp: {targetRate: 48000}});
  await local.analyzeAlbum([{...file, rangeWitness: 'changed'}]);
  assert.equal(calls.album, 7);
});

test('identical concurrent analyses share one scan without sharing cancellation', {timeout: 5000}, async () => {
  const file = await request(__filename), started = Promise.withResolvers(), finish = Promise.withResolvers();
  const controller = new AbortController();
  let scans = 0;
  const local = createHifiAnalysis({executable: process.execPath, scan: async (_engine, _job, signal) => {
    scans++; started.resolve(signal); return finish.promise;
  }});
  const first = local.analyze(file);
  const worker = await started.promise;
  const other = local.analyze(file, {signal: controller.signal});
  await new Promise(resolve => {
    const listen = controller.signal.addEventListener.bind(controller.signal);
    controller.signal.addEventListener = (...args) => {listen(...args); resolve();};
  });
  controller.abort();
  await assert.rejects(other, {code: 'ERR_HIFI_CANCELLED'});
  assert.equal(worker.aborted, false);
  finish.resolve({value: 1});
  assert.deepEqual(await first, {value: 1});
  assert.equal(scans, 1);
});

test('main-only analysis rejects missing authorization and already-cancelled work', async () => {
  const local = createHifiAnalysis({executable: process.execPath});
  await assert.rejects(local.analyze({path: process.execPath}), {code: 'ERR_HIFI_REQUEST'});
  await assert.rejects(local.analyze(null, {signal: AbortSignal.abort()}), {code: 'ERR_HIFI_CANCELLED'});
  await assert.rejects(local.analyzeAlbum([]), {code: 'ERR_HIFI_REQUEST'});
  await assert.rejects(local.analyzeAlbum([{}], {dsp: {targetRates: [44100, 48000]}}), {code: 'ERR_HIFI_REQUEST'});
});

localNative('v2 per-member DR, PLR and one-shot transferred STFT match the streamed PCM', async (dir, engine) => {
  const rate = 8000, channels = 1, snapshots = [];
  const local = createHifiAnalysis({...engine, onMemory: info => snapshots.push(info)});
  const samples = Float64Array.from({length: rate * 6}, (_, i) => (i % 2 ? -1 : 1) * (i < rate * 3 ? 0.125 : 0.5));
  const file = await request(writeWave('dr-test', samples, {rate, channels, dir}));
  const scalar = await local.analyze(file);
  near(scalar.drScore, 0.85 * 20 * Math.log10(4), 1e-8);
  const chart = await local.analyze(file, {includeStft: true});
  assert.equal(chart.stft.values.constructor, Float32Array);
  assert.equal(chart.stft.values.length, chart.stft.freqBands * chart.stft.timeBuckets);
  assert.equal(snapshots[0].frameQueue, 0);
  assert.equal(snapshots[1].frameQueue, 2048);
  assert.ok(snapshots[1].memoryBytesUsed <= 8 * 1024 * 1024);
  assert.equal((await local.analyze(file)).stft, undefined);
  const short = await request(writeWave('short', tone(2, 997, -15, {rate, channels}), {rate, channels, dir}));
  const album = await local.analyzeAlbum([file, short]);
  assert.ok(Number.isFinite(album.tracks[1].plr));
  assert.equal(album.tracks[0].drScore, scalar.drScore);
  assert.equal(album.tracks[1].plr, album.tracks[1].truePeakDbtp - album.tracks[1].integratedLufs);
  assert.equal(album.tracks[1].drScore, null);
});

localNative('private shifted CUE trims before measurement, rejects too-short overlap and destroys 24-bit previews on stale route', async (root, engine) => {
  const hifi = createHifiAnalysis(engine);
  const {createGStreamerAbxPreview} = require('../src/main/gstreamer-abx-preview');
  const rate = 8000, shift = 16384, lead = 17;
  let seed = 19, version = 1;
  const mono = Float64Array.from({length: 82000}, () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5) / 2);
  const make = (name, pad) => request(writeWave(name, Float64Array.from({length: mono.length + pad}, (_, i) => mono[i - pad] ?? 0),
    {rate, channels: 1, dir: root}), {startNs: lead * 125000});
  const a = await make('trim-a', 0), b = await make('trim-b', shift);
  let released = 0;
  const adapter = createGStreamerAbxPreview({dataDir: root, ...engine, offlineTest: true,
    readRoute: () => ({mode: 'wasapi-exclusive', id: 'offline', version, volume: 1}), reserveOutput: () => () => {released++;}});
  const start = (length, right = b) => adapter.start({a, b: right, range: {startFrame: 13, endFrame: 13 + length}, trials: 1});
  const dirs = () => fs.readdirSync(root).filter(name => name.startsWith('gstreamer-preview-'));
  await assert.rejects(start(shift + 1599), {code: 'ABX_ALIGNMENT'});
  await assert.rejects(start(80001), {code: 'ABX_ALIGNMENT'});
  const first = await start(shift + 1600);
  assert.equal(dirs().length, 1);
  const dir = path.join(root, dirs()[0]);
  assert.equal(fs.readdirSync(dir).length, 2);
  for (const file of fs.readdirSync(dir)) {
    const row = await hifi.analyze(await request(path.join(dir, file)));
    assert.equal(row.source.validBits, 24); assert.equal(row.measurement.frames, 1600);
    assert.equal(row.source.rate, rate); assert.ok(row.truePeakDbtp <= -12);
  }
  await adapter.cancel(first.sessionId);
  assert.deepEqual(dirs(), []);
  const reversed = await adapter.start({a: b, b: a, range: {startFrame: 13, endFrame: 13 + shift + 1601}, trials: 1});
  const reverseDir = path.join(root, dirs()[0]);
  assert.equal(fs.readdirSync(reverseDir).length, 2);
  for (const file of fs.readdirSync(reverseDir)) {
    const row = await hifi.analyze(await request(path.join(reverseDir, file)));
    assert.equal(row.source.validBits, 24); assert.equal(row.measurement.frames, 1601);
  }
  await adapter.cancel(reversed.sessionId);
  assert.deepEqual(dirs(), []);
  const {sessionId} = await start(80000);
  version++;
  adapter.preview({sessionId, choice: 'X', trial: 1});
  adapter.answer({sessionId, choice: 'A', trial: 1});
  await assert.rejects(adapter.finish(sessionId), {code: 'ABX_PREVIEW_FAILED'});
  assert.equal(released, 1);
  assert.deepEqual(dirs(), []);
  fs.appendFileSync(b.path, 'changed');
  await assert.rejects(start(80000), {code: 'ABX_ALIGNMENT'});
});

native('frozen WAV/FLAC source PCM, exact offset and differences', async () => {
  const a = await request(source('m441-wav'));
  const b = await request(source('m441-flac'));
  const exact = await hifi.compare(a, b);
  const {files, cases} = manifest;
  assert.equal(exact.status, 'equal');
  assert.equal(exact.offsetFrames, 0);
  assert.equal(exact.precision, 'canonical-s32');
  assert.equal(exact.overlapFrames, cases['compare-equal'].overlapFrames);
  assert.equal(exact.peakDifference, 0);
  assert.equal(exact.rmsDifference, 0);
  assert.deepEqual(exact.a.source.layout, ['FL', 'FR']);
  assert.equal(exact.a.source.container, 'wave');
  assert.equal(exact.a.source.validBits, 24);
  assert.equal(exact.a.source.containerBits, 24);
  assert.equal(exact.a.pcmSha256, files['m441-wav'].pcmSha256);
  assert.equal(exact.b.source.container, 'flac');
  assert.equal(exact.b.source.validBits, 24);
  assert.equal(exact.b.source.containerBits, null);
  assert.equal(exact.b.pcmSha256, exact.a.pcmSha256);
  const offset = await hifi.compare(a, await request(source('compare-offset')));
  const expectedOffset = cases['compare-offset'];
  assert.equal(offset.status, 'offset');
  assert.equal(offset.offsetFrames, expectedOffset.offsetFrames);
  assert.deepEqual(offset.alignment.aRange, expectedOffset.sourceRange);
  assert.deepEqual(offset.alignment.bRange, expectedOffset.targetRange);
  assert.equal(offset.differingFrames, 0);
  const change = await hifi.compare(a, await request(source('compare-changed')));
  const expected = cases['compare-different'];
  assert.equal(change.status, 'different');
  assert.equal(change.offsetFrames, 0);
  assert.equal(change.differingFrames, expected.differingFrames);
  assert.equal(change.differingSamples, expected.differingSamples);
  assert.equal(change.differingFrameRate, expected.differingFrames / exact.overlapFrames);
  assert.equal(change.peakDifference, 2 ** -23);
  near(change.rmsDifference, 2 ** -23 * Math.sqrt(3 / (exact.overlapFrames * 2)), 1e-15);
  const incompatible = await hifi.compare(a, await request(source('m480-wav')));
  assert.equal(incompatible.status, 'unsupported');
  assert.equal(incompatible.reason, 'sample-rate');
  const absent = await hifi.compare(a, await request(source('compare-offset')), {maxOffsetFrames: 112});
  assert.equal(absent.status, 'unaligned');
  assert.equal(absent.offsetFrames, null);
  evidence.comparison = {exact, offset, change, incompatible, absent};
});

native('actual float precision and ext-WAVE container padding', async () => {
  init();
  const samples = Float64Array.from({length: 512}, (_, i) => (i - 256) / 1024);
  const a = await request(writeWave('float32', samples, {float: true, bits: 32}));
  const b = await request(writeWave('float64', samples, {float: true, bits: 64}));
  const exact = await hifi.compare(a, b);
  assert.equal(exact.status, 'equal');
  assert.equal(exact.precision, 'decoded-f64');
  assert.equal(exact.a.pcmSha256, null);
  assert.equal(exact.a.source.containerBits, 32);
  assert.equal(exact.a.source.significandBits, 24);
  assert.equal(exact.b.source.containerBits, 64);
  assert.equal(exact.b.source.validBits, 64);
  assert.equal(exact.b.source.significandBits, 53);
  samples[77] += 2 ** -42;
  const delta = await hifi.compare(a, await request(writeWave('float64-tiny-delta', samples, {float: true, bits: 64})));
  assert.equal(delta.status, 'different');
  assert.equal(delta.peakDifference, 2 ** -42);
  const valid = await hifi.analyze(await request(source('b441-compatible24')));
  assert.equal(valid.source.containerBits, 32);
  assert.equal(valid.source.validBits, 24);
  assert.equal(valid.pcmSha256, manifest.files['b441-compatible24'].pcmSha256);
  const strict32 = await hifi.analyze(await request(source('b441-wav')));
  assert.equal(strict32.source.containerBits, 32);
  assert.equal(strict32.source.validBits, 32);
  assert.equal(strict32.pcmSha256, manifest.files['b441-wav'].pcmSha256);
  assert.notEqual(strict32.pcmSha256, valid.pcmSha256);
  const malformed = path.join(root, 'invalid-padding.wav');
  const raw = fs.readFileSync(source('b441-compatible24'));
  assert.equal(raw.toString('ascii', 60, 64), 'data');
  raw[68] = 1;
  fs.writeFileSync(malformed, raw);
  await assert.rejects(hifi.analyze(await request(malformed)), {code: 'ERR_HIFI_INVALID_PADDING'});
  evidence.representations = {exact, delta, valid, strict32};
});

native('CUE half-open frames, pinned F64 SRC and explicit same-rate profile', async () => {
  const file = source('m441-wav');
  const lossless = source('m441-flac');
  const cases = manifest.cases;
  const rows = [];
  for (const track of cases['dx5-same-cue'].tracks) {
    for (const input of [file, lossless]) {
      const segment = await request(input, {startNs: track.startNs, stopNs: track.stopNs});
      const row = await hifi.analyze(segment);
      assert.deepEqual(row.range, {startFrame: track.range[0], endFrame: track.range[1],
        frames: track.range[1] - track.range[0], requestedStartNs: track.startNs, requestedStopNs: track.stopNs});
      assert.equal(row.pcmSha256, track.pcmSha256);
      assert.equal(row.fileWitness, segment.witness);
      assert.match(row.key, /^[a-f0-9]{64}$/u);
      assert.equal(row.measurement.frames, row.range.frames);
      rows.push(row);
    }
  }
  const original = await request(file);
  const plain = await hifi.analyze(original);
  const explicit = await hifi.analyze(original, {dsp: {targetRate: 44100}});
  assert.deepEqual(explicit, plain);
  assert.equal(plain.range.requestedStopNs, -1);
  assert.equal(explicit.measurement.profile, 'gst-pcm-v1:f64:q10:44100');
  assert.equal(explicit.measurement.resampled, false);
  const resampled = await hifi.analyze(original, {dsp: {targetRate: 48000}});
  const ref = f64Reference(file, 44100, 48000, 'f64-src');
  assert.equal(sha(ref), '008f2513261adaa61c054b366ff4fda11eb83031382618f6e2d1cc9b3f8aca4f');
  assert.equal(resampled.measuredPcmSha256, sha(ref));
  assert.equal(resampled.measurement.frames, ref.length / 16);
  assert.equal(resampled.source.rate, 44100);
  assert.deepEqual(resampled.source.layout, ['FL', 'FR']);
  assert.equal(resampled.measurement.rate, 48000);
  assert.equal(resampled.measurement.profile, 'gst-pcm-v1:f64:q10:48000');
  assert.equal(resampled.measurement.resampled, true);
  assert.equal(resampled.measurement.gstreamer, '1.28.9');
  assert.equal(resampled.pcmSha256, null);
  assert.notEqual(resampled.key, plain.key);
  near(resampled.samplePeakDbfs, -63.455877052838765, 1e-9);

  const track = cases['dx5-same-cue'].tracks[1];
  const cue = await request(lossless, {startNs: track.startNs, stopNs: track.stopNs});
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.toString('ascii', 36, 40), 'data');
  const samples = Float64Array.from({length: (track.range[1] - track.range[0]) * 2},
    (_, i) => bytes.readIntLE(44 + (track.range[0] * 2 + i) * 3, 3) / 2 ** 23);
  const cropped = writeWave('special-cue-crop', samples, {rate: 44100, channels: 2, bits: 24});
  const cueRef = f64Reference(cropped, 44100, 48000, 'f64-cue-src');
  const cueSrc = await hifi.analyze(cue, {dsp: {targetRate: 48000}});
  assert.equal(cueSrc.measuredPcmSha256, sha(cueRef));
  assert.equal(cueSrc.measurement.frames, cueRef.length / 16);
  assert.deepEqual(cueSrc.range, rows[2].range);
  evidence.boundaries = {rows, plain, resampled, cueSrc};
});

native('BS.1770 K weighting, surround/LFE, absolute and album-global relative gate', async () => {
  init();
  // EBU Tech 3341 Table 1, test 1 specifies -23 LUFS for stereo 1 kHz at -23 dBFS peak.
  const stereo = await request(writeWave('ebu-3341-1khz', tone(3, 1000, -23)));
  const relative = await request(writeWave('relative-gate', tone(1, 1000, -48)));
  const absolute = await request(writeWave('absolute-gate', tone(1, 1000, -75)));
  const silent = await request(writeWave('silent', new Float64Array(96000)));
  const row = await hifi.analyze(stereo);
  near(row.integratedLufs, -23, 0.1);
  assert.equal(row.gating.blocks, 27);
  assert.equal(row.gating.passedBlocks, 27);
  near(row.samplePeakDbfs, -23, 0.001);
  near(row.crestFactorDb, 10 * Math.log10(2), 0.001);
  const activeBand = row.spectrum.bands.find(band => band.minHz === 500);
  assert.ok(activeBand.fraction > 0.999);
  const stageResponse = [];
  for (const frequency of [30, 8000]) {
    const expected = kWeightReference48(frequency, -30);
    const observed = await hifi.analyze(await request(writeWave('k-weighting-' + frequency, tone(2, frequency, -30))));
    near(observed.integratedLufs, expected, 0.05);
    stageResponse.push({frequency, expected, observed: observed.integratedLufs});
  }
  const quiet = await hifi.analyze(relative);
  near(quiet.integratedLufs, -48, 0.1);
  const under = await hifi.analyze(absolute);
  const zero = await hifi.analyze(silent);
  assert.equal(under.integratedLufs, null);
  assert.equal(under.gating.absoluteBlocks, 0);
  assert.equal(zero.integratedLufs, null);
  assert.equal(zero.truePeakDbtp, null);
  assert.ok(zero.spectrum.bands.every(band => band.meanSquare === 0 && band.fraction === null));

  const surround = async (name, selected) => hifi.analyze(await request(writeWave(name,
    tone(1, 1000, -23, {channels: 6, selected}), {channels: 6, mask: 0x3f})));
  const front = await surround('front', [0]), rear = await surround('surround', [4]), lfe = await surround('lfe', [3]);
  assert.deepEqual(front.source.layout, ['FL', 'FR', 'FC', 'LFE1', 'RL', 'RR']);
  near(rear.integratedLufs - front.integratedLufs, 10 * Math.log10(1.41), 0.01);
  near(row.integratedLufs - front.integratedLufs, 10 * Math.log10(2), 0.01);
  assert.equal(lfe.integratedLufs, null);
  near(lfe.samplePeakDbfs, -23, 0.001);
  const rear71 = await hifi.analyze(await request(writeWave('surround-7-1-back',
    tone(1, 1000, -23, {channels: 8, selected: [4]}), {channels: 8, mask: 0x63f})));
  const side71 = await hifi.analyze(await request(writeWave('surround-7-1-side',
    tone(1, 1000, -23, {channels: 8, selected: [6]}), {channels: 8, mask: 0x63f})));
  near(rear71.integratedLufs, front.integratedLufs, 0.01);
  near(side71.integratedLufs, rear.integratedLufs, 0.01);

  const segments = [stereo, relative, absolute, silent];
  const album = await hifi.analyzeAlbum(segments);
  near(album.integratedLufs, row.integratedLufs, 0.005);
  assert.equal(album.gating.blocks, 48);
  assert.equal(album.gating.absoluteBlocks, 34);
  assert.equal(album.gating.passedBlocks, 27);
  assert.deepEqual(album.tracks.map(item => item.key), [row, quiet, under, zero].map(item => item.key));
  assert.equal(album.measurement.profile, 'gst-pcm-v1:f64:q10:48000');
  const reversed = await hifi.analyzeAlbum([relative, stereo, absolute, silent]);
  assert.notEqual(reversed.key, album.key);
  assert.equal(reversed.tracks[0].key, quiet.key);
  const frozenQuiet = await request(source('album-quiet')), frozenLoud = await request(source('album-loud'));
  const frozenAlbum = await hifi.analyzeAlbum([frozenQuiet, frozenLoud], {dsp: {targetRates: [44100, 48000]}});
  assert.equal(frozenAlbum.measurement.profile, null);
  assert.equal(frozenAlbum.measurement.rate, null);
  assert.deepEqual(frozenAlbum.measurement.profiles, ['gst-pcm-v1:f64:q10:44100', 'gst-pcm-v1:f64:q10:48000']);
  assert.deepEqual(frozenAlbum.tracks.map(row => row.fileWitness), [frozenQuiet.witness, frozenLoud.witness]);
  near(frozenAlbum.tracks[1].integratedLufs - frozenAlbum.tracks[0].integratedLufs, 4, 0.2);
  near(frozenAlbum.integratedLufs, 10 * Math.log10(frozenAlbum.tracks
    .reduce((sum, item) => sum + 10 ** (item.integratedLufs / 10) / 2, 0)), 0.02);
  assert.equal(frozenAlbum.truePeakDbtp, Math.max(...frozenAlbum.tracks.map(item => item.truePeakDbtp)));
  evidence.loudness = {row, quiet, under, zero, front, rear, lfe, rear71, side71, stageResponse, album, reversed, frozenAlbum};
});

native('true-peak over sample peak, independent SRC reference and rail evidence', async () => {
  const file = source('true-peak');
  const sample = await hifi.analyze(await request(file));
  const expected = manifest.cases['true-peak'];
  const reference = f64Reference(file, 48000, 192000, 'oversample-48k');
  const [start, end] = expected.sustainedInterior;
  let referencePeak = 0;
  for (let offset = start * 64; offset < end * 64; offset += 8) referencePeak = Math.max(referencePeak, Math.abs(reference.readDoubleLE(offset)));
  assert.ok(sample.measurement.truePeakOversample >= 4);
  near(sample.samplePeakDbfs, expected.samplePeakDbfs, 1e-9);
  near(sample.truePeakDbtp, expected.analyticalTruePeakDbtp, 0.3);
  near(sample.truePeakDbtp, 20 * Math.log10(referencePeak), 0.3);
  assert.ok(sample.intersampleOver);
  assert.equal(sample.clippedSamples, 0);
  for (const rate of [44100, 96000]) {
    const value = await hifi.analyze(await request(writeWave('interpolated-' + rate,
      tone(0.5, rate / 4, -0.4, {rate, phase: Math.PI / 4, fade: 512}), {rate})));
    near(value.truePeakDbtp, -0.4, 0.3);
    near(value.samplePeakDbfs, -0.4 + 20 * Math.log10(Math.SQRT1_2), 0.01);
    evidence['truePeak' + rate] = value;
  }
  const high = await hifi.analyze(await request(writeWave('true-peak-high-frequency',
    tone(0.5, 21000, -0.4, {phase: Math.PI / 128, fade: 2048}))));
  near(high.truePeakDbtp, -0.4, 0.3);
  const rails = await hifi.analyze(await request(source('full-scale')));
  assert.ok(rails.fullScaleSamples > 0);
  assert.equal(rails.clippedSamples, 0);
  const float = await hifi.analyze(await request(writeWave('float-over', [0, 1.125, -1.125, 1, 0, 0], {float: true, bits: 64})));
  assert.equal(float.clippedSamples, 2);
  assert.equal(float.fullScaleSamples, 3);
  const short = await hifi.analyze(await request(source('short')));
  assert.equal(short.range.frames, 2);
  assert.equal(short.integratedLufs, null);
  assert.equal(short.loudnessStatus, 'too-short');
  evidence.truePeak = {sample, referencePeak, high, rails, float, short};
});

native('DSD/DoP guard and corruption, changed-file cache witness and cancellation', async () => {
  evidence.rejections = {};
  for (const id of ['silence-dsf', 'silence-dff', 'silence-dop-wav', 'silence-dop-flac', 'silence-dop-24in32',
    'broken-dsf', 'broken-dff', 'mixed-dop', 'disguised-dsf', 'disguised-dop']) {
    const chosen = await request(source(id));
    await assert.rejects(hifi.analyze(chosen),
      error => {
        evidence.rejections[id] = error.code;
        if (id.startsWith('silence-')) return error.code === 'ERR_HIFI_DSD';
        return ['ERR_HIFI_DSD', 'ERR_HIFI_DOP_MALFORMED', 'ERR_HIFI_SOURCE_PROBE', 'ERR_HIFI_UNSUPPORTED_FORMAT'].includes(error.code);
      }, id);
  }
  await assert.rejects(hifi.analyze(await request(source('silence-dop-wav'), {stopNs: 15000})), {code: 'ERR_HIFI_DSD'});
  const coincidence = await hifi.analyze(await request(source('pcm-marker-coincidence')));
  assert.ok(coincidence.range.frames > 0);

  const file = writeWave('replacement', tone(1, 997, -23));
  const unchanged = await request(file);
  const first = await hifi.analyze(unchanged);
  first.source.layout[0] = 'changed-result-only';
  const cached = await hifi.analyze(unchanged);
  assert.equal(cached.source.layout[0], 'FL');
  const replacement = writeWave('replacement-next', tone(1, 997, -24));
  fs.renameSync(replacement, file);
  await assert.rejects(hifi.analyze(unchanged), {code: 'ERR_HIFI_FILE_CHANGED'});
  const second = await hifi.analyze(await request(file));
  assert.notEqual(second.fileWitness, cached.fileWitness);
  assert.notEqual(second.key, cached.key);
  assert.notEqual(second.pcmSha256, cached.pcmSha256);
  evidence.replacement = {before: cached, after: second};

  const controller = new AbortController();
  const local = await request(writeWave('cancel-long', tone(15, 1234, -20)));
  const pending = assert.rejects(hifi.analyze(local, {signal: controller.signal}), {code: 'ERR_HIFI_CANCELLED'});
  await delay(100);
  controller.abort();
  await pending;
  assert.equal((await hifi.analyze(await request(source('short')))).range.frames, 2);
});
