'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {evaluateSignalVerdict} = require('../src/main/signal-verdict');
const {provePlaybackSnapshot} = require('../src/main/journal-store');
const {classifyBoundary, buildContinuityPreview} = require('../src/main/continuity-planner');
const {captureEvidenceRevision, verifyEvidenceRevision} = require('../src/main/evidence-revision');
const {createHandlers} = require('../src/main/ipc-handlers');

test('Batch 1a: mayOwnOutput is reclaimed before toggle/resume/peqSave(applyNow) so ABX cannot skip releaseOutput', async () => {
  let releaseCalls = 0;
  let reopenGate = Promise.withResolvers();
  const engine = {
    getState: async () => ({available: true, state: 'stopped', position: 0, duration: 0, volume: 1}),
    cancelPending: () => Promise.resolve(),
    releaseOutput: async () => {
      releaseCalls++;
      return {released: true, evidence: {reason: 'test-release', seq: releaseCalls}};
    },
    toggle: async () => { await reopenGate.promise; },
    peqSave: async () => { await reopenGate.promise; return {saved: true}; }
  };
  const coordinator = createPlaybackCoordinator({engines: {local: engine}});
  // First preview marks output released (mayOwnOutput = false)
  const rel1 = await coordinator.acquirePreview({leaseId: 'lease-1'});
  assert.equal(releaseCalls, 1);
  rel1();

  // Start toggle (which may open exclusive output) and race acquirePreview before toggle finishes
  const togglePromise = coordinator.command('toggle');
  const previewPromise = coordinator.acquirePreview({leaseId: 'lease-2'});
  reopenGate.resolve();
  await togglePromise.catch(() => {});
  const rel2 = await previewPromise;
  assert.equal(releaseCalls, 2, 'ABX acquirePreview must verify releaseOutput after toggle reclaimed mayOwnOutput');
  rel2();

  // Repeat for peqSave({action:'bind-device', applyNow:true})
  reopenGate = Promise.withResolvers();
  const peqPromise = coordinator.peqSave({action: 'bind-device', deviceId: 'dev-1', presetId: 'p1', applyNow: true});
  const previewPromise2 = coordinator.acquirePreview({leaseId: 'lease-3'});
  reopenGate.resolve();
  await peqPromise.catch(() => {});
  const rel3 = await previewPromise2;
  assert.equal(releaseCalls, 3, 'ABX acquirePreview must verify releaseOutput after peqSave(applyNow)');
  rel3();
  await coordinator.close();
});

test('Batch 1a: beginShutdown drains in-flight setEndLatch and abLoop, and racing timedStop shares proof', async () => {
  const latchGate = Promise.withResolvers();
  const abGate = Promise.withResolvers();
  let latchDone = false, abDone = false, releaseCalls = 0;
  const engine = {
    getState: async () => ({available: true, state: 'playing', position: 10, duration: 100, volume: 1}),
    cancelPending: () => Promise.resolve(),
    stop: async () => {},
    releaseOutput: async () => {
      releaseCalls++;
      return {released: true, evidence: {reason: 'stopped', seq: releaseCalls}};
    },
    setEndLatch: async () => { await latchGate.promise; latchDone = true; },
    abLoop: async () => { await abGate.promise; abDone = true; return {phase: 'active'}; }
  };
  const coordinator = createPlaybackCoordinator({engines: {local: engine}});
  const gen = coordinator.currentGeneration();
  const pLatch = coordinator.setEndLatch({generation: gen, mode: 'track'});
  const pAb = coordinator.abLoop({generation: gen, action: 'mark-a'});

  const shut = coordinator.beginShutdown();
  let shutSettled = false;
  shut.settled.then(() => { shutSettled = true; });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(shutSettled, false, 'shutdown must wait for in-flight setEndLatch and abLoop');

  latchGate.resolve();
  abGate.resolve();
  await Promise.allSettled([pLatch, pAb]);
  await shut.settled;
  assert.equal(latchDone, true);
  assert.equal(abDone, true);
  assert.equal(shutSettled, true);

  // Racing sleep-timer & end-latch for the same pre-stop generation share one release proof
  const stopGate = Promise.withResolvers();
  let stopState = 'playing';
  let stopReleaseCalls = 0;
  const engine2 = {
    getState: async () => ({available: true, state: stopState, position: 10, duration: 100, volume: 1}),
    cancelPending: () => Promise.resolve(),
    stop: async () => { await stopGate.promise; stopState = 'stopped'; },
    releaseOutput: async () => {
      stopReleaseCalls++;
      return {released: true, evidence: {reason: 'shared', seq: stopReleaseCalls}};
    }
  };
  const coord2 = createPlaybackCoordinator({engines: {local: engine2}});
  await coord2.getState();
  const g0 = coord2.currentGeneration();
  const r1 = coord2.stopAndReleaseForCurrentSource({source: 'local', generation: g0, origin: 'sleep-timer'});
  const r2 = coord2.stopAndReleaseForCurrentSource({source: 'local', generation: g0, origin: 'end-latch'});
  stopGate.resolve();
  const [res1, res2] = await Promise.all([r1, r2]);
  assert.equal(stopReleaseCalls, 1);
  assert.deepEqual(res1.evidence, res2.evidence);
  await coord2.close();
});

