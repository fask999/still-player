'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {extractReplayGainTags, parseR128GainDb} = require('../src/main/replaygain-tags');
const {createHifiBatchService} = require('../src/main/hifi-batch');
const {qualityInput, emptyQuality} = require('../src/main/quality-query');

test('replaygain-tags extracts valid RG2 and R128 Q7.8 tags read-only and rejects out-of-range values', () => {
  assert.equal(parseR128GainDb('-256'), -1);
  assert.equal(parseR128GainDb('512'), 2);
  assert.equal(parseR128GainDb('99999'), null);

  const parsed = extractReplayGainTags({
    common: {
      replaygain_track_gain: {dB: -6.5},
      replaygain_track_peak: {ratio: 0.9912},
      replaygain_album_gain: '-5.25 dB',
      replaygain_album_peak: '1.012'
    },
    native: {
      vorbis: [
        {id: 'R128_TRACK_GAIN', value: '-384'},
        {id: 'R128_ALBUM_GAIN', value: '-256'}
      ]
    }
  });
  assert.equal(parsed.source, 'mixed');
  assert.equal(parsed.readOnlyReference, true);
  assert.equal(parsed.trackGainDb, -6.5);
  assert.equal(parsed.trackPeak, 0.9912);
  assert.equal(parsed.albumGainDb, -5.25);
  assert.equal(parsed.albumPeak, 1.012);
  assert.equal(parsed.r128TrackGainDb, -1.5);
  assert.equal(parsed.r128AlbumGainDb, -1);

  // Malformed/out-of-range tags yield null cleanly
  const bad = extractReplayGainTags({
    common: {replaygain_track_gain: '+99 dB', replaygain_track_peak: -0.5},
    native: {id3v2: [{id: 'TXXX:REPLAYGAIN_TRACK_GAIN', value: 'NaN dB'}]}
  });
  assert.equal(bad, null);
});

test('hifi-batch yields immediately to exclusive playback/ABX, skips non-analyzable tracks, and supports cancel', async () => {
  let exclusive = false;
  let yieldOnce = true;
  const analyzed = [];
  const tracks = [
    {id: 't1', path: '/music/a.flac', subsong: 0, valid: true, supported: true},
    {id: 't2', path: '/music/b.dsf', subsong: 0, valid: true, supported: true},
    {id: 't3', path: '/music/c.aiff', subsong: 0, valid: true, supported: true},
    {id: 't4', path: '/music/d.wav', subsong: 0, valid: true, supported: true}
  ];
  const batch = createHifiBatchService({
    library: {
      list: () => ({tracks}),
      resolveGStreamerLocation: async loc => ({path: loc.path, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
    },
    analysis: {
      analyze: async seg => {
        analyzed.push(seg.trackId);
        if (seg.trackId === 't1' && yieldOnce) {
          yieldOnce = false;
          exclusive = true;
        }
        return {ok: true};
      }
    },
    isExclusiveActive: () => exclusive
  });

  // Start while idle: analyzes t1, then exclusive becomes active -> yields before t4
  const started = batch.start({maxItems: 10});
  assert.equal(started.status, 'running');
  await batch.waitForIdle();
  const afterYield = batch.state();
  assert.equal(afterYield.status, 'yielded');
  assert.equal(afterYield.yieldReason, 'exclusive-playback');
  assert.deepEqual(analyzed, ['t1']);

  // Starting while exclusive active immediately reports yielded without analyzing
  const blocked = batch.start();
  assert.equal(blocked.status, 'yielded');
  assert.equal(blocked.yieldReason, 'exclusive-playback');

  // Release exclusive and run to completion: skips dsf and aiff, completes t1 and t4
  exclusive = false;
  analyzed.length = 0;
  batch.start();
  await batch.waitForIdle();
  const done = batch.state();
  assert.equal(done.status, 'completed');
  assert.equal(done.completed, 2);
  assert.equal(done.skipped, 2);
  assert.deepEqual(analyzed, ['t1', 't4']);
  await batch.close();
});

test('quality-query accepts v1.6 clipping-risk, pre-emphasis filters and dr sort', () => {
  assert.equal(qualityInput({filter: 'clipping-risk'}).filter, 'clipping-risk');
  assert.equal(qualityInput({filter: 'pre-emphasis'}).filter, 'pre-emphasis');
  assert.equal(qualityInput({sort: 'dr'}).sort, 'dr');
  const empty = emptyQuality();
  assert.equal(empty.summary.clippingRisk, 0);
  assert.equal(empty.summary.preEmphasisPending, 0);
});
