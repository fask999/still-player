'use strict';

const path = require('node:path');
const {supportsPcmProcessing, classifyAudioFormatCapability} = require('./pcm-route-capability');
const {pcmMeasurementProfile, hasCrossBoundaryPeakEvidence} = require('./hifi-pcm-policy');

const SCAN_MAX_FRAMES = 400_000_000;
const SCAN_MAX_SECONDS = 7200;
const NS_PER_SECOND = 1e9;
const MAX_PREVIEW_TRACKS = 100;

function continuousSrcCueEnabled(env = process.env) {
  return env?.STILL_CONTINUOUS_SRC_CUE === '1';
}

function isCueTrack(track) {
  return Boolean(track && (/\.cue$/iu.test(track.path || '') || (Number.isInteger(track.subsong) && track.subsong > 0)));
}

function trackNeedsDeemphasis(track, deemphasisPolicy = 'detect-only') {
  return Boolean(
    deemphasisPolicy === 'confirmed-apply' &&
    track?.preEmphasis?.override === 'apply' &&
    track?.preEmphasis?.overrideStale !== true
  );
}

function classifyBoundary({
  from,
  to,
  fromIndex = null,
  output = null,
  negotiated = null,
  pcmPreferences = null,
  deemphasisPolicy = 'detect-only',
  peqActive = false,
  peqConfigured = false,
  continuousSrcEnabled = false,
  dspGaplessEnabled = true,
  endLatchTrackId = null,
  endLatchIndex = null
} = {}) {
  if (!from || !to || from.missing === true || to.missing === true) {
    return Object.freeze({status: 'blocked', route: null, reason: 'MISSING_MEMBER'});
  }
  if (from.unplayable === true || to.unplayable === true) {
    return Object.freeze({status: 'blocked', route: null, reason: 'UNPLAYABLE_MEMBER'});
  }
  if (from.resolveFailed === true || to.resolveFailed === true) {
    return Object.freeze({status: 'unknown', route: null, reason: 'RESOLVE_FAILED'});
  }
  if (Number.isInteger(endLatchIndex) && Number.isInteger(fromIndex)) {
    if (fromIndex === endLatchIndex) {
      return Object.freeze({status: 'blocked', route: null, reason: 'END_LATCH_TERMINAL'});
    }
  } else if (endLatchTrackId && from.id === endLatchTrackId) {
    return Object.freeze({status: 'blocked', route: null, reason: 'END_LATCH_TERMINAL'});
  }
  const fromPath = typeof from.resolvedPath === 'string' && from.resolvedPath ? from.resolvedPath : (from.path || '');
  const toPath = typeof to.resolvedPath === 'string' && to.resolvedPath ? to.resolvedPath : (to.path || '');
  const fromCap = classifyAudioFormatCapability(fromPath, {codec: from.codec});
  const toCap = classifyAudioFormatCapability(toPath, {codec: to.codec});
  if (fromCap.dsd || toCap.dsd) {
    return Object.freeze({status: 'requires-reopen', route: 'dsd', reason: 'DSD_REOPEN_REQUIRED'});
  }

  const fromDeemph = trackNeedsDeemphasis(from, deemphasisPolicy);
  const toDeemph = trackNeedsDeemphasis(to, deemphasisPolicy);
  if (fromDeemph !== toDeemph) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'FILTER_TOPOLOGY_CHANGED'});
  }
  const peqOn = Boolean(peqActive || (peqConfigured && supportsPcmProcessing(output)));
  const hasFilter = Boolean(peqOn || fromDeemph || toDeemph);
  if (hasFilter) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'FILTERED_CONTINUATION_UNSUPPORTED'});
  }

  const rateRule = supportsPcmProcessing(output) && Array.isArray(pcmPreferences?.rateRules)
    ? pcmPreferences.rateRules.find(r => r.deviceId === output.id && r.mode === 'fixed' && r.sourceRate === from.sampleRate)
    : null;
  const loudnessMode = supportsPcmProcessing(output) ? (pcmPreferences?.loudness?.mode || 'off') : 'off';
  const pcmActive = Boolean(rateRule || loudnessMode !== 'off');

  const sameCue = isCueTrack(from) && isCueTrack(to) && from.path === to.path;
  if (sameCue) {
    const differentBacking = Boolean(
      (from.resolvedUri && to.resolvedUri && from.resolvedUri !== to.resolvedUri) ||
      (from.resolvedPath && to.resolvedPath && from.resolvedPath !== to.resolvedPath) ||
      (from.resolvedWitness && to.resolvedWitness && from.resolvedWitness !== to.resolvedWitness)
    );
    if (differentBacking) {
      return Object.freeze({status: 'requires-reopen', route: null, reason: 'DIFFERENT_BACKING_FILE'});
    }
    // Check contiguity when subsong numbers or ranges are known (e.g., track 1 -> track 3 is NOT contiguous).
    const fromSub = Number.isInteger(from.subsong) ? from.subsong : null;
    const toSub = Number.isInteger(to.subsong) ? to.subsong : null;
    const subsongGap = fromSub !== null && toSub !== null && toSub !== fromSub + 1;
    const rangeGap = from.sampleRange && to.sampleRange &&
      from.sampleRange.stopSample !== to.sampleRange.startSample;
    const nsGap = Number.isSafeInteger(from.stopNs) && from.stopNs >= 0 &&
      Number.isSafeInteger(to.startNs) && to.startNs >= 0 &&
      to.startNs !== from.stopNs && to.startNs !== from.stopNs + 1;
    if (subsongGap || rangeGap || nsGap) {
      return Object.freeze({status: 'requires-reopen', route: null, reason: 'NON_CONTIGUOUS_CUE'});
    }
    const pregapInPrevTail = Boolean(
      !differentBacking &&
      Number.isSafeInteger(from.stopNs) && Number.isSafeInteger(to.startNs) &&
      from.stopNs === to.startNs
    );
    const pregapNote = Number.isInteger(to.pregapFrames) && to.pregapFrames > 0
      ? {
        pregapFrames: to.pregapFrames,
        pregapLocation: pregapInPrevTail ? 'previous-track-tail' : 'before-track-start',
        pregapNotice: pregapInPrevTail
          ? 'INDEX 00 预间隙位于同物理文件上一轨尾部区间（本轨仍从 INDEX 01 起播）'
          : 'INDEX 00 预间隙位于本轨 INDEX 01 起点之前（本轨从 INDEX 01 起播）'
      }
      : null;
    if (!pcmActive) {
      if (negotiated?.contiguousCue !== true) {
        return Object.freeze({status: 'unknown', route: 'cue-contiguous', reason: 'HELPER_CAPABILITY_UNKNOWN', ...(pregapNote || {})});
      }
      return Object.freeze({status: 'eligible', route: 'cue-contiguous', reason: 'SAME_SOURCE_CUE', ...(pregapNote || {})});
    }
    if (!supportsPcmProcessing(output)) {
      return Object.freeze({status: 'requires-reopen', route: null, reason: 'NON_EXCLUSIVE_OUTPUT'});
    }
    if (dspGaplessEnabled === false) {
      return Object.freeze({status: 'requires-reopen', route: null, reason: 'DSP_GAPLESS_DISABLED', ...(pregapNote || {})});
    }
    if ((from.resolvedPath || to.resolvedPath) && (!fromCap.analyzablePcm || !toCap.analyzablePcm)) {
      return Object.freeze({status: 'blocked', route: null, reason: 'FORMAT_NOT_ANALYZABLE'});
    }
    if (loudnessMode === 'track') {
      return Object.freeze({status: 'requires-reopen', route: null, reason: 'PER_TRACK_LOUDNESS'});
    }
    if (from.editionKey && to.editionKey && from.editionKey !== to.editionKey) {
      return Object.freeze({status: 'requires-reopen', route: null, reason: 'EDITION_CHANGED'});
    }
    if (rateRule) {
      if (!continuousSrcEnabled) {
        return Object.freeze({status: 'requires-reopen', route: null, reason: 'CONTINUOUS_SRC_GATE_DISABLED'});
      }
      return Object.freeze({status: 'needs-measurement', route: 'cue-dsp-src', reason: 'CONTINUOUS_SRC_PEAK_REQUIRED'});
    }
    if (negotiated === null || negotiated?.dspGapless !== 1 || !negotiated?.contiguousCue || (negotiated?.pcmProcessing !== undefined && negotiated.pcmProcessing !== 1)) {
      return Object.freeze({status: 'unknown', route: 'cue-dsp-album-gain', reason: 'HELPER_CAPABILITY_UNKNOWN'});
    }
    return Object.freeze({status: 'eligible', route: 'cue-dsp-album-gain', reason: 'SAME_SOURCE_ALBUM_GAIN', ...(pregapNote || {})});
  }

  // Independent files
  if (pcmActive) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'INDEPENDENT_FILE_DSP_REOPEN'});
  }
  const samePhysicalFile = Boolean(
    (from.resolvedUri && to.resolvedUri && from.resolvedUri === to.resolvedUri) ||
    (from.path && to.path && from.path === to.path && (from.subsong ?? 0) === (to.subsong ?? 0))
  );
  if (samePhysicalFile) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'DUPLICATE_URI_REOPEN'});
  }
  const fromExt = path.extname(fromPath).toLowerCase();
  const toExt = path.extname(toPath).toLowerCase();
  if (!['.flac', '.wav'].includes(fromExt) || fromExt !== toExt) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'CONTAINER_MISMATCH'});
  }
  if (from.sampleRate && to.sampleRate && from.sampleRate !== to.sampleRate) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'SAMPLE_RATE_CHANGED'});
  }
  const fromBits = Number.isInteger(from.validBits) && from.validBits > 0 ? from.validBits : (Number.isInteger(from.bitsPerSample) && from.bitsPerSample > 0 ? from.bitsPerSample : null);
  const toBits = Number.isInteger(to.validBits) && to.validBits > 0 ? to.validBits : (Number.isInteger(to.bitsPerSample) && to.bitsPerSample > 0 ? to.bitsPerSample : null);
  if (fromBits && toBits && fromBits !== toBits) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'BIT_DEPTH_CHANGED'});
  }
  if (from.channels && to.channels && from.channels !== to.channels) {
    return Object.freeze({status: 'requires-reopen', route: null, reason: 'CHANNELS_CHANGED'});
  }
  if (negotiated?.gapless !== true) {
    return Object.freeze({status: 'unknown', route: 'file-gapless', reason: 'HELPER_CAPABILITY_UNKNOWN'});
  }
  return Object.freeze({status: 'eligible', route: 'file-gapless', reason: 'MATCHING_PCM_FILES'});
}

