'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const tempRoot = fs.realpathSync.native(os.tmpdir());
const path = require('node:path');
const {PassThrough} = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

const {createAbxService} = require('../src/main/hifi-abx');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {createHandlers, createLibraryView, invokeSafely} = require('../src/main/ipc-handlers');
const {createLibraryState} = require('../src/renderer/library-state');
const {createLibraryService} = require('../src/main/library');
const {createGStreamerService, ABX_MAX_DURATION_SECONDS, ABX_MIN_DURATION_SECONDS} = require('../src/main/gstreamer');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {gstreamerRuntime} = require('../src/main/gstreamer-runtime');
const {createMediaFileReader} = require('../src/main/media-file-safety');
const {createLyricsService, parseLyrics} = require('../src/main/lyrics');
const {createMetadataCoverService, LIMITS: COVER_LIMITS} = require('../src/main/metadata-covers');
const {lineIndex} = require('../src/renderer/timeline');

const APP_ROOT = path.resolve(__dirname, '..');

function writePcmWav(filePath, {sampleRate = 44100, channels = 2, durationSec = 1, frequency = 440, amplitude = 0.2} = {}) {
  const frames = Math.round(sampleRate * durationSec);
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude * 32767);
    for (let c = 0; c < channels; c++) {
      buf.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  fs.writeFileSync(filePath, buf);
}

function createFakeGStreamerSpawn() {
  const outputs = [{id: 'default', name: 'Default', typeName: 'WASAPI 共享', mode: 'default', default: true}];
  return function spawnImpl() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.emit('close', 0, null); };
    let lineBuf = '';
    child.stdin.on('data', chunk => {
      lineBuf += chunk.toString('utf8');
      for (;;) {
        const idx = lineBuf.indexOf('\n');
        if (idx < 0) break;
        const line = lineBuf.slice(0, idx).trim();
        lineBuf = lineBuf.slice(idx + 1);
        if (!line) continue;
        const [id, cmd] = line.split('\t');
        const reply = payload => child.stdout.write(JSON.stringify({id: Number(id), ok: true, ...payload}) + '\n');
        if (cmd === 'hello') reply({protocol: 1, version: 'GStreamer test', capabilities: {hifiAnalysis: 1}});
        else if (cmd === 'outputs') reply({outputs, selected: outputs[0]});
        else if (cmd === 'state') reply({state: 'stopped', positionNs: 0, durationNs: 0, volume: 1, output: outputs[0]});
        else if (cmd === 'stop' || cmd === 'quit') reply({state: 'stopped', released: true});
        else reply({state: 'playing', positionNs: 0, durationNs: 1000000000, volume: 1, output: outputs[0]});
      }
    });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
}

test('#1 main: hifi-abx backend returns pValue:null for 0 answers, exploratory for early finish, and formal for completed session', async () => {
  const routeKey = 'route-1';
  const measurement = {profile: 'gst-pcm-v1:f64:q10:48000', rate: 48000, resampled: false, gstreamer: '1.28.9', truePeakOversample: 4};
  const makeSession = () => createAbxService({
    peakLimitDbfs: -60,
    chooseX: () => 0,
    async analyzePair({a, b, range}) {
      const frameCount = range.endFrame - range.startFrame;
      const clip = source => ({source, sampleRate: 48000, channels: 2, channelLayout: 'FL,FR',
        range, frameCount, measurement: {...measurement}, truePeakDbtp: -20, integratedLufs: -18});
      return {alignment: 'aligned', offsetFrames: 0, routeKey, previewFrameCount: frameCount, a: clip(a), b: clip(b)};
    },
    async preparePair({previewFrameCount}) {
      const clip = name => ({asset: {path: name}, routeKey, peakDbfs: -62, frameCount: previewFrameCount});
      return {a: clip('a.wav'), b: clip('b.wav'), dispose() {}};
    },
    async acquireOutput({leaseId}) {
      return {
        leaseId,
        normalReleased: true,
        async play({operationId, routeKey: rk}) { return {operationId, routeKey: rk, started: true}; },
        async stop({operationId}) { return {operationId, released: true}; },
        async release({leaseId: id}) { return {leaseId: id, released: true}; }
      };
    }
  });

  // 0 answers
  const s0 = makeSession();
  const a0 = await s0.start({a: {path: 'a.wav'}, b: {path: 'b.wav'}, range: {startFrame: 0, endFrame: 48000}, trials: 8, levelMatch: 'original'});
  const f0 = await s0.finish(a0.sessionId);
  assert.equal(f0.result.completedTrials, 0);
  assert.equal(f0.result.pValue, null);
  assert.equal(f0.result.kind, 'exploratory');

  // Early finish (2 / 8 answered)
  const s1 = makeSession();
  const a1 = await s1.start({a: {path: 'a.wav'}, b: {path: 'b.wav'}, range: {startFrame: 0, endFrame: 48000}, trials: 8, levelMatch: 'original'});
  for (const trial of [1, 2]) {
    await s1.preview({sessionId: a1.sessionId, trial, choice: 'X'});
    await s1.answer({sessionId: a1.sessionId, trial, choice: 'A'});
  }
  const f1 = await s1.finish(a1.sessionId);
  assert.equal(f1.result.kind, 'exploratory');
  assert.equal(f1.result.completedTrials, 2);
  assert.equal(f1.result.pValue, 0.25);

  // Full completion (4 / 4 answered)
  const s2 = makeSession();
  const a2 = await s2.start({a: {path: 'a.wav'}, b: {path: 'b.wav'}, range: {startFrame: 0, endFrame: 48000}, trials: 4, levelMatch: 'original'});
  for (const trial of [1, 2, 3, 4]) {
    await s2.preview({sessionId: a2.sessionId, trial, choice: 'X'});
    await s2.answer({sessionId: a2.sessionId, trial, choice: 'A'});
  }
  const f2 = await s2.finish(a2.sessionId);
  assert.equal(f2.result.kind, 'formal');
  assert.equal(f2.result.completedTrials, 4);
  assert.equal(f2.result.pValue, 0.0625);
});

