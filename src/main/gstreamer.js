'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {createHash, createHmac, randomBytes, randomInt, randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {createHifiAnalysis} = require('./hifi-analysis');
const {createAbxService} = require('./hifi-abx');
const {createMediaFileReader} = require('./media-file-safety');
const {MAX_LINE, childEnvironment, createGStreamerTransport, encodeNativeText, protocolError} = require('./gstreamer-transport');
const {errorWith} = require('./foobar-transport');
const {emptySpectrum} = require('./empty-spectrum');
const {createGStreamerAudioPreferences, validPrecisionPolicy} = require('./gstreamer-audio-preferences');
const {resolvePcmPolicy, projectPcmMeasurement, encodePcmPlan, normalizePcmPreferences} = require('./hifi-pcm-policy');

const NS = 1e9;
const MAX_SPECTRUM_AGE = 250;
const MAX_CUE_CONTINUATIONS = 98;
const MAX_FILE_CONTINUATIONS = 16;
const FILE_REFILL_THRESHOLD = 14;
const CONTINUATION_LOOKAHEAD_MS = 250;
const QUEUE_CHANGED = () => errorWith('STILL_QUEUE_CHANGED', '队列已改变，请刷新后重新选择要移除的曲目。');
const CONTEXT_CHANGED = () => errorWith('STILL_CONTEXT_CHANGED', '当前播放列表已改变，请刷新后重试。');
const cancelled = () => errorWith('STILL_CANCELLED', '播放请求已被较新的操作取消。');
const orders = Object.freeze(['顺序播放', '循环列表', '单曲循环', '随机播放'].map((name, id) => Object.freeze({id, name})));
const availableModes = new Set(['default', 'wasapi-exclusive', 'alsa-hw']);
const retainedControls = new Set(['pause', 'resume', 'toggle', 'seek', 'setVolume', 'setOrder', 'selectPlaybackContext', 'next', 'previous']);
const integer = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const activeState = state => ['playing', 'paused'].includes(state);
const validOutputId = id => typeof id === 'string' && !!id && !/[\0\r\n\t]/.test(id) && Buffer.byteLength(id) <= 4096;
const validVolume = value => Number.isFinite(value) && value >= 0 && value <= 1;
const nativeCapabilities = Object.freeze({signalPath: false, contiguousCue: false, gapless: false, gaplessRefill: false,
  precisionPolicy: 0, submittedSignalPath: 0, hifiAnalysis: 0, pcmProcessing: 0, dsdTransport: 0});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function pcmExtension(file) {
  const extension = path.extname(file).toLowerCase();
  return ['.flac', '.wav'].includes(extension) ? extension : null;
}

function locationsFrom(input) {
  const items = Array.isArray(input) ? input : input?.locations;
  if (!Array.isArray(items) || items.length === 0) throw new Error('没有选择可播放曲目。');
  return items;
}

function playbackTrack(value) {
  const item = typeof value === 'string' ? {path: value, subsong: 0} : value;
  const subsong = item?.subsong === undefined ? 0 : item.subsong;
  if (typeof item?.path !== 'string' || !item.path || /[\0\r\n]/.test(item.path) || !integer(subsong)) throw new Error('曲目路径或子曲索引无效。');
  const track = {path: item.path, subsong, supported: true};
  for (const field of ['id', 'title', 'artist', 'album', 'albumArtist', 'codec']) {
    if (typeof item[field] === 'string') track[field] = item[field];
  }
  for (const field of ['sampleRate', 'bitsPerSample', 'channels']) {
    if (integer(item[field], 1)) track[field] = item[field];
  }
  track.title ||= path.basename(item.path);
  return Object.freeze(track);
}

