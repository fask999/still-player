'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const {pathToFileURL} = require('node:url');
const {randomUUID} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {createHandlers, resolveHifiAlbum, createLibraryView, refreshLibraryView, invokeSafely, mapPlayer, mapQueue, safeCoverPath, windowSize, validateDiagnosticLayout, registerApplicationSchemes, createLyricsTrackResolver, isTrustedApplicationSender, commandAvailability} = require('./ipc-handlers');
const {withSmokeLyricsFixture, SMOKE_READ_CHANNELS, validateSmokePlan, runDesktopSmoke, smokeWindowOptions} = require('./smoke');
const {isApprovedPublicRequest, createPublicFetchService} = require('./public-fetch');
const {createRuntimeLog, installRuntimeFailureHandlers, safeRuntimeErrorCode} = require('./runtime-log');
const {createRuntimePoll, comparablePlayer, comparableSources} = require('./runtime-poll');
const {createShutdownCoverGc, retainedPlayerCoverUrls} = require('./shutdown-cover-gc');
const {createSettingsService} = require('./settings');
const {createResumeBookmark} = require('./resume-bookmark');
const {createPlaybackCoordinator} = require('./playback-coordinator');
const {emptySpectrum} = require('./empty-spectrum');
const {createMediaFileReader, isWithin} = require('./media-file-safety');
const {COVER_LIMITS} = require('./local-covers');
const {createHifiAnalysis} = require('./hifi-analysis');
const {createAnalysisStore} = require('./analysis-store');
const {createJournalStore} = require('./journal-store');
const {createTrustedLoudnessCache} = require('./trusted-loudness-cache');
const {continuousSrcCueEnabled, createContinuousPeakEvidenceResolver} = require('./continuity-planner');
const {createNativeCoverTransform} = require('./native-cover-transform');
const {createDesktopIntegration, desktopWindowOptions} = require('./desktop-integration');
const {createDesktopArtworkReader} = require('./desktop-artwork');
const {appDataDirectory, gstreamerRuntime} = require('./gstreamer-runtime');
async function waitForShutdownServices(...services) {
  const settled = await Promise.allSettled(services), failure = settled.find(value => value.status === 'rejected');
  if (failure) throw failure.reason;
}
async function suspendReports(reportService) {
  if (!reportService) return;
  reportService.suspend();
  await reportService.drain();
}
async function suspendHifi({cancelHifi, reportService, abxPreview}) {
  cancelHifi?.({suspend: true});
  const drain = suspendReports(reportService);
  const release = async () => {
    if (!abxPreview) return;
    const proof = await abxPreview.preempt();
    if (proof?.released !== true) throw Object.assign(new Error('盲听音频输出尚未释放。'), {code: 'ABX_RELEASE_UNVERIFIED'});
  };
  // A failed release must not short-circuit a report rollback.
  await waitForShutdownServices(drain, release());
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
async function revealBeforeBackend({openWindow, initialize}) {
  await openWindow();
  // Do not adopt/await this promise: the visible UI and its quit handler must
  // remain usable throughout slow process inspection and backend startup.
  return {completion: Promise.resolve().then(initialize)};
}
function settleWithin(promise, milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({settled: false}), milliseconds);
    Promise.resolve(promise).then(value => {clearTimeout(timer); resolve({settled: true, value});}, error => {clearTimeout(timer); resolve({settled: true, error});});
  });
}
async function publishMigratedBookmark({persistUIState, smokeMode, resumeBookmark, library, emit}, libraryRevision) {
  if (!persistUIState || smokeMode || !resumeBookmark) return;
  const bm = await resumeBookmark.view(library);
  emit('library', {kind: 'bookmark', libraryRevision, resumeBookmark: bm});
}