test('Batch 1b: unified signal-verdict three-state truth matches journal-store across unity, attenuated, and unproven states', () => {
  const pcm = {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2, layout: 'interleaved'};
  const assetId = 'ast1_11111111-1111-4111-8111-111111111111';
  const base = {
    available: true,
    state: 'playing',
    source: 'local',
    currentTrack: {id: 't1', assetId},
    output: {name: 'DAC', mode: 'wasapi-exclusive'},
    signalPath: {mode: 'wasapi-exclusive', source: pcm, output: pcm},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', token: 1, epoch: 1, source: pcm, output: pcm, hardware: pcm, precisionLoss: 'none',
      submission: {validFrames: '4096', gainFirst: 1, gainLast: 1, gainRamp: false, silent: false, tpdfSamples: '0', quantization: 'none'}
    },
    pcmPolicy: {loudness: {mode: 'off'}}
  };

  // 1. Unity gain -> verified
  const vUnity = evaluateSignalVerdict(base);
  assert.equal(vUnity.integrity, 'verified');
  assert.equal(vUnity.bitPerfect, true);
  assert.equal(vUnity.hardwareMeasured, false);
  assert.equal(provePlaybackSnapshot(base, {targetKind: 'track', assetIds: [assetId]}).bitPerfect, true);

  // 2. Non-unity gain 0.5 -> modified / false (both verdict and journal)
  const attenuated = {
    ...base,
    submittedSignalPath: {
      ...base.submittedSignalPath,
      submission: {gainFirst: 0.5, gainLast: 0.5, gainRamp: false, silent: false, tpdfSamples: '0', quantization: 'gain'}
    }
  };
  const vAtt = evaluateSignalVerdict(attenuated);
  assert.equal(vAtt.integrity, 'modified');
  assert.equal(vAtt.bitPerfect, false);
  assert.ok(vAtt.reasonCodes.includes('NON_UNITY_GAIN'));
  assert.equal(provePlaybackSnapshot(attenuated, {targetKind: 'track', assetIds: [assetId]}).bitPerfect, false);

  // 3. Missing submission -> unknown / null
  const noSub = {...base, submittedSignalPath: {...base.submittedSignalPath, submission: undefined}};
  const vNoSub = evaluateSignalVerdict(noSub);
  assert.equal(vNoSub.integrity, 'unknown');
  assert.equal(vNoSub.bitPerfect, null);
  assert.ok(vNoSub.reasonCodes.includes('SUBMISSION_EVIDENCE_MISSING'));
  assert.equal(provePlaybackSnapshot(noSub, {targetKind: 'track', assetIds: [assetId]}).bitPerfect, null);

  // 4. ABX active -> unknown / null
  const vAbx = evaluateSignalVerdict({...base, abxActive: true});
  assert.equal(vAbx.integrity, 'unknown');
  assert.equal(vAbx.bitPerfect, null);
  assert.deepEqual(vAbx.reasonCodes, ['ABX_ACTIVE']);

  // 5. Gain ramp + TPDF -> modified / false
  const ramp = {
    ...base,
    submittedSignalPath: {
      ...base.submittedSignalPath,
      submission: {gainFirst: 0.9, gainLast: 1, gainRamp: true, silent: false, tpdfSamples: '128', quantization: 'tpdf'}
    }
  };
  const vRamp = evaluateSignalVerdict(ramp);
  assert.equal(vRamp.integrity, 'modified');
  assert.equal(vRamp.bitPerfect, false);
  assert.ok(vRamp.reasonCodes.includes('GAIN_RAMP'));
  assert.ok(vRamp.reasonCodes.includes('TPDF_DITHER'));
});

