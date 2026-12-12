'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const {pathToFileURL} = require('node:url');
const {randomUUID} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {createHandlers, resolveHifiAlbum, createLibraryView, refreshLibraryView, invokeSafely, mapPlayer, mapQueue, safeCoverPath, windowSize, validateDiagnosticLayout, registerApplicationSchemes, createLyricsTrackResolver, isTrustedApplicationSender, commandAvailability} = require('./ipc-handlers');
const {withSmokeLyricsFixture, SMOKE_READ_CHANNELS, validateSmokePlan, runDesktopSmoke} = require('./smoke');
const {isApprovedPublicRequest, createPublicFetchService} = require('./public-fetch');
const {createRuntimeLog, installRuntimeFailureHandlers, safeRuntimeErrorCode} = require('./runtime-log');
const {createRuntimePoll, comparablePlayer, comparableSources} = require('./runtime-poll');
const {createShutdownCoverGc, retainedPlayerCoverUrls} = require('./shutdown-cover-gc');
const {createSettingsService} = require('./settings');
const {createPlaybackCoordinator} = require('./playback-coordinator');
const {emptySpectrum} = require('./empty-spectrum');
const {createMediaFileReader} = require('./media-file-safety');
const {COVER_LIMITS} = require('./local-covers');
const {createHifiAnalysis} = require('./hifi-analysis');
const {createNativeCoverTransform} = require('./native-cover-transform');
const {createDesktopIntegration, desktopWindowOptions} = require('./desktop-integration');
const {createDesktopArtworkReader} = require('./desktop-artwork');
const {appDataDirectory, gstreamerRuntime} = require('./gstreamer-runtime');
const dacContextChanged = () => Object.assign(new Error('当前设备或会话已改变，请重新发起 DAC 授权。'), {code: 'STILL_DAC_CONTEXT_CHANGED'});
function sameDacState(left, right) {
  return Boolean(left && right && left.session === right.session && left.selectionEpoch === right.selectionEpoch &&
    left.output.typeId === right.output.typeId && left.output.deviceId === right.output.deviceId && left.output.endpoint === right.output.endpoint);
}
function currentOwnedDacState(rawFoobar, backend) {
  const state = rawFoobar.getDacAuthorizationState?.(), info = backend.getInfo();
  return state?.session && info.owned === true && info.available === true && !info.pendingHandoff && state.session === backend.getSession?.() ? state : null;
}
function createDacCurrentReaders({rawFoobar, backend, coordinator, isActive}) {
  function getCurrent() {
    if (!isActive()) return null;
    const state = currentOwnedDacState(rawFoobar, backend);
    const versionScope = state && backend.getDacVersionScope?.(state.session);
    return versionScope ? {...state, generation: coordinator.currentGeneration(), versionScope} : null;
  }
  return {getCurrent, async readCurrent({signal} = {}) {
    const before = getCurrent();
    if (!before || signal?.aborted) return null;
    const fresh = await rawFoobar.readDacAuthorizationState({signal}), current = getCurrent();
    return !signal?.aborted && sameDacState(before, fresh) && sameDacState(before, current) && before.generation === current.generation &&
      JSON.stringify(before.versionScope) === JSON.stringify(current.versionScope) ? current : null;
  }};
}
function createDacWindowConfirmation({dialog, getWindow, getGeneration, getSignal, isActive}) {
  return async (preview, caller) => {
    const window = getWindow(), signal = getSignal();
    const current = () => !signal.aborted && isActive() && window && window === getWindow() && !window.isDestroyed() &&
      window.webContents === caller.sender && caller.windowGeneration === getGeneration();
    if (!current() || !['hardware-instance', 'windows-endpoint'].includes(preview?.scope)) return false;
    const endpointOnly = preview.scope === 'windows-endpoint';
    const labels = {'exclusive-check': '短暂申请所选 PCM 格式的独占音频流并释放',
      'owned-exit-fallback': '交接条件满足时正常关闭 STILL 的专属播放内核'};
    const scopeDetail = endpointOnly ? [
      '本次授权只绑定这台电脑上当前的 Windows 音频端点。',
      '此范围可用于缺少可确认的稳定唯一标识的设备。',
      '换接口、端点 GUID 变化或设备重新枚举后，需要再次确认。',
      '如果 Windows 无法区分替换后的物理设备，这项授权也无法区分。'
    ] : [
      '此授权绑定经核验的 USB 硬件实例和当前 Windows 音频端点。',
      '换接口、端点 GUID 变化或设备重新枚举后，需要重新核验并确认。'
    ];
    const detail = [...scopeDetail, ...preview.capabilities.map(capability => labels[capability]),
      `验证格式为 48 kHz、${preview.validationFormat.bits} 位、双声道 PCM。`, '授权期限为 30 天，可在音频设置中撤销。'].join('\n');
    const result = await dialog.showMessageBox(window, {type: 'warning', title: endpointOnly ? 'USB DAC Windows 端点授权' : 'USB DAC 硬件实例授权',
      message: endpointOnly ? '授权 STILL 使用这台电脑上的当前 Windows 音频端点？' : '授权 STILL 使用这台 USB 设备和当前 Windows 音频端点？',
      detail, buttons: ['取消', '确认授权'], cancelId: 0, defaultId: 0, noLink: true, signal});
    return Boolean(current() && result?.response === 1);
  };
}
function beginCueShutdown(cueDiscovery) {
  let closing;
  try {closing = Promise.resolve(cueDiscovery?.close());}
  catch (error) {closing = Promise.reject(error);}
  // Closing invalidates discovery synchronously. Retain a failure for the
  // shutdown waiter even when backend exit takes longer than this promise.
  closing.catch(() => {});
  return closing;
}
async function waitForShutdownServices(...services) {
  const settled = await Promise.allSettled(services), failure = settled.find(value => value.status === 'rejected');
  if (failure) throw failure.reason;
}
function shutdownStartupServices({desktop, settings, coordinator, services = []}) {
  const desktopDone = (async () => desktop?.beginShutdown())();
  const settingsDone = desktopDone.catch(() => {}).then(() => settings?.close());
  const coordinated = (async () => coordinator?.beginShutdown().settled)();
  return waitForShutdownServices(desktopDone, coordinated, settingsDone, ...services.map(close => Promise.resolve().then(close)));
}
function createDesktopPlaybackCallbacks({coordinator, mapState = value => value, getRuntimeState = () => ({})}) {
  const checkWritable = () => {
    const permission = commandAvailability('player:stop', getRuntimeState());
    if (!permission.ok) throw new Error(permission.error);
  };
  const mapCurrentState = state => {
    if (typeof coordinator.currentGeneration === 'function' && state.generation !== coordinator.currentGeneration()) {
      throw Object.assign(new Error('当前播放来源或状态已改变。'), {code: 'STILL_CONTEXT_CHANGED'});
    }
    return mapState(state);
  };
  return {
    async performAction({action, source, generation, position, playbackOccurrence} = {}) {
      checkWritable();
      if (!['play', 'pause', 'toggle', 'stop', 'next', 'previous', 'seek'].includes(action) ||
          source !== 'local' || !Number.isSafeInteger(generation) || generation < 0 ||
          action === 'seek' && (!Number.isFinite(position) || position < 0 || position > 604800)) throw new Error('桌面播放操作无效。');
      return mapCurrentState(await coordinator.commandForCurrentSource(source, generation, action === 'play' ? 'resume' : action,
        ...(action === 'seek' ? [playbackOccurrence ? {position, playbackOccurrence} : position] : [])));
    },
    async stopAndRelease(input) {
      checkWritable();
      if (typeof input?.isCurrent !== 'function') throw new Error('定时停止上下文无效。');
      const result = await coordinator.stopAndReleaseForCurrentSource(input);
      if (input.signal?.aborted || !input.isCurrent()) throw Object.assign(new Error('定时停止已取消。'), {code: 'STILL_CANCELLED'});
      return {...result, state: mapCurrentState(result.state)};
    }
  };
}
async function createOnlineArtworkIntegration({protocol, createArtworkService}) {
  const artwork = createArtworkService();
  let registered = false, cleanup;
  const closeArtwork = () => {
    if (!cleanup) cleanup = (async () => {
      try {if (registered) {protocol.unhandle('still-online-art'); registered = false;}}
      finally {await artwork.close();}
    })();
    return cleanup;
  };
  try {
    // Only URLs registered by trusted local cover metadata can resolve. The
    // renderer receives opaque IDs; no IPC accepts a remote artwork URL.
    protocol.handle('still-online-art', request => artwork.handleRequest(request));
    registered = true;
    return {artworkUrlFor: value => artwork.urlFor(value), closeArtwork};
  } catch (error) {await closeArtwork(); throw error;}
}
async function resolveFoobarDir(startDirectory, override) {
  if (override) return path.resolve(override);
  return path.join(path.resolve(startDirectory), 'backend', 'foobar2000');
}
async function initializeBackend(backend, options) {
  try {return await backend.initialize(backend.getInfo?.().pendingHandoff ? {...options, start: false} : options);}
  catch (error) {
    if (requiresAbnormalStartupExit(backend, error) || requiresGracefulStartupFailure(backend)) throw error;
    return {...backend.getInfo(), available: false, error: error.message};
  }
}
function requiresAbnormalStartupExit(backend, error) {
  const info = backend.getInfo();
  return error?.code === 'STILL_BACKEND_STARTUP_UNCERTAIN' && error.abnormalStartupExitRequired === true &&
    info.startupCreated === true && info.abnormalStartupExitRequired === true && info.available !== true &&
    info.nativeReadySeen === false && info.sessionId == null && !backend.getSession?.();
}
function requiresGracefulStartupFailure(backend) {
  const info = backend.getInfo();
  return info.owned === true && info.nativeReadySeen === true;
}
async function prepareLocalPlaybackLifecycle({backend, foobar, bridge, isBridgeReady, onBridgeReady, getCuePlaybackRequests}, input, context) {
  context.check();
  const cueRequests = getCuePlaybackRequests ? await getCuePlaybackRequests(input.locations) : [];
  context.check();
  const paths = [...new Set([...input.locations.map(item => item.path), ...cueRequests.flatMap(request => [request.path, ...request.references])])];
  const prepared = await backend.preparePaths({paths, deferRestart: true}); context.check();
  const before = backend.getInfo();
  let connected = false;
  if (prepared.restartRequired || !before.available || !isBridgeReady()) {
    // A retired handoff lifetime has no state or device to probe. Only the
    // explicit local-play request below may construct its fresh replacement.
    if (!before.pendingHandoff) {
      await foobar.cancelPending(); context.check();
      const current = await foobar.getState(); context.check();
      if (current.available) {await foobar.stop(context); context.check();}
    }
    onBridgeReady(false);
    const info = await backend.ensureStarted({paths, allowRestart: true, explicitLocalPlay: true, signal: context.signal}); context.check();
    const state = await bridge.connect(info); context.check();
    if (state.available !== true) throw new Error(state.error || '重载后的专属播放连接尚未就绪。');
    connected = true;
  }
  await bridge.verifyHandoffRestore(context); context.check();
  if (connected) onBridgeReady(true);
}
async function revealBeforeBackend({openWindow, initialize}) {
  await openWindow();
  // Do not adopt/await this promise: the visible UI and its quit handler must
  // remain usable throughout slow process inspection and backend startup.
  return {completion: Promise.resolve().then(initialize)};
}
function guardFoobarService(service, getBackendInfo) {
  const canRead = () => {const info = getBackendInfo(); return !info.pendingHandoff && info.status !== 'standby' &&
    ((info.verified ?? info.available) || info.readVerified === true);};
  const canAccess = () => {const info = getBackendInfo(); return !info.pendingHandoff && info.status !== 'standby' &&
    info.available === true && (info.verified ?? true);};
  const offline = async () => {
    const info = getBackendInfo();
    return {available: false, state: 'unavailable', position: 0, duration: 0, volume: null, currentTrack: null,
      backendReachable: false, ...(!info.pendingHandoff && info.status !== 'standby' && typeof service.outputConnection === 'function' ? {outputConnection: await service.outputConnection()} : {}),
      error: info.error || (info.status === 'starting' ? '专属本地内核正在启动。' : '专属本地内核尚未通过进程与端口核验。')};
  };
  return new Proxy(service, {get(target, name) {
    if (name === 'playbackContext') return (...args) => canRead() ? target.playbackContext(...args) :
      Promise.resolve({status: 'unavailable', playlist: null, currentIndex: null, items: [], reason: 'backend-unavailable'});
    if (name === 'getState') return () => canRead() ? target.getState() : offline();
    if (name === 'audioDetails') return () => target.audioDetails({readBackend: Boolean(canRead())});
    if (name === 'capabilities') return () => ({...target.capabilities(), ...(!canAccess() ? {playback: false, installedOrReachable: false} : {})});
    const value = target[name];
    if (typeof value !== 'function') return value;
    if (['initialize', 'cancelPending', 'close', 'restoreInfo', 'on', 'off', 'disposeAfterProcessExit', 'outputConnection', 'transportStatus',
      'getHandoffStatus', 'finishOutputHandoff', 'prepareOutputHandoff', 'releaseOutput', 'getAudioTransportStatus', 'needsColdHandoffRestore'].includes(name)) return value.bind(target);
    if (['outputs', 'queueList', 'librarySnapshot'].includes(name)) return (...args) => {
      if (!canRead()) return offline().then(state => {throw new Error(state.error);});
      return value.apply(target, args);
    };
    return (...args) => {
      if (!canAccess()) return offline().then(state => {throw new Error(state.error);});
      return value.apply(target, args);
    };
  }});
}
function settleWithin(promise, milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({settled: false}), milliseconds);
    Promise.resolve(promise).then(value => {clearTimeout(timer); resolve({settled: true, value});}, error => {clearTimeout(timer); resolve({settled: true, error});});
  });
}
async function shutdownDesktop({coordinator, foobar, backend, desktop, cueDiscovery, cuePlaybackGuard, closeServices = [], syncPromise, smokeMode = false,
  bridgeSessionBound = true, cancelStartupRecovery = false, stopGraceMs = 500, drainTimeoutMs = 5000}) {
  const desktopDone = desktop?.beginShutdown();
  const cueDone = beginCueShutdown(cueDiscovery);
  cuePlaybackGuard?.beginShutdown();
  // Quiesce every queued write lane synchronously before coordinator cancellation.
  const hasShutdownPermit = typeof foobar.beginShutdownWrites === 'function';
  const shutdownWrites = hasShutdownPermit ? foobar.beginShutdownWrites() : null;
  // Cancellation is synchronous. Never await a possibly blocked HTTP fence
  // before giving the independently verified owned process its graceful exit.
  const {settled: coordinatorDone} = coordinator.beginShutdown();
  const owned = backend.getInfo().owned === true;
  if (!smokeMode && owned) await settleWithin(Promise.resolve().then(() => {
    if (!hasShutdownPermit) return foobar.stop(); // Compatibility for old DI stubs only.
    if (typeof shutdownWrites?.stop !== 'function') throw new Error('专属后端未提供安全退出控制许可。');
    return shutdownWrites.stop();
  }), stopGraceMs);
  let result;
  try {result = await backend.close({cancelStartupRecovery});}
  finally {await waitForShutdownServices(desktopDone, cueDone, cuePlaybackGuard?.close());}
  if (result?.exitEvidence && bridgeSessionBound) foobar.markBackendExited(result.exitEvidence);
  else if (owned && bridgeSessionBound) throw new Error('专属后端未提供经核验的退出证据；未宣称关闭成功。');
  const drains = Promise.resolve(desktopDone).then(() => Promise.all([coordinatorDone, foobar.close(), ...closeServices.map(close => close()), Promise.resolve(syncPromise)]));
  const outcome = await settleWithin(drains, drainTimeoutMs);
  if (!outcome.settled) throw new Error('专属进程退出后，仍未确认所有控制与数据保存结束。窗口保留，可查看诊断后再次退出。');
  if (outcome.error) throw outcome.error;
  return result;
}
async function run({runtimeBoundary} = {}) {
  // Install synchronously before Electron import, filesystem IO or any await.
  let runtimeApp = null, mainWindow, desktop, settings, coordinator, pollController, local, cancelCoverCollection = () => {};
  const fatalServices = [];
  let shuttingDown = false, shutdownComplete = false, shutdownFailure = null,
    caughtFailureWork = null, startupCleanupWork = null, closePlaybackContext = () => {};
  let caughtCleanup = () => startupCleanupWork ??= shutdownStartupServices({desktop, settings, coordinator, services: fatalServices});
  let fatalCleanup = () => caughtCleanup();
  const runtimeLog = runtimeBoundary?.log || createRuntimeLog();
  const onFatal = () => {
    shuttingDown = true; pollController?.stop(); closePlaybackContext(); cancelCoverCollection();
    return fatalCleanup();
  };
  const exit = code => runtimeApp ? runtimeApp.exit(code) : process.exit(code);
  const failures = runtimeBoundary?.failures || installRuntimeFailureHandlers({log: runtimeLog, onFatal, exit});
  if (runtimeBoundary) failures.configure({onFatal, exit});
  const assertActive = () => {if (failures.isFatal()) throw new Error('Application is exiting after a fatal runtime failure');};
  const handleStartupError = error => {
    if (caughtFailureWork) return caughtFailureWork;
    if (failures.isFatal()) return failures.completion();
    if (shuttingDown || shutdownFailure || shutdownComplete) return Promise.resolve();
    shuttingDown = true; pollController?.stop(); closePlaybackContext(); cancelCoverCollection();
    runtimeLog.record('startup-failed', {level: 'error', code: safeRuntimeErrorCode(error)});
    caughtFailureWork = (async () => {
      const outcome = await settleWithin(Promise.resolve().then(caughtCleanup), 10000);
      if ((outcome.settled && !Object.hasOwn(outcome, 'error')) || !mainWindow) {
        failures.dispose();
        runtimeApp ? runtimeApp.exit(1) : process.exit(1);
        return;
      }
      shutdownFailure = '启动未完成且安全退出尚待核验；当前仅保留只读状态与诊断，播放和更改操作已关闭。请查看诊断后再次退出。';
      shuttingDown = false; pollController?.start();
      if (mainWindow && !mainWindow.isDestroyed()) {mainWindow.show(); mainWindow.focus();}
      runtimeLog.record('shutdown-failed', {level: 'error', code: 'STILL_SHUTDOWN_FAILED'});
      if (runtimeApp) {
        const {dialog} = require('electron');
        dialog.showErrorBox('STILL 启动未完成', shutdownFailure);
      }
    })();
    return caughtFailureWork;
  };
  try {
  const {app, BrowserWindow, ipcMain, protocol, net, session, dialog, shell, Menu, screen, safeStorage, nativeTheme, nativeImage, powerSaveBlocker, globalShortcut} = require('electron');
  runtimeApp = app;
  registerApplicationSchemes(protocol);
  const root = path.resolve(__dirname, '../..');
  const runtimeRoot = app.isPackaged ? path.dirname(app.getPath('exe')) : root;
  let publicInstallation = null, publicPaths = null, assertPublicDataPaths = null;
  if (process.platform === 'win32') {
    const pub = require('./public-installation');
    assertPublicDataPaths = pub.assertPublicDataPaths;
    publicInstallation = await pub.readPublicInstallation(root); assertActive();
    publicPaths = publicInstallation ? pub.publicInstallationPaths({marker: publicInstallation,
      localAppData: process.env.LOCALAPPDATA, dataOverride: process.env.STILL_DATA_DIR}) : null;
  }
  const dataDir = appDataDirectory({publicDataDir: publicPaths?.dataDir, runtimeRoot});
  if (publicInstallation) {await assertPublicDataPaths(dataDir); assertActive();}
  // Keep Chromium cache and user preferences portable too.
  await fs.mkdir(path.join(dataDir, 'electron', 'session'), {recursive: true}); assertActive();
  if (publicInstallation) {await assertPublicDataPaths(dataDir); assertActive();}
  app.setPath('userData', path.join(dataDir, 'electron'));
  app.setPath('sessionData', path.join(dataDir, 'electron', 'session'));
  if (!app.requestSingleInstanceLock()) {runtimeLog.record('single-instance', {level: 'error'}); failures.dispose(); app.exit(process.env.STILL_SMOKE_TEST === '1' ? 1 : 0); return;}
  const smokeMode = process.env.STILL_SMOKE_TEST === '1';
  const metadataStreamUUID = randomUUID(); let metadataSequence = 0;
  let lastState = null, lastSources = null, libraryView = null, invalidatePlaybackContext = () => {};
  let emittedGeneration = -1, emittedRevision = -1, cachedPlayer = null;
  const currentPlayer = value => !(value.generation < (coordinator?.currentGeneration() ?? 0) ||
    (cachedPlayer && (value.generation < cachedPlayer.generation ||
      (value.generation === cachedPlayer.generation && value.revision < cachedPlayer.revision))));
  const rememberPlayer = (value, options) => {
    if (shuttingDown || failures.isFatal() || value.simulatedUIFixture === true || !currentPlayer(value)) return false;
    if (cachedPlayer !== value) {
      cachedPlayer = value;
      desktop?.observePlayer(value, options);
    }
    return true;
  };
  const emit = (name, value, onlyChanged = false) => {
    if (failures.isFatal() || shuttingDown || !mainWindow || mainWindow.isDestroyed()) return;
    if (name === 'player') {
      if ((value.simulatedUIFixture !== true && !currentPlayer(value)) || value.generation < emittedGeneration ||
          (value.generation === emittedGeneration && value.revision < emittedRevision)) return;
      const comparable = comparablePlayer(value);
      if (onlyChanged && isDeepStrictEqual(lastState, comparable)) return;
      lastState = comparable;
      emittedGeneration = value.generation; emittedRevision = value.revision;
      rememberPlayer(value);
    } else if (name === 'source') {
      const comparable = comparableSources(value);
      if (onlyChanged && isDeepStrictEqual(lastSources, comparable)) return;
      lastSources = comparable;
    }
    mainWindow.webContents.send(name, value);
  };
  app.on('second-instance', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
  app.on('window-all-closed', () => app.quit());
  await app.whenReady(); assertActive();
  let closeOnlineArtwork = async () => {}, closeMetadataCovers = async () => {};
  try {
  const publicNetwork = createPublicFetchService({session});
  const publicFetch = publicNetwork.fetch;
  const closePublicFetch = publicNetwork.close;
  fatalServices.push(closePublicFetch);
  nativeTheme.themeSource = 'dark';
  await fs.mkdir(dataDir, {recursive: true}); assertActive();
  settings = createSettingsService({dataDir});
  await settings.initialize(); assertActive();
  const {createLibraryService} = require('./library');
  const {createGStreamerService} = require('./gstreamer');
  const {createLyricsService} = require('./lyrics');
  const {createQqLyricsClient} = require('./qq-lyrics');
  let metadataCovers = null;
  const decorateTrack = (value, options = {priority: true}) => metadataCovers && !shuttingDown && !shutdownFailure && !failures.isFatal() ? metadataCovers.decorateTrack(value, options) : value;
  const decorateLibraryTrack = value => decorateTrack(value, {lookup: false});
  const decorateLibrarySnapshot = value => ({...value, tracks: value.tracks.map(decorateLibraryTrack),
    eventCursors: {...value.eventCursors, metadata: {streamId: metadataStreamUUID, sequence: metadataSequence}}});
  libraryView = createLibraryView();
  const library = createLibraryService({dataDir, coverTransform: createNativeCoverTransform(nativeImage),
    gstreamerCue: true, returnDeltas: true, onDelta: delta => {
    if (!libraryView.apply(delta)) return;
    if (delta.removedTrackIds?.length) metadataCovers?.forgetTracks(delta.removedTrackIds);
    emit('library', {...delta, tracks: delta.tracks.map(decorateLibraryTrack)});
  }, dialog, shell});
  fatalServices.push(() => library.close());
  const shutdownCoverGc = createShutdownCoverGc({library, record: (event, details) => runtimeLog.record(event, details)});
  cancelCoverCollection = shutdownCoverGc.cancel;
  const nativeRuntime = gstreamerRuntime({appRoot: root, dataDir});
  const hifiAnalysis = createHifiAnalysis(nativeRuntime);
  let abxPreview;
  local = createGStreamerService({dataDir, ...nativeRuntime, analysis: hifiAnalysis,
    resolveAlbum: track => resolveHifiAlbum(library, track, {libraryView}), enabled: !smokeMode, persistOutputSelection: !smokeMode,
    resolveLocation: location => library.resolveGStreamerLocation(location),
    resolveCueBatch: locations => library.resolveGStreamerCueBatch(locations),
    onUpdate: () => {
      invalidatePlaybackContext();
      void pollController?.tick();
    },
    onDiagnostic: ({kind, code}) => {
      if (kind === 'gstreamer-error') runtimeLog.record('gstreamer-error', {code, level: 'error'});
    }});
  fatalServices.push(() => local.close());
  const getBackendInfo = () => {
    const info = local.getInfo();
    return {...info, engine: 'GStreamer', executable: nativeRuntime.executable, runtimeRoot: nativeRuntime.runtimeRoot,
      ...(shutdownFailure ? {available: false, status: 'failed', error: shutdownFailure} : {})};
  };
  let artworkUrlFor = () => '';
  try {
    const {createOnlineArtworkService} = require('./online-artwork');
    const integration = await createOnlineArtworkIntegration({protocol,
      createArtworkService: () => createOnlineArtworkService({cacheDirectory: path.join(dataDir, 'artwork-cache'), fetchImpl: publicFetch})});
    artworkUrlFor = integration.artworkUrlFor; closeOnlineArtwork = integration.closeArtwork;
  } catch {runtimeLog.record('service-unavailable');}
  fatalServices.push(() => closeOnlineArtwork(), () => closeMetadataCovers());
  try {
    const {createMetadataCoverService} = require('./metadata-covers');
    metadataCovers = createMetadataCoverService({cacheDirectory: path.join(dataDir, 'cover-metadata-cache'), artworkUrlFor, fetchImpl: publicFetch,
      contact: settings.get().onlineCovers?.musicBrainzContact || '',
      onChange: async ({trackIds}) => {
        if (shuttingDown || shutdownFailure || failures.isFatal() || !libraryView.isInitialized()) return;
        const requested = new Map(libraryView.getTracks(trackIds).map(track => [track.id, track]));
        const available = await library.getTracks(trackIds);
        if (shuttingDown || shutdownFailure || failures.isFatal()) return;
        const current = new Map(libraryView.getTracks(trackIds).map(track => [track.id, track]));
        const tracks = available.filter(track => requested.get(track.id) && current.get(track.id) === requested.get(track.id)).map(decorateLibraryTrack);
        if (!tracks.length) return;
        const {revision} = libraryView.summary();
        emit('library', {kind: 'library-delta', eventId: 'metadata:' + metadataStreamUUID + ':' + (++metadataSequence),
          baseRevision: revision, revision, tracks, removedTrackIds: []});
      }});
    closeMetadataCovers = () => metadataCovers.close();
    // Cache initialization and public metadata lookups must not delay the
    // window or either playback engine.
    Promise.resolve(metadataCovers.initialize()).catch(() => runtimeLog.record('service-unavailable'));
  } catch {runtimeLog.record('service-unavailable');}
  coordinator = createPlaybackCoordinator({engines: {local},
    preemptPreview: () => abxPreview?.preempt() ?? {released: true}});
  const {createGStreamerAbxPreview} = require('./gstreamer');
  const quietPreview = path.isAbsolute(process.env.STILL_DATA_DIR || '') && process.env.STILL_HIFI_ABX_PEAK_LIMIT_DBFS === '-60';
  if (!smokeMode) abxPreview = createGStreamerAbxPreview({dataDir, ...nativeRuntime, readRoute: local.previewRoute,
    reserveOutput: coordinator.acquirePreview, peakLimitDbfs: quietPreview ? -60 : -12});

  const {createDiagnosticsService} = require('./diagnostics');
  const getBuildSnapshot = async () => ({version: app.getVersion(), electronVersion: process.versions.electron,
    platform: process.platform, arch: process.arch});
  const safeDiagnosticRead = async read => {
    try {return await read();}
    catch {return {available: false, status: 'unavailable'};}
  };
  const diagnosticExport = createDiagnosticsService({dataDir, getRuntimeLog: () => runtimeLog.snapshot(),
    getSpectrumDiagnostics: () => local.getSpectrumDiagnostics?.(), getSnapshot: async () => {
      const [playerState, localAudio] = await Promise.all([
        safeDiagnosticRead(() => coordinator.getState()), safeDiagnosticRead(() => local.audioDetails())
      ]);
      return {player: mapPlayer(playerState, libraryView.playerTracks(playerState), decorateTrack), sources: await handlers['source:status'](),
        backend: getBackendInfo(), audio: localAudio, build: await getBuildSnapshot(), handoff: coordinator.cachedHandoffStatus?.() ?? null};
    }});
  const getLyricsTrack = createLyricsTrackResolver({library});
  const lyrics = createLyricsService({dataDir, getTrack: getLyricsTrack, getSettings: () => settings.get(), fetchImpl: publicFetch,
    fallbackClient: createQqLyricsClient({fetchImpl: publicFetch})});
  fatalServices.push(() => lyrics.close(), () => diagnosticExport.close?.());
  const initialLibrary = await library.initialize({reset: process.argv?.includes('--reset-library') === true}); assertActive();
  if (!Array.isArray(initialLibrary?.tracks) || initialLibrary.kind === 'library-delta' || !libraryView.replace(initialLibrary)) {
    const snapshot = await library.list(); assertActive();
    libraryView.replace(snapshot);
  }
  await lyrics.initialize(); assertActive();
  async function retryLocalBackend() {
    if (shuttingDown || shutdownFailure || failures.isFatal()) throw new Error('程序正在关闭，不能重连播放内核。');
    await coordinator.withNormalOutput(async () => {
      await coordinator.cancelPending();
      await local.retry();
    });
    return getBackendInfo();
  }
  const coverReader = createMediaFileReader();
  const COVER_MIME = {jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif'};
  protocol.handle('still-cover', async request => {
    try {
      if (request.method && request.method !== 'GET') return new Response('Method Not Allowed', {status: 405});
      const file = await safeCoverPath(request.url, path.join(dataDir, 'covers'));
      const {bytes} = await coverReader.read(file, {maxBytes: COVER_LIMITS.maxSourceBytes});
      const ext = path.extname(file).slice(1).toLowerCase();
      return new Response(bytes, {status: 200, headers: {
        'content-type': COVER_MIME[ext] || 'application/octet-stream',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'cross-origin',
        'access-control-allow-origin': '*',
        'referrer-policy': 'no-referrer'
      }});
    } catch {return new Response('Cover unavailable', {status: 404});}
  });
  Menu.setApplicationMenu(null);
  const placement = desktopWindowOptions({settings: settings.get(), screen});
  mainWindow = new BrowserWindow({...placement.options, show: false, title: 'STILL · 静室', backgroundColor: '#0b0c0f', autoHideMenuBar: true,
    ...(process.platform === 'win32' ? {titleBarStyle: 'hidden', titleBarOverlay: {color: '#0b0c0f00', symbolColor: '#d8dce6', height: 34}} : {}),
    webPreferences: {preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, autoplayPolicy: 'user-gesture-required'}});
  mainWindow.once('ready-to-show', () => {if (!mainWindow.isDestroyed()) mainWindow.show();});
  mainWindow.on('close', event => {if (!shutdownComplete) {event.preventDefault(); app.quit();}});
  const rendererFile = path.join(root, 'src/renderer/index.html');
  const expectedUrl = pathToFileURL(rendererFile).href;
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  mainWindow.webContents.setAudioMuted(true);
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  mainWindow.webContents.on('console-message', event => runtimeLog.record('renderer-console', {level: event.level, source: event.sourceId, line: event.lineNumber}));
  mainWindow.webContents.on('preload-error', (_event, file) => runtimeLog.record('preload-error', {level: 'error', source: file}));
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    runtimeLog.record('renderer-exited', {level: 'error', exitCode: details.exitCode});
    if (!smokeMode && !shuttingDown) {dialog.showErrorBox('STILL 界面异常退出', `界面进程已退出：${details.reason}。请重新打开 STILL。`); app.quit();}
  });
  mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);
  const getRestoreInfo = async () => ({dataDir, audioEngine: 'GStreamer',
    guide: path.join(root, 'docs', 'gstreamer-playback.md'), runtimeRoot,
    backendError: local.getInfo().error || null, managedBackend: getBackendInfo(), library: libraryView.summary()});
  const observePlayer = (state, options) => {if (rememberPlayer(state, options)) diagnosticExport.observePlayer(state);};
  const observeSources = value => {desktop?.observeSources(value); diagnosticExport.observeSources(value);};
  let handlers = createHandlers({library, localEngine: local, coordinator, hifiAnalysis, abxPreview, lyrics, settings, dialog, shell, dataDir, emit,
    window: () => mainWindow, version: app.getVersion(), getRestoreInfo, libraryView,
    getLibrarySnapshot: async () => {
      if (!libraryView.matchesSnapshotState(library.getSnapshotState?.())) await refreshLibraryView(library, libraryView);
      return libraryView.snapshot();
    },
    getLibraryTracks: libraryView.tracks, findLibraryTrackByLocation: libraryView.findTrackByLocation, getPlayerTracks: state => libraryView.playerTracks(state),
    getQueueTracks: queue => libraryView.queueTracks(queue), getLibraryPlaylist: id => libraryView.getPlaylist(id), libraryReturnsDeltas: true,
    onSettingsChanged: value => {metadataCovers?.setContact(value.onlineCovers?.musicBrainzContact || ''); desktop?.observeSettings(value);}, getBackendInfo,
    getRuntimeState: () => ({readOnly: Boolean(shutdownFailure), fatal: failures.isFatal(), shuttingDown}), getLyricsTrack, decorateLibrarySnapshot, decorateTrack, decorateLibraryTrack,
    readSpectrum: () => shuttingDown || shutdownFailure ? emptySpectrum({reason: 'disposed'}) :
      local.readSpectrum({player: cachedPlayer, generation: coordinator.currentGeneration()}),
    spectrumSupported: true,
    persistUIState: !smokeMode,
    exportDiagnostics: smokeMode ? undefined : options => diagnosticExport.exportSnapshot(options),
    observeDiagnosticPlayer: observePlayer,
    observeDiagnosticSources: observeSources,
    retryBackend: smokeMode ? undefined : retryLocalBackend});
  closePlaybackContext = handlers.closePlaybackContext;
  invalidatePlaybackContext = handlers.invalidatePlaybackContext;
  const readRuntimeStatus = handlers.readRuntimeStatus;
  const cancelHifi = handlers.cancelHifi;
  const getActualPlayer = handlers['player:state'];
  let mediaManifestSha256;
  if (process.platform === 'win32') {
    try {
      const {readDesktopMediaRuntimeAssets} = require('./backend-job');
      mediaManifestSha256 = (await readDesktopMediaRuntimeAssets(root)).desktopMediaManifest.sha256;
    }
    catch (error) {runtimeLog.record('desktop-integration', {code: safeRuntimeErrorCode(error) || 'STILL_DESKTOP_RUNTIME_ASSET_UNVERIFIED'});}
  }
  assertActive();
  const desktopCallbacks = createDesktopPlaybackCallbacks({coordinator,
    getRuntimeState: () => ({readOnly: Boolean(shutdownFailure), fatal: failures.isFatal(), shuttingDown}),
    mapState: state => {
      const mapped = mapPlayer(state, libraryView.playerTracks(state), decorateTrack);
      observePlayer(mapped); return mapped;
    }});
  desktop = createDesktopIntegration({window: mainWindow, screen, settings, powerSaveBlocker, globalShortcut,
    runtimeRoot: root, mediaManifestSha256, enabled: !smokeMode, readOnly: false,
    getPlayer: () => getActualPlayer({}), getSources: () => handlers['source:status']({}), ...desktopCallbacks,
    getArtwork: createDesktopArtworkReader({net, nativeImage}), emit,
    onError: ({code}) => runtimeLog.record('desktop-integration', {code})});
  desktop.restoreWindow();
  Object.assign(handlers, desktop.handlers);
  const simulatedUIFixture = process.env.STILL_SMOKE_LYRICS_FIXTURE === '1';
  handlers = withSmokeLyricsFixture(handlers, {enabled: simulatedUIFixture, smokeMode,
    track: smokeMode ? libraryView.tracks().find(item => item.valid !== false && item.coverUrl && /[\u3400-\u9fff]/.test(item.title)) || libraryView.tracks().find(item => item.valid !== false) : undefined});
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, async (event, payload) => {
    if (!isTrustedApplicationSender(event, mainWindow, expectedUrl)) return {ok: false, error: 'Untrusted application sender'};
    const permission = commandAvailability(channel, {fatal: failures.isFatal(), shuttingDown, readOnly: Boolean(shutdownFailure)}, {payload});
    if (!permission.ok) return permission;
    if (smokeMode && !SMOKE_READ_CHANNELS.has(channel)) {
      const error = `Read-only desktop smoke blocked command: ${channel}`;
      runtimeLog.record('smoke-blocked', {level: 'error'}); return {ok: false, error};
    }
    const response = await invokeSafely(handler, payload);
    if (!response.ok) emit('error', {channel, message: response.error});
    return response;
  });
  const pollFailures = new Map();
  pollController = createRuntimePoll({
    sources: ['local'],
    read: simulatedUIFixture ? async (current, source) => {
      const value = await readRuntimeStatus(current, source);
      return value && current() ? {...value, state: await handlers['player:state']()} : null;
    } : readRuntimeStatus,
    publish({sources, state}, _current, source) {
      if (shuttingDown || failures.isFatal() || (state.simulatedUIFixture !== true && !currentPlayer(state))) return;
      observeSources(sources);
      observePlayer(state, {sampleTimeline: source === (state.source || state.lastSource || 'local')});
      emit('source', sources, true);
      emit('player', state, true);
      pollFailures.delete(source);
    },
    onError(error, source) {
      const code = safeRuntimeErrorCode(error);
      if (!pollFailures.has(source) || pollFailures.get(source) !== code) {
        pollFailures.set(source, code);
        runtimeLog.record('poll-failed', {code});
      }
      if (source !== (cachedPlayer?.source || cachedPlayer?.lastSource || 'local')) return;
      emit('player', {available: false, state: 'unavailable', source: null, position: 0, duration: 0, volume: null,
        generation: coordinator.currentGeneration(), revision: coordinator.currentRevision(), error: shutdownFailure || '读取播放状态失败。'}, true);
    }
  });
  let shutdownWork = null, normalShutdownResult;
  const closeReadServices = () => waitForShutdownServices(
    closeMetadataCovers(), closeOnlineArtwork(), library.close(), lyrics.close(), closePublicFetch()
  );
  const beginShutdown = ({forceCloseReadServices = false} = {}) => {
    if (!shutdownWork) {
      const desktopDone = desktop?.beginShutdown();
      const coordinated = coordinator.beginShutdown().settled;
      const localExit = Promise.resolve().then(() => local.close());
      shutdownWork = (async () => {
        cancelHifi?.();
        const settingsDone = Promise.resolve(desktopDone).catch(() => {}).then(() => settings.close());
        const core = forceCloseReadServices
          ? waitForShutdownServices(coordinated, localExit, desktopDone, settingsDone, closeReadServices())
          : waitForShutdownServices(coordinated, localExit, desktopDone, settingsDone);
        const drained = await settleWithin(core, 10000);
        if (!drained.settled) throw new Error('GStreamer 与数据服务尚未完全退出。');
        if (drained.error) throw drained.error;
        const result = await localExit;
        if (result?.released !== true || !result.evidence) throw new Error('GStreamer 音频输出的退出状态尚未确认。');
        if (!forceCloseReadServices) {
          const readDrained = await settleWithin(closeReadServices(), 5000);
          if (!readDrained.settled) throw new Error('数据与封面服务尚未完全退出。');
          if (readDrained.error) throw readDrained.error;
        }
        return result;
      })().finally(() => {shutdownWork = null;});
    }
    return shutdownWork;
  };
  fatalCleanup = () => beginShutdown({forceCloseReadServices: true});
  caughtCleanup = () => beginShutdown({forceCloseReadServices: true});
  app.on('before-quit', event => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (shuttingDown || failures.isFatal()) return;
    const coverEligible = !smokeMode && !shutdownFailure && !caughtFailureWork && local.getInfo().available === true;
    const retainUrls = retainedPlayerCoverUrls(cachedPlayer);
    const currentNormalShutdown = () => shuttingDown && !failures.isFatal();
    shuttingDown = true; pollController?.stop(); closePlaybackContext();
    const drained = normalShutdownResult ? Promise.resolve(normalShutdownResult) : beginShutdown().then(result => (normalShutdownResult = result));
    drained.then(async result => {
      if (!currentNormalShutdown()) return;
      await shutdownCoverGc.finish({eligible: coverEligible && result?.released === true, retainUrls, isCurrent: currentNormalShutdown});
      if (!currentNormalShutdown()) return;
      await diagnosticExport.close();
      if (!currentNormalShutdown()) return;
      shutdownComplete = true; failures.dispose();
      smokeMode ? app.exit(process.exitCode || 0) : app.quit();
    }).catch(() => {
      shutdownFailure = '安全退出尚未完成；当前仅保留只读状态与诊断，播放和更改操作已关闭。请查看诊断后再次退出。';
      runtimeLog.record('shutdown-failed', {level: 'error', code: 'STILL_SHUTDOWN_FAILED'});
      if (failures.isFatal()) return;
      if (smokeMode) {process.exitCode = 1; app.exit(1); return;}
      shuttingDown = false;
      // Keep live read services until backend exit is verified. Never reopen the coordinator.
      pollController?.start();
      if (mainWindow && !mainWindow.isDestroyed()) {mainWindow.show(); mainWindow.focus();}
      emit('error', {channel: 'app:shutdown', message: shutdownFailure});
      dialog.showErrorBox('STILL 尚未完成退出', shutdownFailure);
    });
  });
  const startup = await revealBeforeBackend({openWindow: async () => {
    await mainWindow.loadFile(rendererFile);
    if (!mainWindow.isDestroyed()) mainWindow.show();
  }, initialize: () => !smokeMode && !shuttingDown ? local.initialize() : null});
  startup.completion.catch(error => {
    runtimeLog.record('service-unavailable', {code: safeRuntimeErrorCode(error)});
  });
  if (!shuttingDown && !shutdownComplete) {
    pollController.start();
    const firstRead = pollController.tick();
    if (smokeMode) await firstRead;
  }
  assertActive();
  if (smokeMode) {
    let report;
    try {
      const plan = process.env.STILL_SMOKE_PLAN ? JSON.parse(await fs.readFile(path.resolve(process.env.STILL_SMOKE_PLAN), 'utf8')) : undefined;
      report = await runDesktopSmoke({mainWindow, dataDir, version: app.getVersion(), getState: handlers['player:state'], getActualState: getActualPlayer, simulatedUIFixture, getDiagnostics: () => runtimeLog.snapshot().entries, plan});
      runtimeLog.record('smoke-complete', {level: report.passed ? 'info' : 'error'});
    } catch (error) {
      report = {passed: false, error: '界面只读检查失败。', diagnostics: runtimeLog.snapshot().entries};
      await fs.writeFile(path.join(dataDir, 'desktop-smoke.json'), JSON.stringify(report, null, 2));
    } finally {process.exitCode = report?.passed ? 0 : 1; app.quit();}
  }
  } catch (error) {
    if (!failures.isFatal() && (shuttingDown || shutdownFailure || shutdownComplete)) return;
    pollController?.stop();
    await handleStartupError(error);
  }
  } catch (error) {await handleStartupError(error);}
}
module.exports = {createHandlers, invokeSafely, mapPlayer, mapQueue, safeCoverPath, resolveFoobarDir, initializeBackend, requiresAbnormalStartupExit, prepareLocalPlaybackLifecycle, revealBeforeBackend, guardFoobarService, settleWithin, shutdownDesktop, shutdownStartupServices, createDesktopPlaybackCallbacks, createDacCurrentReaders, createDacWindowConfirmation, withSmokeLyricsFixture, windowSize, validateDiagnosticLayout, validateSmokePlan, runDesktopSmoke, registerApplicationSchemes, createOnlineArtworkIntegration, createLyricsTrackResolver, isTrustedApplicationSender, isApprovedPublicRequest, createPublicFetchService, run};
