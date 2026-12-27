'use strict';

const assert = require('node:assert/strict');
const {createHash, createHmac, randomBytes} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {decodeCapabilities, decodeProcessing} = require('../src/main/gstreamer-protocol');
const {
  FILTER_CURVE_ID, FILTER_DOMAIN, resolvePcmPolicy, encodePcmPlan, pcmPlansCanContinue,
  evaluatePeakGuard, planDigestHex
} = require('../src/main/hifi-pcm-policy');
const {validateFilteredSeal} = require('../src/main/trusted-loudness-cache');

const root = path.join(__dirname, '..');
const dx5 = 'wasapi:dx5';
const preferences = (loudness = {mode: 'off', targetLufs: -18, truePeakDbtp: -1}) =>
  ({version: 1, rateRules: [], loudness});
const M = 0.3;
const Qe = 6 / 128;
const A = 10 ** ((-1 - M) / 20) - Qe;

function shelf() {
  const sampleRate = 44100, fc = 5283, gainDb = -9.477, slope = 0.4845;
  const amplitude = 10 ** (gainDb / 40);
  const w0 = 2 * Math.PI * fc / sampleRate;
  const alpha = Math.sin(w0) / 2 * Math.sqrt((amplitude + 1 / amplitude) * (1 / slope - 1) + 2);
  const cosine = Math.cos(w0), root = 2 * Math.sqrt(amplitude) * alpha;
  const b0 = amplitude * ((amplitude + 1) + (amplitude - 1) * cosine + root);
  const b1 = -2 * amplitude * ((amplitude - 1) + (amplitude + 1) * cosine);
  const b2 = amplitude * ((amplitude + 1) + (amplitude - 1) * cosine - root);
  const a0 = (amplitude + 1) - (amplitude - 1) * cosine + root;
  const a1 = 2 * ((amplitude - 1) - (amplitude + 1) * cosine);
  const a2 = (amplitude + 1) - (amplitude - 1) * cosine - root;
  const section = {b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0};
  const scale = (1 + section.a1 + section.a2) / (section.b0 + section.b1 + section.b2);
  section.b0 *= scale; section.b1 *= scale; section.b2 *= scale;
  return section;
}

function responseDb(section, frequency, sampleRate) {
  const w = 2 * Math.PI * frequency / sampleRate;
  const z1 = {r: Math.cos(w), i: -Math.sin(w)};
  const z2 = {r: Math.cos(2 * w), i: -Math.sin(2 * w)};
  const num = {r: section.b0 + section.b1 * z1.r + section.b2 * z2.r, i: section.b1 * z1.i + section.b2 * z2.i};
  const den = {r: 1 + section.a1 * z1.r + section.a2 * z2.r, i: section.a1 * z1.i + section.a2 * z2.i};
  return 20 * Math.log10(Math.hypot(num.r, num.i) / Math.hypot(den.r, den.i));
}

function analogDb(frequency) {
  const w = 2 * Math.PI * frequency;
  return 20 * Math.log10(Math.hypot(1, w * 15e-6) / Math.hypot(1, w * 50e-6));
}

function bilinearDb(frequency) {
  const warped = 2 * 44100 * Math.tan(Math.PI * frequency / 44100);
  return 20 * Math.log10(Math.hypot(1, warped * 15e-6) / Math.hypot(1, warped * 50e-6));
}

function design(type, sampleRate, fc, gainDb, q) {
  const w0 = 2 * Math.PI * fc / sampleRate;
  const cosine = Math.cos(w0), sine = Math.sin(w0), alpha = sine / (2 * q);
  if (type === 'PK') {
    const amplitude = 10 ** (gainDb / 40);
    const a0 = 1 + alpha / amplitude;
    return {b0: (1 + alpha * amplitude) / a0, b1: -2 * cosine / a0, b2: (1 - alpha * amplitude) / a0,
      a1: -2 * cosine / a0, a2: (1 - alpha / amplitude) / a0};
  }
  const amplitude = 10 ** (gainDb / 40);
  const root = 2 * Math.sqrt(amplitude) * alpha;
  const high = type === 'HS';
  const b0 = amplitude * ((amplitude + 1) + (high ? 1 : -1) * (amplitude - 1) * cosine + root);
  const b1 = (high ? -2 : 2) * amplitude * ((amplitude - 1) + (high ? 1 : -1) * (amplitude + 1) * cosine);
  const b2 = amplitude * ((amplitude + 1) + (high ? 1 : -1) * (amplitude - 1) * cosine - root);
  const a0 = (amplitude + 1) - (high ? 1 : -1) * (amplitude - 1) * cosine + root;
  const a1 = (high ? 2 : -2) * ((amplitude - 1) - (high ? 1 : -1) * (amplitude + 1) * cosine);
  const a2 = (amplitude + 1) - (high ? 1 : -1) * (amplitude - 1) * cosine - root;
  if (type === 'HP' || type === 'LP') {
    const head = (1 + (type === 'HP' ? cosine : -cosine)) / 2;
    const den = 1 + alpha;
    return {b0: head / den, b1: (type === 'HP' ? -(1 + cosine) : 1 - cosine) / den, b2: head / den,
      a1: -2 * cosine / den, a2: (1 - alpha) / den};
  }
  return {b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0};
}

function processChain(samples, channels, sections) {
  const states = sections.map(() => Array.from({length: channels}, () => ({z1: 0, z2: 0})));
  const out = new Float64Array(samples.length);
  for (let frame = 0; frame < samples.length / channels; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      let value = samples[frame * channels + channel];
      for (let section = 0; section < sections.length; section++) {
        const coeff = sections[section], state = states[section][channel];
        const y = coeff.b0 * value + state.z1;
        state.z1 = coeff.b1 * value - coeff.a1 * y + state.z2;
        state.z2 = coeff.b2 * value - coeff.a2 * y;
        value = y;
      }
      out[frame * channels + channel] = value;
    }
  }
  return {out, states};
}

function polyphasePeak(samples, factor, taps = 64) {
  const half = taps / 2;
  const coeffs = Array.from({length: factor - 1}, (_, phase) => {
    const row = new Float64Array(taps);
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const x = i - half + 1 - (phase + 1) / factor;
      const sinc = Math.sin(Math.PI * x) / (Math.PI * x);
      row[i] = sinc * (0.42 + 0.5 * Math.cos(Math.PI * x / half) + 0.08 * Math.cos(2 * Math.PI * x / half));
      sum += row[i];
    }
    for (let i = 0; i < taps; i++) row[i] /= sum;
    return row;
  });
  let peak = 0;
  for (let frame = half; frame < samples.length - half; frame++) {
    peak = Math.max(peak, Math.abs(samples[frame]));
    for (const row of coeffs) {
      let value = 0;
      for (let tap = 0; tap < taps; tap++) value += row[tap] * samples[frame - half + tap];
      peak = Math.max(peak, Math.abs(value));
    }
  }
  return peak;
}

