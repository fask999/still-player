'use strict';

const path = require('node:path');

const BOUNDARY_HEALTH_LIMIT = 32;
const DSD_EXT = /^\.(?:dsf|dff)$/iu;
const ANALYZABLE_PCM_EXT = /^\.(?:wav|flac)$/iu;
const OTHER_LOSSLESS_EXT = /^\.(?:aif|aiff|wv|ape|tta|tak|alac)$/iu;
const LOSSY_EXT = /^\.(?:mp3|aac|ogg|oga|opus|wma|mpc|mp2|m4b|webm)$/iu;
const LOSSY_CODEC = /^(?:mp3|aac|ogg|vorbis|opus|wma|mpc|mpeg)$/iu;
const GAIN_EPSILON = 1e-12;

function supportsPcmProcessing(output) {
  return Boolean(
    output &&
    output.mode === 'wasapi-exclusive' &&
    typeof output.id === 'string' &&
    output.id.startsWith('wasapi:')
  );
}

function supportsPcmFilters(output, negotiated, env = process.env) {
  return Boolean(
    supportsPcmProcessing(output) &&
    env?.STILL_PCM_FILTERS !== '0' &&
    negotiated?.pcmProcessing === 1 &&
    negotiated?.pcmFilterPlan === 1 &&
    negotiated?.filteredScan === 1 &&
    negotiated?.peakGuard === 1
  );
}

function classifyAudioFormatCapability(filePath, {codec = null, container = null} = {}) {
  const ext = typeof filePath === 'string' ? path.extname(filePath).toLowerCase() : '';
  const normalizedCodec = typeof codec === 'string' ? codec.trim() : '';
  const normalizedContainer = typeof container === 'string' ? container.trim().toLowerCase() : '';
  const dsd = DSD_EXT.test(ext) || /^(?:dsd|dst|dsf|dff)$/iu.test(normalizedCodec);
  const lossy = !dsd && (LOSSY_CODEC.test(normalizedCodec) || LOSSY_EXT.test(ext));
  const analyzablePcm = !dsd && !lossy && (
    normalizedContainer === 'wave' ||
    normalizedContainer === 'flac' ||
    (!normalizedContainer && ANALYZABLE_PCM_EXT.test(ext))
  );
  const losslessContainer = !dsd && !lossy && (
    analyzablePcm ||
    OTHER_LOSSLESS_EXT.test(ext) ||
    (ext === '.m4a' && /alac/iu.test(normalizedCodec))
  );
  let unsupportedReason = null;
  if (dsd) unsupportedReason = 'dsd';
  else if (lossy) unsupportedReason = 'not-lossless';
  else if (!analyzablePcm) unsupportedReason = losslessContainer ? 'format-not-analyzable' : 'not-lossless';
  return Object.freeze({
    extension: ext || null,
    playable: Boolean(ext || normalizedContainer),
    dsd,
    lossy,
    losslessContainer,
    analyzablePcm,
    filterAnalysisSupported: analyzablePcm,
    unsupportedReason
  });
}

function expectedLinearGain(pcmPolicy) {
  if (!pcmPolicy || typeof pcmPolicy !== 'object') return 1;
  if (pcmPolicy.hasFilter) {
    const total = Number.isFinite(pcmPolicy.totalGain) && pcmPolicy.totalGain > 0
      ? pcmPolicy.totalGain
      : pcmPolicy.peakGuard?.totalGain;
    return Number.isFinite(total) && total > 0 ? total : 1;
  }
  if (pcmPolicy.loudness?.status === 'planned') {
    const gain = pcmPolicy.loudness.gain;
    return Number.isFinite(gain) && gain > 0 ? gain : 1;
  }
  return 1;
}

function expectedLinearGainApplied(pcmPolicy) {
  const gain = expectedLinearGain(pcmPolicy);
  return Number.isFinite(gain) && Math.abs(gain - 1) > GAIN_EPSILON;
}

