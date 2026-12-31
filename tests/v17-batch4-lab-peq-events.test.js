'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createPcmEventDetector} = require('../src/main/pcm-event-detector');
const {hitTestTimelineBucket, computeOverlapSelection} = require('../src/renderer/comparison-selection');
const {truePeakMeter} = require('../src/main/hifi-analysis');
const {evaluatePeqResponse, summarizePeqCompatibility} = require('../src/main/peq-math');
const {createPeqPresets} = require('../src/main/peq-presets');
const {parseAutoEqText, createPeqImport} = require('../src/main/peq-import');
const {createAbxService} = require('../src/main/hifi-abx');
const {markdown: reportMarkdown, snapshot: reportSnapshot} = require('../src/main/hifi-report');
const {createHandlers} = require('../src/main/ipc-handlers');

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('Batch 4a: pcm-event-detector reserves floor buckets so 200 intersample-overs never evict hard full-scale clipping runs', () => {
  const det = createPcmEventDetector({sampleRate: 44100, channels: 1, totalFramesHint: 50000, maxEvents: 128});
  // Emit 5 hard full-scale-run events (amplitude = 1.0)
  for (let run = 0; run < 5; run++) {
    const base = 100 + run * 20;
    for (let k = 0; k < 4; k++) {
      det.recordSample(base + k, 0, {amplitude: 1.0, isRail: true, isOverFullScale: false});
    }
    det.recordSample(base + 4, 0, {amplitude: 0.2, isRail: false, isOverFullScale: false});
  }
  // Emit 3 float over-full-scale events (amplitude = 1.02)
  for (let run = 0; run < 3; run++) {
    const base = 500 + run * 20;
    det.recordSample(base, 0, {amplitude: 1.02, isRail: true, isOverFullScale: true});
    det.recordSample(base + 1, 0, {amplitude: 0.2, isRail: false, isOverFullScale: false});
  }
  // Flood with 200 higher-amplitude intersample-overs (amplitude = 1.25..1.45)
  for (let i = 0; i < 200; i++) {
    det.recordIntersample(1000 + i * 10, 0, 3, 1.25 + i * 0.001);
  }
  const out = det.finish(50000);
  assert.equal(out.items.length, 128);
  const rails = out.items.filter(item => item.kind === 'full-scale-run');
  const floats = out.items.filter(item => item.kind === 'over-full-scale');
  assert.equal(rails.length, 5, 'all 5 hard clipping full-scale-run events must be preserved');
  assert.equal(floats.length, 3, 'all 3 over-full-scale events must be preserved');
});

test('Batch 4b: comparison-selection fixes Canvas padX hitbox and overlap-domain integer-frame coordinates', () => {
  // With padX = 8, rectWidth = 116 -> plotW = 100. Clicking inside left pad maps to bucket 0; right edge maps to last bucket.
  assert.equal(hitTestTimelineBucket({clientX: 100, rectLeft: 100, rectWidth: 116, padX: 8, bucketCount: 10}), 0);
  assert.equal(hitTestTimelineBucket({clientX: 108, rectLeft: 100, rectWidth: 116, padX: 8, bucketCount: 10}), 0);
  assert.equal(hitTestTimelineBucket({clientX: 158, rectLeft: 100, rectWidth: 116, padX: 8, bucketCount: 10}), 5);
  assert.equal(hitTestTimelineBucket({clientX: 207, rectLeft: 100, rectWidth: 116, padX: 8, bucketCount: 10}), 9);

  // Positive offset d = +4800 @ 48 kHz: overlap frame t0 = 48000 => startFrameA = 52800, startFrameB = 48000
  const pos = computeOverlapSelection({
    bucket: {startFrameA: 52800, startFrameB: 48000, frameCount: 24000},
    offsetFrames: 4800,
    sampleRate: 48000,
    totalFramesA: 480000,
    totalFramesB: 480000
  });
  assert.equal(pos.ok, true);
  assert.equal(pos.overlapStartFrame, 48000);
  assert.equal(pos.startFrame, 48000);
  assert.equal(pos.endFrame, 48000 + 24000 + 4800);
  assert.equal(pos.coversSelection, true);

  // Negative offset d = -4800 @ 48 kHz: startFrameA = 48000, startFrameB = 52800
  const neg = computeOverlapSelection({
    bucket: {startFrameA: 48000, startFrameB: 52800, frameCount: 24000},
    offsetFrames: -4800,
    sampleRate: 48000,
    totalFramesA: 480000,
    totalFramesB: 480000
  });
  assert.equal(neg.ok, true);
  assert.equal(neg.startFrame, 48000);
  assert.equal(neg.endFrame, 48000 + 24000 + 4800);

  // Mismatched A/B overlap coordinates are rejected
  assert.equal(computeOverlapSelection({
    bucket: {startFrameA: 50000, startFrameB: 50000, frameCount: 24000},
    offsetFrames: 4800,
    sampleRate: 48000
  }), null);
});

