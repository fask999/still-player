'use strict';

const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {stat} = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {isMainThread, parentPort, Worker, workerData} = require('node:worker_threads');
const {createMediaFileReader} = require('./media-file-safety');
const {childEnvironment} = require('./gstreamer-transport');

const {createStft, memorySnapshot} = require('./hifi-stft');
const {createPcmEventDetector} = require('./pcm-event-detector');
const MAX_DIFF_BUCKETS = 2048;
const VERSION = 'still-pcm-analysis-v2';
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

function profileForRate(rate) {
  return Number.isInteger(rate) && rate >= 8000 && rate <= 768000 ? PROFILE + rate : null;
}

function canonicalProfileHash(request) {
  return digest([request.targetRates, request.maxOffsetFrames]);
}

function canonicalRangeHash({startNs = 0, stopNs = -1, rangeWitness = null} = {}) {
  return digest([startNs, stopNs, rangeWitness]);
}

function canonicalResultJson(value) {
  return JSON.stringify(value, (field, item) => (field === 'stft' || field === 'events') ? undefined : item);
}

function normalizeAnalysisSegment(segment) {
  const {path: file, uri: rawUri, witness, startNs = 0, stopNs = -1, rangeWitness = null} = segment || {};
  if (typeof witness !== 'string' || !/^\d+:\d+:\d+:-?\d+:-?\d+$/u.test(witness) ||
      !Number.isSafeInteger(startNs) || startNs < 0 ||
      !(stopNs === -1 || Number.isSafeInteger(stopNs) && stopNs > startNs) ||
      !(rangeWitness === null || typeof rangeWitness === 'string' && rangeWitness.length <= 256))
    throw failure('REQUEST');
  let uri = rawUri;
  if (file !== undefined) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file || /[\0\r\n]/u.test(file))
      throw failure('REQUEST');
    const derived = pathToFileURL(file).href;
    if (uri !== undefined && uri !== derived) throw failure('REQUEST');
    uri = derived;
  }
  if (typeof uri !== 'string' || !uri.startsWith('file:///') || uri.length > 15000) throw failure('REQUEST');
  return {uri, witness, startNs, stopNs, rangeWitness};
}

function buildCanonicalAnalysisRequest({job, segments, targetRates, maxOffsetFrames = DEFAULT_OFFSET, alignmentMode = 'exact'} = {}) {
  if (!Object.hasOwn(CACHE_LIMITS, job) || !Array.isArray(segments) || segments.length < 1 || segments.length > 100 ||
      !Number.isInteger(maxOffsetFrames) || maxOffsetFrames < 0 || maxOffsetFrames > MAX_OFFSET ||
      !['exact', 'abx'].includes(alignmentMode))
    throw failure('REQUEST');
  if (targetRates !== undefined && (!Array.isArray(targetRates) || targetRates.length !== segments.length))
    throw failure('REQUEST');
  const normalizedSegments = segments.map(normalizeAnalysisSegment);
  const normalizedRates = Array.from(normalizedSegments, (_, i) => checkedRate(targetRates?.[i]));
  return {job, segments: normalizedSegments, targetRates: normalizedRates, maxOffsetFrames,
    ...(job === 'compare' && alignmentMode !== 'exact' ? {alignmentMode} : {})};
}

async function inspectHelperIdentity(executable) {
  if (!executable || !path.isAbsolute(executable)) throw failure('UNAVAILABLE');
  let helper;
  try { helper = await stat(executable, {bigint: true}); } catch (cause) { throw failure('UNAVAILABLE', cause); }
  if (!helper.isFile()) throw failure('UNAVAILABLE');
  const helperFields = [executable, helper.dev.toString(), helper.ino.toString(), helper.size.toString(), helper.mtimeNs.toString(), helper.ctimeNs.toString()];
  return {helperFields, helperIdentity: digest(helperFields)};
}

