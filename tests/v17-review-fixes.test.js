'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {evaluateSignalVerdict} = require('../src/main/signal-verdict');
const {createDiagnosticsService} = require('../src/main/diagnostics');
const {createHandlers} = require('../src/main/ipc-handlers');
const {createJournalAnchorRegistry} = require('../src/main/journal-anchor-registry');
const {createHifiBatchService} = require('../src/main/hifi-batch');
const {buildEditionComparison} = require('../src/main/edition-comparison');
const {createLyricsService} = require('../src/main/lyrics');
const {createPeqPresets} = require('../src/main/peq-presets');
const {FILTER_CURVE_ID} = require('../src/main/hifi-pcm-policy');
const {createPlaybackBoundary} = require('../src/main/playback-boundary');
const {classifyBoundary} = require('../src/main/continuity-planner');

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const closers = [];
  t.after(async () => {
    for (const fn of closers.reverse()) {
      try { await fn(); } catch {}
    }
    await fsp.rm(dir, {recursive: true, force: true}).catch(() => {});
  });
  return {dir, close: fn => closers.push(fn)};
}

test('Review P1-1: cancelling sleep-timer does NOT abort an independently joined EOS end-latch release', async () => {
  let stopCalls = 0;
  let releaseCalls = 0;
  const gate = Promise.withResolvers();
  let stopped = false;
  const coord = createPlaybackCoordinator({
    engines: {
      local: {
        getState: async () => ({
          available: true, state: stopped ? 'stopped' : 'playing', source: 'local', lastSource: 'local',
          stale: false, controlUncertain: false,
          position: 10, duration: 100, currentTrackId: 't1', volume: 1
        }),
        play: async () => ({available: true, state: 'playing', source: 'local', currentTrackId: 't1'}),
        stop: async () => { stopCalls++; await gate.promise; stopped = true; },
        releaseOutput: async () => { releaseCalls++; return {released: true, evidence: {releasedAt: Date.now()}}; }
      }
    }
  });
  await coord.play({trackIds: ['t1'], startIndex: 0});
  await coord.getState();
  const gen = coord.currentGeneration();

  const timerAc = new AbortController();
  const timerPromise = coord.stopAndReleaseForCurrentSource({
    source: 'local', generation: gen, signal: timerAc.signal, isCurrent: () => !timerAc.signal.aborted, origin: 'sleep-timer'
  });
  const eosPromise = coord.stopAndReleaseForCurrentSource({
    source: 'local', generation: gen, isCurrent: () => true, origin: 'end-latch'
  });

  // Cancel the sleep timer while EOS still requires release
  timerAc.abort();
  gate.resolve();

  await assert.rejects(timerPromise, {code: 'STILL_CANCELLED'});
  const eosResult = await eosPromise;
  assert.equal(eosResult.released, true);
  assert.equal(stopCalls, 1);
  assert.equal(releaseCalls, 1);
});

