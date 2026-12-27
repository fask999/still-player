'use strict';

const {protocolError} = require('./gstreamer-transport');
const {validPrecisionPolicy} = require('./gstreamer-audio-preferences');

const availableModes = new Set(['default', 'wasapi-exclusive', 'alsa-hw']);
const validOutputMode = mode => availableModes.has(mode);
const integer = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const activeState = state => ['playing', 'paused'].includes(state);
const validOutputId = id => typeof id === 'string' && !!id && !/[\0\r\n\t]/.test(id) && Buffer.byteLength(id) <= 4096;
const validVolume = value => Number.isFinite(value) && value >= 0 && value <= 1;
const nativeCapabilities = Object.freeze({signalPath: false, contiguousCue: false, gapless: false, gaplessRefill: false,
  precisionPolicy: 0, submittedSignalPath: 0, outputHealth: 0, hifiAnalysis: 0, pcmProcessing: 0, dsdTransport: 0, dspGapless: 0, abLoop: 0,
  pcmFilterPlan: 0, filteredScan: 0, peakGuard: 0});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function decodeSelection(raw) {
  if (!Array.isArray(raw) || raw.length > 512) throw protocolError();
  const ids = new Set();
  return raw.map(row => {
    if (!row || !validOutputId(row.id) || ids.has(row.id) || typeof row.name !== 'string' || !row.name || row.name.length > 4096 ||
        !validOutputMode(row.mode) || row.exclusive !== (row.mode !== 'default') ||
        (row.mode === 'default' ? row.id !== 'default' || row.device !== null : row.id === 'default' || typeof row.device !== 'string' || !row.device || row.device.length > 4096)) throw protocolError();
    ids.add(row.id);
    const typeName = row.mode === 'default' ? '系统默认共享输出' : row.mode === 'wasapi-exclusive' ? 'WASAPI 独占' : 'ALSA 硬件输出';
    return Object.freeze({id: row.id, name: row.name, mode: row.mode, exclusive: row.exclusive, device: row.device,
      typeId: row.mode, deviceId: row.id, typeName, configuredExclusive: row.exclusive});
  });
}

function decodeCapabilities(row) {
  if (row === undefined) return nativeCapabilities;
  if (!object(row) || Object.entries(nativeCapabilities).some(([key, fallback]) => Object.hasOwn(row, key) &&
      (typeof fallback === 'boolean' ? typeof row[key] !== 'boolean' : !integer(row[key])))) throw protocolError();
  if (Object.hasOwn(row, 'dspGapless') && row.dspGapless !== 0 && row.dspGapless !== 1) throw protocolError();
  if (Object.hasOwn(row, 'abLoop') && row.abLoop !== 0 && row.abLoop !== 1) throw protocolError();
  for (const key of ['pcmFilterPlan', 'filteredScan', 'peakGuard']) {
    if (Object.hasOwn(row, key) && row[key] !== 0 && row[key] !== 1) throw protocolError();
  }
  return Object.freeze({signalPath: row.signalPath === true, contiguousCue: row.contiguousCue === true,
    gapless: row.gapless === true, gaplessRefill: row.gapless === true && row.gaplessRefill === true,
    precisionPolicy: row.precisionPolicy === 1 ? 1 : 0, submittedSignalPath: row.submittedSignalPath === 1 ? 1 : 0,
    outputHealth: row.outputHealth === 1 ? 1 : 0,
    hifiAnalysis: row.hifiAnalysis === 1 ? 1 : 0, pcmProcessing: row.pcmProcessing === 1 ? 1 : 0,
    dsdTransport: row.dsdTransport === 1 ? 1 : 0, dspGapless: row.dspGapless === 1 ? 1 : 0,
    abLoop: row.abLoop === 1 ? 1 : 0,
    pcmFilterPlan: row.pcmFilterPlan === 1 ? 1 : 0, filteredScan: row.filteredScan === 1 ? 1 : 0,
    peakGuard: row.peakGuard === 1 ? 1 : 0});
}

