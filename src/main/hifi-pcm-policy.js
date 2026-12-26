'use strict';

const {createHash} = require('node:crypto');

const SETTINGS_VERSION = 1;
const RESAMPLE_QUALITY = 10;
const MIN_TARGET_LUFS = -80;
const MAX_TARGET_LUFS = -5;
const MIN_PEAK_DBTP = -20;
const PEAK_MEASUREMENT_MARGIN_DB = 0.3;
// PCM v1 must match QUANTIZATION_MARGIN in still-pcm-processing.c.
const QUANTIZATION_MARGIN = 6 / 128;
const FILTER_CURVE_ID = 'deemph-44100-minphase-v1';
const FILTER_DOMAIN = 'filtered-pcm-v2';
const PEQ_TYPES = new Set(['PK', 'LS', 'HS']);
const defaultLoudness = Object.freeze({mode: 'off', targetLufs: -18, truePeakDbtp: -1});
const rateModes = new Set(['off', 'follow', 'fixed']);
const loudnessModes = new Set(['off', 'track', 'album']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, low, high) => Number.isFinite(value) && value >= low && value <= high;
const validRate = value => Number.isInteger(value) && value > 0 && value <= 768000;
const validKey = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const stableDevice = value => typeof value === 'string' && value.startsWith('wasapi:') &&
  value.length > 7 && Buffer.byteLength(value) <= 1024 && !/[\x00-\x1f\x7f\ufffd]/u.test(value) &&
  Buffer.from(value, 'utf8').toString('utf8') === value;
const amplitude = db => 10 ** (db / 20);
const decibels = gain => 20 * Math.log10(gain);
const inactivePeakGuard = () => ({active: false, ceilingDbtp: null, measuredPeakDbtp: null, effectivePeak: null,
  protectiveGain: null, protectiveGainDb: null, cacheDomain: null});