function buildSignalPathEvidence({
  output = null,
  configured = null,
  planned = null,
  processed = null,
  submitted = null,
  dsdTransport = null
} = {}) {
  const configuredLayer = Object.freeze({
    outputMode: output?.mode ?? 'default',
    exclusiveRoute: Boolean(output && output.mode !== 'default'),
    pcmProcessingSupported: supportsPcmProcessing(output),
    deemphasisPolicy: configured?.deemphasisPolicy ?? 'detect-only',
    peqPresetName: configured?.peq?.presetName ?? null,
    loudnessMode: configured?.loudnessMode ?? 'off'
  });
  const peqBandCount = planned ? (
    Array.isArray(planned.filter?.bands) ? planned.filter.bands.length
      : Array.isArray(planned.filter?.peq?.bands) ? planned.filter.peq.bands.length
        : (typeof planned.filter?.peqSpec === 'string' && planned.filter.peqSpec.trim() && planned.filter.peqSpec.trim() !== '0'
          ? planned.filter.peqSpec.split(';').filter(Boolean).length : 0)
  ) : 0;
  const plannedLayer = planned ? Object.freeze({
    active: Boolean(planned.active),
    hasFilter: Boolean(planned.hasFilter),
    hasAppliedProcessing: Boolean(planned.hasAppliedProcessing),
    deemphasis: planned.filter?.deemphasis ?? 'none',
    peqBandCount,
    srcTargetRate: planned.rate?.quality !== null && Number.isInteger(planned.rate?.targetRate) ? planned.rate.targetRate : null,
    loudnessStatus: planned.loudness?.status ?? 'off',
    expectedLinearGain: expectedLinearGain(planned),
    expectedGainApplied: expectedLinearGainApplied(planned),
    peakGuardActive: Boolean(planned.peakGuard?.active)
  }) : null;
  const processedLayer = processed ? Object.freeze({
    processedFrames: processed.processedFrames ?? '0',
    srcApplied: Boolean(processed.srcApplied),
    gainApplied: Boolean(processed.gainApplied),
    deemphasisApplied: Boolean(processed.deemphasisApplied),
    peqApplied: Boolean(processed.peqApplied),
    rangeMatched: typeof processed.rangeMatched === 'boolean' ? processed.rangeMatched : null,
    endpointVerified: typeof processed.endpointVerified === 'boolean' ? processed.endpointVerified : null
  }) : null;
  const dsdSubmittedVerified = Boolean(
    dsdTransport &&
    (() => {
      try {
        return BigInt(dsdTransport.submissions ?? '0') > 0n &&
          BigInt(dsdTransport.firstSubmitQpc ?? '0') > 0n;
      } catch {
        return false;
      }
    })()
  );
  const submittedLayer = submitted ? Object.freeze({
    mode: submitted.mode ?? null,
    precisionPolicy: submitted.precisionPolicy ?? null,
    precisionLoss: submitted.precisionLoss ?? null,
    verified: true
  }) : dsdTransport ? Object.freeze({
    mode: dsdTransport.route ?? 'dsd',
    precisionPolicy: null,
    precisionLoss: 'none',
    verified: dsdSubmittedVerified
  }) : null;
  return Object.freeze({
    configured: configuredLayer,
    planned: plannedLayer,
    processed: processedLayer,
    submitted: submittedLayer,
    hardwareMeasured: false
  });
}

function diffCounter(after, before) {
  if (after == null || before == null) return null;
  try {
    const delta = BigInt(after) - BigInt(before);
    return delta >= 0n ? delta.toString() : null;
  } catch {
    return null;
  }
}