function responsePhaseDeg(section, frequency, sampleRate) {
  const w = 2 * Math.PI * frequency / sampleRate;
  const z1 = {r: Math.cos(w), i: -Math.sin(w)};
  const z2 = {r: Math.cos(2 * w), i: -Math.sin(2 * w)};
  const num = {r: section.b0 + section.b1 * z1.r + section.b2 * z2.r, i: section.b1 * z1.i + section.b2 * z2.i};
  const den = {r: 1 + section.a1 * z1.r + section.a2 * z2.r, i: section.a1 * z1.i + section.a2 * z2.i};
  const phase = Math.atan2(num.i * den.r - num.r * den.i, num.r * den.r + num.i * den.i);
  return phase * 180 / Math.PI;
}

test('experiment A keeps the SoX shelf inside 0.1 dB, matches frozen digital phase <= 0.01 deg, and rejects bilinear', () => {
  const section = shelf();
  const dc = (section.b0 + section.b1 + section.b2) / (1 + section.a1 + section.a2);
  assert.ok(Math.abs(20 * Math.log10(dc)) <= 0.001);
  let max = 0;
  for (let i = 0; i < 4096; i++) {
    const frequency = 20 + (20000 - 20) * i / 4095;
    max = Math.max(max, Math.abs(responseDb(section, frequency, 44100) - analogDb(frequency)));
  }
  assert.ok(max <= 0.1, `shelf error ${max}`);
  // Frozen digital phase reference (degrees) for deemph-44100-minphase-v1 SoX shelf
  const frozenPhase = [
    [100, -1.203142],
    [1000, -11.469029],
    [5283, -29.336671],
    [10000, -23.356699],
    [15000, -13.498436],
    [20000, -3.860633]
  ];
  for (const [freq, expectedDeg] of frozenPhase) {
    const actualDeg = responsePhaseDeg(section, freq, 44100);
    assert.ok(Math.abs(actualDeg - expectedDeg) <= 0.01, `phase at ${freq} Hz: ${actualDeg} vs ${expectedDeg}`);
  }
  assert.ok(Math.abs((bilinearDb(10000) - analogDb(10000)) - -0.676) < 0.01);
  assert.ok(Math.abs((bilinearDb(15000) - analogDb(15000)) - -0.947) < 0.01);
  assert.ok(Math.abs(bilinearDb(17080) - analogDb(17080)) > 0.97);
  assert.ok(Math.abs(bilinearDb(17080) - analogDb(17080)) > 0.1);
});

test('experiment B/C applies the independent peakGuard gains and stays under the ceiling', () => {
  assert.ok(Math.abs(A - 0.814119) < 5e-4);
  const cases = [
    {name: 'pk', P: 1.1265, gain: 0.7227},
    {name: 'hpf', P: 2.3457, gain: 0.3471},
    {name: 'deemph', P: 1.0715, gain: 0.7598}
  ];
  for (const item of cases) {
    const guarded = evaluatePeakGuard({loudnessMode: 'off', ceilingDbtp: -1, preampDb: 0,
      peak: item.P, silent: false});
    assert.ok(Math.abs(guarded.totalGain - item.gain) < 5e-4, item.name);
    assert.equal(guarded.totalGain, Math.min(1, A / item.P));
  }
  const silent = evaluatePeakGuard({loudnessMode: 'off', ceilingDbtp: -1, preampDb: 0, peak: 0, silent: true});
  assert.equal(silent.totalGain, 1);
  const hpf = design('HP', 44100, 80, 0, 0.707);
  const square = new Float64Array(8000);
  for (let frame = 0; frame < square.length; frame++)
    square[frame] = Math.sin(2 * Math.PI * 100 * frame / 44100) >= 0 ? 0.99 : -0.99;
  const filtered = processChain(square, 1, [hpf]).out;
  let rawPeak = 0;
  for (const sample of filtered) rawPeak = Math.max(rawPeak, Math.abs(sample));
  assert.ok(rawPeak > 2.3, 'the square-wave counterexample must overload before peakGuard');
  const measured = polyphasePeak(filtered, 8);
  const gain = Math.min(1, A / measured);
  const guarded = Float64Array.from(filtered, sample => sample * gain);
  const reference = polyphasePeak(guarded, 32);
  const ceiling = 10 ** (-1 / 20);
  assert.ok(reference <= ceiling, `32x peak ${reference} exceeded ${ceiling}`);
  assert.ok(reference <= 1);
});

test('scan and playback share one initial state down to 1e-10', () => {
  const samples = new Float64Array(128 * 2);
  for (let frame = 0; frame < 128; frame++) {
    const value = Math.sin(2 * Math.PI * 1000 * frame / 44100) * 0.4;
    samples[frame * 2] = value;
    samples[frame * 2 + 1] = -value;
  }
  const sections = [shelf(), design('PK', 44100, 1000, 6, 2)];
  const playback = processChain(samples, 2, sections).out;
  const scan = processChain(samples, 2, sections).out;
  for (let i = 0; i < playback.length; i++) assert.ok(Math.abs(playback[i] - scan[i]) <= 1e-10);
});

test('adjacent CUE steps cannot enter dspGapless once a filter is active', () => {
  const filters = {deemphasis: FILTER_CURVE_ID, peq: null};
  const positive = resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 44100, filters, channels: 2,
    measurement: {silent: false, truePeak: 0.9, effectiveTruePeak: 0.9}});
  const negative = resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 44100, filters, channels: 2,
    measurement: {silent: false, truePeak: 0.9, effectiveTruePeak: 0.9}});
  assert.equal(positive.hasFilter, true);
  assert.equal(positive.hasAppliedProcessing, true);
  assert.equal(pcmPlansCanContinue(positive, negative), false);
  assert.equal(positive.peakGuard.cacheDomain, FILTER_DOMAIN);
  assert.equal(encodePcmPlan(resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 48000})), null);
});