function formatWireNumber(value) {
  if (!Number.isFinite(value) || Object.is(value, -0) || value === 0) return '0';
  return value.toExponential(16);
}
function planDigestHex(prefix) {
  return createHash('sha256').update(`still-pcm-plan-v2|${prefix}`, 'utf8').digest('hex');
}
function interpretFilters(filters, sourceRate, outputRate, channels) {
  if (filters == null) return {hasFilter: false, deemphasis: 'none', preampDb: 0, peqSpec: '0', bands: []};
  if (!record(filters)) return {hasFilter: true, errorCode: 'PCM_INVALID_PLAN'};
  const deemphasis = filters.deemphasis ?? 'none';
  if (deemphasis !== 'none' && deemphasis !== FILTER_CURVE_ID) return {hasFilter: true, errorCode: 'PCM_INVALID_PLAN'};
  if (deemphasis !== 'none' && (sourceRate !== 44100 || (channels != null && channels !== 2)))
    return {hasFilter: true, errorCode: 'PCM_INVALID_PLAN'};
  const peq = filters.peq ?? null;
  if (peq == null)
    return {hasFilter: deemphasis !== 'none', deemphasis, preampDb: 0, peqSpec: '0', bands: []};
  const fcMax = Math.min(20000, 0.45 * outputRate);
  if (!record(peq) || !bounded(peq.preampDb, -24, 0) || !Array.isArray(peq.bands) ||
      peq.bands.length < 1 || peq.bands.length > 10 || !Number.isFinite(outputRate))
    return {hasFilter: true, errorCode: 'PCM_INVALID_PLAN'};
  const bands = [];
  for (const band of peq.bands) {
    if (!record(band) || !PEQ_TYPES.has(band.type) || !bounded(band.fc, 20, fcMax) ||
        !bounded(band.gainDb, -12, 12) || !bounded(band.q, 0.25, 10))
      return {hasFilter: true, errorCode: 'PCM_INVALID_PLAN'};
    bands.push({type: band.type, fc: band.fc, gainDb: band.gainDb, q: band.q});
  }
  return {hasFilter: true, deemphasis, preampDb: peq.preampDb, bands,
    peqSpec: bands.map(band => [band.type, band.fc, band.gainDb, band.q].join(',')).join(';')};
}
function readLinearPeak(measurement) {
  if (!measurement) return {missing: true};
  if (!record(measurement)) return {illegal: true};
  if (measurement.cacheDomain != null && measurement.cacheDomain !== FILTER_DOMAIN) return {illegal: true};
  if (typeof measurement.measurement?.profile === 'string' && measurement.measurement.profile.startsWith('gst-pcm-v1'))
    return {illegal: true};
  const hasEffective = Object.hasOwn(measurement, 'effectiveTruePeak') && measurement.effectiveTruePeak !== undefined;
  const hasTrue = Object.hasOwn(measurement, 'truePeak') && measurement.truePeak !== undefined;
  const hasSample = Object.hasOwn(measurement, 'samplePeak') && measurement.samplePeak !== undefined;
  const hasBoundary = Object.hasOwn(measurement, 'boundaryPeakBound') && measurement.boundaryPeakBound !== undefined;
  if (hasEffective && (!Number.isFinite(measurement.effectiveTruePeak) || measurement.effectiveTruePeak < 0 || measurement.effectiveTruePeak > 1e6))
    return {illegal: true};
  if (hasTrue && (!Number.isFinite(measurement.truePeak) || measurement.truePeak < 0 || measurement.truePeak > 1e6))
    return {illegal: true};
  if (hasSample && (!Number.isFinite(measurement.samplePeak) || measurement.samplePeak < 0 || measurement.samplePeak > 1e6))
    return {illegal: true};
  if (hasBoundary && (!Number.isFinite(measurement.boundaryPeakBound) || measurement.boundaryPeakBound < 0 || measurement.boundaryPeakBound > 1e6))
    return {illegal: true};
  if (!hasEffective) return {missing: true};
  const peak = measurement.effectiveTruePeak;
  if ((hasTrue && peak + 1e-12 < measurement.truePeak) ||
      (hasSample && peak + 1e-12 < measurement.samplePeak) ||
      (hasBoundary && peak + 1e-12 < measurement.boundaryPeakBound))
    return {illegal: true};
  if (hasTrue && measurement.truePeak === 0 && peak > 0) return {illegal: true};
  if (measurement.silent === true || peak === 0) {
    if (peak !== 0 || (hasTrue && measurement.truePeak !== 0) ||
        (hasSample && measurement.samplePeak !== 0) || (hasBoundary && measurement.boundaryPeakBound !== 0))
      return {illegal: true};
    return {peak: 0, silent: true};
  }
  return {peak, silent: false};
}
function evaluatePeakGuard({loudnessMode, ceilingDbtp, preampDb, integratedLufs, targetLufs, peak, silent}) {
  const T = Number.isFinite(ceilingDbtp) ? Math.min(-1, ceilingDbtp) : -1;
  const A = amplitude(T - PEAK_MEASUREMENT_MARGIN_DB) - QUANTIZATION_MARGIN;
  if (!(A > 0)) return {errorCode: 'PCM_INVALID_PLAN'};
  const safePreamp = Number.isFinite(preampDb) ? preampDb : 0;
  const requestedGainDb = loudnessMode === 'off' ? safePreamp :
    (Number.isFinite(integratedLufs) && Number.isFinite(targetLufs) ? (targetLufs - integratedLufs) + safePreamp : null);
  const D = requestedGainDb == null ? null : amplitude(requestedGainDb);
  if (D == null) return {pending: true, T, A};
  if (!(D > 0) || !Number.isFinite(D)) return {errorCode: 'PCM_INVALID_PLAN'};
  if (silent || peak === 0) return {T, A, D, P: 0, totalGain: D, protectiveGain: 1, requestedGainDb};
  if (!Number.isFinite(peak) || peak <= 0) return {errorCode: 'PCM_INVALID_PLAN'};
  const ratio = A / peak;
  const totalGain = Math.min(D, ratio);
  return {T, A, D, P: peak, totalGain, protectiveGain: D > 0 ? totalGain / D : 1, ratio, requestedGainDb};
}

function policyError(code, message) {
  return Object.assign(new TypeError(message), {code});
}

