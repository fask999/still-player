
'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const {PassThrough} = require('node:stream');
const {EventEmitter} = require('node:events');
const {existsSync} = require('node:fs');
const {gstreamerRuntime} = require('../src/main/gstreamer-runtime');
const {createInterface} = require('node:readline');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {pathToFileURL} = require('node:url');
const vm = require('node:vm');
const {test} = require('node:test');
const {createHandlers, invokeSafely, resolveHifiAlbum} = require('../src/main/ipc-handlers');
const {createGStreamerService, createGStreamerAbxPreview} = require('../src/main/gstreamer');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {createGStreamerTransport, encodeNativeText} = require('../src/main/gstreamer-transport');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {createMediaFileReader} = require('../src/main/media-file-safety');

const helper = process.env.STILL_HIFI_PRODUCT_NATIVE;
const corpus = process.env.STILL_HIFI_PRODUCT_CORPUS;
const evidence = process.env.STILL_HIFI_PRODUCT_EVIDENCE;
const controlled = {skip: !(helper && corpus) && 'Set STILL_HIFI_PRODUCT_NATIVE and STILL_HIFI_PRODUCT_CORPUS', timeout: 35000};
const fixtureOutput = 'wasapi:still-hifi-offline';
const reader = createMediaFileReader();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = encodeNativeText;
const HIFI_SRC = '008f2513261adaa61c054b366ff4fda11eb83031382618f6e2d1cc9b3f8aca4f';
const CUE_SRC = 'cf3cdff5d7b401a0056d2b681f8156d31f866a6b49991f8ca28d70abda0fe8bb';

async function location(id, startNs = 0, stopNs = -1) {
  const manifest = JSON.parse(await fs.readFile(path.join(corpus, 'manifest.json'), 'utf8'));
  const file = manifest.files[id];
  assert.ok(file, id);
  const verified = await reader.inspect(path.join(corpus, file.path));
  assert.equal(digest(await fs.readFile(verified.path)), file.sha256);
  return {path: verified.path, witness: verified.identity, startNs, stopNs};
}

function oneShot() {
  const handle = Promise.withResolvers();
  let watchdog = setTimeout(() => handle.reject(Error('Timed out waiting for the helper terminal event')), 7000);
  return {notify(row) {clearTimeout(watchdog); watchdog = null; handle.resolve(row);}, promise: handle.promise,
    dispose() {if (watchdog) clearTimeout(watchdog);}};
}

async function native(t, args) {
  const transcript = [], errors = [], terminal = oneShot();
  terminal.promise.catch(() => {});
  let child;
  const host = createGStreamerTransport({executable: helper,
    spawnImpl: (exe, _, options) => {child = spawn(exe, args, options); child.stderr.on('data', bytes => errors.push(bytes)); return child;},
    onEvent(row) {if (row.event !== 'spectrum') transcript.push({event: row}); if (['end', 'error'].includes(row.event)) terminal.notify(row);}});
  t.after(async () => {
    terminal.dispose();
    if (!host.exitEvidence()) {host.requestTermination(); await host.waitForExit(4000);}
  });
  const command = async (command, ...args) => {
    const record = {command, args};
    transcript.push(record);
    try {const row = await host.request(command, args); record.row = row; return row;}
    catch (error) {record.error = {code: error.code, message: error.message, released: error.released}; throw error;}
  };
  return {host, command, transcript, errors, terminal: terminal.promise,
    async quit() {
      host.expectExit();
      assert.equal((await command('quit')).released, true);
      return host.waitForExit(5000);
    }};
}

const argsFor = (id, row, output = fixtureOutput, ...extensions) =>
  [id, encode(pathToFileURL(row.path).href), row.startNs, row.stopNs, encode(output), 1, encode(row.witness), ...extensions, 'precision=preserve'];
const plan = (device, rate, target, mode = 'off', gain = 1, ceiling = 0, measured = 0) =>
  'pcm=' + encode([1, encode(device), rate, target, mode, gain, ceiling, measured].join('|'));

async function evidenceDirectory(t, prefix) {
  const dir = await fs.mkdtemp(path.join(evidence || await fs.realpath(os.tmpdir()), prefix));
  if (!evidence) t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}

