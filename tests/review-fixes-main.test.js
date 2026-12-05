'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough} = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

const {createAbxService} = require('../src/main/hifi-abx');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');
const {createLibraryService} = require('../src/main/library');
const {createGStreamerService, ABX_MAX_DURATION_SECONDS, ABX_MIN_DURATION_SECONDS} = require('../src/main/gstreamer');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {gstreamerRuntime} = require('../src/main/gstreamer-runtime');
const {createMediaFileReader} = require('../src/main/media-file-safety');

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
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-q-'));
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

test('#3 & #4 & #6 main: hifi:choose probes actual 96 kHz rate, ABX max duration is 10s, and compare classifies incompatible vs equal accurately', async t => {
  assert.equal(ABX_MAX_DURATION_SECONDS, 10);
  assert.equal(ABX_MIN_DURATION_SECONDS, 0.2);

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-hifi-'));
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
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-drop-'));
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
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-dialog-link-'));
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
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-dialog-mixed-'));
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

test('R2: file dialog skips UNC and invalid paths without dropping local selections', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-dialog-paths-'));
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
  if (process.platform === 'win32') invalidPaths.unshift('\\\\server\\share\\remote.flac', '//server/share/remote.flac');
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
});

for (const changeFile of [true, false]) {
  test(`refresh rejects a linked ancestor with ${changeFile ? 'changed file metadata' : 'a matching cached source identity'} and recovers when restored`, async t => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-refresh-link-'));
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
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'still-review-bad-tags-'));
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
