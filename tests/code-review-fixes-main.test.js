'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const tempRoot = fs.realpathSync.native(os.tmpdir());
const path = require('node:path');
const {PassThrough} = require('node:stream');
const test = require('node:test');

const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {createGStreamerService, createGStreamerAbxPreview} = require('../src/main/gstreamer');
const {createGStreamerTransport, childEnvironment} = require('../src/main/gstreamer-transport');
const {gstreamerRuntime} = require('../src/main/gstreamer-runtime');
const {createMediaFileReader} = require('../src/main/media-file-safety');
const {createLyricsService} = require('../src/main/lyrics');
const {createLocalCoverService, COVER_NAMES} = require('../src/main/local-covers');
const {createDesktopArtworkReader} = require('../src/main/desktop-artwork');
const {createDesktopIntegration} = require('../src/main/desktop-integration');
const {runDesktopSmoke} = require('../src/main/smoke');
const {createHandlers, createLibraryView, resolveHifiAlbum} = require('../src/main/ipc-handlers');
const {shutdownStartupServices, suspendReports} = require('../src/main/main');
const {createLibraryService} = require('../src/main/library');
const {emptySpectrum} = require('../src/main/empty-spectrum');
const {createSettingsService} = require('../src/main/settings');
const {resolvePcmPolicy, pcmMeasurementProfile, encodePcmPlan} = require('../src/main/hifi-pcm-policy');

const APP_ROOT = path.resolve(__dirname, '..');

function writeComplexPcmWav(filePath, {
  sampleRate = 44100,
  channels = 2,
  durationSec = 1.0,
  scale = 1.0,
  shiftFrames = 0,
  dither = false,
  unrelated = false
} = {}) {
  const frames = Math.round(sampleRate * durationSec);
  const bitsPerSample = 16;
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  let seed = 0x12345678;
  const nextRand = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  const signalAt = idx => {
    if (idx < 0 || idx >= frames) return 0;
    const t = idx / sampleRate;
    if (unrelated) {
      return 0.35 * Math.sin(2 * Math.PI * 1317 * t + 0.7) * (0.5 + 0.5 * Math.cos(2 * Math.PI * 9 * t));
    }
    const env = 0.25 + 0.75 * Math.sin(Math.PI * t / durationSec);
    return env * (
      0.32 * Math.sin(2 * Math.PI * (220 + 600 * t) * t) +
      0.18 * Math.sin(2 * Math.PI * 1117 * t) +
      0.12 * Math.cos(2 * Math.PI * 2630 * t)
    );
  };

  let offset = 44;
  for (let i = 0; i < frames; i++) {
    let val = signalAt(i - shiftFrames) * scale;
    if (dither) val += (nextRand() + nextRand()) * (1.5 / 32768);
    const clamped = Math.max(-32768, Math.min(32767, Math.round(val * 32767)));
    for (let c = 0; c < channels; c++) {
      buf.writeInt16LE(clamped, offset);
      offset += 2;
    }
  }
  fs.writeFileSync(filePath, buf);
}

function makeFakePng(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

function createFakeGStreamerSpawn({outputs} = {}) {
  const list = outputs || [
    {id: 'default', name: '系统默认', mode: 'default', exclusive: false, device: null},
    {id: 'wasapi:dx5', name: 'Topping DX5 II', mode: 'wasapi-exclusive', exclusive: true, device: 'Topping DX5 II'}
  ];
  let currentToken = 0;
  let epoch = 0;
  let state = 'stopped';
  let positionNs = 0;
  let volume = 1;
  let released = true;
  const commands = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 9001;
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
        const parts = line.split('\t');
        const id = Number(parts[0]);
        const cmd = parts[1];
        const args = parts.slice(2);
        commands.push({id, cmd, args, raw: line});
        const reply = payload => child.stdout.write(JSON.stringify({id, ok: true, ...payload}) + '\n');
        if (cmd === 'hello') {
          reply({
            protocol: 1,
            gstreamerVersion: '1.28.9',
            capabilities: {hifiAnalysis: 1, pcmProcessing: 1, precisionPolicy: 1, contiguousCue: true}
          });
        } else if (cmd === 'outputs') {
          reply({outputs: list});
        } else if (cmd === 'state') {
          reply({state, token: currentToken, epoch, positionNs, durationNs: 60_000_000_000, volume, released});
        } else if (cmd === 'stop' || cmd === 'quit') {
          state = 'stopped';
          released = true;
          epoch++;
          reply({state, token: currentToken, epoch, positionNs: 0, durationNs: -1, volume, released});
          if (cmd === 'quit') {
            queueMicrotask(() => {
              child.stdout.end();
              child.emit('exit', 0, null);
              child.emit('close', 0, null);
            });
          }
        } else if (cmd === 'open') {
          currentToken = Number(args[0]);
          positionNs = Number(args[2]);
          volume = Number(args[5]);
          const paused = args.includes('paused=1');
          state = paused ? 'paused' : 'playing';
          released = false;
          epoch++;
          reply({state, token: currentToken, epoch, positionNs, durationNs: 60_000_000_000, volume, released});
        } else if (cmd === 'clear-next') {
          reply({state, token: currentToken, epoch, positionNs, durationNs: 60_000_000_000, volume, released});
        } else {
          reply({state, token: currentToken, epoch, positionNs, durationNs: 60_000_000_000, volume, released});
        }
      }
    });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  return {spawnImpl, commands};
}