function normalizePcmPreferences(value) {
  if (value == null) value = {version: SETTINGS_VERSION};
  if (!record(value) || value.version !== SETTINGS_VERSION)
    throw policyError('PCM_INVALID_SETTINGS', 'PCM 设置版本无效。');
  const rateRules = value.rateRules === undefined ? [] : value.rateRules;
  if (!Array.isArray(rateRules) || rateRules.length > 1024)
    throw policyError('PCM_INVALID_RULE', '采样率规则列表无效。');
  const known = new Set();
  const rules = Array.from(rateRules, rule => {
    if (!record(rule) || !stableDevice(rule.deviceId) || !validRate(rule.sourceRate) || !rateModes.has(rule.mode) ||
        (rule.mode === 'fixed' ? !validRate(rule.targetRate) : Object.hasOwn(rule, 'targetRate')))
      throw policyError('PCM_INVALID_RULE', '采样率规则须绑定具体 WASAPI 独占设备、解码源率和有效目标。');
    const key = JSON.stringify([rule.deviceId, rule.sourceRate]);
    if (known.has(key))
      throw policyError('PCM_CONFLICTING_RULES', '同一设备与源采样率只能有一条规则。');
    known.add(key);
    const {deviceId, sourceRate, mode, targetRate} = rule;
    return mode === 'fixed' ? {deviceId, sourceRate, mode, targetRate} : {deviceId, sourceRate, mode};
  });
  const loudness = value.loudness === undefined ? defaultLoudness : value.loudness;
  if (!record(loudness) || !loudnessModes.has(loudness.mode) ||
      !bounded(loudness.targetLufs, MIN_TARGET_LUFS, MAX_TARGET_LUFS) ||
      !bounded(loudness.truePeakDbtp, MIN_PEAK_DBTP, 0))
    throw policyError('PCM_INVALID_LOUDNESS', '响度目标或真峰天花板无效。');
  const {mode, targetLufs, truePeakDbtp} = loudness;
  const normalized = {version: SETTINGS_VERSION, rateRules: rules, loudness: {mode, targetLufs, truePeakDbtp}};
  if (record(value.filters)) normalized.filters = value.filters;
  return normalized;
}

function pcmMeasurementProfile(rate) {
  return validRate(rate) ? `gst-pcm-v1:f64:q10:${rate}` : null;
}

function segmentFrame(ns, rate) {
  return Number((BigInt(ns) * BigInt(rate) + 500000000n) / 1000000000n);
}

function trackMatches(row, member) {
  const {segment, sourceRate, profile, sourceLayout} = member || {};
  const startNs = segment?.startNs ?? 0;
  const stopNs = segment?.stopNs ?? -1;
  if (!segment || typeof segment.witness !== 'string' || !segment.witness || !validRate(sourceRate) ||
      typeof profile !== 'string' || !record(row?.measurement) ||
      !Number.isSafeInteger(startNs) || startNs < 0 || !Number.isSafeInteger(stopNs) ||
      (stopNs !== -1 && stopNs <= startNs) ||
      !record(row?.range) || row.fileWitness !== segment.witness || row.source?.rate !== sourceRate ||
      !Array.isArray(row.source.layout) || !row.source.layout.length ||
      (sourceLayout !== undefined && JSON.stringify(sourceLayout) !== JSON.stringify(row.source.layout)) ||
      row.range.requestedStartNs !== startNs || row.range.requestedStopNs !== stopNs ||
      row.range.startFrame !== segmentFrame(startNs, sourceRate) ||
      !Number.isSafeInteger(row.range.endFrame) || row.range.endFrame <= row.range.startFrame ||
      !Number.isSafeInteger(row.source.totalFrames) || row.range.endFrame > row.source.totalFrames ||
      row.range.endFrame !== (stopNs === -1 ? row.source.totalFrames : segmentFrame(stopNs, sourceRate)) ||
      row.range.frames !== row.range.endFrame - row.range.startFrame ||
      row.measurement.profile !== profile || pcmMeasurementProfile(row.measurement.rate) !== profile ||
      row.measurement.resampled !== (row.measurement.rate !== sourceRate) || !validKey(row.key)) return false;
  return true;
}

// Project only analysis results from the current witnessed request. For an
// album, orderedMembers describes every member's independently resolved route.
function projectPcmMeasurement({mode, analysis, segment, sourceRate, profile, sourceLayout,
  orderedMembers, memberIndex} = {}) {
  const current = {segment, sourceRate, profile, sourceLayout};
  if (mode === 'track' && trackMatches(analysis, current))
    return {scope: mode, key: analysis.key, sourceKey: analysis.key, profile,
      integratedLufs: analysis.integratedLufs, truePeakDbtp: analysis.truePeakDbtp};
  if (mode !== 'album' || !validKey(analysis?.key) || analysis.measurement?.scope !== 'album' ||
      !Array.isArray(orderedMembers) || !Array.isArray(analysis.tracks) ||
      !Array.isArray(analysis.measurement.profiles) || orderedMembers.length !== analysis.tracks.length ||
      orderedMembers.length !== analysis.measurement.profiles.length || !Number.isInteger(memberIndex) ||
      memberIndex < 0 || memberIndex >= orderedMembers.length) return null;
  for (const [index, track] of analysis.tracks.entries()) {
    if (!trackMatches(track, orderedMembers[index]) ||
        track.measurement.profile !== analysis.measurement.profiles[index]) return null;
  }
  const track = analysis.tracks[memberIndex];
  if (!trackMatches(track, current)) return null;
  return {scope: mode, key: analysis.key, sourceKey: track.key, profile,
    integratedLufs: analysis.integratedLufs, truePeakDbtp: analysis.truePeakDbtp};
}