function decodeSelection(raw) {
  if (!Array.isArray(raw) || raw.length > 512) throw protocolError();
  const ids = new Set();
  return raw.map(row => {
    if (!row || !validOutputId(row.id) || ids.has(row.id) || typeof row.name !== 'string' || !row.name || row.name.length > 4096 ||
        !availableModes.has(row.mode) || row.exclusive !== (row.mode !== 'default') ||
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
  return Object.freeze({signalPath: row.signalPath === true, contiguousCue: row.contiguousCue === true,
    gapless: row.gapless === true, gaplessRefill: row.gapless === true && row.gaplessRefill === true,
    precisionPolicy: row.precisionPolicy === 1 ? 1 : 0, submittedSignalPath: row.submittedSignalPath === 1 ? 1 : 0,
    hifiAnalysis: row.hifiAnalysis === 1 ? 1 : 0, pcmProcessing: row.pcmProcessing === 1 ? 1 : 0,
    dsdTransport: row.dsdTransport === 1 ? 1 : 0});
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
  if (!object(row) || !availableModes.has(row.mode) || !validVolume(row.volume)) throw protocolError();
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

function decodeState(row, negotiated) {
  if (!integer(row.token) || !integer(row.epoch) || !['playing', 'paused', 'stopped'].includes(row.state) ||
      !integer(row.positionNs, -1) || !integer(row.durationNs, -1) || typeof row.released !== 'boolean' ||
      (activeState(row.state) && (row.token === 0 || row.released))) throw protocolError();
  const signalPath = decodeSignalPath(row.signalPath);
  const submittedSignalPath = negotiated.submittedSignalPath === 1 ? decodeSubmittedSignalPath(row.submittedSignalPath, row.token, row.epoch) : null;
  if ((signalPath || submittedSignalPath) && !activeState(row.state)) throw protocolError();
  return Object.freeze({token: row.token, epoch: row.epoch, state: row.state,
    positionNs: row.positionNs, durationNs: row.durationNs, released: row.released, signalPath, submittedSignalPath,
    pcmProcessing: negotiated.pcmProcessing === 1 ? decodeProcessing(row.pcmProcessing, row.token, row.epoch) : null,
    dsdTransport: negotiated.dsdTransport === 1 ? decodeDsd(row.dsdTransport, row.token, row.epoch) : null});
}

const stoppedSnapshot = Object.freeze({token: 0, epoch: 0, state: 'stopped', positionNs: 0, durationNs: -1, released: true,
  signalPath: null, submittedSignalPath: null});

function createGStreamerService({dataDir, executable, runtimeEnvironment, resolveLocation, resolveCueBatch, resolveAlbum, analysis, onUpdate, onDiagnostic,
  enabled = true, persistOutputSelection = true, persistVolume = persistOutputSelection, spawnImpl, commandTimeoutMs, exitTimeoutMs,
  monotonicClock = () => performance.now(), wallClock = Date.now,
  chooseRandom = size => randomInt(size)} = {}) {
  if (!dataDir || typeof resolveLocation !== 'function') throw new TypeError('GStreamer requires a data directory and a location resolver.');
  const selectionFile = path.join(dataDir, 'gstreamer-output.json');
  const volumeFile = path.join(dataDir, 'gstreamer-volume.json');
  const audioPreferences = createGStreamerAudioPreferences({dataDir, persist: enabled && persistOutputSelection, writePreference,
    onInvalid: () => report({kind: 'gstreamer-error', code: 'STILL_AUDIO_PREFERENCE_INVALID', message: '无法读取已保存的 WASAPI 有效位策略。'})});
  const proofKey = randomBytes(32);
  const digest = value => createHmac('sha256', proofKey).update(JSON.stringify(value)).digest('hex');
  let connection = null, status = 'idle', version = null, negotiated = nativeCapabilities;
  let lastError = null, releaseEvidence = {kind: 'process-not-started'};
  let initialization = null, outputRead = null, stateRead = null, preferenceRead = null, volumeRead = null;
  let availableOutputs = [], selection = null, preferenceError = null;
  let native = stoppedSnapshot, current = null, opening = null, frame = null, lastSequence = 0, spectrumBlocked = false, invalidatedAt = -Infinity;
  let intentController = new AbortController();
  let volumeController = new AbortController();
  let tokenCounter = 0, entryCounter = 0, intent = 0, volumeIntent = 0, inFlight = null, explicit = null;
  let closed = false, closing = null, order = 0, volume = 1;
  let playlist = null, cursor = null, shuffle = [], queue = [], queueRevision = 0;
  let autoAllowed = false, ended = null, autoTask = null;
  let lastSubmission = null;

  function report(event) {try {onDiagnostic?.(event);} catch {}}
  function publish() {try {onUpdate?.(snapshot());} catch {}}
  function setError(error) {
    lastError = error;
    if (error) report({kind: 'gstreamer-error', code: error.code || 'STILL_GSTREAMER_ERROR', message: error.message});
  }
  function clearFrame(resetSequence = false) {
    frame = null;
    if (resetSequence) lastSequence = 0;
  }
  function cancelIntents() {
    intent++;
    intentController.abort();
    intentController = new AbortController();
    autoTask = null;
    invalidatedAt = wallClock();
    clearFrame();
  }
  function cancelVolumeIntents() {
    volumeIntent++;
    volumeController.abort();
    volumeController = new AbortController();
  }
  function checkExternal(external) {
    external?.check?.();
    if (external?.signal?.aborted) throw cancelled();
  }
  function makeContext(external, volumeRequest) {
    const generation = intent;
    const localSignal = volumeRequest === undefined ? intentController.signal : volumeController.signal;
    const signal = external?.signal ? AbortSignal.any([external.signal, localSignal]) : localSignal;
    return {signal, waitForVolume: external?.waitForVolume, check() {
      if (closed || (volumeRequest === undefined ? generation !== intent : volumeRequest !== volumeIntent)) throw cancelled();
      checkExternal(external);
    }};
  }
  function checkStillCurrent(context) {try {context.check(); return true;} catch {return false;}}
  function disableAuto() {autoAllowed = false; ended = null;}
  function cancelPending(hint = {}) {
    cancelIntents();
    if (!hint.preserveVolume) cancelVolumeIntents();
    if (hint.intent !== 'command' || hint.source !== 'local' || !retainedControls.has(hint.method)) disableAuto();
    return inFlight?.then(() => {}, () => {}) || Promise.resolve();
  }
  function act(external, run, preserveAuto = false, {volumeOnly = false} = {}) {
    if (closed) return Promise.reject(cancelled());
    if (!enabled) return Promise.reject(errorWith('STILL_GSTREAMER_UNAVAILABLE', '当前模式未启动本地 GStreamer 播放进程。'));
    try {checkExternal(external);} catch (error) {return Promise.reject(error);}
    if (volumeOnly) cancelVolumeIntents();
    else {
      cancelIntents();
      if (!preserveAuto) disableAuto();
    }
    const context = makeContext(external, volumeOnly ? volumeIntent : undefined);
    const work = Promise.resolve().then(async () => {await readVolume(); context.check(); return run(context);});
    if (volumeOnly) return work;
    explicit = context;
    return work.finally(() => {
      if (explicit === context) explicit = null;
      kickAuto();
    });
  }
  async function write(context, run) {
    while (inFlight) {await inFlight.catch(() => {}); context?.check();}
    context?.check();
    const work = Promise.resolve().then(() => {context?.check(); return run();});
    inFlight = work;
    try {return await work;}
    finally {if (inFlight === work) inFlight = null;}
  }

  async function readSelection() {
    preferenceRead ||= (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(selectionFile, 'utf8'));
        if (raw?.version !== 1 || !validOutputId(raw.id) || typeof raw.name !== 'string' || raw.name.length > 4096 || !availableModes.has(raw.mode) ||
            (raw.id === 'default') !== (raw.mode === 'default')) throw new Error('已保存的输出设备配置无效。');
        selection = {id: raw.id, name: raw.name, mode: raw.mode};
      } catch (error) {
        if (error.code === 'ENOENT') selection = {id: 'default', name: '系统默认输出', mode: 'default'};
        else preferenceError = errorWith('STILL_OUTPUT_SELECTION_INVALID', '无法读取已保存的输出设备，请明确选择输出。');
      }
    })();
    await preferenceRead;
  }
  async function writePreference(file, value, beforeRename) {
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      await fs.mkdir(dataDir, {recursive: true});
      handle = await fs.open(temp, 'wx');
      await handle.writeFile(JSON.stringify(value) + '\n', 'utf8');
      await handle.sync();
      await handle.close(); handle = null;
      beforeRename?.();
      await fs.rename(temp, file);
    } finally {await handle?.close().catch(() => {}); await fs.unlink(temp).catch(() => {});}
  }
  async function rememberSelection({id, name, mode}, context) {
    if (persistOutputSelection) await writePreference(selectionFile, {version: 1, id, name, mode}, () => context.check());
    selection = {id, name, mode}; preferenceError = null;
  }
  async function readVolume() {
    if (!enabled || !persistVolume) return;
    volumeRead ||= (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(volumeFile, 'utf8'));
        if (raw?.version !== 1 || !validVolume(raw.volume)) throw new Error('已保存的本地播放音量无效。');
        volume = raw.volume;
      } catch (error) {
        if (error.code !== 'ENOENT') report({kind: 'gstreamer-error', code: 'STILL_VOLUME_PREFERENCE_INVALID', message: '无法读取已保存的本地播放音量。'});
      }
    })();
    await volumeRead;
  }
  async function rememberVolume(value) {
    volume = value;
    if (!persistVolume) return;
    try {await writePreference(volumeFile, {version: 1, volume: value});}
    catch {
      const error = errorWith('STILL_VOLUME_PREFERENCE_WRITE_FAILED', '无法保存本地播放音量。');
      report({kind: 'gstreamer-error', code: error.code, message: error.message});
      publish();
      throw error;
    }
  }
  const selectedDevice = () => availableOutputs.find(row => row.id === selection?.id) || null;
  const supportsContinuations = () => negotiated.contiguousCue || negotiated.gapless;
  const hasContinuations = () => activeState(native.state) && current?.token === native.token && current.remaining.length > 0;
  const uncertain = () => Boolean(connection?.failure() && !connection.exitEvidence()) || (native.state === 'stopped' && !releaseEvidence);
  const uncommittedPlayback = () => activeState(native.state) && current?.token !== native.token;
  const controlsUncertain = () => uncommittedPlayback() || uncertain();
  function selectionView() {
    return selectedDevice() || (selection && {...selection, configuredExclusive: selection.mode !== 'default', unavailableInList: true});
  }
  function outputConnection() {
    const output = selectionView();
    const connected = status === 'ready' && !!selectedDevice();
    return {output, endpointId: output?.id || null, status: connected ? 'connected' : status === 'ready' && output ? 'disconnected' : 'unknown',
      selectionMatches: true, retryRequired: false, message: connected ? null : preferenceError?.message ||
        (status === 'ready' && output ? '已选音频设备当前不可用。' : '等待 GStreamer 读回音频设备。')};
  }
  function outputSnapshot() {
    const load = opening?.load.token === native.token ? opening.load : current;
    const active = activeState(native.state) && load?.token === native.token ? load.output : null;
    return {outputs: availableOutputs.slice(), selected: selectionView(), active,
      selectionReadback: status === 'ready' && !preferenceError, outputConnection: outputConnection(),
      precisionPolicy: audioPreferences.precisionPolicy, precisionPolicySupported: negotiated.precisionPolicy === 1,
      pcmPreferences: audioPreferences.pcm, pcmProcessingSupported: negotiated.pcmProcessing === 1,
      hifiAnalysisSupported: negotiated.hifiAnalysis === 1 && !!analysis,
      abxSupported: negotiated.hifiAnalysis === 1 && negotiated.precisionPolicy === 1 &&
        negotiated.submittedSignalPath === 1 && selectedDevice()?.mode === 'wasapi-exclusive',
      dsdMode: audioPreferences.dsdMode, dsdTransportSupported: negotiated.dsdTransport === 1,
      verifiedDsdModes: audioPreferences.dsdModes(selectedDevice()?.id)};
  }
  function timeline() {
    if (!current || native.token !== current.token) return {position: 0, duration: 0};
    const {startNs, stopNs} = current.segment;
    const end = stopNs >= 0 ? (native.durationNs > 0 ? Math.min(stopNs, native.durationNs) : stopNs) : native.durationNs;
    const duration = Math.max(0, end - startNs) / NS;
    const position = Math.max(0, native.positionNs - startNs) / NS;
    return {position: duration ? Math.min(position, duration) : position, duration};
  }
  function observeSignalPath(key = 'signalPath') {
    const replacing = opening && opening.load.token !== native.token;
    return status === 'ready' && activeState(native.state) && !replacing && !lastError && !controlsUncertain() ? native[key] : null;
  }
  function capabilities() {
    const telemetry = negotiated.submittedSignalPath === 1 ? 'submittedSignalPath' : 'signalPath';
    return {backend: 'GStreamer', transport: 'owned-stdio', engine: 'GStreamer', installedOrReachable: status === 'ready',
      playback: status === 'ready' && !!selectedDevice() && !controlsUncertain() && !closed, playlists: true, queue: true, outputSelection: true,
      outputConnection: true, retryOutput: true, subsong: true, subsongStrategy: 'validated-cue-segment', playbackOrder: true,
      cancellablePlayback: true, ...negotiated, measuresHardwareFormat: observeSignalPath(telemetry)?.hardware != null, measuresExclusiveOwnership: false};
  }
  function snapshot() {
    const available = status === 'ready';
    const values = timeline();
    // A superseded open can still hold an output while its compensating stop runs.
    const occurrence = uncommittedPlayback() ? null : current;
    return {available, backendReachable: available, state: available ? native.state : 'unavailable', ...values, volume,
      currentTrack: occurrence?.entry.track || null, playbackOccurrence: occurrence?.proof || null, signalPath: observeSignalPath(),
      submittedSignalPath: observeSignalPath('submittedSignalPath'),
      pcmProcessing: observeSignalPath('pcmProcessing'), pcmPolicy: occurrence?.pcmPolicy ?? null,
      dsdTransport: occurrence?.token === native.token ? native.dsdTransport ?? null : null,
      ...(occurrence && {playbackList: {id: occurrence.playlist?.id || `gstreamer-queue-${occurrence.entry.id}`, index: occurrence.index ?? 0}}),
      playbackOrder: orders[order], playbackOrders: orders, output: selectionView(), outputConnection: outputConnection(),
      backend: {name: 'GStreamer', version}, connectionStatus: available ? 'connected' : 'disconnected',
      controlsReady: capabilities().playback, stale: false, controlUncertain: controlsUncertain(),
      error: lastError?.message || preferenceError?.message || null,
      errorCode: lastError?.code || preferenceError?.code || null};
  }
  function getInfo() {
    return {backend: 'GStreamer', status, available: status === 'ready', verified: status === 'ready',
      owned: Boolean(connection?.pid() && !connection.exitEvidence()), pid: connection?.pid() || null, gstreamerVersion: version,
      error: lastError?.message || preferenceError?.message || null};
  }

  function applyNative(row, host, command) {
    if (connection !== host) throw protocolError();
    const load = opening?.load.token === row.token ? opening.load : current;
    if (row.token > tokenCounter || row.token < native.token || (row.epoch < native.epoch && row.token === native.token) ||
        (activeState(row.state) && row.token !== load?.token)) throw protocolError();
    if (row.signalPath && (!negotiated.signalPath || row.signalPath.mode !== load?.output.mode)) throw protocolError();
    const observed = row.submittedSignalPath;
    if (observed) {
      if (observed.mode !== load?.output.mode || observed.precisionPolicy !== load.precisionPolicy) throw protocolError();
      const {generation, qpc} = observed.submission;
      if (BigInt(generation) < load.minimumGeneration ||
          (lastSubmission && (BigInt(generation) < BigInt(lastSubmission.generation) || BigInt(qpc) < BigInt(lastSubmission.qpc) ||
          (qpc === lastSubmission.qpc && (generation !== lastSubmission.generation ||
            row.token !== lastSubmission.token || row.epoch !== lastSubmission.epoch))))) {
        row = {...row, submittedSignalPath: null};
      } else lastSubmission = {generation, qpc, token: row.token, epoch: row.epoch};
    }
    if (row.token !== native.token || row.epoch !== native.epoch) clearFrame(true);
    if (row.state !== 'playing') clearFrame();
    if (row.pcmProcessing && (!activeState(row.state) || !load?.pcmPolicy?.active)) throw protocolError();
    if (row.dsdTransport && (!load || row.dsdTransport.released !== row.released)) throw protocolError();
    if (row.state === 'stopped' && row.token === load?.token) load.remaining.length = 0;
    native = row;
    releaseEvidence = row.state === 'stopped' && row.released ?
      {kind: 'native-output-released', command, sessionId: host.sessionId, token: row.token, epoch: row.epoch} : null;
  }
  function acknowledgeError(row, host, command) {
    if (row.released) applyNative({...native, state: 'stopped', released: true, signalPath: null, submittedSignalPath: null, pcmProcessing: null, dsdTransport: null}, host, command);
    else {
      native = {...native, signalPath: null, submittedSignalPath: null};
      releaseEvidence = null;
      if (row.code === 'RELEASE_FAILED') host.fault(errorWith(row.code, row.message, {released: false}));
    }
  }
  function request(host, command, args, receive) {
    const shorterCommand = ['stop', 'quit', 'state'].includes(command);
    return host.request(command, args, {timeoutMs: commandTimeoutMs ?? (shorterCommand ? 4000 : undefined), receive});
  }
  async function readOutputs(host) {
    if (outputRead?.host === host) return outputRead.work;
    const work = request(host, 'outputs', [], row => {if (row.ok) availableOutputs = decodeSelection(row.outputs);});
    outputRead = {host, work};
    try {return await work;}
    finally {if (outputRead?.work === work) outputRead = null;}
  }
  function connect() {
    status = 'starting'; version = null; negotiated = nativeCapabilities; availableOutputs = []; native = stoppedSnapshot;
    lastSubmission = null;
    let host;
    host = createGStreamerTransport({executable, runtimeEnvironment, spawnImpl, onEvent: event => receiveEvent(host, event),
      onDiagnostic: report,
      onFailure(error) {
        if (connection !== host) return;
        status = closed ? 'closed' : 'offline'; disableAuto(); clearFrame(true); setError(error); publish();
      },
      onExit(evidence, error) {
        if (connection !== host) return;
        status = closed ? 'closed' : 'offline';
        native = {...native, state: 'stopped', released: true, signalPath: null, submittedSignalPath: null}; releaseEvidence = evidence;
        disableAuto(); clearFrame(true); if (error) setError(error); publish();
      }});
    connection = host;
    releaseEvidence = {kind: 'no-pipeline-opened', sessionId: host.sessionId};
    return host;
  }
  function initialize({reconnect = false, refreshOutputs = false} = {}) {
    if (closed) return Promise.reject(cancelled());
    if (!enabled) return Promise.resolve(getInfo());
    if (initialization) return initialization;
    if (status === 'ready' && !(reconnect && uncertain())) {
      return reconnect || refreshOutputs ? readOutputs(connection).then(getInfo) : Promise.resolve(getInfo());
    }
    if (status === 'offline' && !reconnect) return Promise.reject(lastError || errorWith('STILL_GSTREAMER_UNAVAILABLE', '本地 GStreamer 播放进程不可用。'));
    const work = (async () => {
      let host;
      try {
        await Promise.all([readSelection(), readVolume(), audioPreferences.load()]);
        if (closed) throw cancelled();
        if (connection && !connection.exitEvidence()) {
          status = 'starting';
          await cancelPending();
          await retire(connection);
        }
        if (closed) throw cancelled();
        host = connect();
        await request(host, 'hello', [], row => {
          if (!row.ok || row.protocol !== 1 || typeof row.gstreamerVersion !== 'string' || !row.gstreamerVersion || row.gstreamerVersion.length > 128) throw protocolError();
          negotiated = decodeCapabilities(row.capabilities);
          version = row.gstreamerVersion;
        });
        await readOutputs(host);
        if (closed) throw cancelled();
        if (host.failure() || host.exitEvidence()) throw host.failure() || errorWith('STILL_GSTREAMER_EXITED', '本地 GStreamer 播放进程已退出。');
        status = 'ready'; setError(null); publish();
        return getInfo();
      } catch (error) {
        if (host && !host.exitEvidence()) host.fault(error);
        if (!closed) {status = 'offline'; setError(error); publish();}
        throw error;
      }
    })();
    initialization = work;
    work.finally(() => {if (initialization === work) initialization = null;}).catch(() => {});
    return work;
  }
  async function getState() {
    await readVolume();
    if (status !== 'ready' || inFlight || closed) return snapshot();
    const host = connection;
    if (stateRead?.host === host) return stateRead.work;
    const work = request(host, 'state', [], row => {
      if (row.ok) {
        const observed = decodeState(row, negotiated);
        // An EOS bus message can follow the stopped poll in the same pipe read.
        applyNative(observed, host, 'state');
      }
    }).catch(error => {
      if (connection === host && status === 'ready') {host.fault(error); setError(error);}
    }).then(snapshot);
    stateRead = {host, work};
    try {return await work;}
    finally {if (stateRead?.work === work) stateRead = null;}
  }

  async function makePlaylist(items, name, context) {
    const entries = [];
    for (let index = 0; index < items.length; index++) {
      if (index && index % 4096 === 0) {await new Promise(setImmediate); context.check();}
      entries.push({id: ++entryCounter, track: playbackTrack(items[index])});
    }
    return {id: `gstreamer-list-${randomUUID()}`, name: typeof name === 'string' && name ? name.slice(0, 500) : '当前播放列表',
      entries};
  }
  function shuffled(size, anchor) {
    const rows = Array.from({length: size}, (_, index) => index).filter(index => index !== anchor);
    for (let index = rows.length - 1; index > 0; index--) {
      const swap = chooseRandom(index + 1);
      [rows[index], rows[swap]] = [rows[swap], rows[index]];
    }
    return [anchor, ...rows];
  }
  function refreshShuffle() {shuffle = playlist && cursor !== null && order === 3 ? shuffled(playlist.entries.length, cursor) : [];}
  const targetFor = (list, index) => ({playlist: list, index, entry: list.entries[index]});
  function neighbor(direction, natural) {
    if (direction > 0 && queue.length) return {entry: queue[0], playlist: null, index: null, queued: true};
    if (natural && order === 2 && current && !current.playlist) return {entry: current.entry, playlist: null, index: null};
    if (!playlist || cursor === null) return null;
    if (natural && order === 2) return targetFor(playlist, cursor);
    if (direction < 0 && current && !current.playlist) return targetFor(playlist, cursor);
    const size = playlist.entries.length;
    let index = order === 3 ? shuffle[shuffle.indexOf(cursor) + direction] : cursor + direction;
    if (order === 1) index = (index + size) % size;
    return integer(index, 0, size - 1) ? targetFor(playlist, index) : null;
  }

  function decodeSegment(result) {
    const {path: decoded, startNs, stopNs, witness} = result || {};
    if (typeof decoded !== 'string' || !path.isAbsolute(decoded) || /[\0\r\n]/.test(decoded) || !integer(startNs) ||
        !(stopNs === -1 || integer(stopNs, startNs + 1)) || (witness !== undefined &&
          (typeof witness !== 'string' || witness.length > 160 || !/^\d+:\d+:\d+:-?\d+:-?\d+$/u.test(witness)))) {
      throw errorWith('STILL_LOCATION_INVALID', '播放文件或 CUE 曲目范围无效。');
    }
    const fileUrl = pathToFileURL(decoded);
    if (fileUrl.hostname && fileUrl.hostname !== 'localhost') throw errorWith('STILL_LOCATION_INVALID', '播放文件须是本机路径。');
    if (Buffer.byteLength(fileUrl.href) > 32768) throw errorWith('STILL_LOCATION_INVALID', '播放文件路径过长。');
    const segment = {path: decoded, uri: fileUrl.href, startNs, stopNs, witness, rangeWitness: result.rangeWitness,
      pcmFile: startNs === 0 && stopNs === -1 ? pcmExtension(decoded) : null};
    if (result?.sampleRange && integer(result.sampleRange.startSample) && integer(result.sampleRange.stopSample) &&
        integer(result.sampleRange.sampleRate, 1)) {
      Object.defineProperty(segment, 'sampleRange', {value: result.sampleRange, enumerable: false});
    }
    return segment;
  }
  async function resolveSegment(track) {return decodeSegment(await resolveLocation(track));}
  function dsdField(output, segment) {
    if (negotiated.dsdTransport !== 1 || !(/^\.(?:dsf|dff)$/iu).test(path.extname(segment.path))) return null;
    const route = audioPreferences.dsdRoute(output.id);
    if (!route) return null;
    const parts = route.mode === 'dop' ? [route.mode, route.bitRate, route.wasapiMode, route.containerBits] :
      [route.mode, encodeNativeText(route.driver), encodeNativeText(route.clsid)];
    return 'dsd=' + encodeNativeText(parts.join('|'));
  }
  async function planPcm(segment, target, output, context) {
    if (!analysis || negotiated.pcmProcessing !== 1 || output.mode !== 'wasapi-exclusive' ||
        /^\.(?:dsf|dff)$/iu.test(path.extname(segment.path))) return null;
    const preferences = audioPreferences.pcm, mode = preferences.loudness.mode;
    const deviceRules = preferences.rateRules.filter(rule => rule.deviceId === output.id);
    if (!deviceRules.length && mode === 'off') return null;
    const resolution = {preferences, deviceId: output.id, endpoint: output};
    const rateOnly = sourceRate => resolvePcmPolicy({...resolution, sourceRate});
    const measure = (source, targetRate) => analysis.analyze(source, {signal: context.signal, dsp: {targetRate}});
    const probeSource = typeof analysis.probe === 'function'
      ? source => analysis.probe(source, {signal: context.signal})
      : source => measure(source, null);
    let plan = rateOnly(null);
    try {
      const probed = await probeSource(segment);
      context.check();
      const sourceRate = probed.source.rate;
      plan = rateOnly(sourceRate);
      if (plan.errorCode || mode === 'off') return plan;
      let measurement;
      if (mode === 'track') {
        const selected = plan.rate.quality !== null
          ? await measure(segment, plan.rate.targetRate)
          : (typeof analysis.probe === 'function' ? await measure(segment, null) : probed);
        context.check();
        measurement = projectPcmMeasurement({mode, analysis: selected, segment, sourceRate, profile: plan.measurementProfile});
      } else if (resolveAlbum) {
        const album = await resolveAlbum(target.entry.track, context);
        context.check();
        if (!album || !integer(album.memberIndex, 0, album.members.length - 1)) return plan;
        const members = [];
        for (const [index, track] of album.members.entries()) {
          const member = index === album.memberIndex ? segment : await resolveSegment(track);
          const row = index === album.memberIndex ? probed : await probeSource(member);
          context.check();
          const memberPlan = rateOnly(row.source.rate);
          if (memberPlan.errorCode) return plan;
          members.push({segment: member, sourceRate: row.source.rate, profile: memberPlan.measurementProfile,
            targetRate: memberPlan.rate.quality !== null ? memberPlan.rate.targetRate : null});
        }
        const analyzed = await analysis.analyzeAlbum(members.map(member => member.segment),
          {signal: context.signal, dsp: {targetRates: members.map(member => member.targetRate)}});
        context.check();
        measurement = projectPcmMeasurement({mode, analysis: analyzed, segment, sourceRate,
          profile: plan.measurementProfile, orderedMembers: members, memberIndex: album.memberIndex});
      }
      return resolvePcmPolicy({...resolution, sourceRate, measurement, sourceKey: measurement?.sourceKey, albumKey: measurement?.key});
    } catch (error) {
      context.check();
      if (['ERR_HIFI_FILE_CHANGED', 'ERR_HIFI_DSD', 'ERR_HIFI_DOP_MALFORMED'].includes(error?.code)) throw error;
      return plan;
    }
  }
  function continuationKind(target, segment) {
    if (queue.length || order >= 2 || !target.playlist || !segment.witness) return null;
    if (negotiated.contiguousCue && segment.stopNs >= 0) return 'cue';
    if (negotiated.gapless && segment.pcmFile && fileTrack(target.entry.track) === segment.pcmFile) return 'files';
    return null;
  }
  function fileTrack(track) {return track.subsong === 0 ? pcmExtension(track.path) : null;}
  function sampleContiguous(previous, location) {
    return Boolean(previous?.sampleRange && location?.sampleRange &&
      previous.sampleRange.sampleRate === location.sampleRange.sampleRate &&
      previous.sampleRange.stopSample === location.sampleRange.startSample &&
      location.startNs === previous.stopNs + 1);
  }
  function continues(kind, previous, location) {
    return kind === 'cue' ? location.uri === previous.uri && location.witness === previous.witness &&
      (location.startNs === previous.stopNs || sampleContiguous(previous, location)) :
      location.pcmFile === previous.pcmFile && location.witness && location.uri !== previous.uri;
  }
  async function findContinuations(kind, target, segment, context, limit = kind === 'cue' ? MAX_CUE_CONTINUATIONS : MAX_FILE_CONTINUATIONS) {
    if (!kind || target.index + 1 >= target.playlist.entries.length) return [];
    const rows = [];
    let expired = false, timer;
    const deadline = new Promise(resolve => {timer = setTimeout(() => {expired = true; resolve();}, CONTINUATION_LOOKAHEAD_MS);});
    const verify = async () => {
      let previous = segment;
      const end = Math.min(target.playlist.entries.length, target.index + 1 + limit);
      const anchorPath = target.entry.track.path;
      if (kind === 'cue' && typeof resolveCueBatch === 'function' && path.extname(anchorPath).toLowerCase() === '.cue') {
        const sameSheet = [];
        for (let index = target.index + 1; index < end; index++) {
          const next = targetFor(target.playlist, index);
          if (next.entry.track.path !== anchorPath) break;
          sameSheet.push(next);
        }
        if (sameSheet.length) {
          try {
            const resolved = await resolveCueBatch(sameSheet.map(({entry}) => entry.track));
            for (const [index, location] of resolved.entries()) {
              if (expired || !sameSheet[index] || continuationKind(target, segment) !== kind) break;
              const decoded = decodeSegment(location);
              if (previous.stopNs < 0 || !continues(kind, previous, decoded)) break;
              context.check();
              rows.push({target: sameSheet[index], segment: decoded});
              previous = decoded;
            }
          } catch {context.check();}
          if (rows.length || expired) return;
        }
      }
      for (let index = target.index + 1; index < end; index++) {
        context.check();
        const next = targetFor(target.playlist, index);
        if (kind === 'cue' ? previous.stopNs < 0 : fileTrack(next.entry.track) !== previous.pcmFile) break;
        let location;
        try {location = await resolveSegment(next.entry.track);}
        catch {break;}
        if (expired || continuationKind(target, segment) !== kind || !continues(kind, previous, location)) break;
        context.check();
        rows.push({target: next, segment: location});
        previous = location;
      }
    };
    try {await Promise.race([verify(), deadline]); context.check(); return rows;}
    finally {clearTimeout(timer);}
  }
  function commitLoad(load) {
    current = load; ended = null;
    if (load.playlist) {
      const changed = playlist !== load.playlist;
      playlist = load.playlist; cursor = load.index;
      if (changed || !shuffle.length) refreshShuffle();
    }
    if (load.queued) {queue = queue.slice(1); queueRevision++;}
  }
  function checkAppliedVolume(row, value) {
    if (row.signalPath && Math.abs(row.signalPath.volume - value) > 1e-6) throw protocolError();
  }
  function continuationLoad(host, target, segment, output, kind, remaining, fileRun, precisionPolicy, minimumGeneration) {
    const token = ++tokenCounter;
    return {token, ...target, output, segment, kind, remaining, fileRun, precisionPolicy, minimumGeneration,
      proof: digest([host.sessionId, token, target.entry.id])};
  }
  function packContinuations(host, load, next, fields, bytes) {
    const prepared = [];
    for (let index = 0; index < next.length; index++) {
      const track = next[index], {segment} = track, id = tokenCounter + 1;
      const following = next[index + 1]?.segment;
      const wireStop = load.kind === 'cue' && following && sampleContiguous(segment, following) ? following.startNs : segment.stopNs;
      const field = load.kind === 'files' ? [id, encodeNativeText(segment.uri), encodeNativeText(segment.witness)].join(':') :
        [id, segment.startNs, wireStop].join(':');
      bytes += field.length + 1;
      if (bytes > MAX_LINE) break;
      prepared.push(continuationLoad(host, track.target, segment, load.output, load.kind, load.remaining, load.fileRun,
        load.precisionPolicy, load.minimumGeneration));
      fields.push(field);
    }
    return prepared;
  }
  function refillFilePlan(host, load) {
    const {fileRun, remaining} = load;
    const tail = remaining.at(-1);
    if (!negotiated.gaplessRefill || !fileRun || fileRun.closed || fileRun.work || !autoAllowed || !tail ||
        remaining.length > FILE_REFILL_THRESHOLD || tail.index + 1 >= load.playlist.entries.length) return;

    const context = makeContext();
    const ready = () => host === connection && current?.fileRun === fileRun && activeState(native.state) &&
      remaining.at(-1) === tail && !fileRun.closed && autoAllowed && continuationKind(tail, tail.segment) === 'files';
    const work = (async () => {
      const next = await findContinuations('files', tail, tail.segment, context, MAX_FILE_CONTINUATIONS - remaining.length);
      if (!ready()) return;
      await write(context, async () => {
        if (!ready()) return;
        const fields = [];
        const bytes = Buffer.byteLength([Number.MAX_SAFE_INTEGER, 'append-files', tail.token].join('\t')) + 1;
        const appended = packContinuations(host, load, next, fields, bytes);
        if (!appended.length) {fileRun.closed = true; return;}
        remaining.push(...appended);
        try {
          await request(host, 'append-files', [tail.token, fields.join(',')]);
        } catch (error) {
          const index = remaining.indexOf(appended[0]);
          if (index >= 0) remaining.splice(index, appended.length);
          fileRun.closed = true;
          if (error.code !== 'CONTINUATION_UNSUPPORTED') throw error;
        }
      });
    })();
    fileRun.work = work;
    work.catch(error => {
      if (error.code !== 'STILL_CANCELLED') report({kind: 'gstreamer-continuation-error', code: error.code});
    }).finally(() => {if (fileRun.work === work) fileRun.work = null;}).catch(() => {});
  }
  async function openNative(host, output, target, segment, kind, next, context, pcmPolicy = null, paused = false, openStartNs = segment.startNs) {
    const remaining = [];
    const dsdWire = dsdField(output, segment);
    const effectiveKind = dsdWire ? null : kind;
    const effectiveNext = dsdWire ? [] : next;
    const fileRun = effectiveKind === 'files' ? {closed: false, work: null} : null;
    const precisionPolicy = output.mode === 'wasapi-exclusive' ? audioPreferences.precisionPolicy : null;
    const minimumGeneration = lastSubmission ? BigInt(lastSubmission.generation) + 1n : 1n;
    const load = continuationLoad(host, target, segment, output, effectiveKind, remaining, fileRun, precisionPolicy, minimumGeneration), {token} = load;
    load.pcmPolicy = pcmPolicy;
    const pcmWire = encodePcmPlan(pcmPolicy);
    const pcmField = pcmWire ? 'pcm=' + encodeNativeText(pcmWire) : null;
    const policyField = precisionPolicy && negotiated.precisionPolicy === 1 ? `precision=${precisionPolicy}` : null;
    const {uri, stopNs, witness} = segment;
    const wireStopNs = effectiveKind === 'cue' && effectiveNext.length && sampleContiguous(segment, effectiveNext[0].segment)
      ? effectiveNext[0].segment.startNs : stopNs;
    const args = [token, encodeNativeText(uri), openStartNs, wireStopNs, encodeNativeText(output.id), volume];
    if (witness !== undefined) args.push(encodeNativeText(witness));
    const fields = effectiveKind === 'files' ? ['files'] : [];
    const bytes = Buffer.byteLength([Number.MAX_SAFE_INTEGER, 'open', ...args].join('\t')) + 1 +
      (fields.length ? 1 + fields[0].length : 0) + (pcmField ? 1 + pcmField.length : 0) +
      (dsdWire ? 1 + dsdWire.length : 0) + (paused ? 9 : 0) + (policyField ? 1 + policyField.length : 0);
    remaining.push(...packContinuations(host, load, effectiveNext, fields, bytes));
    if (remaining.length) args.push(fields.join(','));
    if (pcmField) args.push(pcmField);
    if (dsdWire) args.push(dsdWire);
    if (paused) args.push('paused=1');
    if (policyField) args.push(policyField);
    const attempt = {load, pendingEvent: null};
    opening = attempt; spectrumBlocked = true; clearFrame();
    try {
      await request(host, 'open', args, row => {
        if (!row.ok) return acknowledgeError(row, host, 'open-error');
        const observed = decodeState(row, negotiated);
        const endedDsd = dsdWire && observed.state === 'stopped' && observed.released && observed.dsdTransport?.eos;
        if (observed.token !== token || (!endedDsd && observed.state !== (paused ? 'paused' : 'playing')) || observed.epoch < 1)
          throw protocolError();
        checkAppliedVolume(observed, volume);
        applyNative(observed, host, 'open');
        if (!checkStillCurrent(context)) return;
        commitLoad(load); opening = null; autoAllowed = true;
        setError(null); spectrumBlocked = false;
        if (attempt.pendingEvent) receiveEvent(host, attempt.pendingEvent);
      });
      if (!checkStillCurrent(context)) {
        // The physical occurrence can advance even before a cancelled open's compensating stop.
        if (native.token === attempt.load.token && !native.released) await stopNative(host);
        throw cancelled();
      }
      publish(); return snapshot();
    } finally {if (opening === attempt) opening = null; spectrumBlocked = false;}
  }
  async function start(target, context, guard = () => true) {
    context.check();
    const segment = await resolveSegment(target.entry.track);
    context.check();
    // Native open resolves the system default sink itself. Explicit endpoints
    // still need a fresh availability check before replacing existing playback.
    await initialize({refreshOutputs: selection?.mode !== 'default'}); context.check();
    const host = connection;
    const resolvedOutput = selectedDevice();
    const pcmPolicy = resolvedOutput ? await planPcm(segment, target, resolvedOutput, context) : null;
    context.check();
    const kind = pcmPolicy?.active || pcmPolicy?.errorCode ? null : continuationKind(target, segment);
    // The future decoded rate is not yet known. With a fixed rule or loudness
    // preference, open each independent file; adjacent CUE has the same source.
    const settings = audioPreferences.pcm;
    const unverifiedNextFile = kind === 'files' && (settings.loudness.mode !== 'off' ||
      settings.rateRules.some(rule => rule.deviceId === resolvedOutput?.id && rule.mode === 'fixed'));
    const next = unverifiedNextFile ? [] : await findContinuations(kind, target, segment, context);
    if (context.waitForVolume) await context.waitForVolume();
    return write(context, async () => {
      if (!guard() || (target.queued && queue[0] !== target.entry)) return null;
      if (status !== 'ready' || host !== connection) throw errorWith('STILL_GSTREAMER_UNAVAILABLE', '本地 GStreamer 播放进程不可用。');
      if (uncertain()) throw errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '上次播放的音频输出仍待核验。');
      const output = selectedDevice();
      if (!output) throw preferenceError || errorWith('STILL_OUTPUT_DISCONNECTED', '已选音频设备不可用。');
      if (resolvedOutput?.id !== output.id) throw errorWith('PCM_DEVICE_CHANGED', '输出设备已改变，请重新播放。');
      if (pcmPolicy?.errorCode) {
        const error = errorWith(pcmPolicy.errorCode, '所选设备无法使用此采样率配置。');
        setError(error); publish(); throw error;
      }
      const planned = kind && continuationKind(target, segment) === kind ? next : [];
      try {
        try {return await openNative(host, output, target, segment, kind, planned, context, pcmPolicy);}
        catch (error) {
          context.check();
          if (!planned.length || error.code !== 'CONTINUATION_UNSUPPORTED' || error.released !== true) throw error;
          if (!guard()) return null;
          return await openNative(host, output, target, segment, null, [], context, pcmPolicy);
        }
      } catch (error) {
        if (error.code !== 'STILL_CANCELLED' && checkStillCurrent(context)) {setError(error); publish();}
        throw error;
      }
    });
  }
  async function advance(direction, context, natural = false) {
    let target;
    while ((target = neighbor(direction, natural))) {
      const unchanged = () => neighbor(direction, natural)?.entry === target.entry;
      try {
        const result = await start(target, context, unchanged);
        if (result) return result;
      } catch (error) {context.check(); if (unchanged() || error.code === 'STILL_CANCELLED') throw error;}
      context.check();
    }
    return snapshot();
  }
  function kickAuto() {
    if (!autoAllowed || !ended || explicit || autoTask || closed) return;
    const anchor = ended, context = makeContext();
    const work = Promise.resolve().then(() => {context.check(); return advance(1, context, true);}).then(() => {
      if (checkStillCurrent(context) && ended === anchor) ended = null;
    }, error => {
      if (checkStillCurrent(context) && error.code !== 'STILL_CANCELLED') {if (ended === anchor) ended = null; setError(error); publish();}
    });
    autoTask = work;
    work.finally(() => {if (autoTask === work) autoTask = null; kickAuto();}).catch(() => {});
  }

  function storeSpectrum(event) {
    const {sequence, sampleRate, channels, bands, capturedAtUnixMs} = event;
    if (spectrumBlocked || native.state !== 'playing' || event.epoch !== native.epoch || !integer(sequence, lastSequence + 1) ||
        !integer(sampleRate, 8000, 768000) || !integer(channels, 1, 32) || !Array.isArray(bands) || bands.length !== 48 ||
        bands.some(db => db !== null && (!Number.isFinite(db) || db < -100 || db > 60))) return;
    if (!Number.isFinite(capturedAtUnixMs) || capturedAtUnixMs < invalidatedAt) return;
    const offset = wallClock() - capturedAtUnixMs, receivedAt = monotonicClock();
    if (!Number.isFinite(offset) || offset < 0 || offset > MAX_SPECTRUM_AGE || !Number.isFinite(receivedAt)) return;
    lastSequence = sequence;
    frame = {sequence, sampleRate, channels, bands, receivedAt, offset};
  }
  function receiveTransition(host, event) {
    const {previousToken, token, epoch, positionNs, durationNs} = event;
    if (!supportsContinuations() || !integer(previousToken, 1) || !integer(token, previousToken + 1, tokenCounter) ||
        !integer(epoch, 1) || !integer(positionNs) || !integer(durationNs, -1)) throw protocolError();
    if (token <= native.token || (native.state === 'stopped' && previousToken <= native.token && epoch <= native.epoch)) return;
    const committed = current?.token === previousToken;
    const load = committed ? current : opening?.load;
    const next = load?.remaining[0];
    if (previousToken !== native.token || load?.token !== previousToken || next?.token !== token ||
        !activeState(native.state) || epoch <= native.epoch || (load.kind === 'cue' && positionNs !== next.segment.startNs) ||
        (durationNs >= 0 && durationNs < positionNs)) throw protocolError();
    load.remaining.shift();
    if (committed) commitLoad(next);
    else opening.load = next;
    applyNative({...native, token, epoch, positionNs, durationNs, signalPath: null, submittedSignalPath: null}, host, 'transition');
    if (committed) {publish(); refillFilePlan(host, next);}
  }
  function receiveEvent(host, event) {
    if (host !== connection || closed) return;
    if (event.event === 'transition') {receiveTransition(host, event); return;}
    if (!integer(event.token, 1) || !integer(event.epoch, 1)) return;
    if (event.token === opening?.load.token && current?.token !== event.token) {
      if (event.event !== 'spectrum' && (!opening.pendingEvent || event.epoch > opening.pendingEvent.epoch)) opening.pendingEvent = event;
      return;
    }
    if (event.token !== current?.token || event.token !== native.token) return;
    if (event.event === 'spectrum') {storeSpectrum(event); return;}
    if (event.epoch < native.epoch || (event.epoch === native.epoch && native.state !== 'stopped') || current.eventEpoch === event.epoch || typeof event.released !== 'boolean' ||
        (event.event === 'end' && !event.released) || (event.event === 'error' &&
          (typeof event.code !== 'string' || !/^[A-Z0-9_:-]{1,64}$/i.test(event.code) || typeof event.message !== 'string' || event.message.length > 8192))) return;
    const duration = current.segment.stopNs >= 0 ? current.segment.stopNs : native.durationNs;
    current.eventEpoch = event.epoch;
    applyNative({...native, epoch: event.epoch, state: 'stopped', released: event.released, signalPath: null, submittedSignalPath: null,
      pcmProcessing: null, dsdTransport: negotiated.dsdTransport === 1 ? decodeDsd(event.dsdTransport, event.token, event.epoch) : null,
      positionNs: event.event === 'end' && duration >= 0 ? duration : native.positionNs}, host, event.event);
    if (event.event === 'error') {
      const error = errorWith(event.code, event.message, {released: event.released});
      disableAuto();
      if (!event.released) {host.fault(error); return;}
      setError(error);
    }
    else if (autoAllowed) {ended = current; kickAuto();}
    publish();
  }

  async function stopNative(host, command = 'stop') {
    native = {...native, submittedSignalPath: null};
    await request(host, command, [], row => {
      if (!row.ok) return acknowledgeError(row, host, `${command}-error`);
      const observed = decodeState(row, negotiated);
      if (observed.state !== 'stopped' || !observed.released) throw protocolError();
      applyNative(observed, host, command);
    });
    return {released: true, evidence: {...releaseEvidence}};
  }
  async function proveReleased() {
    const host = connection;
    if (!host || host.exitEvidence()) return {released: true, evidence: {...(host?.exitEvidence() || releaseEvidence)}};
    if (host.failure()) return {released: true, evidence: await host.waitForExit(exitTimeoutMs)};
    try {return await stopNative(host);}
    catch (error) {
      // A stopped state without the affirmative NULL acknowledgement does
      // not transfer ownership. Confirm OS exit when native teardown failed.
      host.fault(error);
      return {released: true, evidence: await host.waitForExit(exitTimeoutMs)};
    }
  }
  async function retire(host) {
    if (host.exitEvidence()) return host.exitEvidence();
    if (!host.failure()) {
      host.expectExit();
      try {await stopNative(host, 'quit');}
      catch (error) {host.fault(error);}
    }
    try {return await host.waitForExit(exitTimeoutMs);}
    catch (error) {
      if (host.failure()) throw error;
      host.requestTermination();
      return host.waitForExit(exitTimeoutMs);
    }
  }
  async function controlNative(name, args, context, expectedState) {
    const host = connection;
    if (status !== 'ready' || !host) throw errorWith('STILL_GSTREAMER_UNAVAILABLE', '本地 GStreamer 播放进程不可用。');
    spectrumBlocked = true; clearFrame();
    if (name !== 'volume') native = {...native, submittedSignalPath: null};
    try {
      await request(host, name, args, row => {
        if (!row.ok) {
          if (name === 'seek' && supportsContinuations() && row.code === 'STALE_PLAYBACK' && !row.released) return;
          return acknowledgeError(row, host, `${name}-error`);
        }
        const observed = decodeState(row, negotiated);
        const endedDsd = observed.state === 'stopped' && observed.released && observed.dsdTransport?.eos;
        if (observed.token !== native.token || (!endedDsd && expectedState && observed.state !== expectedState)) throw protocolError();
        if (name === 'volume') checkAppliedVolume(observed, args[0]);
        applyNative(observed, host, name);
        if (name === 'seek' && current?.fileRun) {
          current.fileRun.closed = true;
          current.remaining.length = 0;
        }
        setError(null);
      }).catch(error => {
        if (name === 'seek' && supportsContinuations() && error.code === 'STALE_PLAYBACK' && error.released === false) throw CONTEXT_CHANGED();
        throw error;
      });
      // The acknowledged gain belongs to the stream even if a newer intent supersedes the caller.
      if (name === 'volume') await rememberVolume(args[0]);
      context.check(); publish(); return snapshot();
    } finally {spectrumBlocked = false;}
  }
  async function clearContinuations(context) {
    let forceToken;
    while (hasContinuations()) {
      context?.check();
      const host = connection, load = current, {token} = load, force = forceToken === token;
      const expectedState = native.state;
      if (force) {
        invalidatedAt = wallClock(); spectrumBlocked = true; clearFrame();
        native = {...native, submittedSignalPath: null};
      }
      try {
        await request(host, 'clear-next', force ? [token, 'force'] : [token], row => {
          if (!row.ok && row.code === 'CONTINUATION_TOO_LATE') {
            if (row.released || row.token !== native.token || !integer(row.token, token, tokenCounter) ||
                !integer(row.epoch, native.epoch) || !integer(row.positionNs, -1)) throw protocolError();
            return;
          }
          if (!row.ok) return acknowledgeError(row, host, 'clear-next-error');
          const observed = decodeState(row, negotiated);
          if (observed.token !== token || current !== load || (activeState(observed.state) && observed.state !== expectedState)) throw protocolError();
          applyNative(observed, host, 'clear-next');
          if (load.fileRun) load.fileRun.closed = true;
          load.remaining.length = 0;
        });
      } catch (error) {
        if (error.code === 'NO_PLAYBACK' && error.released === true) return;
        if (error.code !== 'CONTINUATION_TOO_LATE' || (force && current === load)) throw error;
        forceToken = token;
      } finally {if (force) spectrumBlocked = false;}
    }
  }
  async function changePlayback(method, context) {
    const result = await write(context, () => {
      if (native.state === 'stopped') {
        if (method === 'resume') throw CONTEXT_CHANGED();
        return method === 'toggle' ? null : snapshot();
      }
      const name = method === 'toggle' ? (native.state === 'playing' ? 'pause' : 'resume') : method;
      const expected = name === 'pause' ? 'paused' : 'playing';
      return native.state === expected ? snapshot() : controlNative(name, [], context, expected);
    });
    if (result) return result;
    if (!current) throw CONTEXT_CHANGED();
    return start({entry: current.entry, playlist: current.playlist, index: current.index}, context);
  }
  function queueSnapshot() {
    return {items: queue.map(({track}, index) => ({...track, index})), source: 'GStreamer',
      selectionToken: `local-queue:${digest([queueRevision, queue.map(entry => entry.id)])}`};
  }
  function contextSnapshot({signal, maxItems = 500} = {}) {
    if (status !== 'ready' || signal?.aborted) return {status: 'unavailable', reason: 'backend-unavailable'};
    if (!current || !activeState(native.state) || current.token !== native.token) return {status: 'unavailable', reason: 'no-active-playlist'};
    if (!integer(maxItems, 1, 500)) throw new Error('播放列表范围无效。');
    const list = current.playlist, entries = list?.entries || [current.entry], currentIndex = current.index ?? 0;
    const id = list?.id || `gstreamer-queue-${current.entry.id}`, total = entries.length, partial = total > maxItems;
    const offset = partial ? Math.max(0, Math.min(currentIndex - Math.floor(maxItems / 2), total - maxItems)) : 0;
    const selectable = !partial && !!list && capabilities().playback;
    return {status: 'ready', playlist: {id, name: list?.name || '待播队列'}, currentIndex,
      playbackOccurrence: current.proof, items: entries.slice(offset, offset + maxItems).map(({track}, index) => ({...track, playlistId: id, itemIndex: offset + index})),
      ...(partial ? {offset, total} : selectable ? {selectionToken: `local-select:${digest([id, current.proof])}`} : {}),
      capabilities: {select: selectable}, predictNeighbors: !partial && !!list && !queue.length && order < 2};
  }
  function readSpectrum({player, generation} = {}) {
    const source = 'local';
    const trackId = player?.currentTrackId ?? player?.currentTrack?.id;
    const base = {source, trackId: typeof trackId === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(trackId) ? trackId : null,
      generation: integer(generation) ? generation : null};
    const empty = (reason, status = 'unavailable') => emptySpectrum({...base, reason, status});
    if (!player || player.generation !== generation || !integer(generation)) return emptySpectrum({source, generation: base.generation, reason: 'cached-generation-mismatch'});
    if (closed || status !== 'ready' || player.source !== 'local' || player.available !== true || player.simulatedUIFixture === true) return empty('playback-unavailable');
    if (player.state !== 'playing' || native.state !== 'playing') {
      const state = player.state === 'paused' || native.state === 'paused' ? 'paused' : 'stopped';
      return empty(state, state);
    }
    if (!current || player.currentTrack?.path !== current.entry.track.path || player.currentTrack?.subsong !== current.entry.track.subsong ||
        player.playbackOccurrence !== current.proof || native.token !== current.token) return empty('track-mismatch');
    if (!frame || spectrumBlocked) return empty('no-pcm');
    const elapsed = monotonicClock() - frame.receivedAt, ageMs = elapsed + frame.offset;
    if (!Number.isFinite(ageMs) || elapsed < 0 || ageMs > MAX_SPECTRUM_AGE) return empty('stale-frame');
    const upper = Math.min(20000, frame.sampleRate / 2), step = upper / 20;
    return {...emptySpectrum(base), status: 'running', available: true, reason: null, analyzedSampleRate: frame.sampleRate,
      channels: frame.channels, streamId: digest([connection.sessionId, native.token, native.epoch, generation]), sequence: frame.sequence, ageMs,
      bands: frame.bands.map((dbfs, index) => ({lowHz: 20 * step ** (index / 48), highHz: 20 * step ** ((index + 1) / 48),
        dbfs: dbfs ?? -100, hasBins: dbfs !== null}))};
  }

  return {
    initialize, retry: () => initialize({reconnect: true}), getInfo, capabilities, getState, cancelPending, readSpectrum,
    play(input, external) {return act(external, async context => {
      const tracks = locationsFrom(input), index = input?.startIndex ?? 0;
      if (!integer(index, 0, tracks.length - 1)) throw new Error('播放起始位置无效。');
      return start(targetFor(await makePlaylist(tracks, input?.playlistName, context), index), context);
    });},
    toggle: external => act(external, context => changePlayback('toggle', context), true),
    pause: external => act(external, context => changePlayback('pause', context), true),
    resume: external => act(external, context => changePlayback('resume', context), true),
    stop: external => act(external, context => write(context, async () => {await proveReleased(); context.check(); publish(); return snapshot();})),
    releaseOutput: external => act(external, context => write(context, async () => {
      const release = await proveReleased(); context.check(); return release;
    })),
    next: external => act(external, context => advance(1, context), true),
    previous: external => act(external, context => advance(-1, context), true),
    seek(target, external) {return act(external, context => write(context, async () => {
      const {position, playbackOccurrence} = typeof target === 'number' ? {position: target} : (target || {});
      if (!current || !activeState(native.state) || (playbackOccurrence !== undefined && playbackOccurrence !== current.proof)) throw CONTEXT_CHANGED();
      const {duration} = timeline(), {segment} = current;
      const physical = segment.startNs + Math.round(position * NS);
      if (!Number.isFinite(position) || position < 0 || !integer(physical) || (duration > 0 && position > duration)) throw new Error('播放位置无效。');
      const end = Math.min(segment.stopNs < 0 ? Infinity : segment.stopNs, native.durationNs <= 0 ? Infinity : native.durationNs);
      const positionNs = Math.min(physical, end - 1);
      if (current.pcmPolicy?.active) {
        const load = current, paused = native.state === 'paused';
        const reopenTarget = {...load, queued: false};
        await openNative(connection, load.output, reopenTarget, segment, null, [], context, load.pcmPolicy, paused, positionNs);
        return snapshot();
      }
      return controlNative('seek', supportsContinuations() ? [positionNs, current.token] : [positionNs], context, native.state);
    }), true);},
    setVolume(value, external) {return act(external, context => write(context, async () => {
      if (!validVolume(value)) throw new Error('音量无效。');
      if (activeState(native.state)) return controlNative('volume', [value], context);
      await rememberVolume(value);
      context.check(); publish(); return snapshot();
    }), true, {volumeOnly: true});},
    setOrder(id, external) {return act(external, context => {
      if (!integer(id, 0, orders.length - 1)) throw new Error('播放顺序无效。');
      const commit = () => {
        context.check();
        if (order !== id) {order = id; refreshShuffle();}
        publish(); return snapshot();
      };
      if (order !== id && id >= 2 && hasContinuations()) return write(context, async () => {await clearContinuations(context); return commit();});
      return commit();
    }, true);},
    playbackContext: contextSnapshot,
    selectPlaybackContext({selectionToken, index} = {}, external) {return act(external, context => {
      const matches = () => contextSnapshot().selectionToken === selectionToken && typeof selectionToken === 'string';
      if (!matches() || !integer(index, 0, playlist.entries.length - 1)) throw CONTEXT_CHANGED();
      return start(targetFor(playlist, index), context, matches).then(result => {if (!result) throw CONTEXT_CHANGED(); return result;});
    }, true);},
    queueList: queueSnapshot,
    queueAdd(input) {
      if (closed) throw cancelled();
      const tracks = locationsFrom(input).map(playbackTrack);
      const append = () => {
        if (closed) throw cancelled();
        queue = [...queue, ...tracks.map(track => ({id: ++entryCounter, track}))]; queueRevision++;
        return queueSnapshot();
      };
      if (!supportsContinuations()) return append();
      return write(null, async () => {await clearContinuations(); return append();});
    },
    async queueRemove(index, selectionToken) {
      while (inFlight) await inFlight.catch(() => {});
      if (closed) throw cancelled();
      if (selectionToken !== queueSnapshot().selectionToken) throw QUEUE_CHANGED();
      if (!integer(index, 0, queue.length - 1)) throw new Error('队列索引无效。');
      queue.splice(index, 1); queueRevision++; return queueSnapshot();
    },
    async queueClear() {
      while (inFlight) await inFlight.catch(() => {});
      if (closed) throw cancelled();
      if (queue.length) {queue = []; queueRevision++;}
      return queueSnapshot();
    },
    async previewRoute() {
      await initialize({refreshOutputs: true});
      const output = selectedDevice();
      if (output?.mode !== 'wasapi-exclusive' || negotiated.hifiAnalysis !== 1 ||
          negotiated.precisionPolicy !== 1 || negotiated.submittedSignalPath !== 1)
        return null;
      return {...output, version, volume};
    },
    async outputs() {await initialize({refreshOutputs: true}); return outputSnapshot();},
    setAudioPreferences({rateRule, loudness, dsdMode} = {}) {return act(undefined, async context => {
      await initialize(); context.check();
      return write(context, async () => {
        let pcm;
        if (rateRule !== undefined || loudness !== undefined) {
          const output = selectedDevice();
          if (negotiated.pcmProcessing !== 1 || output?.mode !== 'wasapi-exclusive')
            throw errorWith('PCM_ROUTE_UNSUPPORTED', '当前输出不支持独占 PCM 转换配置。');
          const existing = audioPreferences.pcm;
          if (rateRule) {
            if (rateRule.deviceId !== output.id) throw errorWith('PCM_DEVICE_CHANGED', '所选设备已改变，请刷新音频设置。');
            const remaining = existing.rateRules.filter(rule =>
              rule.deviceId !== rateRule.deviceId || rule.sourceRate !== rateRule.sourceRate);
            if (rateRule.mode !== 'follow') remaining.push(rateRule);
            // Validate a follow/removal request even though it is represented by no saved rule.
            normalizePcmPreferences({...existing, rateRules: [rateRule]});
            existing.rateRules = remaining;
          }
          pcm = normalizePcmPreferences({...existing, loudness: loudness ?? existing.loudness});
        }
        if (dsdMode !== undefined && (negotiated.dsdTransport !== 1 ||
            (dsdMode !== 'off' && !audioPreferences.dsdModes(selectedDevice()?.id).includes(dsdMode))))
          throw errorWith('DSD_ROUTE_UNVERIFIED', '当前输出没有已核验的所选 DSD 路线。');
        disableAuto();
        if (!releaseEvidence) {await proveReleased(); context.check();}
        if (pcm !== undefined) await audioPreferences.setPcm(pcm, context.check);
        if (dsdMode !== undefined) await audioPreferences.setDsdMode(dsdMode, selectedDevice()?.id, context.check);
        publish(); return outputSnapshot();
      });
    });},
    setPrecisionPolicy(value) {return act(undefined, async context => {
      if (!validPrecisionPolicy(value)) throw errorWith('STILL_PRECISION_POLICY_INVALID', 'WASAPI 有效位策略无效。');
      await initialize(); context.check();
      return write(context, async () => {
        if (negotiated.precisionPolicy !== 1) throw errorWith('STILL_PRECISION_POLICY_UNAVAILABLE', '当前本地内核不支持设置 WASAPI 有效位策略。');
        if (value !== audioPreferences.precisionPolicy) {
          if (activeState(native.state) && current?.output.mode === 'wasapi-exclusive') {
            disableAuto();
            await proveReleased(); context.check();
          }
          await audioPreferences.setPrecisionPolicy(value, () => context.check());
        }
        publish(); return outputSnapshot();
      });
    }, true);},
    selectOutput(id) {return act(undefined, async context => {
      if (!validOutputId(id)) throw errorWith('STILL_OUTPUT_SELECTION_INVALID', '输出标识无效。');
      await initialize({refreshOutputs: true}); context.check();
      const host = connection;
      return write(context, async () => {
        const output = availableOutputs.find(item => item.id === id);
        if (!output || host !== connection || status !== 'ready') throw errorWith('STILL_OUTPUT_DISCONNECTED', '所选音频设备当前不可用。');
        if (selection?.id !== id) {
          disableAuto();
          if (!releaseEvidence) {await proveReleased(); context.check();}
        }
        await rememberSelection(output, context);
        setError(null); context.check(); publish(); return outputSnapshot();
      });
    }, true);},
    async audioDetails() {
      await getState();
      const state = snapshot(), outputs = outputSnapshot();
      const hardware = (negotiated.submittedSignalPath === 1 ? state.submittedSignalPath : state.signalPath)?.hardware;
      return {available: state.available, backendReachable: state.backendReachable, selection: outputs.selected,
        configured: selectedDevice(), active: outputs.active, outputConnection: outputs.outputConnection,
        source: state.currentTrack, signalPath: state.signalPath, submittedSignalPath: state.submittedSignalPath,
        pcmProcessing: state.pcmProcessing, pcmPolicy: state.pcmPolicy, dsdTransport: state.dsdTransport,
        position: state.position, duration: state.duration, state: state.state, released: !!releaseEvidence,
        releaseEvidence: releaseEvidence && {...releaseEvidence}, capabilities: capabilities(), actualDacRate: null,
        measured: {exclusive: null, sampleRate: hardware?.sampleRate ?? null, bitsPerSample: hardware?.bitsPerSample ?? null, channels: hardware?.channels ?? null},
        unknowns: ['DAC 实际接收的采样率、位深与声道数未独立测量。'], error: state.error};
    },
    close() {
      if (closing) return closing;
      closed = true; status = 'closed'; const barrier = cancelPending();
      closing = (async () => {
        await barrier; await initialization?.catch(() => {});
        const evidence = connection ? await retire(connection) : releaseEvidence;
        return {released: true, evidence: {...evidence}};
      })();
      const attempt = closing;
      attempt.catch(() => {if (closing === attempt) closing = null;});
      return closing;
    }
  };
}