test('C1: hifi-analysis compare(alignmentMode: abx) aligns scaled/dithered/shifted masters while keeping exact mode strict', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-c1-abx-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const rt = gstreamerRuntime({appRoot: APP_ROOT, dataDir: dir});
  if (!fs.existsSync(rt.executable)) {
    t.skip('still-gstreamer native helper not built in this environment');
    return;
  }

  const refWav = path.join(dir, 'ref.wav');
  const scaledWav = path.join(dir, 'scaled-6db.wav');
  const ditherWav = path.join(dir, 'dithered.wav');
  const shiftedWav = path.join(dir, 'shifted-64.wav');
  const unrelatedWav = path.join(dir, 'unrelated.wav');

  writeComplexPcmWav(refWav, {durationSec: 1.0, scale: 1.0});
  writeComplexPcmWav(scaledWav, {durationSec: 1.0, scale: 0.5});
  writeComplexPcmWav(ditherWav, {durationSec: 1.0, scale: 1.0, dither: true});
  writeComplexPcmWav(shiftedWav, {durationSec: 1.0, scale: 0.7, shiftFrames: 64});
  writeComplexPcmWav(unrelatedWav, {durationSec: 1.0, unrelated: true});

  const reader = createMediaFileReader();
  const seg = async filePath => ({path: filePath, witness: (await reader.inspect(filePath)).identity});
  const [refSeg, scaledSeg, ditherSeg, shiftedSeg, unrelatedSeg] = await Promise.all([
    seg(refWav), seg(scaledWav), seg(ditherWav), seg(shiftedWav), seg(unrelatedWav)
  ]);

  const analysis = createHifiAnalysis({executable: rt.executable, runtimeEnvironment: rt.runtimeEnvironment});

  // In abx mode, -6 dB scaled version aligns at lag 0 as 'different' (not 'unaligned')
  const abxScaled = await analysis.compare(refSeg, scaledSeg, {alignmentMode: 'abx'});
  assert.equal(abxScaled.status, 'different');
  assert.equal(abxScaled.offsetFrames, 0);
  assert.equal(abxScaled.alignment.unmatchedA, 0);
  assert.equal(abxScaled.alignment.unmatchedB, 0);

  // Default exact mode remains strict and refuses non-bit-identical streams
  const exactScaled = await analysis.compare(refSeg, scaledSeg);
  assert.equal(exactScaled.status, 'unaligned');

  // Dithered version aligns at lag 0 in abx mode
  const abxDither = await analysis.compare(refSeg, ditherSeg, {alignmentMode: 'abx'});
  assert.equal(abxDither.status, 'different');
  assert.equal(abxDither.offsetFrames, 0);

  // Shifted +64 frames on B means a[0] matches b[64] -> offsetFrames === -64 (skipB = 64); reversed -> +64 (skipA = 64)
  const abxShifted = await analysis.compare(refSeg, shiftedSeg, {alignmentMode: 'abx'});
  assert.equal(abxShifted.status, 'offset');
  assert.equal(abxShifted.offsetFrames, -64);

  const abxShiftedRev = await analysis.compare(shiftedSeg, refSeg, {alignmentMode: 'abx'});
  assert.equal(abxShiftedRev.status, 'offset');
  assert.equal(abxShiftedRev.offsetFrames, 64);

  // Unrelated audio stays 'unaligned'
  const abxUnrelated = await analysis.compare(refSeg, unrelatedSeg, {alignmentMode: 'abx'});
  assert.equal(abxUnrelated.status, 'unaligned');
  assert.equal(abxUnrelated.offsetFrames, null);
});

test('C2: PCM-active seek on a queued track preserves next queued track, original segment, and reuses pcmPolicy', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-c2-seek-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const tracks = ['A', 'B', 'C'].map(name => ({
    id: `tr-${name}`, title: name, artist: 'Test', duration: 60,
    path: path.join(dir, `${name}.flac`), subsong: 0, valid: true, supported: true
  }));
  const fake = createFakeGStreamerSpawn();
  let probeCalls = 0;
  let analyzeCalls = 0;
  const analysisStub = {
    async probe() {
      probeCalls++;
      return {source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], totalFrames: 44100 * 60}, range: {frames: 44100 * 60}};
    },
    async analyze() {
      analyzeCalls++;
      throw new Error('loudness=off must not call analyze()');
    },
    async analyzeAlbum() { throw new Error('unexpected analyzeAlbum'); }
  };

  const service = createGStreamerService({
    dataDir: dir,
    executable: path.join(dir, 'helper'),
    spawnImpl: fake.spawnImpl,
    analysis: analysisStub,
    resolveLocation: track => ({path: track.path, startNs: 0, stopNs: -1, witness: `1:2:3:4:${track.title.charCodeAt(0)}`}),
    getLibraryTracks: () => tracks,
    getQueueTracks: () => tracks
  });
  t.after(() => service.close());

  await service.selectOutput('wasapi:dx5');
  await service.setAudioPreferences({
    rateRule: {deviceId: 'wasapi:dx5', sourceRate: 44100, mode: 'fixed', targetRate: 48000},
    loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}
  });

  // Play A, queue B and C, then advance to queued B (queue is now [C])
  await service.play([tracks[0]]);
  await service.queueAdd([tracks[1], tracks[2]]);
  await service.next();
  assert.equal((await service.getState()).currentTrack.title, 'B');
  assert.deepEqual((await service.queueList()).items.map(i => i.title), ['C']);
  const probesBeforeSeek = probeCalls;
  const analyzesBeforeSeek = analyzeCalls;

  // Seek on active PCM-planned queued track B -> MUST NOT pop C or re-run analysis!
  const afterSeek = await service.seek(25);
  assert.equal(afterSeek.position, 25);
  assert.deepEqual((await service.queueList()).items.map(i => i.title), ['C']);
  assert.equal(probeCalls, probesBeforeSeek);
  assert.equal(analyzeCalls, analyzesBeforeSeek);

  // Verify the reopen command passed start=25s and kept pcm=... field
  const openCmds = fake.commands.filter(c => c.cmd === 'open');
  const seekOpen = openCmds[openCmds.length - 1];
  assert.equal(seekOpen.args[2], String(25 * 1e9));
  assert.ok(seekOpen.args.some(a => a.startsWith('pcm=')), 'seek reopen must retain pcm plan');
});

