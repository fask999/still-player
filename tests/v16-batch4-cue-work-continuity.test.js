'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {parseCue, cueTracks} = require('../src/main/cue-import');
const {deriveCueSampleRange} = require('../src/main/gstreamer-cue');
const {createResumeBookmark, bookmarkStart, legacyRangeHash, MAX_CONTEXT_BYTES} = require('../src/main/resume-bookmark');
const {resolveWorkUnit, buildBookmarkListeningContext} = require('../src/main/listening-unit');
const {createPlaybackBoundary} = require('../src/main/playback-boundary');
const {
  SCAN_MAX_FRAMES,
  continuousSrcCueEnabled,
  classifyBoundary,
  buildContinuityPreview,
  createContinuousPeakEvidenceResolver
} = require('../src/main/continuity-planner');

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('cue-import preserves CD frames and deriveCueSampleRange enforces exact (rate * frame) % 75 === 0', () => {
  const cueText = [
    'TITLE "Album"',
    'FILE "disc.flac" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "One"',
    '    INDEX 01 00:00:00',
    '  TRACK 02 AUDIO',
    '    TITLE "Two"',
    '    INDEX 01 01:00:00'
  ].join('\n');
  const parsed = parseCue(cueText);
  const tracks = cueTracks(parsed, ref => path.join('/music', ref));
  assert.equal(tracks[0].startFrame, 0);
  assert.equal(tracks[0].stopFrame, 4500);
  assert.equal(tracks[1].startFrame, 4500);
  assert.equal(tracks[1].stopFrame, null);

  // 44.1 kHz: 588 samples per CD frame -> exact
  const r1 = deriveCueSampleRange({
    startFrame: tracks[0].startFrame, stopFrame: tracks[0].stopFrame,
    startNs: tracks[0].startNs, stopNs: tracks[0].stopNs, sampleRate: 44100
  });
  assert.deepEqual(r1, {startSample: 0, stopSample: 4500 * 588, sampleRate: 44100});

  // 48 kHz: 640 samples per CD frame -> exact
  const r48 = deriveCueSampleRange({
    startFrame: tracks[0].startFrame, stopFrame: tracks[0].stopFrame,
    startNs: tracks[0].startNs, stopNs: tracks[0].stopNs, sampleRate: 48000
  });
  assert.deepEqual(r48, {startSample: 0, stopSample: 4500 * 640, sampleRate: 48000});

  // Last track requires totalFrames
  assert.equal(deriveCueSampleRange({startFrame: 4500, stopFrame: null, startNs: tracks[1].startNs, stopNs: -1, sampleRate: 44100}), null);
  const rLast = deriveCueSampleRange({
    startFrame: 4500, stopFrame: null, startNs: tracks[1].startNs, stopNs: -1, sampleRate: 44100, totalFrames: 9000 * 588
  });
  assert.deepEqual(rLast, {startSample: 4500 * 588, stopSample: 9000 * 588, sampleRate: 44100});

  // Non-divisible sample rate (e.g., 32000 Hz at frame 1: 32000 % 75 !== 0) rejected
  assert.equal(deriveCueSampleRange({startFrame: 1, stopFrame: 2, sampleRate: 32000}), null);
});