test('#2 main: gstreamer queueRemove rejects stale selectionToken without deleting C, and removes only B with fresh token', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-q-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  const tracks = ['A', 'B', 'C'].map(name => ({
    id: `tr-${name}`, title: name, artist: 'Test', path: path.join(dir, `${name}.wav`), subsong: 0, valid: true, supported: true
  }));
  const service = createGStreamerService({
    dataDir: dir, executable: path.join(dir, 'helper'), spawnImpl: createFakeGStreamerSpawn(),
    resolveLocation: track => ({path: track.path, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  });
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  const handlers = createHandlers({
    coordinator, localEngine: service,
    library: {getTrack: id => tracks.find(tr => tr.id === id)},
    getLibraryTracks: () => tracks, getQueueTracks: () => tracks
  });
  t.after(async () => {
    await handlers.closePlaybackContext();
    await coordinator.close();
    await service.close();
  });

  await handlers['queue:add']({trackIds: ['tr-A', 'tr-B', 'tr-C']});
  const before = await handlers['queue:list']({});
  assert.deepEqual(before.items.map(i => i.title), ['A', 'B', 'C']);

  // Pop A (simulating A starting playback) -> queue is now [B, C] with a new selectionToken
  await handlers['queue:remove']({index: 0, selectionToken: before.selectionToken});
  const afterPop = await handlers['queue:list']({});
  assert.deepEqual(afterPop.items.map(i => i.title), ['B', 'C']);
  assert.notEqual(afterPop.selectionToken, before.selectionToken);

  // Stale delete attempt for B (old index 1 + old token) MUST fail and leave C intact!
  await assert.rejects(
    handlers['queue:remove']({index: 1, selectionToken: before.selectionToken}),
    {code: 'STILL_QUEUE_CHANGED'}
  );
  assert.deepEqual((await handlers['queue:list']({})).items.map(i => i.title), ['B', 'C']);

  // Fresh delete for B (new index 0 + fresh token) removes ONLY B
  const finalQueue = await handlers['queue:remove']({index: 0, selectionToken: afterPop.selectionToken});
  assert.deepEqual(finalQueue.items.map(i => i.title), ['C']);
});

test('library changes cancel dependent Hi-Fi jobs only; explicit cancellation includes local files', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-cancel-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  const wav = path.join(dir, 'sample.wav');
  writePcmWav(wav);
  const track = {id: 'sample', path: wav, subsong: 0, album: 'Album', editionKey: 'edition', valid: true, supported: true};
  let entered, release;
  const capture = (...args) => new Promise(resolve => {release = resolve; entered(args.at(-1).signal);});
  const handlers = createHandlers({library: {getTrack: () => track, list: () => ({tracks: [track]}),
    resolveGStreamerLocation: () => ({path: wav, startNs: 0, stopNs: -1})},
    localEngine: {capabilities: () => ({hifiAnalysis: 1})}, window: () => null,
    dialog: {showOpenDialog: async () => ({filePaths: [wav]})},
    hifiAnalysis: {analyze: capture, analyzeAlbum: capture, compare: capture}});
  t.after(() => handlers.closePlaybackContext());
  const {id} = await handlers['hifi:choose']({});
  const file = {kind: 'file', id}, member = {kind: 'track', id: track.id};
  for (const [channel, payload, dependent] of [
    ['hifi:analyze', {source: file}, false], ['hifi:analyze', {source: member}, true],
    ['hifi:album', {trackId: track.id}, true], ['hifi:compare', {a: file, b: file}, false],
    ['hifi:compare', {a: file, b: member}, true], ['hifi:compare', {a: member, b: file}, true],
  ]) {
    const started = new Promise(resolve => {entered = resolve;});
    const job = handlers[channel](payload);
    const signal = await Promise.race([started, job]);
    handlers.cancelHifi({libraryOnly: true});
    assert.equal(signal.aborted, dependent);
    handlers['hifi:cancelAnalysis']({});
    assert.equal(signal.aborted, true);
    release({a: {}, b: {}});
    await job;
  }
});

test('migration publishes only the bootstrap bookmark view through the existing library channel', async t => {
  const {publishMigratedBookmark} = require('../src/main/main');
  const {createResumeBookmark} = require('../src/main/resume-bookmark');
  const dataDir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-bookmark-'));
  t.after(() => fsp.rm(dataDir, {recursive: true, force: true}));
  const track = {id: 'target', path: path.join(dataDir, 'track.wav'), subsong: 0, title: 'Target'};
  const segment = {path: track.path, witness: 'secret', startNs: 0, stopNs: -1};
  const resumeBookmark = createResumeBookmark({dataDir, persistUIState: true});
  await resumeBookmark.observe({source: 'local', state: 'paused', track, segment, position: 7, duration: 60}, 'pause');
  const library = {getTrack: () => track, resolveGStreamerLocation: () => segment};
  const events = [], context = {library, resumeBookmark, persistUIState: true, emit: (...args) => events.push(args)};
  await publishMigratedBookmark({...context, smokeMode: true}, 8);
  await publishMigratedBookmark({...context, persistUIState: false}, 8);
  await publishMigratedBookmark(context, 9);
  assert.deepEqual(events, [['library', {kind: 'bookmark', libraryRevision: 9, resumeBookmark: await resumeBookmark.view(library)}]]);
  assert.equal(events[0][1].resumeBookmark.trackId, track.id);
  assert.doesNotMatch(JSON.stringify(events), /identityHash|rangeHash|witness|secret|track\.wav/u);
});

test('#3 & #4 & #6 main: hifi:choose probes actual 96 kHz rate, ABX max duration is 10s, and compare classifies incompatible vs equal accurately', async t => {
  assert.equal(ABX_MAX_DURATION_SECONDS, 10);
  assert.equal(ABX_MIN_DURATION_SECONDS, 0.2);

  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-hifi-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const wav96a = path.join(dir, 'sample-96k-a.wav');
  const wav96b = path.join(dir, 'sample-96k-b.wav');
  const wav44 = path.join(dir, 'sample-44k.wav');
  const wav48Mono = path.join(dir, 'sample-48k-mono.wav');
  const wav48Stereo = path.join(dir, 'sample-48k-stereo.wav');
  writePcmWav(wav96a, {sampleRate: 96000, channels: 2, durationSec: 1});
  writePcmWav(wav96b, {sampleRate: 96000, channels: 2, durationSec: 1});
  writePcmWav(wav44, {sampleRate: 44100, channels: 2, durationSec: 1});
  writePcmWav(wav48Mono, {sampleRate: 48000, channels: 1, durationSec: 1});
  writePcmWav(wav48Stereo, {sampleRate: 48000, channels: 2, durationSec: 1});

  const rt = gstreamerRuntime({appRoot: APP_ROOT, dataDir: dir});
  const hasRealHelper = fs.existsSync(rt.executable);
  const analysis = hasRealHelper
    ? createHifiAnalysis({executable: rt.executable, runtimeEnvironment: rt.runtimeEnvironment})
    : {
        probe: async () => ({source: {rate: 96000, channels: 2, totalFrames: 96000}, range: {frames: 96000}}),
        analyze: async () => ({}),
        analyzeAlbum: async () => ({}),
        compare: async () => ({})
      };

  const chosenPaths = [wav96a, wav96b];
  const handlers = createHandlers({
    localEngine: {capabilities: () => ({hifiAnalysis: 1})},
    library: {getTrack: () => null},
    hifiAnalysis: analysis,
    dialog: {showOpenDialog: async () => ({canceled: false, filePaths: [chosenPaths.shift()]})},
    window: () => null
  });
  t.after(() => handlers.closePlaybackContext());

  // #3: hifi:choose returns real decoded 96 kHz sampleRate without running compare
  const fileA = await handlers['hifi:choose']({});
  const fileB = await handlers['hifi:choose']({});
  assert.equal(fileA.kind, 'file');
  assert.equal(fileA.sampleRate, 96000);
  assert.equal(fileA.totalFrames, 96000);
  assert.equal(fileB.sampleRate, 96000);

  if (hasRealHelper) {
    const reader = createMediaFileReader();
    const seg = async p => {
      const info = await reader.inspect(p);
      return {path: info.path, witness: info.identity, startNs: 0, stopNs: -1};
    };

    // #6a: sample-rate mismatch
    const rateMismatch = await analysis.compare(await seg(wav44), await seg(wav96a));
    assert.equal(rateMismatch.status, 'unsupported');
    assert.equal(rateMismatch.reason, 'sample-rate');
    assert.equal(rateMismatch.differingFrameRate, undefined);

    // #6b: channel-layout mismatch
    const layoutMismatch = await analysis.compare(await seg(wav48Mono), await seg(wav48Stereo));
    assert.equal(layoutMismatch.status, 'unsupported');
    assert.equal(layoutMismatch.reason, 'channel-layout');
    assert.equal(layoutMismatch.differingFrameRate, undefined);

    // #6c: two identical 96 kHz stereo files -> equal, 0 difference
    const identical = await analysis.compare(await seg(wav96a), await seg(wav96b));
    assert.equal(identical.status, 'equal');
    assert.equal(identical.differingFrames, 0);
    assert.equal(identical.differingFrameRate, 0);
    assert.equal(identical.peakDifference, 0);
    assert.equal(identical.rmsDifference, 0);
  }
});