test('H14: planPcm uses probe() in loudness=off mode (0 full decodes) and analyzeAlbum() once in album mode', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-h14-pcm-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const tracks = [
    {id: 't1', title: 'One', artist: 'Art', album: 'Alb', editionKey: 'ed1_test', albumArtist: 'Art', discNumber: 1, trackNumber: 1, duration: 60, path: path.join(dir, '1.flac'), subsong: 0, valid: true, supported: true},
    {id: 't2', title: 'Two', artist: 'Art', album: 'Alb', editionKey: 'ed1_test', albumArtist: 'Art', discNumber: 1, trackNumber: 2, duration: 60, path: path.join(dir, '2.flac'), subsong: 0, valid: true, supported: true}
  ];
  const fake = createFakeGStreamerSpawn();
  let probeCalls = 0, analyzeCalls = 0, albumCalls = 0, listCalls = 0;
  const snapshot = {tracks: [...tracks].reverse(), revision: 1, eventCursors: {library: {streamId: '122b6356-be34-4f41-b6f2-df0bb0c61381', sequence: 1}}};
  const library = {getSnapshotState: () => snapshot, list() {listCalls++; return snapshot;}};
  const libraryView = createLibraryView();
  assert.equal(libraryView.replace(snapshot), true);
  const analysisStub = {
    async probe(src) {
      probeCalls++;
      return {source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], totalFrames: 44100 * 60}, range: {frames: 44100 * 60}, fileWitness: src.witness};
    },
    async analyze() {
      analyzeCalls++;
      throw new Error('analyze() must not run for loudness=off or loudness=album');
    },
    async analyzeAlbum(items) {
      albumCalls++;
      assert.deepEqual(items.map(item => item.path), tracks.map(track => track.path));
      return {
        key: 'alb-key',
        integratedLufs: -18,
        truePeakDbtp: -1.5,
        measurement: {scope: 'album', profile: null, rate: null, profiles: items.map(() => 'gst-pcm-v1:f64:q10:48000')},
        tracks: items.map((item, i) => ({
          key: `trk-${i}`,
          fileWitness: item.source.witness,
          source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], totalFrames: 44100 * 60},
          range: {requestedStartNs: 0, requestedStopNs: -1, startFrame: 0, endFrame: 44100 * 60, frames: 44100 * 60},
          measurement: {profile: 'gst-pcm-v1:f64:q10:48000', rate: 48000, resampled: true},
          integratedLufs: -18, truePeakDbtp: -1.5
        }))
      };
    }
  };

  const service = createGStreamerService({
    dataDir: dir,
    executable: path.join(dir, 'helper'),
    spawnImpl: fake.spawnImpl,
    analysis: analysisStub,
    resolveLocation: track => ({path: track.path, startNs: 0, stopNs: -1, witness: track.path.endsWith('1.flac') ? '1:2:3:4:1' : '1:2:3:4:2'}),
    resolveAlbum: track => resolveHifiAlbum(library, track, {libraryView}),
    getLibraryTracks: () => tracks,
    getQueueTracks: () => tracks
  });
  t.after(() => service.close());

  await service.selectOutput('wasapi:dx5');
  // Mode 1: rate rule only, loudness=off -> probe() only, 0 analyze()
  await service.setAudioPreferences({
    rateRule: {deviceId: 'wasapi:dx5', sourceRate: 44100, mode: 'fixed', targetRate: 48000},
    loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}
  });
  await service.play([tracks[0]]);
  assert.ok(probeCalls >= 1);
  assert.equal(analyzeCalls, 0);
  assert.equal(albumCalls, 0);

  // Mode 2: loudness=album -> probe() + single analyzeAlbum(), still 0 analyze()
  await service.setAudioPreferences({
    loudness: {mode: 'album', targetLufs: -14, truePeakDbtp: -1}
  });
  await service.play(tracks);
  assert.equal(analyzeCalls, 0);
  assert.equal(albumCalls, 1);
  assert.equal(listCalls, 0);
});

test('a tampered analysis database cannot populate PCM playback measurements or the in-memory LRU', async t => {
  const {DatabaseSync} = require('node:sqlite');
  const {createAnalysisStore} = require('../src/main/analysis-store');
  const dataDir = await fsp.mkdtemp(path.join(tempRoot, 'still-pcm-isolation-'));
  const file = path.join(dataDir, 'one.wav');
  await fsp.writeFile(file, 'audio');
  const analysisStore = createAnalysisStore({dataDir});
  const library = createLibraryService({dataDir, analysisStore, gstreamerCue: true, metadataParser: () => ({})});
  let service;
  t.after(async () => {
    await service?.close(); await library.close(); await analysisStore.close();
    await fsp.rm(dataDir, {recursive: true, force: true});
  });
  const {tracks: [track]} = await library.importFiles([file]);
  const segment = await library.resolveGStreamerLocation(track);
  let scans = 0;
  const options = {executable: process.execPath, analysisStore, scan: async (_, request) => {
    if (request.job === 'track') scans++;
    return {integratedLufs: -12, truePeakDbtp: -2, key: 'a'.repeat(64), fileWitness: segment.witness,
      source: {rate: 44100, layout: ['FL', 'FR'], totalFrames: 44100},
      range: {requestedStartNs: 0, requestedStopNs: -1, startFrame: 0, endFrame: 44100, frames: 44100},
      measurement: {profile: pcmMeasurementProfile(44100), rate: 44100, resampled: false}};
  }};
  const first = createHifiAnalysis(options);
  await first.analyze(segment, {persistTrackIds: [track.id]});
  assert.equal((await analysisStore.quality({})).items[0].lufs, -12);
  const db = new DatabaseSync(path.join(dataDir, 'analysis.sqlite'));
  db.exec("UPDATE analysis_result SET result_json=json_set(result_json,'$.integratedLufs',-75); UPDATE quality_track SET lufs=-75");
  db.close();
  assert.equal((await analysisStore.history('track', track.id)).integratedLufs, -75);
  assert.equal((await first.analyze(segment)).integratedLufs, -12);
  assert.equal(scans, 1);
  const fake = createFakeGStreamerSpawn();
  service = createGStreamerService({dataDir, executable: process.execPath, spawnImpl: fake.spawnImpl,
    analysis: createHifiAnalysis(options), resolveLocation: () => segment});
  await service.selectOutput('wasapi:dx5');
  await service.setAudioPreferences({loudness: {mode: 'track', targetLufs: -18, truePeakDbtp: -1}});
  await service.play([track]);
  const wire = fake.commands.find(command => command.cmd === 'open').args.find(arg => arg.startsWith('pcm='));
  assert.equal(Number(Buffer.from(wire.slice(4), 'base64').toString().split('|')[5]), 10 ** (-6 / 20));
  assert.equal(scans, 2);
});