test('resume-bookmark supports v2 work context, degrades safely on mismatch, and self-heals text-cue legacy rangeHash', async t => {
  const dir = await tempDir(t, 'still-v16-bm-');
  const track1 = {id: 't1', assetId: 'ast1_1', subsong: 1, title: 'Mvt I', artist: 'A', album: 'Sym', editionKey: 'ed1', work: 'Sym 7', workComposer: 'Beethoven', duration: 60, path: '/disc.cue'};
  const track2 = {id: 't2', assetId: 'ast1_2', subsong: 2, title: 'Mvt II', artist: 'A', album: 'Sym', editionKey: 'ed1', work: 'Sym 7', workComposer: 'Beethoven', duration: 60, path: '/disc.cue'};
  const segOld = {path: '/disc.flac', startNs: 0, stopNs: 60_000_000_000, witness: '1:2:3:4:5'};
  const segUpgraded = {path: '/disc.flac', startNs: 0, stopNs: 60_000_000_000, witness: '1:2:3:4:5'};
  Object.defineProperty(segUpgraded, 'sampleRange', {value: {startSample: 0, stopSample: 44100 * 60, sampleRate: 44100}, enumerable: false});
  Object.defineProperty(segUpgraded, 'sampleRangeOrigin', {value: 'text-cue', enumerable: false});

  // Legacy v1 bookmark saved before sampleRange derivation must still verify on upgraded text-cue segment
  const bm1 = createResumeBookmark({dataDir: dir, persistUIState: true});
  await bm1.observe({source: 'local', state: 'paused', track: track1, segment: segOld, position: 15, duration: 60}, 'pause');
  await bm1.drain();
  const diskV1 = JSON.parse(await fsp.readFile(path.join(dir, 'resume-bookmark.json'), 'utf8'));
  assert.equal(diskV1.version, 1);
  assert.equal(diskV1.rangeHash, legacyRangeHash(segUpgraded));
  assert.equal(bookmarkStart(diskV1, track1, segUpgraded), 15_000_000_000);

  // Binary CUE (not text-cue) must NOT accept legacy hash mismatch
  const segBinary = {path: '/disc.flac', startNs: 0, stopNs: 60_000_000_000, witness: '1:2:3:4:5'};
  Object.defineProperty(segBinary, 'sampleRange', {value: {startSample: 0, stopSample: 44100 * 60, sampleRate: 44100}, enumerable: false});
  Object.defineProperty(segBinary, 'sampleRangeOrigin', {value: 'binary-cuesheet', enumerable: false});
  assert.throws(() => bookmarkStart(diskV1, track1, segBinary), {code: 'STILL_BOOKMARK_CHANGED'});

  // v2 work context save & resolve across restart
  const unit = resolveWorkUnit([track1, track2], 0);
  const ctx = buildBookmarkListeningContext(unit, {currentIndex: 0, endMode: 'work'});
  assert.ok(Buffer.byteLength(JSON.stringify(ctx), 'utf8') <= MAX_CONTEXT_BYTES);
  await bm1.observe({source: 'local', state: 'paused', track: track1, segment: segUpgraded, position: 20, duration: 60, listeningContext: ctx}, 'pause');
  await bm1.drain();

  const bm2 = createResumeBookmark({dataDir: dir, persistUIState: true});
  const libOk = {
    getTrack: async id => (id === 't1' ? track1 : id === 't2' ? track2 : null),
    resolveGStreamerLocation: async () => segUpgraded
  };
  const resolved = await bm2.resolve(libOk);
  assert.equal(resolved.row.version, 2);
  assert.equal(resolved.listeningContext.work, 'Sym 7');
  assert.equal(resolved.listeningContext.tracks.length, 2);
  assert.equal(resolved.contextDegraded, false);

  // If track2 vanishes, context degrades cleanly to single-track resume
  const libMissingMember = {
    getTrack: async id => (id === 't1' ? track1 : null),
    resolveGStreamerLocation: async () => segUpgraded
  };
  const degraded = await bm2.resolve(libMissingMember);
  assert.equal(degraded.listeningContext, null);
  assert.equal(degraded.contextDegraded, true);
});

test('playback-boundary supports work endLatch with edition isolation and order>=2 reset', () => {
  const boundary = createPlaybackBoundary();
  const t1 = {id: 'a', editionKey: 'ed1', work: 'Sym 7', workComposer: 'Beethoven'};
  const t2 = {id: 'b', editionKey: 'ed1', work: 'Sym 7', workComposer: 'Beethoven'};
  const t3 = {id: 'c', editionKey: 'ed2', work: 'Sym 7', workComposer: 'Beethoven'};
  const entries = [{track: t1}, {track: t2}, {track: t3}];
  const playlist = {id: 'p1', entries};
  const load0 = {entry: entries[0], index: 0, playlist, proof: 'proof-1'};
  const load1 = {entry: entries[1], index: 1, playlist, proof: 'proof-2'};
  const load2 = {entry: entries[2], index: 2, playlist, proof: 'proof-3'};

  const plan = boundary.prepare('work', load0, 0);
  boundary.arm(plan);
  assert.equal(boundary.terminal(load0), false);
  assert.equal(boundary.terminal(load1), true);
  assert.equal(boundary.allows(load0, load1), true);
  assert.equal(boundary.allows(load1, load2), false);
  assert.equal(boundary.snapshot(load0, 0).mode, 'work');
  assert.equal(boundary.snapshot(load0, 0).canArmWork, true);

  boundary.orderChanged(3);
  assert.equal(boundary.snapshot(load0, 3).mode, 'off');
  assert.equal(boundary.snapshot(load0, 3).canArmWork, false);
});