test('#5 main + preload: importDroppedFiles imports dropped audio files via restricted webUtils bridge without opening dialog, while library:import dialog stays working', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-drop-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const wav1 = path.join(dir, 'drop-one.wav');
  const wav2 = path.join(dir, 'drop-two.wav');
  const wav3 = path.join(dir, 'dialog-three.wav');
  const txt = path.join(dir, 'readme.txt');
  writePcmWav(wav1, {sampleRate: 44100, channels: 2, durationSec: 0.5});
  writePcmWav(wav2, {sampleRate: 48000, channels: 2, durationSec: 0.5});
  writePcmWav(wav3, {sampleRate: 96000, channels: 2, durationSec: 0.5});
  fs.writeFileSync(txt, 'not audio');

  const library = createLibraryService({dataDir: path.join(dir, 'data')});
  let dialogCalls = 0;
  const handlers = createHandlers({
    library,
    localEngine: {capabilities: () => ({})},
    dialog: {
      showOpenDialog: async () => {
        dialogCalls++;
        return {canceled: false, filePaths: [wav3]};
      }
    },
    window: () => null
  });
  t.after(() => handlers.closePlaybackContext());

  const fileTokenMap = new WeakMap();
  const droppedFile1 = {name: 'drop-one.wav'};
  const droppedFile2 = {name: 'drop-two.wav'};
  const droppedTxt = {name: 'readme.txt'};
  fileTokenMap.set(droppedFile1, wav1);
  fileTokenMap.set(droppedFile2, wav2);
  fileTokenMap.set(droppedTxt, txt);

  let bridge;
  const preloadCode = await fsp.readFile(path.join(APP_ROOT, 'src', 'main', 'preload.js'), 'utf8');
  vm.runInNewContext(preloadCode, {
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: {exposeInMainWorld(key, api) { assert.equal(key, 'still'); bridge = api; }},
        ipcRenderer: {invoke: (channel, payload) => invokeSafely(handlers[channel], structuredClone(payload))},
        webUtils: {
          getPathForFile(file) {
            if (!fileTokenMap.has(file)) throw new Error('Not a genuine dropped File');
            return fileTokenMap.get(file);
          }
        }
      };
    }
  });

  // Security check: generic invoke must NOT allow direct raw path submission to library:importDropped
  await assert.rejects(bridge.invoke('library:importDropped', {paths: [wav1]}), /Unknown application command/);

  // Dropping 2 audio files + 1 unsupported txt imports only the 2 supported audio files, with 0 dialog calls
  const dropResult = await bridge.importDroppedFiles([droppedFile1, droppedFile2, droppedTxt]);
  assert.equal(dialogCalls, 0, 'dropped import must not trigger file picker dialog');
  assert.equal(dropResult.importReport.indexedCount, 2);
  assert.equal(dropResult.tracks.length, 2);
  assert.deepEqual(
    dropResult.tracks.map(tr => path.basename(tr.path)).sort(),
    ['drop-one.wav', 'drop-two.wav']
  );

  // Existing file-picker button flow (library:import {kind: 'files'}) still opens dialog and imports
  const dialogResult = await bridge.invoke('library:import', {kind: 'files'});
  assert.equal(dialogCalls, 1);
  assert.equal(dialogResult.importReport.indexedCount, 1);
  assert.equal(dialogResult.tracks.length, 3);
});

test('folder dialog rejects a linked root exactly as drag and drop does', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-dialog-link-'));
  const library = createLibraryService({dataDir: path.join(dir, 'data'), gstreamerCue: true});
  t.after(async () => { await library.close(); await fsp.rm(dir, {recursive: true, force: true}); });
  const music = path.join(dir, 'music');
  await fsp.mkdir(music);
  const link = path.join(dir, 'linked-music');
  writePcmWav(path.join(music, 'song.wav'), {durationSec: 0.1});
  await fsp.symlink(music, link, process.platform === 'win32' ? 'junction' : 'dir');
  const handlers = createHandlers({library, localEngine: {}, window: () => null,
    dialog: {showOpenDialog: async () => ({canceled: false, filePaths: [link]})}});
  t.after(() => handlers.closePlaybackContext());

  const rejected = {message: '未检测到可导入的本地音频文件或文件夹。'};
  await assert.rejects(handlers['library:importDropped']({paths: [link]}), rejected);
  await assert.rejects(handlers['library:import']({kind: 'folder'}), rejected);
  const {tracks, folders} = await library.list();
  assert.deepEqual({tracks, folders}, {tracks: [], folders: []});
});

test('file dialog skips linked folders and files under them without dropping safe selections', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-dialog-mixed-'));
  const library = createLibraryService({dataDir: path.join(dir, 'data'), gstreamerCue: true});
  t.after(async () => { await library.close(); await fsp.rm(dir, {recursive: true, force: true}); });
  const music = path.join(dir, 'music');
  await fsp.mkdir(music);
  const link = path.join(dir, 'linked-music');
  writePcmWav(path.join(music, 'hidden.wav'), {durationSec: 0.1});
  await fsp.symlink(music, link, process.platform === 'win32' ? 'junction' : 'dir');
  const regular = path.join(dir, 'regular.wav');
  writePcmWav(regular, {durationSec: 0.1});
  const files = [link, path.join(link, 'hidden.wav'), regular];
  const handlers = createHandlers({library, localEngine: {}, window: () => null,
    dialog: {showOpenDialog: async () => ({canceled: false, filePaths: files})}});
  t.after(() => handlers.closePlaybackContext());

  const result = await handlers['library:import']({kind: 'files'});
  assert.equal(result.importReport.indexedCount, 1);
  assert.deepEqual(result.tracks.map(track => track.path), [regular]);
  assert.deepEqual(result.folders, []);
});