test('album reads reuse a current view and refresh on revision or cursor mismatch', async t => {
  const selected = {id: 'b', path: path.resolve('b.flac'), album: ' Album ', editionKey: 'ed1_test', artist: 'Artist', trackNumber: 2, supported: true};
  const related = (id, numbers) => ({...selected, id, path: path.resolve(`${id}.flac`), ...numbers});
  const tracks = [related('disc2', {discNumber: 2, trackNumber: 1}), selected, related('a', {}), related('first', {trackNumber: 0}),
    {...selected, id: 'other', albumArtist: 'Unrelated', editionKey: 'ed1_other'}];
  const snapshot = (rows, revision, sequence) => ({tracks: rows, revision, eventCursors: {library: {streamId: '122b6356-be34-4f41-b6f2-df0bb0c61381', sequence}}});
  let current = snapshot(tracks, 1, 1), listCalls = 0;
  const library = {getSnapshotState: () => current, list() {listCalls++; return current;},
    getTrack: id => current.tracks.find(row => row.id === id), resolveGStreamerLocation: location => location};
  const libraryView = createLibraryView();
  const options = {libraryView};
  assert.equal(libraryView.replace(current), true);
  Object.freeze(libraryView.tracks());
  const expected = ['first', 'a', 'b', 'disc2'];
  const album = await resolveHifiAlbum(library, selected, options);
  assert.deepEqual(album.members.map(member => member.id), expected);
  assert.equal(album.memberIndex, 2);
  const handlers = createHandlers({library, libraryView, localEngine: {capabilities: () => ({hifiAnalysis: 1})},
    hifiAnalysis: {analyzeAlbum: async segments => ({paths: segments.map(segment => segment.path)})}});
  t.after(() => handlers.closePlaybackContext());
  assert.deepEqual(await handlers['hifi:album']({trackId: selected.id}), {paths: expected.map(id => library.getTrack(id).path)});
  assert.equal(listCalls, 0);

  const many = [selected, ...Array.from({length: 99}, (_, i) => related(`extra-${i}`, {}))];
  current = snapshot(many, 2, 2);
  assert.equal((await resolveHifiAlbum(library, selected, options)).members.length, 100);
  assert.equal(listCalls, 1);
  current = snapshot([...many, related('overflow', {})], 2, 3);
  await assert.rejects(resolveHifiAlbum(library, selected, options), {code: 'ERR_HIFI_ALBUM'});
  current = snapshot([selected, related('blocked', {supported: false})], 3, 4);
  await assert.rejects(resolveHifiAlbum(library, selected, options), {code: 'ERR_HIFI_ALBUM'});
  assert.equal(listCalls, 3);

  current = {tracks: [selected]};
  delete library.getSnapshotState;
  assert.equal((await resolveHifiAlbum(library, selected)).memberIndex, 0);
  assert.equal((await resolveHifiAlbum(library, selected, {libraryView: createLibraryView()})).memberIndex, 0);
  assert.equal(listCalls, 5);
});

test('album refresh does not overwrite a view updated while list() was pending', async () => {
  const libraryView = createLibraryView();
  const track = {id: 'song', album: 'Album', editionKey: 'ed1_test', supported: true};
  libraryView.replace({tracks: [track]});
  const {promise, resolve} = Promise.withResolvers();
  const album = resolveHifiAlbum({list: () => promise}, track, {libraryView});
  const updated = {...track, title: 'New title'};
  assert.equal(libraryView.apply({kind: 'library-delta', baseRevision: 0, revision: 0, tracks: [updated]}), true);
  resolve({tracks: [track]});
  assert.deepEqual((await album).members, [updated]);
});

test('album refresh uses the snapshot without changing a view bound to another stream', async () => {
  const libraryView = createLibraryView();
  const track = {id: 'id-000', album: 'Album', editionKey: 'ed1_test', supported: true};
  const original = {tracks: [track], revision: 1,
    eventCursors: {library: {streamId: '122b6356-be34-4f41-b6f2-df0bb0c61381', sequence: 1}}};
  const snapshot = {tracks: [track, {...track, id: 'id-001'}], revision: 1,
    eventCursors: {library: {streamId: '122b6356-be34-4f41-b6f2-df0bb0c61382', sequence: 1}}};
  assert.equal(libraryView.replace(original), true);
  const version = libraryView.version();
  const library = {getSnapshotState: () => snapshot, list: () => snapshot};
  const album = await resolveHifiAlbum(library, track, {libraryView});
  assert.deepEqual(album.members.map(member => member.id), ['id-000', 'id-001']);
  assert.equal(libraryView.version(), version);
  assert.equal(libraryView.matchesSnapshotState(original), true);
  assert.deepEqual(libraryView.tracks(), [track]);
});

test('H12: sample-contiguous 44.1 kHz FLAC CUE segments chain into a contiguous native cue plan', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-h12-cue-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const flacPath = path.join(dir, 'album.flac');
  const tracks = [
    {id: 'cue-1', title: 'Track 1', artist: 'Art', path: flacPath, subsong: 1, source: 'cue', valid: true, supported: true},
    {id: 'cue-2', title: 'Track 2', artist: 'Art', path: flacPath, subsong: 2, source: 'cue', valid: true, supported: true}
  ];
  const fake = createFakeGStreamerSpawn();
  const makeSeg = (startNs, stopNs, startSample, stopSample) => {
    const seg = {path: flacPath, startNs, stopNs, witness: '1:2:3:4:5'};
    Object.defineProperty(seg, 'sampleRange', {
      value: Object.freeze({startSample, stopSample, sampleRate: 44100}),
      enumerable: false
    });
    return seg;
  };
  const segByTrack = new Map([
    ['cue-1', makeSeg(0, 13_333_333, 0, 588)],
    ['cue-2', makeSeg(13_333_334, 26_666_666, 588, 1176)]
  ]);

  const service = createGStreamerService({
    dataDir: dir,
    executable: path.join(dir, 'helper'),
    spawnImpl: fake.spawnImpl,
    resolveLocation: track => segByTrack.get(track.id),
    getLibraryTracks: () => tracks,
    getQueueTracks: () => tracks
  });
  t.after(() => service.close());

  await service.play(tracks);
  const openCmd = fake.commands.find(c => c.cmd === 'open');
  assert.ok(openCmd);
  // wireStopNs is unified to 13333334 and continuation is packed at args[7] (after token,uri,start,stop,output,vol,witness)
  assert.equal(openCmd.args[3], '13333334');
  const contField = openCmd.args.find(a => /^\d+:13333334:26666666$/.test(a));
  assert.ok(contField, `expected contiguous cue continuation matching unified boundary, got args=${JSON.stringify(openCmd.args)}`);
});

test('H10 & M16: gstreamer-transport drains stdout after exit-before-close and isolates onEvent exceptions', async () => {
  let activeChild;
  const transport = createGStreamerTransport({
    executable: path.join(tempRoot, 'fake-helper.exe'),
    onEvent() {
      throw new Error('listener boom');
    },
    spawnImpl() {
      const child = new EventEmitter();
      child.pid = 9002;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      activeChild = child;
      child.stdin.on('data', chunk => {
        const text = chunk.toString('utf8');
        for (const raw of text.split('\n').filter(Boolean)) {
          const [id, cmd] = raw.split('\t');
          if (cmd === 'hello') {
            child.stdout.write(JSON.stringify({id: Number(id), ok: true, protocol: 1}) + '\n');
          } else if (cmd === 'ping') {
            child.stdout.write(JSON.stringify({event: 'spectrum', token: 1, epoch: 1, sampleRate: 44100, channels: 2, sequence: 1, offsetMs: 0, bands: []}) + '\n');
            child.stdout.write(JSON.stringify({id: Number(id), ok: true, pong: true}) + '\n');
          } else if (cmd === 'quit') {
            child.stdout.pause();
            child.stdout.push(JSON.stringify({id: Number(id), ok: true, released: true}) + '\n');
            child.emit('exit', 0, null);
            setTimeout(() => {
              child.stdout.resume();
              child.stdout.end();
              child.emit('close', 0, null);
            }, 15);
          }
        }
      });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }
  });

  // M16: throwing onEvent must NOT kill helper or fail subsequent command
  const ping = await transport.request('ping');
  assert.equal(ping.pong, true);
  assert.ok(activeChild);

  // H10: buffered quit response must still resolve cleanly even when 'exit' precedes 'close'
  transport.expectExit();
  const quit = await transport.request('quit');
  assert.equal(quit.released, true);
  await transport.waitForExit();
});

