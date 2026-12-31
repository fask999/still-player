// Pure CLI policy & adapter acceptance harness for STILL v1.6.
// Never spawns Electron windows or touches physical audio hardware.

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const {stillInputs} = require('../installer/gstreamer-source.json');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const {RECOVERY_READ_CHANNELS, invokeSafely} = require('../src/main/ipc-handlers');
const {resolvePcmPolicy} = require('../src/main/hifi-pcm-policy');
const {
  supportsPcmProcessing,
  classifyAudioFormatCapability,
  expectedLinearGainApplied,
  buildSignalPathEvidence,
  createBoundaryHealthRing
} = require('../src/main/pcm-route-capability');
const {planCheckpointStride, checkSerializedCheckpointBudget} = require('../src/main/filter-checkpoint-budget');
const {buildPausedRecoveryOptions, validateRecoverPausedPayload} = require('../src/main/resume-recovery');
const {designBiquadCoeffs, maxAllowedFrequency} = require('../src/main/peq-math');
const {parseAutoEqText} = require('../src/main/peq-import');
const {deriveCueSampleRange} = require('../src/main/gstreamer-cue');
const {bookmarkStart, legacyRangeHash, MAX_CONTEXT_BYTES, MAX_BOOKMARK_BYTES} = require('../src/main/resume-bookmark');
const {resolveWorkUnit, buildBookmarkListeningContext} = require('../src/main/listening-unit');
const {createPlaybackBoundary} = require('../src/main/playback-boundary');
const {continuousSrcCueEnabled, buildContinuityPreview} = require('../src/main/continuity-planner');
const {createHifiBatchService} = require('../src/main/hifi-batch');
const {extractReplayGainTags, filterAlbumOnlyReplayGain} = require('../src/main/replaygain-tags');
const {buildEditionComparison} = require('../src/main/edition-comparison');
const {createPcmEventDetector} = require('../src/main/pcm-event-detector');
const {snapshot: reportSnapshot} = require('../src/main/hifi-report');
const {formatJournalMarkdown} = require('../src/main/journal-store');

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push({name, status: 'PASS'});
}

await check('1. Native C/H source manifest unchanged & verified', () => {
  for (const item of stillInputs) {
    const bytes = fs.readFileSync(path.join(root, item.path));
    assert.equal(bytes.length, item.size, `size mismatch: ${item.path}`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256, `sha256 mismatch: ${item.path}`);
  }
});

await check('2. IPC channel counts strictly within v1.6 signed budget (preload 92, union 96, smoke 23, recovery 24)', () => {
  const preload = fs.readFileSync(path.join(root, 'src/main/preload.js'), 'utf8');
  const general = [...preload.split('const channels = new Set([')[1].split(']);')[0].matchAll(/'([^']+)'/gu)].map(m => m[1]);
  assert.equal(new Set(general).size, 92);
  assert.equal(new Set([...general, 'library:importDropped', 'app:window', 'playlist:setTracks', 'playlist:removeTracks']).size, 96);
  assert.equal(SMOKE_READ_CHANNELS.size, 23);
  assert.equal(RECOVERY_READ_CHANNELS.size, 24);
  assert.equal(SMOKE_READ_CHANNELS.has('library:continuityPreview'), true);
  assert.equal(SMOKE_READ_CHANNELS.has('hifi:batchState'), true);
  assert.equal(SMOKE_READ_CHANNELS.has('player:recoverPaused'), false);
  assert.equal(SMOKE_READ_CHANNELS.has('hifi:batchStart'), false);
  assert.equal(SMOKE_READ_CHANNELS.has('hifi:batchCancel'), false);
});

