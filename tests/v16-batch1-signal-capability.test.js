'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  BOUNDARY_HEALTH_LIMIT,
  supportsPcmProcessing,
  supportsPcmFilters,
  classifyAudioFormatCapability,
  expectedLinearGain,
  expectedLinearGainApplied,
  buildSignalPathEvidence,
  createBoundaryHealthRing
} = require('../src/main/pcm-route-capability');

test('supportsPcmProcessing and supportsPcmFilters preserve strict WASAPI-only behavior', () => {
  const wasapi = {id: 'wasapi:dx5', mode: 'wasapi-exclusive'};
  const alsa = {id: 'alsa:0123456789abcdef', mode: 'alsa-hw'};
  const shared = {id: 'default', mode: 'default'};
  const neg = {pcmProcessing: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1};

  assert.equal(supportsPcmProcessing(wasapi), true);
  assert.equal(supportsPcmProcessing(alsa), false);
  assert.equal(supportsPcmProcessing(shared), false);
  assert.equal(supportsPcmProcessing({id: 'other:dx5', mode: 'wasapi-exclusive'}), false);

  assert.equal(supportsPcmFilters(wasapi, neg, {}), true);
  assert.equal(supportsPcmFilters(wasapi, neg, {STILL_PCM_FILTERS: '0'}), false);
  assert.equal(supportsPcmFilters(alsa, neg, {}), false);
  assert.equal(supportsPcmFilters(wasapi, {...neg, peakGuard: 0}, {}), false);
});

test('classifyAudioFormatCapability distinguishes analyzable WAV/FLAC from other lossless containers', () => {
  const wav = classifyAudioFormatCapability('/music/a.wav');
  assert.equal(wav.analyzablePcm, true);
  assert.equal(wav.losslessContainer, true);
  assert.equal(wav.unsupportedReason, null);

  const flac = classifyAudioFormatCapability('/music/b.flac');
  assert.equal(flac.analyzablePcm, true);
  assert.equal(flac.unsupportedReason, null);

  const aiff = classifyAudioFormatCapability('/music/c.aiff');
  assert.equal(aiff.losslessContainer, true);
  assert.equal(aiff.analyzablePcm, false);
  assert.equal(aiff.unsupportedReason, 'format-not-analyzable');

  const wv = classifyAudioFormatCapability('/music/d.wv');
  assert.equal(wv.losslessContainer, true);
  assert.equal(wv.analyzablePcm, false);
  assert.equal(wv.unsupportedReason, 'format-not-analyzable');

  const mp3 = classifyAudioFormatCapability('/music/e.mp3', {codec: 'mp3'});
  assert.equal(mp3.lossy, true);
  assert.equal(mp3.analyzablePcm, false);
  assert.equal(mp3.unsupportedReason, 'not-lossless');

  const dsf = classifyAudioFormatCapability('/music/f.dsf');
  assert.equal(dsf.dsd, true);
  assert.equal(dsf.unsupportedReason, 'dsd');
});

test('expectedLinearGainApplied aligns with native gain != 1.0 even when loudness is planned at unity gain', () => {
  assert.equal(expectedLinearGain({loudness: {status: 'planned', gain: 1}}), 1);
  assert.equal(expectedLinearGainApplied({loudness: {status: 'planned', gain: 1}}), false);
  assert.equal(expectedLinearGainApplied({loudness: {status: 'planned', gain: 0.75}}), true);
  assert.equal(expectedLinearGainApplied({hasFilter: true, peakGuard: {totalGain: 1}}), false);
  assert.equal(expectedLinearGainApplied({hasFilter: true, peakGuard: {totalGain: 0.5}}), true);
});

test('buildSignalPathEvidence separates configured, planned, processed, submitted and keeps hardwareMeasured false', () => {
  const ev = buildSignalPathEvidence({
    output: {id: 'wasapi:dx5', mode: 'wasapi-exclusive'},
    configured: {deemphasisPolicy: 'confirmed-apply', peq: {presetName: 'HD650'}, loudnessMode: 'album'},
    planned: {
      active: true,
      hasFilter: true,
      hasAppliedProcessing: true,
      filter: {deemphasis: 'none', peq: {bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1}]}},
      rate: {quality: null, targetRate: null},
      loudness: {status: 'planned', gain: 1},
      peakGuard: {active: true, totalGain: 0.8}
    },
    processed: {processedFrames: '1024', srcApplied: false, gainApplied: true, deemphasisApplied: false, peqApplied: true},
    submitted: {mode: 'wasapi-exclusive', precisionPolicy: 'compatible', precisionLoss: 'none'}
  });
  assert.equal(ev.configured.pcmProcessingSupported, true);
  assert.equal(ev.configured.peqPresetName, 'HD650');
  assert.equal(ev.planned.expectedGainApplied, true);
  assert.equal(ev.processed.peqApplied, true);
  assert.equal(ev.submitted.verified, true);
  assert.equal(ev.hardwareMeasured, false);
});

test('createBoundaryHealthRing caps at 32 entries and computes safe counter deltas without paths', () => {
  const ring = createBoundaryHealthRing();
  assert.equal(ring.limit, BOUNDARY_HEALTH_LIMIT);
  for (let i = 1; i <= 40; i++) {
    ring.record({
      kind: 'transition',
      fromToken: i,
      toToken: i + 1,
      epoch: i,
      reusedOutput: true,
      beforeHealth: {outputId: 'wasapi:dx5', submittedFrames: String(i * 100), unexpectedZeroFillFrames: '0', xrunCount: '0', driverTimeouts: '0'},
      afterHealth: {outputId: 'wasapi:dx5', submittedFrames: String((i + 1) * 100), unexpectedZeroFillFrames: '0', xrunCount: '1', driverTimeouts: '0'}
    });
  }
  const rows = ring.list();
  assert.equal(rows.length, 32);
  assert.equal(rows[0].seq, 9);
  assert.equal(rows[31].seq, 40);
  assert.equal(rows[31].healthDelta.submittedFrames, '100');
  assert.equal(rows[31].healthDelta.xrunCount, '1');
});