function buildContinuityPreview({
  tracks = [],
  requestedCount = null,
  output = null,
  negotiated = null,
  pcmPreferences = null,
  deemphasisPolicy = 'detect-only',
  peqActive = false,
  peqConfigured = false,
  continuousSrcEnabled = false,
  dspGaplessEnabled = true,
  endLatchTrackId = null,
  endLatchIndex = null,
  libraryRevision = null,
  outputRevision = null,
  evidenceState = 'current',
  retryRequired = false
} = {}) {
  const rawList = Array.isArray(tracks) ? tracks : [];
  const totalRequested = Number.isSafeInteger(requestedCount) && requestedCount >= rawList.length
    ? requestedCount : rawList.length;
  const list = rawList.slice(0, MAX_PREVIEW_TRACKS);
  const truncated = totalRequested > MAX_PREVIEW_TRACKS;
  const boundaries = [];
  const timeline = [];
  const statusCounts = {eligible: 0, 'requires-reopen': 0, 'needs-measurement': 0, blocked: 0, unknown: 0};
  let totalDurationSec = 0;
  let durationComplete = true;

  for (let i = 0; i < list.length; i++) {
    const track = list[i];
    const isMissing = !track || track.missing === true;
    const dur = !isMissing && Number.isFinite(track?.duration) && track.duration > 0 ? track.duration : null;
    if (dur === null) durationComplete = false;
    else totalDurationSec += dur;
    timeline.push(Object.freeze({
      index: i,
      trackId: track?.id ?? null,
      missing: isMissing,
      title: !isMissing && typeof track?.title === 'string' ? track.title : '',
      durationSec: dur,
      work: !isMissing && typeof track?.work === 'string' && track.work.trim() ? track.work.trim() : null,
      ...(Number.isInteger(track?.pregapFrames) && track.pregapFrames > 0 ? {pregapFrames: track.pregapFrames} : {})
    }));
    if (i + 1 < list.length) {
      const verdict = classifyBoundary({
        from: track,
        to: list[i + 1],
        fromIndex: i,
        output,
        negotiated,
        pcmPreferences,
        deemphasisPolicy,
        peqActive,
        peqConfigured,
        continuousSrcEnabled,
        dspGaplessEnabled,
        endLatchTrackId,
        endLatchIndex
      });
      if (Object.hasOwn(statusCounts, verdict.status)) statusCounts[verdict.status] += 1;
      boundaries.push(Object.freeze({
        fromIndex: i,
        toIndex: i + 1,
        fromTrackId: track?.id ?? null,
        toTrackId: list[i + 1]?.id ?? null,
        ...verdict
      }));
    }
  }

  return Object.freeze({
    readOnly: true,
    hardwareMeasured: false,
    continuousSrcEnabled: Boolean(continuousSrcEnabled),
    dspGaplessEnabled: Boolean(dspGaplessEnabled),
    evidenceState: evidenceState === 'stale' ? 'stale' : 'current',
    retryRequired: Boolean(retryRequired),
    libraryRevision,
    outputRevision,
    requestedCount: totalRequested,
    trackCount: list.length,
    truncated,
    statusCounts: Object.freeze(statusCounts),
    totalDurationSec: durationComplete ? totalDurationSec : null,
    timeline: Object.freeze(timeline),
    boundaries: Object.freeze(boundaries)
  });
}