await check('3. Capability matrix, real resolvePcmPolicy totalGain alignment, 4-layer evidence & 32-entry boundary ring', () => {
  assert.equal(supportsPcmProcessing({id: 'wasapi:dx5', mode: 'wasapi-exclusive'}), true);
  assert.equal(supportsPcmProcessing({id: 'alsa:deadbeef', mode: 'alsa-hw'}), false);
  assert.equal(classifyAudioFormatCapability('track.aiff').unsupportedReason, 'format-not-analyzable');
  assert.equal(expectedLinearGainApplied({loudness: {status: 'planned', gain: 1}}), false);
  const filteredPlan = resolvePcmPolicy({
    preferences: {version: 1, loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}, rateRules: []},
    deviceId: 'wasapi:dx5',
    endpoint: {id: 'wasapi:dx5', mode: 'wasapi-exclusive', supportedRates: [48000]},
    sourceRate: 48000,
    channels: 2,
    filters: {deemphasis: 'none', peq: {preampDb: -6, bands: [{type: 'PK', fc: 1000, gainDb: 0, q: 1}]}},
    measurement: {
      cacheDomain: 'filtered-pcm-v2', scope: 'track', silent: false,
      effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14
    }
  });
  assert.equal(expectedLinearGainApplied(filteredPlan), true);
  assert.equal(buildSignalPathEvidence({planned: filteredPlan}).hardwareMeasured, false);
  const ring = createBoundaryHealthRing();
  for (let i = 0; i < 40; i++) ring.record({kind: 'open', toToken: i + 1, releaseEvidence: 'native-output-released'});
  assert.equal(ring.list().length, 32);
  assert.equal(ring.list()[31].releaseEvidence, 'native-output-released');
});

await check('4. Checkpoint budget adapts below 7200 pts / 2 MiB and clone-safe paused recovery enforces whitelist', async () => {
  const plan = planCheckpointStride({
    sourceRate: 44100, totalFrames: 44100 * 7200, channels: 2,
    filter: {peqSpec: 'PK,1000,1,1;'.repeat(10).slice(0, -1)}
  });
  assert.equal(plan.supported, true);
  assert.ok(plan.strideSeconds >= 2);
  assert.ok(plan.estimatedCount <= 7200);
  assert.ok(plan.estimatedBytes <= 2 * 1024 * 1024);
  assert.equal(checkSerializedCheckpointBudget({checkpoints: Array.from({length: 1500}, (_, i) => ({frame: i, stateBase64: 'A'.repeat(2048)}))}).ok, false);
  const opts = buildPausedRecoveryOptions({pcmPolicy: {rate: {sourceRate: 44100, quality: 10}}, supportedRates: [44100, 96000]});
  assert.equal(opts.length, 4);
  assert.deepEqual(validateRecoverPausedPayload({action: 'resume-same-rate', holdGeneration: 2}), {action: 'resume-same-rate', holdGeneration: 2});
  const envelope = structuredClone(await invokeSafely(async () => {
    throw Object.assign(new Error('reopen'), {code: 'PCM_SEEK_REOPEN_REQUIRED', holdGeneration: 2, generation: 5, recoveryOptions: opts});
  }, {}));
  assert.equal(envelope.holdGeneration, 2);
  assert.equal(envelope.generation, 5);
  assert.equal(envelope.recoveryOptions.length, 4);
});

await check('5. PEQ RBJ explicit-Q analytical reference equality <= 1e-12 & 0.45*fs frequency guard', () => {
  assert.equal(maxAllowedFrequency(44100), 19845);
  // Independent analytical RBJ LS formula at fs=48000, fc=300, gain=+5 dB, Q=0.6473
  const fs = 48000, fc = 300, gainDb = 5, q = 0.6473;
  const A = Math.pow(10, gainDb / 40);
  const w0 = 2 * Math.PI * fc / fs;
  const cw = Math.cos(w0), sw = Math.sin(w0);
  const alpha = sw / (2 * q);
  const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
  const a0 = (A + 1) + (A - 1) * cw + twoSqrtAAlpha;
  const ref = {
    b0: (A * ((A + 1) - (A - 1) * cw + twoSqrtAAlpha)) / a0,
    b1: (2 * A * ((A - 1) - (A + 1) * cw)) / a0,
    b2: (A * ((A + 1) - (A - 1) * cw - twoSqrtAAlpha)) / a0,
    a1: (-2 * ((A - 1) + (A + 1) * cw)) / a0,
    a2: ((A + 1) + (A - 1) * cw - twoSqrtAAlpha) / a0
  };
  const actual = designBiquadCoeffs({type: 'LSC', fc, gainDb, q}, fs);
  for (const k of ['b0', 'b1', 'b2', 'a1', 'a2']) {
    assert.ok(Math.abs(actual[k] - ref[k]) <= 1e-12, `RBJ mismatch on ${k}`);
  }
  assert.throws(() => parseAutoEqText('Preamp: -1 dB\nFilter 1: ON LSC 10.8 dB Fc 300 Hz Gain 5 dB\n'), {code: 'ERR_PEQ_IMPORT'});
});