const previewProblem = () => errorWith('ABX_PREVIEW_FAILED', '盲听预览未确认按已验证的路线运行。');
const releaseProblem = () => errorWith('ABX_RELEASE_UNVERIFIED', '盲听预览的设备释放尚未确认。');
const abxDigest = bytes => createHash('sha256').update(bytes).digest('hex');
const frameAt = (ns, rate) => Number((BigInt(ns) * BigInt(rate) + 500000000n) / 1000000000n);
const timeAt = (frame, rate) => Number((BigInt(frame) * 1000000000n + BigInt(rate) / 2n) / BigInt(rate));

function privateEnvironment(runtime) {
  return {...runtime, GST_DEBUG: '0', GST_DEBUG_FILE: undefined, GST_TRACERS: undefined,
    STILL_WASAPI_DIAGNOSTIC: undefined, STILL_WASAPI_CAPTURE_ENDPOINT: undefined,
    STILL_WASAPI_CAPTURE_DIR: undefined, STILL_WASAPI_FORCE_PUSH: undefined};
}

async function writePreviewWave({executable, environment, source, row, outputPath, rate, channels, gain, signal}) {
  const {frames} = row.measurement;
  const maxBytes = 128 * 1024 * 1024;
  const expectedSamples = frames * channels;
  const expectedWidth = row.measurement.resampled || row.source.sampleType === 'float' ? 8 : 4;
  const expectedPcmBytes = expectedSamples * expectedWidth;
  const dataBytes = expectedSamples * 3;
  const padded = dataBytes % 2;
  const totalWavBytes = 44 + dataBytes + padded;
  if (signal.aborted || !Number.isSafeInteger(expectedPcmBytes) || expectedPcmBytes <= 0 ||
      expectedPcmBytes > maxBytes || !Number.isSafeInteger(totalWavBytes) || totalWavBytes > 0xffffffff) {
    throw previewProblem();
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(totalWavBytes - 8, 4);
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * channels * 3, 28);
  header.writeUInt16LE(channels * 3, 32); header.writeUInt16LE(24, 34);
  header.write('data', 36); header.writeUInt32LE(dataBytes, 40);

  const handle = await fs.open(outputPath, 'wx', 0o600);
  const env = childEnvironment(environment);
  const processHandle = spawn(executable, ['--hifi-scan-v1'], {env, windowsHide: true, shell: false,
    stdio: ['pipe', 'pipe', 'ignore']});
  let failed = false, killTimer = null;
  const stop = () => {
    failed = true;
    try { processHandle.kill(); } catch {}
    if (process.platform !== 'win32' && !killTimer) {
      killTimer = setTimeout(() => { try { processHandle.kill('SIGKILL'); } catch {} }, 1500);
      killTimer.unref?.();
    }
    try { processHandle.stdout.destroy(); } catch {}
  };
  const exited = new Promise(resolve => {
    processHandle.once('error', () => { failed = true; resolve(-1); });
    processHandle.once('close', code => resolve(code ?? -1));
  });
  const timeout = setTimeout(stop, 20000);
  signal.addEventListener('abort', stop, {once: true});
  processHandle.stdin.on('error', stop);
  try {
    await handle.write(header, 0, 44);
    if (signal.aborted) { stop(); throw previewProblem(); }
    processHandle.stdin.end([pathToFileURL(source.path).href, source.witness, source.startNs, source.stopNs,
      row.measurement.resampled ? rate : 0].join('\t') + '\n');

    const hash = createHash('sha256');
    let headerBuf = Buffer.alloc(0);
    let width = 0;
    let remainder = Buffer.alloc(0);
    let pcmBytesSeen = 0;
    let peak = 0;

    const consumePcm = async part => {
      if (!part.length) return;
      pcmBytesSeen += part.length;
      if (pcmBytesSeen > expectedPcmBytes) throw previewProblem();
      hash.update(part);
      const data = remainder.length ? Buffer.concat([remainder, part]) : part;
      const sampleCount = Math.floor(data.length / width);
      const consumed = sampleCount * width;
      remainder = consumed < data.length ? Buffer.from(data.subarray(consumed)) : Buffer.alloc(0);
      if (!sampleCount) return;
      const out = Buffer.allocUnsafe(sampleCount * 3);
      for (let i = 0, outOffset = 0; i < consumed; i += width, outOffset += 3) {
        const val = width === 4 ? data.readInt32LE(i) / 2147483648 : data.readDoubleLE(i);
        const scaled = Math.round(val * gain * 8388608);
        if (!Number.isSafeInteger(scaled) || scaled < -8388608 || scaled > 8388607) throw previewProblem();
        out.writeIntLE(scaled, outOffset, 3);
        peak = Math.max(peak, Math.abs(scaled) / 8388608);
      }
      await handle.write(out, 0, out.length);
    };

    for await (const chunk of processHandle.stdout) {
      if (failed || signal.aborted) throw previewProblem();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!width) {
        headerBuf = headerBuf.length ? Buffer.concat([headerBuf, buf]) : buf;
        const newline = headerBuf.indexOf(10);
        if (newline < 0) {
          if (headerBuf.length > 16384) throw previewProblem();
          continue;
        }
        if (newline < 1 || newline > 16384) throw previewProblem();
        const meta = JSON.parse(headerBuf.toString('utf8', 0, newline));
        width = meta.streamFormat === 'S32LE' ? 4 : meta.streamFormat === 'F64LE' ? 8 : 0;
        if (!width || width !== expectedWidth || meta.streamRate !== rate ||
            meta.gstreamer !== row.measurement.gstreamer ||
            JSON.stringify(meta.source.layout) !== JSON.stringify(row.source.layout)) {
          throw previewProblem();
        }
        const tail = headerBuf.subarray(newline + 1);
        headerBuf = Buffer.alloc(0);
        await consumePcm(tail);
      } else {
        await consumePcm(buf);
      }
    }

    const exit = await exited;
    if (exit !== 0 || failed || signal.aborted || !width ||
        pcmBytesSeen !== expectedPcmBytes || remainder.length !== 0 ||
        hash.digest('hex') !== row.measuredPcmSha256) {
      throw previewProblem();
    }
    if (padded) await handle.write(Buffer.alloc(1), 0, 1);
    return {peak};
  } catch (error) {
    stop();
    await exited;
    throw error?.code === 'ABX_PREVIEW_FAILED' ? error : previewProblem();
  } finally {
    clearTimeout(timeout);
    if (killTimer) clearTimeout(killTimer);
    signal.removeEventListener('abort', stop);
    await handle.close().catch(() => {});
  }
}

