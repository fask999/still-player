'use strict';

const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {stat} = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {isMainThread, parentPort, Worker, workerData} = require('node:worker_threads');
const {createMediaFileReader} = require('./media-file-safety');
const {childEnvironment} = require('./gstreamer-transport');

const VERSION = 'still-pcm-analysis-v1';
const MIN_WAVEFORM_CORRELATION = 0.75;
const WORKER_TERMINATE_GRACE_MS = 2000;
const CHILD_SIGKILL_GRACE_MS = 1500;
const MAX_FILE_BYTES = 8589934592n;
const MAX_REQUEST_FRAMES = 400_000_000;
const MAX_ALBUM_SECONDS = 8 * 3600;
const MAX_OFFSET = 16384;
const MAX_SCAN_MS = 600_000;
const DEFAULT_OFFSET = 4096;
const PROFILE = 'gst-pcm-v1:f64:q10:';
const CACHE_LIMITS = {probe: 256, track: 64, album: 8, compare: 4};
const INT_SCALE = 2147483648;
const ABS_GATE = 10 ** ((-70 + 0.691) / 10);
const BAND_EDGES = [0, 20, 60, 250, 500, 2000, 4000, 8000, 12000, 16000, 20000, 22050, 24000, 40000, 80000, 160000, 384000];
const WEIGHTS = new Map([
  ['MONO', 1], ['FL', 1], ['FR', 1], ['FC', 1],
  ['LFE1', 0], ['LFE2', 0], ['RL', 1.41], ['RR', 1.41], ['RC', 1],
  ['SL', 1.41], ['SR', 1.41], ['FLC', 1], ['FRC', 1]
]);

const MESSAGES = {
  REQUEST: 'Select an authorized local audio file or resolved library range.',
  FILE_CHANGED: 'The selected audio file changed. Select or resolve it again.',
  UNSUPPORTED_FORMAT: 'Analysis requires verified WAV PCM, WAV float or FLAC.',
  DSD: 'DSD and DoP are unavailable for PCM analysis.',
  DOP_MALFORMED: 'The decoded stream contains a malformed DoP marker sequence.',
  SOURCE_PROBE: 'The source could not be admitted as PCM.',
  RANGE: 'The requested range contains no complete audio frames or exceeds the source.',
  LIMIT: 'The request exceeds the PCM analysis resource limits.',
  CANCELLED: 'PCM analysis was cancelled.',
  TIMEOUT: 'PCM analysis did not complete within its time limit.',
  BUSY: 'PCM analysis is busy.',
  DECODE: 'The scanner could not decode the requested PCM range.',
  DISCONTINUITY: 'The decoded timeline is discontinuous.',
  INVALID_PADDING: 'The decoded integers do not match the declared valid bits.',
  INVALID_SAMPLE: 'The sample stream contains invalid or unsupported values.',
  FORMAT_CHANGED: 'The decoded format changed within the requested range.',
  SRC: 'The scanner could not verify the requested resampled PCM.',
  UNAVAILABLE: 'The offline PCM scanner is unavailable.',
  PIPE: 'The offline PCM scan was interrupted.',
  PROTOCOL: 'The offline PCM scanner returned incomplete or invalid evidence.'
};