test('Review P1-2 & P1-5 & P2-13: signal-verdict fails closed on missing validFrames/token/epoch/DSD submissions and diagnostics projects redacted verdict', async t => {
  const pcm = {format: 'S16LE', sampleRate: 44100, bitsPerSample: 16, containerBits: 16, channels: 2};
  // Missing validFrames -> unknown
  const noFrames = evaluateSignalVerdict({
    state: 'playing', output: {mode: 'wasapi-exclusive'},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', token: 1, epoch: 1, precisionLoss: 'none', source: pcm, hardware: pcm,
      submission: {gainFirst: 1, gainLast: 1, gainRamp: false, silent: false, tpdfSamples: '0'}
    }
  });
  assert.equal(noFrames.integrity, 'unknown');
  assert.ok(noFrames.reasonCodes.includes('NO_SUBMITTED_FRAMES'));

  // Zero validFrames -> unknown
  const zeroFrames = evaluateSignalVerdict({
    state: 'playing', output: {mode: 'wasapi-exclusive'},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', token: 1, epoch: 1, precisionLoss: 'none', source: pcm, hardware: pcm,
      submission: {validFrames: '0', gainFirst: 1, gainLast: 1, gainRamp: false, silent: false, tpdfSamples: '0'}
    }
  });
  assert.equal(zeroFrames.integrity, 'unknown');

  // Missing token/epoch -> unknown
  const noToken = evaluateSignalVerdict({
    state: 'playing', output: {mode: 'wasapi-exclusive'},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none', source: pcm, hardware: pcm,
      submission: {validFrames: '4096', gainFirst: 1, gainLast: 1, gainRamp: false, silent: false, tpdfSamples: '0'}
    }
  });
  assert.equal(noToken.integrity, 'unknown');

  // Zero-submission DoP -> unknown (fail-closed)
  const emptyDop = evaluateSignalVerdict({
    state: 'playing', output: {mode: 'wasapi-exclusive'},
    dsdTransport: {route: 'dop', released: false, submissions: '0', transportFrames: '0', sourceBitsSubmitted: '0', firstPayload: ''}
  });
  assert.equal(emptyDop.integrity, 'unknown');

  // Positive DoP submission -> verified
  const provenDop = evaluateSignalVerdict({
    state: 'playing', output: {mode: 'wasapi-exclusive'},
    dsdTransport: {route: 'dop', released: false, submissions: '4', transportFrames: '1024', sourceBitsSubmitted: '32768', firstPayload: '05fa1234'}
  });
  assert.equal(provenDop.integrity, 'verified');
  assert.equal(provenDop.bitPerfect, true);

  // Diagnostics projects signalVerdict and redacts ABX
  const {dir, close} = await tempDir(t, 'still-v17-diag-');
  const diagSvc = createDiagnosticsService({
    dataDir: dir,
    getSnapshot: async () => ({
      player: {
        state: 'playing', source: 'local', available: true,
        signalVerdict: {integrity: 'verified', transport: 'pcm', bitPerfect: true, evidenceLevel: 'submitted', reasonCodes: [], hardwareMeasured: false}
      },
      sources: {},
      settings: {}
    })
  });
  close(() => diagSvc.close());
  const exp1 = await diagSvc.exportSnapshot();
  const snap1 = JSON.parse(await fsp.readFile(exp1.filePath, 'utf8'));
  assert.equal(snap1.snapshot.player.signalVerdict.integrity, 'verified');
  assert.equal(snap1.snapshot.player.signalVerdict.hardwareMeasured, false);

  const diagAbxSvc = createDiagnosticsService({
    dataDir: dir,
    getSnapshot: async () => ({
      player: {
        state: 'playing', source: 'local', available: true,
        signalVerdict: {integrity: 'verified', transport: 'pcm', bitPerfect: true, evidenceLevel: 'submitted', reasonCodes: ['ABX_ACTIVE'], hardwareMeasured: false}
      },
      sources: {},
      settings: {}
    })
  });
  close(() => diagAbxSvc.close());
  const exp2 = await diagAbxSvc.exportSnapshot();
  const snap2 = JSON.parse(await fsp.readFile(exp2.filePath, 'utf8'));
  assert.equal(snap2.snapshot.player.signalVerdict.integrity, 'unknown');
  assert.equal(snap2.snapshot.player.signalVerdict.bitPerfect, null);
});

