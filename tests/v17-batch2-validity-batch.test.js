'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {classifyMeasurementValidity} = require('../src/main/measurement-validity');
const {validateEditionComparisonInput, buildEditionComparison} = require('../src/main/edition-comparison');
const {createHifiBatchService} = require('../src/main/hifi-batch');
const {RECEIPT_FILENAME} = require('../src/main/hifi-batch-receipt');
const {createHandlers} = require('../src/main/ipc-handlers');

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('Batch 2a: analysis-store reports explicit storageStatus instead of disguising unavailability as 0 measured', async t => {
  const dir = await tempDir(t, 'still-v17-store-');
  const roStore = createAnalysisStore({dataDir: dir, persistUIState: false});
  t.after(() => roStore.close());
  assert.equal(roStore.getStatus().storageStatus, 'read-only');
  const roQuality = await roStore.quality({});
  assert.equal(roQuality.storageStatus, 'read-only');
  assert.equal(roQuality.unavailableReason, 'ERR_ANALYSIS_READ_ONLY');

  // After closing a writable store, quality() reports unavailable rather than silent ready
  const rwStore = createAnalysisStore({dataDir: dir, persistUIState: true});
  await rwStore.close();
  assert.equal(rwStore.getStatus().storageStatus, 'unavailable');
  const closedQuality = await rwStore.quality({});
  assert.equal(closedQuality.storageStatus, 'unavailable');
  const closedMetrics = await rwStore.editionMetrics(['ed1']);
  assert.equal(closedMetrics.storageStatus, 'unavailable');
});

test('Batch 2b: edition-comparison excludes historical/stale measurements from current peak, clipping, and DR summaries and paginates', () => {
  assert.equal(classifyMeasurementValidity(null).state, 'missing');
  assert.equal(classifyMeasurementValidity(null, {storageUnavailable: true}).state, 'unavailable');
  assert.equal(classifyMeasurementValidity({lufs: -14, algorithmVersion: 'still-pcm-analysis-v1'}).state, 'historical');
  assert.equal(classifyMeasurementValidity({lufs: -14, algorithmVersion: 'still-pcm-analysis-v2', stale: true}).state, 'historical');
  assert.equal(classifyMeasurementValidity({lufs: -14, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false}).state, 'current');

  const validated = validateEditionComparisonInput({
    scope: 'edition-comparison',
    leftEditionKey: 'ed1',
    rightEditionKey: 'ed2',
    cursor: 1,
    limit: 1,
    libraryRevision: 4
  });
  assert.equal(validated.cursor, 1);
  assert.equal(validated.limit, 1);

  const leftTracks = [
    {id: 'l1', title: 'Track 1', discNumber: 1, trackNumber: 1, duration: 200, sampleRate: 44100, channels: 2},
    {id: 'l2', title: 'Track 2', discNumber: 1, trackNumber: 2, duration: 210, sampleRate: 44100, channels: 2}
  ];
  const rightTracks = [
    {id: 'r1', title: 'Track 1', discNumber: 1, trackNumber: 1, duration: 200, sampleRate: 44100, channels: 2},
    {id: 'r2', title: 'Track 2', discNumber: 1, trackNumber: 2, duration: 210, sampleRate: 44100, channels: 2}
  ];
  // Lead A's reproduced counterexample: Track A current (-1 dBTP, DR 8), Track B stale (+2 dBTP, DR 20, clipped)
  const metrics = new Map([
    ['l1', {algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false, lufs: -14, truePeak: -1, drScore: 8, clippedSamples: 0}],
    ['l2', {algorithmVersion: 'still-pcm-analysis-v2', stale: true, historical: true, lufs: -10, truePeak: 2, drScore: 20, clippedSamples: 50}],
    ['r1', {algorithmVersion: 'still-pcm-analysis-v2', stale: true, historical: true, lufs: -12, truePeak: 3, drScore: 18, clippedSamples: 10}]
  ]);

  const cmp = buildEditionComparison({
    leftEditionKey: 'ed1',
    rightEditionKey: 'ed2',
    leftTracks,
    rightTracks,
    trackMetricsById: metrics,
    cursor: 0,
    limit: 1
  });
  assert.equal(cmp.left.measuredCurrentCount, 1);
  assert.equal(cmp.left.measuredHistoricalCount, 1);
  assert.equal(cmp.left.maxTruePeakDbtp, -1, 'stale +2 dBTP must NEVER pollute current maxTruePeakDbtp');
  assert.equal(cmp.left.clippingRiskCount, 0, 'stale clipping must NEVER pollute current clippingRiskCount');
  assert.equal(cmp.left.minDrScore, 8);
  assert.equal(cmp.left.maxDrScore, 8, 'stale DR 20 must NEVER pollute current maxDrScore');
  assert.equal(cmp.left.truePeakCoverage, 1);
  assert.equal(cmp.left.clippingCoverage, 1);
  assert.equal(cmp.left.drCoverage, 1);

  // Right edition has ONLY historical measurement -> current peaks/DR must be null and coverage 0
  assert.equal(cmp.right.measuredCurrentCount, 0);
  assert.equal(cmp.right.measuredHistoricalCount, 1);
  assert.equal(cmp.right.maxTruePeakDbtp, null);
  assert.equal(cmp.right.minDrScore, null);
  assert.equal(cmp.right.clippingCoverage, 0);

  // Pagination works cleanly
  assert.equal(cmp.pairing.totalRows, 2);
  assert.equal(cmp.pairing.displayedRows, 1);
  assert.equal(cmp.pairing.nextCursor, 1);
  assert.equal(cmp.rows.length, 1);
});