function decodePcm(row) {
  if (!object(row) || typeof row.format !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}$/i.test(row.format) ||
      !integer(row.sampleRate, 1, 2147483647) || !integer(row.channels, 1, 64) ||
      !integer(row.containerBits, 1, 64) || !integer(row.bitsPerSample, 1, row.containerBits) ||
      !['interleaved', 'non-interleaved'].includes(row.layout)) throw protocolError();
  const {format, sampleRate, channels, bitsPerSample, containerBits, layout} = row;
  return Object.freeze({format, sampleRate, channels, bitsPerSample, containerBits, layout});
}

function decodeSignalPath(row) {
  if (row === null || row === undefined) return null;
  if (!object(row) || !validOutputMode(row.mode) || !validVolume(row.volume)) throw protocolError();
  const pcm = value => value === null ? null : decodePcm(value);
  return Object.freeze({mode: row.mode, source: decodePcm(row.source), output: pcm(row.output),
    hardware: pcm(row.hardware), volume: row.volume});
}

const u64 = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
const precisionLosses = new Set(['none', 'integer-narrowing', 'float-narrowing', 'float-to-integer']);

function decodeSubmittedSignalPath(path, token, epoch) {
  if (path == null) return null;
  if (!object(path) || !integer(path.token, 1) || !integer(path.epoch, 1)) throw protocolError();
  if (path.token !== token || path.epoch !== epoch) return null;
  const {mode, precisionPolicy, precisionLoss, source, output, hardware, submission} = path;
  if (mode !== 'wasapi-exclusive' || !validPrecisionPolicy(precisionPolicy) || !precisionLosses.has(precisionLoss) ||
      !object(submission) || !integer(hardware?.channelMask, 0, 0xffffffff)) throw protocolError();
  const submittedPcm = decodePcm(hardware);
  const {generation, qpc, qpcFrequency, validFrames, fillFrames, releaseFlags, gainFirst, gainLast, gainRamp, silent, prefill,
    quantization, tpdfSamples, sourceStartFrame, sourceEndFrame} = submission;
  if (![generation, qpc, qpcFrequency, validFrames, fillFrames, tpdfSamples].every(u64) ||
      [generation, qpc, qpcFrequency, validFrames].includes('0') || BigInt(tpdfSamples) > BigInt(validFrames) * BigInt(submittedPcm.channels) ||
      !integer(releaseFlags, 0, 0xffffffff) || ![gainFirst, gainLast].every(validVolume) ||
      ![gainRamp, silent, prefill].every(value => typeof value === 'boolean') ||
      (!precisionLosses.has(quantization) && !['gain', 'silence'].includes(quantization))) throw protocolError();
  const hasRange = sourceStartFrame !== undefined || sourceEndFrame !== undefined;
  if (hasRange && (!u64(sourceStartFrame) || !u64(sourceEndFrame) ||
      BigInt(sourceEndFrame) - BigInt(sourceStartFrame) !== BigInt(validFrames))) throw protocolError();
  let sourcePcm = null;
  if (source !== null) {
    if (!object(source) || !['PCM', 'IEEE_FLOAT', 'FLAC'].includes(source.format) ||
        (source.containerBits === null) !== (source.format === 'FLAC')) throw protocolError();
    sourcePcm = Object.freeze({...decodePcm({...source, containerBits: source.containerBits ?? source.bitsPerSample}),
      containerBits: source.containerBits});
  }
  return Object.freeze({mode, token, epoch, precisionPolicy, precisionLoss, source: sourcePcm, output: decodePcm(output),
    hardware: Object.freeze({...submittedPcm, channelMask: hardware.channelMask}),
    submission: Object.freeze({generation, qpc, qpcFrequency, validFrames, fillFrames, releaseFlags, gainFirst, gainLast, gainRamp,
      silent, prefill, quantization, tpdfSamples, ...(hasRange && {sourceStartFrame, sourceEndFrame})})});
}