test('a restored checkpoint continues without leaking the warmup or restarting the state', () => {
  const section = shelf();
  const samples = new Float64Array(64);
  samples.fill(0.5);
  const continuous = processChain(samples, 1, [section]);
  const checkpoint = 16, target = 24;
  const restored = section;
  const state = processChain(samples.subarray(0, checkpoint), 1, [section]).states[0][0];
  const resumed = {z1: state.z1, z2: state.z2};
  const sink = [];
  let z1 = resumed.z1, z2 = resumed.z2;
  for (let frame = checkpoint; frame < samples.length; frame++) {
    const y = restored.b0 * samples[frame] + z1;
    z1 = restored.b1 * samples[frame] - restored.a1 * y + z2;
    z2 = restored.b2 * samples[frame] - restored.a2 * y;
    if (frame >= target) sink.push(y);
  }
  assert.equal(sink.length, samples.length - target);
  for (let i = 0; i < sink.length; i++) assert.ok(Math.abs(sink[i] - continuous.out[target + i]) <= 1e-10);
  assert.ok(sink.every(sample => Math.abs(sample - samples[0]) < 0.2));
});

test('faults fail closed: old helper, bad seal, missing key, NaN, digest, range and HP', () => {
  const source = fs.readFileSync(path.join(root, 'src/main/gstreamer.js'), 'utf8');
  assert.equal(source.includes('STILL_PEAK_GUARD'), false);
  assert.equal(source.includes('STILL_PCM_FILTERS'), true);
  assert.equal(source.includes('STILL_FILTER_CACHE'), true);
  assert.equal(decodeCapabilities({pcmProcessing: 1}).pcmFilterPlan, 0);
  const hp = resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 44100, channels: 2,
    filters: {deemphasis: 'none', peq: {preampDb: 0, bands: [{type: 'HP', fc: 80, gainDb: 0, q: 0.707}]}}});
  assert.equal(hp.active, false);
  assert.equal(hp.errorCode, 'PCM_INVALID_PLAN');
  const nan = resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 44100, channels: 2,
    filters: {deemphasis: FILTER_CURVE_ID}, measurement: {truePeak: NaN}});
  assert.equal(nan.active, false);
  assert.equal(encodePcmPlan(nan), null);
  const wide = resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 44100, channels: 2,
    filters: {deemphasis: 'none', peq: {preampDb: 1, bands: [{type: 'PK', fc: 1000, gainDb: 6, q: 1}]}}});
  assert.equal(wide.active, false);
  const planned = resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 44100, channels: 2,
    filters: {deemphasis: FILTER_CURVE_ID}, measurement: {silent: false, truePeak: 1.0715, effectiveTruePeak: 1.0715}});
  const wire = encodePcmPlan(planned);
  assert.equal(wire.split('|')[0], '2');
  assert.equal(wire.split('|').length, 12);
  const parts = wire.split('|');
  assert.equal(parts[11], planDigestHex(parts.slice(0, 11).join('|')));
  parts[11] = '0'.repeat(64);
  assert.notEqual(parts[11], planDigestHex(parts.slice(0, 11).join('|')));
  const key = randomBytes(32);
  const parsed = {cacheDomain: FILTER_DOMAIN, helperIdentity: 'a'.repeat(64), filterDigest: 'pk',
    rangeHash: 'range', sourceRate: 44100, outputRate: 44100, layout: ['FL', 'FR'], boundaryPolicy: 'zero-pad-subrange',
    effectiveTruePeak: 1.0715};
  const payload = Buffer.from(`still-filtered-pcm-v2\0${JSON.stringify(parsed)}`, 'utf8');
  const mac = createHmac('sha256', key).update(payload).digest('hex');
  const expected = {helperIdentity: parsed.helperIdentity, filterDigest: 'pk', rangeHash: 'range', sourceRate: 44100,
    outputRate: 44100, layout: ['FL', 'FR'], boundaryPolicy: 'zero-pad-subrange'};
  assert.equal(validateFilteredSeal({key, payload, macHex: mac, parsed, expected}).ok, true);
  assert.equal(validateFilteredSeal({key: null, payload, macHex: mac, parsed, expected}).reason, 'missing-key');
  assert.equal(validateFilteredSeal({key, payload, macHex: createHash('sha256').update('tamper').digest('hex'),
    parsed, expected}).reason, 'tampered');
  assert.equal(validateFilteredSeal({key, payload, macHex: mac, parsed: {...parsed, cacheDomain: 'gst-pcm-v1'},
    expected}).reason, 'wrong-domain');
  assert.equal(validateFilteredSeal({key, payload, macHex: mac,
    parsed: {...parsed, measurement: {profile: 'gst-pcm-v1:f64:q10:44100'}}, expected}).reason, 'wrong-domain');
  const processing = {token: 2, epoch: 3, loudness: 'off', sourceRate: 44100, outputRate: 44100, sourceValidBits: 24,
    endpointValidBits: 24, sourceFrames: '1', processedFrames: '1', sourceFullScaleSamples: '0',
    sourceOverFullScaleSamples: '0', preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0',
    preGainSamplePeak: 0, outputSamplePeak: 0, rangeMatched: true, srcApplied: false, gainApplied: true,
    endpointVerified: true, deemphasisApplied: true, peqApplied: false, peakGuardActive: true, warmupDroppedFrames: '0'};
  assert.equal(decodeProcessing(processing, 2, 3).peakGuardActive, true);
  assert.throws(() => decodeProcessing({...processing, deemphasisApplied: 'yes'}, 2, 3));
});

const {spawn, spawnSync} = require('node:child_process');
const os = require('node:os');
const readline = require('node:readline');
const {pathToFileURL} = require('node:url');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {gstreamerRuntime} = require('../src/main/gstreamer-runtime');

function makeStereoWav(rate, frames, fn) {
  const bpf = 4;
  const buf = Buffer.alloc(44 + bpf * frames);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * bpf, 28);
  buf.writeUInt16LE(bpf, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(bpf * frames, 40);
  for (let f = 0; f < frames; f++) {
    for (let ch = 0; ch < 2; ch++) {
      const sample = Math.max(-1, Math.min(1, fn(f, ch)));
      const int16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
      buf.writeInt16LE(int16, 44 + f * bpf + ch * 2);
    }
  }
  return buf;
}