function failure(code, cause) {
  return Object.assign(new Error(MESSAGES[code] ?? MESSAGES.DECODE, {cause}), {code: 'ERR_HIFI_' + code});
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function amplitudeDb(value) { return value > 0 ? 20 * Math.log10(value) : null; }
function loudness(power) { return -0.691 + 10 * Math.log10(power); }
function checkCancelled(signal) { if (signal?.aborted) throw failure('CANCELLED'); }

function integrated(blocks, layoutSupported = true) {
  const result = {integratedLufs: null, loudnessStatus: 'unsupported-layout', gating: null};
  if (!layoutSupported) return result;
  let absolutePower = 0, absoluteBlocks = 0;
  for (const power of blocks) {
    if (power > ABS_GATE) { absolutePower += power; absoluteBlocks++; }
  }
  const gate = absoluteBlocks ? absolutePower / (absoluteBlocks * 10) : null;
  let total = 0, passedBlocks = 0;
  for (const power of blocks) {
    if (power > ABS_GATE && power > gate) { total += power; passedBlocks++; }
  }
  return {
    integratedLufs: passedBlocks ? loudness(total / passedBlocks) : null,
    loudnessStatus: passedBlocks ? 'measured' : blocks.length ? 'below-gate' : 'too-short',
    gating: {blocks: blocks.length, absoluteBlocks, passedBlocks, absoluteLufs: -70,
      relativeLufs: gate === null ? null : loudness(gate)}
  };
}

// The shelf and RLB pole positions give the BS.1770 Table 1 and 2 reference
// coefficients at 48 kHz, then are mapped to the measured sample rate.
function kWeighting(rate, channels) {
  const gain = 10 ** (3.999843853973347 / 20), band = gain ** 0.4996667741545416;
  const k = Math.tan(Math.PI * 1681.974450955533 / rate);
  const q = k / 0.7071752369554196, inv = 1 / (1 + q + k * k);
  const shelf = [(gain + band * q + k * k) * inv, 2 * (k * k - gain) * inv,
    (gain - band * q + k * k) * inv, 2 * (k * k - 1) * inv, (1 - q + k * k) * inv];
  const h = Math.tan(Math.PI * 38.13547087602444 / rate);
  const r = h / 0.5003270373238773, scale = 1 / (1 + r + h * h);
  const a1 = 2 * (h * h - 1) * scale, a2 = (1 - r + h * h) * scale;
  const [b0, b1, b2, a3, a4] = shelf;
  const s1 = new Float64Array(channels), s2 = s1.slice(), r1 = s1.slice(), r2 = s1.slice();
  return (sample, c) => {
    const s = b0 * sample + s1[c];
    s1[c] = b1 * sample - a3 * s + s2[c];
    s2[c] = b2 * sample - a4 * s;
    const value = s + r1[c];
    r1[c] = -2 * s - a1 * value + r2[c];
    r2[c] = s - a2 * value;
    return value;
  };
}

function meterBlocks(rate, layout) {
  // With both side and rear pairs, BS.2051 conventional 7.1 puts the
  // rears at ±135°, outside the ±60–120° weighting band of Annex 3.
  const hasSidePair = layout.includes('SL') && layout.includes('SR');
  const weights = layout.map(position => hasSidePair && (position === 'RL' || position === 'RR') ?
    1 : WEIGHTS.get(position));
  if (weights.some(weight => weight === undefined)) return {power: [], push() {}, supported: false};
  const filter = kWeighting(rate, layout.length);
  const buckets = new Float64Array(4), power = [];
  let elapsed = 0, step = 1, boundary = Math.round(rate / 10), sum = 0;
  return {power, supported: true, push(frame) {
    for (let i = 0; i < frame.length; i++) {
      if (weights[i]) {
        const value = filter(frame[i], i);
        sum += weights[i] * value * value;
      }
    }
    if (++elapsed < boundary) return;
    buckets[(step - 1) % 4] = sum;
    if (step >= 4) {
      const samples = elapsed - Math.round((step - 4) * rate / 10);
      power.push((buckets[0] + buckets[1] + buckets[2] + buckets[3]) / samples);
    }
    sum = 0;
    boundary = Math.round(++step * rate / 10);
  }};
}

// Polyphase bandlimited interpolation. The double-length ring gives each phase
// a contiguous window. Include the input sample peak and flush the FIR at EOS.
function truePeakMeter(channels) {
  const factor = 8, taps = 64, half = taps / 2;
  const history = Array.from({length: channels}, () => new Float64Array(taps * 2));
  const phases = Array.from({length: factor - 1}, (_, phase) => {
    const coefficients = new Float64Array(taps);
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const x = i - half + 1 - (phase + 1) / factor;
      const sinc = Math.sin(Math.PI * x) / (Math.PI * x);
      coefficients[i] = sinc * (0.42 + 0.5 * Math.cos(Math.PI * x / half) + 0.08 * Math.cos(2 * Math.PI * x / half));
      sum += coefficients[i];
    }
    for (let i = 0; i < taps; i++) coefficients[i] /= sum;
    return coefficients;
  });
  let cursor = 0, peak = 0;
  function push(frame) {
    for (let c = 0; c < channels; c++) {
      const ring = history[c], sample = frame[c];
      ring[cursor] = ring[cursor + taps] = sample;
      const start = cursor + 1;
      for (const coefficients of phases) {
        let value = 0;
        for (let i = 0; i < taps; i++) value += coefficients[i] * ring[start + i];
        const magn = Math.abs(value);
        if (magn > peak) peak = magn;
      }
    }
    cursor = (cursor + 1) % taps;
  }
  return {factor, push, finish() {
    const silence = new Float64Array(channels);
    for (let i = 0; i < half; i++) push(silence);
    return peak;
  }};
}

function spectrumMeter(rate, channels) {
  const n = 4096, half = n / 2, step = rate / n, nyquist = rate / 2;
  const edges = BAND_EDGES.filter(edge => edge < nyquist).concat(nyquist);
  const window = Float64Array.from({length: n}, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / n));
  const cosine = Float64Array.from({length: half}, (_, i) => Math.cos(2 * Math.PI * i / n));
  const sine = Float64Array.from({length: half}, (_, i) => -Math.sin(2 * Math.PI * i / n));
  const reversed = new Uint16Array(n), binBand = new Uint8Array(half + 1);
  for (let i = 1; i < n; i++) reversed[i] = (reversed[i >> 1] >> 1) | ((i & 1) * half);
  for (let i = 0, b = 0; i <= half; i++) {
    while (b + 1 < edges.length - 1 && i * step >= edges[b + 1]) b++;
    binBand[i] = b;
  }
  const buffers = Array.from({length: channels}, () => new Float64Array(n));
  const real = new Float64Array(n), imag = new Float64Array(n), powers = new Float64Array(edges.length - 1);
  const windowPower = window.reduce((sum, value) => sum + value * value, 0);
  let cursor = 0, filled = 0, windows = 0, until = n;

  function accumulate(count) {
    for (const channel of buffers) {
      imag.fill(0);
      const start = (cursor + n - count) % n;
      for (let i = 0; i < n; i++) real[reversed[i]] = i < count ? channel[(start + i) % n] * window[i] : 0;
      for (let length = 2; length <= n; length *= 2) {
        const mid = length / 2, stride = n / length;
        for (let base = 0; base < n; base += length) {
          for (let j = 0; j < mid; j++) {
            const left = base + j, right = left + mid, twiddle = j * stride;
            const re = cosine[twiddle] * real[right] - sine[twiddle] * imag[right];
            const im = sine[twiddle] * real[right] + cosine[twiddle] * imag[right];
            real[right] = real[left] - re;
            imag[right] = imag[left] - im;
            real[left] += re;
            imag[left] += im;
          }
        }
      }
      for (let i = 0; i <= half; i++) {
        const sides = i === 0 || i === half ? 1 : 2;
        powers[binBand[i]] += sides * (real[i] ** 2 + imag[i] ** 2);
      }
    }
    windows++;
  }

  return {push(frame) {
    for (let c = 0; c < channels; c++) buffers[c][cursor] = frame[c];
    cursor = (cursor + 1) % n;
    filled++;
    if (--until === 0) { accumulate(n); until = half; }
  }, finish() {
    if (!windows && filled) accumulate(filled);
    const total = powers.reduce((sum, power) => sum + power, 0);
    return {fftSize: n, binHz: step, nyquistHz: nyquist, windows,
      bands: Array.from(powers, (power, i) => ({minHz: edges[i], maxHz: edges[i + 1],
        meanSquare: windows ? power / (n * windowPower * windows * channels) : 0,
        fraction: total ? power / total : null}))};
  }};
}