test('Batch 4c: truePeakMeter skips kadaneBound when computeBoundaryBound=false while keeping identical truePeak', () => {
  const mFull = truePeakMeter(1, null, {computeBoundaryBound: true});
  const mFast = truePeakMeter(1, null, {computeBoundaryBound: false});
  for (let i = 0; i < 256; i++) {
    const val = Math.sin((2 * Math.PI * 11025 * i) / 44100) * 0.9;
    mFull.push([val]);
    mFast.push([val]);
  }
  const pFull = mFull.finish();
  const pFast = mFast.finish();
  assert.equal(pFast, pFull, 'truePeak output must remain bit-identical when skipping kadaneBound');
  assert.ok(mFull.boundaryPeak() > 0);
  assert.equal(mFast.boundaryPeak(), 0);
});

test('Batch 4d: peq-math production integration, AutoEQ #/;/OFF None compat, token preservation on error, and global PEQ bypass', async t => {
  const dir = await tempDir(t, 'still-v17-peq-');
  // High-freq out-of-band check @ 44.1kHz (0.45 * 44100 = 19845 Hz)
  const curve44 = evaluatePeqResponse([{type: 'PK', fc: 1000, gainDb: 6, q: 1.4}], 0, 44100, 64);
  assert.ok(curve44.some(pt => pt.outOfBand === true && pt.db === null), 'frequencies above 0.45*fs must be marked outOfBand');
  const compat = summarizePeqCompatibility([{type: 'PK', fc: 19900, gainDb: 6, q: 1.4}], 0);
  assert.equal(compat.rates[44100].ok, false);
  assert.equal(compat.rates[48000].ok, true);
  assert.ok(compat.suggestedPreampDb <= -5.9);

  // AutoEQ #/; comments & OFF None
  const parsed = parseAutoEqText([
    '# Headphone EQ comment',
    '; Second comment style',
    'Preamp: -4.5 dB',
    'Filter 1: ON PK Fc 100 Hz Gain 3.0 dB Q 1.2',
    'Filter 2: OFF None',
    'Filter 3: ON LSC Fc 80 Hz Gain 2.0 dB Q 0.7'
  ].join('\n'));
  assert.equal(parsed.bands.length, 2);
  assert.equal(parsed.ignoredOffCount, 1);

  // confirm() failure preserves previewToken for retry
  const txtPath = path.join(dir, 'sample.txt');
  await fsp.writeFile(txtPath, '# ok\nPreamp: -2 dB\nFilter 1: ON PK Fc 1000 Hz Gain 2 dB Q 1.0\n', 'utf8');
  const store = createPeqPresets({dataDir: dir, persist: true});
  await store.load();
  const importer = createPeqImport({
    dialog: {showOpenDialog: async () => ({canceled: false, filePaths: [txtPath]})},
    peqPresets: store
  });
  const prev = await importer.preview();
  assert.equal(prev.canceled, false);
  assert.ok(prev.compatibility?.rates?.[44100]?.ok === true);
  // Force save failure with invalid control-character name -> previewToken must survive!
  await assert.rejects(importer.confirm(prev.previewToken, 'bad\x00name'), {code: 'ERR_PEQ_INVALID'});
  const retry = await importer.confirm(prev.previewToken, 'Valid Name');
  assert.equal(retry.saved, true);
  assert.equal(retry.preset.name, 'Valid Name');

  // Bind device, then toggle global enabled off/on without destroying binding
  await store.bindDevice({deviceId: 'wasapi:dac-1', profileName: 'HD600', presetId: retry.preset.id, enabled: true});
  assert.ok(store.list({deviceId: 'wasapi:dac-1', wasapi: true}).activeBinding);
  assert.equal(store.list({deviceId: 'wasapi:dac-1', wasapi: true}).globalEnabled, true);
  await store.setEnabled(false);
  assert.equal(store.list({deviceId: 'wasapi:dac-1', wasapi: true}).activeBinding, null);
  assert.equal(store.list({deviceId: 'wasapi:dac-1', wasapi: true}).bindings['wasapi:dac-1'].enabled, true);
  await store.setEnabled(true);
  assert.ok(store.list({deviceId: 'wasapi:dac-1', wasapi: true}).activeBinding);
});