function createBoundaryHealthRing(limit = BOUNDARY_HEALTH_LIMIT) {
  const max = Number.isInteger(limit) && limit >= 1 && limit <= 256 ? limit : BOUNDARY_HEALTH_LIMIT;
  const items = [];
  let seq = 0;
  let pendingObs = null;

  function evaluateHealthPair(beforeHealth, afterHealth) {
    if (!beforeHealth || !afterHealth) return {observationState: 'unavailable', healthDelta: null};
    const sameOutput = typeof beforeHealth.outputId === 'string' && beforeHealth.outputId.length > 0 &&
      beforeHealth.outputId === afterHealth.outputId;
    const hasOccurrence = beforeHealth.openedOccurrence != null || afterHealth.openedOccurrence != null;
    const sameOpen = !hasOccurrence || (
      Boolean(beforeHealth.openedOccurrence) &&
      beforeHealth.openedOccurrence === afterHealth.openedOccurrence
    );
    const eitherStale = beforeHealth.stale === true || afterHealth.stale === true;
    const HEALTH_SEQ = Symbol.for('still.healthSampleSeq');
    const beforeSeq = Number.isInteger(beforeHealth[HEALTH_SEQ]) ? beforeHealth[HEALTH_SEQ] : beforeHealth.sampleSeq;
    const afterSeq = Number.isInteger(afterHealth[HEALTH_SEQ]) ? afterHealth[HEALTH_SEQ] : afterHealth.sampleSeq;
    const sameSample = beforeHealth === afterHealth || (
      Number.isInteger(beforeSeq) &&
      Number.isInteger(afterSeq) &&
      afterSeq <= beforeSeq
    );
    if (!sameOutput || eitherStale) return {observationState: 'unavailable', healthDelta: null};
    if (!sameOpen) return {observationState: 'reset', healthDelta: null};
    if (sameSample) return {observationState: 'pending', healthDelta: null};
    const delta = {
      submittedFrames: diffCounter(afterHealth.submittedFrames, beforeHealth.submittedFrames),
      unexpectedZeroFillFrames: diffCounter(afterHealth.unexpectedZeroFillFrames, beforeHealth.unexpectedZeroFillFrames),
      xrunCount: diffCounter(afterHealth.xrunCount, beforeHealth.xrunCount),
      driverTimeouts: diffCounter(afterHealth.driverTimeouts, beforeHealth.driverTimeouts)
    };
    const hasAnyDelta = Object.values(delta).some(v => v !== null);
    return hasAnyDelta
      ? {observationState: 'observed', healthDelta: Object.freeze(delta)}
      : {observationState: 'pending', healthDelta: null};
  }

  function record({
    kind,
    fromToken = null,
    toToken = null,
    fromEpoch = null,
    toEpoch = null,
    epoch = null,
    reusedOutput = false,
    processing = null,
    beforeHealth = null,
    afterHealth = null,
    releaseEvidence = null,
    at = Date.now()
  } = {}) {
    if (typeof kind !== 'string' || !kind) return null;
    seq += 1;
    pendingObs = null;
    const {observationState, healthDelta} = evaluateHealthPair(beforeHealth, afterHealth);
    const resolvedToEpoch = Number.isInteger(toEpoch) ? toEpoch : (Number.isInteger(epoch) ? epoch : null);
    const entry = Object.freeze({
      seq,
      at: Number.isFinite(at) ? Math.floor(at) : Date.now(),
      kind,
      fromToken: Number.isInteger(fromToken) ? fromToken : null,
      toToken: Number.isInteger(toToken) ? toToken : null,
      fromEpoch: Number.isInteger(fromEpoch) ? fromEpoch : null,
      toEpoch: resolvedToEpoch,
      epoch: resolvedToEpoch,
      reusedOutput: Boolean(reusedOutput),
      observationState,
      processing: processing ? Object.freeze({
        active: Boolean(processing.active),
        hasFilter: Boolean(processing.hasFilter),
        srcApplied: Boolean(processing.srcApplied),
        gainApplied: Boolean(processing.gainApplied)
      }) : null,
      healthDelta,
      releaseEvidence: typeof releaseEvidence === 'string' && releaseEvidence ? releaseEvidence : null
    });
    items.push(entry);
    if (items.length > max) items.splice(0, items.length - max);
    if (observationState === 'pending' && beforeHealth) {
      pendingObs = {seq, beforeHealth};
    }
    return entry;
  }

  function observeHealth(afterHealth) {
    if (!pendingObs || !afterHealth) return false;
    const idx = items.findIndex(item => item.seq === pendingObs.seq);
    if (idx < 0) { pendingObs = null; return false; }
    const evaluated = evaluateHealthPair(pendingObs.beforeHealth, afterHealth);
    if (evaluated.observationState === 'pending') return false;
    items[idx] = Object.freeze({
      ...items[idx],
      observationState: evaluated.observationState,
      healthDelta: evaluated.healthDelta
    });
    pendingObs = null;
    return evaluated.observationState === 'observed';
  }

  function list() {
    return Object.freeze(items.slice());
  }

  function clear() {
    items.length = 0;
    pendingObs = null;
  }

  return {record, observeHealth, list, clear, limit: max};
}

module.exports = {
  BOUNDARY_HEALTH_LIMIT,
  supportsPcmProcessing,
  supportsPcmFilters,
  classifyAudioFormatCapability,
  expectedLinearGain,
  expectedLinearGainApplied,
  buildSignalPathEvidence,
  createBoundaryHealthRing
};