await check('6. CUE exact sampleRange bounds, v1 legacy rangeHash compat, v2 96KiB/128KiB work bounds & continuity gate OFF', () => {
  assert.deepEqual(deriveCueSampleRange({startFrame: 0, stopFrame: 75, sampleRate: 44100, totalFrames: 44100}), {startSample: 0, stopSample: 44100, sampleRate: 44100});
  assert.equal(deriveCueSampleRange({startFrame: 0, stopFrame: 150, sampleRate: 44100, totalFrames: 44100}), null);
  assert.equal(deriveCueSampleRange({startFrame: 1, stopFrame: 2, sampleRate: 32000}), null);
  assert.equal(continuousSrcCueEnabled({}), false);

  const track = {id: 't1', assetId: 'a1', subsong: 1, title: 'M1', artist: 'A', album: 'B', editionKey: 'e1', work: 'Sym 7', workComposer: 'Beethoven', duration: 60, path: '/disc.cue'};
  const seg = {path: '/disc.flac', startNs: 0, stopNs: 60_000_000_000, witness: '1:2:3:4:5'};
  Object.defineProperty(seg, 'sampleRange', {value: {startSample: 0, stopSample: 44100 * 60, sampleRate: 44100}, enumerable: false});
  Object.defineProperty(seg, 'sampleRangeOrigin', {value: 'text-cue', enumerable: false});
  const idHash = createHash('sha256').update(JSON.stringify([track.id, track.subsong, seg.path, seg.witness])).digest('hex');
  const v1Row = {version: 1, revision: 1, savedAt: Date.now(), trackId: track.id, subsong: 1, title: 'M1', artist: 'A', album: 'B',
    positionMs: 1000, durationMs: 60000, identityHash: idHash, rangeHash: legacyRangeHash(seg), reason: 'pause'};
  assert.equal(bookmarkStart(v1Row, track, seg), 1_000_000_000);

  const unit = resolveWorkUnit([track, {...track, id: 't2', subsong: 2}], 0);
  const ctx = buildBookmarkListeningContext(unit, {currentIndex: 0, endMode: 'work'});
  assert.ok(Buffer.byteLength(JSON.stringify(ctx), 'utf8') <= MAX_CONTEXT_BYTES);
  assert.ok(MAX_CONTEXT_BYTES < MAX_BOOKMARK_BYTES);
  const boundary = createPlaybackBoundary();
  const entries = [{track}];
  assert.equal(boundary.prepare('work', {entry: entries[0], index: 0, playlist: {entries}, proof: 'p'}, 0).mode, 'work');
  const preview = buildContinuityPreview({tracks: [track, {...track, id: 't3', subsong: 3}], continuousSrcEnabled: false});
  assert.equal(preview.readOnly, true);
  assert.equal(preview.boundaries[0].reason, 'NON_CONTIGUOUS_CUE');
});

await check('7. Exclusive-yielding batch queue & read-only ReplayGain/R128 bounds', async () => {
  const rg = extractReplayGainTags({
    common: {replaygain_track_gain: {dB: -7.25}, replaygain_track_peak: {ratio: 0.98}},
    native: {vorbis: [{id: 'R128_TRACK_GAIN', value: '-512'}]}
  });
  assert.equal(rg.readOnlyReference, true);
  assert.equal(rg.trackGainDb, -7.25);
  assert.equal(rg.r128TrackGainDb, -2);

  let exclusive = false;
  const persisted = [];
  const batch = createHifiBatchService({
    library: {
      list: () => ({tracks: [{id: 't1', path: '/a.flac', subsong: 0, valid: true, supported: true}]}),
      resolveGStreamerLocation: async loc => ({path: loc.path, startNs: 0, stopNs: -1, witness: 'w:1'})
    },
    analysis: {
      analyze: async (_seg, opts) => { persisted.push(opts.persistTrackIds); return {ok: true}; }
    },
    isExclusiveActive: () => exclusive
  });
  exclusive = true;
  const queued = batch.start();
  assert.equal(queued.status, 'yielded');
  assert.ok(queued.jobId);
  assert.equal(queued.total, 1);
  assert.equal(queued.remaining, 1);
  exclusive = false;
  assert.equal(batch.resumeIfIdle(), true);
  await batch.waitForIdle();
  assert.equal(batch.state().status, 'completed');
  assert.deepEqual(persisted, [['t1']]);
  await batch.close();
});