test('H15: childEnvironment strips mixed-case keys case-insensitively on Windows', t => {
  if (process.platform !== 'win32') return;
  const prev = process.env.STILL_TEST_MIXED_CASE;
  process.env.STILL_TEST_MIXED_CASE = 'from-parent';
  t.after(() => {
    if (prev === undefined) delete process.env.STILL_TEST_MIXED_CASE;
    else process.env.STILL_TEST_MIXED_CASE = prev;
  });

  const stripped = childEnvironment({still_test_mixed_case: undefined});
  assert.equal(stripped.STILL_TEST_MIXED_CASE, undefined);
  assert.equal(stripped.still_test_mixed_case, undefined);

  const replaced = childEnvironment({still_test_mixed_case: 'overridden'});
  assert.equal(replaced.STILL_TEST_MIXED_CASE, undefined);
  assert.equal(replaced.still_test_mixed_case, 'overridden');
});

test('H1: lyrics sidecar reader rejects symlinked sidecar files and UNC paths', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-h1-lyrics-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const secret = path.join(dir, 'secret.txt');
  const audio = path.join(dir, 'song.flac');
  const symlinkLrc = path.join(dir, 'song.lrc');
  await fsp.writeFile(secret, '[00:01.00]SECRET_TEXT\n');
  await fsp.writeFile(audio, 'dummy');

  let symlinkCreated = false;
  try {
    await fsp.symlink(secret, symlinkLrc);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / symlink privilege: simulate symlink via lstat
  }

  const fakeFs = symlinkCreated ? undefined : {
    ...fsp,
    async lstat(p) {
      if (path.resolve(p) === path.resolve(symlinkLrc)) {
        return {isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, size: 30, nlink: 1};
      }
      return fsp.lstat(p);
    },
    async stat(p) {
      if (path.resolve(p) === path.resolve(symlinkLrc)) return fsp.stat(secret);
      return fsp.stat(p);
    }
  };

  const track = {id: 'tr1', title: 'Song', artist: 'Artist', album: 'Alb', duration: 60, path: audio};
  const service = createLyricsService({
    dataDir: path.join(dir, 'data'),
    getTrack: id => id === 'tr1' ? track : null,
    getSettings: () => ({lyrics: {onlineEnabled: false, cacheEnabled: false}}),
    ...(fakeFs ? {fsImpl: fakeFs} : {})
  });
  t.after(() => service.close());

  const resolved = await service.resolve({trackId: 'tr1'});
  assert.notEqual(resolved.status, 'ready', 'symlinked sidecar .lrc must never be read');
  assert.ok(!JSON.stringify(resolved).includes('SECRET_TEXT'));
});

test('H2: local-covers.save and desktop-artwork reject oversized PNG headers before decode', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-h2-cover-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const hugePng = makeFakePng(20000, 20000);

  let wrote = false;
  const coverStore = createLocalCoverService({
    storage: {
      coversDir: path.join(dir, 'covers'),
      async assertDirectories() {},
      async readRegular() { return null; },
      async writeAtomic() { wrote = true; }
    }
  });
  const saved = await coverStore.save(hugePng);
  assert.equal(saved, '');
  assert.equal(wrote, false);

  let createFromBufferCalled = false;
  const reader = createDesktopArtworkReader({
    net: {
      async fetch() {
        return {
          ok: true,
          headers: new Map([['content-length', String(hugePng.length)]]),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(hugePng);
              controller.close();
            }
          })
        };
      }
    },
    nativeImage: {
      createFromBuffer() {
        createFromBufferCalled = true;
        throw new Error('must not decode oversized image header');
      }
    }
  });
  const art = await reader('still-cover://art/abc123.png');
  assert.equal(art, null);
  assert.equal(createFromBufferCalled, false);
});

test('local-covers skips repeat probes only for an all-ENOENT directory and rechecks positive hits', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-cover-scan-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  const coversDir = path.join(dir, 'covers');
  await fsp.mkdir(coversDir);
  const target = path.join(dir, COVER_NAMES[0]);
  let probes = 0;
  const coverStore = createLocalCoverService({
    storage: {coversDir, assertDirectories: async () => {}, readRegular: async () => null, writeAtomic: fsp.writeFile},
    fileSystem: {...fsp, async lstat(file, options) {
      if (path.dirname(file) === dir && COVER_NAMES.includes(path.basename(file))) probes++;
      return fsp.lstat(file, options);
    }}
  });
  const decorate = name => coverStore.decorate({path: path.join(dir, `${name}.flac`)});
  assert.equal((await decorate('one')).coverUrl, '');
  assert.equal(probes, 20);
  assert.equal((await decorate('two')).coverUrl, '');
  assert.equal(probes, 20);
  await fsp.writeFile(target, makeFakePng(32, 32));
  coverStore.clearScan();
  const covered = await decorate('three');
  assert.equal(covered.coverSource, 'sidecar');
  const beforeReuse = probes;
  assert.equal((await decorate('four')).coverUrl, covered.coverUrl);
  assert.equal(probes, beforeReuse + 1, 'a positive hit must still inspect the named candidate');
  await fsp.writeFile(target, 'bad image');
  assert.equal((await decorate('five')).coverUrl, '', 'an identity change must not reuse old artwork');
});

test('local-covers does not cache directories with errors, links or invalid images', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-cover-retry-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  const target = path.join(dir, COVER_NAMES[0]);
  for (const problem of ['EACCES', 'EPERM', 'EIO', 'link', 'bad image', 'oversized image']) {
    let attempts = 0;
    if (problem === 'bad image') await fsp.writeFile(target, 'bad image');
    if (problem === 'oversized image') await fsp.writeFile(target, makeFakePng(20000, 20000));
    const coverStore = createLocalCoverService({fileSystem: {...fsp, async lstat(file, options) {
      if (file === target) {
        attempts++;
        if (problem === 'link') return {isSymbolicLink: () => true};
        if (problem.startsWith('E')) throw Object.assign(new Error(problem), {code: problem});
      }
      return fsp.lstat(file, options);
    }}});
    const result = await coverStore.decorate({path: path.join(dir, 'one.flac')});
    const beforeRetry = attempts;
    assert.equal(result.coverUrl, '', problem);
    assert.equal((await coverStore.decorate({path: path.join(dir, 'two.flac')})).coverUrl, '', problem);
    assert.ok(beforeRetry > 0 && attempts > beforeRetry, `${problem} must be retried for the next track`);
  }
});