test('app:window validates the action before checking whether the window is available', async t => {
  const unexpected = () => assert.fail('a destroyed window must not be controlled');
  let currentWindow = null, lookups = 0;
  const handlers = createHandlers({window: () => {lookups++; return currentWindow;}});
  t.after(() => handlers.closePlaybackContext());
  const control = handlers['app:window'];
  for (const unavailable of [null, undefined, {isDestroyed: () => true, minimize: unexpected, isMaximized: unexpected, close: unexpected}]) {
    currentWindow = unavailable;
    const before = lookups;
    assert.throws(() => control({action: 'invalid'}), {message: 'Invalid window action'});
    assert.equal(lookups, before);
    for (const action of ['minimize', 'maximize', 'close']) {
      assert.throws(() => control({action}), {message: '应用窗口不可用。'});
      assert.deepEqual(await invokeSafely(control, {action}), {ok: false, error: '应用窗口不可用。'});
    }
  }
  const actions = [];
  currentWindow = {minimize: () => actions.push('minimize'), isMaximized: () => true,
    unmaximize: () => actions.push('unmaximize'), close: () => actions.push('close')};
  for (const action of ['minimize', 'maximize', 'close']) assert.deepEqual(control({action}), {ok: true});
  assert.deepEqual(actions, ['minimize', 'unmaximize', 'close']);
});

const uncPaths = ['\\\\server\\share\\backslash.flac', '//server/share/slash.flac',
  '\\/server\\share\\backslash-slash.flac', '/\\server\\share\\slash-backslash.flac'];

test('R2: file dialog skips UNC and invalid paths without dropping local selections', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-dialog-paths-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  const localFile = path.join(dir, 'song.wav');
  writePcmWav(localFile, {durationSec: 0.1});
  let filePaths = [localFile];
  const calls = [];
  const handlers = createHandlers({localEngine: {}, window: () => null,
    dialog: {showOpenDialog: async () => ({canceled: false, filePaths})},
    library: {async importFiles(files) {
      calls.push(files);
      return {importSelection: {locations: files.map(file => ({path: file})), indexedCount: files.length}};
    }}});
  t.after(() => handlers.closePlaybackContext());

  const importFiles = () => handlers['library:import']({kind: 'files'});
  await importFiles();
  assert.deepEqual(calls.splice(0), [[localFile]]);

  const invalidPaths = ['relative.flac', path.join(dir, 'control\u0001.wav')];
  const remoteProbes = [];
  if (process.platform === 'win32') {
    invalidPaths.unshift(...uncPaths);
    const remotePaths = new Set([...uncPaths, ...uncPaths.map(file => path.resolve(file))]);
    const {lstat} = fsp;
    t.mock.method(fsp, 'lstat', (file, ...args) => {
      if (remotePaths.has(file)) {
        remoteProbes.push(file);
        throw new Error('The test must not access the network');
      }
      return lstat(file, ...args);
    });
  }
  for (const invalidPath of invalidPaths) {
    for (const mixed of [[localFile, invalidPath], [invalidPath, localFile]]) {
      filePaths = mixed;
      await importFiles();
      assert.deepEqual(calls.splice(0), [[localFile]]);
    }
    filePaths = [invalidPath];
    await assert.rejects(importFiles(), {message: '未检测到可导入的本地音频文件或文件夹。'});
    await assert.rejects(handlers['library:importDropped']({paths: filePaths}), /拖放导入文件路径无效/);
    assert.deepEqual(calls, []);
  }
  assert.deepEqual(remoteProbes, []);
});

test('library.reveal rejects all Windows UNC prefixes before touching the file or shell', {skip: process.platform !== 'win32'}, async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-reveal-unc-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  await fsp.writeFile(path.join(dir, 'library.json'), JSON.stringify({tracks: uncPaths.map(path => ({path})), playlists: []}));
  const shell = {showItemInFolder: t.mock.fn()};
  const lstat = t.mock.fn(fsp.lstat);
  const library = createLibraryService({dataDir: dir, shell, fileSystem: {...fsp, lstat}});
  // Exercise the reveal boundary with raw spellings rather than normalizing them when restoring the fixture.
  const resolve = path.resolve;
  const resolver = t.mock.method(path, 'resolve', (...parts) => parts.length === 1 && uncPaths.includes(parts[0]) ? parts[0] : resolve(...parts));
  const {tracks} = await library.initialize();
  resolver.mock.restore();
  assert.deepEqual(tracks.map(track => track.path), uncPaths);
  lstat.mock.resetCalls();
  // Do not access a real share even if the guard regresses.
  lstat.mock.mockImplementation(async () => ({isSymbolicLink: () => false, isFile: () => true}));
  for (const {id} of tracks) await assert.rejects(library.reveal(id), {message: 'This track path cannot be opened locally.'});
  assert.equal(lstat.mock.callCount(), 0);
  assert.equal(shell.showItemInFolder.mock.callCount(), 0);
  await library.close();
});

for (const changeFile of [true, false]) {
  test(`refresh rejects a linked ancestor with ${changeFile ? 'changed file metadata' : 'a matching cached source identity'} and recovers when restored`, async t => {
    const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-refresh-link-'));
    const dataDir = path.join(dir, 'data');
    const library = createLibraryService({dataDir, gstreamerCue: true});
    t.after(async () => { await library.close(); await fsp.rm(dir, {recursive: true, force: true}); });
    const music = path.join(dir, 'music');
    await fsp.mkdir(music);
    const relocated = path.join(dir, 'relocated');
    const file = path.join(music, 'song.wav');
    writePcmWav(file, {durationSec: 0.1});
    const {tracks: [original]} = await library.importFiles([file]);
    assert.equal(original.valid, true, original.error);
    assert.equal((await library.resolveGStreamerLocation({path: file, subsong: 0})).path, file);
    const {tracks: [saved]} = JSON.parse(await fsp.readFile(path.join(dataDir, 'library.json'), 'utf8'));
    assert.ok(saved._sourceIdentity, 'fixture must populate the old identity cache');

    await fsp.rename(music, relocated);
    if (changeFile) writePcmWav(path.join(relocated, 'song.wav'), {durationSec: 0.2});
    await fsp.symlink(relocated, music, process.platform === 'win32' ? 'junction' : 'dir');
    const {dev, ino, size, mtimeNs, ctimeNs} = await fsp.stat(file, {bigint: true});
    assert.equal([dev, ino, size, mtimeNs, ctimeNs].join(':') === saved._sourceIdentity, !changeFile);
    await assert.rejects(createMediaFileReader().inspect(file), {code: 'ERR_MEDIA_UNSAFE_PATH'});

    await library.refresh();
    const rejected = library.getTrack(original.id);
    assert.equal(rejected.valid, false);
    assert.equal(rejected.supported, true);

    await fsp.rm(music);
    await fsp.rename(relocated, music);
    await library.refresh();
    assert.equal(library.getTrack(original.id).valid, true);
    assert.equal((await library.resolveGStreamerLocation({path: file, subsong: 0})).path, file);
  });
}

test('a regular audio file with unreadable tags remains valid and resolves for playback', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-bad-tags-'));
  const library = createLibraryService({dataDir: path.join(dir, 'data'), gstreamerCue: true,
    metadataParser: async () => { throw new Error('Damaged tags'); }});
  t.after(async () => { await library.close(); await fsp.rm(dir, {recursive: true, force: true}); });
  const file = path.join(dir, 'song.wav');
  writePcmWav(file, {durationSec: 0.1});
  const {tracks: [original]} = await library.importFiles([file]);
  await library.refresh();
  const track = library.getTrack(original.id);
  assert.equal(track.valid, true);
  assert.equal(track.supported, true);
  assert.match(track.metadataError, /Damaged tags/);
  assert.equal((await library.resolveGStreamerLocation({path: file, subsong: 0})).path, file);
});