test('Review P0-2 & P0-3: simulateDsp uses canonical wire peqSpec/FILTER_CURVE_ID, sets fresh+skipFilteredCache, and rejects includeStft', async t => {
  const {dir, close} = await tempDir(t, 'still-v17-sim-');
  const store = createPeqPresets({dataDir: dir, persist: true});
  await store.load();
  const preset = await store.savePreset({name: 'Warm', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1.0}]});
  const analyzeCalls = [];
  const track = {id: 't1', path: path.join(dir, 'a.flac'), subsong: 0, title: 'Song', valid: true, supported: true};
  const handlers = createHandlers({
    dataDir: dir,
    library: {
      list: () => ({tracks: [track], revision: 1}),
      getSnapshotState: () => ({revision: 1}),
      getStatus: () => ({readOnly: false}),
      getTrack: () => track,
      resolveGStreamerLocation: async () => ({path: track.path, uri: 'file:///a.flac', witness: 'w1', startNs: 0, stopNs: -1})
    },
    localEngine: {capabilities: () => ({hifiAnalysis: 1}), peqStore: store},
    hifiAnalysis: {
      analyze: async (_seg, opts) => {
        analyzeCalls.push(opts);
        return {
          source: {rate: 44100, channels: 2, layout: ['FL', 'FR']},
          range: {startFrame: 0, endFrame: 44100, frames: 44100},
          integratedLufs: opts?.dsp?.filters ? -16 : -14,
          truePeakDbtp: opts?.dsp?.filters ? -2.0 : -0.5,
          samplePeakDbfs: -0.6,
          drScore: 10,
          spectrum: [0, 1]
        };
      }
    },
    coordinator: {getState: async () => ({available: false, state: 'stopped'}), getEngineState: async () => ({available: false})},
    settings: {get: () => ({})},
    window: () => null
  });
  close(() => handlers.closePlaybackContext());

  // Rejects includeStft + simulateDsp instead of silently dropping includeStft
  await assert.rejects(
    async () => handlers['hifi:analyze']({source: {kind: 'track', id: 't1'}, includeStft: true, simulateDsp: {peqPresetId: preset.id}}),
    /同率滤波仿真/
  );

  // PEQ-only + deemphasis emits real wire format with FILTER_CURVE_ID and peqSpec, plus fresh + skipFilteredCache
  await handlers['hifi:analyze']({source: {kind: 'track', id: 't1'}, simulateDsp: {peqPresetId: preset.id, deemphasis: true}});
  assert.equal(analyzeCalls.length, 2);
  assert.equal(analyzeCalls[0].fresh, true);
  assert.equal(analyzeCalls[0].skipFilteredCache, true);
  assert.equal(analyzeCalls[1].fresh, true);
  assert.equal(analyzeCalls[1].skipFilteredCache, true);
  assert.equal(analyzeCalls[1].dsp.filters.deemphasis, FILTER_CURVE_ID);
  assert.equal(typeof analyzeCalls[1].dsp.filters.peqSpec, 'string');
  assert.notEqual(analyzeCalls[1].dsp.filters.peqSpec, '0');
});

test('Review P1-markRef & P2-pcmEvent: markRef atomic reservation prevents double-consume, restores on DB error, and pcm-event rejects fabricated measurementRef', async t => {
  const registry = createJournalAnchorRegistry();
  const issued = registry.issue({
    senderId: 1, assetId: 'ast1_11111111-1111-4111-8111-111111111111', trackId: 't1',
    sourceKind: 'playhead', positionNs: 10_000_000_000, identityHash: 'a'.repeat(64), rangeHash: 'b'.repeat(64)
  });
  const first = registry.reserve(issued.markRef, {senderId: 1, assetId: 'ast1_11111111-1111-4111-8111-111111111111'});
  assert.ok(first);
  // Concurrent second reservation is rejected
  const second = registry.reserve(issued.markRef, {senderId: 1, assetId: 'ast1_11111111-1111-4111-8111-111111111111'});
  assert.equal(second, null);
  // Release after simulated DB failure allows retry
  registry.release(issued.markRef);
  const retry = registry.reserve(issued.markRef, {senderId: 1, assetId: 'ast1_11111111-1111-4111-8111-111111111111'});
  assert.ok(retry);
  // Commit permanently consumes
  assert.equal(registry.commit(issued.markRef), true);
  assert.equal(registry.reserve(issued.markRef, {senderId: 1, assetId: 'ast1_11111111-1111-4111-8111-111111111111'}), null);

  // Fabricated pcm-event measurementRef is rejected by journal:mark
  const {dir, close} = await tempDir(t, 'still-v17-pcmev-');
  const assetId = 'ast1_11111111-1111-4111-8111-111111111111';
  const track = {id: 't1', assetId, path: path.join(dir, 'a.flac'), subsong: 0, title: 'Song', valid: true, supported: true, sampleRate: 44100, duration: 100};
  const pcm = {format: 'S16LE', sampleRate: 44100, bitsPerSample: 16, containerBits: 16, channels: 2};
  const occ = 'a'.repeat(64);
  const handlers = createHandlers({
    dataDir: dir, persistUIState: true,
    library: {
      list: () => ({tracks: [track], revision: 1}),
      getSnapshotState: () => ({revision: 1}),
      getStatus: () => ({readOnly: false}),
      getTrack: () => track,
      resolveGStreamerLocation: async () => ({path: track.path, uri: 'file:///a.flac', witness: 'w1', startNs: 0, stopNs: -1})
    },
    coordinator: {
      getState: async () => ({
        available: true, state: 'playing', source: 'local', generation: 1, playbackOccurrence: occ,
        position: 10, duration: 100, currentTrackId: 't1', currentTrack: track,
        output: {mode: 'wasapi-exclusive'},
        submittedSignalPath: {mode: 'wasapi-exclusive', token: 1, epoch: 1, precisionLoss: 'none', source: pcm, hardware: pcm,
          submission: {validFrames: '4096', gainFirst: 1, gainLast: 1, gainRamp: false, silent: false, tpdfSamples: '0'}}
      }),
      getEngineState: async () => ({available: true})
    },
    settings: {get: () => ({})},
    window: () => null
  });
  close(() => handlers.closePlaybackContext());
  await assert.rejects(
    handlers['journal:mark']({kind: 'pcm-event', trackId: 't1', generation: 1, playbackOccurrence: occ, measurementRef: 'ref1_00000000-0000-4000-8000-000000000000', eventIndex: 99, positionMs: 7654}, {id: 1}),
    {code: 'ERR_JOURNAL_ANCHOR_UNVERIFIED'}
  );
});