test('Batch 4e: ABX preserves diagnostic error codes, exposes levels only on finish, hifi:analyze simulateDsp never persists, and report Markdown stays readable', async t => {
  const dir = await tempDir(t, 'still-v17-lab-');
  // 1) ABX allowlisted error passthrough (not swallowed into ABX_ALIGNMENT)
  const abxErrSvc = createAbxService({
    analyzePair: async () => { throw Object.assign(new Error('exclusive required'), {code: 'ABX_REQUIRES_EXCLUSIVE'}); },
    preparePair: async () => ({dispose: async () => {}}),
    acquireOutput: async () => ({play: async () => {}, pause: async () => {}, stop: async () => {}, release: async () => ({released: true, evidence: {ok: true}})})
  });
  await assert.rejects(abxErrSvc.start({a: 'a', b: 'b', range: {startFrame: 0, endFrame: 44100}, trials: 8, levelMatch: 'original'}), {code: 'ABX_REQUIRES_EXCLUSIVE'});

  // 2) IPC hifi:analyze simulateDsp runs same-rate Before/After and NEVER persists to analysis_result
  const store = createPeqPresets({dataDir: dir, persist: true});
  await store.load();
  const preset = await store.savePreset({name: 'Shelf', preampDb: -3, bands: [{type: 'LS', fc: 100, gainDb: 3, q: 0.7}]});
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
    localEngine: {
      capabilities: () => ({hifiAnalysis: 1}),
      peqStore: store,
      peqSave: async p => {
        if (p.action === 'set-global-enabled') { await store.setEnabled(p.enabled); return {enabled: store.enabled}; }
        return {};
      }
    },
    hifiAnalysis: {
      analyze: async (seg, opts) => {
        analyzeCalls.push(opts);
        const filtered = Boolean(opts?.dsp?.filters?.peqSpec && opts.dsp.filters.peqSpec !== '0');
        return {
          source: {rate: 44100, channels: 2, layout: ['FL', 'FR']},
          range: {startFrame: 0, endFrame: 44100, frames: 44100},
          integratedLufs: filtered ? -17.0 : -14.0,
          truePeakDbtp: filtered ? -2.5 : -0.4,
          samplePeakDbfs: filtered ? -2.8 : -0.6,
          drScore: 10,
          spectrum: [0, 1]
        };
      }
    },
    coordinator: {getState: async () => ({available: false, state: 'stopped'}), getEngineState: async () => ({available: false})},
    settings: {get: () => ({})},
    window: () => null
  });
  t.after(() => handlers.closePlaybackContext());

  const res = await handlers['hifi:analyze']({source: {kind: 'track', id: 't1'}, simulateDsp: {peqPresetId: preset.id}});
  assert.equal(analyzeCalls.length, 2);
  assert.equal(analyzeCalls[0].persistTrackIds, undefined, 'baseline in simulateDsp must NOT persist');
  assert.equal(analyzeCalls[1].persistTrackIds, undefined, 'simulated pass must NOT persist');
  assert.equal(analyzeCalls[1].dsp.targetRate, null, 'simulateDsp must stay strictly same-rate');
  assert.equal(res.dspSimulation.persisted, false);
  assert.equal(res.dspSimulation.hardwareMeasured, false);
  assert.equal(res.dspSimulation.delta.truePeakDbtp, -2.1);
  assert.equal(res.dspSimulation.delta.integratedLufs, -3);

  // set-global-enabled via IPC
  const toggleOff = await handlers['audio:peqSave']({action: 'set-global-enabled', enabled: false});
  assert.equal(toggleOff.enabled, false);

  // 3) hifi-report Markdown stays readable for negative decimals while escaping HTML
  const md = reportMarkdown(reportSnapshot('track', {
    algorithmVersion: 'still-pcm-analysis-v2',
    integratedLufs: -14.2,
    truePeakDbtp: -0.85,
    source: {rate: 44100}
  }, 'Track <script> -14.2'));
  assert.equal(md.includes('-14.2'), true);
  assert.equal(md.includes('-0.85'), true);
  assert.equal(md.includes('<script>'), false);
});
