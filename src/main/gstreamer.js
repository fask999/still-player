'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {createHmac, randomBytes, randomInt, randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {MAX_LINE, createGStreamerTransport, encodeNativeText, protocolError} = require('./gstreamer-transport');
const {integer, activeState, validOutputId, validOutputMode, validVolume,
  decodeSelection, decodeCapabilities, decodeOutputHealth, decodeProcessing, decodeDsd, decodeAbLoop, decodeState} = require('./gstreamer-protocol');
const {createGStreamerAbxPreview, ABX_MIN_DURATION_SECONDS, ABX_MAX_DURATION_SECONDS} = require('./gstreamer-abx-preview');
const {errorWith} = require('./transport-primitives');
const {emptySpectrum} = require('./empty-spectrum');
const {bookmarkStart} = require('./resume-bookmark');
const {createPlaybackBoundary} = require('./playback-boundary');
const {createOutputVolumeStore, DEFAULT_VOLUME, validLimit} = require('./output-volume-store');
const {createGStreamerAudioPreferences, validPrecisionPolicy} = require('./gstreamer-audio-preferences');
const {resolvePcmPolicy, projectPcmMeasurement, encodePcmPlan, normalizePcmPreferences,
  hasCrossBoundaryPeakEvidence, FILTER_CURVE_ID, evaluatePeakGuard} = require('./hifi-pcm-policy');
const {createPeqPresets} = require('./peq-presets');
const {createTrustedLoudnessCache} = require('./trusted-loudness-cache');
const {canonicalRangeHash, inspectHelperIdentity, digest: analysisDigest} = require('./hifi-analysis');
const {createAbLoopCoordinator, mapAbLoopError, bytesPerFrame, computeLoopGeometry} = require('./ab-loop');
const {supportsPcmProcessing, supportsPcmFilters, classifyAudioFormatCapability,
  expectedLinearGainApplied, buildSignalPathEvidence, createBoundaryHealthRing} = require('./pcm-route-capability');
const {planCheckpointStride} = require('./filter-checkpoint-budget');
const {buildPausedRecoveryOptions, validateRecoverPausedPayload} = require('./resume-recovery');
const {resolveWorkUnit, buildBookmarkListeningContext} = require('./listening-unit');
const {evaluateSignalVerdict} = require('./signal-verdict');

const NS = 1e9;
const MAX_SPECTRUM_AGE = 250;
const MAX_CUE_CONTINUATIONS = 98;
const MAX_FILE_CONTINUATIONS = 16;
const FILE_REFILL_THRESHOLD = 14;
const CONTINUATION_LOOKAHEAD_MS = 250;
const QUEUE_CHANGED = () => errorWith('STILL_QUEUE_CHANGED', '队列已改变，请刷新后重新选择要移除的曲目。');
const CONTEXT_CHANGED = () => errorWith('STILL_CONTEXT_CHANGED', '当前播放列表已改变，请刷新后重试。');
const cancelled = () => errorWith('STILL_CANCELLED', '播放请求已被较新的操作取消。');
const bookmarkUnverified = () => errorWith('STILL_BOOKMARK_CHANGED', '无法核验续听位置，请重新选择曲目。');
const libraryBusy = () => errorWith('ERR_RELOCATE_BUSY', '当前播放或输出状态暂不允许更改曲库。');
const orders = Object.freeze(['顺序播放', '循环列表', '单曲循环', '随机播放'].map((name, id) => Object.freeze({id, name})));
const retainedControls = new Set(['pause', 'resume', 'toggle', 'seek', 'setVolume', 'setOrder', 'selectPlaybackContext', 'next', 'previous']);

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
  for (const field of ['id', 'assetId', 'title', 'artist', 'album', 'albumArtist', 'editionKey', 'codec', 'work', 'workComposer', 'movementName']) {
    if (typeof item[field] === 'string') track[field] = item[field];
  }
  for (const field of ['sampleRate', 'bitsPerSample', 'channels', 'movementNumber', 'movementTotal']) {
    if (integer(item[field], 1)) track[field] = item[field];
  }
  if (Number.isFinite(item.duration) && item.duration > 0) track.duration = item.duration;
  if (item.preEmphasis && typeof item.preEmphasis === 'object' && !Array.isArray(item.preEmphasis)) {
    track.preEmphasis = {
      status: item.preEmphasis.status ?? null,
      override: item.preEmphasis.override ?? null,
      overrideStale: item.preEmphasis.overrideStale === true
    };
  }
  track.title ||= path.basename(item.path);
  return Object.freeze(track);
}

const isExclusiveLoad = load => Boolean(load && (load.output?.mode !== 'default' || load.dsd));
const stoppedSnapshot = Object.freeze({token: 0, epoch: 0, state: 'stopped', positionNs: 0, durationNs: -1, released: true,
  signalPath: null, submittedSignalPath: null});