test('Batch 1d: continuity-planner 2.0 honors dspGaplessEnabled, occurrence endLatchIndex, INDEX 00 copy, and read-only peek + revision gate', async t => {
  // dspGaplessEnabled = false rejects cue-dsp-album-gain
  const output = {id: 'wasapi:dac-1', mode: 'wasapi-exclusive'};
  const cueA = {
    id: 'c1', path: 'D:/disc.cue', subsong: 1, editionKey: 'ed1', sampleRate: 44100, channels: 2,
    resolvedPath: 'D:/disc.flac', resolvedUri: 'file:///D:/disc.flac', resolvedWitness: 'w1',
    startNs: 0, stopNs: 10_000_000_000, sampleRange: {startSample: 0, stopSample: 441000, sampleRate: 44100}
  };
  const cueB = {
    id: 'c2', path: 'D:/disc.cue', subsong: 2, editionKey: 'ed1', sampleRate: 44100, channels: 2,
    resolvedPath: 'D:/disc.flac', resolvedUri: 'file:///D:/disc.flac', resolvedWitness: 'w1',
    startNs: 10_000_000_000, stopNs: 20_000_000_000, pregapFrames: 150,
    sampleRange: {startSample: 441000, stopSample: 882000, sampleRate: 44100}
  };
  const blocked = classifyBoundary({
    from: cueA, to: cueB, output,
    negotiated: {contiguousCue: true, dspGapless: 1, pcmProcessing: 1},
    pcmPreferences: {loudness: {mode: 'album'}},
    dspGaplessEnabled: false
  });
  assert.equal(blocked.status, 'requires-reopen');
  assert.equal(blocked.reason, 'DSP_GAPLESS_DISABLED');
  assert.equal(blocked.pregapLocation, 'previous-track-tail');
  assert.match(blocked.pregapNotice, /上一轨尾部区间/u);

  // Occurrence-level endLatchIndex on duplicate track A -> B -> A -> C
  const tracks = [
    {id: 'a', path: 'D:/a.flac', sampleRate: 44100, bitsPerSample: 16, channels: 2},
    {id: 'b', path: 'D:/b.flac', sampleRate: 44100, bitsPerSample: 16, channels: 2},
    {id: 'a', path: 'D:/a.flac', sampleRate: 44100, bitsPerSample: 16, channels: 2},
    {id: 'c', path: 'D:/c.flac', sampleRate: 44100, bitsPerSample: 16, channels: 2}
  ];
  const preview = buildContinuityPreview({
    tracks,
    output: {id: 'd', mode: 'default'},
    negotiated: {gapless: true},
    endLatchTrackId: 'a',
    endLatchIndex: 2
  });
  assert.equal(preview.boundaries[0].status, 'eligible', 'first occurrence of A must NOT be blocked when terminal is index 2');
  assert.equal(preview.boundaries[2].status, 'blocked');
  assert.equal(preview.boundaries[2].reason, 'END_LATCH_TERMINAL');

  // IPC handler uses peekContinuityState (zero audioDetails/getState calls) and detects stale revision across await
  let libRev = 10, outRev = 3;
  let audioDetailsCalls = 0, getStateCalls = 0;
  const mockTracks = [
    {id: 't1', path: 'D:/disc.cue', subsong: 1, title: 'T1', sampleRate: 44100, channels: 2, valid: true, supported: true},
    {id: 't2', path: 'D:/disc.cue', subsong: 2, title: 'T2', sampleRate: 44100, channels: 2, valid: false, supported: false}
  ];
  const handlers = createHandlers({
    library: {
      list: () => ({tracks: mockTracks, revision: libRev}),
      getSnapshotState: () => ({revision: libRev}),
      getStatus: () => ({readOnly: false}),
      resolveGStreamerLocation: async ({subsong}) => {
        // Mutate libraryRevision mid-await to test evidence-revision staleness gate
        if (subsong === 2) libRev = 11;
        return {path: 'D:/disc.flac', uri: 'file:///D:/disc.flac', witness: 'w1', startNs: (subsong - 1) * 1000, stopNs: subsong * 1000};
      }
    },
    localEngine: {
      peekContinuityState: () => ({
        selection: output, output, capabilities: {contiguousCue: true, dspGapless: 1, pcmProcessing: 1, dspGaplessEnabled: true},
        pcmPreferences: {loudness: {mode: 'off'}}, deemphasisPolicy: 'detect-only',
        peqActive: false, peq: null, outputRevision: outRev, dspGaplessEnabled: true, endLatch: {mode: 'off'}
      }),
      outputRevision: () => outRev,
      audioDetails: async () => { audioDetailsCalls++; return null; }
    },
    coordinator: {
      getState: async () => { getStateCalls++; return {available: true, state: 'stopped'}; },
      getEngineState: async () => ({available: true})
    },
    settings: {get: () => ({})},
    window: () => null
  });
  t.after(() => handlers.closePlaybackContext());

  const res = await handlers['library:continuityPreview']({trackIds: ['t1', 't2']});
  assert.equal(audioDetailsCalls, 0, 'continuityPreview must not call audioDetails() when peekContinuityState is available');
  assert.equal(getStateCalls, 0, 'continuityPreview must not call playback.getState() when peekContinuityState is available');
  assert.equal(res.evidenceState, 'stale');
  assert.equal(res.retryRequired, true);
  assert.equal(res.boundaries[0].status, 'blocked');
  assert.equal(res.boundaries[0].reason, 'UNPLAYABLE_MEMBER');

  // Direct evidence-revision helper check
  const start = captureEvidenceRevision({libraryRevision: 1, outputRevision: 2});
  assert.equal(verifyEvidenceRevision(start, {libraryRevision: 1, outputRevision: 2}).evidenceState, 'current');
  const diff = verifyEvidenceRevision(start, {libraryRevision: 1, outputRevision: 3});
  assert.equal(diff.evidenceState, 'stale');
  assert.deepEqual(diff.changedFields, ['outputRevision']);
});

test('Batch 1h: native still-hifi-scan.c drain_resampler applies PEQ after SRC at target_rate (topology alignment regression)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../native/gstreamer/still-hifi-scan.c'), 'utf8');
  const drainStart = src.indexOf('drain_resampler(');
  assert.ok(drainStart > 0);
  const drainSlice = src.slice(drainStart, drainStart + 2500);
  assert.match(drainSlice, /GST_AUDIO_INFO_RATE\(&info\)\s*!=\s*\(gint\)\s*scan->target_rate/u);
  assert.match(drainSlice, /still_pcm_filter_process_frame\(scan->peq,\s*scan->peq_count,\s*scan->peq_state/u);
});