const spans = rows => rows.map(({startMs, endMs}) => [startMs, endMs]);

test('lyrics apply file offsets without shifting playback duration or reversing word spans', () => {
  const advanced = parseLyrics('[offset:1500]\n[00:00.50]<00:00.50>a<00:00.75>b\n[00:09.50]<00:09.50>c', {durationMs: 10000});
  assert.deepEqual(spans(advanced.lines), [[0, 8000], [8000, 10000]]);
  assert.deepEqual(advanced.lines.map(line => spans(line.words)), [[[0, 0], [0, 8000]], [[8000, 10000]]]);
  assert.deepEqual(spans(parseLyrics('[offset:-1500]\n[00:00.50]a', {durationMs: 10000}).lines), [[2000, 10000]]);
  assert.deepEqual(spans(parseLyrics('[offset:500]\n[00:01.00]<00:02.00>a').lines), [[500, 1500]]);
  assert.deepEqual(spans(parseLyrics('[00:00.50]a\n[00:00.50]b\n[00:02.50]c').lines), [[500, 2500], [500, 2500], [2500, undefined]]);
});

test('zero-clamped lyrics select the active interval and do not combine distinct translations', () => {
  const clipped = parseLyrics('[offset:2000]\n[00:00.50]A\n[00:01.50]B', {
    durationMs: 3000, translation: '[offset:2000]\n[00:00.50]译 A\n[00:01.50]译 B'
  });
  assert.deepEqual(spans(clipped.lines), [[0, 0], [0, 3000]]);
  assert.deepEqual(clipped.lines.map(line => line.translation), [undefined, '译 B']);
  assert.equal(lineIndex(clipped.lines, 0, 0), 1);
  const endedLast = clipped.lines.toReversed();
  assert.equal(lineIndex(endedLast, 0, 0), 0);
  assert.equal(lineIndex([...endedLast, ...Array.from({length: 15}, () => ({startMs: 3000}))], 0, 0), 0);
  assert.equal(lineIndex(clipped.lines, 3, 0), -1);

  // Genuine equal starts still share translations, unlike distinct but overlapping clipped starts.
  const overlap = parseLyrics('[offset:2000]\n[500,3500](500,3500,0)A\n[500,2500](500,2500,0)B\n[1500,3500](1500,3500,0)C', {
    durationMs: 10000,
    translation: '[offset:2000]\n[500,3500](500,3500,0)译 A\n[500,2500](500,2500,0)译 B\n[1500,3500](1500,3500,0)译 C'
  });
  assert.deepEqual(spans(overlap.lines), [[0, 2000], [0, 1000], [0, 3000]]);
  assert.deepEqual(overlap.lines.map(line => line.translation), ['译 A\n译 B', '译 A\n译 B', '译 C']);

  const sameStart = parseLyrics('[00:00.50]A\n[00:00.50]B', {translation: '[00:00.50]译 A\n[00:00.50]译 B'});
  assert.deepEqual(sameStart.lines.map(line => line.translation), ['译 A\n译 B', '译 A\n译 B']);
});

for (const [kind, suffix, text, lineTranslation, plainTranslation, warning] of [
  ['adopts timed text and clears old warnings', '.zh.lrc', '[00:00.50]定时译文', '定时译文', undefined, undefined],
  ['adopts plain text and keeps its new warning', '.translation.txt', '纯文本译文', undefined, '纯文本译文', '译文没有可靠的时间戳，已保留完整文本。'],
  ['keeps the final warning when all candidates fail', '.trans.txt', '<html>not lyrics</html>', undefined, undefined, '收到的是 HTML 页面，无法作为歌词解析。']
]) {
  test(`sidecar translation ${kind}`, async t => {
    const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-translation-'));
    const stem = path.join(dir, 'song'), trackId = 'track';
    const service = createLyricsService({dataDir: path.join(dir, 'data'),
      getTrack: () => ({id: trackId, path: `${stem}.wav`, duration: 10}),
      getSettings: () => ({lyrics: {onlineEnabled: false, cacheEnabled: false}})});
    t.after(async () => {await service.close(); await fsp.rm(dir, {recursive: true, force: true});});
    await fsp.writeFile(`${stem}.lrc`, '[00:00.50]Original');
    await fsp.writeFile(`${stem}.translation.lrc`, '[00:99]invalid');
    await fsp.mkdir(`${stem}.trans.lrc`); // Non-ENOENT failure must not stop later candidates.
    await fsp.writeFile(`${stem}${suffix}`, text);

    const result = await service.resolve({trackId});
    assert.equal(result.status, 'ready');
    assert.equal(result.lines[0].translation, lineTranslation);
    assert.equal(result.plainTranslation, plainTranslation);
    assert.equal(result.translationWarning, warning);
    assert.equal(result.translationSourcePath, lineTranslation || plainTranslation ? `${stem}${suffix}` : undefined);
  });
}

for (const [label, contents] of [
  ['malformed', '{"tracks": ['], ['invalid structure', '{"version":2,"tracks":[]}'],
  ['invalid UTF-8', Buffer.from([0xff, 0xfe, 0x41])]
]) {
  test('startup keeps an ' + label + ' library intact until explicit reset', async t => {
    const dataDir = await fsp.mkdtemp(path.join(tempRoot, 'still-library-preserve-'));
    const file = path.join(dataDir, 'library.json');
    const library = createLibraryService({dataDir});
    t.after(async () => {await library.close(); await fsp.rm(dataDir, {recursive: true, force: true});});
    await fsp.writeFile(file, contents);
    const snapshot = await library.initialize();
    assert.equal(snapshot.status.readOnly, true);
    await assert.rejects(library.createPlaylist('blocked'), /read-only/);
    assert.deepEqual(await fsp.readFile(file), Buffer.from(contents));
    assert.deepEqual(await fsp.readdir(dataDir), ['library.json']);
    const reset = await library.reset();
    assert.deepEqual(await fsp.readFile(reset.status.backupPath), Buffer.from(contents));
    assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).version, 3);
    assert.equal(reset.status.readOnly, false);
  });
}

test('a partial library can still play healthy tracks without writing back the filtered snapshot', async t => {
  const dataDir = await fsp.mkdtemp(path.join(tempRoot, 'still-library-partial-'));
  const file = path.join(dataDir, 'library.json'), audio = path.join(dataDir, 'valid.wav');
  const library = createLibraryService({dataDir, gstreamerCue: true, returnDeltas: true});
  t.after(async () => {await library.close(); await fsp.rm(dataDir, {recursive: true, force: true});});
  writePcmWav(audio);
  const bytes = JSON.stringify({version: 2, revision: 9, tracks: [{path: audio, id: 'good', valid: true}, {path: 'relative', id: 'bad'}],
    playlists: [{id: 'one', name: 'saved', trackIds: ['good', 'bad', 'good']}, null], folders: [dataDir, 9]});
  await fsp.writeFile(file, bytes);
  const snapshot = await library.initialize();
  assert.equal(snapshot.status.error.code, 'ERR_LIBRARY_PARTIAL');
  assert.equal(snapshot.revision, 9);
  assert.equal(snapshot.tracks.length, 1);
  assert.deepEqual(snapshot.playlists[0].trackIds, [snapshot.tracks[0].id, snapshot.tracks[0].id]);
  assert.deepEqual(snapshot.folders, [dataDir]);
  assert.equal((await library.resolveGStreamerLocation(snapshot.tracks[0])).path, audio);
  await assert.rejects(library.renamePlaylist('one', 'change'), /read-only/);
  await assert.rejects(library.planCoverCollection(), /read-only/);
  assert.equal(await fsp.readFile(file, 'utf8'), bytes);
});