class Decoder {
  constructor(engine, segment, targetRate) {
    this.segment = segment;
    this.targetRate = targetRate;
    this.hash = createHash('sha256');
    this.bytes = 0;
    this.buffer = Buffer.alloc(0);
    this.ended = false;
    this.stderr = '';
    this.child = spawn(engine.executable, ['--hifi-scan-v1'], {
      env: engine.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stderr.on('data', bytes => { this.stderr = (this.stderr + bytes.toString()).slice(-8192); });
    this.closed = new Promise(resolve => {
      this.child.once('close', code => resolve(code));
      this.child.once('error', error => { this.spawnError = error; });
    });
    this.child.stdin.on('error', error => { this.inputError = error; });
    this.child.stdin.end([segment.uri, segment.witness, segment.startNs, segment.stopNs, targetRate || 0].join('\t') + '\n', 'ascii');
    this.iterator = this.child.stdout.iterator({destroyOnReturn: false});
  }
  async read() {
    if (this.ended) return null;
    const item = await this.iterator.next();
    if (!item.done) return item.value;
    this.ended = true;
    const code = await this.closed;
    if (this.spawnError || (code !== null && !this.meta && !/STILL_HIFI_V1 /u.test(this.stderr)))
      throw failure('UNAVAILABLE', this.spawnError);
    if (code !== 0 || this.inputError) {
      const tag = [...this.stderr.matchAll(/(?:^|\n)STILL_HIFI_V1 ([A-Z_]+)\r?(?=\n|$)/gu)].at(-1)?.[1];
      throw failure(Object.hasOwn(MESSAGES, tag) ? tag : 'DECODE');
    }
    return null;
  }
  async header() {
    let line = Buffer.alloc(0);
    for (;;) {
      const bytes = await this.read();
      if (!bytes) throw failure('PROTOCOL');
      const separator = bytes.indexOf(10);
      const size = separator < 0 ? bytes.length : separator;
      if (line.length + size > 4096) throw failure('PROTOCOL');
      line = Buffer.concat([line, bytes.subarray(0, size)]);
      if (separator < 0) continue;
      this.buffer = bytes.subarray(size + 1);
      break;
    }
    let meta;
    try { meta = JSON.parse(line); } catch (error) { throw failure('PROTOCOL', error); }
    const {source, range, streamRate, streamFormat, gstreamer} = meta || {};
    const {startNs, stopNs} = this.segment;
    if (!source || !range || !Number.isInteger(source.rate) || source.rate < 8000 || source.rate > 768000 ||
        !Number.isInteger(source.channels) || source.channels < 1 || source.channels > 8 ||
        !Array.isArray(source.layout) || source.layout.length !== source.channels ||
        !source.layout.every(name => typeof name === 'string') ||
        !['wave', 'flac'].includes(source.container) || !['integer', 'float'].includes(source.sampleType) ||
        !Number.isInteger(source.validBits) || source.validBits < 1 || source.validBits > 64 ||
        !Number.isSafeInteger(source.totalFrames) || source.totalFrames < 1 ||
        !Number.isSafeInteger(range.frames) || range.frames < 1 ||
        range.startFrame !== roundedFrame(startNs, source.rate) ||
        range.endFrame !== (stopNs < 0 ? source.totalFrames : roundedFrame(stopNs, source.rate)) ||
        range.endFrame > source.totalFrames || range.frames !== range.endFrame - range.startFrame ||
        streamRate !== (this.targetRate || source.rate) || typeof gstreamer !== 'string' ||
        streamFormat !== (source.sampleType === 'float' || streamRate !== source.rate ? 'F64LE' : 'S32LE'))
      throw failure('PROTOCOL');
    const expected = Number(BigInt(range.frames) * BigInt(streamRate) / BigInt(source.rate));
    this.resampled = streamRate !== source.rate;
    this.minFrames = this.resampled ? Math.max(1, expected - 1) : expected;
    this.maxFrames = this.resampled ? expected + 1 : expected;
    this.bytesPerFrame = source.channels * (streamFormat === 'F64LE' ? 8 : 4);
    this.meta = meta;
    range.requestedStartNs = startNs;
    range.requestedStopNs = stopNs;
  }
  async more() {
    const chunk = await this.read();
    if (chunk) this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    return chunk !== null;
  }
  consume(size) {
    const bytes = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    this.bytes += size;
    if (this.bytes > this.maxFrames * this.bytesPerFrame || this.bytes / this.bytesPerFrame > MAX_REQUEST_FRAMES)
      throw failure('PROTOCOL');
    this.hash.update(bytes);
    return bytes;
  }
  async prefix(frames) {
    const size = Math.min(frames, this.meta.range.frames) * this.bytesPerFrame;
    while (this.buffer.length < size && await this.more()) { /* read a bounded prefix */ }
    if (this.buffer.length < size) throw failure('PROTOCOL');
    return this.consume(size);
  }
  async take(frames) {
    while (this.buffer.length < this.bytesPerFrame && await this.more()) { /* complete a frame */ }
    const size = Math.min(frames, Math.floor(this.buffer.length / this.bytesPerFrame)) * this.bytesPerFrame;
    if (size) return this.consume(size);
    if (this.buffer.length) throw failure('PROTOCOL');
    return null;
  }
  async finish() {
    while (await this.take(8192)) { /* retain the digest even outside the overlap */ }
    const frames = this.bytes / this.bytesPerFrame;
    if (frames < this.minFrames || frames > this.maxFrames || !Number.isInteger(frames))
      throw failure(this.resampled ? 'SRC' : 'PROTOCOL');
    return {frames, measuredPcmSha256: this.hash.digest('hex')};
  }
}

function roundedFrame(ns, rate) {
  return Number((BigInt(ns) * BigInt(rate) + 500_000_000n) / 1_000_000_000n);
}
function sampleAt(bytes, offset, format) {
  return format === 'S32LE' ? bytes.readInt32LE(offset) / INT_SCALE : bytes.readDoubleLE(offset);
}
function baseRow(decoder, measured, truePeakOversample = null) {
  const {source, range, gstreamer, streamRate, streamFormat} = decoder.meta;
  const {uri, witness, rangeWitness} = decoder.segment;
  const measurement = {version: VERSION, scope: 'track', profile: PROFILE + streamRate,
    rate: streamRate, frames: measured.frames, resampled: decoder.resampled, gstreamer, truePeakOversample};
  const key = digest([uri, witness, rangeWitness, source, range, measurement, measured.measuredPcmSha256]);
  return {identity: digest([uri, witness]), fileWitness: witness, key, source, range, measurement,
    pcmSha256: streamFormat === 'S32LE' ? measured.measuredPcmSha256 : null, ...measured};
}

async function measure(decoder, budgetSeconds) {
  const {source, streamRate, streamFormat, range} = decoder.meta;
  if (range.frames / source.rate > budgetSeconds) throw failure('LIMIT');
  const step = streamFormat === 'S32LE' ? 4 : 8;
  const sample = new Float64Array(source.channels);
  const peaks = truePeakMeter(source.channels);
  const spectrum = spectrumMeter(streamRate, source.channels);
  const blocks = meterBlocks(streamRate, source.layout);
  const positiveRail = streamFormat === 'S32LE' ? 1 - 2 ** (1 - source.validBits) : 1;
  const railRun = new Uint32Array(source.channels);
  let chunk, sum = 0, samplePeak = 0, fullScaleSamples = 0, clippedSamples = 0, longestFullScaleRun = 0;
  while ((chunk = await decoder.take(8192))) {
    for (let offset = 0; offset < chunk.length;) {
      for (let c = 0; c < source.channels; c++, offset += step) {
        const value = sampleAt(chunk, offset, streamFormat);
        if (!Number.isFinite(value) || Math.abs(value) > 1e7) throw failure('INVALID_SAMPLE');
        const magnitude = Math.abs(value);
        sum += value * value;
        samplePeak = Math.max(magnitude, samplePeak);
        const rail = value >= positiveRail || value <= -1;
        if (rail) {
          fullScaleSamples++;
          longestFullScaleRun = Math.max(longestFullScaleRun, ++railRun[c]);
        } else {
          railRun[c] = 0;
        }
        if (magnitude > 1) clippedSamples++;
        sample[c] = value;
      }
      blocks.push(sample);
      peaks.push(sample);
      spectrum.push(sample);
    }
  }
  const measured = await decoder.finish();
  const row = baseRow(decoder, measured, peaks.factor);
  const truePeak = Math.max(samplePeak, peaks.finish());
  const rmsDbfs = amplitudeDb(Math.sqrt(sum / (measured.frames * source.channels)));
  const samplePeakDbfs = amplitudeDb(samplePeak);
  return {row: {...row, ...integrated(blocks.power, blocks.supported),
    samplePeak, samplePeakDbfs, truePeak, truePeakDbtp: amplitudeDb(truePeak), fullScaleSamples, clippedSamples,
    longestFullScaleRun, intersampleOver: truePeak > 1, rmsDbfs,
    crestFactorDb: rmsDbfs === null ? null : samplePeakDbfs - rmsDbfs,
    spectrum: spectrum.finish()}, blocks: blocks.power, supported: blocks.supported};
}

function alignedOffset(a, b, frameBytes, maxOffset) {
  const width = 8;
  const aFrames = a.length / frameBytes, bFrames = b.length / frameBytes;
  if (!Number.isInteger(aFrames) || !Number.isInteger(bFrames)) throw failure('PROTOCOL');
  if (Math.min(aFrames, bFrames) < width * 2) return null;
  const votes = new Map();
  const last = aFrames - width;
  for (let index = 0; index < 24; index++) {
    const from = Math.floor(index * last / 23);
    if (index && from - Math.floor((index - 1) * last / 23) < width && from !== last) continue;
    const anchor = a.subarray(from * frameBytes, (from + width) * frameBytes);
    if (anchor.equals(Buffer.alloc(anchor.length, anchor.subarray(0, frameBytes)))) continue;
    const end = Math.min(bFrames - width, from + maxOffset) * frameBytes;
    const offsets = new Set();
    let hit = Math.max(0, from - maxOffset) * frameBytes;
    while ((hit = b.indexOf(anchor, hit)) !== -1 && hit <= end) {
      if (hit % frameBytes === 0) offsets.add(from - hit / frameBytes);
      if (offsets.size > 64) break;
      hit++;
    }
    if (offsets.size <= 64) for (const offset of offsets) votes.set(offset, (votes.get(offset) || 0) + 1);
  }
  const ranked = Array.from(votes).sort((a, b) => b[1] - a[1]);
  return ranked[0]?.[1] >= 2 && ranked[0][1] > (ranked[1]?.[1] || 0) ? ranked[0][0] : null;
}

function promotePrefix(decoder, bytes) {
  if (decoder.meta.streamFormat === 'F64LE') {
    const normalizedZero = Buffer.from(bytes);
    for (let i = 0; i < bytes.length; i += 8) if (bytes.readDoubleLE(i) === 0) normalizedZero.writeDoubleLE(0, i);
    return normalizedZero;
  }
  const doubles = Buffer.allocUnsafe(bytes.length * 2);
  for (let i = 0; i < bytes.length; i += 4) doubles.writeDoubleLE(bytes.readInt32LE(i) / INT_SCALE, i * 2);
  return doubles;
}

class CompareCursor {
  constructor(decoder, prefix) { this.decoder = decoder; this.chunk = prefix; this.index = 0; }
  available() { return (this.chunk.length - this.index) / this.decoder.bytesPerFrame; }
  advance(frames) { this.index += frames * this.decoder.bytesPerFrame; }
  async refill() {
    if (this.available()) return;
    this.chunk = await this.decoder.take(8192) ?? Buffer.alloc(0);
    this.index = 0;
  }
  async skip(frames) {
    while (frames) {
      await this.refill();
      const skipping = Math.min(frames, this.available());
      if (!skipping) throw failure('PROTOCOL');
      this.advance(skipping);
      frames -= skipping;
    }
  }
}

function fftInPlace(real, imag, inverse) {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j ^= bit;
    if (i < j) {
      let tmp = real[i]; real[i] = real[j]; real[j] = tmp;
      tmp = imag[i]; imag[i] = imag[j]; imag[j] = tmp;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wCos = Math.cos(angle), wSin = Math.sin(angle);
    for (let base = 0; base < n; base += len) {
      let curCos = 1, curSin = 0;
      for (let j = 0; j < half; j++) {
        const left = base + j, right = left + half;
        const re = curCos * real[right] - curSin * imag[right];
        const im = curSin * real[right] + curCos * imag[right];
        real[right] = real[left] - re;
        imag[right] = imag[left] - im;
        real[left] += re;
        imag[left] += im;
        const nextCos = curCos * wCos - curSin * wSin;
        curSin = curSin * wCos + curCos * wSin;
        curCos = nextCos;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { real[i] /= n; imag[i] /= n; }
  }
}

function monoFrames(bytes, format, channels) {
  const step = format === 'S32LE' ? 4 : 8;
  const frameBytes = channels * step;
  const count = Math.floor(bytes.length / frameBytes);
  const out = new Float64Array(count);
  for (let f = 0, offset = 0; f < count; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++, offset += step) sum += sampleAt(bytes, offset, format);
    out[f] = sum / channels;
  }
  return out;
}

function waveformAlignedOffset(prefixA, prefixB, formatA, formatB, channels, limit) {
  const a = monoFrames(prefixA, formatA, channels);
  const b = monoFrames(prefixB, formatB, channels);
  const na = a.length, nb = b.length, minLen = Math.min(na, nb);
  if (minLen < 64) return null;
  const maxLag = Math.min(limit, Math.floor(minLen / 2));
  const pa = new Float64Array(na + 1), pa2 = new Float64Array(na + 1);
  for (let i = 0; i < na; i++) { pa[i + 1] = pa[i] + a[i]; pa2[i + 1] = pa2[i] + a[i] * a[i]; }
  const pb = new Float64Array(nb + 1), pb2 = new Float64Array(nb + 1);
  for (let i = 0; i < nb; i++) { pb[i + 1] = pb[i] + b[i]; pb2[i + 1] = pb2[i] + b[i] * b[i]; }
  let m = 1;
  while (m < na + nb) m <<= 1;
  const ar = new Float64Array(m), ai = new Float64Array(m);
  const br = new Float64Array(m), bi = new Float64Array(m);
  ar.set(a); br.set(b);
  fftInPlace(ar, ai, false);
  fftInPlace(br, bi, false);
  for (let k = 0; k < m; k++) {
    const re = ar[k] * br[k] + ai[k] * bi[k];
    const im = ai[k] * br[k] - ar[k] * bi[k];
    ar[k] = re; ai[k] = im;
  }
  fftInPlace(ar, ai, true);
  let bestAbs = -1, bestOffset = 0, bestR = 0, r0 = null, hasEnergy = false;
  for (let d = -maxLag; d <= maxLag; d++) {
    const a0 = d >= 0 ? d : 0;
    const b0 = d >= 0 ? 0 : -d;
    const L = Math.min(na - a0, nb - b0);
    if (L < 32) continue;
    const sumA = pa[a0 + L] - pa[a0], sumA2 = pa2[a0 + L] - pa2[a0];
    const sumB = pb[b0 + L] - pb[b0], sumB2 = pb2[b0 + L] - pb2[b0];
    const varA = sumA2 - (sumA * sumA) / L;
    const varB = sumB2 - (sumB * sumB) / L;
    if (varA <= 1e-18 || varB <= 1e-18) continue;
    hasEnergy = true;
    const dot = ar[d >= 0 ? d : m + d];
    const r = (dot - (sumA * sumB) / L) / Math.sqrt(varA * varB);
    const absR = Math.abs(r);
    if (d === 0) r0 = r;
    if (absR > bestAbs) { bestAbs = absR; bestOffset = d; bestR = r; }
  }
  if (!hasEnergy) return {silentPrefix: true};
  if (bestAbs < MIN_WAVEFORM_CORRELATION) return null;
  if (r0 !== null && Math.abs(r0) >= MIN_WAVEFORM_CORRELATION && Math.abs(r0) >= bestAbs - 1e-5) {
    return {offset: 0, correlation: r0};
  }
  return {offset: bestOffset, correlation: bestR};
}

async function compareScans(a, b, limit, alignmentMode = 'exact') {
  const first = a.meta.source, second = b.meta.source;
  const compatible = first.rate === second.rate && first.channels === second.channels &&
    !first.layout.includes('UNKNOWN') && first.layout.every((position, i) => position === second.layout[i]);
  const integers = a.meta.streamFormat === 'S32LE' && b.meta.streamFormat === 'S32LE';

  if (!compatible) {
    const [left, right] = await Promise.all([a.finish(), b.finish()]);
    return {status: 'unsupported', reason: first.rate !== second.rate ? 'sample-rate' : 'channel-layout',
      offsetFrames: null, a: baseRow(a, left), b: baseRow(b, right)};
  }

  const [prefixA, prefixB] = await Promise.all([a.prefix(limit + 8192), b.prefix(limit + 8192)]);
  const exactCandidate = alignedOffset(integers ? prefixA : promotePrefix(a, prefixA),
    integers ? prefixB : promotePrefix(b, prefixB), first.channels * (integers ? 4 : 8), limit);
  const waveform = alignmentMode === 'abx' && exactCandidate === null
    ? waveformAlignedOffset(prefixA, prefixB, a.meta.streamFormat, b.meta.streamFormat, first.channels, limit)
    : null;
  const candidate = exactCandidate ?? (waveform && !waveform.silentPrefix ? waveform.offset : null);
  const ca = new CompareCursor(a, prefixA), cb = new CompareCursor(b, prefixB);
  const skipA = Math.max(candidate ?? 0, 0), skipB = Math.max(-(candidate ?? 0), 0);
  await Promise.all([ca.skip(skipA), cb.skip(skipB)]);
  const stepA = a.meta.streamFormat === 'S32LE' ? 4 : 8;
  const stepB = b.meta.streamFormat === 'S32LE' ? 4 : 8;
  let overlapFrames = 0, differingFrames = 0, differingSamples = 0, peakDifference = 0, squared = 0;
  let sumMonoA = 0, sumMonoB = 0, sumMonoA2 = 0, sumMonoB2 = 0, sumMonoAB = 0;
  for (;;) {
    await Promise.all([ca.refill(), cb.refill()]);
    const frames = Math.min(ca.available(), cb.available());
    if (!frames) break;
    let ia = ca.index, ib = cb.index;
    for (let f = 0; f < frames; f++) {
      let differs = false, monoA = 0, monoB = 0;
      for (let c = 0; c < first.channels; c++, ia += stepA, ib += stepB) {
        const sa = sampleAt(ca.chunk, ia, a.meta.streamFormat);
        const sb = sampleAt(cb.chunk, ib, b.meta.streamFormat);
        monoA += sa;
        monoB += sb;
        const delta = sa - sb;
        if (delta !== 0) {
          differingSamples++;
          peakDifference = Math.max(peakDifference, Math.abs(delta));
          squared += delta * delta;
          differs = true;
        }
      }
      if (alignmentMode === 'abx') {
        monoA /= first.channels; monoB /= first.channels;
        sumMonoA += monoA; sumMonoB += monoB;
        sumMonoA2 += monoA * monoA; sumMonoB2 += monoB * monoB;
        sumMonoAB += monoA * monoB;
      }
      differingFrames += Number(differs);
    }
    ca.advance(frames);
    cb.advance(frames);
    overlapFrames += frames;
  }
  const [left, right] = await Promise.all([a.finish(), b.finish()]);
  const equal = differingFrames === 0 && skipA === 0 && skipB === 0 && left.frames === right.frames;
  const ratio = differingFrames / overlapFrames;
  // Sparse anchor coincidences alone cannot prove a shared timeline. Reject
  // exact alignment if exact agreement across the proposed overlap is below 90%.
  const exactAligned = exactCandidate !== null && ratio <= 0.1;
  let waveformAligned = false, waveformOffset = null;
  if (!exactAligned && alignmentMode === 'abx') {
    if (waveform && !waveform.silentPrefix) {
      waveformAligned = true;
      waveformOffset = waveform.offset;
    } else if (waveform?.silentPrefix && skipA === 0 && skipB === 0 && left.frames === right.frames && overlapFrames >= 64) {
      const varA = sumMonoA2 - (sumMonoA * sumMonoA) / overlapFrames;
      const varB = sumMonoB2 - (sumMonoB * sumMonoB) / overlapFrames;
      if (varA > 1e-18 && varB > 1e-18) {
        const fullR = (sumMonoAB - (sumMonoA * sumMonoB) / overlapFrames) / Math.sqrt(varA * varB);
        if (Math.abs(fullR) >= MIN_WAVEFORM_CORRELATION) {
          waveformAligned = true;
          waveformOffset = 0;
        }
      }
    }
  }
  const aligned = exactAligned || waveformAligned;
  const resolvedOffset = equal ? 0 : exactAligned ? exactCandidate : waveformAligned ? waveformOffset : null;
  const status = equal ? 'equal' : !aligned ? 'unaligned' : resolvedOffset ? 'offset' : 'different';
  return {status, offsetFrames: resolvedOffset, comparedOffsetFrames: resolvedOffset ?? candidate ?? 0,
    a: baseRow(a, left), b: baseRow(b, right), precision: integers ? 'canonical-s32' : 'decoded-f64',
    alignment: {method: exactAligned || alignmentMode !== 'abx' ? 'exact-frame-anchors' : 'normalized-cross-correlation',
      maxOffsetFrames: limit,
      reason: equal || aligned ? null : candidate === null ? 'no-unique-offset' : 'insufficient-overlap-agreement',
      aRange: [skipA, skipA + overlapFrames], bRange: [skipB, skipB + overlapFrames],
      unmatchedA: left.frames - overlapFrames, unmatchedB: right.frames - overlapFrames},
    overlapFrames, differingFrames, differingSamples, differingFrameRate: ratio,
    differingSampleRate: differingSamples / (overlapFrames * first.channels), peakDifference,
    rmsDifference: Math.sqrt(squared / (overlapFrames * first.channels))};
}

function albumRow(tracks, powers, supported) {
  const profiles = tracks.map(row => row.measurement.profile);
  const rate = profiles.every(profile => profile === profiles[0]) ? tracks[0].measurement.rate : null;
  const maxima = field => Math.max(...tracks.map(row => row[field]));
  const sum = field => tracks.reduce((total, row) => total + row[field], 0);
  const samplePeak = maxima('samplePeak'), truePeak = maxima('truePeak');
  return {key: digest([VERSION, tracks.map(row => row.key)]), tracks,
    measurement: {version: VERSION, scope: 'album', profiles, rate, profile: rate === null ? null : profiles[0]},
    ...integrated(powers, supported), samplePeak, samplePeakDbfs: amplitudeDb(samplePeak), truePeak,
    truePeakDbtp: amplitudeDb(truePeak), fullScaleSamples: sum('fullScaleSamples'),
    clippedSamples: sum('clippedSamples'), longestFullScaleRun: maxima('longestFullScaleRun'), intersampleOver: truePeak > 1};
}

async function perform(engine, request) {
  const children = new Set();
  const killTimers = new Set();
  let cancelled = null;
  function terminateChild(decoder) {
    try { decoder.child.kill(); } catch {}
    if (process.platform !== 'win32') {
      const timer = setTimeout(() => {
        killTimers.delete(timer);
        try { decoder.child.kill('SIGKILL'); } catch {}
      }, CHILD_SIGKILL_GRACE_MS);
      timer.unref?.();
      killTimers.add(timer);
      decoder.closed.then(() => { clearTimeout(timer); killTimers.delete(timer); });
    }
  }
  function onCancel(reason) {
    cancelled = reason;
    for (const child of children) terminateChild(child);
  }
  parentPort.on('message', onCancel);
  async function open(segment, rate) {
    if (cancelled) throw failure(cancelled);
    const decoder = new Decoder(engine, segment, rate);
    children.add(decoder);
    decoder.closed.then(() => children.delete(decoder));
    await decoder.header();
    return decoder;
  }
  try {
    const {segments, targetRates, job} = request;
    if (job === 'probe') {
      const decoder = await open(segments[0], null);
      return {source: decoder.meta.source, range: decoder.meta.range};
    }
    if (job === 'compare') {
      const [a, b] = await Promise.all(segments.map(segment => open(segment, null)));
      return await compareScans(a, b, request.maxOffsetFrames, request.alignmentMode);
    }
    const tracks = [], powers = [];
    let supported = true, remaining = MAX_ALBUM_SECONDS;
    for (let i = 0; i < segments.length; i++) {
      const decoder = await open(segments[i], targetRates[i]);
      const result = await measure(decoder, remaining);
      tracks.push(result.row);
      remaining -= result.row.range.frames / result.row.source.rate;
      for (const power of result.blocks) powers.push(power);
      supported &&= result.supported;
    }
    return job === 'track' ? tracks[0] : albumRow(tracks, powers, supported);
  } catch (error) {
    throw cancelled ? failure(cancelled) : error;
  } finally {
    parentPort.off('message', onCancel);
    await Promise.all(Array.from(children, decoder => {
      decoder.child.stdout?.destroy();
      decoder.child.stderr?.destroy();
      terminateChild(decoder);
      return decoder.closed;
    }));
    for (const timer of killTimers) clearTimeout(timer);
    killTimers.clear();
  }
}

if (!isMainThread && workerData?.stillHifiAnalysis === VERSION) {
  perform(workerData.engine, workerData.request).then(
    value => parentPort.postMessage({value}),
    error => parentPort.postMessage({error: error.code ?? 'ERR_HIFI_DECODE'})
  );
}

function runWorker(engine, request, signal) {
  checkCancelled(signal);
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {workerData: {stillHifiAnalysis: VERSION, engine, request}});
    let aborted = null, message = null, workerError = null, terminateTimer = null;
    function cancel(reason) {
      aborted ??= reason;
      try { worker.postMessage(aborted); } catch {}
      if (!terminateTimer) {
        terminateTimer = setTimeout(() => {
          terminateTimer = null;
          void worker.terminate().catch(() => {});
        }, WORKER_TERMINATE_GRACE_MS);
        terminateTimer.unref?.();
      }
    }
    const abort = () => cancel('CANCELLED');
    signal?.addEventListener('abort', abort, {once: true});
    const timer = setTimeout(() => cancel('TIMEOUT'), MAX_SCAN_MS);
    worker.once('message', data => { message = data; });
    worker.once('error', error => { workerError = error; });
    worker.once('exit', code => {
      clearTimeout(timer);
      if (terminateTimer) { clearTimeout(terminateTimer); terminateTimer = null; }
      signal?.removeEventListener('abort', abort);
      if (aborted) reject(failure(aborted));
      else if (workerError || code !== 0 || !message) reject(failure('UNAVAILABLE', workerError));
      else if (message.error) reject(failure(message.error.slice('ERR_HIFI_'.length)));
      else resolve(message.value);
    });
  });
}