async function capture(t, work, id, source, {extensions = [], output = fixtureOutput, frames, hash, rate, requireSrc, compareGain} = {}) {
  const capturePath = path.join(work, id + '.pcm');
  const host = await native(t, ['--test-exclusive-audio-capture', capturePath]);
  const ready = await host.command('hello');
  assert.equal(ready.capabilities.pcmProcessing, 1);
  const started = await host.command('open', ...argsFor(1, source, output, ...extensions));
  assert.equal(started.state, 'playing');
  assert.equal(started.signalPath.source.bitsPerSample, 24);
  assert.equal(started.signalPath.output.sampleRate, rate);
  const {pcmProcessing} = started;
  if (requireSrc) {
    assert.equal(started.signalPath.output.format, 'F64LE');
    assert.equal(pcmProcessing.rangeMatched, true);
    assert.equal(pcmProcessing.outputRate, rate);
    assert.equal(pcmProcessing.sourceValidBits, 24);
    assert.equal(pcmProcessing.endpointVerified, false, 'filesink supplies no endpoint proof');
  } else assert.equal(pcmProcessing, null);
  const ended = await host.terminal;
  assert.equal(ended.event, 'end');
  assert.equal(ended.released, true);
  assert.equal(ended.token, started.token);
  assert.ok(ended.epoch > started.epoch);
  const exit = await host.quit();
  const bytes = await fs.readFile(capturePath);
  const actual = digest(bytes);
  const width = requireSrc ? 8 : 3;
  assert.equal(bytes.length / (width * 2), frames);
  if (hash) assert.equal(actual, hash);
  let peak = 0;
  for (let index = 0; index < bytes.length; index += width) {
    const value = requireSrc ? bytes.readDoubleLE(index) : bytes.readIntLE(index, 3) / 8388608;
    peak = Math.max(peak, Math.abs(value));
    if (compareGain) assert.equal(value, compareGain.bytes.readIntLE(index / 8 * 3, 3) / 8388608 * compareGain.linear);
  }
  const peakDbfs = 20 * Math.log10(peak);
  assert.ok(peakDbfs <= -60, peakDbfs);
  await fs.writeFile(path.join(work, id + '.json'), JSON.stringify({capturePath, executable: helper, source,
    exit, actual, frames, peakDbfs, transport: host.transcript, stderr: Buffer.concat(host.errors).toString()}, null, 2));
  return {bytes, started};
}

test('joint helper wire rejects malformed options and unproved DSD without a PCM fallback', controlled, async t => {
  const dir = await evidenceDirectory(t, 'still-product-open-');
  const host = await native(t, ['--test-exclusive-audio-sink']);
  await host.command('hello');
  const wav = await location('m441-wav'), planField = plan(fixtureOutput, 44100, 48000);
  await assert.rejects(host.command('open', ...argsFor(1, wav, 'default', 'pcm=AAAA')), {code: 'PCM_INVALID_PLAN', released: true});
  await assert.rejects(host.command('open', ...argsFor(2, wav, 'default', 'dsd=AAAA')), {code: 'INVALID_DSD_ROUTE', released: true});
  await assert.rejects(host.command('open', ...argsFor(3, wav, 'default', planField)), {code: 'PCM_DEVICE_CHANGED', released: true});
  for (const [n, name] of ['silence-dsf', 'silence-dff', 'disguised-dsf'].entries()) {
    const dsd = await location(name);
    const open = argsFor(n + 4, dsd, 'default').slice(0, -1);
    const code = name === 'disguised-dsf' ? 'DSD_SOURCE_INVALID' : 'EXCLUSIVE_DSD_UNSUPPORTED';
    await assert.rejects(host.command('open', ...open), {code, released: true});
  }
  const exit = await host.quit();
  await fs.writeFile(path.join(dir, 'open.json'), JSON.stringify({exit, transcript: host.transcript,
    stderr: Buffer.concat(host.errors).toString()}, null, 2));
});

test('actual selected PCM SRC produces verified reference output and the no-rule path preserves source', controlled, async t => {
  const dir = await evidenceDirectory(t, 'still-product-src-');
  const wav = await location('m441-wav');
  await capture(t, dir, 'whole-q10', wav, {extensions: [plan(fixtureOutput, 44100, 48000)],
    frames: 46244, hash: HIFI_SRC, rate: 48000, requireSrc: true});
  const cue = await location('m441-wav', Math.round(14700 * 1e9 / 44100), Math.round(27636 * 1e9 / 44100));
  await capture(t, dir, 'cue-q10', cue, {extensions: [plan(fixtureOutput, 44100, 48000)],
    frames: 14079, hash: CUE_SRC, rate: 48000, requireSrc: true});
  const source = await capture(t, dir, 'no-rule', wav, {output: 'default', frames: 42487, rate: 44100});
  const gain = 10 ** (-7 / 20);
  for (const mode of ['track', 'album']) {
    const result = await capture(t, dir, mode + '-gain', wav, {
      extensions: [plan(fixtureOutput, 44100, 0, mode, gain, -1, -65)],
      frames: 42487, rate: 44100, requireSrc: true, compareGain: {bytes: source.bytes, linear: gain}});
    assert.equal(result.started.pcmProcessing.loudness, mode);
  }
});