function computeAnalysisRequestKey(request, helperFields, version = VERSION) {
  return digest([version, request, ...helperFields]);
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
function truePeakMeter(channels, onIntersample = null, {computeBoundaryBound = true} = {}) {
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
  let cursor = 0, peak = 0, boundaryPeak = 0, frameIndex = 0;
  function kadaneBound(coefficients, ring, start) {
    let best = 0, maxEnding = 0, minEnding = 0;
    for (let i = 0; i < coefficients.length; i++) {
      const term = coefficients[i] * ring[start + i];
      maxEnding = Math.max(term, maxEnding + term);
      minEnding = Math.min(term, minEnding + term);
      best = Math.max(best, Math.abs(maxEnding), Math.abs(minEnding));
    }
    return best;
  }
  function push(frame) {
    const currentFrame = frameIndex++;
    for (let c = 0; c < channels; c++) {
      const ring = history[c], sample = frame[c];
      ring[cursor] = ring[cursor + taps] = sample;
      const start = cursor + 1;
      for (let p = 0; p < phases.length; p++) {
        const coefficients = phases[p];
        let value = 0;
        for (let i = 0; i < taps; i++) value += coefficients[i] * ring[start + i];
        const magn = Math.abs(value);
        if (magn > peak) peak = magn;
        if (onIntersample && magn > 1) onIntersample(currentFrame, c, p + 1, magn);
        if (computeBoundaryBound) {
          const bound = kadaneBound(coefficients, ring, start);
          if (bound > boundaryPeak) boundaryPeak = bound;
        }
      }
    }
    cursor = (cursor + 1) % taps;
  }
  return {factor, push, boundaryPeak: () => boundaryPeak, finish() {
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
  constructor(engine, segment, targetRate, filterField = null, checkpointStride = 0) {
    this.segment = segment;
    this.targetRate = targetRate;
    this.filterField = filterField;
    this.checkpointStride = checkpointStride;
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
    const fields = [segment.uri, segment.witness, segment.startNs, segment.stopNs, targetRate || 0];
    if (filterField) fields.push(filterField);
    this.child.stdin.end(fields.join('\t') + '\n', 'ascii');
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
        streamFormat !== (this.filterField || source.sampleType === 'float' || streamRate !== source.rate ? 'F64LE' : 'S32LE'))
      throw failure('PROTOCOL');
    const expected = Number(BigInt(range.frames) * BigInt(streamRate) / BigInt(source.rate));
    this.resampled = streamRate !== source.rate;
    const slack = this.resampled ? Math.max(1, Math.ceil(streamRate / source.rate)) : 0;
    this.minFrames = this.resampled ? Math.max(1, expected - slack) : expected;
    this.maxFrames = this.resampled ? expected + slack : expected;
    this.bytesPerFrame = source.channels * (streamFormat === 'F64LE' ? 8 : 4);
    this.expectTrailer = Boolean(this.filterField) && this.checkpointStride > 0 && streamRate === source.rate;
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
    const remainingFrames = this.expectTrailer
      ? Math.max(0, this.meta.range.frames - Math.floor(this.bytes / this.bytesPerFrame))
      : frames;
    if (this.expectTrailer && remainingFrames === 0) return null;
    while (this.buffer.length < this.bytesPerFrame && await this.more()) { /* complete a frame */ }
    const size = Math.min(frames, remainingFrames, Math.floor(this.buffer.length / this.bytesPerFrame)) * this.bytesPerFrame;
    if (size) return this.consume(size);
    if (!this.expectTrailer && this.buffer.length) throw failure('PROTOCOL');
    return null;
  }
  async finish() {
    if (this.expectTrailer) {
      const expectedBytes = this.meta.range.frames * this.bytesPerFrame;
      while (this.bytes < expectedBytes) {
        if (!await this.take(8192)) throw failure('PROTOCOL');
      }
      if (this.bytes !== expectedBytes) throw failure('PROTOCOL');
      let rest = this.buffer;
      this.buffer = Buffer.alloc(0);
      for (;;) {
        const more = await this.read();
        if (!more) break;
        rest = rest.length ? Buffer.concat([rest, more]) : more;
      }
      if (!rest.length || rest[0] !== 10) throw failure('PROTOCOL');
      let trailer;
      try { trailer = JSON.parse(rest.subarray(1).toString('utf8')); }
      catch (error) { throw failure('PROTOCOL', error); }
      if (!trailer || !Array.isArray(trailer.checkpoints)) throw failure('PROTOCOL');
      return {frames: this.meta.range.frames, measuredPcmSha256: this.hash.digest('hex'), checkpoints: trailer.checkpoints};
    }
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

function dynamicRange(rate, channels) {
  const size = 3 * rate, levels = [];
  let frames = 0, power = 0;
  return {push(frame) {
    for (let i = 0; i < channels; i++) power += frame[i] * frame[i];
    if (++frames === size) {
      if (power > 0) levels.push(10 * Math.log10(power / (size * channels)));
      power = 0; frames = 0;
    }
  }, finish() {
    if (levels.length < 2) return null;
    levels.sort((a, b) => a - b);
    const quantile = p => {
      const index = (levels.length - 1) * p, lo = Math.floor(index);
      return levels[lo] + (index - lo) * (levels[Math.ceil(index)] - levels[lo]);
    };
    return quantile(0.95) - quantile(0.1);
  }};
}
function objective(powers, supported, truePeak, drScore = null) {
  const loud = integrated(powers, supported), truePeakDbtp = amplitudeDb(truePeak);
  return {...loud, truePeakDbtp, algorithmVersion: VERSION, drScore, drAlgorithmVersion: 'still-dr-3s-p95-p10-v1',
    drStandard: 'still-app-custom', plr: Number.isFinite(truePeakDbtp) && Number.isFinite(loud.integratedLufs)
      ? truePeakDbtp - loud.integratedLufs : null};
}

async function measure(decoder, budgetSeconds, includeStft, sampleMemory, includeEvents = false) {
  const {source, streamRate, streamFormat, range} = decoder.meta;
  if (range.frames / source.rate > budgetSeconds) throw failure('LIMIT');
  const step = streamFormat === 'S32LE' ? 4 : 8;
  const sample = new Float64Array(source.channels);
  const rawSourcePcm = !decoder.filterField && streamRate === source.rate;
  const events = includeEvents && rawSourcePcm
    ? createPcmEventDetector({sampleRate: streamRate, channels: source.channels, totalFramesHint: range.frames})
    : null;
  const peaks = truePeakMeter(
    source.channels,
    events ? (f, c, p, m) => events.recordIntersample(f, c, p, m) : null,
    {computeBoundaryBound: Boolean(decoder.filterField)}
  );
  const spectrum = spectrumMeter(streamRate, source.channels);
  const blocks = meterBlocks(streamRate, source.layout);
  const dr = dynamicRange(streamRate, source.channels);
  const chart = includeStft ? createStft({rate: streamRate, channels: source.channels, frames: range.frames}) : null;
  const positiveRail = streamFormat === 'S32LE' ? 1 - 2 ** (1 - source.validBits) : 1;
  const railRun = new Uint32Array(source.channels);
  let chunk, frameCursor = 0, sum = 0, samplePeak = 0, fullScaleSamples = 0, clippedSamples = 0, longestFullScaleRun = 0;
  let nextSnapshot = 0;
  while ((chunk = await decoder.take(8192))) {
    if (sampleMemory && decoder.bytes >= nextSnapshot) {
      sampleMemory();
      nextSnapshot = decoder.bytes + decoder.bytesPerFrame * 1048576;
    }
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
        const overFullScale = magnitude > 1;
        if (overFullScale) clippedSamples++;
        if (events) events.recordSample(frameCursor, c, {amplitude: magnitude, isRail: rail, isOverFullScale: overFullScale});
        sample[c] = value;
      }
      frameCursor++;
      dr.push(sample);
      chart?.push(sample);
      blocks.push(sample);
      peaks.push(sample);
      spectrum.push(sample);
    }
  }
  const measured = await decoder.finish();
  const row = baseRow(decoder, measured, peaks.factor);
  const truePeak = Math.max(samplePeak, peaks.finish());
  const boundaryPeakBound = peaks.boundaryPeak();
  const effectiveTruePeak = Math.max(samplePeak, truePeak, boundaryPeakBound);
  const filtered = Boolean(decoder.filterField);
  const rmsDbfs = amplitudeDb(Math.sqrt(sum / (measured.frames * source.channels)));
  const samplePeakDbfs = amplitudeDb(samplePeak);
  const eventResult = events ? events.finish(measured.frames) : null;
  return {row: {...row, ...objective(blocks.power, blocks.supported, truePeak, dr.finish()), ...(chart ? {stft: chart.finish()} : {}),
    ...(eventResult ? {events: eventResult} : {}),
    samplePeak, samplePeakDbfs, truePeak, fullScaleSamples, clippedSamples,
    longestFullScaleRun, intersampleOver: truePeak > 1, rmsDbfs,
    crestFactorDb: rmsDbfs === null ? null : samplePeakDbfs - rmsDbfs,
    spectrum: spectrum.finish(),
    ...(filtered ? {measurement: {...row.measurement, profile: `filtered-pcm-v2:${streamRate}`, cacheDomain: 'filtered-pcm-v2'},
      cacheDomain: 'filtered-pcm-v2', boundaryPeakBound, effectiveTruePeak, silent: effectiveTruePeak === 0,
      checkpoints: measured.checkpoints ?? null} : {})},
    blocks: blocks.power, supported: blocks.supported};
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

// Each block owns a disjoint span of A, with a halo of B on both
// sides. Accumulating cross-products before normalization preserves all
// pairs at block boundaries without an FFT the size of a ten-second clip.
function dotBlock(ar, ai, br, bi) {
  const m = ar.length;
  fftInPlace(ar, ai, false);
  fftInPlace(br, bi, false);
  for (let k = 0; k < m; k++) {
    const re = ar[k] * br[k] + ai[k] * bi[k];
    const im = ai[k] * br[k] - ar[k] * bi[k];
    ar[k] = re; ai[k] = im;
  }
  fftInPlace(ar, ai, true);
}

function waveformAlignedOffset(a, b, maxOffsetFrames) {
  const n = Math.min(a.length, b.length);
  if (n < 64) return null;
  // The compensation cap never narrows the evidence used to reject a
  // competing or stronger peak, including a zero-only residual check.
  const searchLimit = Math.min(MAX_OFFSET, n - 64);
  const corr = new Float64Array(2 * searchLimit + 1);
  let m = 128;
  while (m < Math.min(n, 65536) + 2 * searchLimit) m *= 2;
  const ar = new Float64Array(m), ai = new Float64Array(m), br = new Float64Array(m), bi = new Float64Array(m);
  const width = m - 2 * searchLimit;
  let sa = 0, sb = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) {sa += a[i]; sb += b[i]; aa += a[i] ** 2; bb += b[i] ** 2;}
  for (let start = 0; start < n; start += width) {
    ar.fill(0); ai.fill(0); br.fill(0); bi.fill(0);
    ar.set(a.subarray(start, Math.min(n, start + width)), searchLimit);
    br.set(b.subarray(Math.max(0, start - searchLimit), Math.min(n, start + width + searchLimit)), Math.max(0, searchLimit - start));
    dotBlock(ar, ai, br, bi);
    for (let d = -searchLimit; d <= searchLimit; d++) corr[searchLimit + d] += ar[d < 0 ? m + d : d];
  }
  let best = 0, offset = 0, negative = 0;
  for (const sign of [1, -1]) {
    let x = sa, y = sb, xx = aa, yy = bb;
    for (let i = 0; i <= searchLimit; i++) {
      const d = sign * i, length = n - i;
      if (i) {
        const u = a[sign > 0 ? i - 1 : length], v = b[sign > 0 ? length : i - 1];
        x -= u; y -= v; xx -= u * u; yy -= v * v;
      } else if (sign < 0) continue;
      const vx = xx - x * x / length, vy = yy - y * y / length;
      const r = vx > 1e-12 * length && vy > 1e-12 * length ?
        Math.min(1, (corr[searchLimit + d] - x * y / length) / Math.sqrt(vx * vy)) : 0;
      corr[searchLimit + d] = r;
      negative = Math.min(negative, r);
      if (r > best) {best = r; offset = d;}
    }
  }
  let second = 0;
  // Only the descending flanks belong to this peak. Beyond the first
  // valley the largest sample is a competing maximum (including endpoints).
  for (const step of [-1, 1]) {
    let i = searchLimit + offset;
    while (i + step >= 0 && i + step < corr.length && corr[i + step] <= corr[i]) i += step;
    for (i += step; i >= 0 && i < corr.length; i += step) second = Math.max(second, corr[i]);
  }
  const uniquePeak = Math.abs(offset) <= maxOffsetFrames && best >= MIN_WAVEFORM_CORRELATION && best > -negative &&
    best - second >= 0.12 && second <= 0.85 * best;
  return {offset, confidence: best, ambiguity: second, uniquePeak};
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

  const abx = alignmentMode === 'abx';
  const size = Math.min(a.meta.range.frames, b.meta.range.frames);
  if (abx && size > first.rate * 10) throw failure('LIMIT');
  // ABX clips are bounded to ten seconds. Keep the selection replayable so
  // every FFT block contributes, even after a silent or periodic intro.
  async function selection(scan) {
    if (!abx) return scan.prefix(limit + 8192);
    const bytes = size * scan.bytesPerFrame;
    if (bytes > 128 * 1024 * 1024) throw failure('LIMIT');
    const buffer = Buffer.allocUnsafe(bytes);
    for (let pos = 0; pos < bytes;) {
      const chunk = await scan.take(Math.min(8192, (bytes - pos) / scan.bytesPerFrame));
      if (!chunk?.length) throw failure('PROTOCOL');
      pos += chunk.copy(buffer, pos);
    }
    return buffer;
  }
  const [prefixA, prefixB] = await Promise.all([selection(a), selection(b)]);
  const exactCandidate = alignedOffset(integers ? prefixA : promotePrefix(a, prefixA),
    integers ? prefixB : promotePrefix(b, prefixB), first.channels * (integers ? 4 : 8), limit);
  const monoA = abx && monoFrames(prefixA, a.meta.streamFormat, first.channels);
  const monoB = abx && monoFrames(prefixB, b.meta.streamFormat, first.channels);
  const waveform = abx ? waveformAlignedOffset(monoA, monoB, limit) : null;
  // An exact anchor is a proposal, never an exemption from the uniqueness
  // check. A unique full-waveform peak can displace misleading anchors.
  const candidate = waveform?.uniquePeak && waveform.offset !== exactCandidate ? waveform.offset : exactCandidate;
  const ca = new CompareCursor(a, prefixA), cb = new CompareCursor(b, prefixB);
  const skipA = Math.max(candidate ?? 0, 0), skipB = Math.max(-(candidate ?? 0), 0);
  await Promise.all([ca.skip(skipA), cb.skip(skipB)]);
  const stepA = a.meta.streamFormat === 'S32LE' ? 4 : 8;
  const stepB = b.meta.streamFormat === 'S32LE' ? 4 : 8;
  let overlapFrames = 0, differingFrames = 0, differingSamples = 0, peakDifference = 0, squared = 0;
  // Bounded <=2048 bucket streaming diff timeline with power-of-2 coalescing (O(1) memory).
  let bucketWidth = 1024;
  let buckets = [];
  let curBucket = null;
  function coalesceBuckets() {
    const merged = [];
    for (let i = 0; i < buckets.length; i += 2) {
      const x = buckets[i], y = buckets[i + 1];
      if (!y) { merged.push(x); break; }
      merged.push({
        startOffset: x.startOffset,
        frameCount: x.frameCount + y.frameCount,
        differingFrames: x.differingFrames + y.differingFrames,
        peakDifference: Math.max(x.peakDifference, y.peakDifference),
        squared: x.squared + y.squared
      });
    }
    buckets = merged;
    bucketWidth *= 2;
  }
  for (;;) {
    await Promise.all([ca.refill(), cb.refill()]);
    const frames = Math.min(ca.available(), cb.available());
    if (!frames) break;
    let ia = ca.index, ib = cb.index;
    for (let f = 0; f < frames; f++) {
      const relFrame = overlapFrames + f;
      if (!curBucket || curBucket.frameCount >= bucketWidth) {
        if (curBucket) {
          buckets.push(curBucket);
          if (buckets.length >= MAX_DIFF_BUCKETS) coalesceBuckets();
        }
        curBucket = {startOffset: relFrame, frameCount: 0, differingFrames: 0, peakDifference: 0, squared: 0};
      }
      let differs = false;
      let framePeak = 0;
      let frameSq = 0;
      for (let c = 0; c < first.channels; c++, ia += stepA, ib += stepB) {
        const sa = sampleAt(ca.chunk, ia, a.meta.streamFormat);
        const sb = sampleAt(cb.chunk, ib, b.meta.streamFormat);
        const delta = sa - sb;
        if (delta !== 0) {
          const mag = Math.abs(delta);
          differingSamples++;
          peakDifference = Math.max(peakDifference, mag);
          squared += delta * delta;
          framePeak = Math.max(framePeak, mag);
          frameSq += delta * delta;
          differs = true;
        }
      }
      const dNum = Number(differs);
      differingFrames += dNum;
      curBucket.frameCount += 1;
      curBucket.differingFrames += dNum;
      if (framePeak > curBucket.peakDifference) curBucket.peakDifference = framePeak;
      curBucket.squared += frameSq;
    }
    ca.advance(frames);
    cb.advance(frames);
    overlapFrames += frames;
  }
  if (curBucket && curBucket.frameCount > 0) {
    buckets.push(curBucket);
    while (buckets.length > MAX_DIFF_BUCKETS) coalesceBuckets();
  }
  const [left, right] = await Promise.all([a.finish(), b.finish()]);
  const full = abx && candidate && waveform?.uniquePeak ? waveformAlignedOffset(
    monoA.subarray(skipA, skipA + overlapFrames), monoB.subarray(skipB, skipB + overlapFrames), 0) : waveform;
  const waveformAligned = waveform?.uniquePeak && full?.uniquePeak && full.offset === 0;
  const equal = (!abx || waveformAligned) && overlapFrames > 0 && differingFrames === 0 && skipA === 0 && skipB === 0 && left.frames === right.frames;
  const ratio = overlapFrames ? differingFrames / overlapFrames : 0;
  // Sparse anchor coincidences alone cannot prove a shared timeline. Reject
  // exact alignment if exact agreement across the proposed overlap is below 90%.
  const exactAligned = !abx && exactCandidate !== null && overlapFrames > 0 && ratio <= 0.1;
  const aligned = exactAligned || waveformAligned;
  const resolvedOffset = equal ? 0 : aligned ? candidate : null;
  const status = equal ? 'equal' : !aligned ? 'unaligned' : resolvedOffset ? 'offset' : 'different';
  const diffTimeline = (equal || aligned) && overlapFrames > 0 ? {
    version: 'still-diff-timeline-v1',
    sampleRate: first.rate,
    channels: first.channels,
    maxBuckets: MAX_DIFF_BUCKETS,
    bucketCount: buckets.length,
    overlapFrames,
    buckets: buckets.map(bucket => ({
      startFrameA: skipA + bucket.startOffset,
      startFrameB: skipB + bucket.startOffset,
      frameCount: bucket.frameCount,
      differingFrames: bucket.differingFrames,
      peakDifference: bucket.peakDifference,
      rmsDifference: bucket.frameCount > 0 ? Math.sqrt(bucket.squared / (bucket.frameCount * first.channels)) : 0
    }))
  } : null;
  return {status, offsetFrames: resolvedOffset, comparedOffsetFrames: resolvedOffset ?? candidate ?? 0,
    a: baseRow(a, left), b: baseRow(b, right), precision: integers ? 'canonical-s32' : 'decoded-f64',
    alignment: {method: exactAligned || alignmentMode !== 'abx' ? 'exact-frame-anchors' : 'normalized-cross-correlation',
      maxOffsetFrames: limit,
      ...(abx ? {confidence: full?.confidence ?? waveform?.confidence ?? 0, ambiguity: full?.ambiguity ?? waveform?.ambiguity ?? 0,
        uniquePeak: Boolean(waveformAligned), residualOffset: full?.offset ?? null} : {}),
      reason: equal || aligned ? null : candidate === null ? 'no-unique-offset' : 'insufficient-overlap-agreement',
      aRange: [skipA, skipA + overlapFrames], bRange: [skipB, skipB + overlapFrames],
      unmatchedA: left.frames - overlapFrames, unmatchedB: right.frames - overlapFrames},
    overlapFrames, differingFrames, differingSamples, differingFrameRate: ratio,
    differingSampleRate: overlapFrames ? differingSamples / (overlapFrames * first.channels) : 0, peakDifference,
    rmsDifference: overlapFrames ? Math.sqrt(squared / (overlapFrames * first.channels)) : 0,
    ...(diffTimeline ? {diffTimeline} : {})};
}

function albumRow(tracks, powers, supported, forceFiltered = false) {
  const profiles = tracks.map(row => row.measurement.profile);
  const rate = profiles.every(profile => profile === profiles[0]) ? tracks[0].measurement.rate : null;
  const maxima = field => Math.max(...tracks.map(row => row[field]));
  const sum = field => tracks.reduce((total, row) => total + row[field], 0);
  const samplePeak = maxima('samplePeak'), truePeak = maxima('truePeak');
  const filtered = tracks.length > 0 && (forceFiltered || tracks.every(row => row.cacheDomain === 'filtered-pcm-v2'));
  const boundaryPeakBound = filtered ? Math.max(...tracks.map(row => row.boundaryPeakBound ?? row.truePeak)) : null;
  const effectiveTruePeak = filtered ? Math.max(...tracks.map(row => row.effectiveTruePeak ?? row.truePeak)) : null;
  return {key: digest([VERSION, tracks.map(row => row.key)]), tracks,
    measurement: {version: VERSION, scope: 'album', profiles, rate, profile: rate === null ? null : profiles[0],
      ...(filtered ? {cacheDomain: 'filtered-pcm-v2'} : {})},
    ...objective(powers, supported, truePeak), samplePeak, samplePeakDbfs: amplitudeDb(samplePeak), truePeak,
    fullScaleSamples: sum('fullScaleSamples'),
    clippedSamples: sum('clippedSamples'), longestFullScaleRun: maxima('longestFullScaleRun'), intersampleOver: truePeak > 1,
    ...(filtered ? {cacheDomain: 'filtered-pcm-v2', boundaryPeakBound, effectiveTruePeak, silent: effectiveTruePeak === 0} : {})};
}

async function perform(engine, request, sampleMemory) {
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
  async function open(segment, rate, filter = request.filters) {
    if (cancelled) throw failure(cancelled);
    const filterField = filter
      ? Buffer.from([filter.deemphasis || 'none', filter.peqSpec || '0',
        String(request.checkpointStrideFrames || 0)].join('|'), 'utf8').toString('base64')
      : null;
    const decoder = new Decoder(engine, segment, rate, filterField, request.checkpointStrideFrames || 0);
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
      const trackFilter = Array.isArray(request.filtersList) ? request.filtersList[i] : request.filters;
      const decoder = await open(segments[i], targetRates[i], trackFilter);
      const result = await measure(decoder, remaining, request.includeStft, sampleMemory, request.includeEvents === true);
      tracks.push(result.row);
      remaining -= result.row.range.frames / result.row.source.rate;
      for (const power of result.blocks) powers.push(power);
      supported &&= result.supported;
    }
    return job === 'track' ? tracks[0] : albumRow(tracks, powers, supported, request.cacheDomain === 'filtered-pcm-v2');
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
  let peakRss = 0, peakArrayBuffers = 0;
  function sampleMemory() {
    const {rss, arrayBuffers} = process.memoryUsage();
    peakRss = Math.max(peakRss, rss);
    peakArrayBuffers = Math.max(peakArrayBuffers, arrayBuffers);
  }
  perform(workerData.engine, workerData.request, workerData.diagnostics ? sampleMemory : null).then(
    result => {
      const {stft, ...value} = result;
      const message = {value, stft};
      if (workerData.diagnostics) {
        sampleMemory();
        message.memory = {...memorySnapshot(stft), peakRss, peakArrayBuffers};
      }
      parentPort.postMessage(message, stft ? [stft.values.buffer] : []);
    },
    error => parentPort.postMessage({error: error.code ?? 'ERR_HIFI_DECODE'})
  );
}

function runWorker(engine, request, signal, onMemory) {
  checkCancelled(signal);
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {workerData: {stillHifiAnalysis: VERSION, engine, request, diagnostics: Boolean(onMemory)}});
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
      else {
        try {onMemory?.(message.memory);} catch {}
        resolve(message.stft ? {...message.value, stft: message.stft} : message.value);
      }
    });
  });
}