test('main availability and shutdown barrier revoke IPC reports and await the open save dialog', async t => {
  const entered = Promise.withResolvers(), dialog = Promise.withResolvers();
  const caller = {id: 7};
  const handlers = createHandlers({library: {getTrack: () => ({id: 't'})},
    analysisStore: {history: () => ({integratedLufs: -12})},
    showSaveDialog: () => {entered.resolve(); return dialog.promise;}});
  t.after(() => handlers.closePlaybackContext());
  assert.equal(Object.keys(handlers).includes('reportService'), false);
  const {measurementRef} = await handlers['hifi:analyze']({source: {kind: 'track', id: 't'}, historyOnly: true}, caller);
  const save = () => handlers['hifi:exportReport']({measurementRef, format: 'json'}, caller);
  const saving = assert.rejects(save(), {code: 'ERR_REPORT_WRITE'});
  await entered.promise;
  let drained = false;
  const closing = suspendReports(handlers.reportService).then(() => {drained = true;});
  await assert.rejects(save(), {code: 'ERR_REPORT_REFERENCE'});
  assert.equal(drained, false);
  dialog.resolve({canceled: true});
  await Promise.all([saving, closing]);
  assert.equal(drained, true);
});

test('H3: desktop-integration beginShutdown starts placement flush before subsequent settings.close()', async () => {
  let settingsClosed = false;
  let flushedBeforeClose = false;
  const order = [];
  const win = new EventEmitter();
  win.isDestroyed = () => false;
  win.isVisible = () => true;
  win.isMinimized = () => false;
  win.isMaximized = () => false;
  win.isFullScreen = () => false;
  win.getBounds = () => ({x: 100, y: 120, width: 1200, height: 800});
  win.getNormalBounds = () => ({x: 100, y: 120, width: 1200, height: 800});
  win.setBounds = () => {};
  win.maximize = () => {};

  const screen = new EventEmitter();
  screen.getPrimaryDisplay = () => ({workArea: {x: 0, y: 0, width: 1920, height: 1040}});
  screen.getAllDisplays = () => [{workArea: {x: 0, y: 0, width: 1920, height: 1040}}];

  const settings = {
    get: () => ({desktop: {preventSleep: false, systemMediaControls: false, globalShortcutsEnabled: false}}),
    async update(patch) {
      if (settingsClosed) throw new Error('Settings closed before placement flush');
      if (patch?.desktop?.windowPlacement) {
        flushedBeforeClose = true;
        order.push('placement-flush');
      }
      return settings.get();
    },
    async close() {
      settingsClosed = true;
      order.push('settings-close');
    }
  };

  const desktop = createDesktopIntegration({
    window: win,
    screen,
    settings,
    powerSaveBlocker: {start: () => 1, stop: () => {}, isStarted: () => false},
    globalShortcut: {register: () => true, unregister: () => {}, isRegistered: () => false},
    createMediaClient: () => ({update: async () => {}, close: async () => {}})
  });

  win.emit('resize');
  await desktop.beginShutdown();
  await settings.close();
  assert.equal(flushedBeforeClose, true);
  assert.deepEqual(order, ['placement-flush', 'settings-close']);
});

test('startup cleanup waits for desktop before closing settings and preserves desktop failures', async () => {
  for (const fail of [false, true]) {
    const desktopError = new Error('placement flush failed');
    const {promise, resolve, reject} = Promise.withResolvers();
    const order = [];
    const done = shutdownStartupServices({
      desktop: {beginShutdown() {order.push('desktop'); return promise;}},
      settings: {close() {order.push('settings');}},
      coordinator: {beginShutdown() {order.push('coordinator'); return {settled: Promise.resolve()};}},
      services: [() => order.push('library')]
    });
    const check = fail ? assert.rejects(done, error => error === desktopError) : done;
    await new Promise(setImmediate);
    assert.deepEqual(order, ['desktop', 'coordinator', 'library']);
    if (fail) reject(desktopError);
    else resolve();
    await check;
    assert.deepEqual(order, ['desktop', 'coordinator', 'library', 'settings']);
  }
});

test('M9: runDesktopSmoke evaluates getDiagnostics() at end of run and fails on runtime errors', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-m9-smoke-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const diagEntries = [];
  let recorded = false;
  const mainWindow = {
    getMinimumSize: () => [960, 640],
    setMinimumSize() {},
    setSize() {},
    webContents: {
      async executeJavaScript() {
        if (!recorded) {
          recorded = true;
          diagEntries.push({level: 'error', scope: 'renderer', message: 'boom'});
        }
        return {ok: true};
      }
    }
  };

  const report = await runDesktopSmoke({
    mainWindow,
    dataDir: dir,
    version: '1.1.3',
    getState: () => ({library: {tracks: []}, player: {}}),
    getActualState: () => ({library: {tracks: []}, player: {}}),
    getDiagnostics: () => [...diagEntries],
    plan: [{action: 'assert', selector: '#pageTitle'}]
  });
  assert.equal(report.diagnostics.length, 1);
  assert.equal(report.passed, false);
});

test('H16 & M8: player:spectrum without readSpectrum returns emptySpectrum; importDropped handles multi-folder & rejects UNC', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-h16-m8-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const folderA = path.join(dir, 'albumA');
  const folderB = path.join(dir, 'albumB');
  const looseFile = path.join(dir, 'single.wav');
  await fsp.mkdir(folderA);
  await fsp.mkdir(folderB);
  writeComplexPcmWav(path.join(folderA, 'a.wav'), {durationSec: 0.25});
  writeComplexPcmWav(path.join(folderB, 'b.wav'), {durationSec: 0.25});
  writeComplexPcmWav(looseFile, {durationSec: 0.25});

  const library = createLibraryService({
    dataDir: path.join(dir, 'data'),
    metadataParser: async filePath => ({
      format: {duration: 0.25, sampleRate: 44100, bitsPerSample: 16, numberOfChannels: 2, codec: 'PCM'},
      common: {title: path.basename(filePath, '.wav'), artist: 'Test', album: path.basename(path.dirname(filePath))}
    })
  });
  t.after(() => library.close());

  const handlers = createHandlers({library});
  t.after(() => handlers.closePlaybackContext());

  // H16: player:spectrum with no readSpectrum must return emptySpectrum cleanly
  const spectrum = await handlers['player:spectrum']({});
  assert.deepEqual(spectrum, emptySpectrum());

  // M8: multi-folder + loose file mixed drop imports all 3 tracks cleanly
  const imported = await handlers['library:importDropped']({paths: [folderA, folderB, looseFile]});
  assert.equal(imported.tracks.length, 3);

  // M8: Windows UNC path must be rejected before any filesystem I/O
  if (process.platform === 'win32') {
    await assert.rejects(
      handlers['library:importDropped']({paths: ['\\\\attacker-server\\share\\evil.wav']}),
      /拖放导入文件路径无效/
    );
  }
});

