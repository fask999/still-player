'use strict';

const {createHash, randomUUID} = require('node:crypto');
const {Worker, workerData, parentPort} = require('node:worker_threads');
const os = require('node:os');
const {Decoder, sampleAt, createSegmentVerifier, digest, canonicalRangeHash} = require('./hifi-analysis');
const {childEnvironment} = require('./gstreamer-transport');

const ALGORITHM_VERSION = 'still-waveform-spine-v1';
const MAX_WAVEFORM_BINS = 1024;
const MAX_WAVEFORM_PAYLOAD_BYTES = 16384;
const DEFAULT_WAVEFORM_BUDGET_BYTES = 64 * 1024 * 1024;
const MAX_WAVEFORM_BUDGET_BYTES = 128 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const unavailable = reason => ({status: 'unavailable', reason});

function waveformCacheKey(identityHash, rangeHash, sampleRate, channels, algorithmVersion = ALGORITHM_VERSION, bins) {
  return digest([identityHash, rangeHash, sampleRate, channels, algorithmVersion, bins]);
}

function validateWaveformPayload(payload) {
  const {bins, data, sha256} = payload || {};
  if (!Number.isInteger(bins) || bins < 1 || bins > MAX_WAVEFORM_BINS || !Buffer.isBuffer(data) ||
      data.byteLength !== bins * 12 || data.byteLength > MAX_WAVEFORM_PAYLOAD_BYTES ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256) || hash(data) !== sha256) return false;
  for (let i = 0; i < data.length; i += 12) {
    const min = data.readFloatLE(i), max = data.readFloatLE(i + 4), rms = data.readFloatLE(i + 8);
    if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(rms) || min > max || rms < 0) return false;
  }
  return true;
}

function encodeWaveformBase64(payload) {
  if (!validateWaveformPayload(payload)) throw new TypeError('Invalid waveform');
  return {bins: payload.bins, dataBase64: payload.data.toString('base64'), sha256: payload.sha256};
}
function decodeWaveformBase64({bins, dataBase64, sha256} = {}) {
  if (typeof dataBase64 !== 'string' || dataBase64.length > MAX_WAVEFORM_BINS * 16) return null;
  const payload = {bins, data: Buffer.from(dataBase64, 'base64'), sha256};
  return validateWaveformPayload(payload) && payload.data.toString('base64') === dataBase64 ? payload : null;
}

function createWaveformAggregator({totalFrames, channels}) {
  if (!Number.isSafeInteger(totalFrames) || totalFrames < 1 || !Number.isInteger(channels) || channels < 1 || channels > 8)
    throw new RangeError('Invalid PCM dimensions');
  const bins = Math.min(totalFrames, MAX_WAVEFORM_BINS), data = Buffer.alloc(bins * 12);
  // Frames arrive in order. Only one unfinished bucket is needed, regardless of track duration.
  let frameIndex = 0, current = 0, min = Infinity, max = -Infinity, sumSq = 0, sampleCount = 0;
  function flush() {
    data.writeFloatLE(min, current * 12);
    data.writeFloatLE(max, current * 12 + 4);
    data.writeFloatLE(Math.sqrt(sumSq / sampleCount), current * 12 + 8);
  }
  function push(samples, format) {
    const step = format === 'S32LE' ? 4 : format === 'F64LE' ? 8 : 1;
    if ((format !== undefined && (step === 1 || !Buffer.isBuffer(samples))) || samples.length % (channels * step) ||
        frameIndex + samples.length / (channels * step) > totalFrames) throw new RangeError('Invalid PCM block');
    for (let offset = 0; offset < samples.length; frameIndex++) {
      const bin = Math.min(bins - 1, Math.floor(frameIndex * bins / totalFrames));
      if (bin !== current) {
        flush(); current = bin; min = Infinity; max = -Infinity; sumSq = 0; sampleCount = 0;
      }
      for (let c = 0; c < channels; c++, offset += step) {
        const sample = format ? sampleAt(samples, offset, format) : samples[offset];
        if (!Number.isFinite(sample)) throw new RangeError('Invalid PCM sample');
        min = Math.min(min, sample); max = Math.max(max, sample);
        sumSq += sample * sample; sampleCount++;
      }
    }
  }
  function finish() {
    if (frameIndex !== totalFrames) throw new RangeError('Incomplete PCM');
    flush();
    const payload = {bins, data, sha256: hash(data)};
    if (!validateWaveformPayload(payload)) throw new RangeError('Invalid waveform');
    return payload;
  }
  return {push, finish};
}

// Keep PCM and the CPU loop off the Electron main thread. Never terminate a worker
// while it owns a helper: abort kills the child and the worker waits for close.
async function decodeSource({engine, segment, cancelled}) {
  if (Atomics.load(cancelled, 0)) return null;
  const decoder = new Decoder(engine, segment, null);
  const stop = () => {
    if (decoder.child.exitCode === null && decoder.child.signalCode === null) {
      try {decoder.child.kill('SIGKILL');} catch {}
    }
  };
  parentPort.once('message', stop);
  try {
    if (decoder.child.pid) {
      try {os.setPriority(decoder.child.pid, os.constants.priority.PRIORITY_LOW);} catch {}
    }
    await decoder.header();
    const {source, range, streamFormat} = decoder.meta;
    const aggregator = createWaveformAggregator({totalFrames: range.frames, channels: source.channels});
    for (;;) {
      if (Atomics.load(cancelled, 0)) return null;
      const bytes = await decoder.take(4096);
      if (!bytes) break;
      aggregator.push(bytes, streamFormat);
    }
    await decoder.finish();
    return {...aggregator.finish(), sampleRate: source.rate, channels: source.channels};
  } finally {
    parentPort.off('message', stop);
    stop();
    await decoder.closed;
  }
}
if (workerData?.waveform === ALGORITHM_VERSION) {
  decodeSource(workerData).then(result => parentPort.postMessage(result), () => parentPort.postMessage(null));
}
function scanSource({engine, segment, signal}) {
  return new Promise((resolve, reject) => {
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(__filename, {workerData: {waveform: ALGORITHM_VERSION, engine, segment, cancelled}});
    const abort = () => {Atomics.store(cancelled, 0, 1); worker.postMessage('cancel');};
    signal.addEventListener('abort', abort, {once: true});
    let result;
    worker.once('message', value => {if (value) result = {...value, data: Buffer.from(value.data)};});
    worker.once('error', reject);
    worker.once('exit', code => {
      signal.removeEventListener('abort', abort);
      resolve(code === 0 ? result : null);
    });
  });
}