test('Batch 2c: hifi-batch enforces ERR_BATCH_BUSY, whole-edition analyzeAlbum(), and sidecar receipt resume without auto-start', async t => {
  const dir = await tempDir(t, 'still-v17-batch-');
  const tracks = [
    {id: 't1', assetId: 'ast1_11111111-1111-4111-8111-111111111111', editionKey: 'edA', discNumber: 1, trackNumber: 1, path: 'D:/a1.flac', valid: true, supported: true},
    {id: 't2', assetId: 'ast1_22222222-2222-4222-8222-222222222222', editionKey: 'edA', discNumber: 1, trackNumber: 2, path: 'D:/a2.flac', valid: true, supported: true},
    {id: 't3', assetId: 'ast1_33333333-3333-4333-8333-333333333333', editionKey: 'edB', discNumber: 1, trackNumber: 1, path: 'D:/b1.flac', valid: true, supported: true}
  ];
  const albumCalls = [];
  let blockFirst = Promise.withResolvers();
  let firstEntered = Promise.withResolvers();
  let analyzedTrackIds = new Set();

  const libStub = {
    list: () => ({tracks}),
    resolveGStreamerLocation: async loc => ({path: loc.path, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  };

  // 1) ERR_BATCH_BUSY + explicit replace + editions granularity
  const batch1 = createHifiBatchService({
    library: libStub,
    dataDir: dir,
    persistReceipt: true,
    rejectIfBusy: true,
    analysis: {
      analyze: async seg => {
        if (seg.trackId === 't1') {
          firstEntered.resolve();
          await blockFirst.promise;
        }
        analyzedTrackIds.add(seg.trackId);
        return {integratedLufs: -14};
      },
      analyzeAlbum: async (segs, opts) => {
        albumCalls.push(opts.persistTrackIds);
        return {integratedLufs: -15};
      }
    }
  });
  const s1 = batch1.start({trackIds: ['t1', 't2']});
  await firstEntered.promise;
  // Calling start without replaceJobId/replaceRevision throws ERR_BATCH_BUSY
  assert.throws(() => batch1.start({trackIds: ['t3']}), err => {
    assert.equal(err.code, 'ERR_BATCH_BUSY');
    assert.equal(err.existingJobId, s1.jobId);
    assert.equal(Number.isSafeInteger(err.existingRevision), true);
    return true;
  });
  // Explicit replace with matching jobId + current revision switches cleanly to granularity: 'editions'
  const cur = batch1.state();
  const s2 = batch1.start({granularity: 'editions', replaceJobId: cur.jobId, replaceRevision: cur.revision});
  assert.equal(s2.granularity, 'editions');
  assert.equal(s2.total, 2, 'editions granularity counts editions (2), not tracks (3)');
  assert.equal(s2.membersTotal, 3, 'membersTotal reports tracks separately');
  blockFirst.resolve();
  await batch1.waitForIdle();
  assert.equal(batch1.state().status, 'completed');
  assert.equal(batch1.state().completed, 2);
  assert.equal(batch1.state().membersCompleted, 3);
  assert.deepEqual(albumCalls, [['t1', 't2'], ['t3']]);
  await batch1.close();

  // 2) Cross-restart sidecar receipt: close while running -> reload never auto-starts, explicit resume re-checks SQLite history
  blockFirst = Promise.withResolvers();
  firstEntered = Promise.withResolvers();
  let callsOnRun2 = 0;
  const batch2 = createHifiBatchService({
    library: libStub,
    dataDir: dir,
    persistReceipt: true,
    rejectIfBusy: true,
    analysis: {
      analyze: async (seg, opts) => {
        if (seg.trackId === 't1') {
          firstEntered.resolve();
          await blockFirst.promise;
          if (opts.signal?.aborted) throw Object.assign(new Error('aborted'), {code: 'ERR_HIFI_CANCELLED'});
        }
        return {integratedLufs: -14};
      }
    }
  });
  const started2 = batch2.start({trackIds: ['t1', 't2', 't3']});
  await firstEntered.promise;
  // Simulate app shutdown while t1 is still in flight
  const closeP = batch2.close();
  blockFirst.resolve();
  await closeP;
  const receiptRaw = JSON.parse(await fsp.readFile(path.join(dir, RECEIPT_FILENAME), 'utf8'));
  assert.equal(receiptRaw.jobId, started2.jobId);
  assert.equal(receiptRaw.targets.length, 3);

  // New process boot: MUST NOT auto-run; must expose interruptedJob
  const freshInDb = new Set(['t1']); // Pretend t1 was actually committed to SQLite before crash
  const batch3 = createHifiBatchService({
    library: libStub,
    dataDir: dir,
    persistReceipt: true,
    rejectIfBusy: true,
    hasFreshMeasurement: async tr => freshInDb.has(tr.id),
    analysis: {
      analyze: async () => { callsOnRun2++; return {integratedLufs: -14}; }
    }
  });
  t.after(() => batch3.close());
  await new Promise(r => setTimeout(r, 20));
  assert.equal(callsOnRun2, 0, 'startup must NEVER auto-resume an interrupted batch receipt');
  assert.equal(batch3.state().status, 'interrupted');
  assert.equal(batch3.state().interruptedJob.jobId, started2.jobId);
  assert.equal(batch3.state().interruptedJob.resumable, true);

  // Explicit user resume re-verifies SQLite history (skips t1, runs t2 and t3)
  batch3.start({resumeJobId: started2.jobId});
  await batch3.waitForIdle();
  assert.equal(batch3.state().status, 'completed');
  assert.equal(batch3.state().skipped, 1, 't1 already fresh in SQLite must be skipped on resume');
  assert.equal(batch3.state().completed, 2, 'only remaining t2 and t3 analyzed');
  assert.equal(callsOnRun2, 2);
});

test('Batch 2d: IPC library:quality edition-comparison detects stale revision across await and propagates storageStatus', async t => {
  let rev = 5;
  const tracks = [
    {id: 'l1', editionKey: 'ed1', discNumber: 1, trackNumber: 1, title: 'A', sampleRate: 44100, channels: 2},
    {id: 'r1', editionKey: 'ed2', discNumber: 1, trackNumber: 1, title: 'A', sampleRate: 44100, channels: 2}
  ];
  const handlers = createHandlers({
    library: {
      list: () => ({tracks, revision: rev}),
      getSnapshotState: () => ({revision: rev}),
      getStatus: () => ({readOnly: false})
    },
    analysisStore: {
      editionMetrics: async () => {
        rev = 6;
        return {tracks: {}, albums: {}, storageStatus: 'unavailable', unavailableReason: 'ERR_ANALYSIS_WORKER'};
      }
    },
    coordinator: {getState: async () => ({available: true, state: 'stopped'}), getEngineState: async () => ({available: true})},
    settings: {get: () => ({})},
    window: () => null
  });
  t.after(() => handlers.closePlaybackContext());
  const cmp = await handlers['library:quality']({scope: 'edition-comparison', leftEditionKey: 'ed1', rightEditionKey: 'ed2'});
  assert.equal(cmp.storageStatus, 'unavailable');
  assert.equal(cmp.evidenceState, 'stale');
  assert.equal(cmp.retryRequired, true);
  assert.equal(cmp.left.unavailableCount, 1);
  assert.equal(cmp.left.unmeasuredCount, 0);
});