function createContinuousPeakEvidenceResolver({analysis, env = process.env} = {}) {
  return async function resolveContinuousPeakEvidence({segments, pcmPolicy, sourceRate, sourceLayout, context} = {}) {
    if (!continuousSrcCueEnabled(env)) return null;
    if (!analysis || typeof analysis.analyze !== 'function') return null;
    if (!Array.isArray(segments) || segments.length < 2 || !pcmPolicy?.active || pcmPolicy.hasFilter) return null;
    const targetRate = pcmPolicy.rate?.quality !== null ? pcmPolicy.rate.targetRate : null;
    if (!Number.isInteger(targetRate) || !Number.isInteger(sourceRate) || sourceRate <= 0) return null;

    const first = segments[0];
    const last = segments[segments.length - 1];
    const formatCap = classifyAudioFormatCapability(first.path || '');
    const lastStopValid = last.stopNs === -1 || last.stopNs > first.startNs;
    if (!formatCap.analyzablePcm || !first.uri || !first.witness || first.startNs < 0 || !lastStopValid) {
      return null;
    }
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.uri !== first.uri || seg.witness !== first.witness) return null;
      if (i > 0) {
        const prev = segments[i - 1];
        const sampleOk = prev.sampleRange && seg.sampleRange &&
          prev.sampleRange.sampleRate === seg.sampleRange.sampleRate &&
          prev.sampleRange.stopSample === seg.sampleRange.startSample;
        if (!sampleOk) return null;
      }
    }

    let spanSeconds;
    if (last.stopNs === -1) {
      const sr = first.sampleRange?.sampleRate;
      const startSample = first.sampleRange?.startSample;
      const stopSample = last.sampleRange?.stopSample;
      if (!Number.isInteger(sr) || sr <= 0 || !Number.isSafeInteger(startSample) ||
          !Number.isSafeInteger(stopSample) || stopSample <= startSample) {
        return null;
      }
      spanSeconds = (stopSample - startSample) / sr;
    } else {
      spanSeconds = (last.stopNs - first.startNs) / NS_PER_SECOND;
    }
    if (!Number.isFinite(spanSeconds) || spanSeconds <= 0 || spanSeconds > SCAN_MAX_SECONDS) return null;
    const inputFrames = Math.ceil(spanSeconds * sourceRate);
    const outputFrames = Math.ceil(spanSeconds * targetRate);
    if (inputFrames > SCAN_MAX_FRAMES || outputFrames > SCAN_MAX_FRAMES) return null;

    const wholeSpanSegment = {
      path: first.path,
      uri: first.uri,
      witness: first.witness,
      startNs: first.startNs,
      stopNs: last.stopNs
    };
    const analyzed = await analysis.analyze(wholeSpanSegment, {
      signal: context?.signal,
      dsp: {targetRate}
    });
    context?.check?.();
    if (!analyzed || !Number.isFinite(analyzed.truePeakDbtp)) return null;

    const evidence = {
      verified: true,
      continuousHistory: true,
      kind: 'whole-span',
      uri: first.uri,
      witness: first.witness,
      startNs: first.startNs,
      stopNs: last.stopNs,
      sourceRate,
      sourceLayout,
      targetRate,
      profile: pcmMeasurementProfile(targetRate),
      truePeakDbtp: analyzed.truePeakDbtp
    };
    if (!hasCrossBoundaryPeakEvidence({pcmPolicy, segments, sourceRate, sourceLayout, evidence})) {
      return null;
    }
    return evidence;
  };
}

module.exports = {
  SCAN_MAX_FRAMES,
  SCAN_MAX_SECONDS,
  MAX_PREVIEW_TRACKS,
  continuousSrcCueEnabled,
  classifyBoundary,
  buildContinuityPreview,
  createContinuousPeakEvidenceResolver
};