test('M10: settings.initialize preserves valid settings despite unknown/invalid keys and backs up corrupt JSON', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-m10-settings-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const settingsFile = path.join(dir, 'settings.json');
  await fsp.writeFile(settingsFile, JSON.stringify({
    appearance: {theme: 'warm-studio', accentColor: '#112233', futureFlag: true, reducedMotion: 'bad-type'},
    lyrics: {fontSize: 42, showOriginal: false, showTranslation: false, unknownKey: 1},
    desktop: {preventSleep: false, hotkeyToggle: 'Control+Alt+P', hotkeyNext: 'Control+Alt+P', unknownDesktopKey: 9},
    removedLegacySection: {enabled: true}
  }));

  const service = createSettingsService({dataDir: dir});
  const loaded = await service.initialize();
  assert.equal(loaded.appearance.theme, 'warm-studio');
  assert.equal(loaded.appearance.accentColor, '#112233');
  assert.equal(loaded.appearance.reducedMotion, false);
  assert.equal(loaded.lyrics.fontSize, 42);
  // Both false recovers showOriginal to true instead of wiping entire file
  assert.equal(loaded.lyrics.showOriginal, true);
  assert.equal(loaded.desktop.preventSleep, false);
  assert.equal(loaded.desktop.hotkeyToggle, 'Control+Alt+P');
  assert.equal(loaded.desktop.hotkeyNext, '');
  // Runtime update() remains strict on unknown keys
  await assert.rejects(service.update({appearance: {futureFlag: true}}), /Unknown setting/);
  await service.close();

  // Corrupt JSON still triggers backup and default fallback
  const dir2 = await fsp.mkdtemp(path.join(tempRoot, 'still-m10-corrupt-'));
  t.after(() => fsp.rm(dir2, {recursive: true, force: true}));
  await fsp.writeFile(path.join(dir2, 'settings.json'), '{not valid json');
  const service2 = createSettingsService({dataDir: dir2});
  const fallback = await service2.initialize();
  assert.equal(fallback.appearance.theme, 'obsidian');
  const files = await fsp.readdir(dir2);
  assert.ok(files.some(name => /^settings\.json\.invalid-\d+$/.test(name)), 'corrupt JSON must produce invalid backup');
  await service2.close();
});

for (const {ceilingDbtp, measuredDbtp, integratedLufs, targetLufs, expectedGain} of [
  {ceilingDbtp: -20, measuredDbtp: -10, integratedLufs: -10, targetLufs: -10},
  {ceilingDbtp: -1, measuredDbtp: -0.2, integratedLufs: -20, targetLufs: -14},
  {ceilingDbtp: -20, measuredDbtp: -10, integratedLufs: -20, targetLufs: -40, expectedGain: 0.1}
]) {
  test(`L4: PCM v1 peak limit at ${ceilingDbtp} dBTP with a ${targetLufs} LUFS target`, () => {
    const key = 'a'.repeat(64);
    const sourceRate = 48000;
    const plan = resolvePcmPolicy({
      preferences: {version: 1, rateRules: [], loudness: {mode: 'track', targetLufs, truePeakDbtp: ceilingDbtp}},
      deviceId: 'wasapi:dx5',
      sourceRate,
      measurement: {scope: 'track', key, sourceKey: key, profile: pcmMeasurementProfile(sourceRate),
        integratedLufs, truePeakDbtp: measuredDbtp},
      sourceKey: key
    });
    const [version, , , , mode, gain, ceiling, measured] = encodePcmPlan(plan).split('|');
    assert.equal(version, '1');
    assert.equal(mode, 'track');
    assert.equal(Number(ceiling), ceilingDbtp);
    assert.equal(Number(measured), measuredDbtp);
    // Native peak check: still-pcm-processing.c:9-10,142-145,158-159.
    const limit = (10 ** ((Number(ceiling) - 0.3) / 20) - 6 / 128) * (1 + 1e-12);
    const plannedPeak = 10 ** (Number(measured) / 20) * Number(gain);
    assert.ok(Number(gain) > 0 && plannedPeak <= limit, `planned peak ${plannedPeak} exceeds native limit ${limit}`);
    if (expectedGain !== undefined) assert.equal(Number(gain), expectedGain);
  });
}

function writeTypedWav(filePath, {sampleRate = 48000, channels = 2, durationSec = 1.0, bitsPerSample = 24, floating = false, frequency = 1000, amplitude = 0.12589254} = {}) {
  const frames = Math.round(sampleRate * durationSec);
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(floating ? 3 : 1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    const sample = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude;
    for (let c = 0; c < channels; c++) {
      if (floating) {
        buf.writeFloatLE(sample, offset);
      } else if (bitsPerSample === 24) {
        const v = Math.max(-8388608, Math.min(8388607, Math.round(sample * 8388607)));
        buf.writeIntLE(v, offset, 3);
      } else {
        const v = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
        buf.writeInt16LE(v, offset);
      }
      offset += bytesPerSample;
    }
  }
  fs.writeFileSync(filePath, buf);
}

function writeComplexFloatWav(filePath, {sampleRate = 44100, channels = 2, durationSec = 1.0, scale = 1.0} = {}) {
  const frames = Math.round(sampleRate * durationSec);
  const bytesPerSample = 4;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const env = 0.25 + 0.75 * Math.sin(Math.PI * t / durationSec);
    const sample = env * (
      0.32 * Math.sin(2 * Math.PI * (220 + 600 * t) * t) +
      0.18 * Math.sin(2 * Math.PI * 1117 * t) +
      0.12 * Math.cos(2 * Math.PI * 2630 * t)
    ) * scale;
    for (let c = 0; c < channels; c++) {
      buf.writeFloatLE(sample, offset);
      offset += bytesPerSample;
    }
  }
  fs.writeFileSync(filePath, buf);
}