const appRoot = path.resolve(__dirname, '..');
const runtimeRoot = process.env.STILL_HIFI_TEST_RUNTIME || path.resolve(appRoot, '../gstreamer/win32-x64');
const localHelper = process.env.STILL_HIFI_TEST_EXECUTABLE || ['still-gstreamer.exe', 'win32-x64/still-gstreamer.exe']
  .map(name => path.join(appRoot, 'native/gstreamer/bin', name)).find(file => existsSync(file));
const localNative = {timeout: 120000,
  skip: !(localHelper && existsSync(localHelper) && existsSync(runtimeRoot)) && 'Local GStreamer helper and runtime required'};

function nonPeriodicWave(attenuationBits = 0) {
  const frames = 48000, wave = Buffer.alloc(44 + frames * 4);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(2, 22);
  wave.writeUInt32LE(48000, 24); wave.writeUInt32LE(192000, 28); wave.writeUInt16LE(4, 32);
  wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(frames * 4, 40);
  let seed = 81;
  for (let i = 44; i < wave.length; i += 2) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    wave.writeInt16LE(((seed >>> 20) - 2048) >> attenuationBits, i);
  }
  return wave;
}

async function localPair(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-preview-wire-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true, maxRetries: 4}));
  const {runtimeEnvironment} = gstreamerRuntime({appRoot, dataDir: dir, env: {...process.env, STILL_GSTREAMER_ROOT: runtimeRoot}});
  const wave = nonPeriodicWave();
  const file = path.join(dir, 'pair.wav'); await fs.writeFile(file, wave);
  const source = {path: file, witness: (await reader.inspect(file)).identity};
  return {dir, input: {a: source, b: source, range: {startFrame: 0, endFrame: 9600}, trials: 1},
    engine: {dataDir: dir, executable: localHelper, runtimeEnvironment, chooseX: () => 0,
      readRoute: () => ({id: fixtureOutput, mode: 'wasapi-exclusive', volume: 1, version: 1})}};
}

test('synthetic 24-bit preview uses the local helper test sink and proves release', localNative, async t => {
  const {dir, input, engine} = await localPair(t), stages = [];
  const adapter = createGStreamerAbxPreview({...engine, offlineTest: true,
    previewSpawn: (exe, _, options) => spawn(exe, ['--test-exclusive-audio-sink'], options),
    reserveOutput: () => () => stages.push('released'), onPreviewProof: row => stages.push(row.stage)});
  const {sessionId} = await adapter.start(input);
  adapter.preview({sessionId, choice: 'X', trial: 1});
  adapter.answer({sessionId, choice: 'A', trial: 1});
  assert.equal((await adapter.finish(sessionId)).result.correctCount, 1);
  assert.ok(stages.includes('start-offline')); assert.deepEqual(stages.slice(-2), ['owned-exit', 'released']);
  assert.equal((await fs.readdir(dir)).some(name => name.startsWith('gstreamer-preview-')), false);
});

test('preemption after the first WAV retains the private directory until a failed rm can be retried', localNative, async t => {
  const {dir, input, engine} = await localPair(t);
  const adapter = createGStreamerAbxPreview({...engine, offlineTest: true});
  const {open, rm} = fs;
  let cancellation, directory, attempts = 0;
  t.mock.method(fs, 'open', async (name, ...args) => {
    const handle = await open(name, ...args);
    if (!directory && args[0] === 'wx' && path.basename(path.dirname(name)).startsWith('gstreamer-preview-')) {
      directory = path.dirname(name);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        cancellation = assert.rejects(adapter.preempt(), {code: 'ABX_RELEASE_UNVERIFIED'});
      };
    }
    return handle;
  });
  t.mock.method(fs, 'rm', async (name, options) => {
    if (name === directory && ++attempts === 1) throw Object.assign(new Error('still open'), {code: 'EBUSY'});
    return rm(name, options);
  });
  await assert.rejects(adapter.start(input), {code: 'ABX_RELEASE_UNVERIFIED'});
  await cancellation;
  assert.equal(adapter.state().status, 'closing');
  assert.equal((await fs.readdir(directory)).length, 1);
  await assert.rejects(adapter.start(input), {code: 'ABX_BUSY'});
  assert.deepEqual(await adapter.preempt(), {released: true});
  assert.equal(attempts, 2);
  assert.equal((await fs.readdir(dir)).some(name => name.startsWith('gstreamer-preview-')), false);
  const next = await adapter.start(input);
  await adapter.cancel(next.sessionId);
});