for (const contents of ['{', '{"version":1}', JSON.stringify({version: 2, bindings: {}, offsets: {track: 345}, cache: {}})]) {
  test('unreadable lyrics stay read-only without replacing the original: ' + contents.slice(0, 12), async t => {
    const dataDir = await fsp.mkdtemp(path.join(tempRoot, 'still-lyrics-preserve-'));
    const folder = path.join(dataDir, 'lyrics'), file = path.join(folder, 'state.json');
    await fsp.mkdir(folder); await fsp.writeFile(file, contents);
    const lyrics = createLyricsService({dataDir, getTrack: () => null});
    t.after(async () => {await lyrics.close(); await fsp.rm(dataDir, {recursive: true, force: true});});
    assert.match((await lyrics.initialize()).warning, /已保留原文件/);
    await assert.rejects(lyrics.setOffset({trackId: 'track', offsetMs: 123}), {code: 'LYRICS_STORAGE_READ_ONLY'});
    assert.equal(await fsp.readFile(file, 'utf8'), contents);
    assert.deepEqual(await fsp.readdir(folder), ['state.json']);
  });
}

test('unchanged playlist operations do not write, advance cursors, emit, or trigger renderer resync', async t => {
  const dataDir = await fsp.mkdtemp(path.join(tempRoot, 'still-playlist-noop-'));
  const file = path.join(dataDir, 'library.json'), changes = [], rename = t.mock.fn(fsp.rename);
  const library = createLibraryService({dataDir, returnDeltas: true, onDelta: delta => changes.push(delta), fileSystem: {...fsp, rename}});
  t.after(async () => {await library.close(); await fsp.rm(dataDir, {recursive: true, force: true});});
  const bytes = JSON.stringify({version: 2, revision: 9, tracks: ['one', 'two'].map(id => ({id, valid: true, path: path.join(dataDir, id + '.wav')})),
    playlists: [{id: 'list', name: 'Saved', updatedAt: '2020-01-01', trackIds: ['one', 'one']}]});
  await fsp.writeFile(file, bytes);
  const snapshot = await library.initialize(), [first, second] = snapshot.tracks.map(track => track.id);
  const migrated = await fsp.readFile(file, 'utf8');
  rename.mock.resetCalls();
  const fetchSnapshot = t.mock.fn(), store = createLibraryState({fetchSnapshot});
  store.receive({...snapshot, eventCursors: {...snapshot.eventCursors, metadata: {streamId: 'meta', sequence: 0}}});
  for (const delta of await Promise.all([
    library.renamePlaylist('list', ' Saved '), library.setPlaylistTracks('list', [first, first]),
    library.addPlaylistTracks('list', [first]), library.addPlaylistTracks('list', []), library.removePlaylistTracks('list', [second]),
    library.movePlaylistItem('list', 0, 0), library.movePlaylistItem('list', 0, 1), library.remove(['missing'])
  ])) {
    assert.equal(delta.unchanged, true);
    assert.equal(store.receive(delta), true);
  }
  await assert.rejects(library.movePlaylistItem('list', 2, 2), /out of range/);
  await assert.rejects(library.addPlaylistTracks('missing', []), /not found/);
  await assert.rejects(library.renamePlaylist('list', ' '), /required/);
  assert.deepEqual(library.list(), snapshot);
  assert.equal(await fsp.readFile(file, 'utf8'), migrated);
  assert.deepEqual([changes.length, rename.mock.callCount(), fetchSnapshot.mock.callCount()], [0, 0, 0]);
  const added = await library.addPlaylistTracks('list', [second, second]);
  assert.deepEqual(added.playlists[0].trackIds, [first, first, second]);
  assert.deepEqual([added.revision, changes.length, rename.mock.callCount()], [10, 1, 1]);
  assert.equal(store.receive(added), true);
  assert.deepEqual(store.snapshot().playlists, library.list().playlists);
});

test('indexed playback keeps exact large and filtered orders, checks cursors and yields to cancellation', async t => {
  const tracks = Array.from({length: 100000}, (_, index) => ({id: 'tr' + index, path: path.join(tempRoot, index + '.flac'), valid: index !== 1}));
  const saved = Array.from({length: 50001}, (_, index) => tracks[index % 10].id);
  const snapshot = {tracks, playlists: [{id: 'saved', name: 'Repeats', trackIds: saved}], revision: 35, eventCursors: {
    library: {streamId: '12345678-1234-1234-1234-123456789012', sequence: 1}, metadata: {streamId: 'other', sequence: 2}}};
  const store = createLibraryState({}), view = createLibraryView();
  assert.ok(store.receive(snapshot)); assert.ok(view.replace(snapshot));
  const getTrack = t.mock.fn(() => assert.fail('indexed playback must not clone individual tracks'));
  let prepared, cancelled = false;
  const coordinator = {async play({prepare}) {
    prepared = await prepare({check() {if (cancelled) throw new Error('cancelled');}});
    return {currentTrack: prepared.locations[prepared.startIndex], source: 'local', state: 'playing'};
  }};
  const handlers = createHandlers({localEngine: {}, library: {getTrack, getSnapshotState: () => snapshot}, libraryView: view,
    coordinator, getPlayerTracks: view.playerTracks});
  t.after(() => handlers.closePlaybackContext());
  const play = input => handlers['player:play'](structuredClone(input));
  const request = (trackIds, startIndex, list) => store.playbackPayload({source: 'local', trackId: trackIds[startIndex], trackIds, startIndex}, list);
  const all = tracks.map(track => track.id), natural = request(all, 99999);
  assert.equal(natural.libraryOrder.kind, 'library');
  assert.equal(Object.hasOwn(natural, 'trackIds'), false);
  assert.equal((await play(natural)).currentTrackId, 'tr99999');
  assert.deepEqual([prepared.startIndex, prepared.locations.length], [99998, 99999]);
  const playlist = request(saved, 50000, 'saved');
  assert.equal(playlist.libraryOrder.kind, 'playlist');
  assert.equal((await play(playlist)).skippedCount, 5000);
  assert.deepEqual([prepared.playlistName, prepared.startIndex, prepared.locations.at(-1).id], ['Repeats', 45000, 'tr0']);
  for (const size of [10000, 50000, 50001, 100000]) {
    const order = all.slice(0, size).reverse();
    order[10] = order[11]; order[12] = 'removed';
    const reversed = request(order, 11);
    assert.equal(reversed.libraryOrder.positions.byteLength, size * 4);
    assert.equal((await play(reversed)).skippedCount, 2);
    assert.equal(prepared.startIndex, 11);
    assert.deepEqual(prepared.locations.map(track => track.id), order.filter(id => id !== 'tr1' && id !== 'removed'));
  }
  await assert.rejects(play({...natural, trackId: 'tr1', startIndex: 1}), /unavailable/);
  await assert.rejects(play({...natural, startIndex: 5}), /位置不一致/);
  await assert.rejects(play({...natural, trackIds: all}), /参数冲突/);
  await assert.rejects(play({...natural, libraryOrder: {...natural.libraryOrder, revision: 34}}), /已改变/);
  await assert.rejects(play({...natural, libraryOrder: {...natural.libraryOrder, kind: 'positions', positions: new Uint32Array(1000001)}}), /100 万/);
  await assert.rejects(play({trackId: all[0], trackIds: all}), /50000/);
  setImmediate(() => {cancelled = true;});
  await assert.rejects(play(natural), /cancelled/);
  cancelled = false;
  setImmediate(() => {snapshot.revision++;});
  await assert.rejects(play(natural), /已改变/);
  assert.equal(getTrack.mock.callCount(), 0);
});