function resolvePcmPolicy({preferences, deviceId, sourceRate, transport = 'pcm', endpoint,
  measurement, sourceKey, albumKey, filters, channels} = {}) {
  const rate = {status: 'follow-source', sourceRate: validRate(sourceRate) ? sourceRate : null,
    targetRate: null, quality: null};
  let loudness = {mode: 'off', status: 'off', gain: 1, gainDb: 0, peakProtection: 'off'};
  let hasFilter = false, needsPeakEvidence = false, hasAppliedProcessing = false, filter = null;
  let peakGuard = inactivePeakGuard();
  const flags = () => ({hasFilter, needsPeakEvidence, hasAppliedProcessing, peakGuard, filter});
  const base = {deviceId, rate, loudness, active: false, measurementProfile: null};
  const unable = (status, errorCode = null) => ({...base, loudness, status, errorCode, ...flags()});
  if (transport === 'dsd' || transport === 'dop') return unable('not-pcm');
  if (transport !== 'pcm') return unable('invalid', 'PCM_INVALID_TRANSPORT');
  let settings;
  try {settings = normalizePcmPreferences(preferences);}
  catch (error) {return unable('invalid', error.code);}
  const {mode, targetLufs, truePeakDbtp} = settings.loudness;
  if (mode !== 'off') {
    loudness = {...loudness, mode, targetLufs, truePeakDbtp, status: 'pending-measurement', peakProtection: 'unverified'};
  }
  if (endpoint && (endpoint.id !== deviceId || endpoint.available === false))
    return unable('device-changed', 'PCM_DEVICE_CHANGED');
  if (!stableDevice(deviceId)) {
    if (mode === 'off') return unable('bypass');
    return unable('unsupported-output', 'PCM_ROUTE_UNSUPPORTED');
  }
  if (!validRate(sourceRate)) {
    rate.status = 'source-rate-unknown';
    return unable('pending-source-rate');
  }

  const rule = settings.rateRules.find(item => item.deviceId === deviceId && item.sourceRate === sourceRate);
  if (rule?.mode === 'off') rate.status = 'disabled';
  if (rule?.mode === 'fixed') {
    rate.targetRate = rule.targetRate;
    rate.status = 'fixed-same-rate';
    if (Array.isArray(endpoint?.supportedRates) && !endpoint.supportedRates.includes(rule.targetRate)) {
      rate.status = 'unsupported-target';
      return unable('unsupported-target', 'PCM_TARGET_RATE_UNSUPPORTED');
    }
    if (rule.targetRate !== sourceRate) {
      rate.status = 'pending-open';
      rate.quality = RESAMPLE_QUALITY;
    }
  }
  const outputRate = rate.targetRate ?? sourceRate;
  const interpreted = interpretFilters(filters, sourceRate, outputRate, channels);
  const profile = interpreted.hasFilter ? `${FILTER_DOMAIN}:${outputRate}` : pcmMeasurementProfile(outputRate);
  if (interpreted.errorCode) {
    hasFilter = true;
    needsPeakEvidence = true;
    return unable('invalid', interpreted.errorCode);
  }
  if (interpreted.hasFilter) {
    hasFilter = true;
    needsPeakEvidence = true;
    filter = {deemphasis: interpreted.deemphasis, preampDb: interpreted.preampDb, peqSpec: interpreted.peqSpec,
      bands: interpreted.bands};
    const linear = readLinearPeak(measurement);
    const loudnessReady = mode === 'off' || (bounded(measurement?.integratedLufs, -100, 120) &&
      measurement?.scope === mode);
    if (linear.missing || (mode !== 'off' && !loudnessReady))
      return {...base, loudness, active: false, measurementProfile: profile, status: 'pending-measurement',
        errorCode: null, ...flags()};
    if (linear.illegal) return unable('invalid', 'PCM_INVALID_PLAN');
    const guarded = evaluatePeakGuard({loudnessMode: mode, ceilingDbtp: truePeakDbtp, preampDb: interpreted.preampDb,
      integratedLufs: measurement?.integratedLufs, targetLufs, peak: linear.peak, silent: linear.silent});
    if (guarded.errorCode) return unable('invalid', guarded.errorCode);
    if (guarded.pending)
      return {...base, loudness, active: false, measurementProfile: profile, status: 'pending-measurement',
        errorCode: null, ...flags()};
    const protectiveGainDb = guarded.P > 0 ? decibels(guarded.totalGain) - decibels(guarded.D) : 0;
    peakGuard = {active: true, ceilingDbtp: guarded.T, measuredPeakDbtp: guarded.P > 0 ? decibels(guarded.P) : 'silent',
      effectivePeak: guarded.P, protectiveGain: guarded.totalGain, protectiveGainDb, cacheDomain: FILTER_DOMAIN};
    hasAppliedProcessing = true;
    loudness = {...loudness, status: mode === 'off' ? 'off' : 'planned', gain: guarded.totalGain,
      gainDb: decibels(guarded.totalGain), peakProtection: guarded.totalGain < guarded.D ? 'gain-limited' : 'headroom-reserved',
      ...(mode !== 'off' ? {integratedLufs: measurement.integratedLufs, inputTruePeakDbtp: decibels(Math.max(guarded.P, 1e-12)),
        requestedGainDb: guarded.requestedGainDb, truePeakDbtp} : {})};
    return {...base, loudness, active: true, measurementProfile: profile, status: 'planned', errorCode: null,
      totalGain: guarded.totalGain, ...flags()};
  }
  const expectedKey = mode === 'album' ? albumKey : sourceKey;
  const hasEvidence = mode !== 'off' && validKey(expectedKey) && validKey(sourceKey) &&
    measurement?.scope === mode && measurement.key === expectedKey && measurement.sourceKey === sourceKey &&
    measurement.profile === profile && bounded(measurement.integratedLufs, -100, 120) &&
    bounded(measurement.truePeakDbtp, -180, 120);
  if (hasEvidence) {
    const {integratedLufs, truePeakDbtp: inputTruePeakDbtp} = measurement;
    const requestedGainDb = targetLufs - integratedLufs;
    const protectedPeak = Math.max(1e-9, amplitude(truePeakDbtp - PEAK_MEASUREMENT_MARGIN_DB) - QUANTIZATION_MARGIN);
    const peakGainDb = decibels(protectedPeak) - inputTruePeakDbtp;
    const gainDb = Math.min(requestedGainDb, peakGainDb);
    loudness = {...loudness, status: 'planned', integratedLufs, inputTruePeakDbtp, requestedGainDb, gainDb,
      gain: amplitude(gainDb), peakProtection: peakGainDb < requestedGainDb ? 'gain-limited' : 'headroom-reserved'};
  }
  const active = rate.quality !== null || hasEvidence;
  return {...base, loudness, active, measurementProfile: profile,
    status: active ? 'planned' : mode === 'off' ? 'bypass' : 'pending-measurement', errorCode: null, ...flags()};
}