function receiptHost(fault) {
  const child = Object.assign(new EventEmitter(), {pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
  const pcm = {format: 'S24LE', bitsPerSample: 24, containerBits: 24, channels: 2, sampleRate: 48000, layout: 'interleaved'};
  const signalPath = {mode: 'wasapi-exclusive', output: pcm, hardware: pcm};
  const send = row => child.stdout.write(JSON.stringify(row) + '\n');
  child.stdin.on('data', bytes => {
    const [id, command] = String(bytes).trim().split('\t');
    const base = {id: Number(id), ok: true, token: 1, released: false};
    if (command === 'open') return send({...base, epoch: 1, state: 'paused', signalPath});
    if (command === 'resume') {
      const submittedSignalPath = {...signalPath, token: 1, epoch: 2, source: null, precisionPolicy: 'preserve', precisionLoss: 'none',
        hardware: {...pcm, channelMask: 3, sampleRate: fault === 'hardware' ? 44100 : 48000},
        submission: {generation: '1', qpc: '1', qpcFrequency: '1', validFrames: '48', fillFrames: '0', releaseFlags: 0,
          gainFirst: 1, gainLast: fault === 'gain' ? 0.5 : 1, gainRamp: false, silent: false, prefill: false,
          quantization: 'none', tpdfSamples: '0'}};
      if (fault === 'stale') submittedSignalPath.epoch = 1;
      if (fault === 'device') submittedSignalPath.deviceId = 'different';
      send({...base, epoch: 2, state: 'playing', submittedSignalPath: ['missing', 'stopped'].includes(fault) ? null : submittedSignalPath});
      if (fault === 'async') setImmediate(() => send({event: 'error', token: 1, epoch: 3, released: false}));
      else if (fault !== 'stopped') send({event: 'end', token: 1, epoch: 3, released: true});
      return;
    }
    send({...base, state: 'stopped', epoch: 4, released: true});
    if (command === 'quit') setImmediate(() => child.emit('close', 0, null));
  });
  return child;
}

test('exclusive transport requires a valid submission even when resume and end arrive together', localNative, async t => {
  const {input, engine, dir} = await localPair(t);
  for (const fault of ['none', 'missing', 'hardware', 'gain', 'stale', 'device', 'stopped']) {
    const stages = [];
    const adapter = createGStreamerAbxPreview({...engine, previewSpawn: () => receiptHost(fault),
      reserveOutput: () => () => stages.push('released'), onPreviewProof: row => stages.push(row.stage)});
    const {sessionId} = await adapter.start(input);
    adapter.preview({sessionId, choice: 'X', trial: 1});
    adapter.answer({sessionId, choice: 'A', trial: 1});
    if (fault === 'none') assert.equal((await adapter.finish(sessionId)).result.correctCount, 1);
    else {
      await assert.rejects(adapter.finish(sessionId), {code: 'ABX_PREVIEW_FAILED'});
      assert.equal(adapter.state().result, undefined);
    }
    assert.equal(stages.includes('start-submitted'), fault === 'none');
    assert.deepEqual(stages.slice(-2), ['owned-exit', 'released']);
    assert.equal((await fs.readdir(dir)).some(name => name.startsWith('gstreamer-preview-')), false);
  }
});

test('an unsolicited helper error closes the active session without waiting for a command', localNative, async t => {
  const {input, engine} = await localPair(t), failed = Promise.withResolvers(), stages = [];
  const adapter = createGStreamerAbxPreview({...engine, previewSpawn: () => receiptHost('async'),
    onPreviewFailure: failed.resolve, reserveOutput: () => () => stages.push('released'), onPreviewProof: row => stages.push(row.stage)});
  const {sessionId} = await adapter.start(input);
  adapter.preview({sessionId, choice: 'X', trial: 1});
  assert.equal((await failed.promise).status, 'closing');
  assert.ok(stages.includes('start-submitted'));
  assert.throws(() => adapter.answer({sessionId, choice: 'A', trial: 1}), {code: 'ABX_STALE'});
  await assert.rejects(adapter.finish(sessionId), {code: 'ABX_PREVIEW_FAILED'});
  assert.deepEqual(stages.slice(-2), ['owned-exit', 'released']);
});

async function application(t, dir) {
  const choose = [];
  const sources = new Map();
  for (const id of ['m441-wav', 'm441-flac', 'compare-changed', 'album-quiet', 'album-loud'])
    sources.set(id, await location(id));
  const tracks = [...sources.keys()].map((id, index) => ({id, title: id, path: sources.get(id).path, subsong: 0,
    album: id.startsWith('album') ? 'Fixture album' : '', editionKey: 'ed1_' + (id.startsWith('album') ? 'fixture' : id), supported: true, valid: true, artist: 'Fixture',
    trackNumber: index + 1, discNumber: 1}));
  const library = {getTrack: id => tracks.find(row => row.id === id), list: () => ({tracks}),
    resolveGStreamerLocation: input => sources.get(tracks.find(row => row.path === input.path)?.id)};
  const analysis = createHifiAnalysis({executable: helper});
  const app = createGStreamerService({executable: helper, dataDir: dir, analysis, resolveLocation: library.resolveGStreamerLocation,
    spawnImpl: (exe, _, options) => spawn(exe, ['--test-exclusive-audio-sink'], options)});
  await app.initialize();
  const proofs = [], publicEvents = [];
  let preview;
  const coordinator = createPlaybackCoordinator({engines: {local: app}, preemptPreview: () => preview.preempt()});
  preview = createGStreamerAbxPreview({dataDir: dir, executable: helper, peakLimitDbfs: -60,
    readRoute: async () => ({id: fixtureOutput, mode: 'wasapi-exclusive', volume: 1, version: 'GStreamer 1.28.9'}),
    reserveOutput: coordinator.acquirePreview, chooseX: () => 0, offlineTest: true,
    previewSpawn: (exe, _, options) => spawn(exe, ['--test-exclusive-audio-sink'], options),
    onPreviewProof: value => proofs.push(value)});
  t.after(async () => {await coordinator.beginShutdown().settled; await app.close();});
  const handlers = createHandlers({library, coordinator, localEngine: app, hifiAnalysis: analysis, abxPreview: preview,
    dialog: {showOpenDialog: () => ({canceled: false, filePaths: [choose.shift()]})}, window: () => null,
    emit: (name, value) => publicEvents.push({name, value})});
  let api;
  const preload = await fs.readFile(path.join(__dirname, '../src/main/preload.js'), 'utf8');
  vm.runInNewContext(preload, {require: () => ({
    contextBridge: {exposeInMainWorld: (name, value) => {assert.equal(name, 'still'); api = value;}},
    ipcRenderer: {invoke: (channel, payload) => invokeSafely(handlers[channel], structuredClone(payload))}})});
  return {api, choose, publicEvents, proofs, tracks, app};
}

async function until(probe) {
  const start = performance.now();
  while (performance.now() - start < 7000) {
    if (probe()) return;
    await delay(10);
  }
  assert.fail('Timed out awaiting the private transport proof');
}

test('normal typed preload and handlers authorize local analysis and keep GStreamer blind preview private through pause, resume and preemption',
  controlled, async t => {
    const dir = await evidenceDirectory(t, 'still-product-ipc-');
    const {api, choose, publicEvents, proofs, tracks} = await application(t, dir);
    const invoke = async (...args) => structuredClone(await api.invoke(...args));
    const selectFile = async file => {
      choose.push(file);
      const {kind, id: reference} = await invoke('hifi:choose');
      return {kind, id: reference};
    };
    const select = id => selectFile(tracks.find(track => track.id === id).path);
    const a = await select('m441-wav'), b = await select('compare-changed');
    assert.equal((await invoke('hifi:analyze', {source: a})).range.frames, 42487);
    assert.equal((await invoke('hifi:compare', {a, b})).differingFrames, 3);
    const exact = {kind: 'track', id: 'm441-flac'};
    assert.equal((await invoke('hifi:compare', {a, b: exact})).status, 'equal');
    const album = await invoke('hifi:album', {trackId: 'album-quiet'});
    assert.equal(album.tracks.length, 2);
    assert.equal(album.measurement.scope, 'album');
    assert.ok(album.tracks.every(row => !Object.hasOwn(row, 'fileWitness')));
    await assert.rejects(invoke('hifi:analyze', {source: {...a, path: tracks[0].path}}), /字段无效/u);
    await assert.rejects(invoke('hifi:abxStart', {a, b, startFrame: 0, endFrame: 42000, trials: 2, levelMatch: 'original',
      gain: 1}), /字段无效/u);
    const startPair = (left, right) => invoke('hifi:abxStart', {a: left, b: right, startFrame: 0, endFrame: 42000, trials: 2, levelMatch: 'original'});
    // The frozen precision vectors repeat. Their exact frame matches cannot
    // establish a unique ABX peak over the full offset search window.
    await assert.rejects(startPair(a, b), {code: 'ABX_ALIGNMENT'});
    assert.deepEqual(proofs, []);
    // Keep this distinct pair below the offline route's -60 dBFS limit.
    const wave = nonPeriodicWave(8);
    const leftFile = path.join(dir, 'left.wav'), rightFile = path.join(dir, 'right.wav');
    await fs.writeFile(leftFile, wave);
    for (const frame of [130, 20000, 41400]) wave[44 + frame * 4] ^= 1;
    await fs.writeFile(rightFile, wave);
    const left = await selectFile(leftFile), right = await selectFile(rightFile);
    assert.equal((await invoke('hifi:compare', {a: left, b: right})).differingFrames, 3);
    const start = () => startPair(left, right);
    const startedNormal = await invoke('player:play', {trackId: 'm441-wav'});
    assert.equal(startedNormal.state, 'playing');
    let active = await start();
    let sessionId = active.sessionId;
    const first = await invoke('hifi:abxPreview', {trial: 1, sessionId, choice: 'X'});
    assert.deepEqual(first, {trial: 1, sessionId, accepted: true});
    await until(() => proofs.some(row => row.stage === 'start-offline'));
    assert.deepEqual(proofs.slice(0, 2).map(row => row.stage), ['armed-paused', 'start-offline']);
    assert.ok(proofs[1].epoch > proofs[0].epoch);
    const ordinaryState = await invoke('player:state');
    assert.equal(ordinaryState.state, 'stopped');
    const redacted = JSON.stringify([await invoke('hifi:abxState'), ordinaryState, publicEvents]);
    assert.doesNotMatch(redacted, /gstreamer-preview-|firstPayload|operationId|routeKey|"x":/u);
    await invoke('hifi:abxPause', {sessionId, trial: 1, paused: true});
    await until(() => proofs.some(row => row.stage === 'stop'));
    await invoke('hifi:abxPause', {sessionId, trial: 1, paused: false});
    await until(() => proofs.filter(row => row.stage === 'start-offline').length === 2);
    assert.equal((await invoke('player:play', {trackId: 'm441-flac'})).state, 'playing');
    assert.equal((await invoke('hifi:abxState')).status, 'idle');
    assert.ok(proofs.some(row => row.stage === 'owned-exit'));
    active = await start();
    sessionId = active.sessionId;
    for (const trial of [1, 2]) {
      await invoke('hifi:abxPreview', {trial, sessionId, choice: 'X'});
      active = await invoke('hifi:abxAnswer', {trial, sessionId, choice: 'A'});
      assert.equal(Object.hasOwn(active, 'result'), false);
    }
    const finished = await invoke('hifi:abxFinish', {sessionId});
    assert.equal(finished.result.correctCount, 2);
    assert.equal(finished.result.pValue, 0.25);
    assert.doesNotMatch(JSON.stringify(finished), /gainDb|offsetFrames|measurementRef|pcmSha256|gstreamer-preview-/iu);
    assert.equal((await fs.readdir(dir)).filter(entry => entry.startsWith('gstreamer-preview-')).length, 0);
    await fs.writeFile(path.join(dir, 'typed-ipc.json'), JSON.stringify({first, ordinaryState, proofs, finished,
      compareFrames: 3, album: album.measurement, retainedPreviewDirectories: 0}, null, 2));
  });



function withFixtureOutput(executable, args, options, id, onReadback) {
  const child = spawn(executable, args, options);
  const original = child.stdout;
  const output = new PassThrough();
  createInterface({input: original}).on('line', line => {
    const reply = JSON.parse(line);
    if (Array.isArray(reply.outputs))
      reply.outputs = [{id: 'default', mode: 'default', name: 'Default fixture', exclusive: false, device: null},
        {id, mode: 'wasapi-exclusive', name: 'Exclusive fixture', exclusive: true, device: id.slice(7)}];
    onReadback?.(reply);
    output.write(JSON.stringify(reply) + '\n');
  }).on('close', () => output.end());
  child.stdout = output;
  return child;
}

test('typed PCM settings drive the verified processing wire and real per-track and ordered-album gain', controlled, async t => {
  const dir = await evidenceDirectory(t, 'still-product-settings-');
  const file = path.join(dir, 'processed.f64le');
  const analysis = createHifiAnalysis({executable: helper});
  const quiet = await location('album-quiet'), loud = await location('album-loud');
  const tracks = [{id: 'a', title: 'Quiet', path: quiet.path, album: 'Frozen album', editionKey: 'ed1_frozen', albumArtist: 'Artist',
    trackNumber: 1, supported: true}, {id: 'b', title: 'Loud', path: loud.path, album: 'Frozen album', editionKey: 'ed1_frozen', albumArtist: 'Artist',
    trackNumber: 2, supported: true}];
  const library = {getTrack: id => tracks.find(track => track.id === id), list: () => ({tracks}),
    resolveGStreamerLocation: input => input.path === quiet.path ? quiet : loud};
  const app = createGStreamerService({dataDir: dir, executable: helper, analysis, resolveLocation: library.resolveGStreamerLocation,
    resolveAlbum: track => resolveHifiAlbum(library, track),
    spawnImpl: (exe, _, options) => withFixtureOutput(exe, ['--test-exclusive-audio-capture', file], options, fixtureOutput)});
  await app.initialize();
  t.after(() => app.close());
  const handlers = createHandlers({library, localEngine: app});
  await handlers['audio:select']({id: fixtureOutput});
  await handlers['player:volume']({volume: 1}); // Offline capture requires unit gain.
  const update = value => handlers['audio:preferences'](value);
  const {pcmPreferences} = await update({rateRule: {deviceId: fixtureOutput, sourceRate: 44100, targetRate: 48000, mode: 'fixed'}});
  assert.equal(pcmPreferences.rateRules[0].targetRate, 48000);
  await assert.rejects(update({rateRule: {deviceId: 'wasapi:other', sourceRate: 44100, targetRate: 48000, mode: 'fixed'}}),
    {code: 'PCM_DEVICE_CHANGED'});
  await update({rateRule: {deviceId: fixtureOutput, sourceRate: 44100, mode: 'follow'}});
  const first = await analysis.analyze(quiet);
  const second = await analysis.analyze(loud);
  const album = await analysis.analyzeAlbum([quiet, loud]);
  const read = async (id, result, expected) => {
    const started = await handlers['player:play']({trackId: id});
    assert.equal(started.pcmPolicy.loudness.status, 'planned');
    assert.equal(started.pcmProcessing.loudness, result);
    assert.ok(Math.abs(started.pcmPolicy.loudness.gainDb - expected) <= 0.001);
    const untilStopped = Date.now() + 6000;
    while ((await app.getState()).state === 'playing' && Date.now() < untilStopped) await delay(30);
    assert.equal((await app.getState()).state, 'stopped');
    const bytes = await fs.readFile(file);
    let peak = 0;
    for (let i = 0; i < bytes.length; i += 8) peak = Math.max(peak, Math.abs(bytes.readDoubleLE(i)));
    assert.ok(bytes.length > 0 && 20 * Math.log10(peak) <= -60);
    return {id, result, expected, actual: started.pcmPolicy.loudness.gainDb, frames: bytes.length / 16,
      peakDbfs: 20 * Math.log10(peak), sha256: digest(bytes)};
  };
  await update({loudness: {mode: 'track', targetLufs: -68, truePeakDbtp: -1}});
  const cases = [await read('a', 'track', -68 - first.integratedLufs), await read('b', 'track', -68 - second.integratedLufs)];
  await update({loudness: {mode: 'album', targetLufs: album.integratedLufs - 7, truePeakDbtp: -1}});
  cases.push(await read('a', 'album', -7), await read('b', 'album', -7));
  await fs.writeFile(path.join(dir, 'album-track-settings.json'), JSON.stringify({helper, cases}, null, 2));
});

const dsdProtocol = process.env.STILL_HIFI_PRODUCT_DSD_PROTOCOL;
test('normal typed DSD route reads actual helper carrier capacity, pauses, seeks, resumes and releases both formats',
  {skip: !(dsdProtocol && corpus) && 'Set STILL_HIFI_PRODUCT_DSD_PROTOCOL to the isolated COM fixture helper', timeout: 30000}, async t => {
    const out = 'wasapi:fixture-exclusive-render', logs = [];
    for (const [source, width] of [['dsf', 24], ['dff', 32]]) {
      const dir = await evidenceDirectory(t, 'still-product-dsd-');
      const segment = await location('silence-' + source, 0, 70000000);
      const track = {id: 'silence', title: 'Fixed silence', path: segment.path, subsong: 0, supported: true};
      const library = {getTrack: () => track, list: () => ({tracks: [track]})};
      const settings = {version: 1, routes: [{mode: 'dop', deviceId: out, bitRate: 2822400, wasapiMode: 'push', containerBits: width}]};
      await fs.writeFile(path.join(dir, 'gstreamer-dsd-endpoints.json'), JSON.stringify(settings));
      const wire = [];
      if (evidence) t.after(() => fs.writeFile(path.join(dir, 'dsd-wire.json'), JSON.stringify(wire, null, 2)));
      const local = createGStreamerService({dataDir: dir, executable: dsdProtocol, resolveLocation: () => segment,
        spawnImpl: (exe, _, options) =>
          withFixtureOutput(exe, [width === 24 ? 'dop24' : 'dop32'], {...options, cwd: dir}, out, row => wire.push(row))});
      t.after(() => local.close());
      await local.initialize();
      const handlers = createHandlers({library, localEngine: local});
      assert.deepEqual((await handlers['audio:select']({id: out})).verifiedDsdModes, ['dop']);
      await handlers['audio:preferences']({dsdMode: 'dop', confirmFullScaleDsd: true});
      const opened = await handlers['player:play']({trackId: 'silence'});
      assert.equal(opened.state, 'playing');
      assert.equal(opened.dsdTransport.source, source.toUpperCase());
      assert.equal(opened.dsdTransport.callbackBufferFrames, 75);
      assert.equal(opened.dsdTransport.endpointRate, 176400);
      assert.equal(opened.dsdTransport.validBits, 24);
      assert.equal(opened.dsdTransport.containerBits, width);
      const paused = await handlers['player:pause']();
      assert.equal(paused.state, 'paused');
      const sought = await handlers['player:seek']({position: 0.01});
      assert.equal(sought.state, 'paused');
      const resumed = await handlers['player:toggle']();
      assert.equal(resumed.state, 'playing');
      const deadline = Date.now() + 8000;
      const stopped = async () => {
        while (Date.now() < deadline) {
          const state = await local.getState();
          if (state.state === 'stopped') return state;
          assert.equal(state.state, 'playing', 'the owned helper must remain reachable until EOS');
          await delay(10);
        }
        throw new Error('DSD fixture did not release at EOS');
      };
      const ended = await stopped();
      assert.equal(wire.filter(row => row.event === 'end').length, 1);
      for (const row of wire) {
        if (!row.dsdTransport) continue;
        assert.equal(row.dsdTransport.released, row.released);
        if (row.id && row.dsdTransport.eos) assert.equal(row.state, 'stopped');
      }
      assert.equal(ended.dsdTransport.eos, true);
      assert.equal(ended.dsdTransport.released, true);
      assert.ok(BigInt(ended.dsdTransport.releaseQpc) >= BigInt(ended.dsdTransport.lastSubmitQpc));
      const exit = await local.close();
      assert.equal(exit.released, true);
      const raw = await fs.readFile(path.join(dir, width === 24 ? 'joint-dsf-dop24.raw' : 'joint-dff-dop32.raw'));
      for (let offset = 0; offset < raw.length; offset += width / 8) {
        if (width === 32) assert.equal(raw[offset], 0);
        const word = raw.subarray(offset, offset + width / 8);
        assert.deepEqual([...word.subarray(-3, -1)], [0x69, 0x69]);
        assert.ok([0x05, 0xfa].includes(word[word.length - 1]));
      }
      logs.push({source, width, settings, opened, paused, sought, resumed, ended, exit, captureSha256: digest(raw), bytes: raw.length});
      await fs.writeFile(path.join(dir, 'dsd-typed.json'), JSON.stringify(logs.at(-1), null, 2));
    }
  });