const coverTrack = {id: 'cover-track', artist: 'artist', album: 'album'};
async function coverIndexFixture(t, contents, onChange) {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-cover-index-'));
  const index = path.join(dir, 'index.json');
  const fetchImpl = t.mock.fn(async () => Response.json({count: 0, releases: []}));
  const service = createMetadataCoverService({cacheDirectory: dir, contact: 'fixture@example.com',
    artworkUrlFor: () => '', fetchImpl, onChange});
  t.after(async () => {await service.close(); await fsp.rm(dir, {recursive: true, force: true});});
  await fsp.writeFile(index, contents);
  return {service, index, fetchImpl};
}

for (const [name, contents] of [
  ['bad JSON', '{'], ['non-object root', '[]'],
  ['bad v2 entries', '{"version":2,"entries":{}}'],
  ['too many v2 entries', JSON.stringify({version: 2, entries: Array(COVER_LIMITS.maxEntries + 1).fill(null)})],
  ...[1, 0, -1, 1.5, '3', 'bad', null, undefined].map(version =>
    [`version ${JSON.stringify(version)}`, JSON.stringify({version, entries: []})])
]) {
  test(`cover cache starts empty with ${name} and only replaces the index after a query`, {timeout: 5000}, async t => {
    const change = Promise.withResolvers();
    const {service, index, fetchImpl} = await coverIndexFixture(t, contents, change.resolve);
    const {ino} = await fsp.stat(index, {bigint: true});
    await service.initialize();
    assert.equal(await fsp.readFile(index, 'utf8'), contents);
    assert.equal((await fsp.stat(index, {bigint: true})).ino, ino);
    assert.equal(service.decorateTrack(coverTrack).coverMetadataStatus, 'queued');
    await change.promise;
    assert.equal(service.decorateTrack(coverTrack).coverMetadataStatus, 'no-match');
    assert.equal(fetchImpl.mock.callCount(), 1);
    if (ino !== 0n) assert.notEqual((await fsp.stat(index, {bigint: true})).ino, ino);
    const stored = JSON.parse(await fsp.readFile(index, 'utf8'));
    assert.equal(stored.version, 2);
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].status, 'no-match');
    assert.deepEqual(await fsp.readdir(path.dirname(index)), ['index.json']);
  });
}

test('a passive snapshot of 513 albums never restarts lookups on cache eviction', {timeout: 5000}, async t => {
  const tracks = Array.from({length: COVER_LIMITS.maxEntries + 1}, (_, index) => ({id: String(index), artist: 'artist', album: 'album' + index}));
  const entries = tracks.slice(0, -1).map(({artist, album}) => ({artist, album, checkedAt: Date.now(), status: 'no-match',
    key: createHash('sha256').update(JSON.stringify([artist, album])).digest('hex')}));
  const done = Promise.withResolvers(), notifications = [];
  const {service, fetchImpl} = await coverIndexFixture(t, JSON.stringify({version: 2, entries}), ({trackIds}) => {
    notifications.push(...trackIds);
    for (const id of trackIds) service.decorateTrack(tracks[id]);
    if (trackIds.includes(tracks.at(-1).id)) done.resolve();
  });
  await service.initialize();
  const snapshot = service.decorateSnapshot({tracks});
  assert.equal(snapshot.tracks.at(-1).coverMetadataStatus, 'idle');
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(service.decorateTrack(tracks.at(-1)).coverMetadataStatus, 'queued');
  await done.promise;
  assert.equal(service.decorateTrack(tracks[0]).coverMetadataStatus, 'no-match');
  assert.deepEqual(notifications, [tracks.at(-1).id]);
  assert.equal(fetchImpl.mock.callCount(), 1);
});

test('cover cache batches updates, prioritizes playback and flushes pending rows on close', {timeout: 8000}, async t => {
  const order = [], finished = Promise.withResolvers();
  const {service, index, fetchImpl} = await coverIndexFixture(t, '{}', ({trackIds}) => {
    order.push(...trackIds);
    if (order.length === 3) finished.resolve();
  });
  await service.initialize();
  const tracks = ['first', 'visible', 'playing'].map(id => ({...coverTrack, id, album: id}));
  for (const track of tracks) service.decorateTrack(track);
  service.decorateTrack(tracks[2], {priority: true});
  await finished.promise;
  assert.deepEqual(order, ['first', 'playing', 'visible']);
  assert.equal(fetchImpl.mock.callCount(), 3);
  service.setContact('');
  assert.equal(service.decorateTrack({...coverTrack, id: 'other'}).coverMetadataStatus, 'source-unavailable');
  await service.close();
  assert.equal(JSON.parse(await fsp.readFile(index, 'utf8')).entries.length, 3);
});

test('cover cache skips bad v2 rows and keeps valid entries', async t => {
  const key = createHash('sha256').update(JSON.stringify([coverTrack.artist, coverTrack.album])).digest('hex');
  const entry = {key, artist: coverTrack.artist, album: coverTrack.album, checkedAt: Date.now(), status: 'no-match'};
  const contents = JSON.stringify({version: 2, entries: [null, false, {}, entry, {...entry, status: 'invalid'}]});
  const {service, index, fetchImpl} = await coverIndexFixture(t, contents);
  await service.initialize();
  assert.equal(service.decorateTrack(coverTrack).coverMetadataStatus, 'no-match');
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(await fsp.readFile(index, 'utf8'), contents);
});

for (const [name, contents] of [
  ['future version 3', '{"version":3,"entries":[]}'],
  ['future version 2.5', '{"version":2.5,"entries":[]}'],
  ['oversized index', ' '.repeat(COVER_LIMITS.maxIndexBytes + 1)],
  ['hard-linked index', '{"version":2,"entries":[]}']
]) {
  test(`cover cache fails closed and leaves the ${name} untouched`, async t => {
    const {service, index, fetchImpl} = await coverIndexFixture(t, contents);
    if (name === 'hard-linked index') await fsp.link(index, `${index}.link`);
    await service.initialize();
    assert.equal(service.decorateTrack(coverTrack).coverMetadataStatus, 'cache-unavailable');
    await service.close();
    assert.equal(fetchImpl.mock.callCount(), 0);
    assert.deepEqual(await fsp.readFile(index), Buffer.from(contents));
  });
}