await check('8. v1.6 expansion: renderer wiring, CUE album-only RG, dual-edition comparison, PCM events, compare report & journal snapshot', () => {
  const drawerSrc = fs.readFileSync(path.join(root, 'src/renderer/drawer.js'), 'utf8');
  const featuresSrc = fs.readFileSync(path.join(root, 'src/renderer/features.js'), 'utf8');
  const labSrc = fs.readFileSync(path.join(root, 'src/renderer/hifi-lab.js'), 'utf8');
  const paletteSrc = fs.readFileSync(path.join(root, 'src/renderer/command-palette.js'), 'utf8');
  assert.ok(drawerSrc.includes('signalEvidence') && drawerSrc.includes('boundaryHealth') && drawerSrc.includes('checkpointBudgetReason'));
  assert.ok(featuresSrc.includes('hifi:batchState') && featuresSrc.includes('hifi:batchCancel') && featuresSrc.includes('edition-comparison'));
  assert.ok(labSrc.includes('hifi:batchState') && labSrc.includes('hifi:batchCancel') && labSrc.includes('includeEvents') && labSrc.includes('diffTimeline'));
  assert.ok(paletteSrc.includes('canArmWork') && paletteSrc.includes('cmd:batch-state'));

  const rgFull = extractReplayGainTags({common: {replaygain_track_gain: {dB: -3}, replaygain_album_gain: {dB: -7}}});
  const rgAlbum = filterAlbumOnlyReplayGain(rgFull);
  assert.equal(rgAlbum.trackGainDb, null);
  assert.equal(rgAlbum.albumGainDb, -7);

  const cmpEd = buildEditionComparison({
    leftEditionKey: 'e1', rightEditionKey: 'e2',
    leftTracks: [{id: 'a', discNumber: 1, trackNumber: 1, title: 'T1'}],
    rightTracks: [{id: 'b', discNumber: 1, trackNumber: 1, title: 'T1'}],
    trackMetricsById: {
      a: {lufs: -18, truePeak: -1, drScore: 12, plr: 17, clippedSamples: 0, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false},
      b: {lufs: -10, truePeak: 0.3, drScore: 7, plr: 10.3, clippedSamples: 4, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false}
    }
  });
  assert.equal(cmpEd.pairing.matchedCount, 1);
  assert.equal(cmpEd.right.albumIntegratedLufs, null);

  const det = createPcmEventDetector({sampleRate: 44100, channels: 1});
  det.recordSample(10, 0, {amplitude: 1.1, isRail: true, isOverFullScale: true});
  const ev = det.finish(100);
  assert.equal(ev.items.length, 1);
  assert.equal(ev.items[0].kind, 'over-full-scale');

  const cmpRep = reportSnapshot('compare', {status: 'different', offsetFrames: 0, overlapFrames: 1000, differingFrames: 2, peakDifference: 0.01, rmsDifference: 0.001}, 'A vs B', ['A', 'B']);
  assert.equal(cmpRep.kind, 'compare');

  const md = formatJournalMarkdown([{entryId: 'e1', titleSnapshot: 'T', body: 'B', playbackSnapshot: {deviceDisplayName: 'DAC', sampleRate: 44100}}]);
  assert.ok(md.includes('playbackSnapshot'));
});

console.log(JSON.stringify({
  suite: 'still-v1.6-cli-acceptance',
  hardwareVerified: false,
  note: 'Policy, adapter and manifest verification only; physical USB DAC and native C compilation remain unverified in this environment.',
  passed: checks.length,
  checks
}, null, 2));