function encodePlanV2(plan) {
  const outputRate = plan.rate.quality !== null ? plan.rate.targetRate : plan.rate.sourceRate;
  const silent = plan.peakGuard?.measuredPeakDbtp === 'silent' || plan.peakGuard?.effectivePeak === 0;
  let gain = plan.totalGain;
  let gainText = formatWireNumber(gain);
  const measuredText = silent ? 'silent' : formatWireNumber(plan.peakGuard.measuredPeakDbtp);
  const ceilingText = formatWireNumber(plan.peakGuard.ceilingDbtp);
  if (!silent) {
    const limit = amplitude(plan.peakGuard.ceilingDbtp - PEAK_MEASUREMENT_MARGIN_DB) - QUANTIZATION_MARGIN;
    if (amplitude(Number(measuredText)) * Number(gainText) > limit * (1 + 1e-12)) {
      gain *= 1 - 1e-9;
      gainText = formatWireNumber(gain);
    }
  }
  const parts = ['2', Buffer.from(plan.deviceId, 'utf8').toString('base64'), String(plan.rate.sourceRate),
    String(outputRate), plan.filter.deemphasis, plan.filter.peqSpec, formatWireNumber(plan.filter.preampDb),
    plan.loudness.mode === 'track' || plan.loudness.mode === 'album' ? plan.loudness.mode : 'off',
    gainText, ceilingText, measuredText];
  return parts.concat(planDigestHex(parts.join('|'))).join('|');
}

