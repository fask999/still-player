'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  maxAllowedFrequency,
  designBiquadCoeffs,
  validateBandsForSampleRate,
  evaluatePeqResponse
} = require('../src/main/peq-math');
const {parseAutoEqText} = require('../src/main/peq-import');

test('peq-math RBJ explicit Q coefficients match analytical reference <= 1e-12 for PK, LS/LSC and HS/HSC', () => {
  const fs = 48000;
  const cases = [
    {type: 'PK', fc: 1000, gainDb: 6, q: 2},
    {type: 'LS', fc: 300, gainDb: 5, q: 0.6473},
    {type: 'LSC', fc: 300, gainDb: 5, q: 0.6473},
    {type: 'HS', fc: 8000, gainDb: -4.5, q: 0.707},
    {type: 'HSC', fc: 8000, gainDb: -4.5, q: 0.707}
  ];
  const ls = designBiquadCoeffs(cases[1], fs);
  const lsc = designBiquadCoeffs(cases[2], fs);
  assert.deepEqual(ls, lsc);
  const hs = designBiquadCoeffs(cases[3], fs);
  const hsc = designBiquadCoeffs(cases[4], fs);
  assert.deepEqual(hs, hsc);

  for (const c of cases) {
    const got = designBiquadCoeffs(c, fs);
    assert.ok(got);
    const w0 = (2 * Math.PI * c.fc) / fs;
    const A = Math.pow(10, c.gainDb / 40);
    const alpha = Math.sin(w0) / (2 * c.q);
    const cosW = Math.cos(w0);
    let b0, b1, b2, a0, a1, a2;
    if (c.type === 'PK') {
      b0 = 1 + alpha * A; b1 = -2 * cosW; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cosW; a2 = 1 - alpha / A;
    } else if (c.type.startsWith('LS')) {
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
    assert.ok(Math.abs(got.b0 - b0 / a0) <= 1e-12);
    assert.ok(Math.abs(got.b1 - b1 / a0) <= 1e-12);
    assert.ok(Math.abs(got.b2 - b2 / a0) <= 1e-12);
    assert.ok(Math.abs(got.a1 - a1 / a0) <= 1e-12);
    assert.ok(Math.abs(got.a2 - a2 / a0) <= 1e-12);
  }
});

test('peq-math aligns frequency ceiling to 0.45 * sampleRate and rejects out-of-range bands', () => {
  assert.equal(maxAllowedFrequency(44100), 19845);
  assert.equal(maxAllowedFrequency(48000), 20000);
  assert.equal(designBiquadCoeffs({type: 'PK', fc: 19900, gainDb: 2, q: 1}, 44100), null);
  assert.ok(designBiquadCoeffs({type: 'PK', fc: 19800, gainDb: 2, q: 1}, 44100));
  const check = validateBandsForSampleRate([{type: 'PK', fc: 19900, gainDb: 2, q: 1}], 44100);
  assert.equal(check.ok, false);
  assert.equal(check.violations[0].reason, 'frequency-out-of-range');
  const curve = evaluatePeqResponse([{type: 'PK', fc: 1000, gainDb: 6, q: 2}], -6, 48000, 64);
  assert.equal(curve.length, 64);
});

test('parseAutoEqText rejects slope-syntax shelf with explicit Q diagnostic message', () => {
  assert.throws(
    () => parseAutoEqText('Preamp: -3 dB\nFilter 1: ON LSC 10.8 dB Fc 300 Hz Gain 5 dB\n'),
    err => err.code === 'ERR_PEQ_IMPORT' && err.message.includes('显式 Q')
  );
  const parsed = parseAutoEqText('Preamp: -3 dB\nFilter 1: ON LSC Fc 300 Hz Gain 5 dB Q 0.6473\n');
  assert.equal(parsed.bands[0].type, 'LS');
  assert.equal(parsed.bands[0].q, 0.6473);
});
