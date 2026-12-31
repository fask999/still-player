'use strict';

const POLE_EPSILON = 1e-6;
const MIN_FREQUENCY_HZ = 20;
const MAX_FREQUENCY_HZ = 20000;
const NYQUIST_SAFETY_RATIO = 0.45;
const VALID_TYPES = new Set(['PK', 'LS', 'HS']);

function maxAllowedFrequency(sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return MAX_FREQUENCY_HZ;
  return Math.min(MAX_FREQUENCY_HZ, sampleRate * NYQUIST_SAFETY_RATIO);
}

function normalizePeqBandType(rawType) {
  const upper = String(rawType || '').trim().toUpperCase();
  if (upper === 'LSC') return 'LS';
  if (upper === 'HSC') return 'HS';
  return VALID_TYPES.has(upper) ? upper : null;
}

// Mirrors native/gstreamer/still-pcm-filter.c:104-126 (RBJ explicit Q form).
function designBiquadCoeffs(band, sampleRate = 48000) {
  const type = normalizePeqBandType(band?.type);
  const fs = Number(sampleRate);
  const fc = Number(band?.fc);
  const gainDb = Number(band?.gainDb);
  const q = Number(band?.q);
  if (!type || !Number.isFinite(fs) || fs < 8000 ||
      !Number.isFinite(fc) || fc < MIN_FREQUENCY_HZ || fc > maxAllowedFrequency(fs) ||
      !Number.isFinite(gainDb) || gainDb < -12 || gainDb > 12 ||
      !Number.isFinite(q) || q < 0.25 || q > 10) {
    return null;
  }
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW = Math.cos(w0);
  const sinW = Math.sin(w0);
  const A = Math.pow(10, gainDb / 40);
  const alpha = sinW / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'PK') {
    b0 = 1 + alpha * A;
    b1 = -2 * cosW;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW;
    a2 = 1 - alpha / A;
  } else if (type === 'LS') {
    const sA = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * cosW + sA);
    b1 = 2 * A * ((A - 1) - (A + 1) * cosW);
    b2 = A * ((A + 1) - (A - 1) * cosW - sA);
    a0 = (A + 1) + (A - 1) * cosW + sA;
    a1 = -2 * ((A - 1) + (A + 1) * cosW);
    a2 = (A + 1) + (A - 1) * cosW - sA;
  } else {
    const sA = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cosW + sA);
    b1 = -2 * A * ((A - 1) + (A + 1) * cosW);
    b2 = A * ((A + 1) + (A - 1) * cosW - sA);
    a0 = (A + 1) - (A - 1) * cosW + sA;
    a1 = 2 * ((A - 1) - (A + 1) * cosW);
    a2 = (A + 1) - (A - 1) * cosW - sA;
  }
  if (!Number.isFinite(a0) || Math.abs(a0) < 1e-18) return null;
  const coeffs = {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0
  };
  const stable = Math.abs(coeffs.a2) < 1 - POLE_EPSILON &&
    Math.abs(coeffs.a1) < 1 + coeffs.a2 - POLE_EPSILON;
  if (!stable || !Object.values(coeffs).every(Number.isFinite)) return null;
  return Object.freeze(coeffs);
}

function validateBandsForSampleRate(bands, sampleRate) {
  const limit = maxAllowedFrequency(sampleRate);
  const violations = [];
  if (!Array.isArray(bands)) return {ok: false, limit, violations: [{index: 0, reason: 'bands-not-array'}]};
  bands.forEach((band, index) => {
    const fc = Number(band?.fc);
    if (!Number.isFinite(fc) || fc < MIN_FREQUENCY_HZ || fc > limit) {
      violations.push({index, fc, limit, reason: 'frequency-out-of-range'});
      return;
    }
    if (!designBiquadCoeffs(band, sampleRate)) {
      violations.push({index, fc, limit, reason: 'invalid-or-unstable'});
    }
  });
  return {ok: violations.length === 0, limit, violations};
}

function evaluatePeqResponse(bands, preampDb = 0, sampleRate = 48000, points = 160) {
  const fs = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : 48000;
  const pre = Number.isFinite(preampDb) ? preampDb : 0;
  const sections = (Array.isArray(bands) ? bands : []).map(b => designBiquadCoeffs(b, fs)).filter(Boolean);
  const count = Math.max(16, Math.min(512, Math.round(Number(points) || 160)));
  const limit = maxAllowedFrequency(fs);
  const logMin = Math.log10(MIN_FREQUENCY_HZ);
  const logMax = Math.log10(MAX_FREQUENCY_HZ);
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const freq = Math.pow(10, logMin + (logMax - logMin) * t);
    if (freq > limit) {
      out.push({freq, db: null, outOfBand: true});
      continue;
    }
    const w = (2 * Math.PI * freq) / fs;
    const cw = Math.cos(w), sw = Math.sin(w);
    const c2w = Math.cos(2 * w), s2w = Math.sin(2 * w);
    let db = pre;
    for (const s of sections) {
      const nr = s.b0 + s.b1 * cw + s.b2 * c2w;
      const ni = -(s.b1 * sw + s.b2 * s2w);
      const dr = 1 + s.a1 * cw + s.a2 * c2w;
      const di = -(s.a1 * sw + s.a2 * s2w);
      const num = nr * nr + ni * ni;
      const den = dr * dr + di * di;
      if (den > 1e-24) db += 10 * Math.log10(Math.max(1e-24, num / den));
    }
    out.push({freq, db, outOfBand: false});
  }
  return out;
}

const STANDARD_CHECK_RATES = Object.freeze([44100, 48000, 88200, 96000, 192000]);

function summarizePeqCompatibility(bands, preampDb = 0, rates = STANDARD_CHECK_RATES) {
  const rateMap = {};
  let maxPeakGainWithoutPreamp = 0;
  for (const rate of rates) {
    const check = validateBandsForSampleRate(bands, rate);
    rateMap[rate] = Object.freeze({
      ok: check.ok,
      limitHz: Math.round(check.limit * 100) / 100,
      violationCount: check.violations.length
    });
    if (check.ok) {
      const curve = evaluatePeqResponse(bands, 0, rate, 128);
      for (const pt of curve) {
        if (pt.db !== null && pt.db > maxPeakGainWithoutPreamp) maxPeakGainWithoutPreamp = pt.db;
      }
    }
  }
  const suggestedPreampDb = maxPeakGainWithoutPreamp > 0
    ? Math.max(-24, Math.min(0, -Math.ceil(maxPeakGainWithoutPreamp * 10) / 10))
    : 0;
  return Object.freeze({
    rates: Object.freeze(rateMap),
    suggestedPreampDb,
    currentPreampDb: Number.isFinite(preampDb) ? preampDb : 0
  });
}

module.exports = {
  POLE_EPSILON,
  MIN_FREQUENCY_HZ,
  MAX_FREQUENCY_HZ,
  NYQUIST_SAFETY_RATIO,
  STANDARD_CHECK_RATES,
  maxAllowedFrequency,
  normalizePeqBandType,
  designBiquadCoeffs,
  validateBandsForSampleRate,
  evaluatePeqResponse,
  summarizePeqCompatibility
};