function checkedRate(rate) {
  if (rate == null) return null;
  if (!Number.isInteger(rate) || rate < 8000 || rate > 768000) throw failure('REQUEST');
  return rate;
}

function createSegmentVerifier() {
  const reader = createMediaFileReader();
  return async function verify(segment) {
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
  };
}

function createHifiAnalysis({executable, runtimeEnvironment = {}, scan = runWorker, analysisStore, onMemory} = {}) {
  const verify = createSegmentVerifier();
  const caches = Object.fromEntries(Object.keys(CACHE_LIMITS).map(job => [job, new Map()]));
  const filteredCache = new Map();
  const pending = new Map();
  const env = childEnvironment(runtimeEnvironment);
  const engine = {executable, env};
  let active = 0;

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
    const {signal, dsp, maxOffsetFrames = DEFAULT_OFFSET, alignmentMode = 'exact', includeStft = false, includeEvents = false, fresh = false} = options;
    if (typeof includeStft !== 'boolean' || (includeStft && (job !== 'track' || dsp || options.historyOnly))) throw failure('REQUEST');
    if (typeof includeEvents !== 'boolean' || (includeEvents && (job !== 'track' || dsp || options.historyOnly))) throw failure('REQUEST');
    checkCancelled(signal);
    if (!Array.isArray(requested) || requested.length < 1 || requested.length > 100 ||
        !Number.isInteger(maxOffsetFrames) || maxOffsetFrames < 0 || maxOffsetFrames > MAX_OFFSET ||
        !['exact', 'abx'].includes(alignmentMode) ||
        dsp && (job === 'compare' || typeof dsp !== 'object' || Array.isArray(dsp) ||
          Object.keys(dsp).some(key => !['targetRate', 'targetRates', 'filters', 'filtersList', 'checkpointStrideFrames'].includes(key))))
      throw failure('REQUEST');
    const perTrack = dsp?.targetRates;
    if (perTrack !== undefined && (job !== 'album' || dsp.targetRate != null ||
        !Array.isArray(perTrack) || perTrack.length !== requested.length))
      throw failure('REQUEST');
    const perTrackFilters = dsp?.filtersList;
    if (perTrackFilters !== undefined && (job !== 'album' || dsp.filters != null ||
        !Array.isArray(perTrackFilters) || perTrackFilters.length !== requested.length ||
        perTrackFilters.some(item => item != null && (typeof item !== 'object' || !item.deemphasis))))
      throw failure('REQUEST');
    const targetRates = Array.from(requested, (_, i) => checkedRate(perTrack ? perTrack[i] : dsp?.targetRate));
    if (!executable || !path.isAbsolute(executable)) throw failure('UNAVAILABLE');
    if (active >= 2) throw failure('BUSY');
    active++;
    try {
      const rawSegments = structuredClone(requested);
      const segments = [];
      for (const segment of rawSegments) { checkCancelled(signal); segments.push(await verify(segment)); }
      const request = buildCanonicalAnalysisRequest({job, segments, targetRates, maxOffsetFrames, alignmentMode});
      if (dsp?.filters) {
        const hasDeemph = typeof dsp.filters.deemphasis === 'string' && dsp.filters.deemphasis && dsp.filters.deemphasis !== 'none';
        const hasPeq = typeof dsp.filters.peqSpec === 'string' && dsp.filters.peqSpec.length > 0 && dsp.filters.peqSpec !== '0';
        if (job === 'probe' || job === 'compare' || (!hasDeemph && !hasPeq)) throw failure('REQUEST');
        request.filters = {
          deemphasis: hasDeemph ? dsp.filters.deemphasis : 'none',
          peqSpec: hasPeq ? dsp.filters.peqSpec : '0',
          preampDb: Number.isFinite(dsp.filters.preampDb) ? dsp.filters.preampDb : 0
        };
        request.checkpointStrideFrames = Number.isInteger(dsp.checkpointStrideFrames) ? dsp.checkpointStrideFrames : 0;
        request.cacheDomain = 'filtered-pcm-v2';
      } else if (perTrackFilters) {
        request.filtersList = perTrackFilters.map(item => item ?? null);
        request.checkpointStrideFrames = Number.isInteger(dsp.checkpointStrideFrames) ? dsp.checkpointStrideFrames : 0;
        if (request.filtersList.some(Boolean)) request.cacheDomain = 'filtered-pcm-v2';
      }
      const {helperFields, helperIdentity} = await inspectHelperIdentity(executable);
      const key = computeAnalysisRequestKey(request, helperFields, VERSION);
      // Only an explicit offline IPC request supplies this write-only sink.
      // Neither the scanner inputs nor the four LRUs ever read persisted data.
      const trackIds = options.persistTrackIds;
      const awaitPersistence = options.awaitPersistence === true;
      function persist(entry) {
        if (request.cacheDomain === 'filtered-pcm-v2') return Promise.resolve(true);
        if (!analysisStore || job === 'probe' || alignmentMode === 'abx' || !Array.isArray(trackIds)) {
          return awaitPersistence ? Promise.reject(Object.assign(new Error('离线分析存储不可用。'), {code: 'ERR_HIFI_PERSIST'})) : Promise.resolve(false);
        }
        const membership = JSON.stringify(trackIds);
        if (!awaitPersistence && entry.savedMembers === membership) return Promise.resolve(true);
        const write = Promise.resolve().then(() => analysisStore.save({request, key, version: VERSION, helperIdentity, trackIds,
          value: entry.value, measuredAt: entry.measuredAt}));
        const settled = write.then(ok => {
          if (ok === true) {
            entry.savedMembers = membership;
            return true;
          }
          if (awaitPersistence) throw Object.assign(new Error('分析结果未能确认落库。'), {code: 'ERR_HIFI_PERSIST'});
          return false;
        }, err => {
          if (awaitPersistence) {
            if (err && typeof err === 'object' && err.code === 'ERR_HIFI_PERSIST') throw err;
            throw Object.assign(new Error('分析结果持久化失败。', {cause: err}), {code: 'ERR_HIFI_PERSIST'});
          }
          return false;
        });
        if (!awaitPersistence) settled.catch(() => {});
        return settled;
      }
      checkCancelled(signal);
      const bypassFilterCache = request.cacheDomain === 'filtered-pcm-v2' && (process.env.STILL_FILTER_CACHE === '0' || options.skipFilteredCache === true);
      const isolated = includeStft || includeEvents || fresh || bypassFilterCache || options.skipFilteredCache === true;
      const cache = request.cacheDomain === 'filtered-pcm-v2' ? filteredCache : caches[job];
      const cacheLimit = request.cacheDomain === 'filtered-pcm-v2' ? 16 : CACHE_LIMITS[job];
      const cached = !isolated && cache.get(key);
      if (cached) {
        cache.delete(key); cache.set(key, cached);
        if (awaitPersistence) await persist(cached);
        else persist(cached);
        return structuredClone(cached.value);
      }
      const existing = !isolated && pending.get(key);
      if (existing && !existing.controller.signal.aborted) {
        const result = await share(existing, signal);
        if (awaitPersistence) await persist(existing.entry);
        else persist(existing.entry);
        return result;
      }
      const controller = new AbortController();
      const task = {controller, clients: 0};
      task.result = (async () => {
        const scanReq = {
          ...request,
          ...(includeStft ? {includeStft: true} : {}),
          ...(includeEvents ? {includeEvents: true} : {})
        };
        const scanned = await scan(engine, scanReq, controller.signal, onMemory);
        const {stft, events, ...value} = scanned;
        if (includeStft && !stft) throw failure('PROTOCOL');
        for (const segment of rawSegments) { checkCancelled(controller.signal); await verify(segment); }
        checkCancelled(controller.signal);
        task.entry = {value, measuredAt: new Date().toISOString()};
        if (!isolated) {
          const skipEmptyFilteredLoudness = request.cacheDomain === 'filtered-pcm-v2' &&
            value?.silent !== true && !Number.isFinite(value?.integratedLufs);
          if (!skipEmptyFilteredLoudness) {
            cache.set(key, task.entry);
            if (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
          }
        }
        return {
          ...value,
          ...(includeStft ? {stft} : {}),
          ...(includeEvents && events ? {events} : {})
        };
      })().finally(() => {if (pending.get(key) === task) pending.delete(key);});
      if (!isolated) pending.set(key, task);
      const result = await share(task, signal);
      if (awaitPersistence) await persist(task.entry);
      else persist(task.entry);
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

module.exports = {
  Decoder, sampleAt, createSegmentVerifier, truePeakMeter,
  VERSION, PROFILE, DEFAULT_OFFSET, MAX_DIFF_BUCKETS,
  digest, profileForRate, canonicalProfileHash, canonicalRangeHash, canonicalResultJson,
  normalizeAnalysisSegment, buildCanonicalAnalysisRequest, inspectHelperIdentity, computeAnalysisRequestKey,
  createHifiAnalysis, dynamicRange, objective, compareScans
};