const ABX_MIN_DURATION_SECONDS = 0.2;
const ABX_MAX_DURATION_SECONDS = 10;

function createGStreamerAbxPreview({dataDir, executable, runtimeEnvironment, readRoute, reserveOutput,
  peakLimitDbfs = -12, previewSpawn, offlineTest = false, chooseX, onPreviewProof} = {}) {
  const environment = privateEnvironment(runtimeEnvironment);
  const privateAnalysis = createHifiAnalysis({executable, runtimeEnvironment: environment});
  const reader = createMediaFileReader();
  let activeLease;
  const serialize = async (lease, work) => {
    const task = lease.tail.then(work);
    lease.tail = task.catch(() => {});
    return task;
  };
  const checkedRoute = async route => {
    const current = await readRoute();
    if (!current?.id || current.id !== route.id || current.volume !== route.volume || current.version !== route.version)
      throw previewProblem();
  };

  async function analyzePair({a, b, range, signal}) {
    const route = await readRoute();
    if (!route || route.mode !== 'wasapi-exclusive' || !validVolume(route.volume) || route.volume <= 0) throw previewProblem();
    const ar = await privateAnalysis.analyze(a, {signal}), br = await privateAnalysis.analyze(b, {signal});
    const rate = ar.source.rate;
    const layout = JSON.stringify(ar.source.layout);
    if (rate !== br.source.rate || layout !== JSON.stringify(br.source.layout) ||
        ![1, 2].includes(ar.source.channels) || range.endFrame - range.startFrame < Math.ceil(rate * ABX_MIN_DURATION_SECONDS) ||
        range.endFrame - range.startFrame > rate * ABX_MAX_DURATION_SECONDS) throw previewProblem();
    const sourceClip = (source, row) => {
      if (range.endFrame > row.range.frames) throw previewProblem();
      const first = row.range.startFrame + range.startFrame, last = row.range.startFrame + range.endFrame;
      return {...source, startNs: timeAt(first, rate), stopNs: timeAt(last, rate)};
    };
    const clipA = sourceClip(a, ar), clipB = sourceClip(b, br);
    const comparison = await privateAnalysis.compare(clipA, clipB, {signal, alignmentMode: 'abx'});
    if (!['equal', 'different'].includes(comparison.status) || comparison.offsetFrames !== 0 ||
        comparison.alignment.unmatchedA !== 0 || comparison.alignment.unmatchedB !== 0) throw previewProblem();
    const select = (source, row) => ({source: {source, row, route}, sampleRate: row.source.rate, channels: row.source.channels,
      channelLayout: layout, range, frameCount: row.range.frames, measurement: row.measurement,
      truePeakDbtp: row.truePeakDbtp ?? -Infinity, integratedLufs: row.integratedLufs});
    const left = await privateAnalysis.analyze(clipA, {signal}), right = await privateAnalysis.analyze(clipB, {signal});
    if (left.measurement.frames !== right.measurement.frames ||
        left.range.startFrame !== frameAt(clipA.startNs, rate) || right.range.startFrame !== frameAt(clipB.startNs, rate))
      throw previewProblem();
    const routeKey = abxDigest(JSON.stringify([route.id, route.volume, route.version, rate, layout, 24]));
    return {alignment: 'aligned', offsetFrames: 0, routeKey, previewFrameCount: left.measurement.frames,
      a: select(clipA, left), b: select(clipB, right)};
  }

  async function preparePair({a, b, routeKey, previewFrameCount, gainDb, signal}) {
    const directory = await fs.mkdtemp(path.join(dataDir, 'gstreamer-preview-'));
    const files = [path.join(directory, randomUUID() + '.wav'), path.join(directory, randomUUID() + '.wav')];
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      for (const file of files) await fs.unlink(file).catch(error => {if (error.code !== 'ENOENT') throw error;});
      await fs.rmdir(directory).catch(error => {if (error.code !== 'ENOENT') throw error;});
      disposed = true;
    };
    try {
      const clips = [];
      for (const [index, clip] of [a, b].entries()) {
        const {source, row, route} = clip.source;
        const gain = route.volume * 10 ** ((gainDb[index === 0 ? 'a' : 'b'] - 0.25) / 20);
        if (!validVolume(gain)) throw previewProblem();
        const packed = await writePreviewWave({executable, environment, source, row, outputPath: files[index],
          rate: clip.sampleRate, channels: clip.channels, gain, signal});
        const inspected = await reader.inspect(files[index]);
        const asset = Object.freeze({path: inspected.path, witness: inspected.identity, rate: clip.sampleRate,
          channels: clip.channels, route, routeKey, frames: previewFrameCount});
        const playbackWave = await privateAnalysis.analyze(asset, {signal});
        const peak = Math.max(packed.peak > 0 ? 20 * Math.log10(packed.peak) : -Infinity,
          playbackWave.truePeakDbtp ?? -Infinity);
        if (playbackWave.range.frames !== previewFrameCount || playbackWave.source.validBits !== 24 ||
            playbackWave.source.rate !== asset.rate || peak > peakLimitDbfs) throw previewProblem();
        clips.push({asset, routeKey, peakDbfs: peak, frameCount: previewFrameCount});
      }
      await checkedRoute(a.source.route);
      if (signal.aborted) throw previewProblem();
      return {a: clips[0], b: clips[1], dispose};
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  function inspectPreviewState(row) {
    if (!(row.ok && integer(row.token, 1) && integer(row.epoch, 1) &&
        ['playing', 'paused', 'stopped'].includes(row.state) && typeof row.released === 'boolean')) throw previewProblem();
    return row;
  }

  async function proveClipReleased(lease, quit = false) {
    const {host, operation} = lease;
    if (!host) return;
    const previouslyEnded = operation?.ended;
    if (!host.exitEvidence() && !host.failure()) {
      if (quit) host.expectExit();
      try {
        const row = inspectPreviewState(await host.request(quit ? 'quit' : 'stop', [], {timeoutMs: 4000}));
        if (row.state !== 'stopped' || !row.released ||
            (operation && (row.token !== operation.token || row.epoch < operation.epoch)))
          throw releaseProblem();
        onPreviewProof?.({stage: quit ? 'quit' : 'stop', session: host.sessionId, token: row.token, epoch: row.epoch});
        if (!quit) return;
      } catch (error) {
        if (!previouslyEnded) lease.failed = true;
        host.fault(error);
      }
    }
    if (host.failure() && !previouslyEnded) lease.failed = true;
    if (!host.exitEvidence() && quit && !host.failure()) {
      try {await host.waitForExit(4000);}
      catch {host.requestTermination();}
    }
    const exit = await host.waitForExit(4000);
    onPreviewProof?.({stage: 'owned-exit', session: host.sessionId, evidence: exit});
    lease.host = null;
  }

  function previewHost(lease) {
    if (lease.host) return lease.host;
    let host;
    host = createGStreamerTransport({executable, runtimeEnvironment: environment, spawnImpl: previewSpawn,
      onFailure() {if (lease.host === host && !lease.operation?.ended) lease.failed = true;},
      onEvent(event) {
        const op = lease.operation;
        if (lease.host !== host || !op || event.token !== op.token || !integer(event.epoch, op.epoch + 1) ||
            !['error', 'end'].includes(event.event)) return;
        if (event.event === 'error' || event.released !== true) lease.failed = true;
        if (event.released === true) {
          op.ended = true;
          op.epoch = event.epoch;
        }
      }});
    lease.host = host;
    return host;
  }

  async function openClip(lease, operation, signal) {
    const {asset} = operation;
    await checkedRoute(asset.route);
    if (signal.aborted || lease.failed || lease.released) throw previewProblem();
    const host = previewHost(lease);
    operation.token = ++lease.sequence;
    operation.epoch = 0;
    operation.ended = false;
    const id = offlineTest ? 'default' : asset.route.id;
    const args = [operation.token, encodeNativeText(pathToFileURL(asset.path).href), operation.offsetNs, -1,
      encodeNativeText(id), 1, encodeNativeText(asset.witness), 'paused=1', 'precision=preserve'];
    const armed = inspectPreviewState(await host.request('open', args));
    if (armed.token !== operation.token || armed.state !== 'paused' || armed.released) throw previewProblem();
    operation.epoch = armed.epoch;
    const shapeMatches = output => output?.sampleRate === asset.rate && output.bitsPerSample >= 24 &&
      (output.channels === asset.channels || (!offlineTest && asset.channels === 1 && output.channels === 2));
    const fingerprint = ({format, sampleRate, bitsPerSample, containerBits, channels, layout}) =>
      JSON.stringify([format, sampleRate, bitsPerSample, containerBits, channels, layout]);
    if (!shapeMatches(armed.signalPath?.output)) throw previewProblem();
    if (!offlineTest) {
      const hardware = armed.signalPath?.hardware;
      if (armed.signalPath?.mode !== 'wasapi-exclusive' || !shapeMatches(hardware)) throw previewProblem();
      const configured = fingerprint(decodePcm(hardware));
      if (lease.format !== undefined && lease.format !== configured) throw previewProblem();
      lease.format = configured;
    }
    onPreviewProof?.({stage: 'armed-paused', session: host.sessionId, token: armed.token, epoch: armed.epoch});
    if (signal.aborted || lease.failed) throw previewProblem();
    const started = inspectPreviewState(await host.request('resume', []));
    if (started.token !== operation.token || started.epoch <= armed.epoch ||
        started.state !== 'playing' || started.released) throw previewProblem();
    operation.epoch = Math.max(operation.epoch, started.epoch);
    if (offlineTest) {
      onPreviewProof?.({stage: 'start-offline', session: host.sessionId, token: operation.token, epoch: operation.epoch});
      return;
    }
    const until = performance.now() + 2500;
    let row = started;
    while (!signal.aborted && !lease.failed && !operation.ended && performance.now() < until) {
      const submitted = decodeSubmittedSignalPath(row.submittedSignalPath, row.token, row.epoch);
      if (submitted && fingerprint(submitted.hardware) === lease.format && submitted.precisionLoss === 'none' &&
          submitted.submission.quantization === 'none' &&
          !submitted.submission.gainRamp && submitted.submission.gainFirst === 1 && submitted.submission.gainLast === 1) {
        onPreviewProof?.({stage: 'start-submitted', session: host.sessionId, token: row.token, epoch: row.epoch});
        return;
      }
      await delay(20, undefined, {signal});
      if (operation.ended && !lease.failed && !signal.aborted) {
        onPreviewProof?.({stage: 'start-ended', session: host.sessionId, token: operation.token, epoch: operation.epoch});
        return;
      }
      row = inspectPreviewState(await host.request('state', [], {timeoutMs: 3000}));
      if (row.token === operation.token && row.state === 'stopped' && row.released && !lease.failed) {
        operation.ended = true;
        operation.epoch = Math.max(operation.epoch, row.epoch);
        onPreviewProof?.({stage: 'start-ended', session: host.sessionId, token: row.token, epoch: row.epoch});
        return;
      }
      if (row.token !== operation.token || row.epoch !== operation.epoch) throw previewProblem();
    }
    if (operation.ended && !lease.failed && !signal.aborted) {
      onPreviewProof?.({stage: 'start-ended', session: host.sessionId, token: operation.token, epoch: operation.epoch});
      return;
    }
    throw previewProblem();
  }

  async function acquireOutput({leaseId, signal}) {
    if (activeLease || signal.aborted) throw releaseProblem();
    const relinquish = await reserveOutput({leaseId, signal});
    const lease = {id: leaseId, signal, host: null, tail: Promise.resolve(), sequence: 0, released: false, failed: false};
    activeLease = lease;
    return {leaseId, normalReleased: true,
      play: ({operationId, asset, routeKey, signal: playSignal}) => serialize(lease, async () => {
        if (activeLease !== lease || lease.operation || asset.routeKey !== routeKey) throw previewProblem();
        const operation = {id: operationId, asset, offsetNs: 0};
        lease.operation = operation;
        await openClip(lease, operation, playSignal);
        return {operationId, routeKey, started: true};
      }),
      stop: ({operationId}) => serialize(lease, async () => {
        if (activeLease !== lease || lease.operation?.id !== operationId) throw releaseProblem();
        await proveClipReleased(lease);
        lease.operation = null;
        return {operationId, released: true, previewFailed: lease.failed};
      }),
      release: ({leaseId: requested}) => serialize(lease, async () => {
        if (activeLease !== lease || leaseId !== requested) throw releaseProblem();
        await proveClipReleased(lease, true);
        relinquish();
        activeLease = null;
        lease.released = true;
        return {leaseId, released: true, previewFailed: lease.failed};
      })};
  }

  const core = createAbxService({analyzePair, preparePair, acquireOutput, peakLimitDbfs, chooseX});
  return {...core,
    setPaused({sessionId, trial, paused}) {
      const publicState = core.state();
      if (publicState.status !== 'active' || publicState.sessionId !== sessionId || publicState.trial !== trial)
        throw errorWith('ABX_STALE', '该盲听试次已失效。');
      const lease = activeLease;
      if (!lease) return {accepted: true};
      const task = serialize(lease, async () => {
        const op = lease.operation;
        if (activeLease !== lease || !op || op.ended || !!op.paused === paused ||
            core.state().sessionId !== sessionId || core.state().trial !== trial) return;
        if (paused) {
          if (!lease.host) return;
          let state;
          try {
            state = inspectPreviewState(await lease.host.request('pause', [], {timeoutMs: 4000}));
          } catch (error) {
            if (error?.code === 'NO_PLAYBACK' && error?.released === true) {
              op.ended = true;
              return;
            }
            throw error;
          }
          if (state.token !== op.token || state.epoch <= op.epoch || state.state !== 'paused' ||
              !integer(state.positionNs, 0)) throw previewProblem();
          op.epoch = state.epoch;
          op.offsetNs = state.positionNs;
          await proveClipReleased(lease);
          op.paused = true;
        } else {
          await openClip(lease, op, lease.signal);
          op.paused = false;
        }
      });
      task.catch(() => {lease.failed = true;});
      return {accepted: true};
    }
  };
}


module.exports = {createGStreamerService, createGStreamerAbxPreview, ABX_MIN_DURATION_SECONDS, ABX_MAX_DURATION_SECONDS};