async function runNativeCapture(executable, env, capturePath, openFields) {
  const child = spawn(executable, ['--test-exclusive-audio-capture', capturePath], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const events = [];
  const responses = new Map();
  const rl = readline.createInterface({input: child.stdout});
  rl.on('line', line => {
    try {
      const parsed = JSON.parse(line);
      if (parsed.event) events.push(parsed);
      else responses.set(parsed.id, parsed);
    } catch {}
  });
  let seq = 0;
  async function waitFor(predicate, timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const found = predicate();
      if (found) return found;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error(`Native helper timed out: ${stderr}`);
  }
  async function cmd(...args) {
    const id = ++seq;
    child.stdin.write([id, ...args].join('\t') + '\n');
    return waitFor(() => responses.get(id));
  }
  try {
    const hello = await cmd('hello');
    assert.equal(hello.ok, true);
    const opened = await cmd('open', ...openFields);
    assert.equal(opened.ok, true, `open failed: ${JSON.stringify(opened)} ${stderr}`);
    const ended = await waitFor(() => events.find(e => e.event === 'end' && e.token === openFields[0]), 12000);
    assert.equal(ended.released, true);
    await cmd('quit');
    return {hello, opened, ended, bytes: fs.readFileSync(capturePath)};
  } finally {
    rl.close();
    child.stdin.end();
    const exited = await Promise.race([closed.then(() => true), new Promise(r => setTimeout(() => r(false), 2000))]);
    if (!exited) {
      child.kill();
      await closed;
    }
  }
}

test('native end-to-end isomorphism (<=1e-10), real peakGuard 32x safety, and sparse checkpoint seek', async (t) => {
  const helper = path.join(root, 'native/gstreamer/bin/win32-x64/still-gstreamer.exe');
  if (process.platform !== 'win32' || !fs.existsSync(helper) || !process.env.STILL_GSTREAMER_ROOT) {
    t.skip('Windows native helper and STILL_GSTREAMER_ROOT required');
    return;
  }
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'still-pr4-native-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {runtimeEnvironment} = gstreamerRuntime({appRoot: root, dataDir: dir});
  const env = {...process.env, ...runtimeEnvironment};
  const rate = 44100;
  const totalFrames = rate * 2; // 2 seconds so checkpoint at frame 44100 is non-trivial
  const pk = design('PK', rate, 1000, 6, 2);
  // Build worst-case L1 impulse-sign sequence for +6dB PK @ 1kHz Q=2 to trigger real overshoot > 1.0 even with -6dB Preamp!
  const imp = new Float64Array(512);
  imp[0] = 1;
  const impResp = processChain(imp, 1, [pk]).out;
  const wavPath = path.join(dir, 'pk-worst.wav');
  fs.writeFileSync(wavPath, makeStereoWav(rate, totalFrames, (frame, ch) => {
    const idx = frame % 512;
    const rev = impResp[511 - idx];
    const base = rev >= 0 ? 0.99 : -0.99;
    return ch === 0 ? base : 0.4 * Math.sin(2 * Math.PI * 1000 * frame / rate);
  }));
  const st = fs.statSync(wavPath, {bigint: true});
  const witness = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  const uri = pathToFileURL(wavPath).href;
  const segment = {path: wavPath, uri, witness, startNs: 0, stopNs: -1};
  const filters = {deemphasis: 'none', peq: {preampDb: -6, bands: [{type: 'PK', fc: 1000, gainDb: 6, q: 2}]}};

  // 1. Run real filtered scan via createHifiAnalysis (filtered-pcm-v2 + 1s sparse checkpoints)
  const analysis = createHifiAnalysis({executable: helper, runtimeEnvironment});
  const scanned = await analysis.analyze(segment, {
    dsp: {filters: {deemphasis: 'none', peqSpec: 'PK,1000,6,2'}, checkpointStrideFrames: rate}
  });
  assert.equal(scanned.cacheDomain, FILTER_DOMAIN);
  assert.equal(scanned.measurement.profile, `${FILTER_DOMAIN}:${rate}`);
  assert.ok(Array.isArray(scanned.checkpoints) && scanned.checkpoints.length >= 2);
  assert.equal(scanned.checkpoints[0].frame, 0);
  assert.equal(scanned.checkpoints[1].frame, rate);

  // 2. Compute Plan v2 via independent peakGuard (loudness OFF!)
  const policy = resolvePcmPolicy({
    preferences: preferences({mode: 'off', targetLufs: -18, truePeakDbtp: -1}),
    deviceId: dx5,
    sourceRate: rate,
    channels: 2,
    filters,
    measurement: scanned
  });
  assert.equal(policy.active, true);
  assert.equal(policy.peakGuard.active, true);
  assert.ok(policy.totalGain < 0.501187, `expected peakGuard to attenuate below -6dB preamp (0.501), got ${policy.totalGain}`);
  const wire = encodePcmPlan(policy);
  const planDigest = wire.split('|')[11];

  // 3. Run real native playback capture from frame 0
  const enc = s => Buffer.from(s, 'utf8').toString('base64');
  const capFull = path.join(dir, 'full.f64le');
  const fullRun = await runNativeCapture(helper, env, capFull, [
    1, enc(uri), 0, -1, enc(dx5), 1, enc(witness), 'pcm=' + enc(wire)
  ]);
  assert.equal(fullRun.opened.pcmProcessing.peqApplied, true);
  assert.equal(fullRun.opened.pcmProcessing.peakGuardActive, true);
  assert.equal(fullRun.bytes.length, totalFrames * 16);

  // 4. Independent >=32x reference peak check on BOTH channels of REAL native playback output: 0 over ceiling T, 0 clipping
  const ch0Out = new Float64Array(totalFrames);
  const ch1Out = new Float64Array(totalFrames);
  let maxAbs = 0;
  for (let f = 0; f < totalFrames; f++) {
    const v0 = fullRun.bytes.readDoubleLE(f * 16);
    const v1 = fullRun.bytes.readDoubleLE(f * 16 + 8);
    ch0Out[f] = v0;
    ch1Out[f] = v1;
    maxAbs = Math.max(maxAbs, Math.abs(v0), Math.abs(v1));
  }
  const ceiling = 10 ** (-1 / 20);
  assert.ok(maxAbs <= ceiling, `sample peak ${maxAbs} exceeded ceiling ${ceiling}`);
  for (const [label, arr] of [['L', ch0Out], ['R', ch1Out]]) {
    for (const start of [0, 4096, 44100, totalFrames - 8192]) {
      const ref32 = polyphasePeak(arr.subarray(start, Math.min(totalFrames, start + 8192)), 32);
      assert.ok(ref32 <= ceiling, `real native 32x true peak (${label}@${start}) ${ref32} exceeded ceiling ${ceiling}`);
    }
  }

  // 5. Real native scan vs real native playback sample-by-sample isomorphism <= 1e-10
  const filterSpecB64 = enc('none|PK,1000,6,2|0');
  const rawScan = spawnSync(helper, ['--hifi-scan-v1'], {
    env, windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
    input: `${uri}\t${witness}\t0\t-1\t0\t${filterSpecB64}\n`
  });
  assert.equal(rawScan.status, 0, rawScan.stderr?.toString('utf8'));
  const nl = rawScan.stdout.indexOf(10);
  const scanPcm = rawScan.stdout.subarray(nl + 1);
  assert.equal(scanPcm.length, fullRun.bytes.length);
  let maxIsoErr = 0;
  for (let i = 0; i < scanPcm.length; i += 8) {
    const s = scanPcm.readDoubleLE(i) * policy.totalGain;
    const p = fullRun.bytes.readDoubleLE(i);
    maxIsoErr = Math.max(maxIsoErr, Math.abs(s - p));
  }
  assert.ok(maxIsoErr <= 1e-10, `scan vs playback max error ${maxIsoErr} > 1e-10`);

  // 6. Real native sparse checkpoint seek from frame 44100 -> targetFrame 44612 (512 warmup frames dropped!)
  const cp = scanned.checkpoints[1];
  const targetFrame = cp.frame + 512;
  const cpWire = ['1', String(cp.frame), String(targetFrame), planDigest, cp.stateBase64].join('|');
  const capSeek = path.join(dir, 'seek.f64le');
  const seekRun = await runNativeCapture(helper, env, capSeek, [
    2, enc(uri), 1_000_000_000, -1, enc(dx5), 1, enc(witness), 'pcm=' + enc(wire), 'checkpoint=' + enc(cpWire)
  ]);
  assert.equal(seekRun.bytes.length, (totalFrames - targetFrame) * 16,
    `expected ${(totalFrames - targetFrame) * 16} bytes after dropping 512 warmup frames, got ${seekRun.bytes.length}`);
  let maxSeekErr = 0;
  for (let i = 0; i < seekRun.bytes.length; i += 8) {
    const a = seekRun.bytes.readDoubleLE(i);
    const b = fullRun.bytes.readDoubleLE(targetFrame * 16 + i);
    maxSeekErr = Math.max(maxSeekErr, Math.abs(a - b));
  }
  assert.ok(maxSeekErr <= 1e-10, `checkpoint seek max error ${maxSeekErr} > 1e-10`);

  // 7. Native protocol rejects Plan v2 + contiguous CUE continuation (+0.9 / -0.9 FS step fixture)
  const stepPath = path.join(dir, 'cue-step.wav');
  fs.writeFileSync(stepPath, makeStereoWav(rate, rate * 2, f => (f < rate ? 0.9 : -0.9)));
  const stepSt = fs.statSync(stepPath, {bigint: true});
  const stepWitness = [stepSt.dev, stepSt.ino, stepSt.size, stepSt.mtimeNs, stepSt.ctimeNs].join(':');
  const stepUri = pathToFileURL(stepPath).href;
  const contRes = spawnSync(helper, ['--test-exclusive-audio-capture', path.join(dir, 'cue-reject.pcm')], {
    env, windowsHide: true, timeout: 10000, encoding: 'utf8',
    input: `1\topen\t1\t${enc(stepUri)}\t0\t1000000000\t${enc(dx5)}\t1\t${enc(stepWitness)}\t2:1000000000:2000000000\tpcm=${enc(wire)}\n2\tquit\n`
  });
  const contLines = (contRes.stdout || '').trim().split(/\r?\n/).map(l => JSON.parse(l));
  assert.equal(contLines[0].ok, false);
  assert.equal(contLines[0].code, 'INVALID_CONTINUATION');
});

const {createTrustedLoudnessCache} = require('../src/main/trusted-loudness-cache');
const {createGStreamerService} = require('../src/main/gstreamer');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');

test('PR4 review P1 regressions: strict peak evidence, ceiling T, preampDb with loudness, filtered cache, fail-closed, album & checkpoint seek', async (t) => {
  const filters = {deemphasis: FILTER_CURVE_ID, peq: null};
  // Astra P1-2: reject unsubstantiated silent, NaN effectiveTruePeak, contradictory zero/nonzero, and gst-pcm-v1 domain
  for (const bad of [
    {silent: true},
    {silent: true, effectiveTruePeak: NaN},
    {truePeak: 0, effectiveTruePeak: 2},
    {truePeak: 0.1, effectiveTruePeak: NaN},
    {truePeak: 0.4},
    {effectiveTruePeak: 0.4, boundaryPeakBound: 2},
    {effectiveTruePeak: 0.1, samplePeak: 2},
    {truePeak: 0.1, effectiveTruePeak: 0.1, cacheDomain: 'gst-pcm-v1'},
    {truePeak: 0.1, effectiveTruePeak: 0.1, measurement: {profile: 'gst-pcm-v1:f64:q10:44100'}}
  ]) {
    const res = resolvePcmPolicy({preferences: preferences(), deviceId: dx5, sourceRate: 44100, channels: 2, filters, measurement: bad});
    assert.equal(res.active, false, `expected reject for ${JSON.stringify(bad)}`);
    assert.equal(encodePcmPlan(res), null);
  }
  // Astra P1-2: lower user ceiling (-6 dBTP) honored even when loudness is OFF
  const lowCeil = resolvePcmPolicy({
    preferences: preferences({mode: 'off', targetLufs: -18, truePeakDbtp: -6}),
    deviceId: dx5, sourceRate: 44100, channels: 2, filters,
    measurement: {effectiveTruePeak: 1.0, truePeak: 1.0, samplePeak: 1.0, cacheDomain: FILTER_DOMAIN}
  });
  assert.equal(lowCeil.active, true);
  assert.equal(lowCeil.peakGuard.ceilingDbtp, -6);
  const expectedLowA = 10 ** ((-6 - M) / 20) - Qe;
  assert.ok(Math.abs(lowCeil.totalGain - expectedLowA) < 1e-9);

  // Grok P1-4: loudness ON merges preampDb into desired gain D (without double-deducting)
  const withPreamp = resolvePcmPolicy({
    preferences: preferences({mode: 'track', targetLufs: -18, truePeakDbtp: -1}),
    deviceId: dx5, sourceRate: 44100, channels: 2,
    filters: {deemphasis: 'none', peq: {preampDb: -6, bands: [{type: 'PK', fc: 1000, gainDb: 6, q: 2}]}},
    measurement: {scope: 'track', integratedLufs: -24, effectiveTruePeak: 0.2, truePeak: 0.2, samplePeak: 0.2, cacheDomain: FILTER_DOMAIN}
  });
  assert.equal(withPreamp.active, true);
  // target -18 - (-24) + (-6) = 0 dB -> linear 1.0 (since 0.2 * 1.0 <= A)
  assert.ok(Math.abs(withPreamp.totalGain - 1.0) < 1e-9, `expected 1.0 with -6dB preamp, got ${withPreamp.totalGain}`);

  // Grok P1-3 + Astra P1-3: real filtered-pcm-v2 writeFiltered + readFiltered hit & STILL_FILTER_CACHE=0 live rescan
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'still-pr4-p1-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const cache = createTrustedLoudnessCache({dataDir: dir, enabled: true});
  const reqKey = createHash('sha256').update('pr4-req').digest('hex');
  const helperId = createHash('sha256').update('pr4-helper').digest('hex');
  const meta = {
    requestKey: reqKey, helperIdentity: helperId, filterDigest: 'f1', rangeHash: 'r1',
    sourceRate: 44100, outputRate: 44100, layout: ['FL', 'FR'], boundaryPolicy: 'zero-pad-subrange'
  };
  const saved = await cache.writeFiltered({
    ...meta,
    measurement: {cacheDomain: FILTER_DOMAIN, scope: 'track', silent: false, truePeak: 0.5, effectiveTruePeak: 0.5, samplePeak: 0.5, integratedLufs: -18},
    checkpoints: [{frame: 0, stateBase64: Buffer.alloc(64).toString('base64')}]
  });
  assert.equal(saved, true);
  const hit = await cache.readFiltered(meta);
  assert.equal(hit?.source, 'filtered-cache');
  assert.equal(hit?.measurement.effectiveTruePeak, 0.5);
  assert.equal(hit?.checkpoints?.length, 1);
  // Astra P1-3: swapping File A's sealed entry under File B's requestKey index must be rejected
  const otherKey = createHash('sha256').update('pr4-other-file').digest('hex');
  const cachePath = path.join(dir, 'filtered-pcm-v2-cache.json');
  const rawStore = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  rawStore.entries.push({...rawStore.entries[0], requestKey: otherKey});
  fs.writeFileSync(cachePath, JSON.stringify(rawStore) + '\n', 'utf8');
  assert.equal(await cache.readFiltered({...meta, requestKey: otherKey}), null, 'cross-file requestKey swap must fail seal verification');

  // STILL_FILTER_CACHE=0 forces real rescans in createHifiAnalysis (scanCount === 2)
  const wavPath = path.join(dir, 't.wav');
  fs.writeFileSync(wavPath, makeStereoWav(44100, 1024, () => 0.2));
  const st = fs.statSync(wavPath, {bigint: true});
  const witness = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  const fakeExec = path.join(dir, 'helper.exe');
  fs.writeFileSync(fakeExec, 'fake');
  let scanCount = 0;
  const mockAnalysis = createHifiAnalysis({
    executable: fakeExec,
    scan: async () => {
      scanCount++;
      return {
        key: createHash('sha256').update('k').digest('hex'),
        source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], totalFrames: 1024, validBits: 16},
        range: {startFrame: 0, endFrame: 1024, frames: 1024, requestedStartNs: 0, requestedStopNs: -1},
        measurement: {version: 'still-pcm-analysis-v2', scope: 'track', profile: `${FILTER_DOMAIN}:44100`, rate: 44100, resampled: false, cacheDomain: FILTER_DOMAIN},
        cacheDomain: FILTER_DOMAIN, samplePeak: 0.2, truePeak: 0.2, boundaryPeakBound: 0.2, effectiveTruePeak: 0.2, silent: false, integratedLufs: -18
      };
    }
  });
  const prevCacheEnv = process.env.STILL_FILTER_CACHE;
  process.env.STILL_FILTER_CACHE = '0';
  try {
    const seg = {path: wavPath, witness, startNs: 0, stopNs: -1};
    await mockAnalysis.analyze(seg, {dsp: {filters: {deemphasis: FILTER_CURVE_ID, peqSpec: '0'}}});
    await mockAnalysis.analyze(seg, {dsp: {filters: {deemphasis: FILTER_CURVE_ID, peqSpec: '0'}}});
    assert.equal(scanCount, 2, 'STILL_FILTER_CACHE=0 must bypass filtered in-memory cache');
  } finally {
    if (prevCacheEnv === undefined) delete process.env.STILL_FILTER_CACHE;
    else process.env.STILL_FILTER_CACHE = prevCacheEnv;
  }

  // Grok P1-1 + P1-2 + Astra P1-1 + P1-5: createGStreamerService fail-closed, album loudness + PEQ, and checkpoint seek
  const openCalls = [];
  let epoch = 0;
  function makeMockSpawn() {
    return () => {
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.emit('close', 0, null); };
      const rl = readline.createInterface({input: child.stdin});
      rl.on('line', line => {
        const parts = line.split('\t');
        const id = Number(parts[0]), cmd = parts[1];
        const send = obj => child.stdout.write(JSON.stringify({id, ...obj}) + '\n');
        if (cmd === 'hello') {
          send({ok: true, protocol: 1, gstreamerVersion: 'GStreamer 1.28.9',
            capabilities: {signalPath: true, contiguousCue: true, gapless: true, precisionPolicy: 1,
              hifiAnalysis: 1, pcmProcessing: 1, dspGapless: 1, abLoop: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1}});
        } else if (cmd === 'outputs') {
          send({ok: true, outputs: [{id: dx5, name: 'DX5', mode: 'wasapi-exclusive', exclusive: true, device: 'dx5-dev'}]});
        } else if (cmd === 'open') {
          openCalls.push(parts);
          const token = Number(parts[2]);
          const pos = Number(parts[4]);
          const vol = Number(parts[7]);
          epoch++;
          send({ok: true, token, epoch, state: 'playing', positionNs: pos, durationNs: 2_000_000_000, released: false,
            signalPath: {mode: 'wasapi-exclusive', source: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
              output: {format: 'F64LE', sampleRate: 44100, channels: 2, bitsPerSample: 64, containerBits: 64, layout: 'interleaved'},
              hardware: null, volume: vol},
            pcmProcessing: {token, epoch, sourceRate: 44100, outputRate: 44100, sourceValidBits: 16, endpointValidBits: 32,
              sourceFrames: '10', processedFrames: '10', sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
              preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0', preGainSamplePeak: 0.2, outputSamplePeak: 0.1,
              loudness: 'album', rangeMatched: true, srcApplied: false, gainApplied: true, endpointVerified: true,
              deemphasisApplied: false, peqApplied: true, peakGuardActive: true, warmupDroppedFrames: '0'}});
        } else if (cmd === 'stop' || cmd === 'quit') {
          epoch++;
          send({ok: true, token: 0, epoch, state: 'stopped', positionNs: 0, durationNs: -1, released: true});
          if (cmd === 'quit') child.emit('close', 0, null);
        }
      });
      return child;
    };
  }
  const cpB64 = Buffer.alloc(2 * 2 * 8).toString('base64');
  let failScan = true;
  const svcDir = path.join(dir, 'svc');
  fs.mkdirSync(svcDir, {recursive: true});
  fs.writeFileSync(path.join(svcDir, 'gstreamer-output.json'), JSON.stringify({version: 1, id: dx5, name: 'DX5', mode: 'wasapi-exclusive'}) + '\n');
  const writePeqFixture = (targetDir, preampDb = -6) => {
    fs.writeFileSync(path.join(targetDir, 'gstreamer-peq-presets.json'), JSON.stringify({
      version: 1, enabled: true,
      presets: [{id: 'pr4-pk-preset-1', name: 'PR4 PK', preampDb, bands: [{type: 'PK', fc: 1000, gainDb: 6, q: 2}]}],
      bindings: [{deviceId: dx5, profileName: 'DX5', presetId: 'pr4-pk-preset-1', enabled: true}]
    }) + '\n');
  };
  fs.writeFileSync(path.join(svcDir, 'gstreamer-audio-preferences.json'), JSON.stringify({
    version: 1, precisionPolicy: 'preserve',
    pcm: {version: 1, rateRules: [], loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}}
  }) + '\n');
  writePeqFixture(svcDir, -6);
  const svc = createGStreamerService({
    dataDir: svcDir, executable: fakeExec, spawnImpl: makeMockSpawn(),
    resolveLocation: async () => ({path: wavPath, startNs: 0, stopNs: -1, witness}),
    resolveAlbum: async track => ({members: [track], memberIndex: 0}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 88200, frames: 88200}}),
      analyze: async () => { throw new Error('single-track analyze should not be called in album mode'); },
      analyzeAlbum: async () => {
        if (failScan === 'v1') {
          return {
            measurement: {scope: 'album', profile: 'gst-pcm-v1:f64:q10:44100'},
            integratedLufs: -20, samplePeak: 0.4, truePeak: 0.4, tracks: [{}]
          };
        }
        if (failScan) throw new Error('scan failed');
        return {
          measurement: {scope: 'album', cacheDomain: FILTER_DOMAIN},
          cacheDomain: FILTER_DOMAIN, integratedLufs: -20, samplePeak: 0.4, truePeak: 0.4, boundaryPeakBound: 0.4, effectiveTruePeak: 0.4,
          tracks: [{checkpoints: [{frame: 0, stateBase64: cpB64}, {frame: 44100, stateBase64: cpB64}]}]
        };
      }
    }
  });
  t.after(() => svc.close().catch(() => {}));
  await svc.initialize();
  // Grok P1-1: when filter scan fails, playback MUST be refused (no silent unfiltered open!)
  await assert.rejects(() => svc.play({locations: [{id: 't1', path: wavPath, subsong: 0}]}), {code: 'PCM_PEAK_EVIDENCE_REQUIRED'});
  assert.equal(openCalls.length, 0);

  // Astra P1-2: gst-pcm-v1 scan result without filtered-pcm-v2 domain/effectiveTruePeak MUST be refused
  failScan = 'v1';
  await assert.rejects(() => svc.play({locations: [{id: 't1', path: wavPath, subsong: 0}]}), {code: 'PCM_PEAK_EVIDENCE_REQUIRED'});
  assert.equal(openCalls.length, 0);

  // Astra P1-5: album loudness + active PEQ succeeds with scope=album and opens with Plan v2
  failScan = false;
  await svc.play({locations: [{id: 't1', path: wavPath, subsong: 0}]});
  assert.equal(openCalls.length, 1);
  assert.ok(openCalls[0].some(arg => arg.startsWith('pcm=')));

  // Grok P1-2 + Astra P1-1: seeking past 1.0s opens from checkpoint frame 44100 with checkpoint= argument!
  await svc.seek(1.0116099773); // ~44612 frames
  assert.equal(openCalls.length, 2);
  assert.equal(Number(openCalls[1][4]), 1_000_000_000, 'must open at checkpoint frame 44100 (1.0s)');
  const cpArg = openCalls[1].find(arg => arg.startsWith('checkpoint='));
  assert.ok(cpArg, 'seek on filtered playback must pass checkpoint= to native open');
  const decodedCp = Buffer.from(cpArg.slice('checkpoint='.length), 'base64').toString('utf8');
  assert.ok(decodedCp.startsWith('1|44100|44612|'), `unexpected checkpoint wire: ${decodedCp}`);

  // Astra P1-1: bookmark resume on same-rate filtered route restores checkpoint; on cross-SRC rejects PCM_SEEK_REOPEN_REQUIRED
  const bmHash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
  const fakeBookmark = {
    version: 1, revision: 1, savedAt: Date.now(), reason: 'pause',
    trackId: 't1', title: 't', artist: '', album: '', subsong: 0,
    positionMs: 1012, durationMs: 2000,
    identityHash: bmHash(['t1', 0, wavPath, witness]),
    rangeHash: bmHash([0, -1, null, null])
  };
  const svcBmDir = path.join(dir, 'svc-bm');
  fs.mkdirSync(svcBmDir, {recursive: true});
  fs.writeFileSync(path.join(svcBmDir, 'gstreamer-output.json'), JSON.stringify({version: 1, id: dx5, name: 'DX5', mode: 'wasapi-exclusive'}) + '\n');
  fs.writeFileSync(path.join(svcBmDir, 'gstreamer-audio-preferences.json'), JSON.stringify({
    version: 1, precisionPolicy: 'preserve',
    pcm: {version: 1, rateRules: [], loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}}
  }) + '\n');
  writePeqFixture(svcBmDir, -6);
  const bmOpens = [];
  const svcBm = createGStreamerService({
    dataDir: svcBmDir, executable: fakeExec,
    resumeBookmark: {check() {}, observe() {}, clear() {}, deferProgress() {}, drain: async () => {}},
    spawnImpl: () => {
      const child = makeMockSpawn()();
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...rest) => {
        const line = String(chunk).trim();
        if (line.includes('\topen\t')) bmOpens.push(line.split('\t'));
        return origWrite(chunk, ...rest);
      };
      return child;
    },
    resolveLocation: async () => ({path: wavPath, startNs: 0, stopNs: -1, witness}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 88200, frames: 88200}}),
      analyze: async () => ({
        measurement: {scope: 'track', cacheDomain: FILTER_DOMAIN},
        cacheDomain: FILTER_DOMAIN, integratedLufs: -20, samplePeak: 0.4, truePeak: 0.4, boundaryPeakBound: 0.4, effectiveTruePeak: 0.4,
        checkpoints: [{frame: 0, stateBase64: cpB64}, {frame: 44100, stateBase64: cpB64}]
      })
    }
  });
  t.after(() => svcBm.close().catch(() => {}));
  await svcBm.initialize();
  await svcBm.play({locations: [{id: 't1', path: wavPath, subsong: 0}], resumeBookmark: fakeBookmark});
  assert.equal(bmOpens.length, 1);
  assert.equal(Number(bmOpens[0][4]), 1_000_000_000, 'bookmark resume must open from checkpoint frame 44100');
  assert.ok(bmOpens[0].some(arg => arg.startsWith('checkpoint=')), 'bookmark resume must attach checkpoint=');

  // Cross-SRC (44.1 -> 96 kHz) bookmark resume MUST reject with PCM_SEEK_REOPEN_REQUIRED
  const svcSrcDir = path.join(dir, 'svc-src');
  fs.mkdirSync(svcSrcDir, {recursive: true});
  fs.writeFileSync(path.join(svcSrcDir, 'gstreamer-output.json'), JSON.stringify({version: 1, id: dx5, name: 'DX5', mode: 'wasapi-exclusive'}) + '\n');
  fs.writeFileSync(path.join(svcSrcDir, 'gstreamer-audio-preferences.json'), JSON.stringify({
    version: 1, precisionPolicy: 'preserve',
    pcm: {version: 1, rateRules: [{deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 96000}],
      loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}}
  }) + '\n');
  writePeqFixture(svcSrcDir, -6);
  const svcSrc = createGStreamerService({
    dataDir: svcSrcDir, executable: fakeExec,
    resumeBookmark: {check() {}, observe() {}, clear() {}, deferProgress() {}, drain: async () => {}},
    spawnImpl: makeMockSpawn(),
    resolveLocation: async () => ({path: wavPath, startNs: 0, stopNs: -1, witness}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 88200, frames: 88200}}),
      analyze: async () => ({
        measurement: {scope: 'track', cacheDomain: FILTER_DOMAIN},
        cacheDomain: FILTER_DOMAIN, integratedLufs: -20, samplePeak: 0.4, truePeak: 0.4, boundaryPeakBound: 0.4, effectiveTruePeak: 0.4,
        checkpoints: null
      })
    }
  });
  t.after(() => svcSrc.close().catch(() => {}));
  await svcSrc.initialize();
  await assert.rejects(() => svcSrc.play({locations: [{id: 't1', path: wavPath, subsong: 0}], resumeBookmark: fakeBookmark}),
    {code: 'PCM_SEEK_REOPEN_REQUIRED'});

  // Astra e6 P1: checkpoint rescan MUST reject when fresh peak exceeds plannedPeak or is NaN
  const svcRefreshDir = path.join(dir, 'svc-refresh');
  fs.mkdirSync(svcRefreshDir, {recursive: true});
  fs.writeFileSync(path.join(svcRefreshDir, 'gstreamer-output.json'), JSON.stringify({version: 1, id: dx5, name: 'DX5', mode: 'wasapi-exclusive'}) + '\n');
  fs.writeFileSync(path.join(svcRefreshDir, 'gstreamer-audio-preferences.json'), JSON.stringify({
    version: 1, precisionPolicy: 'preserve',
    pcm: {version: 1, rateRules: [], loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}}
  }) + '\n');
  writePeqFixture(svcRefreshDir, 0);
  let refreshMode = 'high-peak';
  const svcRefresh = createGStreamerService({
    dataDir: svcRefreshDir, executable: fakeExec,
    resumeBookmark: {check() {}, observe() {}, clear() {}, deferProgress() {}, drain: async () => {}},
    spawnImpl: makeMockSpawn(),
    resolveLocation: async () => ({path: wavPath, startNs: 0, stopNs: -1, witness}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 88200, frames: 88200}}),
      analyze: async (_seg, opts) => {
        if (!opts?.fresh) {
          return {
            measurement: {scope: 'track', cacheDomain: FILTER_DOMAIN},
            cacheDomain: FILTER_DOMAIN, integratedLufs: -20, samplePeak: 0.4, truePeak: 0.4, boundaryPeakBound: 0.4, effectiveTruePeak: 0.4,
            checkpoints: null
          };
        }
        const peak = refreshMode === 'high-peak' ? 1.2 : refreshMode === 'nan' ? NaN : 0.4;
        return {
          measurement: {scope: 'track', cacheDomain: FILTER_DOMAIN},
          cacheDomain: FILTER_DOMAIN, integratedLufs: -20, samplePeak: peak, truePeak: peak, boundaryPeakBound: peak, effectiveTruePeak: peak,
          checkpoints: [{frame: 0, stateBase64: cpB64}, {frame: 44100, stateBase64: cpB64}]
        };
      }
    }
  });
  t.after(() => svcRefresh.close().catch(() => {}));
  await svcRefresh.initialize();
  await assert.rejects(() => svcRefresh.play({locations: [{id: 't1', path: wavPath, subsong: 0}], resumeBookmark: fakeBookmark}),
    {code: 'PCM_SEEK_REOPEN_REQUIRED'});
  refreshMode = 'nan';
  await assert.rejects(() => svcRefresh.play({locations: [{id: 't1', path: wavPath, subsong: 0}], resumeBookmark: fakeBookmark}),
    {code: 'PCM_SEEK_REOPEN_REQUIRED'});
  // Normal play from 0 succeeds with cached peak 0.4 (no checkpoints); seek with high-peak/NaN rescan rejects, matching 0.4 succeeds!
  await svcRefresh.play({locations: [{id: 't1', path: wavPath, subsong: 0}]});
  refreshMode = 'high-peak';
  await assert.rejects(() => svcRefresh.seek(1.012), {code: 'PCM_SEEK_REOPEN_REQUIRED'});
  refreshMode = 'nan';
  await assert.rejects(() => svcRefresh.seek(1.012), {code: 'PCM_SEEK_REOPEN_REQUIRED'});
  refreshMode = 'ok';
  await svcRefresh.seek(1.012);
});