function decodeOutputHealth(value, negotiated, token, epoch) {
  if (negotiated.outputHealth !== 1 || value == null) return null;
  if (!object(value) || !integer(value.token, 1) || !integer(value.epoch, 1)) throw protocolError();
  if (value.token !== token || value.epoch !== epoch) return null;
  const {wasapiMode, state, submittedFrames, unexpectedZeroFillFrames, xrunCount, driverTimeouts} = value;
  if (!['event', 'push'].includes(wasapiMode) || !['priming', 'running', 'draining', 'stopped'].includes(state) ||
      ![submittedFrames, unexpectedZeroFillFrames, xrunCount].every(u64) ||
      (driverTimeouts !== null && (wasapiMode !== 'event' || !u64(driverTimeouts)))) throw protocolError();
  return Object.freeze({wasapiMode, state, submittedFrames, unexpectedZeroFillFrames, xrunCount, driverTimeouts});
}

function decodeProcessing(value, token, epoch) {
  if (value == null) return null;
  if (!object(value) || value.token !== token || value.epoch !== epoch ||
      !['off', 'track', 'album'].includes(value.loudness)) throw protocolError();
  const result = {loudness: value.loudness};
  for (const field of ['sourceRate', 'outputRate', 'sourceValidBits', 'endpointValidBits']) {
    if (!integer(value[field], 0, 768000)) throw protocolError();
    result[field] = value[field];
  }
  for (const field of ['sourceFrames', 'processedFrames', 'sourceFullScaleSamples', 'sourceOverFullScaleSamples',
    'preGainOverFullScaleSamples', 'outputOverFullScaleSamples']) {
    if (!u64(value[field])) throw protocolError();
    result[field] = value[field];
  }
  for (const field of ['preGainSamplePeak', 'outputSamplePeak']) {
    if (!Number.isFinite(value[field]) || value[field] < 0) throw protocolError();
    result[field] = value[field];
  }
  for (const field of ['rangeMatched', 'srcApplied', 'gainApplied', 'endpointVerified']) {
    if (typeof value[field] !== 'boolean') throw protocolError();
    result[field] = value[field];
  }
  for (const field of ['deemphasisApplied', 'peqApplied', 'peakGuardActive']) {
    if (value[field] === undefined) continue;
    if (typeof value[field] !== 'boolean') throw protocolError();
    result[field] = value[field];
  }
  if (value.warmupDroppedFrames !== undefined) {
    if (!u64(value.warmupDroppedFrames)) throw protocolError();
    result.warmupDroppedFrames = value.warmupDroppedFrames;
  }
  return Object.freeze(result);
}

function decodeDsd(value, token, epoch) {
  if (value == null) return null;
  if (!object(value) || value.token !== token || value.epoch !== epoch ||
      !['DSF', 'DFF'].includes(value.source) || !['dop', 'asio-native'].includes(value.route) ||
      !integer(value.bitRate, 1, 100000000) || !integer(value.channels, 1, 2) ||
      typeof value.firstPayload !== 'string' || !/^(?:[0-9a-f]{2}){0,24}$/u.test(value.firstPayload)) throw protocolError();
  const dop = value.route === 'dop';
  if (dop ? !['event', 'push'].includes(value.mode) || value.endpointRate * 16 !== value.bitRate ||
      value.validBits !== 24 || ![24, 32].includes(value.containerBits) ||
      !integer(value.callbackBufferFrames, 1) || value.asioSampleType !== 0
    : value.mode !== 'callback' || value.endpointRate !== value.bitRate || value.validBits !== 1 ||
      value.containerBits !== 8 || !integer(value.callbackBufferFrames, 1) || ![32, 33].includes(value.asioSampleType))
    throw protocolError();
  const result = {source: value.source, bitRate: value.bitRate, channels: value.channels, route: value.route, mode: value.mode,
    endpointRate: value.endpointRate, validBits: value.validBits, containerBits: value.containerBits,
    callbackBufferFrames: value.callbackBufferFrames, asioSampleType: value.asioSampleType};
  for (const field of ['lsbFirst', 'eos', 'released']) {
    if (typeof value[field] !== 'boolean') throw protocolError();
    result[field] = value[field];
  }
  for (const field of ['sourceBitsSubmitted', 'transportFrames', 'submissions', 'firstSubmitQpc', 'lastSubmitQpc', 'releaseQpc', 'qpcFrequency']) {
    if (!u64(value[field])) throw protocolError();
    result[field] = value[field];
  }
  if (!integer(value.channelMask, 0, 0xffffffff)) throw protocolError();
  return Object.freeze({...result, channelMask: value.channelMask, firstPayload: value.firstPayload});
}