function encodePcmPlan(plan) {
  if (!plan?.active) return null;
  if (plan.hasFilter) return plan.hasAppliedProcessing ? encodePlanV2(plan) : null;
  const loudness = plan.loudness.status === 'planned' ? plan.loudness : null;
  return [1, Buffer.from(plan.deviceId, 'utf8').toString('base64'), plan.rate.sourceRate,
    plan.rate.quality === null ? 0 : plan.rate.targetRate, loudness?.mode ?? 'off',
    loudness?.gain ?? 1, loudness?.truePeakDbtp ?? 0, loudness?.inputTruePeakDbtp ?? 0].join('|');
}

function pcmPlansCanContinue(current, next) {
  if (current?.hasFilter || next?.hasFilter || current?.hasAppliedProcessing || next?.hasAppliedProcessing)
    return false;
  // A segmented pipeline shares the resampler history and measurement boundary.
  // Only unprocessed routes can use P0 continuation today.
  return !!current && !!next && !current.active && !next.active && !current.errorCode && !next.errorCode &&
    current.deviceId === next.deviceId && current.rate.sourceRate === next.rate.sourceRate &&
    current.status !== 'not-pcm' && next.status !== 'not-pcm';
}

function hasCrossBoundaryPeakEvidence({pcmPolicy, segments, sourceRate, sourceLayout, evidence} = {}) {
  if (!pcmPolicy || pcmPolicy.rate?.quality === null) return true;
  if (!record(evidence) || !Array.isArray(segments) || segments.length < 2) return false;
  const first = segments[0], last = segments.at(-1);
  const expectedProfile = pcmMeasurementProfile(pcmPolicy.rate.targetRate);
  if (!expectedProfile || evidence.verified !== true || evidence.continuousHistory !== true) return false;
  if (evidence.kind !== 'whole-span' && evidence.kind !== 'equivalent-upper-bound') return false;
  if (evidence.profile !== expectedProfile || evidence.sourceRate !== sourceRate) return false;
  if (!Array.isArray(sourceLayout) || !sourceLayout.length || !Array.isArray(evidence.sourceLayout) ||
      JSON.stringify(sourceLayout) !== JSON.stringify(evidence.sourceLayout)) return false;
  if (typeof first?.witness !== 'string' || !first.witness || typeof first?.uri !== 'string' || !first.uri ||
      evidence.uri !== first.uri || evidence.witness !== first.witness) return false;
  if (!Number.isSafeInteger(first.startNs) || first.startNs < 0 ||
      !Number.isSafeInteger(last?.stopNs) || (last.stopNs !== -1 && last.stopNs <= first.startNs)) return false;
  if (evidence.startNs !== first.startNs || evidence.stopNs !== last.stopNs) return false;
  if (!bounded(evidence.truePeakDbtp, -180, 120)) return false;
  if (evidence.kind === 'equivalent-upper-bound' && !bounded(evidence.marginDb, 0, 20)) return false;
  if (pcmPolicy.loudness?.status === 'planned') {
    const bound = evidence.kind === 'equivalent-upper-bound'
      ? evidence.truePeakDbtp + evidence.marginDb
      : evidence.truePeakDbtp;
    if (!bounded(pcmPolicy.loudness.inputTruePeakDbtp, -180, 120) ||
        bound > pcmPolicy.loudness.inputTruePeakDbtp + 1e-9) return false;
  }
  return true;
}

module.exports = {MIN_TARGET_LUFS, MAX_TARGET_LUFS, MIN_PEAK_DBTP, FILTER_CURVE_ID, FILTER_DOMAIN,
  QUANTIZATION_MARGIN, PEAK_MEASUREMENT_MARGIN_DB, normalizePcmPreferences, pcmMeasurementProfile,
  projectPcmMeasurement, resolvePcmPolicy, encodePcmPlan, pcmPlansCanContinue, hasCrossBoundaryPeakEvidence,
  interpretFilters, evaluatePeakGuard, planDigestHex, formatWireNumber};