function checkedRate(rate) {
  if (rate == null) return null;
  if (!Number.isInteger(rate) || rate < 8000 || rate > 768000) throw failure('REQUEST');
  return rate;
}

function createHifiAnalysis({executable, runtimeEnvironment = {}, scan = runWorker, analysisStore} = {}) {
  const reader = createMediaFileReader();
  const caches = Object.fromEntries(Object.keys(CACHE_LIMITS).map(job => [job, new Map()]));
  const pending = new Map();
  const env = childEnvironment(runtimeEnvironment);
  const engine = {executable, env};
  let active = 0;

  async function verify(segment) {
    const {path: file, witness, startNs = 0, stopNs = -1, rangeWitness = null} = segment || {};
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file || /[\0\r\n]/u.test(file) ||
        typeof witness !== 'string' || !/^\d+:\d+:\d+:-?\d+:-?\d+$/u.test(witness) ||
        !Number.isSafeInteger(startNs) || startNs < 0 ||
        !(stopNs === -1 || Number.isSafeInteger(stopNs) && stopNs > startNs) ||
        !(rangeWitness === null || typeof rangeWitness === 'string' && rangeWitness.length <= 256))
      throw failure('REQUEST');
    let current;
    try { current = await reader.inspect(file); } catch (cause) { throw failure('FILE_CHANGED', cause); }
    if (current.identity !== witness) throw failure('FILE_CHANGED');
    if (current.stat.size < 1n || current.stat.size > MAX_FILE_BYTES) throw failure('LIMIT');
    const uri = pathToFileURL(file).href;
    if (!uri.startsWith('file:///') || uri.length > 15000) throw failure('REQUEST');
    return {uri, witness, startNs, stopNs, rangeWitness};
  }

  async function share(task, signal) {
    task.clients++;
    const cancelled = Promise.withResolvers();
    function abort() {
      if (--task.clients === 0) task.controller.abort();
      else cancelled.reject(failure('CANCELLED'));
    }
    signal?.addEventListener('abort', abort, {once: true});
    try {
      const value = await Promise.race([task.result, cancelled.promise]);
      checkCancelled(signal);
      return structuredClone(value);
    } finally {
      signal?.removeEventListener('abort', abort);
      if (!signal?.aborted) task.clients--;
    }
  }

  async function run(job, requested, options = {}) {
    const {signal, dsp, maxOffsetFrames = DEFAULT_OFFSET, alignmentMode = 'exact'} = options;
    checkCancelled(signal);
    if (!Array.isArray(requested) || requested.length < 1 || requested.length > 100 ||
        !Number.isInteger(maxOffsetFrames) || maxOffsetFrames < 0 || maxOffsetFrames > MAX_OFFSET ||
        !['exact', 'abx'].includes(alignmentMode) ||
        dsp && (job === 'compare' || typeof dsp !== 'object' || Array.isArray(dsp) ||
          Object.keys(dsp).some(key => key !== 'targetRate' && key !== 'targetRates')))
      throw failure('REQUEST');
    const perTrack = dsp?.targetRates;
    if (perTrack !== undefined && (job !== 'album' || dsp.targetRate != null ||
        !Array.isArray(perTrack) || perTrack.length !== requested.length))
      throw failure('REQUEST');
    const targetRates = Array.from(requested, (_, i) => checkedRate(perTrack ? perTrack[i] : dsp?.targetRate));
    if (!executable || !path.isAbsolute(executable)) throw failure('UNAVAILABLE');
    if (active >= 2) throw failure('BUSY');
    active++;
    try {
      const rawSegments = structuredClone(requested);
      const segments = [];
      for (const segment of rawSegments) { checkCancelled(signal); segments.push(await verify(segment)); }
      const request = {job, segments, targetRates, maxOffsetFrames, ...(job === 'compare' && alignmentMode !== 'exact' ? {alignmentMode} : {})};
      let helper;
      try { helper = await stat(executable, {bigint: true}); } catch (cause) { throw failure('UNAVAILABLE', cause); }
      if (!helper.isFile()) throw failure('UNAVAILABLE');
      const helperFields = [executable, helper.dev.toString(), helper.ino.toString(), helper.size.toString(), helper.mtimeNs.toString(), helper.ctimeNs.toString()];
      const key = digest([VERSION, request, ...helperFields]);
      // Only an explicit offline IPC request supplies this write-only sink.
      // Neither the scanner inputs nor the four LRUs ever read persisted data.
      const trackIds = options.persistTrackIds;
      function persist(entry) {
        if (!analysisStore || job === 'probe' || alignmentMode === 'abx' || !Array.isArray(trackIds) || entry.saved) return;
        entry.saved = true;
        analysisStore.save({request, key, version: VERSION, helperIdentity: digest(helperFields), trackIds,
          value: entry.value, measuredAt: entry.measuredAt});
      }
      checkCancelled(signal);
      const cache = caches[job], cached = cache.get(key);
      if (cached) {
        cache.delete(key); cache.set(key, cached);
        persist(cached);
        return structuredClone(cached.value);
      }
      const existing = pending.get(key);
      if (existing && !existing.controller.signal.aborted) {
        const result = await share(existing, signal);
        persist(existing.entry);
        return result;
      }
      const controller = new AbortController();
      const task = {controller, clients: 0};
      task.result = (async () => {
        const value = await scan(engine, request, controller.signal);
        for (const segment of rawSegments) { checkCancelled(controller.signal); await verify(segment); }
        checkCancelled(controller.signal);
        task.entry = {value, measuredAt: new Date().toISOString(), saved: false};
        cache.set(key, task.entry);
        if (cache.size > CACHE_LIMITS[job]) cache.delete(cache.keys().next().value);
        return value;
      })().finally(() => {if (pending.get(key) === task) pending.delete(key);});
      pending.set(key, task);
      const result = await share(task, signal);
      persist(task.entry);
      return result;
    } finally {
      active--;
    }
  }

  return {
    probe: (segment, options) => run('probe', [segment], options),
    analyze: (segment, options) => run('track', [segment], options),
    analyzeAlbum: (segments, options) => run('album', segments, options),
    compare: (a, b, options) => run('compare', [a, b], options)
  };
}

module.exports = {createHifiAnalysis};