test('continuity-planner precheck is read-only and continuous SRC resolver is gated OFF by default', async () => {
  assert.equal(continuousSrcCueEnabled({}), false);
  assert.equal(continuousSrcCueEnabled({STILL_CONTINUOUS_SRC_CUE: '0'}), false);
  assert.equal(continuousSrcCueEnabled({STILL_CONTINUOUS_SRC_CUE: '1'}), true);

  const dac = {id: 'wasapi:dx5', mode: 'wasapi-exclusive'};
  const tracks = [
    {id: '1', title: 'T1', path: '/a.cue', subsong: 1, duration: 120, editionKey: 'ed1', sampleRate: 44100, channels: 2},
    {id: '2', title: 'T2', path: '/a.cue', subsong: 2, duration: 180, editionKey: 'ed1', sampleRate: 44100, channels: 2},
    {id: '3', title: 'T3', path: '/a.cue', subsong: 3, duration: 90, editionKey: 'ed1', sampleRate: 44100, channels: 2,
      preEmphasis: {override: 'apply', overrideStale: false}}
  ];
  const preview = buildContinuityPreview({
    tracks, output: dac, negotiated: {contiguousCue: true, gapless: true},
    pcmPreferences: {rateRules: [{deviceId: dac.id, sourceRate: 44100, mode: 'fixed', targetRate: 96000}], loudness: {mode: 'album'}},
    deemphasisPolicy: 'confirmed-apply', continuousSrcEnabled: false
  });
  assert.equal(preview.readOnly, true);
  assert.equal(preview.hardwareMeasured, false);
  assert.equal(preview.totalDurationSec, 390);
  assert.equal(preview.boundaries[0].status, 'requires-reopen');
  assert.equal(preview.boundaries[0].reason, 'CONTINUOUS_SRC_GATE_DISABLED');
  assert.equal(preview.boundaries[1].reason, 'FILTER_TOPOLOGY_CHANGED');

  const direct = classifyBoundary({from: tracks[0], to: tracks[1], output: dac, negotiated: {contiguousCue: true},
    pcmPreferences: {rateRules: [{deviceId: dac.id, sourceRate: 44100, mode: 'fixed', targetRate: 96000}], loudness: {mode: 'album'}},
    continuousSrcEnabled: true});
  assert.equal(direct.status, 'needs-measurement');

  let analyzeCalls = 0;
  const gatedOff = createContinuousPeakEvidenceResolver({
    analysis: {analyze: async () => { analyzeCalls++; return {truePeakDbtp: -1.5}; }},
    env: {}
  });
  const segA = {path: '/a.flac', uri: 'file:///a.flac', witness: '1:2:3:4:5', startNs: 0, stopNs: 60_000_000_000};
  const segB = {path: '/a.flac', uri: 'file:///a.flac', witness: '1:2:3:4:5', startNs: 60_000_000_000, stopNs: 120_000_000_000};
  Object.defineProperty(segA, 'sampleRange', {value: {startSample: 0, stopSample: 44100 * 60, sampleRate: 44100}, enumerable: false});
  Object.defineProperty(segB, 'sampleRange', {value: {startSample: 44100 * 60, stopSample: 44100 * 120, sampleRate: 44100}, enumerable: false});
  const pcmPolicy = {
    active: true, hasFilter: false,
    rate: {sourceRate: 44100, targetRate: 96000, quality: 10},
    loudness: {mode: 'album', status: 'planned', inputTruePeakDbtp: -1.0}
  };
  assert.equal(await gatedOff({segments: [segA, segB], pcmPolicy, sourceRate: 44100, sourceLayout: ['FL', 'FR']}), null);
  assert.equal(analyzeCalls, 0);

  // When explicitly enabled, verifies span limits (<= 400M frames & <= 7200s) and produces verified whole-span evidence
  const gatedOn = createContinuousPeakEvidenceResolver({
    analysis: {analyze: async () => { analyzeCalls++; return {truePeakDbtp: -1.5}; }},
    env: {STILL_CONTINUOUS_SRC_CUE: '1'}
  });
  const ev = await gatedOn({segments: [segA, segB], pcmPolicy, sourceRate: 44100, sourceLayout: ['FL', 'FR']});
  assert.equal(analyzeCalls, 1);
  assert.equal(ev.verified, true);
  assert.equal(ev.kind, 'whole-span');

  // Exceeding 400M output frames fails closed without calling analysis
  const segLong = {path: '/a.flac', uri: 'file:///a.flac', witness: '1:2:3:4:5', startNs: 60_000_000_000, stopNs: Math.ceil((SCAN_MAX_FRAMES / 96000 + 10) * 1e9)};
  Object.defineProperty(segLong, 'sampleRange', {value: {startSample: 44100 * 60, stopSample: 44100 * 5000, sampleRate: 44100}, enumerable: false});
  assert.equal(await gatedOn({segments: [segA, segLong], pcmPolicy, sourceRate: 44100, sourceLayout: ['FL', 'FR']}), null);
  assert.equal(analyzeCalls, 1);
});