test('Review P1-batch & P1-lyrics & P2-readonly-comparison: batch unmeasured priority + 2000 member cap, lyrics conflict preservation, read-only comparison unavailable', async t => {
  // 1) Batch prioritizes unmeasured tracks before maxItems cap & enforces 2000 member cap in editions mode
  const tracks = [];
  for (let i = 0; i < 60; i++) {
    tracks.push({id: `t${i}`, path: `D:/t${i}.flac`, editionKey: `ed_${Math.floor(i / 2)}`, valid: true, supported: true});
  }
  const analyzedIds = [];
  const batch = createHifiBatchService({
    library: {
      list: () => ({tracks}),
      resolveGStreamerLocation: async ({path: p}) => ({path: p, uri: `file:///${p}`, witness: 'w', startNs: 0, stopNs: -1})
    },
    analysis: {
      analyze: async seg => { analyzedIds.push(seg.path); return {integratedLufs: -14, truePeakDbtp: -1}; },
      analyzeAlbum: async segs => ({integratedLufs: -14, tracks: segs.map(() => ({truePeakDbtp: -1}))})
    }
  });
  const measuredSet = new Set(tracks.slice(0, 50).map(tr => tr.id));
  batch.start({maxItems: 10, measuredTrackIds: measuredSet});
  const deadline = Date.now() + 3000;
  while (batch.state().status === 'running' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 15));
  }
  await batch.close();
  assert.equal(analyzedIds.length, 10);
  assert.ok(analyzedIds.every(p => /t5\d\.flac/.test(p)), 'Unmeasured t50..t59 must be prioritized over measured t0..t49');

  // 2) Edition mode caps cumulative members at 2000 instead of silently truncating receipt
  const bigTracks = [];
  for (let e = 0; e < 21; e++) {
    for (let m = 0; m < 100; m++) {
      bigTracks.push({id: `e${e}_m${m}`, path: `D:/e${e}_${m}.flac`, editionKey: `ed_${e}`, discNumber: 1, trackNumber: m + 1, valid: true, supported: true});
    }
  }
  const bigBatch = createHifiBatchService({
    library: {list: () => ({tracks: bigTracks})},
    analysis: {analyze: async () => ({}), analyzeAlbum: async () => ({})},
    isExclusiveActive: () => true
  });
  const snap = bigBatch.start({granularity: 'editions', maxItems: 50});
  assert.equal(snap.acceptedCount, 20);
  assert.equal(snap.membersTotal, 2000);
  assert.equal(snap.deferredCount, 1);

  // 3) Read-only edition comparison classifies unread members as unavailable (not missing)
  const comp = buildEditionComparison({
    leftEditionKey: 'ed1', rightEditionKey: 'ed2',
    leftTracks: [{id: 't1', editionKey: 'ed1', album: 'A', valid: true, supported: true, duration: 100}],
    rightTracks: [{id: 't2', editionKey: 'ed2', album: 'B', valid: true, supported: true, duration: 100}],
    storageStatus: 'read-only',
    unavailableReason: 'ERR_ANALYSIS_READ_ONLY'
  });
  assert.equal(comp.left.unmeasuredCount, 0);
  assert.equal(comp.left.unavailableCount, 1);
  assert.equal(comp.left.coverageComplete, false);

  // 4) Lyrics relocation preserves source binding/offset when destination already has a binding
  const {dir, close} = await tempDir(t, 'still-v17-lyr-conflict-');
  const lyrics = createLyricsService({
    dataDir: dir,
    getTrack: async id => ({id, title: id, artist: 'A', album: 'B', duration: 120, path: path.join(dir, `${id}.flac`)}),
    getSettings: () => ({lyrics: {onlineEnabled: false, cacheEnabled: true}})
  });
  close(() => lyrics.close());
  const oldLrc = path.join(dir, 'old.lrc');
  const destLrc = path.join(dir, 'dest.lrc');
  await fsp.writeFile(oldLrc, '[00:01.00]Old Lyrics\n', 'utf8');
  await fsp.writeFile(destLrc, '[00:02.00]Dest Lyrics\n', 'utf8');
  await lyrics.importFile({trackId: 'old', path: oldLrc});
  await lyrics.setOffset({trackId: 'old', offsetMs: 250});
  await lyrics.importFile({trackId: 'existing', path: destLrc});
  const mig = await lyrics.migrateRelocatedTracks([{fromId: 'old', toId: 'existing'}]);
  assert.equal(mig.conflicts, 1);
  const oldDoc = await lyrics.resolve({trackId: 'old'});
  assert.equal(oldDoc.lines[0].text, 'Old Lyrics');
  const destDoc = await lyrics.resolve({trackId: 'existing'});
  assert.equal(destDoc.lines[0].text, 'Dest Lyrics');

  // 5) PlaybackBoundary exposes terminalIndex & continuity-planner requires contiguousCue for album-gain CUE
  const boundary = createPlaybackBoundary();
  const entries = [{track: {id: 'a', editionKey: 'ed1'}}, {track: {id: 'b', editionKey: 'ed1'}}, {track: {id: 'a', editionKey: 'ed1'}}];
  const load = {playlist: {entries}, entry: entries[2], index: 2, proof: 'occ-2'};
  const plan = boundary.prepare('track', load, 0);
  boundary.arm(plan);
  assert.equal(boundary.snapshot(load, 0).terminalIndex, 2);

  const cueNoContig = classifyBoundary({
    from: {id: 'c1', path: 'D:/a.cue', subsong: 1, editionKey: 'ed1', sampleRate: 44100, channels: 2, resolvedPath: 'D:/a.flac', resolvedUri: 'file:///D:/a.flac', resolvedWitness: 'w', startNs: 0, stopNs: 10e9, sampleRange: {startSample: 0, stopSample: 441000, sampleRate: 44100}},
    to: {id: 'c2', path: 'D:/a.cue', subsong: 2, editionKey: 'ed1', sampleRate: 44100, channels: 2, resolvedPath: 'D:/a.flac', resolvedUri: 'file:///D:/a.flac', resolvedWitness: 'w', startNs: 10e9, stopNs: 20e9, sampleRange: {startSample: 441000, stopSample: 882000, sampleRate: 44100}},
    output: {id: 'wasapi:dac-1', mode: 'wasapi-exclusive'},
    negotiated: {contiguousCue: false, dspGapless: 1, pcmProcessing: 1},
    pcmPreferences: {loudness: {mode: 'album'}},
    dspGaplessEnabled: true
  });
  assert.equal(cueNoContig.status, 'unknown');
  assert.equal(cueNoContig.reason, 'HELPER_CAPABILITY_UNKNOWN');
});

test('Review P0-1 & P1-6: static guards verify hifi-lab timeline uses row (not unbound result) and features journalReplay uses handlePausedFilterRecovery', () => {
  const labSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'hifi-lab.js'), 'utf8');
  assert.equal(labSrc.includes('result.offsetFrames'), false, 'hifi-lab.js must not reference unbound result.offsetFrames');
  assert.equal(labSrc.includes('row.offsetFrames'), true, 'hifi-lab.js must read row.offsetFrames');

  const featSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'features.js'), 'utf8');
  assert.equal(featSrc.includes('openPausedRecoveryDialog'), false, 'features.js must not call undefined openPausedRecoveryDialog');
  assert.equal(featSrc.includes('handlePausedFilterRecovery(res)'), true, 'features.js must invoke handlePausedFilterRecovery(res)');
});