function createGStreamerService({dataDir, executable, runtimeEnvironment, resolveLocation, resolveCueBatch, resolveAlbum, analysis, analysisStore,
  trustedLoudnessCache, trustedLoudnessCacheEnabled = true, dspGaplessEnabled = true, abLoopEnabled = true, getLibraryRevision, resolveContinuousPeakEvidence,
  continuousSrcCueEnabled = false,
  deemphasisEnabled = process.env.STILL_DEEMPHASIS !== '0', peqEnabled = process.env.STILL_PEQ !== '0', abxActive = () => false,
  onUpdate, onDiagnostic,
  resumeBookmark, onEndLatchReleased, enabled = true, persistOutputSelection = true, persistVolume = persistOutputSelection, spawnImpl, commandTimeoutMs, exitTimeoutMs,
  monotonicClock = () => performance.now(), wallClock = Date.now,
  chooseRandom = size => randomInt(size)} = {}) {
  if (!dataDir || typeof resolveLocation !== 'function') throw new TypeError('GStreamer requires a data directory and a location resolver.');
  enabled = enabled && process.env.STILL_SMOKE_TEST !== '1';
  const bookmark = enabled ? resumeBookmark : null;
  const loudnessCache = trustedLoudnessCache ?? (dataDir
    ? createTrustedLoudnessCache({dataDir, analysisStore, executable, enabled: Boolean(trustedLoudnessCacheEnabled)})
    : null);
  const boundary = createPlaybackBoundary();
  const abLoop = createAbLoopCoordinator({enabled: Boolean(abLoopEnabled)});
  let abLoopSetInFlight = false;
  let releaseBoundary;
  let editingLibrary = false;
  const selectionFile = path.join(dataDir, 'gstreamer-output.json');
  const volumes = createOutputVolumeStore({dataDir, persist: enabled && persistVolume, writePreference, report});
  const audioPreferences = createGStreamerAudioPreferences({dataDir, persist: enabled && persistOutputSelection, writePreference,
    onInvalid: () => report({kind: 'gstreamer-error', code: 'STILL_AUDIO_PREFERENCE_INVALID', message: '无法读取已保存的 WASAPI 有效位策略。'})});
  const peqPresets = createPeqPresets({dataDir, persist: enabled && persistOutputSelection, writePreference,
    onInvalid: () => report({kind: 'gstreamer-error', code: 'STILL_PEQ_INVALID', message: '无法读取已保存的 PEQ 预设。'})});
  const proofKey = randomBytes(32);
  const digest = value => createHmac('sha256', proofKey).update(JSON.stringify(value)).digest('hex');
  let connection = null, status = 'idle', version = null, negotiated = decodeCapabilities();
  let lastError = null, releaseEvidence = {kind: 'process-not-started'};
  let initialization = null, outputRead = null, stateRead = null, preferenceRead = null, volumeRead = null;
  let availableOutputs = [], outputSupportedRates = new Map(), selection = null, preferenceError = null;
  let native = stoppedSnapshot, current = null, opening = null, frame = null, lastSequence = 0, spectrumBlocked = false, invalidatedAt = -Infinity;
  let intentController = new AbortController();
  let volumeController = new AbortController();
  let tokenCounter = 0, entryCounter = 0, holdGenerationCounter = 0, healthSampleSeq = 0, intent = 0, volumeIntent = 0, inFlight = null, explicit = null;
  function probedTotalFrames(probed) {
    if (!probed || typeof probed !== 'object') return null;
    if (Number.isSafeInteger(probed.range?.frames) && probed.range.frames > 0) return probed.range.frames;
    if (Number.isSafeInteger(probed.source?.totalFrames) && probed.source.totalFrames > 0) return probed.source.totalFrames;
    if (Number.isSafeInteger(probed.source?.frames) && probed.source.frames > 0) return probed.source.frames;
    return null;
  }
  function recoveryOptionsForHold(hold) {
    if (!hold) return null;
    if (Array.isArray(hold.recoveryOptions) && hold.recoveryOptions.length) {
      return hold.recoveryOptions;
    }
    if (!hold.load?.pcmPolicy?.hasFilter) return null;
    const isCrossRate = hold.load.pcmPolicy.rate?.quality != null;
    const missingCp = !hold.load.filterCheckpoints?.length;
    if (!isCrossRate && !missingCp) return null;
    return buildPausedRecoveryOptions({
      pcmPolicy: hold.load.pcmPolicy,
      supportedRates: supportedRatesFor(hold.load.output),
      reason: isCrossRate ? 'cross-rate' : 'missing-checkpoint',
      albumLoudnessBypassed: audioPreferences.pcm.loudness.mode === 'album'
    });
  }
  let closed = false, closing = null, order = 0, outputRevision = 1, volumeClamped = false;
  let playlist = null, cursor = null, shuffle = [], queue = [], queueRevision = 0;
  let autoAllowed = false, ended = null, autoTask = null;
  let lastSubmission = null, outputHealth = null;
  const boundaryHealth = createBoundaryHealthRing();
  // The helper is genuinely stopped while a released, resumable occurrence is paused.
  let pausedHold = null, resumingHold = null, exclusiveTogglePauseIntent = null;
  const playbackState = () => pausedHold ? 'paused' : native.state;
  const hasActiveExclusive = () => Boolean(
    resumingHold ||
    (!pausedHold && (
      (native.state === 'playing' && isExclusiveLoad(current)) ||
      isExclusiveLoad(ended) ||
      isExclusiveLoad(opening?.load) ||
      (Boolean(autoTask) && isExclusiveLoad(current))
    ))
  );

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
    exclusiveTogglePauseIntent = null;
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
    if ((['play', 'preview', 'quit', 'cancel'].includes(hint.intent) && !hint.origin) || ['next', 'previous', 'selectPlaybackContext'].includes(hint.method) ||
        (hint.method === 'stop' && !hint.origin)) boundary.reset();
    if (['play', 'preview', 'quit', 'cancel'].includes(hint.intent) || ['stop', 'next', 'previous', 'selectPlaybackContext'].includes(hint.method)) {
      abLoop.invalidate({reason: hint.origin || hint.method || hint.intent, keepBookmarkFreeze: true});
    }
    const wantsExclusivePause = hint.intent === 'command' && hint.source === 'local' &&
      (hint.method === 'pause' || hint.method === 'toggle') && hasActiveExclusive();
    cancelIntents();
    if (!hint.preserveVolume) cancelVolumeIntents();
    if (wantsExclusivePause) {
      disableAuto();
      if (hint.method === 'toggle') exclusiveTogglePauseIntent = intent;
    } else if (hint.intent !== 'command' || hint.source !== 'local' || !retainedControls.has(hint.method)) disableAuto();
    return inFlight?.then(() => {}, () => {}) || Promise.resolve();
  }
  function act(external, run, preserveAuto = false, {volumeOnly = false, release = false} = {}) {
    if (closed) return Promise.reject(cancelled());
    if (editingLibrary && !release) return Promise.reject(libraryBusy());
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
        if (raw?.version !== 1 || !validOutputId(raw.id) || typeof raw.name !== 'string' || raw.name.length > 4096 || !validOutputMode(raw.mode) ||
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
    if (selection?.id !== id) {
      outputRevision++; volumeClamped = false;
      if (outputHealth) outputHealth = {...outputHealth, stale: true};
    }
    selection = {id, name, mode}; preferenceError = null;
  }
  async function readVolume() {
    if (!enabled) return;
    volumeRead ||= Promise.all([readSelection(), volumes.load()]);
    await volumeRead;
  }
  function gain() {
    const {volume, limit} = volumes.get(selection?.id);
    return {volume: Math.min(volume, limit), volumeLimit: limit, limit, defaultVolume: DEFAULT_VOLUME,
      outputId: selection?.id ?? null, outputRevision, volumeClamped: volumeClamped || volume > limit};
  }
  function checkOutput(revision, deviceId = selection?.id) {
    if (revision !== outputRevision || !selection || selection.id !== deviceId)
      throw errorWith('STILL_OUTPUT_CHANGED', '输出设备已改变，请刷新后重试。');
  }
  async function rememberVolume(value, limit = gain().limit) {
    volumeClamped = value > limit;
    try {await volumes.set(selection.id, Math.min(value, limit), limit);}
    catch (error) {publish(); throw error;}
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
    return {outputs: availableOutputs.slice(), selected: selectionView(), active, ...gain(),
      selectionReadback: status === 'ready' && !preferenceError, outputConnection: outputConnection(),
      precisionPolicy: audioPreferences.precisionPolicy, precisionPolicySupported: negotiated.precisionPolicy === 1,
      pcmPreferences: audioPreferences.pcm, pcmProcessingSupported: negotiated.pcmProcessing === 1,
      hifiAnalysisSupported: negotiated.hifiAnalysis === 1 && !!analysis,
      abxSupported: negotiated.hifiAnalysis === 1 && negotiated.precisionPolicy === 1 &&
        negotiated.submittedSignalPath === 1 && selectedDevice()?.mode === 'wasapi-exclusive',
      dsdMode: audioPreferences.dsdModeFor(selection?.id), dsdTransportSupported: negotiated.dsdTransport === 1,
      verifiedDsdModes: audioPreferences.dsdModes(selectedDevice()?.id),
      boundaryHealth: boundaryHealth.list(),
      ...publicFilterState()};
  }
  function segmentEnd({stopNs}, durationNs) {
    return Math.min(stopNs < 0 ? Infinity : stopNs, durationNs > 0 ? durationNs : Infinity);
  }
  function releasedClock(load, before) {
    const {segment} = load;
    const durationNs = before.durationNs > 0 ? before.durationNs : native.durationNs;
    const end = segmentEnd(segment, durationNs);
    const positionNs = integer(native.positionNs, segment.startNs, end) ? native.positionNs
      : integer(before.positionNs, segment.startNs, end) ? before.positionNs : segment.startNs;
    return {load, positionNs, durationNs};
  }
  function timeline(clock = pausedHold || native) {
    const valid = Boolean(current && (clock === pausedHold ? pausedHold.load === current : native.token === current.token));
    if (!valid) return {position: 0, duration: 0};
    const {startNs} = current.segment;
    const end = segmentEnd(current.segment, clock.durationNs);
    const duration = Number.isFinite(end) ? Math.max(0, end - startNs) / NS : 0;
    const position = Math.max(0, clock.positionNs - startNs) / NS;
    return {position: duration ? Math.min(position, duration) : position, duration};
  }
  function bookmarkSample(state = playbackState(), clock = pausedHold || native) {
    const valid = Boolean(current && (clock === pausedHold ? pausedHold.load === current : current.token === native.token));
    if (!bookmark || !valid || current.removed || !activeState(state)) return null;
    const {position, duration} = timeline(clock);
    if (clock.positionNs < current.segment.startNs || position >= duration) return null;
    let listeningContext = null;
    if (current.playlist && Number.isInteger(current.index) && order < 2) {
      const latch = boundary.snapshot(current, order);
      const playlistTracks = current.playlist.entries.map(entry => entry.track);
      const unit = resolveWorkUnit(playlistTracks, current.index);
      if (unit && (latch.mode === 'work' || unit.members.length === playlistTracks.length)) {
        listeningContext = buildBookmarkListeningContext(unit, {
          currentIndex: unit.startIndexInUnit,
          endMode: latch.mode === 'work' ? 'work' : 'off'
        });
      }
    }
    return {source: 'local', state, track: current.entry.track, segment: current.segment, position, duration, listeningContext};
  }
  function saveBookmark(reason, previous) {
    if (abLoop.isBookmarkFrozen(current)) return;
    let sample = bookmarkSample();
    if (!sample && previous?.sample && previous.load === current && !current.removed && !current.eventEpoch) sample = previous.sample;
    if (sample) return bookmark.observe(sample, reason);
  }
  function captureBookmark() {
    return bookmark && activeState(native.state) && current?.token === native.token
      ? {load: current, before: native, sample: bookmarkSample()} : null;
  }
  async function flushReleasedBookmark(reason, previous) {
    if (!bookmark) return;
    if (previous && previous.load === current && !current.removed && !current.eventEpoch && !abLoop.isBookmarkFrozen(current)) {
      const clock = releasedClock(current, previous.before);
      const sample = bookmarkSample(previous.before.state, clock) || previous.sample;
      if (sample) await bookmark.observe(sample, reason);
    }
    await bookmark.drain();
  }
  function observeSignalPath(key = 'signalPath') {
    const replacing = opening && opening.load.token !== native.token;
    return status === 'ready' && activeState(native.state) && !replacing && !lastError && !controlsUncertain() ? native[key] : null;
  }
  function activeLoudnessSource(occurrence = current) {
    if (!occurrence || uncommittedPlayback() || !activeState(native.state) || occurrence.token !== native.token) return null;
    const policy = occurrence.pcmPolicy;
    if (!policy?.active || policy.loudness?.mode === 'off' || policy.loudness?.status !== 'planned') return null;
    return policy.loudnessSource === 'verified-cache' || policy.loudnessSource === 'live' ? policy.loudnessSource : null;
  }
  function abLoopSampleRate(occurrence = current) {
    return native.signalPath?.source?.sampleRate ??
      occurrence?.segment?.sampleRange?.sampleRate ??
      occurrence?.entry?.track?.sampleRate ?? null;
  }
  function observedAbLoop() {
    const occurrence = uncommittedPlayback() ? null : current;
    if (status !== 'ready' || !activeState(native.state) || controlsUncertain() || !occurrence || occurrence.token !== native.token) {
      return null;
    }
    return abLoop.view({segment: occurrence.segment, sampleRate: abLoopSampleRate(occurrence), paused: native.state === 'paused'});
  }
  function presentSignalPath() {
    const base = observeSignalPath();
    if (!base) return null;
    const loudnessSource = activeLoudnessSource();
    const looping = abLoop.isProcessing();
    const occurrence = uncommittedPlayback() ? null : current;
    const filtered = Boolean(occurrence?.pcmPolicy?.hasAppliedProcessing || occurrence?.pcmPolicy?.hasFilter);
    if (!loudnessSource && !looping && !filtered) return base;
    return Object.freeze({...base, ...(loudnessSource ? {loudnessSource} : {}),
      ...(looping || filtered ? {bitPerfect: false} : {}),
      ...(looping ? {abLoopProcessing: true} : {})});
  }
  function publicFilterState(occurrence = uncommittedPlayback() ? null : current) {
    const output = selectedDevice();
    const wasapi = supportsPcmProcessing(output);
    const configured = peqEnabled && process.env.STILL_PCM_FILTERS !== '0' ? peqPresets.activeBindingFor(output?.id, wasapi) : null;
    const isPlayingOrPaused = activeState(playbackState()) && Boolean(occurrence);
    const policy = isPlayingOrPaused ? (occurrence?.pcmPolicy ?? null) : null;
    const processing = isPlayingOrPaused ? observeSignalPath('pcmProcessing') : null;
    const appliedPeq = isPlayingOrPaused && occurrence?.peqActive ? occurrence.peqActive : null;
    const peqIgnoredReason = isPlayingOrPaused ? (occurrence?.peqIgnoredReason ?? null) : null;
    const formatCapability = isPlayingOrPaused && occurrence?.segment
      ? classifyAudioFormatCapability(occurrence.segment.path, {
        codec: occurrence.entry?.track?.codec ?? null,
        container: occurrence.probed?.source?.container ?? null
      })
      : null;
    const signalEvidence = buildSignalPathEvidence({
      output,
      configured: {
        deemphasisPolicy: audioPreferences.deemphasisPolicy,
        peq: configured,
        loudnessMode: audioPreferences.pcm?.loudness?.mode ?? 'off'
      },
      planned: policy,
      processed: processing,
      submitted: isPlayingOrPaused ? observeSignalPath('submittedSignalPath') : null,
      dsdTransport: !pausedHold && occurrence?.token === native.token ? native.dsdTransport ?? null : null
    });
    return {
      deemphasisPolicy: audioPreferences.deemphasisPolicy,
      deemphasisEnabled: Boolean(deemphasisEnabled) && process.env.STILL_PCM_FILTERS !== '0',
      peqEnabled: Boolean(peqEnabled) && process.env.STILL_PCM_FILTERS !== '0',
      peqActive: appliedPeq,
      peqIgnoredReason,
      formatCapability,
      signalEvidence,
      deemphasisApplied: Boolean(isPlayingOrPaused && (processing?.deemphasisApplied === true ||
        (policy?.hasAppliedProcessing === true && policy?.filter?.deemphasis === FILTER_CURVE_ID))),
      deemphasisIgnoredReason: isPlayingOrPaused ? (occurrence?.deemphasisIgnoredReason ?? null) : null,
      peakGuard: policy?.peakGuard ?? {active: false, ceilingDbtp: null, measuredPeakDbtp: null, protectiveGainDb: null, cacheDomain: null},
      peq: configured ? {presetId: configured.presetId, presetName: configured.presetName, profileName: configured.profileName,
        deviceId: configured.deviceId, bandCount: configured.bandCount, preampDb: configured.preampDb} : null
    };
  }
  function capabilities() {
    const telemetry = negotiated.submittedSignalPath === 1 ? 'submittedSignalPath' : 'signalPath';
    return {backend: 'GStreamer', transport: 'owned-stdio', engine: 'GStreamer', installedOrReachable: status === 'ready',
      playback: status === 'ready' && !!selectedDevice() && !controlsUncertain() && !closed, playlists: true, queue: true, outputSelection: true,
      outputConnection: true, retryOutput: true, subsong: true, subsongStrategy: 'validated-cue-segment', playbackOrder: true,
      cancellablePlayback: true, ...negotiated,
      trustedLoudnessCacheEnabled: Boolean(trustedLoudnessCacheEnabled),
      dspGaplessEnabled: Boolean(dspGaplessEnabled),
      abLoopEnabled: Boolean(abLoopEnabled),
      measuresHardwareFormat: observeSignalPath(telemetry)?.hardware != null, measuresExclusiveOwnership: false};
  }
  function snapshot() {
    const available = status === 'ready';
    const values = timeline(), state = playbackState();
    // A superseded open can still hold an output while its compensating stop runs.
    const occurrence = uncommittedPlayback() ? null : current;
    const cold = enabled && !current && (status === 'idle' || status === 'starting');
    const baseSnapshot = {available, backendReachable: available, state: available || cold ? state : 'unavailable', ...values, ...gain(),
      currentTrack: occurrence?.entry.track || null, playbackOccurrence: occurrence?.proof || null, signalPath: presentSignalPath(),
      abLoop: observedAbLoop(),
      endLatch: boundary.snapshot(available && activeState(state) && !controlsUncertain() ? occurrence : null, order),
      submittedSignalPath: observeSignalPath('submittedSignalPath'),
      outputHealth: outputHealth && Object.freeze({...outputHealth,
        status: available || native.released ? state : 'unavailable'}),
      pcmProcessing: observeSignalPath('pcmProcessing'), pcmPolicy: occurrence?.pcmPolicy ?? null,
      dsdTransport: !pausedHold && occurrence?.token === native.token ? native.dsdTransport ?? null : null,
      ...(occurrence && {playbackList: {id: occurrence.playlist?.id || `gstreamer-queue-${occurrence.entry.id}`, index: occurrence.index ?? 0}}),
      playbackOrder: orders[order], playbackOrders: orders, output: selectionView(), outputConnection: outputConnection(),
      backend: {name: 'GStreamer', version}, connectionStatus: available ? 'connected' : 'disconnected',
      controlsReady: capabilities().playback, stale: false, controlUncertain: controlsUncertain(),
      error: lastError?.message || preferenceError?.message || null,
      errorCode: lastError?.code || preferenceError?.code || null,
      recoveryOptions: recoveryOptionsForHold(pausedHold),
      pausedRecoveryOptions: recoveryOptionsForHold(pausedHold),
      holdGeneration: pausedHold?.holdGeneration ?? null,
      checkpointBudgetReason: occurrence?.checkpointBudgetReason ?? null,
      ...publicFilterState(occurrence)};
    baseSnapshot.signalVerdict = evaluateSignalVerdict({...baseSnapshot, source: 'local', pausedHold: Boolean(pausedHold)});
    return baseSnapshot;
  }
  function getInfo() {
    return {backend: 'GStreamer', status, available: status === 'ready', verified: status === 'ready',
      owned: Boolean(connection?.pid() && !connection.exitEvidence()), pid: connection?.pid() || null, gstreamerVersion: version,
      error: lastError?.message || preferenceError?.message || null};
  }

  // Unlike the last submitted packet, these totals survive epoch changes,
  // terminal events and output release. Gapless transitions share one sink.
  const HEALTH_SAMPLE_SEQ = Symbol.for('still.healthSampleSeq');
  function withHealthSeq(health, seq) {
    Object.defineProperty(health, HEALTH_SAMPLE_SEQ, {value: seq, enumerable: false});
    return health;
  }
  function retainOutputHealth(row, load, command) {
    if (!load || row.token !== load.token) return;
    const {id: outputId, mode} = load.output;
    if (command === 'open' || command === 'resume-bookmark') {
      outputHealth = withHealthSeq({playbackOccurrence: load.proof, openedOccurrence: load.proof, outputId, mode, stale: false,
        wasapiMode: null, state: null, submittedFrames: null, unexpectedZeroFillFrames: null, xrunCount: null, driverTimeouts: null}, 0);
    } else if (command === 'transition' && outputHealth) {
      outputHealth = withHealthSeq({...outputHealth, playbackOccurrence: load.proof}, outputHealth[HEALTH_SAMPLE_SEQ] ?? 0);
    }
    const sample = row.outputHealth;
    if (!sample || mode !== 'wasapi-exclusive' || load.dsd || row.dsdTransport ||
        outputHealth?.playbackOccurrence !== load.proof || outputHealth.stale) return;
    // Ignore old/reset readbacks within an open. A new open is the only
    // boundary at which a lower counter can replace a confirmed total.
    for (const key of ['submittedFrames', 'unexpectedZeroFillFrames', 'xrunCount', 'driverTimeouts']) {
      if (sample[key] !== null && outputHealth[key] !== null && BigInt(sample[key]) < BigInt(outputHealth[key])) return;
    }
    outputHealth = withHealthSeq({...outputHealth, ...sample}, ++healthSampleSeq);
    boundaryHealth.observeHealth(outputHealth);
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
    if (row.pcmProcessing) {
      if (!activeState(row.state) || !load?.pcmPolicy?.active) throw protocolError();
      if (load.frozenDspPlan) validateFrozenProcessing(row.pcmProcessing, load.frozenDspPlan, load.pcmPolicy);
    }
    if (row.dsdTransport && (!load || row.dsdTransport.released !== row.released)) throw protocolError();
    if (row.state === 'stopped' && row.token === load?.token) load.remaining.length = 0;
    retainOutputHealth(row, load, command);
    if (command === 'open' || command === 'resume-bookmark' || command === 'transition') {
      abLoop.bindOccurrence({sessionId: host.sessionId, token: row.token, epoch: row.epoch,
        playbackOccurrence: load.proof, segment: load.segment,
        sampleRate: row.signalPath?.source?.sampleRate ?? load.segment.sampleRange?.sampleRate ?? load.entry?.track?.sampleRate ?? null});
    }
    abLoop.observeNative(row, {host, load, command, positionNs: row.positionNs,
      sampleRate: row.signalPath?.source?.sampleRate ?? load?.segment.sampleRange?.sampleRate ?? load?.entry?.track?.sampleRate ?? null});
    native = row;
    if (row.state !== 'stopped' || !row.released) releaseEvidence = null;
    else if (command !== 'state' || releaseEvidence?.kind !== 'native-output-released' ||
        releaseEvidence.sessionId !== host.sessionId || releaseEvidence.token !== row.token || releaseEvidence.epoch !== row.epoch) {
      releaseEvidence = {kind: 'native-output-released', command, sessionId: host.sessionId, token: row.token, epoch: row.epoch};
    }
  }
  function acknowledgeError(row, host, command) {
    if (row.released) {
      const epoch = row.outputHealth?.epoch;
      const health = integer(epoch, native.epoch) ? decodeOutputHealth(row.outputHealth, negotiated, native.token, epoch) : null;
      applyNative({...native, state: 'stopped', released: true, signalPath: null, submittedSignalPath: null,
        outputHealth: health, pcmProcessing: null, dsdTransport: null}, host, command);
    } else {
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
    const work = request(host, 'outputs', [], row => {
      if (!row.ok) return;
      const decoded = decodeSelection(row.outputs);
      const rates = new Map();
      for (const raw of row.outputs) {
        if (Array.isArray(raw?.supportedRates)) {
          rates.set(raw.id, Object.freeze(raw.supportedRates.filter(rate => integer(rate, 1, 2147483647))));
        }
      }
      outputSupportedRates = rates;
      availableOutputs = decoded;
    });
    outputRead = {host, work};
    try {return await work;}
    finally {if (outputRead?.work === work) outputRead = null;}
  }
  async function discoverOutputs(host) {
    await readOutputs(host);
    if (volumes.pendingMigration && selectedDevice()) {
      // Bind the legacy value only after discovery, including a DAC that was offline at startup.
      await write(null, () => volumes.migrate(selectedDevice()?.id)).catch(() => {});
    }
  }
  function connect() {
    status = 'starting'; version = null; negotiated = decodeCapabilities(); availableOutputs = []; native = stoppedSnapshot;
    lastSubmission = null;
    let host;
    host = createGStreamerTransport({executable, runtimeEnvironment, spawnImpl, onEvent: event => receiveEvent(host, event),
      onDiagnostic: report,
      onFailure(error) {
        if (connection !== host) return;
        pausedHold = null;
        status = closed ? 'closed' : 'offline'; abLoop.invalidate({reason: 'disconnected', keepBookmarkFreeze: true});
        disableAuto(); clearFrame(true); setError(error); publish();
      },
      onExit(evidence, error) {
        if (connection !== host) return;
        pausedHold = null;
        status = closed ? 'closed' : 'offline';
        abLoop.invalidate({reason: 'exited', keepBookmarkFreeze: true});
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
      return reconnect || refreshOutputs ? discoverOutputs(connection).then(getInfo) : Promise.resolve(getInfo());
    }
    if (status === 'offline' && !reconnect) return Promise.reject(lastError || errorWith('STILL_GSTREAMER_UNAVAILABLE', '本地 GStreamer 播放进程不可用。'));
    const work = (async () => {
      let host;
      try {
        await Promise.all([readSelection(), readVolume(), audioPreferences.load(), peqPresets.load()]);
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
        await discoverOutputs(host);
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
    if (pausedHold || status !== 'ready' || inFlight || closed) return snapshot();
    const host = connection;
    if (stateRead?.host === host) return stateRead.work;
    const work = request(host, 'state', [], row => {
      if (row.ok && !pausedHold && !closed) {
        const observed = decodeState(row, negotiated);
        // An EOS bus message can follow the stopped poll in the same pipe read.
        applyNative(observed, host, 'state');
        if (!explicit && !inFlight) saveBookmark('progress');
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
    if (natural && boundary.armed()) {
      if (boundary.terminal(current) || !current?.playlist) return null;
      const next = targetFor(current.playlist, (current.index + 1) % current.playlist.entries.length);
      return boundary.allows(current, next) ? next : null;
    }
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
      if (typeof result.sampleRangeOrigin === 'string') {
        Object.defineProperty(segment, 'sampleRangeOrigin', {value: result.sampleRangeOrigin, enumerable: false});
      }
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
  function supportedRatesFor(output) {
    if (Array.isArray(output?.supportedRates)) return output.supportedRates;
    return outputSupportedRates.get(output?.id) ?? null;
  }
  function outputWithRates(output) {
    const rates = supportedRatesFor(output);
    return rates && !Array.isArray(output?.supportedRates) ? {...output, supportedRates: rates} : output;
  }
  function combinationChoices(output, sourceRate, preferences = audioPreferences.pcm) {
    const choices = [];
    const rates = supportedRatesFor(output);
    const rule = preferences?.rateRules?.find(item => item.deviceId === output?.id && item.sourceRate === sourceRate);
    const bypassTargetRate = rule?.mode === 'fixed' ? rule.targetRate : sourceRate;
    const supportsBypass = !Array.isArray(rates) || rates.includes(bypassTargetRate);
    const supportsSameRate = !Array.isArray(rates) || rates.includes(sourceRate);
    if (supportsBypass) {
      choices.push({id: 'bypass-once', label: '本次旁路去加重', detail: '保留当前采样率与响度设置，仅这一次不启用去加重。'});
    }
    if (supportsSameRate) {
      const albumNote = preferences?.loudness?.mode === 'album' ? '（本次将临时关闭专辑响度）' : '';
      choices.push({id: 'same-rate-once', label: '本次改用同率输出',
        detail: `仅这一次按源采样率播放并启用已验证去加重${albumNote}，不改写已保存设置。`});
    }
    choices.push({id: 'cancel', label: '取消播放'});
    return choices;
  }
  function combinationError(output, sourceRate, preferences = audioPreferences.pcm) {
    return Object.assign(errorWith('ERR_PCM_COMBINATION_UNVERIFIED', '当前去加重与采样率或专辑响度组合尚未通过验证。'),
      {choices: combinationChoices(output, sourceRate, preferences)});
  }
  function resolveProductFilters({track, output, sourceRate, channels, segment, container = null, filterPolicyOverride = null}) {
    const formatCap = classifyAudioFormatCapability(segment?.path || '', {codec: track?.codec ?? null, container});
    const dsd = formatCap.dsd;
    const abx = typeof abxActive === 'function' ? abxActive() === true : false;
    const wasapi = supportsPcmProcessing(output);
    const confirmed = track?.preEmphasis?.override === 'apply' && track?.preEmphasis?.overrideStale !== true;
    let deemphasis = 'none', ignoredReason = null;
    if (dsd) ignoredReason = 'dsd';
    else if (abx) ignoredReason = 'abx';
    else if (!deemphasisEnabled || process.env.STILL_PCM_FILTERS === '0') ignoredReason = confirmed ? 'disabled' : null;
    else if (audioPreferences.deemphasisPolicy !== 'confirmed-apply') ignoredReason = confirmed ? 'detect-only' : null;
    else if (!confirmed) ignoredReason = track?.preEmphasis ? 'not-confirmed' : null;
    else if (filterPolicyOverride === 'bypass-once' || filterPolicyOverride === 'bypass-all-filters-once') ignoredReason = 'bypass-once';
    else if (!wasapi) ignoredReason = 'not-wasapi';
    else if (!formatCap.analyzablePcm) ignoredReason = formatCap.unsupportedReason || 'not-lossless';
    else if (sourceRate !== 44100) ignoredReason = 'not-44100';
    else if (channels != null && channels !== 2) ignoredReason = 'not-stereo';
    else deemphasis = FILTER_CURVE_ID;
    const configuredPeq = (!dsd && !abx && peqEnabled && process.env.STILL_PCM_FILTERS !== '0')
      ? peqPresets.activeBindingFor(output?.id, wasapi) : null;
    const peqBypassedOnce = Boolean(configuredPeq && filterPolicyOverride === 'bypass-all-filters-once');
    const peqIgnoredReason = peqBypassedOnce ? 'bypass-once'
      : (configuredPeq && !formatCap.analyzablePcm ? (formatCap.unsupportedReason || 'format-not-analyzable') : null);
    const peq = configuredPeq && !peqBypassedOnce && formatCap.analyzablePcm ? configuredPeq : null;
    const filters = (deemphasis !== 'none' || peq)
      ? {deemphasis, peq: peq ? {preampDb: peq.preampDb, bands: peq.bands} : null}
      : null;
    return {filters, deemphasis, ignoredReason, peqIgnoredReason, peq, confirmed, wasapi, formatCap};
  }
  function verifiedDeemphasisRoute({output, sourceRate, preferences, albumReady, filterPolicyOverride = null}) {
    const rule = preferences.rateRules.find(item => item.deviceId === output.id && item.sourceRate === sourceRate);
    const targetRate = filterPolicyOverride === 'same-rate-once' ? sourceRate
      : (rule?.mode === 'fixed' ? rule.targetRate : sourceRate);
    const rates = supportedRatesFor(output);
    if (Array.isArray(rates) && !rates.includes(targetRate)) return false;
    const sameRate = targetRate === sourceRate;
    const srcOk = sameRate || targetRate === 96000;
    const albumOk = preferences.loudness.mode !== 'album' || albumReady === true;
    return srcOk && albumOk;
  }
  async function planPcm(segment, target, output, context, {filterPolicyOverride = null} = {}) {
    if (!analysis || !supportsPcmProcessing(output) ||
        /^\.(?:dsf|dff)$/iu.test(path.extname(segment.path))) return null;
    let preferences = audioPreferences.pcm;
    if (preferences.filters != null) preferences = {...preferences, filters: null};
    let mode = preferences.loudness.mode;
    if (filterPolicyOverride === 'same-rate-once') {
      preferences = normalizePcmPreferences({
        ...preferences,
        rateRules: preferences.rateRules.filter(rule => !(rule.deviceId === output.id && rule.mode === 'fixed')),
        ...(mode === 'album' ? {loudness: {...preferences.loudness, mode: 'off'}} : {})
      });
      if (preferences.filters != null) preferences = {...preferences, filters: null};
      mode = preferences.loudness.mode;
    }
    const deviceRules = preferences.rateRules.filter(rule => rule.deviceId === output.id);
    const filtersAllowed = supportsPcmFilters(output, negotiated);
    const abx = typeof abxActive === 'function' ? abxActive() === true : false;
    const wasapi = supportsPcmProcessing(output);
    const track = target?.entry?.track;
    const formatCap = classifyAudioFormatCapability(segment.path, {codec: track?.codec ?? null});
    const confirmedTrack = track?.preEmphasis?.override === 'apply' && track?.preEmphasis?.overrideStale !== true;
    const bypassAllFilters = filterPolicyOverride === 'bypass-all-filters-once';
    const requestedDeemph = !abx && wasapi && deemphasisEnabled && process.env.STILL_PCM_FILTERS !== '0' &&
      audioPreferences.deemphasisPolicy === 'confirmed-apply' &&
      confirmedTrack && filterPolicyOverride !== 'bypass-once' && !bypassAllFilters && formatCap.analyzablePcm &&
      (track?.sampleRate == null || track.sampleRate === 44100) &&
      (track?.channels == null || track.channels === 2);
    const configuredPeq = !abx && wasapi && peqEnabled && process.env.STILL_PCM_FILTERS !== '0'
      ? peqPresets.activeBindingFor(output.id, wasapi) : null;
    const peqIgnoredEarly = configuredPeq && bypassAllFilters ? 'bypass-once'
      : (configuredPeq && !formatCap.analyzablePcm ? (formatCap.unsupportedReason || 'format-not-analyzable') : null);
    const requestedPeq = Boolean(configuredPeq && !bypassAllFilters && formatCap.analyzablePcm);
    const resolution = {preferences, deviceId: output.id, endpoint: outputWithRates(output)};
    if ((requestedDeemph || requestedPeq) && !filtersAllowed) {
      const blocked = resolvePcmPolicy({...resolution, sourceRate: null, filters: null});
      return {plan: {...blocked, hasFilter: true, needsPeakEvidence: true, active: false, status: 'pending-measurement'},
        probed: null, albumMembers: null, continuousPeakEvidence: null, filterCheckpoints: null};
    }
    if (negotiated.pcmProcessing !== 1) return null;
    let product = {filters: null, ignoredReason: null, peqIgnoredReason: peqIgnoredEarly, confirmed: false, peq: null};
    let filters = null;
    if (!deviceRules.length && mode === 'off' && !(filtersAllowed && (requestedDeemph || requestedPeq))) {
      let earlyReason = null;
      if (!abx && wasapi && deemphasisEnabled && process.env.STILL_PCM_FILTERS !== '0' &&
          audioPreferences.deemphasisPolicy === 'confirmed-apply' && confirmedTrack && filterPolicyOverride !== 'bypass-once') {
        earlyReason = !formatCap.analyzablePcm ? (formatCap.unsupportedReason || 'not-lossless')
          : (track?.sampleRate != null && track.sampleRate !== 44100 ? 'not-44100'
            : (track?.channels != null && track.channels !== 2 ? 'not-stereo' : null));
      }
      if (earlyReason || peqIgnoredEarly) {
        return {plan: null, probed: null, albumMembers: null, continuousPeakEvidence: null,
          deemphasisIgnoredReason: earlyReason, peqIgnoredReason: peqIgnoredEarly};
      }
      return null;
    }
    if (!formatCap.analyzablePcm && mode !== 'off') {
      return {plan: null, probed: null, albumMembers: null, continuousPeakEvidence: null,
        deemphasisIgnoredReason: confirmedTrack ? (formatCap.unsupportedReason || 'format-not-analyzable') : null,
        peqIgnoredReason: peqIgnoredEarly};
    }
    const rateOnly = (sourceRate, probedChannels) => resolvePcmPolicy({...resolution, sourceRate,
      filters: sourceRate ? filters : null, channels: probedChannels});
    const measure = (source, targetRate) => analysis.analyze(source, {signal: context.signal, dsp: {targetRate}});
    const probeSource = typeof analysis.probe === 'function'
      ? source => analysis.probe(source, {signal: context.signal})
      : source => measure(source, null);
    let plan = rateOnly(null);
    let probedSourceRate = null;
    try {
      const probed = await probeSource(segment);
      context.check();
      const sourceRate = probed.source.rate;
      probedSourceRate = sourceRate;
      if (filterPolicyOverride === 'same-rate-once') {
        const devRates = supportedRatesFor(output);
        if (Array.isArray(devRates) && devRates.length && !devRates.includes(sourceRate)) {
          const base = rateOnly(sourceRate, probed.source?.channels);
          return {plan: {...base, errorCode: 'PCM_RATE_UNSUPPORTED'}, probed, albumMembers: null,
            continuousPeakEvidence: null, deemphasisIgnoredReason: product.ignoredReason};
        }
      }
      if (filtersAllowed) {
        product = resolveProductFilters({track: target?.entry?.track, output, sourceRate,
          channels: probed.source?.channels, segment, container: probed.source?.container ?? null, filterPolicyOverride});
        filters = product.filters;
      }
      plan = rateOnly(sourceRate, probed.source?.channels);
      if (plan.errorCode) {
        return {plan, probed, albumMembers: null, continuousPeakEvidence: null, deemphasisIgnoredReason: product.ignoredReason};
      }
      if (product.filters?.deemphasis === FILTER_CURVE_ID && filterPolicyOverride !== 'bypass-once' &&
          !verifiedDeemphasisRoute({output, sourceRate, preferences, albumReady: true, filterPolicyOverride})) {
        throw combinationError(output, sourceRate, preferences);
      }
      // Fixed SRC with loudness off skips loudness cache reads while still
      // verifying source, device and output plan. A filter never takes that shortcut.
      if (mode === 'off' && !plan.hasFilter) {
        return {plan, probed, albumMembers: null, continuousPeakEvidence: null, deemphasisIgnoredReason: product.ignoredReason};
      }
      if (plan.hasFilter) {
        const targetRate = plan.rate.quality !== null ? plan.rate.targetRate : null;
        const outputRate = targetRate ?? sourceRate;
        const filterCacheEnabled = process.env.STILL_FILTER_CACHE !== '0' && loudnessCache &&
          typeof loudnessCache.readFiltered === 'function';
        const helperIdentity = executable
          ? await inspectHelperIdentity(executable).then(info => info.helperIdentity).catch(() => analysisDigest(['helper', executable]))
          : analysisDigest(['helper', 'virtual']);
        context.check();
        const canonicalFilterDigest = f => (f ? analysisDigest({
          deemphasis: f.deemphasis ?? 'none',
          peqSpec: f.peqSpec ?? '0',
          preampDb: f.preampDb ?? 0
        }) : 'none');
        const filterDigest = canonicalFilterDigest(plan.filter);
        const rangeHash = canonicalRangeHash(segment);
        const boundaryPolicy = 'zero-pad-subrange';
        let albumMembers = null, memberIndex = 0, memberKeys = null;
        if (mode === 'album') {
          if (!resolveAlbum) {
            if (product.filters?.deemphasis === FILTER_CURVE_ID) throw combinationError(output, sourceRate);
            return {plan, probed, albumMembers: null, continuousPeakEvidence: null, filterCheckpoints: null};
          }
          const album = await resolveAlbum(target.entry.track, context);
          context.check();
          if (!album || !integer(album.memberIndex, 0, album.members.length - 1)) {
            if (product.filters?.deemphasis === FILTER_CURVE_ID) throw combinationError(output, sourceRate);
            return {plan, probed, albumMembers: null, continuousPeakEvidence: null, filterCheckpoints: null};
          }
          memberIndex = album.memberIndex;
          const members = [];
          for (const [index, memberTrack] of album.members.entries()) {
            const member = index === memberIndex ? segment : await resolveSegment(memberTrack);
            const row = index === memberIndex ? probed : await probeSource(member);
            context.check();
            const memberProduct = index === memberIndex ? product : resolveProductFilters({
              track: memberTrack, output, sourceRate: row.source.rate, channels: row.source?.channels,
              segment: member, container: row.source?.container ?? null, filterPolicyOverride
            });
            const memberPlan = resolvePcmPolicy({...resolution, sourceRate: row.source.rate,
              filters: memberProduct.filters, channels: row.source?.channels});
            if (memberPlan.errorCode) {
              if (product.filters?.deemphasis === FILTER_CURVE_ID) throw combinationError(output, sourceRate);
              return {plan: memberPlan, probed, albumMembers: null, continuousPeakEvidence: null, filterCheckpoints: null};
            }
            if (memberProduct.filters?.deemphasis === FILTER_CURVE_ID && filterPolicyOverride !== 'bypass-once' &&
                !verifiedDeemphasisRoute({output, sourceRate: row.source.rate, preferences, albumReady: true, filterPolicyOverride})) {
              throw combinationError(output, sourceRate);
            }
            members.push({trackId: memberTrack.id, track: memberTrack, probed: row, segment: member,
              sourceRate: row.source.rate, sourceLayout: row.source.layout,
              profile: memberPlan.measurementProfile, targetRate: memberPlan.rate.quality !== null ? memberPlan.rate.targetRate : null,
              filter: memberPlan.hasFilter ? memberPlan.filter : null});
          }
          albumMembers = members;
          memberKeys = members.map(m => [m.segment.uri, m.segment.witness, canonicalRangeHash(m.segment), m.sourceRate,
            m.targetRate ?? m.sourceRate, canonicalFilterDigest(m.filter)]);
        }
        const requestKey = analysisDigest(['filtered-pcm-v2', mode, helperIdentity, segment.uri, segment.witness,
          rangeHash, sourceRate, outputRate, probed.source.layout, filterDigest, boundaryPolicy, memberKeys]);
        let measurement = null, filterCheckpoints = null, albumWritebackRows = null;
        if (filterCacheEnabled) {
          const cached = await loudnessCache.readFiltered({
            requestKey, profile: plan.measurementProfile, cacheDomain: 'filtered-pcm-v2',
            sourceRate, outputRate, layout: probed.source.layout,
            boundaryPolicy, filterDigest, helperIdentity
          });
          context.check();
          if (cached?.measurement && (cached.measurement.scope === (mode === 'album' ? 'album' : 'track') || mode === 'off') &&
              (mode === 'off' || cached.measurement.silent || Number.isFinite(cached.measurement.integratedLufs))) {
            measurement = cached.measurement;
            filterCheckpoints = cached.checkpoints ?? null;
          }
        }
        const isValidFilteredRow = row => Boolean(row && row.cacheDomain === 'filtered-pcm-v2' &&
          row.measurement?.cacheDomain === 'filtered-pcm-v2' &&
          Number.isFinite(row.effectiveTruePeak) && Number.isFinite(row.boundaryPeakBound) &&
          Number.isFinite(row.samplePeak));
        let checkpointBudgetReason = null;
        if (!measurement) {
          const durationSec = Number.isFinite(target?.entry?.track?.duration) && target.entry.track.duration > 0
            ? target.entry.track.duration
            : (segment.stopNs > segment.startNs ? (segment.stopNs - segment.startNs) / NS : null);
          let stridePlan = planCheckpointStride({
            sourceRate,
            targetRate,
            totalFrames: probedTotalFrames(probed),
            durationSec,
            channels: probed?.source?.channels ?? 2,
            filter: plan.filter
          });
          if (mode === 'album' && albumMembers) {
            for (const member of albumMembers) {
              const mDur = Number.isFinite(member.track?.duration) && member.track.duration > 0
                ? member.track.duration
                : (member.segment.stopNs > member.segment.startNs ? (member.segment.stopNs - member.segment.startNs) / NS : null);
              const mPlan = planCheckpointStride({
                sourceRate: member.sourceRate || sourceRate,
                targetRate: member.targetRate ?? targetRate,
                totalFrames: probedTotalFrames(member.probed),
                durationSec: mDur,
                channels: member.probed?.source?.channels ?? probed?.source?.channels ?? 2,
                filter: member.filter || plan.filter
              });
              if (!mPlan.supported) {
                stridePlan = mPlan;
                break;
              }
              if (stridePlan.supported && mPlan.strideFrames > stridePlan.strideFrames) {
                stridePlan = mPlan;
              }
            }
          }
          if (!stridePlan.supported) checkpointBudgetReason = stridePlan.reason;
          const strideFrames = stridePlan.supported ? stridePlan.strideFrames : 0;
          if (mode === 'album' && albumMembers) {
            const analyzedAlbum = await analysis.analyzeAlbum(albumMembers.map(member => member.segment), {
              signal: context.signal,
              dsp: {targetRates: albumMembers.map(member => member.targetRate),
                filtersList: albumMembers.map(member => member.filter),
                checkpointStrideFrames: strideFrames}
            });
            context.check();
            if (isValidFilteredRow(analyzedAlbum) && analyzedAlbum.measurement?.scope === 'album') {
              const currentRow = analyzedAlbum.tracks?.[memberIndex] ?? null;
              filterCheckpoints = Array.isArray(currentRow?.checkpoints) ? currentRow.checkpoints : null;
              measurement = {
                silent: analyzedAlbum.effectiveTruePeak === 0 && analyzedAlbum.truePeak === 0 &&
                  analyzedAlbum.samplePeak === 0 && analyzedAlbum.boundaryPeakBound === 0,
                truePeak: analyzedAlbum.truePeak,
                effectiveTruePeak: analyzedAlbum.effectiveTruePeak,
                samplePeak: analyzedAlbum.samplePeak,
                boundaryPeakBound: analyzedAlbum.boundaryPeakBound,
                integratedLufs: analyzedAlbum.integratedLufs,
                scope: 'album',
                cacheDomain: 'filtered-pcm-v2'
              };
              if (Array.isArray(analyzedAlbum.tracks) && analyzedAlbum.tracks.length === albumMembers.length) {
                albumWritebackRows = analyzedAlbum.tracks;
              }
            }
          } else {
            const selected = await analysis.analyze(segment, {signal: context.signal, dsp: {
              targetRate, filters: plan.filter, checkpointStrideFrames: strideFrames}});
            context.check();
            if (isValidFilteredRow(selected)) {
              filterCheckpoints = Array.isArray(selected.checkpoints) ? selected.checkpoints : null;
              measurement = {
                silent: selected.effectiveTruePeak === 0 && selected.truePeak === 0 &&
                  selected.samplePeak === 0 && selected.boundaryPeakBound === 0,
                truePeak: selected.truePeak,
                effectiveTruePeak: selected.effectiveTruePeak,
                samplePeak: selected.samplePeak,
                boundaryPeakBound: selected.boundaryPeakBound,
                integratedLufs: selected.integratedLufs,
                scope: 'track',
                cacheDomain: 'filtered-pcm-v2'
              };
            }
          }
          const cacheableMeasurement = measurement &&
            (mode === 'off' || measurement.silent || Number.isFinite(measurement.integratedLufs));
          if (cacheableMeasurement && filterCacheEnabled && typeof loudnessCache.writeFiltered === 'function') {
            if (mode === 'album' && albumMembers && Array.isArray(albumWritebackRows)) {
              for (const [idx, member] of albumMembers.entries()) {
                const row = albumWritebackRows[idx];
                if (!member?.filter) continue;
                if (!row || typeof row !== 'object' || !Number.isFinite(row.effectiveTruePeak) || !Number.isFinite(row.samplePeak)) continue;
                if (row.checkpoints !== undefined && row.checkpoints !== null && !Array.isArray(row.checkpoints)) continue;
                if (!member?.segment?.uri || !member.segment.witness || !Number.isInteger(member.sourceRate) || member.sourceRate <= 0) continue;
                const mOutputRate = member.targetRate ?? member.sourceRate;
                const mFilterDigest = canonicalFilterDigest(member.filter);
                const mRangeHash = canonicalRangeHash(member.segment);
                if (!mRangeHash || !member.sourceLayout) continue;
                const mKey = analysisDigest(['filtered-pcm-v2', mode, helperIdentity, member.segment.uri, member.segment.witness,
                  mRangeHash, member.sourceRate, mOutputRate, member.sourceLayout, mFilterDigest, boundaryPolicy, memberKeys]);
                const mCheckpoints = Array.isArray(row.checkpoints) ? row.checkpoints : null;
                await loudnessCache.writeFiltered({
                  requestKey: mKey, helperIdentity, filterDigest: mFilterDigest, rangeHash: mRangeHash,
                  sourceRate: member.sourceRate, outputRate: mOutputRate, layout: member.sourceLayout,
                  boundaryPolicy, measurement, checkpoints: mCheckpoints
                }).catch(() => {});
                context.check();
              }
            } else {
              await loudnessCache.writeFiltered({
                requestKey, helperIdentity, filterDigest, rangeHash, sourceRate, outputRate,
                layout: probed.source.layout, boundaryPolicy, measurement, checkpoints: filterCheckpoints
              }).catch(() => {});
              context.check();
            }
          }
        }
        if (product.filters?.deemphasis === FILTER_CURVE_ID && mode === 'album' &&
            (!measurement || measurement.scope !== 'album' ||
              (!measurement.silent && !Number.isFinite(measurement.integratedLufs)))) {
          throw combinationError(output, sourceRate, preferences);
        }
        const resolved = resolvePcmPolicy({...resolution, sourceRate, filters, channels: probed.source?.channels,
          measurement, sourceKey: measurement?.sourceKey, albumKey: measurement?.key});
        if (product.filters?.deemphasis === FILTER_CURVE_ID && mode === 'album' &&
            resolved.loudness?.status !== 'planned') {
          throw combinationError(output, sourceRate, preferences);
        }
        const appliedPeq = resolved.hasAppliedProcessing && resolved.filter?.peqSpec &&
          resolved.filter.peqSpec !== '0' && product.peq
          ? {presetId: product.peq.presetId, presetName: product.peq.presetName, profileName: product.peq.profileName,
            deviceId: product.peq.deviceId, bandCount: product.peq.bandCount, preampDb: product.peq.preampDb}
          : null;
        return {plan: resolved, probed, albumMembers, continuousPeakEvidence: null, filterCheckpoints,
          checkpointBudgetReason, deemphasisIgnoredReason: product.ignoredReason, peqActive: appliedPeq};
      }
      const expectedRevision = typeof getLibraryRevision === 'function' ? getLibraryRevision() : null;
      const cacheActive = Boolean(trustedLoudnessCacheEnabled && loudnessCache && typeof loudnessCache.read === 'function');
      let measurement = null, loudnessSource = null, albumMembers = null, analyzedAlbum = null;
      if (mode === 'track') {
        const targetRate = plan.rate.quality !== null ? plan.rate.targetRate : null;
        if (cacheActive) {
          const cached = await loudnessCache.read({
            mode, segment, sourceRate, sourceLayout: probed.source.layout,
            trackId: target.entry.track.id, targetRate, expectedRevision, preferences,
            deviceId: output.id, endpoint: output
          });
          context.check();
          if (cached?.measurement) {
            const candidate = resolvePcmPolicy({...resolution, sourceRate, measurement: cached.measurement,
              sourceKey: cached.measurement.sourceKey, albumKey: cached.measurement.key});
            if (!candidate.errorCode && candidate.loudness.status === 'planned') {
              return {plan: {...candidate, loudnessSource: 'verified-cache'}, probed, albumMembers: null, continuousPeakEvidence: null};
            }
          }
        }
        const selected = plan.rate.quality !== null
          ? await measure(segment, targetRate)
          : (typeof analysis.probe === 'function' ? await measure(segment, null) : probed);
        context.check();
        measurement = projectPcmMeasurement({mode, analysis: selected, segment, sourceRate, profile: plan.measurementProfile});
        loudnessSource = 'live';
      } else if (resolveAlbum) {
        const album = await resolveAlbum(target.entry.track, context);
        context.check();
        if (!album || !integer(album.memberIndex, 0, album.members.length - 1)) {
          return {plan, probed, albumMembers: null, continuousPeakEvidence: null};
        }
        const members = [];
        for (const [index, memberTrack] of album.members.entries()) {
          const member = index === album.memberIndex ? segment : await resolveSegment(memberTrack);
          const row = index === album.memberIndex ? probed : await probeSource(member);
          context.check();
          const memberProduct = filtersAllowed && index !== album.memberIndex
            ? resolveProductFilters({track: memberTrack, output, sourceRate: row.source.rate, channels: row.source?.channels,
              segment: member, container: row.source?.container ?? null, filterPolicyOverride})
            : {filters: null};
          const memberPlan = resolvePcmPolicy({...resolution, sourceRate: row.source.rate,
            filters: memberProduct.filters, channels: row.source?.channels});
          if (memberPlan.errorCode) return {plan, probed, albumMembers: null, continuousPeakEvidence: null};
          members.push({trackId: memberTrack.id, segment: member, sourceRate: row.source.rate, sourceLayout: row.source.layout,
            profile: memberPlan.measurementProfile, targetRate: memberPlan.rate.quality !== null ? memberPlan.rate.targetRate : null,
            filter: memberPlan.hasFilter ? memberPlan.filter : null});
        }
        albumMembers = members;
        const albumHasFilteredMember = members.some(member => Boolean(member.filter));
        if (albumHasFilteredMember) {
          analyzedAlbum = await analysis.analyzeAlbum(members.map(member => member.segment), {
            signal: context.signal,
            dsp: {targetRates: members.map(member => member.targetRate),
              filtersList: members.map(member => member.filter), checkpointStrideFrames: 0}
          });
          context.check();
          if (analyzedAlbum?.cacheDomain === 'filtered-pcm-v2' && analyzedAlbum?.measurement?.scope === 'album' &&
              Number.isFinite(analyzedAlbum.integratedLufs)) {
            const currentRow = analyzedAlbum.tracks?.[album.memberIndex] ?? null;
            const peakLin = Number.isFinite(analyzedAlbum.effectiveTruePeak) ? analyzedAlbum.effectiveTruePeak
              : analyzedAlbum.truePeak;
            const truePeakDbtp = Number.isFinite(peakLin) ? (peakLin > 0 ? 20 * Math.log10(peakLin) : -180) : null;
            if (Number.isFinite(truePeakDbtp)) {
              const validHex = v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
              const albumKey = validHex(analyzedAlbum.key) ? analyzedAlbum.key
                : analysisDigest(['mixed-album', members.map(m => [m.segment.uri, m.segment.witness, m.targetRate ?? m.sourceRate, m.filter ?? null])]);
              const trackKey = validHex(currentRow?.key) ? currentRow.key
                : analysisDigest(['mixed-track', segment.uri, segment.witness, plan.measurementProfile]);
              measurement = {scope: 'album', key: albumKey, sourceKey: trackKey, profile: plan.measurementProfile,
                integratedLufs: analyzedAlbum.integratedLufs, truePeakDbtp};
              loudnessSource = 'live';
            }
          }
        } else {
          if (cacheActive) {
            const cached = await loudnessCache.read({
              mode, segment, sourceRate, sourceLayout: probed.source.layout,
              trackId: target.entry.track.id, orderedMembers: members, memberIndex: album.memberIndex,
              expectedRevision, preferences, deviceId: output.id, endpoint: output
            });
            context.check();
            if (cached?.measurement) {
              const candidate = resolvePcmPolicy({...resolution, sourceRate, measurement: cached.measurement,
                sourceKey: cached.measurement.sourceKey, albumKey: cached.measurement.key});
              if (!candidate.errorCode && candidate.loudness.status === 'planned') {
                return {plan: {...candidate, loudnessSource: 'verified-cache'}, probed, albumMembers,
                  continuousPeakEvidence: cached.analysis?.continuousPeakEvidence ?? null};
              }
            }
          }
          analyzedAlbum = await analysis.analyzeAlbum(members.map(member => member.segment),
            {signal: context.signal, dsp: {targetRates: members.map(member => member.targetRate)}});
          context.check();
          measurement = projectPcmMeasurement({mode, analysis: analyzedAlbum, segment, sourceRate,
            profile: plan.measurementProfile, orderedMembers: members, memberIndex: album.memberIndex});
          loudnessSource = 'live';
        }
      }
      const resolved = resolvePcmPolicy({...resolution, sourceRate, measurement, sourceKey: measurement?.sourceKey, albumKey: measurement?.key});
      let aligned = resolved;
      if (albumMembers?.some(member => Boolean(member.filter)) && !resolved.hasFilter &&
          resolved.loudness?.status === 'planned' && analyzedAlbum) {
        const peakLin = Number.isFinite(analyzedAlbum.effectiveTruePeak) ? analyzedAlbum.effectiveTruePeak
          : analyzedAlbum.truePeak;
        const guarded = evaluatePeakGuard({
          loudnessMode: mode, ceilingDbtp: preferences.loudness.truePeakDbtp, preampDb: 0,
          integratedLufs: measurement?.integratedLufs, targetLufs: preferences.loudness.targetLufs,
          peak: peakLin, silent: peakLin === 0
        });
        if (!guarded.errorCode && !guarded.pending && Number.isFinite(guarded.totalGain) && guarded.totalGain > 0) {
          const gainDb = 20 * Math.log10(guarded.totalGain);
          aligned = {...resolved, loudness: {...resolved.loudness, gain: guarded.totalGain, gainDb,
            requestedGainDb: guarded.requestedGainDb,
            inputTruePeakDbtp: peakLin > 0 ? 20 * Math.log10(peakLin) : -180,
            peakProtection: guarded.totalGain < guarded.D ? 'gain-limited' : 'headroom-reserved'}};
        }
      }
      const finalPlan = aligned.loudness.status === 'planned' && loudnessSource ? {...aligned, loudnessSource} : aligned;
      return {plan: finalPlan, probed, albumMembers, continuousPeakEvidence: analyzedAlbum?.continuousPeakEvidence ?? null};
    } catch (error) {
      context.check();
      if (['ERR_HIFI_FILE_CHANGED', 'ERR_HIFI_DSD', 'ERR_HIFI_DOP_MALFORMED', 'ERR_PCM_COMBINATION_UNVERIFIED'].includes(error?.code)) throw error;
      if (product.filters?.deemphasis === FILTER_CURVE_ID && mode === 'album') {
        throw combinationError(output, probedSourceRate ?? 44100, preferences);
      }
      if ((filters || requestedDeemph || requestedPeq) && !plan?.hasFilter) {
        plan = {...plan, hasFilter: true, needsPeakEvidence: true, active: false, status: 'pending-measurement'};
      }
      return {plan, probed: null, albumMembers: null, continuousPeakEvidence: null, filterCheckpoints: null};
    }
  }
  function verifyRefreshedFilterCheckpoints(fresh, pcmPolicy) {
    if (!fresh || fresh.cacheDomain !== 'filtered-pcm-v2' || fresh.measurement?.cacheDomain !== 'filtered-pcm-v2') return null;
    if (!Number.isFinite(fresh.effectiveTruePeak) || !Number.isFinite(fresh.boundaryPeakBound) ||
        !Number.isFinite(fresh.samplePeak) || fresh.effectiveTruePeak < 0 || fresh.effectiveTruePeak > 1e6 ||
        fresh.boundaryPeakBound < 0 || fresh.samplePeak < 0) return null;
    if (fresh.effectiveTruePeak + 1e-12 < fresh.samplePeak || fresh.effectiveTruePeak + 1e-12 < fresh.boundaryPeakBound) return null;
    if (fresh.truePeak !== undefined && (!Number.isFinite(fresh.truePeak) || fresh.truePeak < 0 ||
        fresh.effectiveTruePeak + 1e-12 < fresh.truePeak)) return null;
    const plannedPeak = pcmPolicy?.peakGuard?.effectivePeak;
    if (!Number.isFinite(plannedPeak) || fresh.effectiveTruePeak > plannedPeak + 1e-12) return null;
    return Array.isArray(fresh.checkpoints) ? fresh.checkpoints : null;
  }
  function prepareFilterCheckpoint(segment, pcmPolicy, checkpoints, planDigest, positionNs, output = null, holdGeneration = null) {
    if (pcmPolicy?.rate?.quality != null) {
      throw Object.assign(
        errorWith('PCM_SEEK_REOPEN_REQUIRED', '跨采样率滤波路线暂不支持连续状态随机定位。'),
        {
          recoveryOptions: buildPausedRecoveryOptions({
            pcmPolicy,
            supportedRates: supportedRatesFor(output),
            reason: 'cross-rate',
            albumLoudnessBypassed: audioPreferences.pcm.loudness.mode === 'album'
          }),
          ...(holdGeneration ? {holdGeneration} : {})
        }
      );
    }
    const sourceRate = pcmPolicy?.rate?.sourceRate;
    if (!Number.isInteger(sourceRate) || sourceRate <= 0 || !planDigest || !Array.isArray(checkpoints)) return null;
    const segStartFrame = Number((BigInt(segment.startNs) * BigInt(sourceRate) + 500_000_000n) / 1_000_000_000n);
    const targetFrame = Number((BigInt(positionNs) * BigInt(sourceRate) + 500_000_000n) / 1_000_000_000n);
    let chosen = null;
    for (const cp of checkpoints) {
      if (cp && Number.isSafeInteger(cp.frame) && cp.frame >= segStartFrame && cp.frame <= targetFrame &&
          typeof cp.stateBase64 === 'string' && (!chosen || cp.frame > chosen.frame)) {
        chosen = cp;
      }
    }
    if (!chosen) return null;
    const cpStartNs = Number((BigInt(chosen.frame) * 1_000_000_000n + BigInt(Math.floor(sourceRate / 2))) / BigInt(sourceRate));
    const pcmCheckpoint = ['1', String(chosen.frame), String(targetFrame), planDigest, chosen.stateBase64].join('|');
    return {cpStartNs, pcmCheckpoint};
  }
  function isCueTrack(track) {
    return Boolean(track && (/\.cue$/iu.test(track.path) || track.subsong > 0));
  }
  function dspSampleContiguous(previous, location) {
    return Boolean(previous?.sampleRange && location?.sampleRange &&
      previous.sampleRange.sampleRate === location.sampleRange.sampleRate &&
      previous.sampleRange.stopSample === location.sampleRange.startSample &&
      (location.startNs === previous.stopNs || location.startNs === previous.stopNs + 1));
  }
  function isDspCueContiguous(prevTarget, prevSegment, nextTarget, nextSegment) {
    const prevTrack = prevTarget?.entry?.track, nextTrack = nextTarget?.entry?.track;
    return Boolean(isCueTrack(prevTrack) && isCueTrack(nextTrack) &&
      prevTrack.path === nextTrack.path &&
      prevTrack.editionKey && nextTrack.editionKey === prevTrack.editionKey &&
      prevSegment?.stopNs >= 0 && nextSegment?.uri === prevSegment.uri &&
      nextSegment.witness && nextSegment.witness === prevSegment.witness &&
      dspSampleContiguous(prevSegment, nextSegment));
  }
  function canUseDspGapless(target, segment, output, pcmPolicy) {
    if (!dspGaplessEnabled || negotiated.dspGapless !== 1 || negotiated.pcmProcessing !== 1 || !negotiated.contiguousCue) return false;
    if (!pcmPolicy?.active || pcmPolicy.errorCode || !supportsPcmProcessing(output)) return false;
    if (/^\.(?:dsf|dff)$/iu.test(path.extname(segment.path))) return false;
    if (boundary.terminal(target) || (queue.length && !boundary.armed()) || order >= 2 || !target.playlist || !segment.witness) return false;
    if (segment.stopNs < 0 || !isCueTrack(target.entry.track) || !target.entry.track.editionKey) return false;
    if (pcmPolicy.hasFilter || pcmPolicy.hasAppliedProcessing || pcmPolicy.peakGuard?.active) return false;
    if (pcmPolicy.loudness?.mode === 'track') return false;
    if (pcmPolicy.loudness?.mode === 'album' && pcmPolicy.loudness.status !== 'planned') return false;
    return true;
  }
  function freezeDspPlan({host, output, revision, libraryRevision, target, segment, probed, pcmPolicy,
    precisionPolicy, orderedMembers, crossBoundaryPeakVerified}) {
    return Object.freeze({
      sessionId: host.sessionId,
      outputId: output.id,
      outputMode: output.mode,
      outputDevice: output.device,
      outputRevision: revision,
      libraryRevision,
      editionKey: target.entry.track.editionKey || null,
      cuePath: target.entry.track.path,
      uri: segment.uri,
      witness: segment.witness,
      rangeWitness: segment.rangeWitness ?? null,
      sourceRate: probed?.source?.rate ?? pcmPolicy.rate.sourceRate ?? null,
      channelLayout: Array.isArray(probed?.source?.layout) ? Object.freeze([...probed.source.layout]) : null,
      validBits: probed?.source?.validBits ?? null,
      outputRate: pcmPolicy.rate.quality !== null ? pcmPolicy.rate.targetRate : (pcmPolicy.rate.sourceRate ?? null),
      precisionPolicy: precisionPolicy ?? null,
      gain: pcmPolicy.loudness?.gain ?? 1,
      gainDb: pcmPolicy.loudness?.gainDb ?? 0,
      loudnessMode: pcmPolicy.loudness?.mode ?? 'off',
      loudnessStatus: pcmPolicy.loudness?.status ?? 'off',
      loudnessSource: pcmPolicy.loudnessSource ?? null,
      peakProtection: pcmPolicy.loudness?.peakProtection ?? 'off',
      truePeakDbtp: pcmPolicy.loudness?.truePeakDbtp ?? null,
      inputTruePeakDbtp: pcmPolicy.loudness?.inputTruePeakDbtp ?? null,
      dither: precisionPolicy === 'preserve' ? 'policy-default' : 'policy-quantized',
      srcQuality: pcmPolicy.rate?.quality ?? null,
      srcTargetRate: pcmPolicy.rate?.targetRate ?? null,
      crossBoundaryPeakVerified: crossBoundaryPeakVerified === true,
      orderedMembers: Object.freeze(orderedMembers.map(member => Object.freeze({
        trackId: member.trackId ?? null,
        witness: member.witness,
        startNs: member.startNs,
        stopNs: member.stopNs,
        rangeWitness: member.rangeWitness ?? null,
        editionKey: member.editionKey ?? null
      }))),
      wire: encodePcmPlan(pcmPolicy)
    });
  }
  function dspPlanMatchesCurrent(frozen, {host, output, revision, libraryRevision, precisionPolicy, target, segment}) {
    return Boolean(frozen && host && output &&
      frozen.sessionId === host.sessionId &&
      frozen.outputId === output.id &&
      frozen.outputMode === output.mode &&
      frozen.outputDevice === output.device &&
      frozen.outputRevision === revision &&
      frozen.libraryRevision === libraryRevision &&
      frozen.precisionPolicy === (precisionPolicy ?? null) &&
      frozen.editionKey === (target.entry.track.editionKey || null) &&
      frozen.cuePath === target.entry.track.path &&
      frozen.uri === segment.uri &&
      frozen.witness === segment.witness &&
      frozen.rangeWitness === (segment.rangeWitness ?? null));
  }
  function validateFrozenProcessing(observed, frozen, pcmPolicy) {
    const expectedLoudness = pcmPolicy.loudness?.status === 'planned' ? pcmPolicy.loudness.mode : 'off';
    const expectedOutputRate = pcmPolicy.rate?.quality !== null ? pcmPolicy.rate.targetRate : frozen.sourceRate;
    const expectedGain = expectedLinearGainApplied(pcmPolicy);
    if ((frozen.sourceRate !== null && observed.sourceRate !== frozen.sourceRate) ||
        (expectedOutputRate !== null && observed.outputRate !== expectedOutputRate) ||
        observed.loudness !== expectedLoudness ||
        observed.srcApplied !== (pcmPolicy.rate?.quality !== null) ||
        observed.gainApplied !== expectedGain) {
      throw protocolError();
    }
  }
  function continuationKind(target, segment) {
    if (boundary.terminal(target) || (queue.length && !boundary.armed()) || order >= 2 || !target.playlist || !segment.witness) return null;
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
  function trackRequiresDeemphasis(track) {
    return Boolean(deemphasisEnabled && process.env.STILL_PCM_FILTERS !== '0' &&
      audioPreferences.deemphasisPolicy === 'confirmed-apply' &&
      !(typeof abxActive === 'function' && abxActive() === true) &&
      track?.preEmphasis?.override === 'apply' &&
      track?.preEmphasis?.overrideStale !== true);
  }
  async function findContinuations(kind, target, segment, context, limit = kind === 'cue' ? MAX_CUE_CONTINUATIONS : MAX_FILE_CONTINUATIONS, dspActive = false) {
    if (!kind || target.index + 1 >= target.playlist.entries.length) return [];
    const rows = [];
    let expired = false, timer;
    const deadline = new Promise(resolve => {timer = setTimeout(() => {expired = true; resolve();}, CONTINUATION_LOOKAHEAD_MS);});
    const verify = async () => {
      let previous = segment;
      let previousTarget = target;
      const end = Math.min(target.playlist.entries.length, target.index + 1 + limit);
      const anchorPath = target.entry.track.path;
      const matches = (prevT, prevS, nextT, nextS) => dspActive
        ? isDspCueContiguous(prevT, prevS, nextT, nextS)
        : continues(kind, prevS, nextS);
      if (kind === 'cue' && typeof resolveCueBatch === 'function' && isCueTrack(target.entry.track)) {
        const sameSheet = [];
        for (let index = target.index + 1; index < end; index++) {
          const next = targetFor(target.playlist, index);
          if (next.entry.track.path !== anchorPath || !boundary.allows(sameSheet.at(-1) || target, next)) break;
          if (trackRequiresDeemphasis(next.entry.track)) break;
          if (dspActive && next.entry.track.editionKey !== target.entry.track.editionKey) break;
          sameSheet.push(next);
        }
        if (sameSheet.length) {
          try {
            const resolved = await resolveCueBatch(sameSheet.map(({entry}) => entry.track));
            for (const [index, location] of resolved.entries()) {
              if (expired || !sameSheet[index] || (!dspActive && continuationKind(target, segment) !== kind) ||
                  !boundary.allows(rows.at(-1)?.target || target, sameSheet[index])) break;
              const decoded = decodeSegment(location);
              if (previous.stopNs < 0 || !matches(previousTarget, previous, sameSheet[index], decoded)) break;
              context.check();
              rows.push({target: sameSheet[index], segment: decoded});
              previous = decoded;
              previousTarget = sameSheet[index];
            }
          } catch {context.check();}
          if (rows.length || expired) return;
        }
      }
      for (let index = target.index + 1; index < end; index++) {
        context.check();
        const next = targetFor(target.playlist, index);
        if (!boundary.allows(rows.at(-1)?.target || target, next)) break;
        if (trackRequiresDeemphasis(next.entry.track)) break;
        if (kind === 'cue' ? previous.stopNs < 0 : fileTrack(next.entry.track) !== previous.pcmFile) break;
        if (dspActive && (next.entry.track.path !== anchorPath || next.entry.track.editionKey !== target.entry.track.editionKey)) break;
        let location;
        try {location = await resolveSegment(next.entry.track);}
        catch {break;}
        if (expired || (!dspActive && continuationKind(target, segment) !== kind) || !matches(previousTarget, previous, next, location)) break;
        context.check();
        rows.push({target: next, segment: location});
        previous = location;
        previousTarget = next;
      }
    };
    try {await Promise.race([verify(), deadline]); context.check(); return rows;}
    finally {clearTimeout(timer);}
  }
  function commitLoad(load) {
    if (boundary.armed() && current?.entry !== load.entry && (!current || !boundary.allows(current, load))) boundary.reset();
    current = load; ended = null; pausedHold = null;
    bookmark?.deferProgress();
    bookmark?.clear(id => id !== load.entry.track.id);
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
  function continuationLoad(host, target, segment, output, kind, remaining, fileRun, precisionPolicy, minimumGeneration,
    pcmPolicy = null, frozenDspPlan = null) {
    const token = ++tokenCounter;
    return {token, ...target, output, segment, kind, remaining, fileRun, precisionPolicy, minimumGeneration,
      pcmPolicy, frozenDspPlan, proof: digest([host.sessionId, token, target.entry.id])};
  }
  function packContinuations(host, load, next, fields, bytes) {
    const prepared = [];
    for (let index = 0; index < next.length; index++) {
      const track = next[index], {segment} = track, id = tokenCounter + 1;
      const previous = prepared.at(-1) || load.remaining.at(-1) || load;
      if (!boundary.allows(previous, track.target)) break;
      if (load.pcmPolicy?.active && !isDspCueContiguous(previous, previous.segment, track.target, segment)) break;
      const following = next[index + 1]?.segment;
      const wireStop = load.kind === 'cue' && following && sampleContiguous(segment, following) ? following.startNs : segment.stopNs;
      const field = load.kind === 'files' ? [id, encodeNativeText(segment.uri), encodeNativeText(segment.witness)].join(':') :
        [id, segment.startNs, wireStop].join(':');
      bytes += field.length + 1;
      if (bytes > MAX_LINE) break;
      prepared.push(continuationLoad(host, track.target, segment, load.output, load.kind, load.remaining, load.fileRun,
        load.precisionPolicy, load.minimumGeneration, load.pcmPolicy ?? null, load.frozenDspPlan ?? null));
      fields.push(field);
    }
    return prepared;
  }
  function refillFilePlan(host, load, restart = false) {
    const {fileRun, remaining} = load;
    const tail = remaining.at(-1) || (restart ? load : null);
    if (editingLibrary || boundary.terminal(tail) || !negotiated.gaplessRefill || !fileRun || fileRun.closed || fileRun.work || !autoAllowed || !tail ||
        remaining.length > FILE_REFILL_THRESHOLD || tail.index + 1 >= load.playlist.entries.length) return;

    const context = makeContext();
    const ready = () => host === connection && current?.fileRun === fileRun && activeState(native.state) &&
      !editingLibrary && (remaining.at(-1) || (restart ? load : null)) === tail && !fileRun.closed && autoAllowed && continuationKind(tail, tail.segment) === 'files';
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
  function verifyPausedBookmark(row, segment, position, output, volume) {
    const sampleRate = segment.sampleRange?.sampleRate || row?.signalPath?.source.sampleRate;
    if (!row?.signalPath || row.signalPath.mode !== output.mode || row.pcmProcessing || row.dsdTransport ||
        !integer(sampleRate, 1) || row.signalPath.source.sampleRate !== sampleRate) throw bookmarkUnverified();
    checkAppliedVolume(row, volume);
    const stop = segment.stopNs < 0 ? row.durationNs : row.durationNs < 0 ? segment.stopNs : Math.min(segment.stopNs, row.durationNs);
    if (row.positionNs < position) throw bookmarkUnverified();
    const difference = BigInt(row.positionNs - position);
    if (stop <= position || row.positionNs >= stop ||
        difference * BigInt(sampleRate) > BigInt(NS)) throw bookmarkUnverified();
    if (segment.sampleRange) {
      const {startSample, stopSample} = segment.sampleRange;
      const frame = (BigInt(row.positionNs) * BigInt(sampleRate) + BigInt(NS - 1)) / BigInt(NS);
      if (frame < BigInt(startSample) || frame >= BigInt(stopSample)) throw bookmarkUnverified();
    }
    return Math.ceil(NS / sampleRate);
  }

  async function openNative(host, output, target, segment, kind, next, context, pcmPolicy = null, paused = false, openStartNs = segment.startNs,
    restore, dspMeta = null) {
    const remaining = [];
    const dsdWire = dsdField(output, segment);
    const effectiveKind = dsdWire ? null : kind;
    const effectiveNext = dsdWire ? [] : next;
    const fileRun = effectiveKind === 'files' ? {closed: false, work: null} : null;
    const precisionPolicy = output.mode === 'wasapi-exclusive' ? audioPreferences.precisionPolicy : null;
    const minimumGeneration = lastSubmission ? BigInt(lastSubmission.generation) + 1n : 1n;
    const openingRevision = outputRevision;
    const frozenDspPlan = !dsdWire && pcmPolicy?.active && effectiveKind === 'cue' && effectiveNext.length > 0
      ? freezeDspPlan({
        host, output, revision: openingRevision,
        libraryRevision: dspMeta?.libraryRevision ?? null,
        target, segment, probed: dspMeta?.probed ?? null, pcmPolicy, precisionPolicy,
        orderedMembers: [
          {trackId: target.entry.track.id, witness: segment.witness, startNs: segment.startNs,
            stopNs: segment.stopNs, rangeWitness: segment.rangeWitness ?? null, editionKey: target.entry.track.editionKey},
          ...effectiveNext.map(row => ({trackId: row.target.entry.track.id, witness: row.segment.witness,
            startNs: row.segment.startNs, stopNs: row.segment.stopNs, rangeWitness: row.segment.rangeWitness ?? null,
            editionKey: row.target.entry.track.editionKey}))
        ],
        crossBoundaryPeakVerified: dspMeta?.crossBoundaryPeakVerified === true
      })
      : null;
    const load = continuationLoad(host, target, segment, output, effectiveKind, remaining, fileRun, precisionPolicy, minimumGeneration,
      pcmPolicy, frozenDspPlan), {token} = load;
    load.dsd = Boolean(dsdWire);
    load.openStartNs = openStartNs;
    load.outputRevision = openingRevision;
    load.deemphasisIgnoredReason = dspMeta?.deemphasisIgnoredReason ?? null;
    load.peqActive = dspMeta?.peqActive ?? null;
    load.peqIgnoredReason = dspMeta?.peqIgnoredReason ?? null;
    load.probed = dspMeta?.probed ?? null;
    load.filterPolicyOverride = dspMeta?.filterPolicyOverride ?? null;
    load.checkpointBudgetReason = dspMeta?.checkpointBudgetReason ?? null;
    if (dspMeta?.crossBoundaryPeakVerified === false) load.crossBoundaryPeakVerified = false;
    if (paused && (dsdWire || pcmPolicy?.active)) throw errorWith('STILL_PAUSED_RANGE_UNSUPPORTED', '请恢复播放后再定位此音频。');
    const pcmWire = encodePcmPlan(pcmPolicy);
    const pcmField = pcmWire ? 'pcm=' + encodeNativeText(pcmWire) : null;
    load.filterCheckpoints = Array.isArray(dspMeta?.filterCheckpoints) ? dspMeta.filterCheckpoints : null;
    load.filterPlanDigest = pcmWire && pcmPolicy?.hasFilter ? pcmWire.split('|')[11] : null;
    const rawCheckpoint = typeof dspMeta?.pcmCheckpoint === 'string' ? dspMeta.pcmCheckpoint :
      typeof restore?.pcmCheckpoint === 'string' ? restore.pcmCheckpoint : null;
    const checkpointField = pcmField && pcmPolicy?.hasFilter && pcmPolicy.rate?.quality == null && rawCheckpoint
      ? 'checkpoint=' + encodeNativeText(rawCheckpoint) : null;
    const policyField = precisionPolicy && negotiated.precisionPolicy === 1 ? `precision=${precisionPolicy}` : null;
    const {uri, stopNs, witness} = segment;
    const wireStopNs = effectiveKind === 'cue' && effectiveNext.length && sampleContiguous(segment, effectiveNext[0].segment)
      ? effectiveNext[0].segment.startNs : stopNs;
    const {volume} = gain();
    const args = [token, encodeNativeText(uri), openStartNs, wireStopNs, encodeNativeText(output.id), volume];
    if (witness !== undefined) args.push(encodeNativeText(witness));
    const fields = effectiveKind === 'files' ? ['files'] : [];
    const bytes = Buffer.byteLength([Number.MAX_SAFE_INTEGER, 'open', ...args].join('\t')) + 1 +
      (fields.length ? 1 + fields[0].length : 0) + (pcmField ? 1 + pcmField.length : 0) +
      (checkpointField ? 1 + checkpointField.length : 0) +
      (dsdWire ? 1 + dsdWire.length : 0) + (paused ? 9 : 0) + (policyField ? 1 + policyField.length : 0);
    remaining.push(...packContinuations(host, load, effectiveNext, fields, bytes));
    if (!remaining.length && load.frozenDspPlan) load.frozenDspPlan = null;
    if (remaining.length) args.push(fields.join(','));
    if (pcmField) args.push(pcmField);
    if (checkpointField) args.push(checkpointField);
    if (dsdWire) args.push(dsdWire);
    if (paused) args.push('paused=1');
    if (policyField) args.push(policyField);
    const attempt = {load, pendingEvent: null, private: Boolean(restore)};
    let releaseWork, verificationTimer, rejectVerification;
    const releaseAttempt = () => {
      releaseWork ||= proveReleased();
      releaseWork.catch(() => {});
      return releaseWork;
    };
    const abortAttempt = () => {rejectVerification?.(cancelled()); void releaseAttempt();};
    if (restore) attempt.abort = abortAttempt;
    const prevEpoch = native.epoch;
    const prevHealth = outputHealth;
    opening = attempt; spectrumBlocked = true; clearFrame();
    // Invalidate any prior stop receipt before submitting a new native open so a
    // transport/protocol fault can never reuse an earlier pause receipt as released.
    releaseEvidence = null;
    try {
      const openingWork = request(host, 'open', args, row => {
        if (!row.ok) {
          if (!restore) acknowledgeError(row, host, 'open-error');
          return;
        }
        const observed = decodeState(row, negotiated);
        const endedDsd = dsdWire && observed.state === 'stopped' && observed.released && observed.dsdTransport?.eos;
        if (observed.token !== token || (!endedDsd && observed.state !== (paused ? 'paused' : 'playing')) || observed.epoch < 1)
          throw protocolError();
        checkAppliedVolume(observed, volume);
        if (restore) {attempt.observed = observed; return;}
        applyNative(observed, host, 'open');
        if (!checkStillCurrent(context)) return;
        const prevToken = current?.token ?? null;
        commitLoad(load); opening = null; autoAllowed = true;
        boundaryHealth.record({
          kind: 'open',
          fromToken: prevToken,
          toToken: token,
          fromEpoch: prevEpoch,
          toEpoch: observed.epoch,
          reusedOutput: false,
          processing: pcmPolicy ? {
            active: Boolean(pcmPolicy.active),
            hasFilter: Boolean(pcmPolicy.hasFilter),
            srcApplied: Boolean(observed.pcmProcessing?.srcApplied),
            gainApplied: Boolean(observed.pcmProcessing?.gainApplied)
          } : null,
          beforeHealth: prevHealth,
          afterHealth: outputHealth
        });
        setError(null); spectrumBlocked = false;
        if (attempt.pendingEvent) receiveEvent(host, attempt.pendingEvent);
      });
      if (restore) context.signal.addEventListener('abort', abortAttempt, {once: true});
      await openingWork;
      if (restore) {
        const interrupted = new Promise((_, reject) => {rejectVerification = reject;});
        interrupted.catch(() => {});
        verificationTimer = setTimeout(() => {
          rejectVerification(bookmarkUnverified());
          void releaseAttempt();
        }, 4000);
        const withinBarrier = work => Promise.race([work, interrupted]);
        const verify = () => {
          context.check();
          restore.verify?.();
          bookmark.check(restore.row);
          const device = selectedDevice();
          if (host !== connection || host.failure() || host.exitEvidence() || outputRevision !== openingRevision ||
              device?.id !== output.id || device.mode !== output.mode || device.device !== output.device ||
              gain().volume !== volume || attempt.pendingEvent || releaseWork) throw bookmarkUnverified();
        };
        verify();
        const pausedOpen = attempt.observed;
        const pausedEpoch = pausedOpen.epoch;
        // In the v1.3.0 helper, seek_paused calls range_guard_set and requires wait_state(PAUSED) to succeed.
        // positionNs === openStartNs can come from either a paused query or the value cached by seek_paused.
        // Recheck the paused session and require the playing window below. PR3 can extend protocol:1
        // with optional positionObserved or pausedPositionQueryOk for independent readback evidence.
        const frameNs = verifyPausedBookmark(pausedOpen, segment, openStartNs, output, volume);
        let pausedSession;
        await withinBarrier(request(host, 'state', [], row => {
          if (row.ok) pausedSession = decodeState(row, negotiated);
        }));
        verify();
        if (pausedSession?.token !== token || pausedSession.epoch !== pausedEpoch || pausedSession.state !== 'paused') {
          throw bookmarkUnverified();
        }
        const checked = await withinBarrier(resolveSegment(target.entry.track));
        if (bookmarkStart(restore.row, target.entry.track, checked) !== openStartNs) throw bookmarkUnverified();
        await withinBarrier(readOutputs(host));
        verify();
        let started;
        const resumeAt = monotonicClock();
        await withinBarrier(request(host, 'resume', [], row => {
          if (row.ok) started = decodeState(row, negotiated);
        }));
        verify();
        const elapsedNs = Math.ceil((monotonicClock() - resumeAt) * 1e6);
        if (started?.token !== token || started.state !== 'playing' || started.epoch !== pausedEpoch + 1 ||
            !integer(elapsedNs) || started.signalPath?.mode !== output.mode || started.positionNs < segment.startNs ||
            started.positionNs < openStartNs - frameNs || started.positionNs > openStartNs + elapsedNs + frameNs ||
            (segment.stopNs >= 0 && started.positionNs >= segment.stopNs)) throw bookmarkUnverified();
        checkAppliedVolume(started, volume);
        applyNative(started, host, 'resume-bookmark');
        commitLoad(load);
        opening = null;
        autoAllowed = true;
        setError(null);
        spectrumBlocked = false;
      }
      if (!checkStillCurrent(context)) {
        // The physical occurrence can advance even before a cancelled open's compensating stop.
        if (native.token === attempt.load.token && !native.released) await stopNative(host);
        throw cancelled();
      }
      publish(); return snapshot();
    } catch (error) {
      if (restore) await releaseAttempt();
      throw error;
    } finally {
      clearTimeout(verificationTimer);
      if (restore) context.signal.removeEventListener('abort', abortAttempt);
      if (opening === attempt) opening = null;
      spectrumBlocked = false;
    }
  }
  async function start(target, context, guard = () => true, {resume, verifyResume, hold, restartFromStart = false, allowFilterChange = false, filterPolicyOverride = null, preserveHoldOnFailure = null} = {}) {
    context.check();
    if (!hold && !preserveHoldOnFailure) pausedHold = null;
    if (hold) {
      await initialize({refreshOutputs: true}); context.check();
      const device = selectedDevice();
      if (!device || device.id !== hold.load.output.id || device.mode !== hold.load.output.mode || device.device !== hold.load.output.device)
        throw errorWith('STILL_OUTPUT_DISCONNECTED', '暂停前的音频设备已断开。');
    }
    const segment = await resolveSegment(target.entry.track);
    context.check();
    if (hold) {
      const saved = hold.load.segment;
      if (['uri', 'witness', 'rangeWitness', 'startNs', 'stopNs'].some(key => segment[key] !== saved[key])) {
        if (pausedHold === hold) {pausedHold = null; publish();}
        throw CONTEXT_CHANGED();
      }
    }
    // The helper seeks before GST_STATE_PLAYING and passes start_ns to the DSD driver.
    // Keep segment.startNs unchanged: the UI timeline remains subsong-relative.
    const openStartNs = (hold && !restartFromStart) ? Math.min(hold.positionNs, segmentEnd(segment, hold.durationNs) - 1)
      : resume ? bookmarkStart(resume, target.entry.track, segment) : segment.startNs;
    context.check();
    // Native open resolves the system default sink itself. Explicit endpoints
    // still need a fresh availability check before replacing existing playback.
    if (!hold) {await initialize({refreshOutputs: selection?.mode !== 'default'}); context.check();}
    const host = connection;
    const resolvedOutput = selectedDevice();
    const effectiveFilterOverride = filterPolicyOverride ?? hold?.load?.filterPolicyOverride ?? null;
    let pcmMeta = null;
    try {pcmMeta = resolvedOutput ? await planPcm(segment, target, resolvedOutput, context, {filterPolicyOverride: effectiveFilterOverride}) : null;}
    catch (error) {
      if (error?.code === 'ERR_PCM_COMBINATION_UNVERIFIED') {setError(error); publish();}
      throw error;
    }
    const pcmPolicy = pcmMeta?.plan ?? null;
    const confirmedPre = target?.entry?.track?.preEmphasis?.override === 'apply' &&
      target?.entry?.track?.preEmphasis?.overrideStale !== true;
    const ignoredReason = pcmMeta?.deemphasisIgnoredReason ??
      (confirmedPre ? (/^\.(?:dsf|dff)$/iu.test(path.extname(segment.path)) ? 'dsd'
        : (typeof abxActive === 'function' && abxActive() === true ? 'abx'
          : (!deemphasisEnabled || process.env.STILL_PCM_FILTERS === '0' ? 'disabled'
            : (audioPreferences.deemphasisPolicy !== 'confirmed-apply' ? 'detect-only'
              : (effectiveFilterOverride === 'bypass-once' ? 'bypass-once'
                : (resolvedOutput && resolvedOutput.mode !== 'wasapi-exclusive' ? 'not-wasapi' : null)))))) : null);
    context.check();
    const initialLibraryRevision = typeof getLibraryRevision === 'function' ? getLibraryRevision() : null;
    const dspGaplessCandidate = Boolean(!resume && !hold && !pcmPolicy?.errorCode && pcmPolicy?.active &&
      canUseDspGapless(target, segment, resolvedOutput, pcmPolicy));
    let kind = resume || hold || pcmPolicy?.errorCode ? null
      : pcmPolicy?.active ? (dspGaplessCandidate ? 'cue' : null)
        : continuationKind(target, segment);
    // The future decoded rate is not yet known. With a fixed rule or loudness
    // preference, open each independent file; adjacent CUE has the same source.
    const settings = audioPreferences.pcm;
    const unverifiedNextFile = kind === 'files' && (settings.loudness.mode !== 'off' ||
      settings.rateRules.some(rule => rule.deviceId === resolvedOutput?.id && rule.mode === 'fixed'));
    let next = unverifiedNextFile ? [] : await findContinuations(kind, target, segment, context, undefined, dspGaplessCandidate);
    let crossBoundaryPeakVerified = null;
    if (kind === 'cue' && pcmPolicy?.active && next.length > 0 && pcmPolicy.rate.quality !== null) {
      if (!continuousSrcCueEnabled) {
        crossBoundaryPeakVerified = false;
        kind = null;
        next = [];
      } else {
        const runSegments = [segment, ...next.map(row => row.segment)];
        const sourceRate = pcmMeta?.probed?.source?.rate ?? pcmPolicy.rate.sourceRate;
        const sourceLayout = pcmMeta?.probed?.source?.layout ?? null;
        let peakEvidence = pcmMeta?.continuousPeakEvidence ?? null;
        if (!peakEvidence && typeof resolveContinuousPeakEvidence === 'function') {
          try {
            peakEvidence = await resolveContinuousPeakEvidence({segments: runSegments, pcmPolicy, sourceRate, sourceLayout, context});
          } catch (error) {
            context.check();
            if (error?.code === 'STILL_CANCELLED') throw error;
            peakEvidence = null;
          }
          context.check();
        }
        if (hasCrossBoundaryPeakEvidence({pcmPolicy, segments: runSegments, sourceRate, sourceLayout, evidence: peakEvidence})) {
          crossBoundaryPeakVerified = true;
        } else {
          crossBoundaryPeakVerified = false;
          kind = null;
          next = [];
        }
      }
    }
    if (context.waitForVolume) await context.waitForVolume();
    // Refresh missing same-rate checkpoints outside the serial write() lane so
    // pause/stop/next remain immediately preemptable.
    let preloadedCheckpoints = pcmMeta?.filterCheckpoints ?? null;
    const needsStartCheckpoint = Boolean((hold && !restartFromStart) || openStartNs > segment.startNs);
    if (pcmPolicy?.hasFilter && pcmPolicy.active && needsStartCheckpoint && pcmPolicy.rate?.quality == null) {
      const prePlanWire = encodePcmPlan(pcmPolicy);
      const prePlanDigest = prePlanWire ? prePlanWire.split('|')[11] : null;
      if (!preloadedCheckpoints?.length && hold && segment.witness && hold.load.filterPlanDigest === prePlanDigest) {
        preloadedCheckpoints = hold.load.filterCheckpoints;
      }
      const existingCp = prepareFilterCheckpoint(segment, pcmPolicy, preloadedCheckpoints, prePlanDigest, openStartNs, resolvedOutput);
      if (!existingCp && analysis) {
        const durationSec = Number.isFinite(target?.entry?.track?.duration) && target.entry.track.duration > 0
          ? target.entry.track.duration
          : (segment.stopNs > segment.startNs ? (segment.stopNs - segment.startNs) / NS : null);
        const stridePlan = planCheckpointStride({
          sourceRate: pcmPolicy.rate.sourceRate,
          targetRate: null,
          totalFrames: probedTotalFrames(pcmMeta?.probed),
          durationSec,
          channels: pcmMeta?.probed?.source?.channels ?? 2,
          filter: pcmPolicy.filter
        });
        if (stridePlan.supported && stridePlan.strideFrames > 0) {
          const fresh = await analysis.analyze(segment, {signal: context.signal, fresh: true,
            dsp: {targetRate: null, filters: pcmPolicy.filter, checkpointStrideFrames: stridePlan.strideFrames}}).catch(() => null);
          context.check();
          const verifiedCheckpoints = verifyRefreshedFilterCheckpoints(fresh, pcmPolicy);
          if (verifiedCheckpoints) preloadedCheckpoints = verifiedCheckpoints;
        }
      }
    }
    return write(context, async () => {
      if (!guard() || (target.queued && queue[0] !== target.entry)) return null;
      if (status !== 'ready' || host !== connection) throw errorWith('STILL_GSTREAMER_UNAVAILABLE', '本地 GStreamer 播放进程不可用。');
      if (uncertain()) throw errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '上次播放的音频输出仍待核验。');
      const output = selectedDevice();
      if (!output) throw preferenceError || errorWith('STILL_OUTPUT_DISCONNECTED', '已选音频设备不可用。');
      if (resolvedOutput?.id !== output.id) throw errorWith('PCM_DEVICE_CHANGED', '输出设备已改变，请重新播放。');
      if (pcmPolicy?.errorCode) {
        const error = errorWith(pcmPolicy.errorCode, pcmPolicy.errorCode === 'PCM_INVALID_PLAN'
          ? 'PEQ 参数超出当前采样率安全范围（如频点超过 0.45×采样率），请调整预设或关闭 PEQ。'
          : '所选设备无法使用此采样率配置。');
        setError(error); publish(); throw error;
      }
      if ((pcmPolicy?.hasFilter && !pcmPolicy.active) ||
          (hold?.load.pcmPolicy?.hasFilter && !pcmPolicy?.hasFilter && !allowFilterChange && effectiveFilterOverride !== 'bypass-all-filters-once')) {
        const error = errorWith('PCM_PEAK_EVIDENCE_REQUIRED', '未能取得滤波后的真峰安全证据，已拒绝播放。');
        setError(error); publish(); throw error;
      }
      const expectedRestartPolicy = hold?.recoveryPolicy || (hold?.load.pcmPolicy?.hasFilter ? hold.load.pcmPolicy : null);
      const expectedRestartDigest = hold?.recoveryPolicy ? (hold.recoveryPlanDigest ?? null) : (hold?.load.filterPlanDigest ?? null);
      if (hold && restartFromStart && expectedRestartPolicy?.hasFilter) {
        const nextPlanWire = encodePcmPlan(pcmPolicy);
        const nextPlanDigest = nextPlanWire ? nextPlanWire.split('|')[11] : null;
        if (nextPlanDigest !== expectedRestartDigest ||
            pcmPolicy?.rate?.targetRate !== expectedRestartPolicy.rate?.targetRate ||
            pcmPolicy?.rate?.quality !== expectedRestartPolicy.rate?.quality) {
          throw CONTEXT_CHANGED();
        }
      }
      const currentLibraryRevision = typeof getLibraryRevision === 'function' ? getLibraryRevision() : null;
      const canPlan = kind && (pcmPolicy?.active
        ? canUseDspGapless(target, segment, output, pcmPolicy) && currentLibraryRevision === initialLibraryRevision
        : continuationKind(target, segment) === kind);
      const planned = canPlan ? next : [];
      const effectiveKind = planned.length ? kind : null;
      const dspMeta = pcmPolicy?.active
        ? {probed: pcmMeta?.probed ?? null, albumMembers: pcmMeta?.albumMembers ?? null,
          crossBoundaryPeakVerified, libraryRevision: initialLibraryRevision,
          filterCheckpoints: preloadedCheckpoints, checkpointBudgetReason: pcmMeta?.checkpointBudgetReason ?? null,
          deemphasisIgnoredReason: ignoredReason,
          peqActive: pcmMeta?.peqActive ?? null, peqIgnoredReason: pcmMeta?.peqIgnoredReason ?? null,
          filterPolicyOverride: effectiveFilterOverride}
        : (ignoredReason || pcmMeta?.peqIgnoredReason || effectiveFilterOverride || pcmMeta?.checkpointBudgetReason
          ? {deemphasisIgnoredReason: ignoredReason, peqIgnoredReason: pcmMeta?.peqIgnoredReason ?? null,
            filterPolicyOverride: effectiveFilterOverride, checkpointBudgetReason: pcmMeta?.checkpointBudgetReason ?? null}
          : null);
      let effectiveOpenStartNs = openStartNs;
      if (pcmPolicy?.hasFilter && needsStartCheckpoint) {
        const planWire = encodePcmPlan(pcmPolicy);
        const planDigest = planWire ? planWire.split('|')[11] : null;
        if (!dspMeta.filterCheckpoints?.length && hold && segment.witness && hold.load.filterPlanDigest === planDigest)
          dspMeta.filterCheckpoints = hold.load.filterCheckpoints;
        let cpInfo = null;
        try {
          cpInfo = prepareFilterCheckpoint(segment, pcmPolicy, dspMeta?.filterCheckpoints, planDigest, openStartNs, output, hold?.holdGeneration ?? null);
        } catch (cpErr) {
          if (cpErr?.code === 'PCM_SEEK_REOPEN_REQUIRED') {
            if (hold && pausedHold === hold && Array.isArray(cpErr.recoveryOptions)) {
              hold.recoveryOptions = cpErr.recoveryOptions;
              hold.recoveryPolicy = pcmPolicy;
              hold.recoveryPlanDigest = planDigest;
            }
            setError(cpErr); publish();
          }
          throw cpErr;
        }
        if (!cpInfo) {
          const recoveryOpts = buildPausedRecoveryOptions({
            pcmPolicy,
            supportedRates: supportedRatesFor(output),
            reason: pcmPolicy.rate?.quality != null ? 'cross-rate' : 'missing-checkpoint',
            albumLoudnessBypassed: audioPreferences.pcm.loudness.mode === 'album'
          });
          if (hold && pausedHold === hold) {
            hold.recoveryOptions = recoveryOpts;
            hold.recoveryPolicy = pcmPolicy;
            hold.recoveryPlanDigest = planDigest;
          }
          const error = Object.assign(
            errorWith('PCM_SEEK_REOPEN_REQUIRED', '缺少可核验的滤波检查点，无法从当前位置安全续听。'),
            {
              recoveryOptions: recoveryOpts,
              ...(hold?.holdGeneration ? {holdGeneration: hold.holdGeneration} : {})
            }
          );
          setError(error); publish(); throw error;
        }
        effectiveOpenStartNs = cpInfo.cpStartNs;
        if (dspMeta) dspMeta.pcmCheckpoint = cpInfo.pcmCheckpoint;
      }
      try {
        if (resume) {bookmark.check(resume); verifyResume?.();}
        const privateResume = resume && !pcmPolicy?.active && !/\.(?:dsf|dff)$/iu.test(segment.path) &&
          !/dsd|dst/iu.test(target.entry.track.codec || '');
        try {
          return await openNative(host, output, target, segment, effectiveKind, planned, context, pcmPolicy, Boolean(privateResume),
            effectiveOpenStartNs, privateResume ? {row: resume, verify: verifyResume} : undefined, dspMeta);
        }
        catch (error) {
          context.check();
          if (!planned.length || error.code !== 'CONTINUATION_UNSUPPORTED' || error.released !== true) throw error;
          if (!guard()) return null;
          return await openNative(host, output, target, segment, null, [], context, pcmPolicy, false, effectiveOpenStartNs, undefined, dspMeta);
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
    if (editingLibrary || !autoAllowed || !ended || explicit || autoTask || closed || boundary.terminal(ended)) return;
    const anchor = ended, context = makeContext();
    const work = Promise.resolve().then(() => {context.check(); return advance(1, context, true);}).then(() => {
      if (checkStillCurrent(context) && ended === anchor) ended = null;
    }, error => {
      if (checkStillCurrent(context) && error.code !== 'STILL_CANCELLED') {if (ended === anchor) ended = null; setError(error); publish();}
    });
    autoTask = work;
    work.finally(() => {
      if (autoTask !== work) return;
      autoTask = null;
      kickAuto();
      if (!autoTask && !hasActiveExclusive() && checkStillCurrent(context)) publish();
    }).catch(() => {});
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
    const isDsp = Boolean(next.pcmPolicy?.active);
    if (isDsp) {
      const currentLibraryRevision = typeof getLibraryRevision === 'function' ? getLibraryRevision() : null;
      if (!next.frozenDspPlan || load.frozenDspPlanInvalidated || !dspGaplessEnabled ||
          negotiated.dspGapless !== 1 || negotiated.pcmProcessing !== 1 ||
          !dspPlanMatchesCurrent(next.frozenDspPlan, {
            host, output: selectedDevice(), revision: outputRevision,
            libraryRevision: currentLibraryRevision,
            precisionPolicy: audioPreferences.precisionPolicy,
            target: next, segment: next.segment
          })) {
        throw protocolError();
      }
    }
    const transitionProcessing = isDsp && negotiated.pcmProcessing === 1
      ? decodeProcessing(event.pcmProcessing, token, epoch)
      : null;
    if (isDsp && transitionProcessing) {
      validateFrozenProcessing(transitionProcessing, next.frozenDspPlan, next.pcmPolicy);
    }
    const transitionAbLoop = negotiated.abLoop === 1 && event.abLoop !== undefined
      ? decodeAbLoop(event.abLoop, negotiated)
      : null;
    const prevEpoch = native.epoch;
    const prevHealth = outputHealth;
    load.remaining.shift();
    if (committed) commitLoad(next);
    else opening.load = next;
    applyNative({...native, token, epoch, positionNs, durationNs, signalPath: null, submittedSignalPath: null,
      outputHealth: null, pcmProcessing: transitionProcessing, abLoop: transitionAbLoop}, host, 'transition');
    boundaryHealth.record({
      kind: isDsp ? 'dsp-transition' : 'transition',
      fromToken: previousToken,
      toToken: token,
      fromEpoch: prevEpoch,
      toEpoch: epoch,
      reusedOutput: true,
      processing: next.pcmPolicy ? {
        active: Boolean(next.pcmPolicy.active),
        hasFilter: Boolean(next.pcmPolicy.hasFilter),
        srcApplied: Boolean(transitionProcessing?.srcApplied),
        gainApplied: Boolean(transitionProcessing?.gainApplied)
      } : null,
      beforeHealth: prevHealth,
      afterHealth: outputHealth
    });
    if (committed) {publish(); refillFilePlan(host, next);}
  }
  function finishBoundary(host, load, released) {
    disableAuto();
    bookmark?.clear();
    const isCurrent = () => !closed && host === connection && current === load && native.token === load.token && boundary.terminal(load);
    const finish = verified => {
      if (!isCurrent()) return;
      boundary.finish(verified);
      if (verified) onEndLatchReleased?.();
      publish();
    };
    if (released) {finish(true); return;}
    publish();
    // The protocol thread must return before the coordinator reads the helper.
    Promise.resolve().then(() => isCurrent() && releaseBoundary?.(isCurrent))
      .then(result => finish(result?.released === true), () => finish(false));
  }
  function receiveEvent(host, event) {
    if (host !== connection || closed || (pausedHold && !opening)) return;
    if (opening?.private) {
      if (event.token === opening.load.token && ['end', 'error', 'transition'].includes(event.event)) {
        opening.pendingEvent = event;
        opening.abort();
      }
      return;
    }
    if (event.event === 'transition') {receiveTransition(host, event); return;}
    if (!integer(event.token, 1) || !integer(event.epoch, 1)) return;
    if (event.token === opening?.load.token && current?.token !== event.token) {
      if (event.event !== 'spectrum' && (!opening.pendingEvent || event.epoch > opening.pendingEvent.epoch)) opening.pendingEvent = event;
      return;
    }
    if (event.token !== current?.token || event.token !== native.token) return;
    if (event.event === 'spectrum') {storeSpectrum(event); return;}
    if (event.epoch < native.epoch || (event.epoch === native.epoch && native.state !== 'stopped') || current.eventEpoch === event.epoch || typeof event.released !== 'boolean' ||
        (event.event === 'end' && !event.released && !boundary.terminal(current)) || (event.event === 'error' &&
          (typeof event.code !== 'string' || !/^[A-Z0-9_:-]{1,64}$/i.test(event.code) || typeof event.message !== 'string' || event.message.length > 8192))) return;
    const duration = current.segment.stopNs >= 0 ? current.segment.stopNs : native.durationNs;
    current.eventEpoch = event.epoch;
    applyNative({...native, epoch: event.epoch, state: 'stopped', released: event.released, signalPath: null, submittedSignalPath: null,
      outputHealth: decodeOutputHealth(event.outputHealth, negotiated, event.token, event.epoch),
      pcmProcessing: null, dsdTransport: negotiated.dsdTransport === 1 ? decodeDsd(event.dsdTransport, event.token, event.epoch) : null,
      positionNs: event.event === 'end' && duration >= 0 ? duration : native.positionNs}, host, event.event);
    if (boundary.terminal(current) && (event.event === 'end' || (!event.released && event.code === 'RELEASE_FAILED'))) {
      finishBoundary(host, current, event.released); return;
    }
    if (event.event === 'error') {
      boundary.reset();
      const error = errorWith(event.code, event.message, {released: event.released});
      disableAuto();
      if (!event.released) {host.fault(error); return;}
      setError(error);
    }
    else {
      if (!neighbor(1, true)) bookmark?.clear();
      if (autoAllowed) {ended = current; kickAuto();}
    }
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
  async function proveReleased(context, reason = 'stop') {
    const host = connection;
    const prevToken = current?.token ?? null;
    const prevEpoch = native.epoch;
    if (pausedHold && !opening && releaseEvidence && host && !host.failure() && !host.exitEvidence() &&
        releaseEvidence.kind === 'native-output-released' &&
        releaseEvidence.sessionId === host.sessionId &&
        pausedHold.releaseEvidence === releaseEvidence) {
      pausedHold = null;
      boundaryHealth.record({
        kind: 'release',
        fromToken: prevToken,
        toToken: null,
        fromEpoch: prevEpoch,
        toEpoch: native.epoch,
        releaseEvidence: releaseEvidence.kind
      });
      return {released: true, evidence: {...releaseEvidence}};
    }
    pausedHold = null;
    const preStopSample = context && captureBookmark();
    if (!host || host.exitEvidence()) {
      const ev = host?.exitEvidence() || releaseEvidence;
      return {released: true, evidence: {...ev}};
    }
    if (host.failure()) {
      const ev = await host.waitForExit(exitTimeoutMs);
      releaseEvidence = ev;
      boundaryHealth.record({
        kind: 'release',
        fromToken: prevToken,
        toToken: null,
        fromEpoch: prevEpoch,
        toEpoch: native.epoch,
        releaseEvidence: ev?.kind ?? 'process-exit'
      });
      return {released: true, evidence: {...ev}};
    }
    let release;
    try {release = await stopNative(host);}
    catch (error) {
      // A stopped state without the affirmative NULL acknowledgement does
      // not transfer ownership. Confirm OS exit when native teardown failed.
      host.fault(error);
      const ev = await host.waitForExit(exitTimeoutMs);
      releaseEvidence = ev;
      release = {released: true, evidence: {...ev}};
    }
    boundaryHealth.record({
      kind: 'release',
      fromToken: prevToken,
      toToken: null,
      fromEpoch: prevEpoch,
      toEpoch: native.epoch,
      releaseEvidence: release?.evidence?.kind ?? null
    });
    if (preStopSample) await flushReleasedBookmark(reason, preStopSample);
    return release;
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
  async function controlNative(name, args, context, expectedState, requestedVolume) {
    const host = connection;
    if (status !== 'ready' || !host) throw errorWith('STILL_GSTREAMER_UNAVAILABLE', '本地 GStreamer 播放进程不可用。');
    const previous = name === 'pause' ? {load: current, sample: bookmarkSample()} : null;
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
      if (name === 'volume') await rememberVolume(requestedVolume);
      if (name === 'pause') await saveBookmark('pause', previous);
      context.check(); publish(); return snapshot();
    } finally {spectrumBlocked = false;}
  }
  async function changeLimit({deviceId, limit, outputRevision: revision = outputRevision}, context) {
    checkOutput(revision, deviceId);
    if (!validOutputId(deviceId) || !validLimit(limit) || !selectedDevice()) throw new TypeError('请为当前在线设备选择 5% 到 100% 的音量上限。');
    const {volume} = gain();
    if (volume > limit && !releaseEvidence) {
      const host = connection;
      let verified = false;
      try {
        if (activeState(native.state) && !native.dsdTransport) await request(host, 'volume', [limit], row => {
          if (!row.ok) return acknowledgeError(row, host, 'volume-error');
          const observed = decodeState(row, negotiated);
          if (observed.token !== native.token) throw protocolError();
          applyNative(observed, host, 'volume');
          const actual = observed.signalPath?.volume ?? row.volume;
          verified = activeState(observed.state) && validVolume(actual) && Math.abs(actual - limit) <= 1e-6;
        });
      } catch {verified = false;}
      if (!verified) {
        // Emergency release must not wait on bookmark IO.
        disableAuto(); boundary.reset();
        try {await proveReleased();} finally {publish();}
        throw errorWith('STILL_VOLUME_UNVERIFIED', '无法确认设备衰减，已停止播放并释放输出。');
      }
    }
    await rememberVolume(volume, limit);
    context.check(); publish(); return outputSnapshot();
  }
  async function clearContinuations(context, anchor) {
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
        if (anchor && current !== anchor) throw CONTEXT_CHANGED();
        if (error.code === 'NO_PLAYBACK' && error.released === true) return;
        if (error.code !== 'CONTINUATION_TOO_LATE' || (force && current === load)) throw error;
        forceToken = token;
      } finally {if (force) spectrumBlocked = false;}
    }
  }
  function setEndLatch({mode, playbackOccurrence} = {}, external) {
    const context = makeContext(external), load = current, host = connection, token = native.token;
    const verify = () => {
      context.check();
      if (!enabled || host !== connection || load !== current || token !== native.token ||
          (playbackOccurrence !== undefined && playbackOccurrence !== current?.proof) ||
          (mode !== 'off' && (!load || token !== load.token || !activeState(playbackState()) || controlsUncertain() || status !== 'ready')))
        throw CONTEXT_CHANGED();
    };
    return write(context, async () => {
      verify();
      if (mode === 'off') boundary.reset();
      else {
        const candidate = boundary.prepare(mode, load, order);
        const crosses = load.remaining.some((next, index, rows) => !boundary.allows(rows[index - 1] || load, next, candidate));
        if (crosses) {await clearContinuations(context, load); verify();}
        boundary.arm(candidate);
      }
      publish(); return snapshot();
    });
  }
  async function pauseExclusive(context) {
    const host = connection, before = native;
    disableAuto();
    abLoop.invalidate({reason: 'pause', keepBookmarkFreeze: true});
    try {await stopNative(host, 'stop');}
    catch (error) {
      if (!releaseEvidence) host.fault(error);
      throw error;
    }
    // A gapless transition may have committed just before the stop ACK. Use
    // that occurrence, never the earlier track's time or an EOS/error event.
    if (closed || status !== 'ready' || native.token !== current?.token || current.eventEpoch ||
        releaseEvidence?.command !== 'stop') throw CONTEXT_CHANGED();
    pausedHold = {
      ...releasedClock(current, before.token === native.token ? before : native),
      holdGeneration: ++holdGenerationCounter,
      releaseEvidence
    };
    boundaryHealth.record({
      kind: 'pause-release',
      fromToken: current?.token ?? null,
      toToken: null,
      fromEpoch: before.epoch,
      toEpoch: native.epoch,
      releaseEvidence: releaseEvidence?.kind ?? null
    });
    setError(null);
    await saveBookmark('pause');
    context.check(); publish(); return snapshot();
  }
  async function changePlayback(method, context) {
    let hold;
    const result = await write(context, () => {
      if (pausedHold) {
        if (method === 'pause') return snapshot();
        hold = pausedHold;
        return null;
      }
      if (native.state === 'stopped') {
        if (method === 'resume') throw CONTEXT_CHANGED();
        return method === 'toggle' ? null : snapshot();
      }
      const name = method === 'toggle' ? (native.state === 'playing' ? 'pause' : 'resume') : method;
      if (name === 'pause' && native.state === 'playing' && isExclusiveLoad(current)) return pauseExclusive(context);
      const expected = name === 'pause' ? 'paused' : 'playing';
      return native.state === expected ? snapshot() : controlNative(name, [], context, expected);
    });
    if (result) return result;
    if (hold) {
      const {entry, playlist, index, removed} = hold.load;
      const attemptHold = {hold, context};
      resumingHold = attemptHold;
      try {
        return await start({entry, playlist, index, removed}, context, undefined, {
          hold,
          allowFilterChange: Boolean(hold.allowFilterChange),
          filterPolicyOverride: hold.load.filterPolicyOverride ?? null
        });
      } finally {
        if (resumingHold === attemptHold) resumingHold = null;
      }
    }
    if (!current) throw CONTEXT_CHANGED();
    boundary.reset();
    return start({entry: current.entry, playlist: current.playlist, index: current.index}, context);
  }
  function queueSnapshot() {
    return {items: queue.map(({track}, index) => ({...track, index})), source: 'GStreamer',
      selectionToken: `local-queue:${digest([queueRevision, queue.map(entry => entry.id)])}`};
  }
  function contextSnapshot({signal, maxItems = 500} = {}) {
    if (status !== 'ready' || signal?.aborted) return {status: 'unavailable', reason: 'backend-unavailable'};
    if (!current || !activeState(playbackState()) || (pausedHold ? pausedHold.load !== current : current.token !== native.token)) {
      return {status: 'unavailable', reason: 'no-active-playlist'};
    }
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

  async function clearContinuationsForAbLoop(context, anchor) {
    if (!hasContinuations()) return;
    context?.check();
    const host = connection, load = current, {token} = load;
    const expectedState = native.state;
    try {
      await request(host, 'clear-next', [token], row => {
        if (!row.ok) {
          if (row.released || row.code === 'RELEASE_FAILED') acknowledgeError(row, host, 'clear-next-error');
          return;
        }
        const observed = decodeState(row, negotiated);
        if (observed.token !== token || current !== load || (activeState(observed.state) && observed.state !== expectedState)) throw protocolError();
        applyNative(observed, host, 'clear-next');
        if (load.fileRun) load.fileRun.closed = true;
        load.remaining.length = 0;
      });
    } catch (error) {
      if (anchor && current !== anchor) throw CONTEXT_CHANGED();
      if (error.code === 'NO_PLAYBACK' && error.released === true) throw CONTEXT_CHANGED();
      throw mapAbLoopError(error);
    }
  }
  async function clearAbLoopOnNative(context, anchor, reason = 'clear') {
    const host = connection, load = anchor || current;
    if (!host || !load || status !== 'ready' || !activeState(native.state) || negotiated.abLoop !== 1) return null;
    if (!abLoop.matchesBinding(host.sessionId, load.token, load.proof)) {
      abLoop.bindOccurrence({sessionId: host.sessionId, token: load.token, epoch: native.epoch,
        playbackOccurrence: load.proof, segment: load.segment, sampleRate: abLoopSampleRate(load)});
    }
    const attempt = abLoop.beginCommand({sessionId: host.sessionId, token: load.token, epoch: native.epoch, playbackOccurrence: load.proof});
    let observed = null;
    try {
      await request(host, 'clear-ab-loop', [attempt.token, attempt.epoch, attempt.commandSeq], row => {
        if (!row.ok) {
          if (row.released || row.code === 'RELEASE_FAILED') acknowledgeError(row, host, 'clear-ab-loop-error');
          return;
        }
        const decoded = decodeState(row, negotiated);
        if (decoded.token !== attempt.token || decoded.epoch < attempt.epoch ||
            (decoded.abLoop && decoded.abLoop.commandSeq !== attempt.commandSeq)) throw protocolError();
        observed = decoded;
        if (connection === host && current === load && abLoop.isCurrentAttempt(attempt)) {
          applyNative(decoded, host, 'clear-ab-loop');
        }
      });
    } catch (error) {
      if (error.code === 'NO_PLAYBACK' && error.released === true) return null;
      throw mapAbLoopError(error);
    }
    context?.check();
    if (connection !== host || current !== load || !abLoop.isCurrentAttempt(attempt)) throw CONTEXT_CHANGED();
    if (!observed && reason === 'seek') throw CONTEXT_CHANGED();
    return observed;
  }
  function assertAbLoopEligible(load, host) {
    if (!abLoopEnabled || negotiated.abLoop !== 1) {
      throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '当前播放内核未启用或不支持 A-B 循环。');
    }
    if (!load || !host || status !== 'ready' || host !== connection || load.token !== native.token ||
        !activeState(native.state) || controlsUncertain()) {
      throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '当前没有可循环的活动 PCM 播放。');
    }
    if (load.pcmPolicy?.hasFilter || load.pcmPolicy?.hasAppliedProcessing || load.pcmPolicy?.peakGuard?.active) {
      throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '启用去加重或均衡时不能使用 A-B 循环。');
    }
    if (load.dsd || native.dsdTransport || /^\.(?:dsf|dff)$/iu.test(path.extname(load.segment.path)) ||
        load.pcmPolicy?.active || native.pcmProcessing || load.kind === 'files' || load.fileRun) {
      throw errorWith('ERR_AB_LOOP_UNSUPPORTED', 'A-B 循环仅支持单源未处理的 PCM 播放。');
    }
    const sourcePcm = native.signalPath?.source;
    const bpf = bytesPerFrame(sourcePcm);
    if (!sourcePcm || !bpf) {
      throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '当前音频 PCM 格式不受 A-B 循环支持。');
    }
    return {sampleRate: sourcePcm.sampleRate, bpf};
  }
  function abLoopCommand(input, external) {
    if (closed) return Promise.reject(cancelled());
    if (editingLibrary) return Promise.reject(libraryBusy());
    if (!enabled) return Promise.reject(errorWith('STILL_GSTREAMER_UNAVAILABLE', '当前模式未启动本地 GStreamer 播放进程。'));
    if (!abLoopEnabled || negotiated.abLoop !== 1) {
      return Promise.reject(errorWith('ERR_AB_LOOP_UNSUPPORTED', '当前播放内核未启用或不支持 A-B 循环。'));
    }
    try {checkExternal(external);} catch (error) {return Promise.reject(error);}
    const context = {
      signal: external?.signal || intentController.signal,
      check() {
        if (closed || editingLibrary) throw cancelled();
        checkExternal(external);
      }
    };
    return write(context, async () => {
      await readVolume();
      context.check();
      const {action, playbackOccurrence, expectedLoopRevision, aFrame, bFrame} = input || {};
      const host = connection, load = current;
      if (!abLoopEnabled || negotiated.abLoop !== 1) {
        throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '当前播放内核未启用或不支持 A-B 循环。');
      }
      if (!load || playbackOccurrence !== load.proof || expectedLoopRevision !== abLoop.revision()) {
        throw CONTEXT_CHANGED();
      }
      const {sampleRate, bpf} = assertAbLoopEligible(load, host);
      if (!abLoop.matchesBinding(host.sessionId, load.token, load.proof)) {
        abLoop.bindOccurrence({sessionId: host.sessionId, token: load.token, epoch: native.epoch,
          playbackOccurrence: load.proof, segment: load.segment, sampleRate});
      }
      if (action === 'clear') {
        await clearAbLoopOnNative(context, load, 'clear');
        publish();
        return abLoop.ipcResult({segment: load.segment, sampleRate, paused: native.state === 'paused'});
      }
      if (action === 'mark-a') {
        const resolvedA = abLoop.resolveRelativeInputFrame({
          explicitFrame: aFrame, nativeAbLoop: native.abLoop, positionNs: native.positionNs,
          segment: load.segment, durationNs: native.durationNs, rate: sampleRate, isEnd: false
        });
        const attempt = abLoop.beginCommand({sessionId: host.sessionId, token: load.token, epoch: native.epoch, playbackOccurrence: load.proof});
        abLoopSetInFlight = true;
        try {
          await request(host, 'set-ab-loop', [attempt.token, attempt.epoch, attempt.commandSeq, 'arm', resolvedA.sourceFrame], row => {
            if (!row.ok) {
              if (row.released || row.code === 'RELEASE_FAILED') acknowledgeError(row, host, 'set-ab-loop-error');
              return;
            }
            const decoded = decodeState(row, negotiated);
            if (decoded.token !== attempt.token || decoded.epoch < attempt.epoch ||
                (decoded.abLoop && decoded.abLoop.commandSeq !== attempt.commandSeq)) throw protocolError();
            if (connection === host && current === load && abLoop.isCurrentAttempt(attempt)) {
              applyNative(decoded, host, 'set-ab-loop');
            }
          });
        } catch (error) {throw mapAbLoopError(error);}
        finally {abLoopSetInFlight = false;}
        context.check();
        if (connection !== host || current !== load || !abLoop.isCurrentAttempt(attempt)) throw CONTEXT_CHANGED();
        publish();
        return abLoop.ipcResult({segment: load.segment, sampleRate, paused: native.state === 'paused'});
      }
      // action === 'set'
      if (!['off', 'marked'].includes(abLoop.phase())) {
        throw errorWith('ERR_AB_LOOP_BUSY', '请先清除当前 A-B 循环再设置新的区间。');
      }
      let sourceA;
      if (aFrame !== undefined) {
        sourceA = abLoop.resolveRelativeInputFrame({
          explicitFrame: aFrame, nativeAbLoop: native.abLoop, positionNs: native.positionNs,
          segment: load.segment, durationNs: native.durationNs, rate: sampleRate, isEnd: false
        }).sourceFrame;
      } else {
        const inherited = abLoop.markedSourceA();
        if (inherited === null) {
          throw errorWith('ERR_AB_LOOP_RANGE', '请先标记 A 点或同时提供 A/B 帧号。');
        }
        sourceA = inherited;
      }
      const resolvedB = abLoop.resolveRelativeInputFrame({
        explicitFrame: bFrame, nativeAbLoop: native.abLoop, positionNs: native.positionNs,
        segment: load.segment, durationNs: native.durationNs, rate: sampleRate, isEnd: true
      });
      computeLoopGeometry({aFrame: sourceA, bFrame: resolvedB.sourceFrame, sampleRate, bpf});
      await clearContinuationsForAbLoop(context, load);
      context.check();
      if (connection !== host || current !== load || !activeState(native.state)) throw CONTEXT_CHANGED();
      const attempt = abLoop.beginCommand({sessionId: host.sessionId, token: load.token, epoch: native.epoch, playbackOccurrence: load.proof});
      abLoopSetInFlight = true;
      try {
        await request(host, 'set-ab-loop', [attempt.token, attempt.epoch, attempt.commandSeq, 'set', sourceA, resolvedB.sourceFrame], row => {
          if (!row.ok) {
            if (row.released || row.code === 'RELEASE_FAILED') acknowledgeError(row, host, 'set-ab-loop-error');
            return;
          }
          const decoded = decodeState(row, negotiated);
          if (decoded.token !== attempt.token || decoded.epoch < attempt.epoch ||
              (decoded.abLoop && decoded.abLoop.commandSeq !== attempt.commandSeq)) throw protocolError();
          if (connection === host && current === load && abLoop.isCurrentAttempt(attempt)) {
            applyNative(decoded, host, 'set-ab-loop');
          }
        });
      } catch (error) {throw mapAbLoopError(error);}
      finally {abLoopSetInFlight = false;}
      context.check();
      if (connection !== host || current !== load || !abLoop.isCurrentAttempt(attempt)) throw CONTEXT_CHANGED();
      boundary.reset();
      publish();
      return abLoop.ipcResult({segment: load.segment, sampleRate, paused: native.state === 'paused'});
    });
  }
  async function exitAbLoopForPreview(external) {
    const needsClear = abLoopSetInFlight || abLoop.isEngaged() || Boolean(native.abLoop && native.abLoop.phase !== 'off');
    if (!needsClear || closed) return {phase: abLoop.phase()};
    const context = {
      signal: external?.signal || intentController.signal,
      check() {if (closed) throw cancelled(); checkExternal(external);}
    };
    return write(context, async () => {
      const host = connection, load = current;
      const nativeEngaged = Boolean(native.abLoop && native.abLoop.phase !== 'off');
      if (!host || !load || status !== 'ready' || !activeState(native.state) || negotiated.abLoop !== 1 ||
          (!abLoop.isEngaged() && !nativeEngaged && !abLoopSetInFlight && !needsClear)) {
        abLoop.invalidate({reason: 'abx', keepBookmarkFreeze: true});
        return {phase: 'off'};
      }
      abLoop.invalidate({reason: 'abx', keepBookmarkFreeze: true});
      try {
        await clearAbLoopOnNative(context, load, 'abx');
      } catch (error) {
        if (error?.released === false) throw errorWith('ABX_RELEASE_UNVERIFIED', 'A-B 循环尚未确认退出。');
        throw error;
      }
      // If actively draining while playing, wait briefly for loop drain before releasing.
      const deadline = monotonicClock() + 500;
      while ((abLoop.isProcessing() || (native.abLoop && ['active', 'clearing'].includes(native.abLoop.phase))) &&
          native.state === 'playing' && monotonicClock() < deadline &&
          connection === host && current === load && !closed) {
        context.check();
        await new Promise(resolve => setTimeout(resolve, 15));
        await request(host, 'state', [], row => {
          if (row.ok) applyNative(decodeState(row, negotiated), host, 'state');
        }).catch(() => {});
      }
      publish();
      return {phase: abLoop.phase()};
    });
  }
  function revokeAbLoop(reason = 'revoke') {
    const wasEngaged = abLoopSetInFlight || abLoop.isEngaged() || Boolean(native.abLoop && native.abLoop.phase !== 'off');
    abLoop.invalidate({reason, keepBookmarkFreeze: true});
    if (!wasEngaged || closed || !connection || status !== 'ready' || !activeState(native.state) || negotiated.abLoop !== 1) {
      return Promise.resolve({phase: 'off'});
    }
    const host = connection, load = current;
    return write(null, async () => {
      if (closed || host !== connection || load !== current || !activeState(native.state)) return {phase: 'off'};
      await clearAbLoopOnNative(null, load, reason).catch(() => {});
      publish();
      return {phase: abLoop.phase()};
    }).catch(() => ({phase: abLoop.phase()}));
  }
  return {
    initialize, retry: () => initialize({reconnect: true}), getInfo, capabilities, getState, cancelPending, readSpectrum, setEndLatch,
    abLoop: abLoopCommand, exitAbLoopForPreview, revokeAbLoop,
    async withLibraryEdit(action, affected) {
      if (closed || editingLibrary || uncertain()) throw libraryBusy();
      const playlistAffected = () => affected && playlist?.entries.some(entry => affected.has(entry.track.id));
      const blocks = () => affected && (queue.some(entry => affected.has(entry.track.id)) ||
        (activeState(native.state) && (affected.has(current?.entry.track.id) || playlistAffected() ||
          current?.remaining.some(load => affected.has(load.entry.track.id)))));
      if (blocks()) throw libraryBusy();
      const anchor = autoAllowed && current?.token === native.token && activeState(native.state) ? current : null;
      const host = connection;
      editingLibrary = true;
      // Fence old lookups and drain dispatched writes, but keep EOS and user
      // cancellation authoritative. Never turn auto back on in finally.
      cancelIntents();
      const generation = intent;
      try {
        await inFlight?.catch(() => {});
        if (blocks() || uncertain()) throw libraryBusy();
        await write(null, () => clearContinuations());
        const result = await action(() => !closed && !uncertain() && !blocks());
        if (pausedHold && (affected?.has(current.entry.track.id) || playlistAffected())) {
          pausedHold = null; current = null; disableAuto(); boundary.reset();
        }
        if (!activeState(native.state) && playlistAffected()) {playlist = null; cursor = null; shuffle = [];}
        publish();
        return result;
      } finally {
        editingLibrary = false;
        if (anchor && anchor === current && host === connection && generation === intent && autoAllowed &&
            activeState(native.state) && native.token === anchor.token && anchor.fileRun?.closed && !anchor.remaining.length &&
            negotiated.gaplessRefill && continuationKind(anchor, anchor.segment) === 'files') {
          anchor.fileRun = {closed: false, work: null};
          refillFilePlan(host, anchor, true);
        }
        // CUE and helpers without append support reopen the latest neighbor at EOS.
        kickAuto();
      }
    },
    refreshLibraryEditions(tracks) {
      // Only the committed Edition snapshot invalidates the frozen album/work terminal.
      // A track latch still refers to the same verified occurrence.
      const currentMode = boundary.snapshot(current, order).mode;
      if (currentMode === 'album' || currentMode === 'work') boundary.reset();
      const updates = new Map(tracks.map(track => [track.id, track]));
      let dspInvalidated = Boolean(current?.frozenDspPlan && typeof getLibraryRevision === 'function' &&
        current.frozenDspPlan.libraryRevision !== getLibraryRevision());
      for (const entry of new Set([current?.entry, ...(playlist?.entries || []), ...queue])) {
        const updated = updates.get(entry?.track.id);
        if (updated && (!entry.track.assetId || entry.track.assetId === updated.assetId)) {
          if (current?.frozenDspPlan && entry.track.editionKey !== updated.editionKey &&
              (entry === current.entry || current.remaining.some(load => load.entry === entry))) {
            dspInvalidated = true;
          }
          entry.track = playbackTrack({...entry.track, editionKey: updated.editionKey});
        }
      }
      if (dspInvalidated && current?.frozenDspPlan) {
        current.frozenDspPlanInvalidated = true;
        if (hasContinuations()) write(null, () => clearContinuations()).catch(() => {});
      }
    },
    setBoundaryReleaseHandler(handler) {releaseBoundary = handler;},
    completeSleep() {boundary.reset(); publish();},
    play(input, external) {return act(external, async context => {
      boundary.reset();
      const tracks = locationsFrom(input), index = input?.startIndex ?? 0;
      if (!integer(index, 0, tracks.length - 1)) throw new Error('播放起始位置无效。');
      const override = input?.filterPolicyOverride;
      if (override !== undefined && override !== 'bypass-once' && override !== 'same-rate-once')
        throw new Error('单次滤波策略无效。');
      pausedHold = null;
      return start(targetFor(await makePlaylist(tracks, input?.playlistName, context), index), context, undefined,
        {resume: input?.resumeBookmark, verifyResume: input?.verifyResume, filterPolicyOverride: override ?? null});
    });},
    toggle: external => {
      const wantsExclusivePause = hasActiveExclusive() || exclusiveTogglePauseIntent === intent;
      exclusiveTogglePauseIntent = null;
      return act(external, context => changePlayback(wantsExclusivePause ? 'pause' : 'toggle', context), !wantsExclusivePause);
    },
    pause: external => {
      const exclusivePause = hasActiveExclusive();
      exclusiveTogglePauseIntent = null;
      return act(external, context => changePlayback('pause', context), !exclusivePause);
    },
    resume: external => act(external, context => changePlayback('resume', context), true),
    canRecoverPaused(request) {
      const {action, holdGeneration} = validateRecoverPausedPayload(request);
      const hold = pausedHold;
      if (!hold) throw CONTEXT_CHANGED();
      if (holdGeneration !== undefined && hold.holdGeneration !== holdGeneration) throw CONTEXT_CHANGED();
      const allowed = recoveryOptionsForHold(hold);
      if (!allowed || !allowed.length) throw CONTEXT_CHANGED();
      if (!allowed.some(opt => opt.id === action)) {
        throw errorWith(
          action === 'resume-same-rate' ? 'PCM_RATE_UNSUPPORTED' : 'ERR_STILL_BAD_INPUT',
          action === 'resume-same-rate' ? '当前设备不支持该曲目源采样率，无法使用同率恢复路线。' : '当前暂停状态不支持所选恢复动作。'
        );
      }
      return true;
    },
    recoverPaused(request, external) {
      let parsed;
      let expectedHold;
      try {
        parsed = validateRecoverPausedPayload(request);
        const hold = pausedHold;
        if (!hold) throw CONTEXT_CHANGED();
        if (parsed.holdGeneration !== undefined && hold.holdGeneration !== parsed.holdGeneration) throw CONTEXT_CHANGED();
        const allowed = recoveryOptionsForHold(hold);
        if (!allowed || !allowed.length) throw CONTEXT_CHANGED();
        if (!allowed.some(opt => opt.id === parsed.action)) {
          throw errorWith(
            parsed.action === 'resume-same-rate' ? 'PCM_RATE_UNSUPPORTED' : 'ERR_STILL_BAD_INPUT',
            parsed.action === 'resume-same-rate' ? '当前设备不支持该曲目源采样率，无法使用同率恢复路线。' : '当前暂停状态不支持所选恢复动作。'
          );
        }
        expectedHold = hold;
      } catch (error) {
        return Promise.reject(error);
      }
      const {action, holdGeneration} = parsed;
      return act(external, async context => {
        const hold = pausedHold;
        if (!hold || hold !== expectedHold) throw CONTEXT_CHANGED();
        if (holdGeneration !== undefined && hold.holdGeneration !== holdGeneration) throw CONTEXT_CHANGED();
        if (action === 'keep-paused') {
          setError(null);
          publish();
          return snapshot();
        }
        const allowed = recoveryOptionsForHold(hold);
        if (!allowed || !allowed.some(opt => opt.id === action)) {
          throw errorWith(
            action === 'resume-same-rate' ? 'PCM_RATE_UNSUPPORTED' : 'ERR_STILL_BAD_INPUT',
            action === 'resume-same-rate' ? '当前设备不支持该曲目源采样率，无法使用同率恢复路线。' : '当前暂停状态不支持所选恢复动作。'
          );
        }
        const {entry, playlist: heldPlaylist, index, removed} = hold.load;
        const target = {entry, playlist: heldPlaylist, index, removed};
        const attemptHold = {hold, context};
        resumingHold = attemptHold;
        try {
          if (action === 'restart-filtered') {
            return await start(target, context, undefined, {
              hold,
              restartFromStart: true,
              filterPolicyOverride: hold.load.filterPolicyOverride ?? null
            });
          }
          if (action === 'resume-same-rate') {
            return await start(target, context, undefined, {
              hold,
              filterPolicyOverride: 'same-rate-once'
            });
          }
          if (action === 'resume-bypass-filters') {
            return await start(target, context, undefined, {
              hold,
              filterPolicyOverride: 'bypass-all-filters-once'
            });
          }
          throw errorWith('ERR_STILL_BAD_INPUT', '恢复动作无效。');
        } catch (error) {
          // Only roll back if this recovery attempt is still the active user intent,
          // transport has not faulted/exited, file/range witness is still valid, and releaseEvidence exists.
          if (!closed && error?.code !== 'STILL_CONTEXT_CHANGED' && Boolean(releaseEvidence) &&
              checkStillCurrent(context) && !context.signal.aborted &&
              connection && !connection.failure() && !connection.exitEvidence() &&
              pausedHold === null && !activeState(native.state) && current === hold.load) {
            pausedHold = {...hold, releaseEvidence};
            publish();
          }
          throw error;
        } finally {
          if (resumingHold === attemptHold) resumingHold = null;
        }
      }, true);
    },
    discardRemovedTracks(ids, preserveBookmark = () => false) {
      if (!bookmark) return;
      const removed = new Set(ids);
      for (const load of [current, opening?.load, ...(current?.remaining || [])]) {
        if (load && removed.has(load.entry.track.id)) load.removed = true;
      }
      return bookmark.clear(id => removed.has(id) && !preserveBookmark(id));
    },
    stop: external => act(external, context => write(context, async () => {
      if (!external?.origin) boundary.reset();
      const held = Boolean(pausedHold);
      const release = await proveReleased(context, external?.origin);
      context.check(); publish(); return held ? {...snapshot(), ...release} : snapshot();
    }), false, {release: true}),
    releaseOutput: external => act(external, context => write(context, async () => {
      const release = await proveReleased(context); context.check(); return release;
    }), false, {release: true}),
    next: external => act(external, context => {pausedHold = null; boundary.reset(); return advance(1, context);}, true),
    previous: external => act(external, context => {pausedHold = null; boundary.reset(); return advance(-1, context);}, true),
    seek(target, external) {return act(external, async context => {
      const {position, playbackOccurrence} = typeof target === 'number' ? {position: target} : (target || {});
      // Phase 1: check if an off-lane same-rate filtered checkpoint refresh is needed
      // BEFORE entering the serial write() lane so pause/stop/next preempt immediately.
      let prefetched = null;
      if (!pausedHold && current && activeState(playbackState()) &&
          (playbackOccurrence === undefined || playbackOccurrence === current.proof) &&
          current.pcmPolicy?.hasFilter && current.pcmPolicy.active &&
          current.pcmPolicy.rate?.quality == null &&
          !(current.frozenDspPlan || current.frozenDspPlanInvalidated || hasContinuations()) &&
          analysis) {
        const snapLoad = current, snapSegment = snapLoad.segment, snapRev = outputRevision, snapEpoch = native.epoch;
        const {duration} = timeline();
        const physical = snapSegment.startNs + Math.round(position * NS);
        if (Number.isFinite(position) && position >= 0 && integer(physical) && !(duration > 0 && position > duration)) {
          const end = segmentEnd(snapSegment, native.durationNs);
          const posNs = Math.min(physical, end - 1);
          const existingCp = prepareFilterCheckpoint(snapSegment, snapLoad.pcmPolicy, snapLoad.filterCheckpoints,
            snapLoad.filterPlanDigest, posNs, snapLoad.output);
          if (!existingCp) {
            const durationSec = Number.isFinite(snapLoad.entry?.track?.duration) && snapLoad.entry.track.duration > 0
              ? snapLoad.entry.track.duration
              : (snapSegment.stopNs > snapSegment.startNs ? (snapSegment.stopNs - snapSegment.startNs) / NS : null);
            const stridePlan = planCheckpointStride({
              sourceRate: snapLoad.pcmPolicy.rate.sourceRate,
              targetRate: null,
              totalFrames: probedTotalFrames(snapLoad.probed),
              durationSec,
              channels: snapLoad.probed?.source?.channels ?? 2,
              filter: snapLoad.pcmPolicy.filter
            });
            if (stridePlan.supported && stridePlan.strideFrames > 0) {
              const fresh = await analysis.analyze(snapSegment, {signal: context.signal, fresh: true,
                dsp: {targetRate: null, filters: snapLoad.pcmPolicy.filter, checkpointStrideFrames: stridePlan.strideFrames}}).catch(() => null);
              context.check();
              const verifiedCheckpoints = verifyRefreshedFilterCheckpoints(fresh, snapLoad.pcmPolicy);
              if (verifiedCheckpoints) {
                prefetched = {
                  load: snapLoad,
                  token: snapLoad.token,
                  epoch: snapEpoch,
                  outputRevision: snapRev,
                  witness: snapSegment.witness,
                  planDigest: snapLoad.filterPlanDigest,
                  checkpoints: verifiedCheckpoints
                };
              }
            }
          }
        }
      }
      return write(context, async () => {
        if (!current || !activeState(playbackState()) || (playbackOccurrence !== undefined && playbackOccurrence !== current.proof)) throw CONTEXT_CHANGED();
        const {duration} = timeline(), {segment} = current;
        const physical = segment.startNs + Math.round(position * NS);
        if (!Number.isFinite(position) || position < 0 || !integer(physical) || (duration > 0 && position > duration)) throw new Error('播放位置无效。');
        const end = segmentEnd(segment, (pausedHold || native).durationNs);
        const positionNs = Math.min(physical, end - 1);
        if (pausedHold) {
          pausedHold.positionNs = positionNs;
          pausedHold.holdGeneration = ++holdGenerationCounter;
          pausedHold.recoveryOptions = null;
          pausedHold.recoveryPolicy = null;
          pausedHold.recoveryPlanDigest = null;
          abLoop.afterLinearSeek();
          await saveBookmark('pause');
          context.check(); publish(); return snapshot();
        }
        if (abLoop.isEngaged() && negotiated.abLoop === 1) {
          const load = current;
          await clearAbLoopOnNative(context, load, 'seek');
          context.check();
          if (current !== load || !activeState(native.state)) throw CONTEXT_CHANGED();
        }
        bookmark?.deferProgress();
        if (current.pcmPolicy?.active || positionNs < current.openStartNs) {
          const load = current, paused = native.state === 'paused';
          const reopenTarget = {entry: load.entry, playlist: load.playlist, index: load.index, removed: load.removed};
          if (load.pcmPolicy?.active && (load.frozenDspPlan || load.frozenDspPlanInvalidated || hasContinuations())) {
            if (hasContinuations()) {
              try {await clearContinuations(context, load);}
              catch (error) {
                if (error.code === 'CONTINUATION_TOO_LATE' || error.released === false) {
                  disableAuto(); boundary.reset();
                  await proveReleased(context).catch(() => {});
                  publish();
                }
                throw error;
              }
              context.check();
              if (current !== load || !activeState(native.state)) throw CONTEXT_CHANGED();
            }
            let freshSegment, freshMeta;
            try {
              freshSegment = await resolveSegment(load.entry.track);
              context.check();
              freshMeta = await planPcm(freshSegment, reopenTarget, load.output, context, {
                filterPolicyOverride: load.filterPolicyOverride ?? null
              });
              context.check();
            } catch (error) {
              if (error.code !== 'STILL_CANCELLED') {
                disableAuto(); boundary.reset();
                await proveReleased(context).catch(() => {});
                publish();
              }
              throw error;
            }
            const freshPlan = freshMeta?.plan;
            const requiresLoudness = audioPreferences.pcm.loudness.mode !== 'off';
            const segmentUnchanged = freshSegment.uri === segment.uri && freshSegment.witness === segment.witness &&
              (freshSegment.rangeWitness ?? null) === (segment.rangeWitness ?? null);
            if (!segmentUnchanged || !freshPlan || freshPlan.errorCode || !freshPlan.active ||
                (requiresLoudness && freshPlan.loudness.status !== 'planned')) {
              disableAuto(); boundary.reset();
              await proveReleased(context).catch(() => {});
              publish();
              throw errorWith(freshPlan?.errorCode || 'PCM_PLAN_UNAVAILABLE', '无法重新核验 DSP 播放计划，已停止播放。');
            }
            await openNative(connection, load.output, reopenTarget, freshSegment, null, [], context, freshPlan, paused, positionNs, undefined, {
              deemphasisIgnoredReason: freshMeta?.deemphasisIgnoredReason ?? load.deemphasisIgnoredReason ?? null,
              peqActive: freshMeta?.peqActive ?? load.peqActive ?? null,
              filterPolicyOverride: load.filterPolicyOverride ?? null
            });
            abLoop.afterLinearSeek();
            return snapshot();
          }
          if (load.pcmPolicy?.active && (load.pcmPolicy.errorCode || load.outputRevision !== outputRevision ||
              selectedDevice()?.id !== load.output.id)) {
            disableAuto(); boundary.reset();
            await proveReleased(context).catch(() => {});
            publish();
            throw errorWith('PCM_DEVICE_CHANGED', '输出设备已改变，已停止播放。');
          }
          if (load.pcmPolicy?.hasFilter) {
            let checkpoints = load.filterCheckpoints;
            if (prefetched && prefetched.load === load && prefetched.token === native.token &&
                prefetched.epoch === native.epoch &&
                prefetched.outputRevision === outputRevision &&
                prefetched.witness === segment.witness &&
                prefetched.planDigest === load.filterPlanDigest) {
              checkpoints = prefetched.checkpoints;
              load.filterCheckpoints = checkpoints;
            }
            let cpInfo = null;
            let cpThrown = null;
            try {
              cpInfo = prepareFilterCheckpoint(segment, load.pcmPolicy, checkpoints, load.filterPlanDigest, positionNs, load.output);
            } catch (err) {
              if (err?.code === 'PCM_SEEK_REOPEN_REQUIRED') cpThrown = err;
              else throw err;
            }
            if (!cpInfo) {
              // Cross-rate active filtered seek cannot succeed in-place (resampler has no checkpoint),
              // so stop + verify OS release and establish a real pausedHold bound to positionNs before exposing recoveryOptions.
              if (load.pcmPolicy.rate?.quality != null) {
                const host = connection, before = native;
                disableAuto();
                abLoop.invalidate({reason: 'seek-reopen', keepBookmarkFreeze: true});
                let held = null;
                try {
                  await stopNative(host, 'stop');
                  context.check();
                  if (!closed && status === 'ready' && connection === host && current === load &&
                      native.token === load.token && !load.eventEpoch &&
                      releaseEvidence?.command === 'stop') {
                    const baseHold = releasedClock(load, before.token === native.token ? before : native);
                    const candidateHold = {
                      ...baseHold,
                      positionNs,
                      holdGeneration: ++holdGenerationCounter,
                      releaseEvidence
                    };
                    pausedHold = candidateHold;
                    boundaryHealth.record({
                      kind: 'seek-hold-release',
                      fromToken: load.token ?? null,
                      toToken: null,
                      fromEpoch: before.epoch,
                      toEpoch: native.epoch,
                      releaseEvidence: releaseEvidence?.kind ?? null
                    });
                    await saveBookmark('pause');
                    if (context.signal?.aborted) {
                      if (pausedHold === candidateHold) pausedHold = null;
                      context.check();
                    }
                    if (pausedHold === candidateHold && current === load && connection === host) {
                      held = candidateHold;
                      publish();
                    }
                  }
                } catch (stopErr) {
                  if (!releaseEvidence && stopErr?.code !== 'STILL_CANCELLED') host.fault(stopErr);
                  throw stopErr;
                }
                context.check();
                const err = errorWith(
                  'PCM_SEEK_REOPEN_REQUIRED',
                  cpThrown?.message || '跨采样率滤波链路无法直接跳转，已暂停并释放输出，请选择恢复方式。'
                );
                if (held) {
                  const opts = buildPausedRecoveryOptions({
                    pcmPolicy: load.pcmPolicy,
                    supportedRates: supportedRatesFor(load.output),
                    reason: 'cross-rate',
                    albumLoudnessBypassed: audioPreferences.pcm.loudness.mode === 'album'
                  });
                  throw Object.assign(err, {recoveryOptions: opts, holdGeneration: held.holdGeneration});
                }
                throw err;
              }
              throw cpThrown || errorWith('PCM_SEEK_REOPEN_REQUIRED', '缺少可核验的滤波检查点，无法直接跳转。');
            }
            await openNative(connection, load.output, reopenTarget, segment, null, [], context, load.pcmPolicy, paused, cpInfo.cpStartNs, undefined, {
              filterCheckpoints: checkpoints, pcmCheckpoint: cpInfo.pcmCheckpoint,
              deemphasisIgnoredReason: load.deemphasisIgnoredReason ?? null,
              peqActive: load.peqActive ?? null,
              filterPolicyOverride: load.filterPolicyOverride ?? null
            });
            abLoop.afterLinearSeek();
            return snapshot();
          }
          await openNative(connection, load.output, reopenTarget, segment, null, [], context, load.pcmPolicy, paused, positionNs, undefined,
            load.deemphasisIgnoredReason || load.filterPolicyOverride
              ? {deemphasisIgnoredReason: load.deemphasisIgnoredReason ?? null, filterPolicyOverride: load.filterPolicyOverride ?? null}
              : null);
          abLoop.afterLinearSeek();
          return snapshot();
        }
        const seekResult = await controlNative('seek', supportsContinuations() ? [positionNs, current.token] : [positionNs], context, native.state);
        abLoop.afterLinearSeek();
        publish();
        return seekResult;
      });
    }, true);},
    outputRevision: () => outputRevision,
    setVolume(input, external) {
      const {volume: value, outputRevision: revision = outputRevision} = typeof input === 'number' ? {volume: input} : input || {};
      if (revision !== outputRevision) return Promise.reject(errorWith('STILL_OUTPUT_CHANGED', '输出设备已改变，请刷新后重试。'));
      return act(external, context => write(context, async () => {
        checkOutput(revision);
        if (!validVolume(value)) throw new Error('音量无效。');
        if (activeState(native.state)) return controlNative('volume', [Math.min(value, gain().limit)], context, undefined, value);
        await rememberVolume(value);
        context.check(); publish(); return snapshot();
      }), true, {volumeOnly: true});
    },
    setOrder(id, external) {return act(external, context => {
      if (!integer(id, 0, orders.length - 1)) throw new Error('播放顺序无效。');
      const commit = () => {
        context.check();
        if (order !== id) {order = id; boundary.orderChanged(order); refreshShuffle();}
        publish(); return snapshot();
      };
      if (order !== id && id >= 2 && hasContinuations()) return write(context, async () => {await clearContinuations(context); return commit();});
      return commit();
    }, true);},
    playbackContext: contextSnapshot,
    selectPlaybackContext({selectionToken, index, filterPolicyOverride} = {}, external) {return act(external, context => {
      if (filterPolicyOverride !== undefined && filterPolicyOverride !== 'bypass-once' && filterPolicyOverride !== 'same-rate-once')
        throw new Error('单次滤波策略无效。');
      const matches = () => contextSnapshot().selectionToken === selectionToken && typeof selectionToken === 'string';
      if (!matches() || !integer(index, 0, playlist.entries.length - 1)) throw CONTEXT_CHANGED();
      const list = playlist, anchor = current;
      const guard = pausedHold ? () => playlist === list && current === anchor : matches;
      pausedHold = null; boundary.reset();
      return start(targetFor(list, index), context, guard, {filterPolicyOverride: filterPolicyOverride ?? null})
        .then(result => {if (!result) throw CONTEXT_CHANGED(); return result;});
    }, true);},
    queueList: queueSnapshot,
    queueAdd(input) {
      if (closed) throw cancelled();
      if (editingLibrary) throw libraryBusy();
      const tracks = locationsFrom(input).map(playbackTrack);
      boundary.reset();
      const append = () => {
        if (closed) throw cancelled();
        if (editingLibrary) throw libraryBusy();
        boundary.reset();
        queue = [...queue, ...tracks.map(track => ({id: ++entryCounter, track}))]; queueRevision++;
        publish();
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
      return {...output, version, volume: gain().volume};
    },
    async outputs() {await initialize({refreshOutputs: true}); await peqPresets.load(); return outputSnapshot();},
    async peqList() {
      await peqPresets.load();
      const output = selectedDevice() || selection;
      const wasapi = supportsPcmProcessing(output);
      return peqPresets.list({deviceId: output?.id ?? null, wasapi, featureEnabled: peqEnabled});
    },
    async peqSave(payload = {}, external) {
      await peqPresets.load();
      const markPausedHoldFilterChanged = () => {
        if (!pausedHold) return false;
        pausedHold = {...pausedHold, allowFilterChange: true};
        return true;
      };
      const clearQueuedContinuations = async () => {
        if (!hasContinuations()) return true;
        try {
          await write(null, () => clearContinuations());
          return true;
        } catch {
          disableAuto();
          boundary.reset();
          publish();
          return false;
        }
      };
      if (payload.action === 'set-global-enabled') {
        if (typeof payload.enabled !== 'boolean') {
          throw Object.assign(new Error('enabled 参数必须为布尔值。'), {code: 'ERR_PEQ_INVALID'});
        }
        await peqPresets.setEnabled(payload.enabled);
        await clearQueuedContinuations();
        markPausedHoldFilterChanged();
        publish();
        return {enabled: peqPresets.enabled};
      }
      if (payload.action === 'save-preset') {
        const saved = await peqPresets.savePreset(payload.preset || payload);
        await clearQueuedContinuations();
        if (markPausedHoldFilterChanged()) publish();
        return saved;
      }
      if (payload.action === 'delete-preset') {
        const saved = await peqPresets.deletePreset(payload.presetId);
        await clearQueuedContinuations();
        if (markPausedHoldFilterChanged()) publish();
        return saved;
      }
      if (payload.action === 'bind-device') {
        if (payload.applyNow !== undefined && typeof payload.applyNow !== 'boolean') {
          throw Object.assign(new Error('applyNow 参数必须为布尔值。'), {code: 'ERR_PEQ_INVALID'});
        }
        const output = selectedDevice() || selection;
        if (payload.deviceId && output?.id && payload.deviceId !== output.id)
          throw Object.assign(new Error('所选设备已改变，请刷新后重试。'), {code: 'ERR_PEQ_INVALID'});
        const saved = await peqPresets.bindDevice(payload);
        const holdUpdated = markPausedHoldFilterChanged();
        if (payload.applyNow !== true) {
          await clearQueuedContinuations();
          if (holdUpdated) publish();
          return saved;
        }
        if (external?.abxBlocked === true || (typeof abxActive === 'function' && abxActive() === true)) {
          if (holdUpdated) publish();
          return {...saved, applied: false, reason: 'abx-active'};
        }
        if (controlsUncertain() || !activeState(playbackState()) || !current) {
          if (holdUpdated) publish();
          return {...saved, applied: false, reason: 'not-playing'};
        }
        if (!supportsPcmProcessing(current.output)) {
          if (holdUpdated) publish();
          return {...saved, applied: false, reason: 'not-wasapi'};
        }
        if (current.dsd || native.dsdTransport) {
          if (holdUpdated) publish();
          return {...saved, applied: false, reason: 'dsd-bypassed'};
        }
        if (payload.deviceId && current.output?.id !== payload.deviceId) {
          if (holdUpdated) publish();
          return {...saved, applied: false, reason: 'device-mismatch'};
        }
        if (pausedHold) {
          publish();
          return {...saved, applied: false, reason: 'paused-next-resume'};
        }
        const activeLoad = current;
        try {
          let reopenReason = 'reopened-from-start';
          await act(external, async context => {
            let clock, reopenLoad;
            await write(context, async () => {
              if (!activeState(native.state) || current !== activeLoad) throw CONTEXT_CHANGED();
              const before = native;
              abLoop.invalidate({reason: 'peq-apply', keepBookmarkFreeze: true});
              await proveReleased(context);
              context.check();
              if (!current || current.token !== native.token || current.eventEpoch) throw CONTEXT_CHANGED();
              reopenLoad = current;
              clock = releasedClock(reopenLoad, before.token === native.token ? before : native);
            });
            const target = {entry: reopenLoad.entry, playlist: reopenLoad.playlist, index: reopenLoad.index, removed: reopenLoad.removed};
            const syntheticHold = {
              ...clock,
              holdGeneration: ++holdGenerationCounter,
              releaseEvidence
            };
            try {
              const res = await start(target, context, undefined, {
                hold: syntheticHold,
                allowFilterChange: true,
                filterPolicyOverride: reopenLoad.filterPolicyOverride ?? null
              });
              reopenReason = 'reopened-at-position';
              return res;
            } catch (posErr) {
              if (posErr?.code !== 'PCM_SEEK_REOPEN_REQUIRED') throw posErr;
              return start(target, context, undefined, {
                filterPolicyOverride: reopenLoad.filterPolicyOverride ?? null
              });
            }
          }, true);
          return {...saved, applied: true, reason: reopenReason};
        } catch (error) {
          if (error?.code === 'STILL_CANCELLED') {
            return {...saved, applied: false, stopped: !activeState(playbackState()), reason: 'STILL_CANCELLED', applyError: error.message || null};
          }
          return {...saved, applied: false, stopped: true, reason: error?.code || 'reopen-failed', applyError: error?.message || null};
        }
      }
      throw Object.assign(new Error('PEQ 保存动作无效。'), {code: 'ERR_PEQ_INVALID'});
    },
    peqStore: peqPresets,
    setAudioPreferences({rateRule, loudness, dsdMode, confirmFullScaleDsd, volumeLimit, deemphasisPolicy} = {}) {return act(undefined, async context => {
      await initialize(); context.check();
      return write(context, async () => {
        if (deemphasisPolicy !== undefined) {
          await audioPreferences.setDeemphasisPolicy(deemphasisPolicy, context.check);
          if (hasContinuations()) {
            try { await clearContinuations(context); }
            catch { disableAuto(); boundary.reset(); }
          }
          if (pausedHold) pausedHold = {...pausedHold, allowFilterChange: true};
          publish(); return outputSnapshot();
        }
        if (volumeLimit !== undefined) return changeLimit(volumeLimit, context);
        if (['dop', 'asio-native'].includes(dsdMode) && gain().volume < 1 && confirmFullScaleDsd !== true)
          throw errorWith('DSD_FULL_SCALE_CONFIRMATION_REQUIRED', 'DSD 将绕过 PCM 音量和上限，以满幅直通。请先确认。');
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
        pausedHold = null; disableAuto(); boundary.reset(); abLoop.invalidate({reason: 'audio-preferences', keepBookmarkFreeze: true});
        if (!releaseEvidence) {await proveReleased(context); context.check();}
        if (pcm !== undefined) await audioPreferences.setPcm(pcm, context.check);
        if (dsdMode !== undefined) await audioPreferences.setDsdMode(dsdMode, selectedDevice()?.id, context.check);
        publish(); return outputSnapshot();
      });
    }, true);},
    setPrecisionPolicy(value) {return act(undefined, async context => {
      if (!validPrecisionPolicy(value)) throw errorWith('STILL_PRECISION_POLICY_INVALID', 'WASAPI 有效位策略无效。');
      await initialize(); context.check();
      return write(context, async () => {
        if (negotiated.precisionPolicy !== 1) throw errorWith('STILL_PRECISION_POLICY_UNAVAILABLE', '当前本地内核不支持设置 WASAPI 有效位策略。');
        if (value !== audioPreferences.precisionPolicy) {
          if (activeState(playbackState()) && current?.output.mode === 'wasapi-exclusive') {
            disableAuto(); boundary.reset(); abLoop.invalidate({reason: 'precision-policy', keepBookmarkFreeze: true});
            await proveReleased(context); context.check();
          }
          await audioPreferences.setPrecisionPolicy(value, () => context.check());
        }
        publish(); return outputSnapshot();
      });
    }, true);},
    selectOutput(id) {
      if (id !== selection?.id) boundary.reset();
      cancelVolumeIntents();
      return act(undefined, async context => {
        if (!validOutputId(id)) throw errorWith('STILL_OUTPUT_SELECTION_INVALID', '输出标识无效。');
        await initialize(); context.check();
        const host = connection;
        return write(context, async () => {
          const online = () => {
            const output = availableOutputs.find(item => item.id === id);
            if (!output || host !== connection || status !== 'ready') throw errorWith('STILL_OUTPUT_DISCONNECTED', '所选音频设备当前不可用。');
            return output;
          };
          if (!availableOutputs.some(item => item.id === id)) {await readOutputs(host); context.check();}
          online();
          if (pausedHold) {pausedHold = null; disableAuto(); boundary.reset();}
          if (selection?.id !== id) {
            disableAuto(); boundary.reset(); abLoop.invalidate({reason: 'output-changed', keepBookmarkFreeze: true});
            if (!releaseEvidence) {await proveReleased(context); context.check();}
          }
          if (volumes.pendingMigration) {await volumes.migrate(selectedDevice()?.id); context.check();}
          // Never reuse discovery that started while the old stream was still active.
          if (outputRead?.host === host) {await outputRead.work; context.check();}
          await readOutputs(host); context.check();
          await rememberSelection(online(), context);
          setError(null); context.check(); publish(); return outputSnapshot();
        });
      }, true);
    },
    peekContinuityState() {
      const state = snapshot();
      const filter = publicFilterState();
      return {
        selection: selectedDevice(),
        output: state.output,
        capabilities: capabilities(),
        pcmPreferences: audioPreferences.pcm,
        deemphasisPolicy: audioPreferences.deemphasisPolicy,
        peqActive: Boolean(filter.peqActive),
        peq: filter.peq,
        outputRevision,
        dspGaplessEnabled: Boolean(dspGaplessEnabled),
        endLatch: state.endLatch,
        playbackOccurrence: state.playbackOccurrence
      };
    },
    async audioDetails() {
      await getState();
      const state = snapshot(), outputs = outputSnapshot();
      const hardware = (negotiated.submittedSignalPath === 1 ? state.submittedSignalPath : state.signalPath)?.hardware;
      const loudnessSource = activeLoudnessSource();
      const crossBoundaryPeakVerified = current?.frozenDspPlan && current.frozenDspPlan.srcQuality !== null
        ? current.frozenDspPlan.crossBoundaryPeakVerified === true
        : current?.crossBoundaryPeakVerified === false ? false : undefined;
      return {available: state.available, backendReachable: state.backendReachable, selection: outputs.selected, ...gain(),
        configured: selectedDevice(), active: outputs.active, outputConnection: outputs.outputConnection,
        source: state.currentTrack, signalPath: state.signalPath, submittedSignalPath: state.submittedSignalPath,
        signalVerdict: state.signalVerdict,
        ...(loudnessSource ? {loudnessSource} : {}),
        ...(crossBoundaryPeakVerified !== undefined ? {crossBoundaryPeakVerified} : {}),
        outputHealth: state.outputHealth,
        boundaryHealth: boundaryHealth.list(),
        abLoop: state.abLoop,
        pcmProcessing: state.pcmProcessing, pcmPolicy: state.pcmPolicy, dsdTransport: state.dsdTransport,
        pcmPreferences: audioPreferences.pcm,
        recoveryOptions: state.recoveryOptions,
        holdGeneration: state.holdGeneration,
        checkpointBudgetReason: state.checkpointBudgetReason,
        ...publicFilterState(),
        position: state.position, duration: state.duration, state: state.state, released: !!releaseEvidence,
        releaseEvidence: releaseEvidence && {...releaseEvidence}, capabilities: capabilities(), actualDacRate: null,
        measured: {exclusive: null, sampleRate: hardware?.sampleRate ?? null, bitsPerSample: hardware?.bitsPerSample ?? null, channels: hardware?.channels ?? null},
        unknowns: ['DAC 实际接收的采样率、位深与声道数未独立测量。'], error: state.error};
    },
    isExclusiveActive: () => hasActiveExclusive(),
    isExclusiveSelected: () => Boolean(selectedDevice() && selectedDevice().mode !== 'default'),
    boundaryHealthList: () => boundaryHealth.list(),
    close() {
      if (closing) return closing;
      const preQuitSample = captureBookmark(), held = Boolean(pausedHold);
      pausedHold = null;
      closed = true; status = 'closed'; abLoop.invalidate({reason: 'close', keepBookmarkFreeze: true});
      const barrier = cancelPending();
      closing = (async () => {
        await barrier; await initialization?.catch(() => {});
        const evidence = connection ? await retire(connection) : releaseEvidence;
        // Held pauses and seeks have already persisted their logical time.
        // The idle helper's quit reply still contains the old hardware time.
        if (!held) await flushReleasedBookmark('quit', preQuitSample);
        return {released: true, evidence: {...evidence}};
      })();
      const attempt = closing;
      attempt.catch(() => {if (closing === attempt) closing = null;});
      return closing;
    }
  };
}

module.exports = {createGStreamerService, createGStreamerAbxPreview, ABX_MIN_DURATION_SECONDS, ABX_MAX_DURATION_SECONDS};