async function run({runtimeBoundary} = {}) {
  const smokeMode = process.env.STILL_SMOKE_TEST === '1';
  // Install synchronously before Electron import, filesystem IO or any await.
  let runtimeApp = null, mainWindow, desktop, settings, coordinator, pollController, local, cancelCoverCollection = () => {};
  let reportService, cancelHifi, abxPreview, suspension, waveformService, hifiBatchService, waveformTrackId;
  const fatalServices = [];
  let shuttingDown = false, shutdownComplete = false, shutdownFailure = null,
    caughtFailureWork = null, startupCleanupWork = null, closePlaybackContext = () => Promise.resolve();
  let caughtCleanup = () => startupCleanupWork ??= shutdownStartupServices({desktop, settings, coordinator, services: fatalServices});
  let fatalCleanup = () => caughtCleanup();
  const runtimeLog = runtimeBoundary?.log || createRuntimeLog();
  const onFatal = () => {
    shuttingDown = true; pollController?.stop(); cancelCoverCollection();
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
    shuttingDown = true; pollController?.stop(); cancelCoverCollection();
    runtimeLog.record('startup-failed', {level: 'error', code: safeRuntimeErrorCode(error)});
    caughtFailureWork = (async () => {
      const outcome = await settleWithin(Promise.resolve().then(caughtCleanup), 10000);
      if (smokeMode || (outcome.settled && !Object.hasOwn(outcome, 'error')) || !mainWindow) {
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
  const {app, BrowserWindow, ipcMain, protocol, net, session, dialog, shell, Menu, Tray, screen, nativeTheme, nativeImage, powerSaveBlocker, globalShortcut} = require('electron');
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
  if (smokeMode) {
    const normalDir = appDataDirectory({runtimeRoot, env: {...process.env, STILL_DATA_DIR: ''},
      publicDataDir: publicInstallation ? path.join(process.env.LOCALAPPDATA, 'STILL') : undefined});
    if (!path.isAbsolute(process.env.STILL_DATA_DIR || '') || isWithin(normalDir, dataDir)) {
      throw new Error('只读检查必须指定独立的绝对 STILL_DATA_DIR。');
    }
  }
  if (publicInstallation) {await assertPublicDataPaths(dataDir); assertActive();}
  // Keep Chromium cache and user preferences portable too.
  if (!smokeMode) {await fs.mkdir(path.join(dataDir, 'electron', 'session'), {recursive: true}); assertActive();}
  if (publicInstallation) {await assertPublicDataPaths(dataDir); assertActive();}
  app.setPath('userData', smokeMode ? dataDir : path.join(dataDir, 'electron'));
  app.setPath('sessionData', smokeMode ? dataDir : path.join(dataDir, 'electron', 'session'));
  if (!app.requestSingleInstanceLock()) {runtimeLog.record('single-instance', {level: 'error'}); failures.dispose(); app.exit(process.env.STILL_SMOKE_TEST === '1' ? 1 : 0); return;}
  const metadataStreamUUID = randomUUID(); let metadataSequence = 0;
  let lastState = null, lastSources = null, libraryView = null, invalidatePlaybackContext = () => {};
  let emittedGeneration = -1, emittedRevision = -1, cachedPlayer = null;
  const currentPlayer = value => !(value.generation < (coordinator?.currentGeneration() ?? 0) ||
    (cachedPlayer && (value.generation < cachedPlayer.generation ||
      (value.generation === cachedPlayer.generation && value.revision < cachedPlayer.revision))));
  const rememberPlayer = (value, options) => {
    if (shuttingDown || failures.isFatal() || value.simulatedUIFixture === true || !currentPlayer(value)) return false;
    if (cachedPlayer !== value) {
      const trackId = value.currentTrackId ?? value.currentTrack?.id ?? null;
      if (waveformTrackId !== trackId) waveformService?.cancel();
      waveformTrackId = trackId;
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
  if (!smokeMode) app.on('second-instance', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
  app.on('window-all-closed', () => app.quit());
  await app.whenReady(); assertActive();
  let closeOnlineArtwork = async () => {}, closeMetadataCovers = async () => {};
  try {
  const publicNetwork = createPublicFetchService({session});
  const publicFetch = publicNetwork.fetch;
  const closePublicFetch = publicNetwork.close;
  fatalServices.push(closePublicFetch);
  nativeTheme.themeSource = 'dark';
  if (!smokeMode) {await fs.mkdir(dataDir, {recursive: true}); assertActive();}
  settings = createSettingsService({dataDir, persistUIState: !smokeMode});
  await settings.initialize(); assertActive();
  const {createLibraryService} = require('./library');
  const {createLibraryRelocate} = require('./library-relocate');
  const {createLibraryWatcher} = require('./library-watcher');
  const {createGStreamerService} = require('./gstreamer');
  const {createLyricsService} = require('./lyrics');
  const {createQqLyricsClient} = require('./qq-lyrics');
  let metadataCovers = null;
  const decorateTrack = (value, options = {priority: true}) => metadataCovers && !shuttingDown && !shutdownFailure && !failures.isFatal() ? metadataCovers.decorateTrack(value, options) : value;
  const decorateLibraryTrack = value => decorateTrack(value, {lookup: false});
  const decorateLibrarySnapshot = value => ({...value, tracks: value.tracks.map(decorateLibraryTrack),
    eventCursors: {...value.eventCursors, metadata: {streamId: metadataStreamUUID, sequence: metadataSequence}}});
  libraryView = createLibraryView();
  const resumeBookmark = smokeMode ? null : createResumeBookmark({dataDir, persistUIState: true,
    onError: code => runtimeLog.record('resume-bookmark', {code, level: 'error'})});
  const trustedLoudnessCacheEnabled = process.env.STILL_TRUSTED_LOUDNESS_CACHE !== '0';
  const dspGaplessEnabled = process.env.STILL_DSP_GAPLESS !== '0';
  const abLoopEnabled = process.env.STILL_AB_LOOP !== '0';
  const deemphasisEnabled = process.env.STILL_DEEMPHASIS !== '0';
  const peqEnabled = process.env.STILL_PEQ !== '0';
  const analysisStore = createAnalysisStore({dataDir, persistUIState: !smokeMode, sealEnabled: trustedLoudnessCacheEnabled,
    record: (event, details) => runtimeLog.record(event, details)});
  fatalServices.push(() => analysisStore.close());
  const journalStore = createJournalStore({dataDir, persistUIState: !smokeMode,
    getRestricted: () => smokeMode || Boolean(shutdownFailure) || failures.isFatal() || shuttingDown});
  fatalServices.push(() => journalStore.close());
  let libraryWatcher, libraryRelocate, cancelLibraryAnalysis = () => {};
  const persistUIState = !smokeMode;
  const library = createLibraryService({dataDir, analysisStore, resumeBookmark, backgroundProofs: true,
    onBookmarkMigrated: ({libraryRevision}) => publishMigratedBookmark({persistUIState, smokeMode, resumeBookmark, library, emit}, libraryRevision),
    persistUIState, coverTransform: createNativeCoverTransform(nativeImage), onAvailability: () => suspendLibraryFeatures(),
    beforePublish: tracks => {local?.refreshLibraryEditions(tracks); invalidatePlaybackContext(); cancelLibraryAnalysis();},
    gstreamerCue: true, returnDeltas: true, onDelta: delta => {
    updateLibraryWatcher();
    if (delta.tracks.length || delta.removedTrackIds?.length) cancelLibraryAnalysis();
    if (!libraryView.apply(delta)) return;
    if (delta.removedTrackIds?.length) {
      metadataCovers?.forgetTracks(delta.removedTrackIds);
      local?.discardRemovedTracks(delta.removedTrackIds, library.isBookmarkMigrationSource);
    }
    emit('library', {...delta, tracks: delta.tracks.map(decorateLibraryTrack)});
  }, dialog, shell});
  libraryWatcher = createLibraryWatcher({library});
  const libraryFeaturesAllowed = () => !smokeMode && !shuttingDown && !shutdownFailure && !failures.isFatal() &&
    !library.getStatus().readOnly && !library.getStatus().recovered;
  function updateLibraryWatcher() {
    libraryWatcher.update(settings.get().library.watchFolders, libraryFeaturesAllowed());
  }
  function suspendLibraryFeatures() {
    if (suspension) return suspension;
    suspension = suspendHifi({cancelHifi, reportService, abxPreview}).catch(error => {
      runtimeLog.record('library-suspension-failed', {level: 'error', code: safeRuntimeErrorCode(error)});
      throw error;
    }).finally(() => {suspension = null;});
    libraryWatcher.update(false, false); libraryRelocate?.cancelAll();
    void local?.revokeAbLoop?.('read-only');
    return suspension;
  }
  fatalServices.push(suspendLibraryFeatures);
  fatalServices.push(() => library.close());
  const shutdownCoverGc = createShutdownCoverGc({library, record: (event, details) => runtimeLog.record(event, details)});
  cancelCoverCollection = shutdownCoverGc.cancel;
  const nativeRuntime = gstreamerRuntime({appRoot: root, dataDir});
  const abxAlignmentEnabled = process.env.STILL_ABX_ALIGNMENT !== '0';
  const stftEnabled = process.env.STILL_HIFI_STFT !== '0';
  const reportExportEnabled = process.env.STILL_HIFI_REPORT_EXPORT !== '0';
  const trustedLoudnessCache = createTrustedLoudnessCache({dataDir, analysisStore, executable: nativeRuntime.executable,
    enabled: !smokeMode && trustedLoudnessCacheEnabled});
  const hifiAnalysis = createHifiAnalysis({...nativeRuntime, analysisStore});
  const continuousSrcEnabled = continuousSrcCueEnabled();
  let syncBatchExclusive = () => {};
  local = createGStreamerService({dataDir, ...nativeRuntime, analysis: hifiAnalysis, resumeBookmark,
    trustedLoudnessCache, trustedLoudnessCacheEnabled, dspGaplessEnabled, abLoopEnabled,
    continuousSrcCueEnabled: continuousSrcEnabled,
    resolveContinuousPeakEvidence: createContinuousPeakEvidenceResolver({analysis: hifiAnalysis}),
    deemphasisEnabled, peqEnabled, abxActive: () => ['preparing', 'ready', 'playing', 'paused', 'active'].includes(abxPreview?.state?.()?.status),
    getLibraryRevision: () => library.getSnapshotState().revision,
    resolveAlbum: track => resolveHifiAlbum(library, track, {libraryView}), enabled: !smokeMode, persistOutputSelection: !smokeMode,
    onEndLatchReleased: () => desktop?.cancelSleepAfterBoundary(),
    resolveLocation: location => library.resolveGStreamerLocation(location),
    resolveCueBatch: locations => library.resolveGStreamerCueBatch(locations),
    onUpdate: () => {
      invalidatePlaybackContext();
      syncBatchExclusive();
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
  if (!smokeMode) try {
    const {createOnlineArtworkService} = require('./online-artwork');
    const integration = await createOnlineArtworkIntegration({protocol,
      createArtworkService: () => createOnlineArtworkService({cacheDirectory: path.join(dataDir, 'artwork-cache'), fetchImpl: publicFetch})});
    artworkUrlFor = integration.artworkUrlFor; closeOnlineArtwork = integration.closeArtwork;
  } catch {runtimeLog.record('service-unavailable');}
  fatalServices.push(() => closeOnlineArtwork(), () => closeMetadataCovers());
  if (!smokeMode) try {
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
  function runLibraryEdit(action, affected) {
    return coordinator.withNormalOutput(() => local.withLibraryEdit(guard => action(() => libraryFeaturesAllowed() && guard()), affected)).catch(error => {
      if (error.code === 'ABX_RELEASE_UNVERIFIED') {
        throw Object.assign(new Error('Audio preview release is still pending.'), {code: 'ERR_RELOCATE_BUSY'});
      }
      throw error;
    });
  }
  libraryRelocate = createLibraryRelocate({getRoot: library.rootSource, scan: library.scanFolder,
    currentRevision: () => library.getSnapshotState().revision, allowed: libraryFeaturesAllowed,
    chooseRoot: async () => {
      const result = await dialog.showOpenDialog(mainWindow, {properties: ['openDirectory']});
      return result.canceled ? null : result.filePaths[0];
    },
    apply: (entry, selected, allowed) => runLibraryEdit(guard => library.applyRelocation(entry, selected, allowed, guard),
      new Set(entry.sourceTrackIds))});
  const {createGStreamerAbxPreview} = require('./gstreamer');
  const quietPreview = path.isAbsolute(process.env.STILL_DATA_DIR || '') && process.env.STILL_HIFI_ABX_PEAK_LIMIT_DBFS === '-60';
  if (!smokeMode) abxPreview = createGStreamerAbxPreview({dataDir, ...nativeRuntime, readRoute: local.previewRoute,
    onPreviewFailure: () => emit('error', {channel: 'hifi:abxPreview', message: '盲听预览已中止，本次结果无效。'}),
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
  const lyrics = createLyricsService({dataDir, getTrack: getLyricsTrack, persistUIState: !smokeMode,
    getSettings: () => smokeMode ? {lyrics: {onlineEnabled: false, cacheEnabled: false}} : settings.get(), fetchImpl: publicFetch,
    fallbackClient: createQqLyricsClient({fetchImpl: publicFetch})});
  fatalServices.push(() => lyrics.close(), () => diagnosticExport.close?.());
  const reset = !smokeMode && process.argv?.includes('--reset-library') === true;
  const initialLibrary = await library.initialize({reset}); assertActive();
  if (reset && initialLibrary.status.recovered) await resumeBookmark.clear();
  else await library.recoverBookmarks();
  updateLibraryWatcher();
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
  const windowOptions = smokeMode ? smokeWindowOptions(screen) : desktopWindowOptions({settings: settings.get(), screen}).options;
  mainWindow = new BrowserWindow({...windowOptions, show: false, title: 'STILL · 静室', backgroundColor: '#0b0c0f', autoHideMenuBar: true,
    ...(process.platform === 'win32' ? {titleBarStyle: 'hidden', titleBarOverlay: {color: '#0b0c0f00', symbolColor: '#d8dce6', height: 34}} : {}),
    webPreferences: {preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      backgroundThrottling: !smokeMode, autoplayPolicy: 'user-gesture-required'}});
  if (!smokeMode) mainWindow.once('ready-to-show', () => {if (!mainWindow.isDestroyed()) mainWindow.show();});
  mainWindow.on('close', event => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (process.platform === 'win32' && !shuttingDown && !smokeMode && desktop?.shouldCloseToTray()) {
      mainWindow.hide(); return;
    }
    if (!shuttingDown) app.quit();
  });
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
  let handlers = createHandlers({library, localEngine: local, coordinator, resumeBookmark, libraryWatcher, libraryRelocate,
    runEditionEdit: runLibraryEdit, hifiAnalysis, analysisStore, journalStore, abxPreview, lyrics, settings, dialog, shell, dataDir, emit,
    waveformRuntime: nativeRuntime, smokeMode,
    abxAlignmentEnabled, stftEnabled, reportExportEnabled, trustedLoudnessCacheEnabled, dspGaplessEnabled, abLoopEnabled, deemphasisEnabled, peqEnabled,
    window: () => mainWindow, version: app.getVersion(), getRestoreInfo, libraryView,
    getLibrarySnapshot: async () => {
      if (!libraryView.matchesSnapshotState(library.getSnapshotState?.())) await refreshLibraryView(library, libraryView);
      return libraryView.snapshot();
    },
    getLibraryTracks: libraryView.tracks, findLibraryTrackByLocation: libraryView.findTrackByLocation, getPlayerTracks: state => libraryView.playerTracks(state),
    getQueueTracks: queue => libraryView.queueTracks(queue), getLibraryPlaylist: id => libraryView.getPlaylist(id), libraryReturnsDeltas: true,
    onSettingsChanged: value => {metadataCovers?.setContact(value.onlineCovers?.musicBrainzContact || ''); desktop?.observeSettings(value); updateLibraryWatcher();}, getBackendInfo,
    getRuntimeState: () => ({readOnly: Boolean(shutdownFailure), fatal: failures.isFatal(), shuttingDown}), getLyricsTrack, decorateLibrarySnapshot, decorateTrack, decorateLibraryTrack,
    readSpectrum: () => shuttingDown || shutdownFailure ? emptySpectrum({reason: 'disposed'}) :
      local.readSpectrum({player: cachedPlayer, generation: coordinator.currentGeneration()}),
    spectrumSupported: true,
    persistUIState: !smokeMode,
    exportDiagnostics: smokeMode ? undefined : options => diagnosticExport.exportSnapshot(options),
    observeDiagnosticPlayer: observePlayer,
    observeDiagnosticSources: observeSources,
    retryBackend: smokeMode ? undefined : retryLocalBackend});
  reportService = handlers.reportService;
  cancelHifi = handlers.cancelHifi;
  waveformService = handlers.waveformService;
  hifiBatchService = handlers.hifiBatchService;
  syncBatchExclusive = () => hifiBatchService?.syncExclusiveState?.();
  fatalServices.push(() => waveformService.close());
  if (typeof hifiBatchService?.close === 'function') fatalServices.push(() => hifiBatchService.close());
  if (!libraryFeaturesAllowed()) await suspendLibraryFeatures();
  closePlaybackContext = handlers.closePlaybackContext;
  fatalServices.push(() => closePlaybackContext());
  invalidatePlaybackContext = handlers.invalidatePlaybackContext;
  const readRuntimeStatus = handlers.readRuntimeStatus;
  mainWindow.webContents.once('destroyed', () => cancelHifi());
  cancelLibraryAnalysis = () => cancelHifi({libraryOnly: true});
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
    trayOptions: smokeMode ? undefined : {Tray, Menu, nativeImage, quit: () => app.quit()},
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
    if (!permission.ok) {cancelHifi(); return permission;}
    if (smokeMode && !SMOKE_READ_CHANNELS.has(channel)) {
      const error = `Read-only desktop smoke blocked command: ${channel}`;
      runtimeLog.record('smoke-blocked', {level: 'error'}); return {ok: false, error};
    }
    const response = await invokeSafely(handler, payload, event.sender);
    const privateProbe = channel === 'hifi:analyze' && payload?.probeOnly === true;
    if (!response.ok && !privateProbe && !channel.startsWith('hifi:abx')) emit('error', {channel, message: response.error});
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
    closeMetadataCovers(), closeOnlineArtwork(), library.close().finally(() => Promise.all([analysisStore.close(), journalStore.close()])), lyrics.close(), closePublicFetch()
  );
  const beginShutdown = ({forceCloseReadServices = false} = {}) => {
    if (!shutdownWork) {
      const waveformDone = waveformService.close();
      const hifiBatchDone = typeof hifiBatchService?.close === 'function' ? hifiBatchService.close() : Promise.resolve();
      const desktopDone = desktop?.beginShutdown();
      const coordinated = coordinator.beginShutdown().settled;
      const localExit = Promise.resolve().then(() => local.close());
      shutdownWork = (async () => {
        const featureDrain = suspendLibraryFeatures();
        const settingsDone = Promise.resolve(desktopDone).catch(() => {}).then(() => settings.close());
        const core = forceCloseReadServices
          ? waitForShutdownServices(
            coordinated, localExit, desktopDone, settingsDone, waveformDone, hifiBatchDone,
            Promise.allSettled([hifiBatchDone, waveformDone]).then(() => waitForShutdownServices(closePlaybackContext(), closeReadServices()))
          )
          : waitForShutdownServices(coordinated, localExit, desktopDone, settingsDone, waveformDone, hifiBatchDone);
        const draining = settleWithin(core, 10000);
        await featureDrain;
        const drained = await draining;
        if (!drained.settled) throw new Error('GStreamer 与数据服务尚未完全退出。');
        if (drained.error) throw drained.error;
        const result = await localExit;
        if (result?.released !== true || !result.evidence) throw new Error('GStreamer 音频输出的退出状态尚未确认。');
        if (!forceCloseReadServices) {
          const readDrained = await settleWithin(waitForShutdownServices(closePlaybackContext(), closeReadServices()), 5000);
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
    shuttingDown = true; pollController?.stop();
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
    if (!smokeMode && !mainWindow.isDestroyed()) mainWindow.show();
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
      report = await runDesktopSmoke({mainWindow, version: app.getVersion(), getState: handlers['player:state'], getActualState: getActualPlayer, simulatedUIFixture, getDiagnostics: () => runtimeLog.snapshot().entries, plan});
      runtimeLog.record('smoke-complete', {level: report.passed ? 'info' : 'error'});
    } catch (error) {
      report = {passed: false, error: '界面只读检查失败。', diagnostics: runtimeLog.snapshot().entries};
      runtimeLog.record('smoke-complete', {level: 'error'});
    } finally {process.exitCode = report?.passed ? 0 : 1; app.quit();}
  }
  } catch (error) {
    if (!failures.isFatal() && (shuttingDown || shutdownFailure || shutdownComplete)) return;
    pollController?.stop();
    await handleStartupError(error);
  }
  } catch (error) {await handleStartupError(error);}
}
module.exports = {suspendHifi, suspendReports, publishMigratedBookmark, createHandlers, invokeSafely, mapPlayer, mapQueue, safeCoverPath, revealBeforeBackend, settleWithin, shutdownStartupServices, createDesktopPlaybackCallbacks, withSmokeLyricsFixture, windowSize, validateDiagnosticLayout, validateSmokePlan, runDesktopSmoke, registerApplicationSchemes, createOnlineArtworkIntegration, createLyricsTrackResolver, isTrustedApplicationSender, isApprovedPublicRequest, createPublicFetchService, run};
