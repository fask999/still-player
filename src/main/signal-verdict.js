'use strict';

const EXCLUSIVE_MODES = new Set(['wasapi-exclusive', 'alsa-hw']);

function nonZeroCounter(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '' && value.trim() !== '0';
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  return Boolean(value);
}

function validTokenEpoch(submitted) {
  if (!submitted || typeof submitted !== 'object') return false;
  return Number.isSafeInteger(submitted.token) && submitted.token >= 1 &&
    Number.isSafeInteger(submitted.epoch) && submitted.epoch >= 1;
}

function evaluateSignalVerdict(input = {}) {
  const state = input && typeof input === 'object' ? input : {};
  const abxActive = state.abxActive === true || state.abx?.status === 'active' || state.hifiAbx?.status === 'active';
  if (abxActive) {
    return Object.freeze({
      version: 1,
      transport: 'unknown',
      integrity: 'unknown',
      bitPerfect: null,
      evidenceLevel: 'none',
      reasonCodes: Object.freeze(['ABX_ACTIVE']),
      hardwareMeasured: false
    });
  }

  const signal = state.signalPath && typeof state.signalPath === 'object' ? state.signalPath : null;
  const submitted = state.submittedSignalPath && typeof state.submittedSignalPath === 'object' ? state.submittedSignalPath : null;
  const processing = state.pcmProcessing && typeof state.pcmProcessing === 'object' ? state.pcmProcessing : null;
  const policy = state.pcmPolicy && typeof state.pcmPolicy === 'object' ? state.pcmPolicy : null;
  const output = state.output && typeof state.output === 'object' ? state.output : null;
  const dsd = state.dsdTransport && typeof state.dsdTransport === 'object' ? state.dsdTransport : null;
  const abLoop = state.abLoop && typeof state.abLoop === 'object' ? state.abLoop : null;
  const outputHealth = state.outputHealth && typeof state.outputHealth === 'object' ? state.outputHealth : null;

  const transport = dsd?.route === 'dop'
    ? 'dop'
    : (dsd && (dsd.source || dsd.route === 'asio-native'))
      ? 'dsd'
      : (signal || submitted || processing)
        ? 'pcm'
        : 'unknown';

  const inactive = state.available === false ||
    (typeof state.state === 'string' && !['playing', 'paused'].includes(state.state)) ||
    state.pausedHold === true ||
    (state.source && state.source !== 'local');
  if (inactive || state.controlUncertain === true || state.stale === true || state.conflictingSources === true) {
    const reasons = [];
    if (state.controlUncertain === true) reasons.push('CONTROL_UNCERTAIN');
    if (state.stale === true) reasons.push('STALE_STATE');
    if (state.conflictingSources === true) reasons.push('CONFLICTING_SOURCES');
    if (state.pausedHold === true) reasons.push('PAUSED_RELEASED');
    if (!reasons.length) reasons.push('INACTIVE_PLAYBACK');
    return Object.freeze({
      version: 1,
      transport,
      integrity: 'unknown',
      bitPerfect: null,
      evidenceLevel: 'none',
      reasonCodes: Object.freeze(reasons),
      hardwareMeasured: false
    });
  }

  const abLoopBlocked = Boolean(
    abLoop?.active === true ||
    abLoop?.phase === 'active' ||
    abLoop?.phase === 'clearing' ||
    signal?.abLoopProcessing === true
  );

  // DSD / DoP direct transport keeps its dedicated verification contract.
  if (transport === 'dsd' || transport === 'dop') {
    if (abLoopBlocked) {
      return Object.freeze({
        version: 1,
        transport,
        integrity: 'modified',
        bitPerfect: false,
        evidenceLevel: 'submitted',
        reasonCodes: Object.freeze(['AB_LOOP_ACTIVE']),
        hardwareMeasured: false
      });
    }
    const dsdSubmitted = Boolean(
      dsd &&
      dsd.released !== true &&
      (dsd.route === 'dop' || dsd.route === 'asio-native') &&
      nonZeroCounter(dsd.submissions) &&
      nonZeroCounter(dsd.transportFrames) &&
      nonZeroCounter(dsd.sourceBitsSubmitted) &&
      typeof dsd.firstPayload === 'string' && dsd.firstPayload.length > 0
    );
    if (dsdSubmitted) {
      return Object.freeze({
        version: 1,
        transport,
        integrity: 'verified',
        bitPerfect: true,
        evidenceLevel: 'submitted',
        reasonCodes: Object.freeze([]),
        hardwareMeasured: false
      });
    }
    return Object.freeze({
      version: 1,
      transport,
      integrity: 'unknown',
      bitPerfect: null,
      evidenceLevel: 'none',
      reasonCodes: Object.freeze(['DSD_EVIDENCE_MISSING']),
      hardwareMeasured: false
    });
  }

  const mode = submitted?.mode || signal?.mode || output?.mode || null;
  const exclusive = EXCLUSIVE_MODES.has(mode);
  const submission = submitted?.submission && typeof submitted.submission === 'object' ? submitted.submission : null;
  const evidenceLevel = submitted && submission
    ? 'submitted'
    : processing
      ? 'processed'
      : (policy || signal)
        ? 'planned'
        : 'none';

  const reasons = [];
  if (mode && !exclusive) reasons.push('NON_EXCLUSIVE_OUTPUT');
  if (abLoopBlocked) reasons.push('AB_LOOP_ACTIVE');
  if (processing?.srcApplied === true) reasons.push('SRC_APPLIED');
  if (processing?.deemphasisApplied === true || state.deemphasisApplied === true) reasons.push('DEEMPHASIS_APPLIED');
  if (processing?.peqApplied === true || Boolean(state.peqActive)) reasons.push('PEQ_APPLIED');
  const filterBlocked = Boolean(
    policy?.hasFilter === true ||
    policy?.hasAppliedProcessing === true ||
    (processing && (processing.filterApplied === true || Number(processing.peqCount) > 0))
  );
  if (filterBlocked && !reasons.includes('PEQ_APPLIED') && !reasons.includes('DEEMPHASIS_APPLIED')) {
    reasons.push('FILTER_APPLIED');
  }
  const loudnessApplied = Boolean(
    policy?.loudness?.mode &&
    policy.loudness.mode !== 'off' &&
    policy.loudness.status === 'planned' &&
    processing &&
    nonZeroCounter(processing.processedFrames) &&
    (processing.gainApplied === true ||
      (Number.isFinite(policy.loudness.linearGain) && Math.abs(policy.loudness.linearGain - 1) > 1e-12) ||
      (Number.isFinite(policy.loudness.gainDb) && Math.abs(policy.loudness.gainDb) > 1e-9))
  );
  if (loudnessApplied) reasons.push('LOUDNESS_APPLIED');
  if (processing && nonZeroCounter(processing.outputOverFullScaleSamples)) reasons.push('CLIPPING_DETECTED');
  if (submitted?.precisionLoss && submitted.precisionLoss !== 'none') reasons.push('PRECISION_LOSS');
  if (submission) {
    if (submission.silent === true) reasons.push('MUTED');
    if (submission.gainRamp === true) reasons.push('GAIN_RAMP');
    if (Number.isFinite(submission.gainFirst) && Number.isFinite(submission.gainLast) &&
        (submission.gainFirst !== 1 || submission.gainLast !== 1)) {
      reasons.push('NON_UNITY_GAIN');
    }
    if (nonZeroCounter(submission.tpdfSamples)) reasons.push('TPDF_DITHER');
    if (submission.quantization && submission.quantization !== 'none' &&
        !reasons.includes('NON_UNITY_GAIN') && !reasons.includes('TPDF_DITHER')) {
      reasons.push('QUANTIZATION_MODIFIED');
    }
  }
  if (Number.isFinite(state.volumeLimit) && state.volumeLimit < 1) reasons.push('VOLUME_LIMITED');
  if (signal?.bitPerfect === false && !reasons.length) reasons.push('SIGNAL_MODIFIED');

  if (reasons.length) {
    return Object.freeze({
      version: 1,
      transport,
      integrity: 'modified',
      bitPerfect: false,
      evidenceLevel,
      reasonCodes: Object.freeze(reasons),
      hardwareMeasured: false
    });
  }

  // Positive proof required for Bit-Perfect verified.
  if (!exclusive) {
    return Object.freeze({
      version: 1,
      transport,
      integrity: 'unknown',
      bitPerfect: null,
      evidenceLevel,
      reasonCodes: Object.freeze(['OUTPUT_MODE_UNKNOWN']),
      hardwareMeasured: false
    });
  }
  if (!submitted || !submission || !validTokenEpoch(submitted)) {
    return Object.freeze({
      version: 1,
      transport,
      integrity: 'unknown',
      bitPerfect: null,
      evidenceLevel,
      reasonCodes: Object.freeze(['SUBMISSION_EVIDENCE_MISSING']),
      hardwareMeasured: false
    });
  }
  const hasUnityGainProof = submission.silent === false &&
    submission.gainRamp === false &&
    submission.gainFirst === 1 &&
    submission.gainLast === 1;
  const hasZeroDitherProof = submission.tpdfSamples === '0' || submission.tpdfSamples === 0;
  const hasZeroLossProof = submitted.precisionLoss === 'none';
  const hasValidFramesProof = nonZeroCounter(submission.validFrames);
  const outputHealthError = Boolean(outputHealth && (outputHealth.stale === true || outputHealth.status === 'unavailable'));
  // If loudness/processing pipeline is active even at unity gain, cannot prove unmodified unless processing is absent.
  const unprovenProcessing = Boolean(processing && (processing.active === true || nonZeroCounter(processing.processedFrames)));

  if (!hasUnityGainProof || !hasZeroDitherProof || !hasZeroLossProof || !hasValidFramesProof || outputHealthError || unprovenProcessing) {
    const unknownReasons = [];
    if (!hasUnityGainProof) unknownReasons.push('GAIN_PROOF_INCOMPLETE');
    if (!hasZeroDitherProof) unknownReasons.push('DITHER_PROOF_INCOMPLETE');
    if (!hasZeroLossProof) unknownReasons.push('PRECISION_PROOF_INCOMPLETE');
    if (!hasValidFramesProof) unknownReasons.push('NO_SUBMITTED_FRAMES');
    if (outputHealthError) unknownReasons.push('OUTPUT_HEALTH_UNVERIFIED');
    if (unprovenProcessing) unknownReasons.push('PROCESSING_UNPROVEN');
    return Object.freeze({
      version: 1,
      transport,
      integrity: 'unknown',
      bitPerfect: null,
      evidenceLevel,
      reasonCodes: Object.freeze(unknownReasons),
      hardwareMeasured: false
    });
  }

  return Object.freeze({
    version: 1,
    transport,
    integrity: 'verified',
    bitPerfect: true,
    evidenceLevel: 'submitted',
    reasonCodes: Object.freeze([]),
    hardwareMeasured: false
  });
}

module.exports = {evaluateSignalVerdict};