function createWaveformService({executable, runtimeEnvironment = {}, analysisStore, resolveTrack,
  allowed = () => true, verify = createSegmentVerifier(), scan = scanSource} = {}) {
  const engine = {executable, env: childEnvironment(runtimeEnvironment)};
  const published = new Map();
  let active, queued, closed = false, draining = null;
  function publish(trackId, payload, identityHash, rangeHash) {
    const value = Object.freeze({status: 'ready', ...encodeWaveformBase64(payload)});
    published.delete(trackId);
    published.set(trackId, {identityHash, rangeHash, value});
    if (published.size > 16) published.delete(published.keys().next().value);
    return value;
  }
  function cancel(requestId) {
    for (const job of [queued, active]) {
      if (!job || (requestId !== undefined && job.requestId !== requestId)) continue;
      job.controller.abort();
      job.reply.resolve(unavailable('cancelled'));
      if (queued === job) queued = null;
    }
    return {cancelled: true};
  }
  async function run(job) {
    const {trackId, requestId, controller: {signal}} = job;
    const check = () => {
      signal.throwIfAborted();
      if (closed || !allowed() || process.env.STILL_WAVEFORM_SPINE === '0') throw new Error('Restricted');
    };
    check();
    const track = await resolveTrack(trackId, signal);
    check();
    if (track.isDsd || /dsd|dst|dop/iu.test(track.codec) || /\.(dsf|dff)$/iu.test(track.path))
      return {status: 'unsupported', reason: 'dsd'};
    const raw = await track.resolveSegment();
    check();
    if (/\.(dsf|dff)$/iu.test(raw.path)) return {status: 'unsupported', reason: 'dsd'};
    const segment = await verify(raw);
    check();
    const identityHash = digest(segment.witness), rangeHash = canonicalRangeHash(segment);
    const lookup = {identityHash, rangeHash, algorithmVersion: ALGORITHM_VERSION,
      sampleRate: track.sampleRate || null, channels: track.channels || null};
    const cached = published.get(trackId);
    if (cached) {
      published.delete(trackId);
      if (cached.identityHash === identityHash && cached.rangeHash === rangeHash) {
        published.set(trackId, cached);
        return cached.value;
      }
    }
    const hit = await analysisStore?.waveformGet(lookup);
    check();
    if (validateWaveformPayload(hit)) return publish(trackId, hit, identityHash, rangeHash);
    if (!job.requestCompute) return unavailable('cache-miss');
    if (analysisStore?.waveformAvailable?.() === false) return unavailable('store');
    job.reply.resolve({status: 'pending', requestId});
    const payload = await scan({engine, segment, signal});
    check();
    if (!validateWaveformPayload(payload)) return unavailable('decode');
    await verify(raw);
    check();
    const {sampleRate, channels, bins} = payload;
    const cacheKey = waveformCacheKey(identityHash, rangeHash, sampleRate, channels, ALGORITHM_VERSION, bins);
    if (analysisStore && !await analysisStore.waveformPut({...lookup, ...payload, cacheKey, assetId: track.assetId || trackId}, {signal}))
      return unavailable('store');
    check();
    return publish(trackId, payload, identityHash, rangeHash);
  }
  // A single replaceable waiting slot bounds even a burst of thousands of requests.
  async function drain() {
    while (queued) {
      active = queued; queued = null;
      try {active.reply.resolve(await run(active));}
      catch {active.reply.resolve(unavailable('unavailable'));}
      finally {active = null;}
    }
    draining = null;
  }
  async function get({trackId, requestCompute = false, memoryOnly = false}) {
    if (closed) return unavailable('closed');
    if (process.env.STILL_WAVEFORM_SPINE === '0') {cancel(); return unavailable('disabled');}
    if (memoryOnly || !allowed()) {
      cancel();
      return published.get(trackId)?.value || unavailable('cache-miss');
    }
    const current = queued || active;
    if (current?.trackId === trackId && !current.controller.signal.aborted) {
      current.requestCompute ||= requestCompute;
      return current.reply.promise;
    }
    cancel();
    const reply = Promise.withResolvers();
    queued = {trackId, requestCompute, reply, controller: new AbortController(), requestId: randomUUID()};
    draining ??= new Promise(resolve => setImmediate(resolve)).then(drain);
    return reply.promise;
  }
  return {get, cancel,
    invalidate() {cancel(); published.clear();},
    close() {closed = true; cancel(); published.clear(); return draining || Promise.resolve();}};
}

module.exports = {ALGORITHM_VERSION, MAX_WAVEFORM_BINS, MAX_WAVEFORM_PAYLOAD_BYTES,
  DEFAULT_WAVEFORM_BUDGET_BYTES, MAX_WAVEFORM_BUDGET_BYTES, createWaveformAggregator,
  validateWaveformPayload, waveformCacheKey, encodeWaveformBase64, decodeWaveformBase64, createWaveformService};