const clippedZeroLyrics = '[offset:2000]\n[00:00.50]A\n[00:01.50]B';
const playbackZeroTranslation = '[00:00.00]译 B';

test('zero-point lyrics match an unshifted translation to the only active clamped line', () => {
  const {lines} = parseLyrics(clippedZeroLyrics, {durationMs: 3000, translation: playbackZeroTranslation});
  assert.deepEqual(spans(lines), [[0, 0], [0, 3000]]);
  assert.deepEqual(lines.map(line => line.translation), [undefined, '译 B']);
});

test('zero-point lyrics apply the same fallback to a local translation sidecar', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-review-translation-'));
  const stem = path.join(dir, 'song'), trackId = 'track';
  const service = createLyricsService({dataDir: path.join(dir, 'data'),
    getTrack: () => ({id: trackId, path: `${stem}.wav`, duration: 3}),
    getSettings: () => ({lyrics: {onlineEnabled: false, cacheEnabled: false}})});
  t.after(async () => {await service.close(); await fsp.rm(dir, {recursive: true, force: true});});
  await fsp.writeFile(`${stem}.lrc`, clippedZeroLyrics);
  await fsp.writeFile(`${stem}.translation.lrc`, playbackZeroTranslation);

  const result = await service.resolve({trackId});
  assert.equal(result.translationSourcePath, `${stem}.translation.lrc`);
  assert.deepEqual(spans(result.lines), [[0, 0], [0, 3000]]);
  assert.deepEqual(result.lines.map(line => line.translation), [undefined, '译 B']);
});

test('zero-point lyrics match the only active clamped translation, not the ended one', () => {
  const {lines} = parseLyrics('[00:00.00]B', {
    durationMs: 3000, translation: '[offset:2000]\n[00:00.50]译 A\n[00:01.50]译 B'
  });
  assert.equal(lines[0].translation, '译 B');
});

test('zero-point lyrics keep an exact match when a clamped line also starts at zero', () => {
  const {lines} = parseLyrics('[offset:2000]\n[1500,3500](1500,3500,0)B\n[2000,3000](2000,3000,0)C', {
    translation: '[00:00.00]译 C'
  });
  assert.deepEqual(spans(lines), [[0, 3000], [0, 3000]]);
  assert.deepEqual(lines.map(line => line.translation), [undefined, '译 C']);
});

test('zero-point lyrics do not bridge distinct overlapping clamped starts', () => {
  const overlap = '[offset:1000]\n[200,3800](200,3800,0)A\n[500,3500](500,3500,0)B';
  const original = parseLyrics(overlap, {translation: playbackZeroTranslation});
  assert.deepEqual(spans(original.lines), [[0, 3000], [0, 3000]]);
  assert.deepEqual(original.lines.map(line => line.translation), [undefined, undefined]);

  const translated = parseLyrics('[00:00.00]C', {
    translation: '[offset:1000]\n[200,3800](200,3800,0)T1\n[600,3400](600,3400,0)T2'
  });
  assert.deepEqual(translated.lines.map(line => line.translation), [undefined]);
});

test('overlapping clamped and exact-zero translations require an exact match', () => {
  const translation = '[offset:1000]\n[200,3800](200,3800,0)T1\n[1000,3000](1000,3000,0)T2';
  assert.deepEqual(spans(parseLyrics(translation).lines), [[0, 3000], [0, 3000]]);
  const clamped = parseLyrics('[offset:1000]\n[00:00.50]A', {translation});
  assert.deepEqual(clamped.lines.map(line => line.translation), [undefined]);
  const exact = parseLyrics('[00:00.00]A', {translation});
  assert.deepEqual(exact.lines.map(line => line.translation), ['T2']);
});

const nearZeroYrc = '[offset:1000]\n[970,3030](970,3030,0)Y1\n[990,3010](990,3010,0)Y2';
const nearZeroSpans = [[0, 3000], [0, 3000]];
for (const [name, stamp, yrc, expectedSpans] of [
  ['0ms', '00:00.00', nearZeroYrc, nearZeroSpans],
  ['30ms', '00:00.03', nearZeroYrc, nearZeroSpans],
  ['0ms with a closer nonzero line', '00:00.00',
    `${nearZeroYrc}\n[1005,2995](1005,2995,0)Y3`, [...nearZeroSpans, [5, 3000]]]
]) {
  test(`ambiguous zero-point translations reject a fuzzy match from ${name}`, () => {
    const {lines} = parseLyrics(`[${stamp}]A`, {durationMs: 3000, translation: yrc});
    assert.deepEqual(lines.map(line => line.translation), [undefined]);
  });

  test(`ambiguous zero-point originals reject a fuzzy match to ${name}`, () => {
    const {lines} = parseLyrics(yrc, {durationMs: 3000, translation: `[${stamp}]T`});
    assert.deepEqual(spans(lines), expectedSpans);
    assert.deepEqual(lines.map(line => line.translation), expectedSpans.map(() => undefined));
  });
}

test('ambiguous zero-point translations still allow a 50ms match between nonzero lines', () => {
  const translation = `${nearZeroYrc}\n[2050,1950](2050,1950,0)T`;
  const {lines} = parseLyrics('[00:01.00]A', {durationMs: 3000, translation});
  assert.deepEqual(lines.map(line => line.translation), ['T']);
});

test('ambiguous zero-point translations still allow an exact 0ms match', () => {
  const translation = `${nearZeroYrc}\n[1000,3000](1000,3000,0)T`;
  const {lines} = parseLyrics('[00:00.00]A', {durationMs: 3000, translation});
  assert.deepEqual(lines.map(line => line.translation), ['T']);
});

for (const [name, original, translation, expected] of [
  ['claim an exact-zero translation before a nearby original',
    '[offset:1000]\n[00:00.50]A\n[00:01.04]B', '[00:00.00]T', ['T', undefined]],
  ['bridge a clamped translation with a later original outside tolerance',
    '[00:00.00]A\n[00:00.04]B', '[offset:1000]\n[00:00.98]T', ['T', undefined]],
  ['bridge a clamped translation with a later original inside tolerance',
    '[00:00.00]A\n[00:00.02]B', '[offset:1000]\n[00:00.98]T', ['T', undefined]],
  ['bridge the zero pair and still match the unclaimed nearby pair',
    '[offset:1000]\n[00:00.97]A\n[00:01.04]B', '[00:00.00]T1\n[00:00.01]T2', ['T1', 'T2']],
  ['share an exact-zero translation across identical original starts',
    '[00:00.00]A\n[00:00.00]B', '[00:00.00]T', ['T', 'T']],
  ['share a bridged translation across identical clamped starts without giving it to a later row',
    '[offset:1000]\n[00:00.50]A\n[00:00.50]B\n[00:01.04]C', '[00:00.00]T', ['T', 'T', undefined]]
]) {
  test(`zero-point lyrics ${name}`, () => {
    const {lines} = parseLyrics(original, {durationMs: 3000, translation});
    assert.deepEqual(lines.map(line => line.translation), expected);
  });
}