const abLoopPhases = new Set(['off', 'marked', 'preparing', 'active', 'clearing']);
const boundedCount = value => integer(value) || u64(value);

function decodeAbLoop(value, negotiated) {
  if (negotiated.abLoop !== 1 || value == null) return null;
  if (!object(value) || !abLoopPhases.has(value.phase) || !boundedCount(value.commandSeq) ||
      !boundedCount(value.crossfadeFrames) || !boundedCount(value.effectivePeriodFrames) ||
      !u64(value.outputFrames)) throw protocolError();
  for (const field of ['aFrame', 'bFrame', 'logicalFrame', 'commitFrame']) {
    if (value[field] != null && !boundedCount(value[field])) throw protocolError();
  }
  if (value.sampleRate != null && !integer(value.sampleRate, 1, 768000)) throw protocolError();
  if (value.lastErrorCode != null && (typeof value.lastErrorCode !== 'string' || !/^[A-Z0-9_:-]{1,64}$/i.test(value.lastErrorCode))) {
    throw protocolError();
  }
  return Object.freeze({
    phase: value.phase,
    commandSeq: value.commandSeq,
    aFrame: value.aFrame ?? null,
    bFrame: value.bFrame ?? null,
    crossfadeFrames: value.crossfadeFrames,
    effectivePeriodFrames: value.effectivePeriodFrames,
    logicalFrame: value.logicalFrame ?? null,
    outputFrames: value.outputFrames,
    commitFrame: value.commitFrame ?? null,
    sampleRate: value.sampleRate ?? null,
    lastErrorCode: value.lastErrorCode ?? null
  });
}

function decodeState(row, negotiated) {
  if (!integer(row.token) || !integer(row.epoch) || !['playing', 'paused', 'stopped'].includes(row.state) ||
      !integer(row.positionNs, -1) || !integer(row.durationNs, -1) || typeof row.released !== 'boolean' ||
      (activeState(row.state) && (row.token === 0 || row.released))) throw protocolError();
  const signalPath = decodeSignalPath(row.signalPath);
  const submittedSignalPath = negotiated.submittedSignalPath === 1 ? decodeSubmittedSignalPath(row.submittedSignalPath, row.token, row.epoch) : null;
  if ((signalPath || submittedSignalPath) && !activeState(row.state)) throw protocolError();
  const abLoop = negotiated.abLoop === 1 ? decodeAbLoop(row.abLoop, negotiated) : null;
  if (abLoop && !activeState(row.state) && abLoop.phase !== 'off') throw protocolError();
  return Object.freeze({token: row.token, epoch: row.epoch, state: row.state,
    positionNs: row.positionNs, durationNs: row.durationNs, released: row.released, signalPath, submittedSignalPath,
    outputHealth: decodeOutputHealth(row.outputHealth, negotiated, row.token, row.epoch),
    pcmProcessing: negotiated.pcmProcessing === 1 ? decodeProcessing(row.pcmProcessing, row.token, row.epoch) : null,
    dsdTransport: negotiated.dsdTransport === 1 ? decodeDsd(row.dsdTransport, row.token, row.epoch) : null,
    abLoop});
}

module.exports = {integer, activeState, validOutputId, validOutputMode, validVolume,
  decodeSelection, decodeCapabilities, decodePcm, decodeSubmittedSignalPath, decodeOutputHealth, decodeProcessing, decodeDsd, decodeAbLoop, decodeState};