test('M2 + H13 + C1 offline integration: real still-gstreamer probes/analyzes synthetic WAVs and streams equal-loudness ABX preview WAVs', async t => {
  const dir = await fsp.mkdtemp(path.join(tempRoot, 'still-m2-offline-'));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));

  const rt = gstreamerRuntime({appRoot: APP_ROOT, dataDir: dir});
  if (!fs.existsSync(rt.executable)) {
    t.skip('still-gstreamer native helper not built in this environment');
    return;
  }

  const wav24 = path.join(dir, 'sine-48k-24b.wav');
  const wavF32 = path.join(dir, 'sine-44k-f32.wav');
  const wavF32b = path.join(dir, 'sine-44k-f32-b.wav');
  const wavComplexF32 = path.join(dir, 'complex-44k-f32.wav');
  const wavComplexF32b = path.join(dir, 'complex-44k-f32-b.wav');
  const abxA = path.join(dir, 'abx-a.wav');
  const abxB = path.join(dir, 'abx-b-6db.wav');
  // 1 kHz stereo sine at -18 dBFS peak -> BS.1770 integrated LUFS is ~-18.0 LUFS for dual-channel 1 kHz sine
  writeTypedWav(wav24, {sampleRate: 48000, bitsPerSample: 24, durationSec: 1.0, amplitude: 10 ** (-18 / 20)});
  writeTypedWav(wavF32, {sampleRate: 44100, bitsPerSample: 32, floating: true, durationSec: 1.0, amplitude: 10 ** (-20 / 20)});
  writeTypedWav(wavF32b, {sampleRate: 44100, bitsPerSample: 32, floating: true, durationSec: 1.0, amplitude: 10 ** (-23 / 20)});
  writeComplexFloatWav(wavComplexF32, {sampleRate: 44100, durationSec: 1.0, scale: 10 ** (-18 / 20)});
  writeComplexFloatWav(wavComplexF32b, {sampleRate: 44100, durationSec: 1.0, scale: 10 ** (-21 / 20)});
  writeComplexPcmWav(abxA, {sampleRate: 48000, durationSec: 1.0, scale: 1.0});
  writeComplexPcmWav(abxB, {sampleRate: 48000, durationSec: 1.0, scale: 0.5});

  const reader = createMediaFileReader();
  const seg = async p => ({path: p, witness: (await reader.inspect(p)).identity});
  const [seg24, segF32, segF32b, segComplexF32, segComplexF32b, segA, segB] = await Promise.all([
    seg(wav24), seg(wavF32), seg(wavF32b), seg(wavComplexF32), seg(wavComplexF32b), seg(abxA), seg(abxB)
  ]);
  const analysis = createHifiAnalysis({executable: rt.executable, runtimeEnvironment: rt.runtimeEnvironment});

  // 1. Probe 24-bit PCM and 32-bit float WAVs
  const p24 = await analysis.probe(seg24);
  assert.equal(p24.source.rate, 48000);
  assert.equal(p24.source.channels, 2);
  assert.equal(p24.source.validBits, 24);
  assert.equal(p24.range.frames, 48000);

  const pF32 = await analysis.probe(segF32);
  assert.equal(pF32.source.rate, 44100);
  assert.equal(pF32.source.sampleType, 'float');
  assert.equal((await analysis.probe(segComplexF32)).source.sampleType, 'float');

  // 2. Single-track BS.1770 analysis + resampling to 96 kHz
  const analyzed = await analysis.analyze(seg24, {dsp: {targetRate: 96000}});
  assert.equal(analyzed.measurement.rate, 96000);
  assert.equal(analyzed.measurement.resampled, true);
  assert.ok(Math.abs(analyzed.samplePeakDbfs - (-18)) < 0.25, `expected ~-18 dBFS peak, got ${analyzed.samplePeakDbfs}`);
  assert.ok(Math.abs(analyzed.integratedLufs - (-18)) < 1.0, `expected ~-18 LUFS for stereo 1kHz -18 dBFS sine, got ${analyzed.integratedLufs}`);
  assert.ok(Array.isArray(analyzed.spectrum?.bands) && analyzed.spectrum.bands.length > 0);

  // 3. Mixed-rate album analysis (48 kHz + 44.1 kHz)
  const album = await analysis.analyzeAlbum([seg24, segF32]);
  assert.equal(album.tracks.length, 2);
  assert.ok(Number.isFinite(album.integratedLufs));
  assert.ok(Number.isFinite(album.truePeakDbtp));

  // 4. End-to-end ABX preview (C1 + H13 streaming writePreviewWave) on -6 dB scaled masters with equal-loudness
  const abxService = createGStreamerAbxPreview({
    dataDir: dir,
    executable: rt.executable,
    runtimeEnvironment: rt.runtimeEnvironment,
    readRoute: async () => ({id: 'wasapi:dx5', mode: 'wasapi-exclusive', volume: 1, version: 1}),
    reserveOutput: async () => { throw new Error('offline test should not open hardware output'); },
    offlineTest: true,
    chooseX: () => 0
  });
  const started = await abxService.start({
    a: segA,
    b: segB,
    range: {startFrame: 0, endFrame: 48000},
    trials: 2,
    levelMatch: 'equal-loudness'
  });
  assert.equal(started.status, 'active');
  assert.equal(started.plannedTrials, 2);
  const cancelled = await abxService.cancel(started.sessionId);
  assert.equal(cancelled.released, true);

  // 5. Float WAV ABX preview (exercises F64LE width=8 streaming path)
  // Periodic tones cannot establish a unique alignment peak, even at zero offset.
  await assert.rejects(abxService.start({a: segF32, b: segF32b, range: {startFrame: 0, endFrame: 44100},
    trials: 2, levelMatch: 'equal-loudness'}), {code: 'ABX_ALIGNMENT'});
  await assert.rejects(abxService.start({maxOffsetFrames: 0, a: segF32, b: segF32b, range: {startFrame: 0, endFrame: 44100},
    trials: 2, levelMatch: 'equal-loudness'}), {code: 'ABX_ALIGNMENT'});
  const startedFloat = await abxService.start({
    maxOffsetFrames: 0,
    a: segComplexF32,
    b: segComplexF32b,
    range: {startFrame: 0, endFrame: 44100},
    trials: 2,
    levelMatch: 'equal-loudness'
  });
  assert.equal(startedFloat.status, 'active');
  const cancelledFloat = await abxService.cancel(startedFloat.sessionId);
  assert.equal(cancelledFloat.released, true);
});
