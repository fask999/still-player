'use strict';


const SETTINGS_VERSION = 1;
const RESAMPLE_QUALITY = 10;
const MIN_TARGET_LUFS = -80;
const MAX_TARGET_LUFS = -5;
const MIN_PEAK_DBTP = -20;
const PEAK_MEASUREMENT_MARGIN_DB = 0.3;
// PCM v1 must match QUANTIZATION_MARGIN in still-pcm-processing.c.
const QUANTIZATION_MARGIN = 6 / 128;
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
  return {version: SETTINGS_VERSION, rateRules: rules, loudness: {mode, targetLufs, truePeakDbtp}};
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
  measurement, sourceKey, albumKey} = {}) {
  const rate = {status: 'follow-source', sourceRate: validRate(sourceRate) ? sourceRate : null,
    targetRate: null, quality: null};
  let loudness = {mode: 'off', status: 'off', gain: 1, gainDb: 0, peakProtection: 'off'};
  const base = {deviceId, rate, loudness, active: false, measurementProfile: null};
  const unable = (status, errorCode = null) => ({...base, loudness, status, errorCode});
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
  const profile = pcmMeasurementProfile(rate.targetRate ?? sourceRate);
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
    status: active ? 'planned' : mode === 'off' ? 'bypass' : 'pending-measurement', errorCode: null};
}

function encodePcmPlan(plan) {
  if (!plan?.active) return null;
  const loudness = plan.loudness.status === 'planned' ? plan.loudness : null;
  return [1, Buffer.from(plan.deviceId, 'utf8').toString('base64'), plan.rate.sourceRate,
    plan.rate.quality === null ? 0 : plan.rate.targetRate, loudness?.mode ?? 'off',
    loudness?.gain ?? 1, loudness?.truePeakDbtp ?? 0, loudness?.inputTruePeakDbtp ?? 0].join('|');
}

function pcmPlansCanContinue(current, next) {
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

module.exports = {MIN_TARGET_LUFS, MAX_TARGET_LUFS, MIN_PEAK_DBTP, normalizePcmPreferences, pcmMeasurementProfile,
  projectPcmMeasurement, resolvePcmPolicy, encodePcmPlan, pcmPlansCanContinue, hasCrossBoundaryPeakEvidence};
