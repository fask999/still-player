'use strict';

const PCM_EVENTS_VERSION = 'still-pcm-events-v1';
const MAX_PCM_EVENTS = 128;
const FIR_HALF_TAPS = 32;

function ampToDb(amplitude) {
  return Number.isFinite(amplitude) && amplitude > 0 ? Math.round(20 * Math.log10(amplitude) * 1000) / 1000 : null;
}

// Bounded, streaming raw-PCM event detector.
// Strictly raw source-rate, unfiltered PCM only; never alters loudness/peak/seal values.
function createPcmEventDetector({sampleRate, channels, totalFramesHint = null, maxEvents = MAX_PCM_EVENTS} = {}) {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(channels) || channels < 1 || channels > 8) {
    throw new RangeError('Invalid PCM event detector parameters');
  }
  const cap = Number.isSafeInteger(maxEvents) && maxEvents >= 1 && maxEvents <= MAX_PCM_EVENTS ? maxEvents : MAX_PCM_EVENTS;
  const reservedFloor = {
    'full-scale-run': Math.min(32, Math.floor(cap / 4)),
    'over-full-scale': Math.min(32, Math.floor(cap / 4)),
    'intersample-over': 0
  };
  const openRuns = Array.from({length: channels}, () => ({
    'full-scale-run': null,
    'over-full-scale': null,
    'intersample-over': null
  }));
  const retained = [];
  let totalEvents = 0;

  function countKind(kind) {
    let n = 0;
    for (let i = 0; i < retained.length; i++) if (retained[i].kind === kind) n++;
    return n;
  }

  function weakestIndex(predicate) {
    let minIdx = -1;
    for (let i = 0; i < retained.length; i++) {
      if (!predicate(retained[i])) continue;
      if (minIdx === -1 ||
          retained[i].peakAmplitude < retained[minIdx].peakAmplitude ||
          (retained[i].peakAmplitude === retained[minIdx].peakAmplitude && retained[i].peakK8 > retained[minIdx].peakK8)) {
        minIdx = i;
      }
    }
    return minIdx;
  }

  function admit(event) {
    totalEvents += 1;
    if (retained.length < cap) {
      retained.push(event);
      return;
    }
    const counts = {
      'full-scale-run': countKind('full-scale-run'),
      'over-full-scale': countKind('over-full-scale'),
      'intersample-over': countKind('intersample-over')
    };
    // Hard-clipping events below their reserved floor can always evict an excess event from an over-quota kind.
    if (counts[event.kind] < reservedFloor[event.kind]) {
      const evictExcess = weakestIndex(item => counts[item.kind] > reservedFloor[item.kind]);
      if (evictExcess >= 0) {
        retained[evictExcess] = event;
        return;
      }
    }
    // Never allow an over-quota kind (e.g., 128 intersample-overs) to evict another kind at/below its reserved floor.
    const sameKindIdx = weakestIndex(item => item.kind === event.kind);
    const excessIdx = weakestIndex(item => counts[item.kind] > reservedFloor[item.kind]);
    const targetIdx = excessIdx >= 0 ? excessIdx : sameKindIdx;
    if (targetIdx >= 0 && event.peakAmplitude > retained[targetIdx].peakAmplitude) {
      retained[targetIdx] = event;
    }
  }

  function closeRun(channel, kind) {
    const run = openRuns[channel][kind];
    if (!run) return;
    openRuns[channel][kind] = null;
    if (kind === 'full-scale-run' && run.sampleCount < 2) return;
    admit(run);
  }

  function recordSample(frameIndex, channel, {amplitude, isRail, isOverFullScale}) {
    const runs = openRuns[channel];
    if (isRail) {
      const active = runs['full-scale-run'];
      if (active && active.endFrameExclusive === frameIndex) {
        active.endFrameExclusive = frameIndex + 1;
        active.sampleCount += 1;
        if (amplitude > active.peakAmplitude) {
          active.peakAmplitude = amplitude;
          active.peakFrame = frameIndex;
          active.peakK8 = frameIndex * 8;
        }
      } else {
        if (active) closeRun(channel, 'full-scale-run');
        runs['full-scale-run'] = {
          kind: 'full-scale-run',
          channel,
          startFrame: frameIndex,
          endFrameExclusive: frameIndex + 1,
          peakFrame: frameIndex,
          peakK8: frameIndex * 8,
          phase8: 0,
          peakAmplitude: amplitude,
          sampleCount: 1
        };
      }
    } else if (runs['full-scale-run']) {
      closeRun(channel, 'full-scale-run');
    }

    if (isOverFullScale) {
      const active = runs['over-full-scale'];
      if (active && active.endFrameExclusive === frameIndex) {
        active.endFrameExclusive = frameIndex + 1;
        active.sampleCount += 1;
        if (amplitude > active.peakAmplitude) {
          active.peakAmplitude = amplitude;
          active.peakFrame = frameIndex;
          active.peakK8 = frameIndex * 8;
        }
      } else {
        if (active) closeRun(channel, 'over-full-scale');
        runs['over-full-scale'] = {
          kind: 'over-full-scale',
          channel,
          startFrame: frameIndex,
          endFrameExclusive: frameIndex + 1,
          peakFrame: frameIndex,
          peakK8: frameIndex * 8,
          phase8: 0,
          peakAmplitude: amplitude,
          sampleCount: 1
        };
      }
    } else if (runs['over-full-scale']) {
      closeRun(channel, 'over-full-scale');
    }
  }

  // Exact 1/8-frame integer coordinate for the 64-tap 8x polyphase interpolator:
  // k8 = 8 * (inputFrameIndex - 32) + phase1to7.
  function recordIntersample(inputFrameIndex, channel, phase1to7, amplitude) {
    if (!(amplitude > 1)) return;
    const k8 = 8 * (inputFrameIndex - FIR_HALF_TAPS) + phase1to7;
    if (k8 < 0) return;
    if (Number.isSafeInteger(totalFramesHint) && totalFramesHint > 0 && k8 >= 8 * totalFramesHint) return;
    const baseFrame = Math.floor(k8 / 8);
    const active = openRuns[channel]['intersample-over'];
    if (active && baseFrame <= active.endFrameExclusive) {
      if (baseFrame + 1 > active.endFrameExclusive) active.endFrameExclusive = baseFrame + 1;
      active.sampleCount += 1;
      if (amplitude > active.peakAmplitude) {
        active.peakAmplitude = amplitude;
        active.peakFrame = baseFrame;
        active.peakK8 = k8;
        active.phase8 = phase1to7;
      }
    } else {
      if (active) closeRun(channel, 'intersample-over');
      openRuns[channel]['intersample-over'] = {
        kind: 'intersample-over',
        channel,
        startFrame: baseFrame,
        endFrameExclusive: baseFrame + 1,
        peakFrame: baseFrame,
        peakK8: k8,
        phase8: phase1to7,
        peakAmplitude: amplitude,
        sampleCount: 1
      };
    }
  }

  function finish(totalFrames) {
    const validFrames = Number.isSafeInteger(totalFrames) && totalFrames >= 0 ? totalFrames : 0;
    const maxK8 = validFrames * 8;
    for (let c = 0; c < channels; c++) {
      closeRun(c, 'full-scale-run');
      closeRun(c, 'over-full-scale');
      closeRun(c, 'intersample-over');
    }
    const validItems = [];
    for (const item of retained) {
      if (item.peakK8 < 0 || item.peakK8 >= maxK8) continue;
      const clampedEnd = Math.min(item.endFrameExclusive, validFrames);
      const edgeAffected = item.kind === 'intersample-over' &&
        (item.peakK8 < FIR_HALF_TAPS * 8 || item.peakK8 >= Math.max(0, (validFrames - FIR_HALF_TAPS) * 8));
      validItems.push(Object.freeze({
        kind: item.kind,
        channel: item.channel,
        startFrame: item.startFrame,
        endFrameExclusive: Math.max(item.startFrame + 1, clampedEnd),
        peakFrame: item.peakFrame,
        peakK8: item.peakK8,
        phase8: item.phase8,
        timeSec: Math.round((item.peakK8 / (8 * sampleRate)) * 10000) / 10000,
        peakAmplitude: Math.round(item.peakAmplitude * 1e9) / 1e9,
        peakDb: ampToDb(item.peakAmplitude),
        sampleCount: item.sampleCount,
        edgeAffected
      }));
    }
    validItems.sort((a, b) => a.peakK8 - b.peakK8 || a.channel - b.channel || a.kind.localeCompare(b.kind));
    return Object.freeze({
      version: PCM_EVENTS_VERSION,
      domain: 'raw-source-pcm',
      sampleRate,
      channels,
      frames: validFrames,
      total: totalEvents,
      retained: validItems.length,
      truncated: totalEvents > validItems.length,
      disclaimer: '仅对未重采样、未滤波的源 PCM 采样流作客观时间定位（连续满幅段不等于已证实削波，8x 插值超峰为应用估计值，不代表真实 DAC 失真）。',
      items: Object.freeze(validItems)
    });
  }

  return {recordSample, recordIntersample, finish};
}

module.exports = {
  PCM_EVENTS_VERSION,
  MAX_PCM_EVENTS,
  FIR_HALF_TAPS,
  createPcmEventDetector
};
