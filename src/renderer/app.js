'use strict';

(() => {
  function createApp({readonly, extensions, libraryState, coverPool, popover, trackFormat}) {
  if (!coverPool?.createCoverPool) throw new Error('Missing coverPool module');
  if (!popover?.createPopoverManager) throw new Error('Missing popover module');
  if (!trackFormat?.matchesFacet || !trackFormat?.formatTrackBadge) throw new Error('Missing trackFormat module');
  const $ = id => document.getElementById(id);
  const state = {
    view: 'albums', detail: null, qualityView: null, query: '', sort: 'order', facet: 'all', library: {tracks: [], playlists: []},
    player: {available: false, state: 'unavailable'}, resumeBookmark: null, settings: {}, ready: false, immersive: false, viewDirty: false,
    browseSource: 'local', sources: {}, capabilities: {}
  };
  const labels = {
    library: ['TRACKS', '曲目', '', '全部曲目'],
    albums: ['RECORDS', '专辑', '', '唱片收藏'],
    artists: ['ARTISTS', '艺术家', '', '全部艺术家'],
    playlists: ['PLAYLISTS', '播放列表', '', '全部播放列表'],
    lab: ['HI-FI LAB', '音频实验室', '', '音频实验室']
  };
  let toastTimer, dialogAlertTimer = null, started = false, playbackGeneration = 0, pendingRow = null, transportPending = 0, lastTrackDirection = 0, lastTrackDirectionAt = 0, lastCover = null, seeking = false, seekOwner = null, seekCanceled = false, volumeEditing = false, volumeOwner = null, volumeCanceled = false, detailReturnScroll = 0, detailReturnQuery = '';
  let currentToast = null, toastQueue = [], toastPaused = false, toastDeadline = 0, toastRemainingMs = 0;
  let volumeWheelTimer = null, showRemainingTime = false;
  const selectedTrackIndices = new Set();
  let selectionAnchorIndex = -1, batchActionBarState = null, playlistDragState = null;
  let seenPlayerGeneration = -1, seenPlayerRevision = -1, localRetryPending = false;
  const zhCollator = new Intl.Collator('zh-CN', {numeric: true});
  let activeGlassPopover = null, activeContextMenu = null, activeContextReturn = null;
  let searchTimer = null, searchVersion = 0, composingSearch = false, normalizedQuery = '';
  let trackListRenderToken = 0, trackListRenderFrame = null, pendingLocalScroll = null, pendingBrowseLock = null;
  let cachedSeekRect = null, seekHoverFrame = null, pendingSeekHoverX = null;
  let libraryRefreshPending = false, libraryImportPending = false, qualityRequestToken = 0, lastBrowseView = 'albums';
  let keyboardSeekTarget = null, keyboardSeekIdentity = null, keyboardSeekGeneration = 0, keyboardSeekResetTimer = null;
  let groupCache = {tracks: null, query: null, albums: null, artists: null};
  const localScrollByView = new Map();
  const lifecycleController = typeof AbortController === 'function' ? new AbortController() : null;
  const listenerOptions = lifecycleController ? {signal: lifecycleController.signal} : undefined;
  const captureListenerOptions = lifecycleController ? {capture: true, signal: lifecycleController.signal} : true;
  const passiveListenerOptions = lifecycleController ? {passive: true, signal: lifecycleController.signal} : {passive: true};
  const stillUnsubscribers = [];
  const VIRTUAL_TRACK_THRESHOLD = 120, VIRTUAL_ROW_ESTIMATE = 56, VIRTUAL_OVERSCAN = 12, VIRTUAL_HEADLESS_WINDOW = 60, GRID_CHUNK_SIZE = 120;
  const CANCELED_ERROR_CODES = new Set(['STILL_CANCELLED', 'STILL_CANCELED', 'STILL_SUPERSEDED', 'STILL_PLAYBACK_SUPERSEDED', 'ABORT_ERR', 'ERR_CANCELED', 'CANCELLED', 'CANCELED', 'SUPERSEDED']);
  const searchText = new WeakMap(), localNodeMeta = new WeakMap(), scopedObservers = new Set();
  const localRowsByIndex = new Map(), localRowsById = new Map(), localTrackIndexById = new Map(), localTrackCountById = new Map();
  let localTrackOrder = [], localPlaybackOrder = null, localPlaybackOrderMatch = null, localTrackListState = null, localVirtualList = null, pendingLocalPlay = null;
  let currentLocalRow = null;
  let localRovingItems = [], localRovingGrid = null, localRovingAdapter = null;
  const rovingControllers = new WeakMap(), rovingRoots = new Set(), focusMemory = new Map();
  const libraryWrites = new Set(), libraryWriteChannels = new Set(['library:import', 'library:remove', 'library:refresh', 'edition:updateOverride', 'library:setPreEmphasisOverride', 'library:relocatePreview', 'library:relocateApply', 'playlist:create', 'playlist:rename', 'playlist:delete', 'playlist:addTracks', 'playlist:removeItem', 'playlist:moveItem', 'playlist:importM3U8']);
  const libraryStore = libraryState.createLibraryState({fetchSnapshot: () => invoke('library:list', {}, {quiet: true}), onChange: acceptLibrary, onError: notify});
  const covers = coverPool.createCoverPool({
    icon,
    requestCovers: trackIds => invoke('library:requestCovers', {trackIds}, {quiet: true}),
    getTrack: id => libraryStore.getTrack(id),
    doc: document
  });
  const {
    isSafeCoverUrl,
    coverUrl,
    coverReference,
    cover,
    releaseCovers,
    restoreCovers,
    refreshTrackCovers,
    retryVisibleArtwork
  } = covers;
  const popovers = popover.createPopoverManager({
    doc: document,
    win: window,
    signal: lifecycleController?.signal
  });

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = String(text);
    return element;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }
  function createEqualizerIcon() {
    const wrap = node('span', 'eq-bars');
    wrap.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i++) wrap.append(node('span', 'eq-bar'));
    return wrap;
  }
  function button(text, className, callback, iconName) {
    const element = node('button', className);
    element.type = 'button';
    if (iconName) element.append(icon(iconName));
    if (text) element.append(node('span', '', text));
    if (callback) element.addEventListener('click', async event => {
      if (element.disabled) return;
      let explicitDisabled = null;
      element.disabled = true; element.dataset.busy = 'true';
      let intercepted = false;
      try {
        Object.defineProperty(element, 'disabled', {
          configurable: true, enumerable: true,
          get: () => true,
          set: value => { explicitDisabled = Boolean(value); }
        });
        intercepted = true;
      } catch {}
      try { await callback(event); }
      catch (error) { notify(error?.message || '操作未完成，请稍后重试。'); }
      finally {
        if (intercepted) delete element.disabled;
        delete element.dataset.busy;
        const libraryBlocked = element.dataset.libraryWrite === 'true' && ((element.dataset.preEmphasisWrite === 'true' ? !preEmphasisWritable() : !libraryWritable()) || element.dataset.libraryBaseDisabled === 'true');
        element.disabled = element.dataset.unavailable === 'true' || libraryBlocked || (element.dataset.libraryWrite !== 'true' && explicitDisabled === true);
      }
    });
    return element;
  }
  function titled(element, value) { element.title = value || ''; return element; }
  function setTooltip(element, text) {
    if (!element) return;
    element.dataset.tooltip = text || '';
    element.removeAttribute('title');
  }
  function clean(value, fallback = '未知') { return typeof value === 'string' && value.trim() ? value.trim() : fallback; }
  function time(value) {
    if (!Number.isFinite(Number(value)) || Number(value) < 0) return '0:00';
    const seconds = Math.floor(Number(value));
    const hours = Math.floor(seconds / 3600), minutes = Math.floor((seconds % 3600) / 60);
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}` : `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
  }
  function paintRange(element) {
    const min = Number(element.min) || 0, max = Number(element.max) || 1;
    const fill = max > min ? Math.max(0, Math.min(100, (Number(element.value) - min) / (max - min) * 100)) : 0;
    element.style.setProperty('--range-fill', `${fill}%`);
    if (element === $('seek')) {
      $('waveSeek').style.setProperty('--seek-progress', `${fill}%`);
      element.setAttribute('aria-valuetext', `${time(Number(element.value))} / ${time(Number(element.max))}`);
      element.title = time(Number(element.value));
      extensions.glass?.seekProgressChanged?.(fill / 100);
    }
  }
  function scheduleToastDismiss(ms) {
    clearTimeout(toastTimer);
    toastTimer = null;
    const delay = Math.max(0, Number(ms) || 0);
    toastRemainingMs = delay;
    if (toastPaused) return;
    toastDeadline = Date.now() + delay;
    toastTimer = setTimeout(() => {
      toastTimer = null;
      advanceToastQueue();
    }, delay);
  }
  function showToastNow(item) {
    const toast = $('toast');
    if (!toast) return;
    currentToast = {...item};
    toast.textContent = item.message;
    if (item.tone === 'error') toast.dataset.tone = 'error';
    else delete toast.dataset.tone;
    toast.hidden = false;
    scheduleToastDismiss(item.duration);
  }
  function advanceToastQueue() {
    clearTimeout(toastTimer);
    toastTimer = null;
    const toast = $('toast');
    if (!toast) {
      currentToast = null;
      toastQueue.length = 0;
      toastPaused = false;
      toastDeadline = 0;
      toastRemainingMs = 0;
      return;
    }
    if (toastQueue.length > 0) {
      const next = toastQueue.shift();
      showToastNow(next);
      return;
    }
    currentToast = null;
    toastPaused = false;
    toastDeadline = 0;
    toastRemainingMs = 0;
    toast.hidden = true;
    delete toast.dataset.tone;
  }
  function notify(message, options = {}) {
    const text = message == null ? '' : String(message);
    const tone = options?.tone === 'error' ? 'error' : 'info';
    const duration = Number.isFinite(Number(options?.duration)) && Number(options.duration) > 0 ? Number(options.duration) : 5000;
    if ($('dialog')?.open) {
      const alertEl = $('dialogAlert');
      if (!alertEl) return;
      alertEl.textContent = text;
      alertEl.hidden = false;
      clearTimeout(dialogAlertTimer);
      dialogAlertTimer = setTimeout(() => { dialogAlertTimer = null; alertEl.hidden = true; }, duration);
      return;
    }
    const toast = $('toast');
    if (!toast) return;
    if (toast.hidden || !currentToast) {
      showToastNow({message: text, tone, duration});
      return;
    }
    if (currentToast.message === text) {
      if (tone === 'error' && currentToast.tone !== 'error') {
        currentToast.tone = 'error';
        toast.dataset.tone = 'error';
      }
      if (!toastPaused) scheduleToastDismiss(Math.max(duration, toastRemainingMs || duration));
      else toastRemainingMs = Math.max(duration, toastRemainingMs);
      return;
    }
    const lastQueued = toastQueue[toastQueue.length - 1];
    if (lastQueued && lastQueued.message === text) {
      if (tone === 'error' && lastQueued.tone !== 'error') {
        lastQueued.tone = 'error';
        lastQueued.duration = Math.max(lastQueued.duration, duration);
      }
      return;
    }
    toastQueue.push({message: text, tone, duration});
    while (toastQueue.length > 3) {
      const dropIndex = toastQueue.findIndex(item => item.tone !== 'error');
      toastQueue.splice(dropIndex >= 0 ? dropIndex : 0, 1);
    }
  }
  function isCanceledError(error) {
    const code = typeof error?.code === 'string' ? error.code.trim().toUpperCase() : '';
    if (code) return CANCELED_ERROR_CODES.has(code);
    return /cancelled|canceled|superseded|已取消|已被替代|请求.*(?:替代|取消)/i.test(error?.message || '');
  }
  async function tryInvoke(channel, payload = {}, options = {}) {
    const waveformRestricted = state.capabilities?.persistUIState === false || state.library?.status?.readOnly === true || state.library?.status?.recovered === true || state.player?.readOnly === true;
    if (waveformRestricted && (channel === 'hifi:cancelWaveform' || (channel === 'hifi:getWaveform' && payload?.requestCompute === true) || (channel === 'settings:update' && Object.hasOwn(payload?.patch?.appearance || {}, 'showWaveformSpine')))) return {ok: false, error: '当前处于受限只读状态', code: 'WAVEFORM_RESTRICTED', canceled: false};
    if ((waveformRestricted || state.capabilities?.journalEnabled === false) && (channel === 'journal:save' || channel === 'journal:delete' || channel === 'journal:mark' || channel === 'journal:replay')) return {ok: false, error: '当前处于受限只读状态，无法写入或复听听音手帐。', code: 'JOURNAL_READ_ONLY', canceled: false};
    if ((state.capabilities?.journalEnabled === false || state.capabilities?.smokeMode === true) && channel === 'journal:export') return {ok: false, error: '当前模式不允许导出听音手帐。', code: 'JOURNAL_READ_ONLY', canceled: false};
    if ((waveformRestricted || state.capabilities?.peqEnabled === false) && (channel === 'audio:peqSave' || channel === 'audio:peqImportFile')) return {ok: false, error: '当前处于受限只读状态，无法修改均衡器预设。', code: 'PEQ_READ_ONLY', canceled: false};
    if (channel === 'library:setPreEmphasisOverride' ? !preEmphasisWritable() : (libraryWriteChannels.has(channel) && !libraryWritable())) {
      const error = '音乐库为只读状态';
      if (!options.quiet) notify(error);
      return {ok: false, error, code: 'LIBRARY_READ_ONLY', canceled: false};
    }
    try {
      const value = await window.still.invoke(channel, payload);
      if (value && typeof value === 'object' && value.ok === false && (value.code === 'ERR_PCM_COMBINATION_UNVERIFIED' || value.code === 'PCM_SEEK_REOPEN_REQUIRED')) {
        const message = value.error || '操作未完成，请稍后重试。';
        const hasRecovery = value.code === 'PCM_SEEK_REOPEN_REQUIRED' && Array.isArray(value.recoveryOptions) && value.recoveryOptions.length > 0;
        if (!options.quiet && !hasRecovery && (!options.isCurrent || options.isCurrent())) notify(message, {tone: 'error'});
        return {ok: false, error: message, code: value.code, canceled: false, ...(Array.isArray(value.choices) ? {choices: value.choices} : {}), ...(Array.isArray(value.recoveryOptions) ? {recoveryOptions: value.recoveryOptions} : {}), ...(Number.isSafeInteger(value.holdGeneration) ? {holdGeneration: value.holdGeneration} : {}), ...(Number.isSafeInteger(value.generation) && value.generation >= 0 ? {generation: value.generation} : {})};
      }
      return {ok: true, value};
    }
    catch (error) {
      const code = typeof error?.code === 'string' && error.code ? error.code : null;
      const canceled = isCanceledError(error);
      const message = error?.message || '操作未完成，请稍后重试。';
      if (!options.quiet && (!options.isCurrent || options.isCurrent()) && !canceled) notify(message, {tone: 'error'});
      return {ok: false, error: message, code, canceled, ...(Array.isArray(error?.choices) ? {choices: error.choices} : {}), ...(Array.isArray(error?.recoveryOptions) ? {recoveryOptions: error.recoveryOptions} : {}), ...(Number.isSafeInteger(error?.holdGeneration) ? {holdGeneration: error.holdGeneration} : {}), ...(code === 'ERR_PCM_COMBINATION_UNVERIFIED' && Number.isSafeInteger(error?.generation) && error.generation >= 0 ? {generation: error.generation} : {})};
    }
  }
  async function invoke(channel, payload = {}, options = {}) {
    const result = await tryInvoke(channel, payload, options);
    return result.ok ? result.value : null;
  }
  function tracks() { return Array.isArray(state.library?.tracks) ? state.library.tracks : []; }
  function playlists() { return Array.isArray(state.library?.playlists) ? state.library.playlists : []; }
  function libraryWritable() { return state.library?.status?.readOnly !== true; }
  function preEmphasisWritable() { return libraryWritable() && state.capabilities?.persistUIState !== false && state.library?.status?.recovered !== true; }
  function markLibraryWrite(element, disabled = false) { element.dataset.libraryWrite = 'true'; element.dataset.libraryBaseDisabled = String(disabled); element.disabled = disabled || !libraryWritable(); libraryWrites.add(element); return element; }
  function paintLibraryStatus() {
    const status = state.library?.status;
    const message = status?.error?.code === 'ERR_LIBRARY_PARTIAL' ? '音乐库只读，已跳过异常记录' :
      status?.readOnly ? '音乐库只读，已保留原文件' : status?.recovered ? (status.backupPath ? '原库已备份，索引已重建' : '库索引已重建') : '';
    const target = $('libraryState'); if (target.textContent !== message) target.textContent = message; target.hidden = !message; target.title = status?.message || '';
    for (const element of libraryWrites) element.disabled = (element.dataset.preEmphasisWrite === 'true' ? !preEmphasisWritable() : !libraryWritable()) || element.dataset.libraryBaseDisabled === 'true' || element.dataset.busy === 'true';
    syncBatchActionBar();
  }
  function announce(target, message) { if (target.textContent !== message) target.textContent = message; }
  function localAvailable() {
    const local = state.sources.local;
    const available = typeof local?.available === 'boolean' ? local.available : state.player.available === true;
    return available && local?.capabilities?.playback !== false;
  }
  function localCanPlayTarget() {
    const local = state.sources.local;
    return localAvailable() || (local?.status === 'standby' && local.available === false && local.backendReachable === false && local.capabilities?.canStartOnDemand === true);
  }
  function matches(track) {
    if (!normalizedQuery) return true;
    let fields = searchText.get(track);
    if (!fields) { fields = [track.title, track.artist, track.album, track.albumArtist].map(value => String(value || '').toLocaleLowerCase()); searchText.set(track, fields); }
    return fields.some(value => value.includes(normalizedQuery));
  }
  function formatTrackSpec(track) {
    if (extensions.drawer?.formatTrackBadge) return extensions.drawer.formatTrackBadge(track);
    return trackFormat.formatTrackBadge(track, {compact: true});
  }
  function syncFacetControls() {
    const bar = $('facetBar');
    if (!bar) return;
    bar.hidden = !!state.detail || !['albums', 'library'].includes(state.view);
    bar.querySelectorAll('.facet-pill').forEach(btn => {
      const active = btn.dataset.facet === state.facet;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  function syncSearchClear() {
    if ($('searchClear')) $('searchClear').hidden = !$('search').value;
  }
  function cancelSearch(commit = false) {
    if (searchTimer !== null) clearTimeout(searchTimer); searchTimer = null; searchVersion++;
    syncSearchClear();
    if (!commit || state.query === $('search').value) return false;
    state.query = $('search').value;
    clearTrackSelection();
    return true;
  }
  function scheduleSearch() {
    cancelSearch();
    if (composingSearch || state.browseSource !== 'local' || state.immersive) return;
    const token = searchVersion, query = $('search').value;
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (token !== searchVersion || state.browseSource !== 'local' || state.immersive || $('search').value !== query) return;
      const changed = state.query !== query;
      state.query = query;
      if (changed) clearTrackSelection();
      render(changed ? {scrollTop: 0} : undefined);
    }, 150);
  }
  function appendBatch(parent, nodes) {
    if (!nodes.length) return;
    if (typeof document.createDocumentFragment === 'function') {
      const fragment = document.createDocumentFragment();
      fragment.append(...nodes);
      parent.append(fragment);
      return;
    }
    for (let offset = 0; offset < nodes.length; offset += 500) parent.append(...nodes.slice(offset, offset + 500));
  }
  function isMotionReduced() {
    return !!state.settings.appearance?.reducedMotion || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }
  function scrollTrackIntoView(container, row, smooth = false) {
    if (container.hidden || !(container.clientHeight > 0) || !row) return false;
    const containerRect = container.getBoundingClientRect?.(), rowRect = row.getBoundingClientRect?.();
    if (!containerRect || !rowRect) return false;
    const rowHeight = Number.isFinite(rowRect.height) && rowRect.height > 0 ? rowRect.height : 55;
    const top = Math.max(0, container.scrollTop + rowRect.top - containerRect.top - (container.clientTop || 0) - Math.max(0, (container.clientHeight - rowHeight) * .42));
    if (typeof container.scrollTo === 'function') container.scrollTo({top, behavior: smooth && !isMotionReduced() ? 'smooth' : 'auto'});
    else container.scrollTop = top;
    return true;
  }
  function browseTrackKey(player = state.player) {
    const track = player.currentTrack;
    return JSON.stringify([player.source, player.currentTrackId || track?.id, track?.path, track?.subsong,
      player.source === 'local' ? player.playbackOccurrence : player.queuePosition]);
  }
  function registerLocalRow(index, rec) {
    localRowsByIndex.set(index, rec);
    if (rec.id) {
      let bucket = localRowsById.get(rec.id);
      if (!bucket) { bucket = new Set(); localRowsById.set(rec.id, bucket); }
      bucket.add(rec);
    }
  }
  function unregisterLocalRow(index, rec) {
    localRowsByIndex.delete(index);
    if (rec?.id) {
      const bucket = localRowsById.get(rec.id);
      if (bucket) {
        bucket.delete(rec);
        if (!bucket.size) localRowsById.delete(rec.id);
      }
    }
  }
  function clearLocalTrackState({preserveDrag = false} = {}) {
    if (preserveDrag && playlistDragState && state.detail?.type === 'playlist' &&
        playlistDragState.playlistId === state.detail.id) {
      playlistDragState.sourceRow?.classList.remove('is-dragging');
      playlistDragState.dropRow?.classList.remove('drop-before', 'drop-after');
      playlistDragState.sourceRow = null;
      playlistDragState.dropRow = null;
      playlistDragState.targetIndex = -1;
      playlistDragState.dropAfter = false;
      if (isPlaylistDragStale(playlistDragState)) playlistDragState.stale = true;
    } else {
      cleanupPlaylistDrag();
    }
    clearTrackSelection();
    localRowsByIndex.clear();
    localRowsById.clear();
    localTrackIndexById.clear();
    localTrackCountById.clear();
    localTrackOrder = [];
    localPlaybackOrderMatch = null;
    localTrackListState = null;
    currentLocalRow = null;
    localRovingItems = [];
    localRovingGrid = null;
    localRovingAdapter = null;
  }
  function localTrackOrderMatchesPlayback() {
    if (!localPlaybackOrder) return false;
    if (localTrackOrder === localPlaybackOrder.trackIds) return true;
    if (localPlaybackOrderMatch && localPlaybackOrderMatch.localTrackOrder === localTrackOrder &&
        localPlaybackOrderMatch.playbackOrder === localPlaybackOrder) {
      return localPlaybackOrderMatch.matches;
    }
    const matches = localTrackOrder.length === localPlaybackOrder.trackIds.length &&
      localTrackOrder.every((trackId, index) => trackId === localPlaybackOrder.trackIds[index]);
    localPlaybackOrderMatch = {localTrackOrder, playbackOrder: localPlaybackOrder, matches};
    return matches;
  }
  function localCurrentIndex() {
    const player = state.player, id = player.currentTrackId || player.currentTrack?.id;
    if (player.source !== 'local' || !id) return -1;
    const list = player.playbackList;
    if (localPlaybackOrder && list?.id === localPlaybackOrder.id && localTrackOrder[list.index] === id &&
        localTrackOrderMatchesPlayback()) {
      return list.index;
    }
    // A poll can see the new deck before the command confirms its order.
    if (list?.id && pendingLocalPlay?.trackId === id && list.id !== pendingLocalPlay.previousListId &&
        (localTrackCountById.get(id) || 0) > 1) return -1;
    const first = localTrackIndexById.get(id);
    return first === undefined ? -1 : first;
  }
  function localCurrentEntry() {
    const index = localCurrentIndex();
    return index >= 0 ? (localRowsByIndex.get(index) || null) : null;
  }
  function paintLocalCurrent() {
    const entry = localCurrentEntry();
    if (entry === currentLocalRow) return false;
    for (const row of [currentLocalRow, entry]) {
      if (!row) continue;
      row.row.classList.toggle('current', row === entry);
      row.coverPlay.replaceChildren(row === entry ? createEqualizerIcon() : icon('play'));
    }
    currentLocalRow = entry;
    return true;
  }
  function requestBrowseLock(source, smooth = false) {
    if (source && source === state.player.source) pendingBrowseLock = {source, smooth};
  }
  function followBrowseTrack() {
    if (pendingBrowseLock?.source !== 'local' || state.immersive || state.query) return false;
    const container = $('content');
    if (localVirtualList) {
      if (container.hidden || !(container.clientHeight > 0)) return false;
      const targetIndex = localCurrentIndex();
      if (targetIndex < 0) return false;
      if (!localVirtualList.mounted.has(targetIndex)) {
        const listOffset = localVirtualList.measureListOffsetTop();
        container.scrollTop = Math.max(0, listOffset + localVirtualList.offsetForIndex(targetIndex) - Math.max(0, (container.clientHeight - localVirtualList.rowHeight) * 0.42));
        localVirtualList.ensureIndexMounted(targetIndex);
        paintLocalCurrent();
      }
    }
    if (!scrollTrackIntoView(container, currentLocalRow?.row, pendingBrowseLock.smooth)) return false;
    pendingBrowseLock = null;
    pendingLocalScroll = null;
    return true;
  }
  function restoreLocalScroll(top) {
    const content = $('content');
    if (content.hidden) return;
    if (content.scrollTop !== top) content.scrollTop = top;
    localVirtualList?.syncWindow();
    // The first batch may be shorter than the previous viewport position.
    pendingLocalScroll = trackListRenderFrame !== null && content.scrollTop + 1 < top ? top : null;
  }
  function getBrowseScroll() {
    return pendingLocalScroll ?? $('content').scrollTop;
  }
  function restoreBrowseScroll(top) {
    if (state.viewDirty) { state.viewDirty = false; render({scrollTop: top}); return; }
    restoreLocalScroll(top);
    followBrowseTrack();
  }
  function cancelPendingTrackList({keepVirtual = false} = {}) {
    trackListRenderToken++;
    pendingLocalScroll = null;
    if (trackListRenderFrame !== null && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(trackListRenderFrame);
      trackListRenderFrame = null;
    }
    if (localVirtualList) {
      if (keepVirtual) localVirtualList.cancelScrollFrame();
      else {
        localVirtualList.destroy();
        localVirtualList = null;
      }
    }
  }
  function clearElementContent(root, children = [], {preserveDrag = false} = {}) {
    if (root === $('viewContent')) {
      cancelPendingTrackList();
      clearLocalTrackState({preserveDrag});
    }
    releaseCovers(root);
    for (const entry of [...scopedObservers]) if (root === entry.target || root.contains(entry.target)) { entry.observer.disconnect(); scopedObservers.delete(entry); entry.onDisconnect?.(); }
    for (const element of libraryWrites) if (root === element || root.contains(element)) libraryWrites.delete(element);
    for (const target of [...rovingRoots]) if (root === target || root.contains(target)) { const controller = rovingControllers.get(target); controller.restoreFocus = target.contains(document.activeElement); controller.items = []; controller.lookup = new WeakMap(); controller.virtual = null; controller.mountedMap = new Map(); controller.active = -1; if (target !== root) { controller.abort?.abort(); rovingControllers.delete(target); rovingRoots.delete(target); } }
    root.replaceChildren(...children);
    for (const entry of [...scopedObservers]) if (!entry.target || entry.target.isConnected === false) { entry.observer.disconnect(); scopedObservers.delete(entry); entry.onDisconnect?.(); }
  }
  function clearContent(root, ...children) {
    clearElementContent(root, children);
  }
  function releasePointerButtonFocus(btn, event, fallbackTarget) {
    if (!btn) return;
    const pointerTriggered = Boolean(event?.detail > 0 || btn._stillPointerDown);
    btn._stillPointerDown = false;
    if (!pointerTriggered || document.activeElement !== btn) return;
    if (fallbackTarget && !fallbackTarget.hidden && typeof fallbackTarget.focus === 'function') {
      fallbackTarget.focus({preventScroll: true});
    }
    if (document.activeElement === btn) btn.blur?.();
  }
  function syncVirtualRoving(root, unmountedIndices, newlyMountedItems) {
    const controller = rovingControllers.get(root);
    if (!controller?.virtual) return;
    const enabled = item => item.controls.filter(control => !control.disabled && !control.hidden);
    for (const idx of unmountedIndices) {
      const old = controller.mountedMap.get(idx);
      if (old) {
        old.controls.forEach(control => controller.lookup.delete(control));
        controller.mountedMap.delete(idx);
      }
      if (controller.active === idx) controller.active = -1;
    }
    for (const item of newlyMountedItems) {
      if (!item?.controls?.length) continue;
      const mountedEntry = {index: item.index, key: item.key, controls: item.controls};
      controller.mountedMap.set(item.index, mountedEntry);
      item.controls.forEach(control => {
        control.tabIndex = -1;
        controller.lookup.set(control, {index: item.index, control});
      });
    }
    const activeItem = controller.mountedMap.get(controller.active);
    if (activeItem && enabled(activeItem).length) {
      enabled(activeItem).forEach(control => { control.tabIndex = 0; });
      return;
    }
    let fallback = null;
    for (const item of controller.mountedMap.values()) {
      if (enabled(item).length && (!fallback || item.index < fallback.index)) fallback = item;
    }
    if (fallback) {
      controller.active = fallback.index;
      enabled(fallback).forEach(control => { control.tabIndex = 0; });
    } else {
      controller.active = -1;
    }
  }
  function configureRoving(root, items, grid = null, scope = 'local', label = '音乐列表', virtualAdapter = null) {
    let controller = rovingControllers.get(root);
    const enabled = item => item.controls.filter(control => !control.disabled && !control.hidden);
    const setItemTabIndex = (item, tabIndex) => {
      if (!item) return;
      if (tabIndex === 0) enabled(item).forEach(control => { control.tabIndex = 0; });
      else item.controls.forEach(control => { control.tabIndex = -1; });
    };
    const getItemAt = index => controller.virtual ? controller.mountedMap.get(index) : controller.items[index];
    const totalLength = () => controller.virtual ? controller.virtual.total : controller.items.length;
    function activate(index, controlIndex = 0, focus = false, updateMemory = true) {
      const previous = getItemAt(controller.active);
      if (previous && controller.active !== index) setItemTabIndex(previous, -1);
      controller.active = index;
      const item = getItemAt(index);
      if (!item) return;
      if (previous === item) setItemTabIndex(item, -1);
      const controls = enabled(item);
      controls.forEach(control => { control.tabIndex = 0; });
      const target = controls[Math.max(0, Math.min(controlIndex, controls.length - 1))];
      if (updateMemory) focusMemory.set(controller.scope, {key: item.key, controlIndex});
      if (focus && target) target.focus();
    }
    if (!controller) {
      const rootAbort = typeof AbortController === 'function' ? new AbortController() : null;
      const rootOpts = rootAbort ? {signal: rootAbort.signal} : listenerOptions;
      controller = {items: [], active: -1, lookup: new WeakMap(), grid, scope, restoreFocus: false, virtual: null, mountedMap: new Map(), abort: rootAbort};
      rovingControllers.set(root, controller);
      const locate = target => { for (let current = target; current && current !== root; current = current.parentElement) if (controller.lookup.has(current)) return controller.lookup.get(current); return null; };
      root.addEventListener('focusin', event => {
        const entry = locate(event.target);
        if (!entry) return;
        const item = getItemAt(entry.index);
        if (item) activate(entry.index, enabled(item).indexOf(entry.control));
      }, rootOpts);
      root.addEventListener('keydown', event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const entry = locate(event.target); if (!entry || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation?.();
        const currentItem = getItemAt(entry.index);
        if (!currentItem) return;
        const controls = enabled(currentItem), currentControl = Math.max(0, controls.indexOf(entry.control));
        if (!controller.grid && controls.length > 1 && ['ArrowLeft', 'ArrowRight'].includes(event.key)) { activate(entry.index, currentControl + (event.key === 'ArrowRight' ? 1 : -1), true); return; }
        const total = totalLength();
        const columns = controller.grid ? Math.max(1, (window.getComputedStyle?.(controller.grid)?.gridTemplateColumns || '').split(/\s+/).filter(value => /px$/.test(value)).length) : 1;
        const step = event.key === 'ArrowUp' ? -columns : event.key === 'ArrowDown' ? columns : event.key === 'ArrowLeft' ? -1 : 1;
        let index = event.key === 'Home' ? 0 : event.key === 'End' ? total - 1 : Math.max(0, Math.min(total - 1, entry.index + step));
        const direction = event.key === 'End' || step < 0 ? -1 : 1;
        while (index >= 0 && index < total) {
          const mounted = getItemAt(index);
          if (mounted) {
            if (enabled(mounted).length) break;
          } else if (controller.virtual) {
            if (typeof controller.virtual.hasEnabledControl === 'function') {
              if (controller.virtual.hasEnabledControl(index)) break;
            } else {
              const ensured = controller.virtual.ensureIndexMounted(index);
              if (ensured) {
                controller.mountedMap.set(index, {index, key: ensured.key, controls: ensured.controls});
                if (enabled(ensured).length) break;
              }
            }
          }
          index += direction;
        }
        if (index >= 0 && index < total) {
          if (controller.virtual) {
            const ensured = controller.virtual.ensureIndexMounted(index);
            if (ensured) {
              const mountedEntry = {index, key: ensured.key, controls: ensured.controls};
              controller.mountedMap.set(index, mountedEntry);
              ensured.controls.forEach(control => {
                control.tabIndex = -1;
                controller.lookup.set(control, {index, control});
              });
            }
          }
          if (getItemAt(index)) activate(index, currentControl, true);
        }
      }, rootOpts);
    }
    rovingRoots.add(root);
    controller.grid = grid; controller.scope = scope; controller.virtual = virtualAdapter;
    controller.lookup = new WeakMap(); controller.mountedMap = new Map();
    root.setAttribute('role', 'group'); root.setAttribute('aria-label', label);
    if (virtualAdapter) {
      controller.items = [];
      for (const item of items) {
        if (!item?.controls?.length) continue;
        const mountedEntry = {index: item.index, key: item.key, controls: item.controls};
        controller.mountedMap.set(item.index, mountedEntry);
        item.controls.forEach(control => { control.tabIndex = -1; controller.lookup.set(control, {index: item.index, control}); });
      }
      const memory = focusMemory.get(scope);
      let activeIndex = -1;
      for (const item of controller.mountedMap.values()) {
        if (item.key === memory?.key && enabled(item).length) { activeIndex = item.index; break; }
      }
      if (activeIndex < 0 && controller.restoreFocus && memory?.key && typeof virtualAdapter.keyForIndex === 'function') {
        for (let i = 0; i < virtualAdapter.total; i++) {
          if (virtualAdapter.keyForIndex(i) === memory.key &&
              (typeof virtualAdapter.hasEnabledControl !== 'function' || virtualAdapter.hasEnabledControl(i))) {
            const ensured = virtualAdapter.ensureIndexMounted(i);
            if (ensured && enabled(ensured).length) activeIndex = i;
            break;
          }
        }
      }
      if (activeIndex < 0) {
        for (const item of controller.mountedMap.values()) {
          if (enabled(item).length) { activeIndex = item.index; break; }
        }
      }
      controller.active = -1;
      if (activeIndex >= 0) activate(activeIndex, memory?.controlIndex || 0, controller.restoreFocus);
      controller.restoreFocus = false;
      return;
    }
    controller.items = items.filter(item => item.controls.length);
    controller.items.forEach((item, index) => item.controls.forEach(control => { control.tabIndex = -1; controller.lookup.set(control, {index, control}); }));
    const memory = focusMemory.get(scope); let index = controller.items.findIndex(item => item.key === memory?.key && enabled(item).length);
    if (index < 0) index = controller.items.findIndex(item => enabled(item).length);
    activate(index, memory?.controlIndex || 0, controller.restoreFocus); controller.restoreFocus = false;
  }
  function empty(title, description, symbol = 'music') {
    const wrap = node('div', 'empty'), art = node('div', 'empty-art');
    art.append(icon(symbol));
    wrap.append(art, node('h3', '', title), node('p', '', description));
    return wrap;
  }
  function setView(view, options = {}) {
    if (!labels[view]) return;
    clearTrackSelection();
    cleanupPlaylistDrag();
    cancelSearch(true);
    if (state.immersive && extensions.features) extensions.features.leaveImmersive();
    const sameTopView = view === state.view && !state.detail && !state.qualityView;
    if (!state.detail && !state.qualityView && state.view !== 'lab') localScrollByView.set(state.view, getBrowseScroll());
    if (view !== 'lab') lastBrowseView = view;
    state.view = view; state.detail = null; state.qualityView = null; state.sort = 'order';
    $('sortSelect').value = 'order'; syncSortControl();
    document.querySelectorAll('.nav-item[data-view]').forEach(item => {
      const active = item.dataset.view === view;
      item.classList.toggle('active', active);
      if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
    });
    syncSlidingPills($('localNavigation'));
    if (view === 'lab') {
      $('content').hidden = true;
      extensions.hifiLab?.mount?.();
      return;
    }
    extensions.hifiLab?.unmount?.();
    if (!state.immersive) $('content').hidden = false;
    if (view === 'library') requestBrowseLock('local');
    render({scrollTop: sameTopView ? 0 : (localScrollByView.get(view) ?? 0)});
    if (options.persist && view !== 'lab' && state.capabilities.persistUIState === true) invoke('settings:update', {patch: {appearance: {localView: view}}});
  }
  function leaveLab() {
    setView(labels[lastBrowseView] && lastBrowseView !== 'lab' ? lastBrowseView : 'albums');
  }
  function renderConnection() {
    const local = state.sources.local;
    const recovering = local?.startupRecoveryPending === true;
    if (recovering) {
      $('connectionText').textContent = '请处理本地内核启动弹窗';
      $('connection').title = local.message || $('connectionText').textContent;
      $('connection').classList.remove('online', 'standby');
      $('connection').classList.add('offline');
      $('retryLocal').hidden = true;
      return;
    }
    const reachable = local?.backendReachable ?? (typeof local?.available === 'boolean' ? local.available : state.player.available === true);
    const output = local?.outputConnection || state.player.outputConnection;
    const unavailable = Boolean(output && output.status !== 'connected');
    const needsRetry = output?.retryRequired === true;
    const changed = output?.selectionMatches === false;
    const uncertain = local?.controlUncertain === true || local?.status === 'control-unconfirmed';
    const available = reachable && !unavailable && !needsRetry && !changed && !uncertain;
    const starting = local?.backendStatus === 'starting' || local?.status === 'starting';
    const standby = local?.status === 'standby' && local.available === false && local.backendReachable === false && local.capabilities?.canStartOnDemand === true;
    $('connectionText').textContent = standby ? '本地内核待命' : starting ? '正在启动本地播放内核' : !reachable ? '本地播放内核不可用' : uncertain ? '播放控制需重新连接' :
      changed ? '输出设备待确认' : unavailable ? (output.status === 'disconnected' ? '音频设备已断开' : '音频设备状态未知') :
      needsRetry ? '音频设备已重连，待确认' : '本地播放内核已连接';
    $('connection').title = local?.message || output?.message || (standby ? '选曲时启动本地内核' : available ? '本地播放内核已连接' : (state.player.error || '本地播放内核不可用，音乐库仍可浏览'));
    $('connection').classList.toggle('online', available && !standby); $('connection').classList.toggle('offline', !available && !standby); $('connection').classList.toggle('standby', standby);
    $('retryLocal').hidden = standby || available || starting || local?.capabilities?.retryBackend !== true;
    $('retryLocal').disabled = localRetryPending;
    const retryLabel = reachable && !uncertain ? '重新检查原音频设备' : '重新连接专属播放内核';
    $('retryLocal').setAttribute('aria-label', retryLabel);
    $('retryLocal').title = `${retryLabel}；不会自动开始播放`;
  }
  function closeContextMenu(returnFocus = false) {
    const menu = $('stillContextMenu');
    if (!activeContextMenu) { if (menu) menu.hidden = true; return; }
    activeContextMenu = null;
    const restore = returnFocus ? activeContextReturn : null;
    activeContextReturn = null;
    if (menu) {
      menu.hidden = true;
      menu.removeAttribute('aria-labelledby');
      menu.classList.remove('origin-right', 'origin-up');
      menu.replaceChildren();
    }
    restore?.focus?.({preventScroll: true});
  }
  function openContextMenu({title = '', actions = [], anchor = null} = {}) {
    const menu = $('stillContextMenu');
    const list = (Array.isArray(actions) ? actions : []).map(entry => Array.isArray(entry)
      ? {label: entry[0], icon: entry[1], run: entry[2]} : entry).filter(entry => entry && entry.label);
    if (!menu || !list.length) return;
    extensions.commandPalette?.close?.(false);
    popovers.closeAll(false);
    if (menu.dataset.wired !== 'true') {
      menu.dataset.wired = 'true';
      popover.wireMenuKeyboard(menu, {
        itemSelector: '.ctx-item',
        onClose: returnFocus => closeContextMenu(returnFocus),
        onTab: () => closeContextMenu(true)
      }, listenerOptions);
    }
    const isEventAnchor = Boolean(anchor && (typeof anchor.preventDefault === 'function' || 'clientX' in anchor));
    const anchorEl = isEventAnchor
      ? (anchor.currentTarget?.nodeType === 1 ? anchor.currentTarget : anchor.target?.closest?.('button, .track-row, .tile-card, .list-row') || null)
      : (anchor?.nodeType === 1 ? anchor : null);
    activeContextReturn = isEventAnchor
      ? (document.activeElement instanceof HTMLElement ? document.activeElement : anchorEl)
      : anchorEl;
    menu.replaceChildren();
    const menuTitle = clean(title, '');
    if (menuTitle) {
      const header = node('div', 'ctx-header', menuTitle);
      header.id = 'stillContextMenuHeader';
      menu.setAttribute('aria-labelledby', header.id);
      menu.append(header);
    } else menu.removeAttribute('aria-labelledby');
    let insertedDangerDivider = false;
    list.forEach((entry, index) => {
      if ((entry.dividerBefore || (entry.danger && !insertedDangerDivider)) && index > 0) {
        menu.append(node('div', 'ctx-divider'));
      }
      if (entry.danger) insertedDangerDivider = true;
      const item = node('button', `ctx-item${entry.danger ? ' danger' : ''}`);
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      if (entry.icon) item.append(icon(entry.icon));
      item.append(node('span', 'ctx-label', entry.label));
      item.disabled = entry.disabled === true;
      item.addEventListener('click', async () => {
        if (item.disabled) return;
        const savedReturn = activeContextReturn;
        closeContextMenu(false);
        activeContextReturn = savedReturn;
        try { await entry.run?.(); }
        catch (error) { notify(error?.message || '操作未完成，请稍后重试。'); }
        finally { if (activeContextReturn === savedReturn) activeContextReturn = null; }
      });
      menu.append(item);
    });
    popover.positionContextMenu({menu, anchor, anchorEl, win: window});
    activeContextMenu = {menu};
    const firstEnabled = Array.from(menu.querySelectorAll('.ctx-item')).find(el => !el.disabled);
    firstEnabled?.focus({preventScroll: true});
  }
  const slidingPills = new Set();
  function syncSlidingPills(target = null) {
    for (const entry of Array.from(slidingPills)) {
      if (!entry.container.isConnected) { entry.dispose(); continue; }
      if (!target || entry.container === target) entry.sync();
    }
  }
  function attachSlidingPill(container, itemSelector = '.nav-item') {
    if (!container) {
      const noop = () => {};
      noop.dispose = () => {};
      return noop;
    }
    for (const existing of slidingPills) {
      if (existing.container === container) { existing.sync(); return existing.sync; }
    }
    let pill = container.querySelector(':scope > .sliding-pill');
    if (!pill) {
      pill = node('span', 'sliding-pill');
      pill.setAttribute('aria-hidden', 'true');
      container.prepend(pill);
    }
    container.classList.add('has-sliding-pill');
    let disposed = false;
    const sync = () => {
      if (disposed || container.hidden || !container.isConnected) return;
      const active = Array.from(container.querySelectorAll(itemSelector)).find(el => !el.hidden && el.classList.contains('active'));
      if (!active || !(active.offsetWidth > 0)) {
        pill.classList.remove('is-visible');
        return;
      }
      const initial = !pill.classList.contains('is-visible');
      if (initial) pill.classList.add('no-pill-transition');
      pill.style.setProperty('--pill-x', `${active.offsetLeft}px`);
      pill.style.setProperty('--pill-w', `${active.offsetWidth}px`);
      pill.classList.add('is-visible');
      if (initial) { void pill.offsetWidth; pill.classList.remove('no-pill-transition'); }
    };
    const entry = {container, sync, dispose: null, observerRecord: null};
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (entry.observerRecord) {
        entry.observerRecord.observer.disconnect();
        scopedObservers.delete(entry.observerRecord);
        entry.observerRecord = null;
      }
      slidingPills.delete(entry);
    };
    entry.dispose = dispose;
    sync.dispose = dispose;
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => {
        if (!container.isConnected) { entry.dispose(); return; }
        sync();
      });
      observer.observe(container);
      entry.observerRecord = {
        target: container,
        observer,
        onDisconnect: () => {
          disposed = true;
          entry.observerRecord = null;
          slidingPills.delete(entry);
        }
      };
      scopedObservers.add(entry.observerRecord);
    }
    slidingPills.add(entry);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sync);
    else sync();
    return sync;
  }
  function closeGlassPopover(returnFocus = false) {
    if (!activeGlassPopover) return;
    const {wrap, trigger, menu} = activeGlassPopover;
    activeGlassPopover = null;
    wrap.classList.remove('open');
    menu.classList.remove('is-above');
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (returnFocus) trigger.focus({preventScroll: true});
  }
  function wireGlassPopover({wrap, trigger, menu, onSelect, floating = false}) {
    const setOpen = open => {
      const next = Boolean(open) && !trigger.disabled && menu.children.length > 0;
      if (next && activeGlassPopover?.wrap === wrap) return;
      if (!next && activeGlassPopover?.wrap === wrap) { closeGlassPopover(false); return; }
      if (!next) return;
      popovers.notifyOpened('glassSelect');
      closeGlassPopover(false);
      activeGlassPopover = {wrap, trigger, menu};
      wrap.classList.add('open');
      if (floating || wrap.closest('dialog')) {
        popover.positionFloatingMenu({wrap, trigger, menu, win: window});
      } else {
        menu.classList.remove('is-floating', 'is-above');
        menu.hidden = false;
      }
      trigger.setAttribute('aria-expanded', 'true');
      const items = Array.from(menu.children).filter(item => !item.disabled);
      (items.find(item => item.classList.contains('selected')) || items[0])?.focus({preventScroll: true});
    };
    const onTriggerClick = () => setOpen(activeGlassPopover?.wrap !== wrap);
    const onTriggerKeyDown = event => {
      if (event.key === 'Escape' && activeGlassPopover?.wrap === wrap) { event.preventDefault(); event.stopPropagation?.(); closeGlassPopover(true); return; }
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !trigger.disabled) {
        event.preventDefault();
        setOpen(true);
      }
    };
    const onMenuClick = event => {
      const option = event.target.closest?.('.still-select-option');
      if (!option || option.disabled) return;
      closeGlassPopover(true);
      onSelect(option.dataset.value);
    };
    trigger.addEventListener('click', onTriggerClick, listenerOptions);
    trigger.addEventListener('keydown', onTriggerKeyDown, listenerOptions);
    const unbindMenuKey = popover.wireMenuKeyboard(menu, {
      onClose: returnFocus => closeGlassPopover(returnFocus),
      onTab: () => { trigger.focus({preventScroll: true}); closeGlassPopover(false); }
    }, listenerOptions);
    menu.addEventListener('click', onMenuClick, listenerOptions);
    return () => {
      trigger.removeEventListener('click', onTriggerClick, listenerOptions);
      trigger.removeEventListener('keydown', onTriggerKeyDown, listenerOptions);
      unbindMenuKey?.();
      menu.removeEventListener('click', onMenuClick, listenerOptions);
    };
  }
  function syncGlassPopoverMenu(menu, labelNode, options, selected) {
    menu.replaceChildren();
    let activeLabel = '';
    for (const [value, text, disabled] of options) {
      const isSelected = value === selected;
      if (isSelected) activeLabel = text;
      const option = node('button', `still-select-option${isSelected ? ' selected' : ''}`);
      option.type = 'button';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(isSelected));
      option.dataset.value = value;
      option.disabled = disabled === true;
      option.append(node('span', 'still-select-option-label', text), node('span', 'order-option-check'));
      menu.append(option);
    }
    if (labelNode) labelNode.textContent = activeLabel || options[0]?.[1] || '';
  }
  function createGlassSelect(select, options = {}) {
    if (!select) return {wrap: null, trigger: null, sync: () => {}, dispose: () => {}};
    if (select.dataset.glassSelectReady === 'true') {
      return {
        wrap: select.parentElement,
        trigger: select._stillTriggerGlass || null,
        sync: () => select._stillSyncGlass?.(),
        dispose: () => select._stillDisposeGlass?.()
      };
    }
    select.dataset.glassSelectReady = 'true';
    const align = options.align === 'right' ? ' align-right' : '';
    const wrap = node('div', `still-select${align}`);
    const trigger = node('button', 'still-select-trigger');
    trigger.type = 'button';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const labelNode = node('span', 'still-select-label');
    trigger.append(labelNode, icon('down'));
    const menu = node('div', 'still-select-menu');
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;
    const parent = select.parentNode, nextSibling = select.nextSibling;
    select.classList.add('order-native-select');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    const sync = () => {
      const opts = Array.from(select.options || []).map(opt => [opt.value, opt.textContent, opt.disabled]);
      const currentValue = select.value;
      let fieldsetDisabled = false;
      try { fieldsetDisabled = Boolean(select.matches?.(':disabled')); } catch {}
      trigger.disabled = select.disabled || fieldsetDisabled || !opts.length;
      trigger.title = select.title || '';
      const escapedId = select.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(select.id) : '';
      const labelText = select.labels?.[0]?.textContent?.trim() || (escapedId ? document.querySelector(`label[for="${escapedId}"]`)?.textContent?.trim() : '') || '';
      const ariaLabel = select.getAttribute('aria-label') || labelText;
      if (ariaLabel) {
        trigger.setAttribute('aria-label', ariaLabel);
        menu.setAttribute('aria-label', ariaLabel);
      }
      syncGlassPopoverMenu(menu, labelNode, opts, currentValue);
      const selectedOpt = opts.find(([value]) => value === currentValue) || opts[0];
      if (selectedOpt) labelNode.textContent = selectedOpt[1];
      if (activeGlassPopover?.wrap === wrap && trigger.disabled) closeGlassPopover(false);
    };
    let observerRecord = null;
    const clearRefs = () => {
      delete select._stillSyncGlass;
      delete select._stillDisposeGlass;
      delete select._stillTriggerGlass;
    };
    let unbindPopover = null;
    const onSelectFocus = () => { if (!trigger.disabled) trigger.focus({preventScroll: true}); };
    const dispose = () => {
      if (observerRecord) {
        observerRecord.observer.disconnect();
        scopedObservers.delete(observerRecord);
        observerRecord = null;
      }
      select.removeEventListener('focus', onSelectFocus);
      unbindPopover?.();
      if (activeGlassPopover?.wrap === wrap) closeGlassPopover(false);
      clearRefs();
    };
    select._stillSyncGlass = sync;
    select._stillTriggerGlass = trigger;
    select._stillDisposeGlass = dispose;
    unbindPopover = wireGlassPopover({
      wrap, trigger, menu, floating: true,
      onSelect: value => {
        if (select.value !== value) {
          select.value = value;
          select.dispatchEvent(new Event('change', {bubbles: true}));
        }
        sync();
      }
    });
    select.addEventListener('focus', onSelectFocus, listenerOptions);
    wrap.append(trigger, menu, select);
    if (parent) parent.insertBefore(wrap, nextSibling);
    if (typeof MutationObserver === 'function') {
      const observer = new MutationObserver(() => {
        if (!wrap.isConnected) { dispose(); return; }
        sync();
      });
      observer.observe(select, {attributes: true, attributeFilter: ['disabled', 'title'], childList: true, subtree: true});
      const hostFieldset = select.closest?.('fieldset');
      if (hostFieldset) observer.observe(hostFieldset, {attributes: true, attributeFilter: ['disabled']});
      observerRecord = {
        target: wrap,
        observer,
        onDisconnect: () => {
          observerRecord = null;
          select.removeEventListener('focus', onSelectFocus);
          unbindPopover?.();
          if (activeGlassPopover?.wrap === wrap) closeGlassPopover(false);
          clearRefs();
        }
      };
      scopedObservers.add(observerRecord);
    }
    sync();
    return {wrap, trigger, sync, dispose};
  }
  function paintBrowseSource() {
    $('localNavigation').hidden = false;
    $('sourceTitle').textContent = '本地音乐';
    $('sourceSubtitle').textContent = 'LOCAL LIBRARY';
    $('navCaption').textContent = '音乐收藏';
    $('breadcrumbSource').textContent = '本地音乐';
    $('breadcrumbCurrent').textContent = labels[state.view][1];
    $('localTopActions').hidden = false;
    if (!state.immersive && state.view !== 'lab') $('content').hidden = false;
    syncSlidingPills($('localNavigation'));
    renderConnection();
    syncLocateButtons();
    syncFooterAudioTooltip();
  }
  function setBrowseSource(source) {
    if (source !== 'local') return;
    state.browseSource = 'local';
    paintBrowseSource();
  }
  function applySourceStatus(value) {
    if (!value || typeof value !== 'object') return;
    const wasAvailable = localCanPlayTarget();
    if (value.sources && typeof value.sources === 'object') state.sources = {...state.sources, ...value.sources};
    paintBrowseSource();
    if (state.ready) updateControlAvailability();
    syncFooterAudioTooltip();
    syncBatchActionBar();
    extensions.hifiLab?.sourceChanged?.();
    if (state.ready && wasAvailable !== localCanPlayTarget()) {
      if (state.immersive) state.viewDirty = true; else render();
    }
  }
  async function selectSource(source) {
    if (source === 'local') setBrowseSource('local');
  }
  function groupBy(items, keyFn) {
    const groups = new Map();
    for (const item of items) {
      const key = keyFn(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return [...groups.entries()].sort((a, b) => Number(!a[0] || a[0].startsWith('\u0000')) - Number(!b[0] || b[0].startsWith('\u0000')) || zhCollator.compare(a[0], b[0]));
  }
  const albumKey = track => (typeof track?.editionKey === 'string' && track.editionKey)
    ? track.editionKey
    : `${track?.album || ''}\u0000${track?.albumArtist || track?.artist || ''}`;
  function cachedGroups(kind, filtered) {
    const trackList = state.library?.tracks || null;
    if (groupCache.tracks !== trackList || groupCache.query !== normalizedQuery || groupCache.facet !== state.facet) {
      groupCache = {tracks: trackList, query: normalizedQuery, facet: state.facet, albums: null, artists: null};
    }
    if (kind === 'albums') {
      if (!groupCache.albums) {
        const grouped = new Map();
        for (const item of filtered) { if (item?.editionOrphan === true) continue; const key = albumKey(item); (grouped.get(key) || grouped.set(key, []).get(key)).push(item); }
        const edText = g => extensions.features?.formatEditionDisplay?.(g) || '';
        groupCache.albums = [...grouped.entries()].sort((a, b) => {
          const rank = g => !clean(g[0].album, '') ? 2 : g.some(t => coverUrl(t, 'large')) ? 0 : 1;
          return (rank(a[1]) - rank(b[1])) ||
            zhCollator.compare(clean(a[1][0].album, ''), clean(b[1][0].album, '')) ||
            zhCollator.compare(clean(a[1][0].albumArtist || a[1][0].artist, ''), clean(b[1][0].albumArtist || b[1][0].artist, '')) ||
            zhCollator.compare(edText(a[1]), edText(b[1])) || zhCollator.compare(a[0], b[0]);
        });
      }
      return groupCache.albums;
    }
    if (!groupCache.artists) groupCache.artists = groupBy(filtered, track => String(track.artist || ''));
    return groupCache.artists;
  }
  async function loadQualityView(filter = 'issues', sort = state.qualityView?.sort || 'default') {
    const req = ++qualityRequestToken, prevSummary = state.qualityView?.summary || null;
    const validSort = ['default', 'album', 'lufs', 'truePeak', 'dr'].includes(sort) ? sort : 'default';
    state.qualityView = {filter, sort: validSort, items: state.qualityView?.items || [], total: 0, summary: prevSummary, loading: true, error: ''};
    render({scrollTop: 0});
    const res = await invoke('library:quality', {scope: 'editions', filter, sort: validSort, cursor: 0, limit: 200}, {quiet: true, isCurrent: () => req === qualityRequestToken});
    if (req !== qualityRequestToken || !state.qualityView) return;
    const emptySummary = prevSummary || {missingCover: 0, smallCover: 0, missingYear: 0, measured: 0, clippingRisk: 0, preEmphasisPending: 0};
    state.qualityView = res ? {filter, sort: validSort, items: Array.isArray(res.items) ? res.items : [], total: Number(res.total) || 0, summary: res.summary || emptySummary, loading: false, error: ''} : {filter, sort: validSort, items: [], total: 0, summary: emptySummary, loading: false, error: '暂时无法读取成色记录。'};
    if (!state.detail && state.view !== 'lab') render({scrollTop: 0});
  }
  function openQualityView(filter = 'issues') {
    clearTrackSelection(); cleanupPlaylistDrag(); cancelSearch(true);
    if (state.immersive && extensions.features) extensions.features.leaveImmersive();
    if (state.view === 'lab') {
      extensions.hifiLab?.unmount?.(); state.view = 'albums'; lastBrowseView = 'albums'; $('content').hidden = false;
      document.querySelectorAll('.nav-item[data-view]').forEach(item => { const a = item.dataset.view === 'albums'; item.classList.toggle('active', a); if (a) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current'); });
      syncSlidingPills($('localNavigation'));
    }
    state.detail = null; void loadQualityView(filter);
  }
  function backFromQuality() { qualityRequestToken++; state.qualityView = null; render({scrollTop: localScrollByView.get(state.view) ?? 0}); }
  function openDetail(detail) {
    clearTrackSelection();
    cleanupPlaylistDrag();
    cancelSearch(true);
    detailReturnScroll = pendingLocalScroll ?? $('content').scrollTop;
    detailReturnQuery = state.query; state.query = ''; $('search').value = ''; syncSearchClear();
    state.detail = detail; state.sort = 'order'; $('sortSelect').value = 'order'; syncSortControl();
    requestBrowseLock('local');
    render({scrollTop: 0});
  }
  function backFromDetail() {
    clearTrackSelection();
    cleanupPlaylistDrag();
    cancelSearch();
    state.detail = null; state.sort = 'order'; $('sortSelect').value = 'order'; syncSortControl();
    state.query = detailReturnQuery; $('search').value = detailReturnQuery; syncSearchClear();
    render({scrollTop: detailReturnScroll});
  }
  function playlistOrderSignature(list) {
    if (!list) return null;
    if (Array.isArray(list.items)) {
      return list.items.map(item => (item?.kind === 'missing' ? `m:${item.original || ''}` : `t:${item?.trackId || ''}`));
    }
    return Array.isArray(list.trackIds) ? list.trackIds.map(id => `t:${id}`) : [];
  }
  function detailEntries() {
    const detail = state.detail;
    if (!detail) return [];
    if (detail.type === 'playlist') {
      const list = playlists().find(item => item.id === detail.id);
      if (!list) return [];
      if (Array.isArray(list.items)) {
        return list.items.map((item, originalIndex) => {
          if (item?.kind === 'missing') {
            const original = clean(item.original, '');
            return {
              track: {id: '', title: '曲目不可用', artist: original, album: '', valid: false, _missingOriginal: original},
              originalIndex,
              missing: true
            };
          }
          const id = item?.trackId || '';
          return {
            track: libraryStore.getTrack(id) || {id, title: '曲目不可用', valid: false},
            originalIndex,
            missing: false
          };
        });
      }
      return (Array.isArray(list.trackIds) ? list.trackIds : []).map((id, originalIndex) => ({
        track: libraryStore.getTrack(id) || {id, title: '曲目不可用', valid: false}, originalIndex, missing: false
      }));
    }
    const selected = tracks().filter(track => detail.type === 'album' ? (!track.editionOrphan && albumKey(track) === detail.key) : String(track.artist || '') === detail.key);
    if (detail.type === 'album') selected.sort((a, b) => (Number(a.discNumber) || 1) - (Number(b.discNumber) || 1) || (Number(a.trackNumber) || 0) - (Number(b.trackNumber) || 0) || String(a.id || '').localeCompare(String(b.id || '')));
    return selected.map((track, originalIndex) => ({track, originalIndex, missing: false}));
  }
  function buildPlayableSelection(entries, clickedIndex) {
    if (!Array.isArray(entries) || clickedIndex < 0 || clickedIndex >= entries.length) return null;
    const target = entries[clickedIndex]?.track;
    if (!target?.id || target.valid === false || target.supported === false) return null;
    const trackIds = [];
    let startIndex = -1;
    for (let i = 0; i < entries.length; i++) {
      const tr = entries[i]?.track;
      if (!tr?.id) continue;
      if (i === clickedIndex) startIndex = trackIds.length;
      trackIds.push(tr.id);
    }
    if (startIndex < 0 || !trackIds.length) return null;
    return {source: 'local', trackId: target.id, trackIds, startIndex};
  }
  function sorted(entries) {
    if (state.sort === 'order') return entries;
    const key = state.sort;
    return [...entries].sort((a, b) => key === 'duration'
      ? (Number(a.track.duration) || 0) - (Number(b.track.duration) || 0)
      : zhCollator.compare(String(a.track[key] || ''), String(b.track[key] || '')));
  }
  async function playRequest(row, payload) {
    const generation = ++playbackGeneration, previousListId = state.player.playbackList?.id;
    if (pendingRow) { pendingRow.classList.remove('preparing'); pendingRow.removeAttribute('aria-busy'); }
    pendingLocalPlay = payload.source === 'local' && Array.isArray(payload.trackIds) ? {trackId: payload.trackId, previousListId} : null;
    pendingRow = row || null; if (pendingRow) { pendingRow.classList.add('preparing'); pendingRow.setAttribute('aria-busy', 'true'); }
    try {
      const request = libraryStore.playbackPayload(payload, state.detail?.type === 'playlist' ? state.detail.id : null);
      const res = await tryInvoke('player:play', request, {isCurrent: () => generation === playbackGeneration, quiet: true}), result = res.ok ? res.value : null;
      if (generation === playbackGeneration && (res.code === 'ERR_PCM_COMBINATION_UNVERIFIED' || result?.code === 'ERR_PCM_COMBINATION_UNVERIFIED')) { extensions.features?.handleUnverifiedPcmCombination?.(request, res.ok ? result : res, row); return; } if (!res.ok && !res.canceled && generation === playbackGeneration) notify(res.error || '操作未完成，请稍后重试。', {tone: 'error'});
      if (generation === playbackGeneration && result) {
        const list = result.playbackList;
        // Only a confirmed new deck with the unmodified requested order proves duplicate positions.
        const order = payload.source === 'local' && Array.isArray(payload.trackIds) && !result.skippedCount && result.source === 'local' &&
          list?.id && list.id !== previousListId && list.index === payload.startIndex && result.currentTrackId === payload.trackId ?
          {id: list.id, trackIds: payload.trackIds} : null;
        updatePlayer(result, order);
        if (result.skippedCount) notify(`已跳过 ${result.skippedCount} 首不可播放的曲目。`);
      }
    } finally {
      if (generation === playbackGeneration) {
        if (pendingRow) { pendingRow.classList.remove('preparing'); pendingRow.removeAttribute('aria-busy'); pendingRow = null; }
        if (pendingLocalPlay) {
          pendingLocalPlay = null;
          paintLocalCurrent();
          if (state.ready) followBrowseTrack();
        }
      }
    }
  }
  function appendTrackMetadata(row, track) {
    const artist = clean(track.artist, ''), album = clean(track.album, '');
    row.append(titled(node('span', 'track-cell track-artist', artist || '—'), artist), titled(node('span', 'track-cell track-album', album), album),
      node('span', 'track-cell track-duration', track.duration ? time(track.duration) : '—'));
  }
  function localTrackRovingKey(entry) {
    return state.detail?.type === 'playlist'
      ? `playlist:${state.detail.id}:${entry.originalIndex}:${entry.track.id}`
      : `track:${state.view}:${state.detail?.key || ''}:${entry.track.id}`;
  }
  function canPlaylistDragReorder() {
    return state.detail?.type === 'playlist' && state.sort === 'order' && !normalizedQuery && libraryWritable();
  }
  function getPlaylistTrackOrder(playlistId) {
    const liveList = playlists().find(p => p.id === playlistId);
    return playlistOrderSignature(liveList);
  }
  function isPlaylistDragStale(drag, liveOrder = getPlaylistTrackOrder(drag?.playlistId)) {
    if (!drag || !liveOrder) return true;
    if (drag.stale) return true;
    return liveOrder.length !== drag.originalOrder.length ||
      !liveOrder.every((id, idx) => id === drag.originalOrder[idx]);
  }
  function cleanupPlaylistDrag() {
    if (!playlistDragState) return;
    const {sourceRow, dropRow, dragOriginRow, sourceRowListener} = playlistDragState;
    sourceRow?.classList.remove('is-dragging');
    if (dropRow) {
      dropRow.classList.remove('drop-before', 'drop-after');
    }
    if (dragOriginRow && sourceRowListener) {
      dragOriginRow.removeEventListener('dragend', sourceRowListener);
    }
    playlistDragState = null;
  }
  function openAlbumCollectionMenu(meta, anchor) {
    if (!meta) return;
    extensions.features?.openCollectionMenu?.({
      title: meta.name,
      tracks: meta.ordered,
      canPlay: localCanPlayTarget(),
      anchor,
      onPlay: () => {
        if (localCanPlayTarget() && meta.firstPlayable >= 0) {
          playRequest(meta.card, {
            source: 'local',
            trackId: meta.ordered[meta.firstPlayable].id,
            trackIds: meta.ordered.map(track => track.id),
            startIndex: meta.firstPlayable
          });
        }
      }
    });
  }
  function getSelectedTracks() {
    const entries = localTrackListState?.entries;
    if (!Array.isArray(entries) || !selectedTrackIndices.size) return [];
    return [...selectedTrackIndices].sort((a, b) => a - b).map(index => entries[index]?.track).filter(Boolean);
  }
  function getSelectedTrackBuckets() {
    const selectedTracks = getSelectedTracks();
    const playableIds = [...new Set(selectedTracks.filter(track => track.valid !== false && track.supported !== false && track.id).map(track => track.id))];
    const validIds = [...new Set(selectedTracks.filter(track => track.valid !== false && track.id).map(track => track.id))];
    return {tracks: selectedTracks, playableIds, validIds};
  }
  function ensureBatchActionBar() {
    if (batchActionBarState?.bar?.isConnected) return batchActionBarState;
    const content = $('content');
    if (!content) return null;
    let bar = $('batchActionBar');
    if (!bar) {
      bar = node('div', 'batch-action-bar');
      bar.id = 'batchActionBar';
      bar.hidden = true;
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', '批量曲目操作');
      const countEl = node('span', 'batch-count', '已选 0 首');
      countEl.id = 'batchActionCount';
      const actionsWrap = node('div', 'batch-actions');
      const createBarBtn = (id, label, className) => {
        const btn = node('button', className, label);
        btn.type = 'button';
        btn.id = id;
        return btn;
      };
      actionsWrap.append(
        createBarBtn('batchAddQueue', '加入队列', 'button subtle batch-btn'),
        createBarBtn('batchAddPlaylist', '加到列表', 'button subtle batch-btn'),
        createBarBtn('batchRemoveTracks', '移除', 'button subtle batch-btn danger'),
        createBarBtn('batchClearSelection', '取消', 'button quiet batch-btn')
      );
      bar.append(countEl, actionsWrap);
      content.append(bar);
    }
    const countEl = $('batchActionCount') || bar.querySelector('.batch-count');
    const addQueueBtn = $('batchAddQueue');
    const addPlaylistBtn = $('batchAddPlaylist');
    const removeBtn = $('batchRemoveTracks');
    const clearBtn = $('batchClearSelection');
    if (bar.dataset.wired !== 'true') {
      bar.dataset.wired = 'true';
      addQueueBtn?.addEventListener('click', async () => {
        if (addQueueBtn.disabled || addQueueBtn.dataset.busy === 'true') return;
        const {playableIds} = getSelectedTrackBuckets();
        if (!localAvailable() || !playableIds.length) return;
        addQueueBtn.dataset.busy = 'true';
        addQueueBtn.disabled = true;
        try {
          const result = extensions.features?.addTracksToQueue
            ? await extensions.features.addTracksToQueue(playableIds)
            : await invoke('queue:add', {trackIds: playableIds});
          if (result) {
            if (!extensions.features?.addTracksToQueue) {
              void extensions.drawer?.refreshQueue?.();
              notify(playableIds.length === 1 ? '已加入临时队列。' : `已将 ${playableIds.length} 首曲目加入临时队列。`);
            }
            clearTrackSelection();
          }
        } finally {
          delete addQueueBtn.dataset.busy;
          syncBatchActionBar();
        }
      }, listenerOptions);
      addPlaylistBtn?.addEventListener('click', () => {
        if (addPlaylistBtn.disabled) return;
        const {validIds} = getSelectedTrackBuckets();
        if (!libraryWritable() || !validIds.length) return;
        extensions.features?.choosePlaylistForTracks?.(validIds, `已选 ${validIds.length} 首曲目`);
      }, listenerOptions);
      removeBtn?.addEventListener('click', () => {
        if (removeBtn.disabled) return;
        const {tracks: selectedTracks} = getSelectedTrackBuckets();
        if (!libraryWritable() || !selectedTracks.length) return;
        extensions.features?.confirmRemoveTracks?.(selectedTracks, {onRemoved: () => clearTrackSelection()});
      }, listenerOptions);
      clearBtn?.addEventListener('click', () => {
        clearTrackSelection();
      }, listenerOptions);
    }
    batchActionBarState = {bar, countEl, addQueueBtn, addPlaylistBtn, removeBtn, clearBtn};
    return batchActionBarState;
  }
  function syncBatchActionBar() {
    if (!selectedTrackIndices.size || !localTrackListState) {
      const existing = batchActionBarState?.bar || $('batchActionBar');
      if (existing) existing.hidden = true;
      return;
    }
    const ui = ensureBatchActionBar();
    if (!ui) return;
    const {tracks: selectedTracks, playableIds, validIds} = getSelectedTrackBuckets();
    if (!selectedTracks.length) {
      ui.bar.hidden = true;
      return;
    }
    ui.bar.hidden = false;
    if (ui.countEl) ui.countEl.textContent = `已选 ${selectedTracks.length} 首`;
    if (ui.addQueueBtn && ui.addQueueBtn.dataset.busy !== 'true') {
      ui.addQueueBtn.disabled = !localAvailable() || !playableIds.length;
    }
    if (ui.addPlaylistBtn) ui.addPlaylistBtn.disabled = !libraryWritable() || !validIds.length;
    if (ui.removeBtn) ui.removeBtn.disabled = !libraryWritable() || !selectedTracks.some(track => Boolean(track.id));
  }
  function clearTrackSelection() {
    if (!selectedTrackIndices.size && selectionAnchorIndex === -1) {
      syncBatchActionBar();
      return;
    }
    selectedTrackIndices.clear();
    selectionAnchorIndex = -1;
    for (const rec of localRowsByIndex.values()) {
      rec.row.classList.remove('is-selected');
      rec.row.setAttribute('aria-selected', 'false');
    }
    syncBatchActionBar();
  }
  function applyTrackSelectionClick(index, event) {
    const entries = localTrackListState?.entries;
    if (!Array.isArray(entries) || index < 0 || index >= entries.length) return;
    if (event.shiftKey) {
      const anchor = selectionAnchorIndex >= 0 && selectionAnchorIndex < entries.length ? selectionAnchorIndex : index;
      if (!(event.ctrlKey || event.metaKey)) selectedTrackIndices.clear();
      const start = Math.min(anchor, index), end = Math.max(anchor, index);
      for (let i = start; i <= end; i++) selectedTrackIndices.add(i);
      if (selectionAnchorIndex < 0 || selectionAnchorIndex >= entries.length) selectionAnchorIndex = index;
    } else if (event.ctrlKey || event.metaKey) {
      if (selectedTrackIndices.has(index)) selectedTrackIndices.delete(index);
      else selectedTrackIndices.add(index);
      selectionAnchorIndex = index;
    } else if (selectedTrackIndices.size === 1 && selectedTrackIndices.has(index)) {
      selectedTrackIndices.clear();
      selectionAnchorIndex = -1;
    } else {
      selectedTrackIndices.clear();
      selectedTrackIndices.add(index);
      selectionAnchorIndex = index;
    }
    for (const [idx, rec] of localRowsByIndex) {
      const selected = selectedTrackIndices.has(idx);
      rec.row.classList.toggle('is-selected', selected);
      rec.row.setAttribute('aria-selected', String(selected));
    }
    syncBatchActionBar();
  }
  function buildLocalTrackRow(entry, index) {
    const track = entry.track;
    const row = node('div', `track-row${track.valid === false || track.supported === false ? ' invalid' : ''}`);
    row.dataset.trackIndex = String(index);
    const selected = selectedTrackIndices.has(index);
    row.classList.toggle('is-selected', selected);
    row.setAttribute('aria-selected', String(selected));
    const titleCell = node('div', 'track-title-cell'), artWrap = node('span', 'track-art-wrap'), art = node('div', 'track-cover'), copy = node('div', 'track-cell track-title-copy');
    if (canPlaylistDragReorder()) {
      row.draggable = true;
      row.classList.add('is-draggable');
      const dragHandle = node('span', 'track-drag-handle');
      dragHandle.setAttribute('aria-hidden', 'true');
      dragHandle.append(icon('grip'));
      titleCell.append(dragHandle);
    }
    const reference = coverReference([track.id]);
    cover(art, reference.resolve() || coverUrl(track), 'music', reference);
    const coverPlay = node('span', 'track-cover-play');
    coverPlay.setAttribute('aria-hidden', 'true');
    coverPlay.append(icon('play'));
    artWrap.append(art, coverPlay);
    const play = titled(node('button', 'track-play track-name', clean(track.title, '未知标题')), clean(track.title, '未知标题'));
    play.type = 'button';
    const playable = localCanPlayTarget() && track.valid !== false && track.supported !== false;
    play.disabled = !playable;
    copy.append(play, node('span', 'track-mobile-artist', clean(track.artist, '')));
    const preInfo = extensions.drawer?.summarizePreEmphasis?.(track);
    if (preInfo) {
      const preNote = titled(node('span', `track-pre-note is-${preInfo.tone}`, preInfo.compactLabel), `${preInfo.label} · ${preInfo.sourcesText} · ${preInfo.note}`);
      preNote.dataset.preEmphasisStatus = preInfo.tone;
      copy.append(preNote);
    }
    if (track.valid === false || track.supported === false) copy.append(node('span', 'track-state', track.valid === false ? '文件不可用' : '不支持播放'));
    titleCell.append(artWrap, copy);
    row.append(titleCell);
    appendTrackMetadata(row, track);
    const actions = node('div', 'row-actions');
    let actionButtons = [];
    if (extensions.features?.openTrackMenu) {
      const menu = titled(node('button', 'row-action'), '曲目操作');
      menu.type = 'button';
      menu.append(icon('more'));
      menu.setAttribute('aria-label', `曲目操作：${clean(track.title, '未知标题')}`);
      actions.append(menu);
      actionButtons = [menu];
    } else if (extensions.features?.trackActions) {
      extensions.features.trackActions(actions, track, entry.originalIndex, localTrackListState?.entries || [], state.detail);
      actionButtons = Array.from(actions.children).filter(element => element.tagName === 'BUTTON');
    }
    row.append(actions);
    return {
      index,
      row,
      id: track.id,
      coverPlay,
      play,
      actions,
      rovingKey: localTrackRovingKey(entry),
      controls: [play, ...actionButtons]
    };
  }
  function buildTrackTableHeader() {
    const header = node('div', 'track-table-header');
    header.setAttribute('role', 'row');
    const makeSortBtn = (label, sortKey, extraClass = '') => {
      const btn = node('button', `track-th-btn${state.sort === sortKey ? ' is-sorted' : ''}${extraClass ? ` ${extraClass}` : ''}`, label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        const next = state.sort === sortKey ? 'order' : sortKey;
        state.sort = next;
        $('sortSelect').value = next;
        clearTrackSelection();
        syncSortControl();
        render({scrollTop: 0});
      });
      return btn;
    };
    header.append(
      makeSortBtn('标题', 'title'),
      makeSortBtn('艺术家', 'artist', 'th-artist'),
      makeSortBtn('专辑', 'album', 'th-album'),
      makeSortBtn('时长', 'duration', 'track-th-right'),
      node('span', '', '')
    );
    return header;
  }
  function trackList(entries, parent) {
    const trackIds = entries.map(item => item.track.id);
    localTrackOrder = trackIds;
    localPlaybackOrderMatch = null;
    localTrackListState = {entries, trackIds, detail: state.detail};
    localTrackIndexById.clear();
    localTrackCountById.clear();
    for (let i = 0; i < trackIds.length; i++) {
      const id = trackIds[i];
      if (!localTrackIndexById.has(id)) localTrackIndexById.set(id, i);
      localTrackCountById.set(id, (localTrackCountById.get(id) || 0) + 1);
    }
    parent.append(buildTrackTableHeader());
    if (entries.length <= VIRTUAL_TRACK_THRESHOLD) {
      const batch = [];
      const showDiscs = state.detail?.type === 'album' && state.sort === 'order' &&
        new Set(entries.map(e => Number(e.track.discNumber) || 1)).size > 1;
      let lastDisc = null, lastWorkKey = '';
      for (let index = 0; index < entries.length; index++) {
        if (showDiscs) {
          const disc = Number(entries[index].track.discNumber) || 1;
          if (disc !== lastDisc) { lastDisc = disc; batch.push(node('div', 'disc-divider', `Disc ${disc}`)); }
        }
        const workHeader = state.detail?.type === 'album' && state.sort === 'order' ? extensions.features?.createWorkHeader?.(entries, index, lastWorkKey) : null;
        if (workHeader) { lastWorkKey = workHeader.key; if (workHeader.node) batch.push(workHeader.node); }
        const rec = buildLocalTrackRow(entries[index], index);
        registerLocalRow(index, rec);
        batch.push(rec.row);
        localRovingItems.push({key: rec.rovingKey, controls: rec.controls});
      }
      appendBatch(parent, batch);
      paintLocalCurrent();
      return;
    }

    const wrap = node('div', 'virtual-track-list');
    const topSpacer = node('div', 'virtual-spacer virtual-spacer-top');
    const windowEl = node('div', 'virtual-track-window');
    const bottomSpacer = node('div', 'virtual-spacer virtual-spacer-bottom');
    topSpacer.setAttribute('aria-hidden', 'true');
    bottomSpacer.setAttribute('aria-hidden', 'true');
    wrap.append(topSpacer, windowEl, bottomSpacer);
    parent.append(wrap);

    const mounted = new Map(), mountedHeaders = new Map();
    const workLayout = state.detail?.type === 'album' && state.sort === 'order' ? (extensions.features?.createVirtualWorkLayout?.(entries) || null) : null;
    const vstate = {
      rowHeight: VIRTUAL_ROW_ESTIMATE,
      measuredRowHeight: false,
      cachedOffsetTop: 0,
      start: 0,
      end: 0,
      scrollFrame: null,
      disposed: false
    };

    const measureListOffsetTop = () => {
      const contentEl = $('content');
      if (!contentEl) return 0;
      const contentRect = contentEl.getBoundingClientRect?.();
      const wrapRect = wrap.getBoundingClientRect?.();
      if (!contentRect || !wrapRect) return vstate.cachedOffsetTop;
      const scrollTop = Math.max(0, Number(contentEl.scrollTop) || 0);
      if (scrollTop === 0 || wrapRect.top !== contentRect.top || wrapRect.height >= entries.length * 20) {
        vstate.cachedOffsetTop = Math.max(0, scrollTop + wrapRect.top - contentRect.top - (contentEl.clientTop || 0));
      }
      return vstate.cachedOffsetTop;
    };

    const computeRange = (forceFocusIndex = -1) => {
      const contentEl = $('content');
      const viewportHeight = contentEl && !contentEl.hidden ? Math.max(0, Number(contentEl.clientHeight) || 0) : 0;
      if (viewportHeight <= 0) {
        const winSize = Math.min(entries.length, VIRTUAL_HEADLESS_WINDOW);
        if (forceFocusIndex >= winSize) {
          const start = Math.max(0, Math.min(entries.length - winSize, forceFocusIndex - Math.floor(winSize / 2)));
          return [start, Math.min(entries.length, start + winSize)];
        }
        return [0, winSize];
      }
      const listOffset = measureListOffsetTop();
      const scrollTop = Math.max(0, Number(contentEl.scrollTop) || 0);
      const rowH = vstate.rowHeight;
      const relTop = Math.max(0, scrollTop - listOffset);
      const relBottom = Math.max(0, scrollTop + viewportHeight - listOffset);
      const [visibleStart, visibleEnd] = workLayout ? workLayout.rangeFor(relTop, relBottom, rowH) : [Math.floor(relTop / rowH), Math.ceil(relBottom / rowH)];
      let start = Math.max(0, visibleStart - VIRTUAL_OVERSCAN);
      let end = Math.min(entries.length, Math.max(visibleStart + 1, visibleEnd) + VIRTUAL_OVERSCAN);
      if (forceFocusIndex >= 0 && forceFocusIndex < entries.length && (forceFocusIndex < start || forceFocusIndex >= end)) {
        const span = Math.max(1, end - start);
        start = Math.max(0, Math.min(entries.length - span, forceFocusIndex - Math.floor(span / 2)));
        end = Math.min(entries.length, start + span);
        if (forceFocusIndex < start) start = forceFocusIndex;
        if (forceFocusIndex >= end) end = Math.min(entries.length, forceFocusIndex + 1);
      }
      return [start, end];
    };

    const mountRowForWindow = (index, activeIndex) => {
      const rec = buildLocalTrackRow(entries[index], index);
      if (index === activeIndex) {
        if (currentLocalRow && currentLocalRow !== rec) {
          currentLocalRow.row.classList.remove('current');
          currentLocalRow.coverPlay.replaceChildren(icon('play'));
        }
        rec.row.classList.add('current');
        rec.coverPlay.replaceChildren(createEqualizerIcon());
        currentLocalRow = rec;
      }
      mounted.set(index, rec);
      registerLocalRow(index, rec);
      return rec;
    };

    const mountInto = (nodes, items, index, activeIndex) => {
      const rec = mountRowForWindow(index, activeIndex);
      const hdr = workLayout?.createHeader(index);
      if (hdr) { mountedHeaders.set(index, hdr); nodes.push(hdr); }
      nodes.push(rec.row);
      items.push({index, key: rec.rovingKey, controls: rec.controls});
    };

    const unmountRowForWindow = index => {
      const rec = mounted.get(index);
      if (!rec) return;
      mounted.delete(index);
      const hdr = mountedHeaders.get(index);
      if (hdr) { mountedHeaders.delete(index); hdr.remove(); }
      if (playlistDragState?.dropRow === rec.row) {
        rec.row.classList.remove('drop-before', 'drop-after');
        playlistDragState.dropRow = null;
        playlistDragState.targetIndex = -1;
        playlistDragState.dropAfter = false;
      }
      releaseCovers(rec.row);
      unregisterLocalRow(index, rec);
      if (currentLocalRow === rec) currentLocalRow = null;
      if (rec.row.parentElement === windowEl) rec.row.remove();
    };

    const updateSpacers = (start, end) => {
      const [topPx, bottomPx] = workLayout ? workLayout.spacerHeights(start, end, vstate.rowHeight) : [Math.max(0, start * vstate.rowHeight), Math.max(0, (entries.length - end) * vstate.rowHeight)];
      topSpacer.style.height = `${topPx}px`;
      bottomSpacer.style.height = `${bottomPx}px`;
    };

    const measureRowHeightIfNeeded = () => {
      if (!vstate.measuredRowHeight) {
        const rectH = mounted.values().next().value?.row?.getBoundingClientRect?.().height;
        if (Number.isFinite(rectH) && rectH > 0) { vstate.rowHeight = rectH; vstate.measuredRowHeight = true; }
      }
      if (workLayout) workLayout.measureHeaders(mountedHeaders);
    };

    const applyWindow = (nextStart, nextEnd) => {
      const prevStart = vstate.start, prevEnd = vstate.end;
      if (prevStart === nextStart && prevEnd === nextEnd && mounted.size === nextEnd - nextStart) {
        measureRowHeightIfNeeded();
        updateSpacers(nextStart, nextEnd);
        return;
      }
      const activeIndex = localCurrentIndex();
      const unmountedIndices = [], newlyMountedItems = [];
      if (prevEnd <= nextStart || nextEnd <= prevStart || (prevStart === 0 && prevEnd === 0)) {
        for (const index of [...mounted.keys()]) { unmountRowForWindow(index); unmountedIndices.push(index); }
        windowEl.replaceChildren();
        const batch = [];
        for (let i = nextStart; i < nextEnd; i++) mountInto(batch, newlyMountedItems, i, activeIndex);
        appendBatch(windowEl, batch);
      } else {
        for (let i = prevStart; i < nextStart; i++) if (mounted.has(i)) { unmountRowForWindow(i); unmountedIndices.push(i); }
        for (let i = nextEnd; i < prevEnd; i++) if (mounted.has(i)) { unmountRowForWindow(i); unmountedIndices.push(i); }
        if (nextStart < prevStart) {
          const prependNodes = [];
          for (let i = nextStart; i < prevStart; i++) mountInto(prependNodes, newlyMountedItems, i, activeIndex);
          if (prependNodes.length) {
            if (typeof document.createDocumentFragment === 'function') {
              const frag = document.createDocumentFragment();
              frag.append(...prependNodes);
              windowEl.insertBefore(frag, windowEl.firstChild);
            } else {
              for (let k = prependNodes.length - 1; k >= 0; k--) windowEl.insertBefore(prependNodes[k], windowEl.firstChild);
            }
          }
        }
        if (nextEnd > prevEnd) {
          const appendNodes = [];
          for (let i = prevEnd; i < nextEnd; i++) mountInto(appendNodes, newlyMountedItems, i, activeIndex);
          appendBatch(windowEl, appendNodes);
        }
      }

      vstate.start = nextStart;
      vstate.end = nextEnd;
      measureRowHeightIfNeeded();
      updateSpacers(nextStart, nextEnd);
      paintLocalCurrent();
      syncVirtualRoving($('viewContent'), unmountedIndices, newlyMountedItems);
    };

    const syncWindow = (forceFocusIndex = -1) => {
      if (vstate.disposed) return;
      const beforeRowHeight = vstate.rowHeight, beforeRev = workLayout?.layoutRevision ?? 0;
      const [nextStart, nextEnd] = computeRange(forceFocusIndex);
      applyWindow(nextStart, nextEnd);
      if (Math.abs(vstate.rowHeight - beforeRowHeight) > 0.5 || (workLayout?.layoutRevision ?? 0) !== beforeRev) {
        const [refinedStart, refinedEnd] = computeRange(forceFocusIndex);
        if (refinedStart !== vstate.start || refinedEnd !== vstate.end) applyWindow(refinedStart, refinedEnd);
      }
    };

    const cancelScrollFrame = () => {
      if (vstate.scrollFrame !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(vstate.scrollFrame);
      }
      vstate.scrollFrame = null;
    };

    const scheduleSync = () => {
      if (vstate.disposed || vstate.scrollFrame !== null) return;
      if (typeof window.requestAnimationFrame !== 'function') {
        syncWindow();
        return;
      }
      vstate.scrollFrame = window.requestAnimationFrame(() => {
        vstate.scrollFrame = null;
        if (!vstate.disposed) syncWindow();
      });
    };

    const ensureIndexMounted = index => {
      if (vstate.disposed || index < 0 || index >= entries.length) return null;
      const contentEl = $('content');
      const viewportHeight = contentEl && !contentEl.hidden ? Math.max(0, Number(contentEl.clientHeight) || 0) : 0;
      const alignScroll = wasMounted => {
        const listTop = measureListOffsetTop();
        const itemTop = listTop + (workLayout ? workLayout.rowTop(index, vstate.rowHeight) : index * vstate.rowHeight);
        const itemBottom = itemTop + vstate.rowHeight;
        const viewTop = Math.max(0, Number(contentEl.scrollTop) || 0);
        if (!wasMounted) contentEl.scrollTop = Math.max(0, itemTop - Math.max(0, (viewportHeight - vstate.rowHeight) * 0.42));
        else if (itemTop < viewTop) contentEl.scrollTop = Math.max(0, listTop + (workLayout ? workLayout.slotTop(index, vstate.rowHeight) : index * vstate.rowHeight));
        else if (itemBottom > viewTop + viewportHeight) contentEl.scrollTop = Math.max(0, itemBottom - viewportHeight);
      };
      const wasMounted = mounted.has(index), beforeRev = workLayout?.layoutRevision ?? 0;
      if (viewportHeight > 0) alignScroll(wasMounted);
      syncWindow(index);
      if (viewportHeight > 0 && (workLayout?.layoutRevision ?? 0) !== beforeRev) { alignScroll(wasMounted); syncWindow(index); }
      const rec = mounted.get(index);
      return rec ? {index, key: rec.rovingKey, controls: rec.controls} : null;
    };

    const destroy = () => {
      if (vstate.disposed) return;
      vstate.disposed = true;
      cancelScrollFrame();
      for (const rec of mounted.values()) {
        releaseCovers(rec.row);
        unregisterLocalRow(rec.index, rec);
        if (currentLocalRow === rec) currentLocalRow = null;
      }
      mounted.clear();
      mountedHeaders.clear();
    };

    const virtualAdapter = {
      total: entries.length,
      keyForIndex: i => (entries[i] ? localTrackRovingKey(entries[i]) : ''),
      hasEnabledControl: i => {
        const track = entries[i]?.track;
        if (!track) return false;
        const playable = localCanPlayTarget() && track.valid !== false && track.supported !== false;
        return playable || Boolean(extensions.features);
      },
      ensureIndexMounted
    };

    const getRovingItems = () => {
      const items = [];
      for (const [index, rec] of mounted) {
        items.push({index, key: rec.rovingKey, controls: rec.controls});
      }
      return items;
    };

    localVirtualList = {
      entries,
      trackIds,
      parent,
      wrap,
      topSpacer,
      windowEl,
      bottomSpacer,
      mounted,
      get rowHeight() { return vstate.rowHeight; },
      get start() { return vstate.start; },
      get end() { return vstate.end; },
      offsetForIndex: i => workLayout ? workLayout.rowTop(i, vstate.rowHeight) : i * vstate.rowHeight,
      measureListOffsetTop,
      syncWindow,
      ensureIndexMounted,
      scheduleSync,
      cancelScrollFrame,
      resetRowHeightMeasure() { vstate.measuredRowHeight = false; workLayout?.resetHeaderHeight?.(); },
      getRovingItems,
      virtualAdapter,
      destroy
    };
    syncWindow();
    localRovingItems = localVirtualList.getRovingItems();
    localRovingAdapter = virtualAdapter;
  }
  function renderChunkedGrid(groups, container, parentHost, buildItem) {
    const appendSlice = (start, end) => {
      const batch = [];
      for (let i = start; i < end; i++) {
        const built = buildItem(groups[i], i);
        batch.push(built.node);
        localRovingItems.push(built.roving);
      }
      appendBatch(container, batch);
    };
    if (groups.length <= GRID_CHUNK_SIZE || typeof window.requestAnimationFrame !== 'function') {
      appendSlice(0, groups.length);
      parentHost.append(container);
      return;
    }
    appendSlice(0, GRID_CHUNK_SIZE);
    parentHost.append(container);
    const token = ++trackListRenderToken, viewRoot = $('viewContent'), sectionLabel = $('sectionTitle').textContent;
    let cursor = GRID_CHUNK_SIZE;
    const step = () => {
      trackListRenderFrame = null;
      if (token !== trackListRenderToken || (container !== viewRoot && !viewRoot.contains(container))) return;
      const next = Math.min(groups.length, cursor + GRID_CHUNK_SIZE);
      appendSlice(cursor, next);
      cursor = next;
      if (cursor < groups.length) trackListRenderFrame = window.requestAnimationFrame(step);
      else configureRoving(viewRoot, localRovingItems, localRovingGrid, 'local', sectionLabel);
      if (pendingLocalScroll !== null) restoreLocalScroll(pendingLocalScroll);
    };
    trackListRenderFrame = window.requestAnimationFrame(step);
  }
  function render({scrollTop = pendingLocalScroll ?? $('content').scrollTop} = {}) {
    if (state.view === 'lab') { renderLocal(); return; }
    renderLocal();
    configureRoving($('viewContent'), localRovingItems, localRovingGrid, 'local', $('sectionTitle').textContent, localRovingAdapter);
    restoreLocalScroll(scrollTop);
    followBrowseTrack();
    announce($('localResultStatus'), `${$('sectionTitle').textContent}，${$('itemCount').textContent}`);
  }
  function renderLocal() {
    if (state.view === 'lab') {
      $('content').hidden = true;
      if (!extensions.hifiLab?.isMounted?.()) extensions.hifiLab?.mount?.();
      return;
    }
    normalizedQuery = state.query.trim().toLocaleLowerCase();
    const keepDrag = Boolean(
      playlistDragState &&
      state.detail?.type === 'playlist' &&
      playlistDragState.playlistId === state.detail.id
    );
    clearLocalTrackState({preserveDrag: keepDrag}); paintLibraryStatus();
    const [eyebrow, title, description, section] = labels[state.view];
    $('createPlaylist').hidden = state.view !== 'playlists' || !!state.detail;
    $('pageEyebrow').textContent = eyebrow; $('pageTitle').textContent = title;
    $('pageDescription').textContent = description; $('breadcrumbCurrent').textContent = title;
    const currentList = state.detail?.type === 'playlist' ? playlists().find(item => item.id === state.detail.id) : null;
    if (state.detail?.type === 'playlist' && !currentList) state.detail = null;
    const detailTitle = currentList ? clean(currentList.name, '未命名播放列表') : state.detail?.title;
    const inQuality = Boolean(!state.detail && state.qualityView);
    $('content')?.classList.toggle('is-gallery', state.view === 'albums' && !state.detail && !inQuality);
    $('content')?.classList.toggle('is-detail', !!state.detail || inQuality);
    $('content')?.classList.toggle('is-library-empty', state.ready && tracks().length === 0);
    $('content')?.classList.toggle('is-searching', Boolean(state.query.trim()));
    $('content')?.classList.toggle('is-filtered', state.facet !== 'all');
    syncFacetControls();
    $('sectionTitle').textContent = inQuality ? '成色筛查' : (detailTitle || section);
    $('sectionTitle').title = inQuality ? '成色筛查' : (detailTitle || section);
    $('sectionHint').textContent = inQuality ? '只读检视 · 不触发扫描' : (state.detail?.subtitle || '');
    $('sortControl').hidden = inQuality || (!state.detail && state.view !== 'library');
    syncSortControl();
    syncLocateButtons();
    const content = $('viewContent'); clearElementContent(content, [], {preserveDrag: keepDrag});
    if (!state.ready) { $('itemCount').textContent = ''; content.append(empty('正在准备音乐库', '请稍候。')); return; }
    const filtered = state.detail || inQuality || state.view === 'playlists'
      ? null
      : (normalizedQuery || state.facet !== 'all' ? tracks().filter(t => matches(t) && trackFormat.matchesFacet(t, state.facet)) : tracks());
    if (inQuality) {
      const qv = state.qualityView;
      $('itemCount').textContent = qv.loading ? '读取中…' : `${qv.items.length} 张`;
      extensions.features?.renderQualityView?.(content, qv, {
        onBack: backFromQuality,
        onFilter: key => { void loadQualityView(key, qv.sort || 'default'); },
        onSort: nextSort => { void loadQualityView(qv.filter || 'issues', nextSort); },
        onOpenAlbum: detail => openDetail(detail),
        onRegisterRoving: item => localRovingItems.push(item)
      });
      return;
    }
    if (state.detail) {
      const entries = sorted(detailEntries().filter(entry => matches(entry.track)));
      content.append(button('返回', 'back-button', backFromDetail, 'back'));
      const layout = node('div', `detail-layout detail-${state.detail.type}`);
      const hero = node('div', 'collection-detail'), art = node('div', 'detail-cover'), copy = node('div', 'detail-copy'), songs = node('div', 'detail-tracks');
      const reference = coverReference(entries.map(entry => entry.track.id).filter(Boolean), 'large');
      cover(art, reference.resolve(), state.detail.type === 'artist' ? 'artist' : state.detail.type === 'playlist' ? 'playlist' : 'album', reference);
      const totalSec = entries.reduce((sum, e) => sum + (Number(e.track.duration) || 0), 0);
      const years = [...new Set(entries.map(e => Number(e.track.year)).filter(y => y > 1900 && y < 2200))];
      copy.append(node('h2', '', detailTitle || title), node('p', '', [state.detail.subtitle, years.length === 1 ? String(years[0]) : '', `${entries.length} 首曲目`, totalSec > 0 ? time(totalSec) : ''].filter(Boolean).join(' · ')));
      const detailTracks = entries.map(entry => entry.track);
      if (state.detail.type === 'album') extensions.features?.appendAlbumDetailMeta?.(copy, detailTracks);
      const firstPlayable = entries.findIndex(entry => entry.track.id && entry.track.valid !== false && entry.track.supported !== false);
      const detailRef = state.detail;
      const detailHeading = detailTitle || title;
      const playAll = button('播放', 'button primary detail-play', () => {
        const payload = buildPlayableSelection(entries, firstPlayable);
        if (payload) playRequest(hero, payload);
      }, 'play');
      playAll.disabled = !localCanPlayTarget() || firstPlayable < 0;
      const moreBtn = titled(button('', 'button subtle detail-more', () => {
        extensions.features?.openCollectionMenu?.({
          title: detailHeading,
          tracks: detailTracks,
          detail: detailRef,
          canPlay: localCanPlayTarget(),
          anchor: moreBtn,
          onPlay: () => {
            if (!playAll.disabled && firstPlayable >= 0) {
              const payload = buildPlayableSelection(entries, firstPlayable);
              if (payload) playRequest(hero, payload);
            }
          }
        });
      }, 'more'), '更多操作');
      moreBtn.setAttribute('aria-label', '更多操作');
      const detailActions = node('div', 'detail-actions');
      detailActions.append(playAll, moreBtn);
      copy.append(detailActions);
      hero.append(art, copy); layout.append(hero, songs); content.append(layout);
      $('itemCount').textContent = `${entries.length} 首`;
      if (entries.length) trackList(entries, songs);
      else songs.append(empty(state.query ? '无匹配曲目' : '暂无曲目', ''));
      return;
    }
    if (state.view === 'library') {
      const entries = sorted(filtered.map((track, originalIndex) => ({track, originalIndex})));
      $('itemCount').textContent = `${entries.length} 首`;
      if (entries.length) trackList(entries, content);
      else content.append(empty(state.query ? '无匹配曲目' : '暂无曲目', ''));
      return;
    }
    if (state.view === 'albums') {
      const groups = cachedGroups('albums', filtered);
      $('itemCount').textContent = `${groups.length} 张`;
      if (!groups.length) { content.append(empty(state.query ? '无匹配专辑' : '暂无专辑', '', 'album')); return; }
      const grid = node('div', 'grid album-grid');
      localRovingGrid = grid;
      const canPlay = localCanPlayTarget();
      renderChunkedGrid(groups, grid, content, ([key, group]) => {
        const name = clean(group[0].album, clean(group[0].editionShortLabel, '未知专辑')), artist = clean(group[0].albumArtist || group[0].artist, '未知艺术家');
        const ordered = [...group].sort((a, b) => (Number(a.discNumber) || 0) - (Number(b.discNumber) || 0) || (Number(a.trackNumber) || 0) - (Number(b.trackNumber) || 0));
        const firstPlayable = ordered.findIndex(track => track.valid !== false && track.supported !== false);
        const card = node('div', 'tile-card');
        const tile = titled(node('button', 'tile'), `${name} · ${artist}`), art = node('div', 'tile-cover');
        const reference = coverReference(group.map(track => track.id), 'large');
        tile.type = 'button'; cover(art, reference.resolve(), 'album', reference);
        tile.setAttribute('aria-label', `查看专辑 ${name} · ${artist}`);
        const rankBadge = {dsd: 3, hires: 2, cue: 1};
        let bestBadge = null;
        for (const tr of ordered) {
          const sp = formatTrackSpec(tr);
          if (rankBadge[sp.kind] && (!bestBadge || rankBadge[sp.kind] > rankBadge[bestBadge.kind])) bestBadge = sp;
        }
        const caption = node('span', 'tile-caption'), meta = node('span', 'tile-meta');
        caption.append(node('span', 'tile-title', name), node('span', 'tile-subtitle', artist));
        if (bestBadge) {
          const badgeEl = node('span', `tile-format-badge is-${bestBadge.kind}`, bestBadge.kind === 'hires' ? 'Hi-Res' : bestBadge.kind === 'dsd' ? bestBadge.label : 'CUE');
          badgeEl.setAttribute('aria-hidden', 'true');
          caption.append(badgeEl);
        }
        meta.append(node('span', 'tile-count', `${group.length} 首`), icon('chevron'));
        tile.append(art, caption, meta);
        localNodeMeta.set(tile, {kind: 'detail', detail: {type: 'album', key, title: name, subtitle: artist}});
        const quickMore = titled(node('button', 'tile-quick-more'), '更多操作');
        quickMore.type = 'button';
        quickMore.setAttribute('aria-label', `更多专辑操作：${name}`);
        quickMore.append(icon('more'));
        localNodeMeta.set(quickMore, {kind: 'album-menu', name, ordered, card, firstPlayable});
        localNodeMeta.set(card, {kind: 'album-card', name, ordered, card, firstPlayable});
        const quickPlay = titled(node('button', 'tile-quick-play'), `播放专辑 ${name}`);
        quickPlay.type = 'button';
        quickPlay.setAttribute('aria-label', `播放专辑 ${name}`);
        quickPlay.disabled = !canPlay || firstPlayable < 0;
        quickPlay.append(icon('play'));
        if (!quickPlay.disabled) localNodeMeta.set(quickPlay, {kind: 'album-play', card, ordered, firstPlayable});
        card.append(tile, quickMore, quickPlay);
        return {node: card, roving: {key: `album:${key}`, controls: [tile, quickMore, quickPlay]}};
      });
      return;
    }
    if (state.view === 'artists') {
      const groups = cachedGroups('artists', filtered);
      $('itemCount').textContent = `${groups.length} 位`;
      if (!groups.length) { content.append(empty(state.query ? '无匹配艺术家' : '暂无艺术家', '', 'artist')); return; }
      const artistGrid = node('div', 'artist-grid');
      localRovingGrid = artistGrid;
      renderChunkedGrid(groups, artistGrid, content, ([key, group]) => {
        const name = clean(key, '未知艺术家'), row = node('div', 'list-row'), open = titled(node('button', 'list-open'), name), art = node('span', 'list-icon'), copy = node('span', 'list-copy');
        const reference = coverReference(group.map(track => track.id));
        open.type = 'button'; cover(art, reference.resolve(), 'artist', reference);
        copy.append(node('strong', '', name), node('small', '', `${group.length} 首曲目`));
        const chevron = icon('chevron'); chevron.setAttribute('class', 'icon list-chevron');
        open.append(art, copy, chevron);
        localNodeMeta.set(open, {kind: 'detail', detail: {type: 'artist', key, title: name, subtitle: `${group.length} 首曲目`}});
        row.append(open);
        return {node: row, roving: {key: `artist:${key}`, controls: [open]}};
      });
      return;
    }
    const q = state.query.trim().toLocaleLowerCase();
    const lists = playlists().filter(list => !q || String(list.name || '').toLocaleLowerCase().includes(q));
    $('itemCount').textContent = `${lists.length} 个`;
    if (!lists.length) { content.append(empty(q ? '无匹配列表' : '暂无列表', '', 'playlist')); return; }
    const listRows = [];
    for (const list of lists) {
      const ids = Array.isArray(list.trackIds) ? list.trackIds : [];
      const missingCount = Array.isArray(list.items) ? list.items.filter(item => item?.kind === 'missing').length : 0;
      const totalCount = Array.isArray(list.items) ? list.items.length : ids.length;
      const name = clean(list.name, '未命名播放列表'), row = node('div', 'list-row'), open = titled(node('button', 'list-open'), name), art = node('span', 'list-icon'), copy = node('span', 'list-copy');
      const reference = coverReference(ids);
      open.type = 'button'; cover(art, reference.resolve(), 'playlist', reference);
      const subParts = [`${totalCount} 首曲目`];
      if (missingCount > 0) subParts.push(`含 ${missingCount} 首失联`);
      if (list.source === 'foobar2000') subParts.push('导入的副本');
      copy.append(node('strong', '', name), node('small', '', subParts.join(' · ')));
      const chevron = icon('chevron'); chevron.setAttribute('class', 'icon list-chevron');
      open.append(art, copy, chevron);
      localNodeMeta.set(open, {kind: 'detail', detail: {type: 'playlist', id: list.id, title: name, subtitle: list.source === 'foobar2000' ? '导入的列表副本' : ''}});
      row.append(open);
      if (extensions.features?.openPlaylistMenu) {
        const menu = titled(node('button', 'row-action'), '列表操作');
        menu.type = 'button';
        menu.append(icon('more'));
        menu.setAttribute('aria-label', `列表操作：${name}`);
        localNodeMeta.set(menu, {kind: 'playlist-menu', listId: list.id});
        localNodeMeta.set(row, {kind: 'playlist-row', listId: list.id});
        row.append(menu);
      } else if (extensions.features?.playlistActions) {
        extensions.features.playlistActions(row, list);
      }
      listRows.push(row); localRovingItems.push({key: `playlist:${list.id}`, controls: [open, ...Array.from(row.children).filter(element => element.tagName === 'BUTTON' && element !== open)]});
    }
    appendBatch(content, listRows);
  }
  function applyLibrary(library) {
    if (library?.kind === 'bookmark') { extensions.features?.receiveBookmark?.(library); return; }
    if (library) libraryStore.receive(library);
  }
  function acceptLibrary(library, change) {
    state.library = library;
    if (!state.ready) return;
    if (change.full || change.statusChanged) paintLibraryStatus();
    extensions.glass?.libraryChanged?.(library, change);
    if (change.full || change.structural || change.playlistsChanged || change.foldersChanged) { if (state.immersive || state.browseSource !== 'local') state.viewDirty = true; else render(); }
    syncLocateButtons();
    refreshTrackCovers(change.coverTrackIds);
    if (extensions.features) extensions.features.libraryChanged(change);
    extensions.features?.flushPendingBookmark?.();
  }
  function applySettings(settings) {
    if (!settings) return;
    state.settings = settings;
    document.body.classList.toggle('reduced-motion', !!settings.appearance?.reducedMotion);
    extensions.glass?.settingsChanged(settings);
    if (extensions.features) extensions.features.settingsChanged(settings);
  }
  function volumeOwnerKey(player = state.player) { return `${player?.source || ''}:${player?.outputId || ''}:${player?.outputRevision ?? ''}`; }
  function updateControlAvailability() {
    const player = state.player, available = player.available === true;
    const hasBookmark = Boolean(!player.currentTrack && !player.currentTrackId && state.resumeBookmark && state.capabilities.persistUIState === true);
    for (const [id, label] of [['previous', '上一曲'], ['toggle', player.state === 'playing' ? '暂停' : '播放'], ['next', '下一曲']]) {
      const startsLocalPlayback = id !== 'toggle' || player.state !== 'playing';
      const blockedLocal = startsLocalPlayback && !localAvailable();
      const tip = blockedLocal ? state.sources.local?.message || '请先检查原音频设备与播放内核' : (id === 'toggle' && hasBookmark ? '从上次位置继续播放' : label);
      $(id).disabled = id === 'toggle' && hasBookmark ? !localAvailable() : (!available || blockedLocal);
      setTooltip($(id), tip); if (id === 'toggle') $(id).setAttribute('aria-label', tip);
    }
    $('seek').disabled = !available || !(Number(player.duration) > 0);
    $('waveSeek').classList.toggle('disabled', $('seek').disabled);
    if ($('seek').disabled) hideSeekReadout();
    $('volume').disabled = !available || !Number.isFinite(player.volume);
    syncVolumeReadout();
    const orders = Array.isArray(player.playbackOrders) ? player.playbackOrders : [];
    const orderReady = localAvailable();
    $('playbackOrder').disabled = !available || !orders.length || !orderReady;
    $('playbackOrder').title = !available || !orderReady ? '本地播放顺序控制尚不可用' :
      player.playbackOrder?.name ? `播放顺序：${player.playbackOrder.name}` : '播放顺序';
    syncOrderControl();
    syncBatchActionBar();
    extensions.glass?.controlsChanged();
  }
  function samePlaybackOrders(a, b) {
    if (a === b) return true;
    const listA = Array.isArray(a) ? a : [], listB = Array.isArray(b) ? b : [];
    if (listA.length !== listB.length) return false;
    for (let i = 0; i < listA.length; i++) {
      if (listA[i]?.id !== listB[i]?.id || listA[i]?.name !== listB[i]?.name) return false;
    }
    return true;
  }
  function updatePlayer(player, confirmedLocalOrder) {
    if (!player || typeof player !== 'object') return;
    const generation = player.generation, revision = player.revision;
    if (Number.isInteger(generation) && generation >= 0 && Number.isInteger(revision) && revision >= 0) {
      if (generation < seenPlayerGeneration || (generation === seenPlayerGeneration && revision < seenPlayerRevision)) {
        // The confirmation still proves row order while the same deck remains active.
        if (confirmedLocalOrder && state.player.source === 'local' && state.player.playbackList?.id === confirmedLocalOrder.id) {
          localPlaybackOrder = confirmedLocalOrder;
          if (paintLocalCurrent()) {
            requestBrowseLock('local', true);
            if (state.ready) followBrowseTrack();
          }
        }
        return;
      }
      if (generation > seenPlayerGeneration) { seenPlayerGeneration = generation; seenPlayerRevision = -1; }
      seenPlayerRevision = Math.max(seenPlayerRevision, revision);
    } else if (seenPlayerGeneration >= 0) return;
    const previous = state.player;
    if (previous.source !== player.source) clearVolumeWheelTimer();
    if (seekOwner && seekOwner !== playbackIdentity(player)) { seeking = false; seekOwner = null; seekCanceled = true; }
    if (volumeOwner && volumeOwner !== volumeOwnerKey(player)) { clearVolumeWheelTimer(); volumeEditing = false; volumeOwner = null; volumeCanceled = true; syncVolumeReadout(false); }
    if (player.source === 'local' || player.currentTrack || player.currentTrackId) { extensions.features?.suppressBookmark?.(true, state.resumeBookmark?.revision || 0); state.resumeBookmark = null; }
    const availabilityChanged = (previous.available === true) !== (player.available === true);
    const trackChanged = browseTrackKey(previous) !== browseTrackKey(player);
    state.player = player;
    if (trackChanged) {
      pendingBrowseLock = null;
      keyboardSeekTarget = null; keyboardSeekIdentity = null;
      if (keyboardSeekResetTimer !== null) { clearTimeout(keyboardSeekResetTimer); keyboardSeekResetTimer = null; }
    }
    if (confirmedLocalOrder) localPlaybackOrder = confirmedLocalOrder;
    if (trackChanged || confirmedLocalOrder) requestBrowseLock(player.source, true);
    const duration = Math.max(0, Number(player.duration) || 0), position = Math.max(0, Number(player.position) || 0);
    const metaChanged = !state.ready || trackChanged || Boolean(confirmedLocalOrder) || availabilityChanged ||
      previous.state !== player.state || previous.source !== player.source || previous.lastSource !== player.lastSource ||
      previous.readOnly !== player.readOnly || previous.controlsReady !== player.controlsReady ||
      previous.generation !== player.generation || previous.duration !== player.duration ||
      previous.volume !== player.volume || previous.error !== player.error ||
      previous.outputId !== player.outputId || previous.outputRevision !== player.outputRevision ||
      previous.volumeLimit !== player.volumeLimit || previous.volumeClamped !== player.volumeClamped ||
      previous.simulatedUIFixture !== player.simulatedUIFixture || previous.fixtureLabel !== player.fixtureLabel ||
      previous.playbackOrder?.id !== player.playbackOrder?.id || previous.playbackOrder?.name !== player.playbackOrder?.name ||
      !samePlaybackOrders(previous.playbackOrders, player.playbackOrders) ||
      previous.currentTrack?.title !== player.currentTrack?.title || previous.currentTrack?.artist !== player.currentTrack?.artist ||
      coverUrl(previous.currentTrack) !== coverUrl(player.currentTrack) ||
      previous.outputConnection?.status !== player.outputConnection?.status ||
      previous.outputConnection?.retryRequired !== player.outputConnection?.retryRequired ||
      previous.outputConnection?.selectionMatches !== player.outputConnection?.selectionMatches ||
      previous.stale !== player.stale || previous.controlUncertain !== player.controlUncertain ||
      JSON.stringify([previous.signalPath, previous.submittedSignalPath, previous.pcmProcessing, previous.pcmPolicy, previous.dsdTransport, previous.endLatch, previous.outputHealth, previous.abLoop]) !==
      JSON.stringify([player.signalPath, player.submittedSignalPath, player.pcmProcessing, player.pcmPolicy, player.dsdTransport, player.endLatch, player.outputHealth, player.abLoop]);
    if (!metaChanged) {
      if (!seeking) {
        const clamped = Math.min(position, duration);
        $('elapsed').textContent = time(clamped);
        $('seek').value = String(clamped);
        paintRange($('seek'));
        paintDuration(clamped, duration);
      }
      if (extensions.features) extensions.features.playerChanged(player, previous);
      return;
    }
    const available = player.available === true;
    renderConnection();
    const localTrack = libraryStore.getTrack(player.currentTrackId);
    const current = player.currentTrack || localTrack;
    const idle = !current;
    $('playerFooter').classList.toggle('is-idle', idle);
    $('nowTitle').textContent = current ? clean(current.title, '未知标题') : 'STILL';
    $('nowTitle').title = current ? clean(current.title, '未知标题') : '';
    $('nowTitle').disabled = idle;
    $('nowSource').textContent = player.source === 'local' ? '本地音乐' : '尚无播放来源';
    const fixture = player.simulatedUIFixture === true;
    $('nowFixture').hidden = !fixture;
    $('nowFixture').textContent = fixture ? clean(player.fixtureLabel, '测试歌词 / 非真实匹配') : '';
    $('playerFooter').classList.toggle('fixture-player', fixture);
    $('nowArtist').textContent = current ? clean(current.artist, '') : (available ? '' : '来源未连接');
    $('nowArtist').title = $('nowArtist').textContent;
    const miniArt = coverUrl(localTrack || current);
    if (lastCover !== miniArt || $('miniCover').dataset.coverUrl !== miniArt) lastCover = miniArt;
    cover($('miniCover'), lastCover, 'music', localTrack ? coverReference([localTrack.id]) : {});
    const playing = player.state === 'playing';
    $('toggleIcon').setAttribute('href', playing ? '#i-pause' : '#i-play');
    const toggleLabel = playing ? '暂停' : '播放';
    $('toggle').setAttribute('aria-label', toggleLabel); setTooltip($('toggle'), toggleLabel);
    $('seek').max = String(duration);
    if (!seeking) {
      const clamped = Math.min(position, duration);
      $('elapsed').textContent = time(clamped);
      $('seek').value = String(clamped);
      paintDuration(clamped, duration);
    } else {
      paintDuration(Number($('seek').value), duration);
    }
    if (!volumeEditing && Number.isFinite(player.volume)) $('volume').value = String(Math.max(0, Math.min(1, player.volume)));
    paintRange($('seek')); paintRange($('volume'));
    const orders = Array.isArray(player.playbackOrders) ? player.playbackOrders : [];
    if (!$('playbackOrder').dataset.signature || !samePlaybackOrders(previous.playbackOrders, orders)) {
      const orderSignature = JSON.stringify(orders);
      if ($('playbackOrder').dataset.signature !== orderSignature) {
        $('playbackOrder').replaceChildren();
        if (!orders.length) $('playbackOrder').append(node('option', '', '播放顺序'));
        for (const order of orders) { const option = node('option', '', clean(order.name, String(order.id))); option.value = String(order.id); $('playbackOrder').append(option); }
        $('playbackOrder').dataset.signature = orderSignature;
      }
    }
    if (player.playbackOrder?.id != null) $('playbackOrder').value = String(player.playbackOrder.id);
    updateControlAvailability();
    syncFooterAudioTooltip();
    syncLocateButtons();
    extensions.drawer?.syncFooterSignalPill?.();
    extensions.glass?.playerChanged(player);
    if (extensions.features) extensions.features.playerChanged(player, previous);
    if (trackChanged || confirmedLocalOrder) paintLocalCurrent();
    if (state.ready && availabilityChanged) {
      if (state.immersive) state.viewDirty = true;
      else render();
    }
    if (state.ready && (trackChanged || confirmedLocalOrder)) followBrowseTrack();
  }
  function applyImportResult(result) {
    if (!result) return;
    applyLibrary(result);
    const report = result.importReport;
    if (!report) return;
    const count = Number.isFinite(report.indexedCount) ? `已索引 ${report.indexedCount} 首。` : '音乐库已更新。';
    const warnings = Array.isArray(report.warnings) ? report.warnings.filter(Boolean) : [];
    if (report.backendPrepared === false && !warnings.length) warnings.push('播放准备未确认。请查看本地内核状态与导入诊断。');
    const playlist = report.playlist;
    if (playlist || warnings.length) {
      const body = node('div');
      body.append(node('p', 'dialog-note', count));
      if (playlist) {
        const name = `「${playlist.name}」`;
        const message = playlist.created ? `已创建播放列表${name}，共 ${playlist.trackCount} 首。` :
          playlist.addedTrackCount > 0 ? `播放列表${name}新增 ${playlist.addedTrackCount} 首。` : `已复用播放列表${name}。`;
        body.append(node('p', 'dialog-note', message));
      }
      body.append(...warnings.map(warning => node('p', 'dialog-note', warning)));
      if (playlist) body.append(button('打开播放列表', 'button primary', async () => {
        if (state.browseSource !== 'local') await selectSource('local');
        if (state.browseSource !== 'local') return;
        const list = playlists().find(item => item.id === playlist.id);
        if (!list) { notify('播放列表已不可用。'); return; }
        closeDialog();
        setView('playlists');
        openDetail({type: 'playlist', id: list.id, title: list.name, subtitle: ''});
      }));
      openDialog('导入结果', body);
    } else notify(count);
  }
  function importM3U8() {
    return extensions.features?.importM3U8?.() ?? Promise.resolve(null);
  }
  async function importMusic(kind) {
    if (libraryImportPending) return null;
    libraryImportPending = true;
    try {
      const result = await invoke('library:import', {kind});
      applyImportResult(result);
      return result;
    } finally { libraryImportPending = false; }
  }
  async function importDroppedMusic(files) {
    if (libraryImportPending) return null;
    if (!libraryWritable()) { notify('当前音乐库为只读状态。'); return null; }
    const list = Array.from(files || []);
    if (!list.length) return null;
    if (typeof window.still?.importDroppedFiles !== 'function') {
      notify('当前运行环境不支持拖放文件导入。', {tone: 'error'});
      return null;
    }
    libraryImportPending = true;
    try {
      let result = null;
      try { result = await window.still.importDroppedFiles(list); }
      catch (error) { notify(error?.message || '拖放导入失败，请稍后重试。', {tone: 'error'}); return null; }
      applyImportResult(result);
      return result;
    } finally { libraryImportPending = false; }
  }
  let dialogBackAction = null, dialogReturnFocus = null;
  function openDialog(title, content, options = {}) {
    const wasOpen = $('dialog').open;
    if (!wasOpen) {
      const saved = (typeof activeContextReturn !== 'undefined' && activeContextReturn) || document.activeElement || null;
      dialogReturnFocus = saved && saved !== document.body ? saved : null;
    }
    extensions.commandPalette?.close?.(false);
    popovers.closeAll(false);
    extensions.glass?.dialogChanging();
    extensions.features?.stashSettingsControls();
    dialogBackAction = typeof options?.onBack === 'function' ? options.onBack : null;
    const backButton = $('dialogBack');
    if (backButton) backButton.hidden = !dialogBackAction;
    $('dialogTitle').textContent = title;
    $('dialogAlert').hidden = true; $('dialogAlert').textContent = '';
    clearContent($('dialogBody'), ...(Array.isArray(content) ? content : [content]));
    if (!wasOpen) $('dialog').showModal();
    if (!wasOpen || document.activeElement === $('closeDialog') || !$('dialog').contains(document.activeElement)) {
      $('dialog').focus?.({preventScroll: true});
    }
  }
  function closeDialog() { dialogBackAction = null; popovers.closeAll(false); if ($('dialogBack')) $('dialogBack').hidden = true; if ($('dialog').open) $('dialog').close(); }
  $('dialogBack')?.addEventListener('click', () => {
    const action = dialogBackAction;
    dialogBackAction = null;
    if (action) void action();
  });
  $('dialog').addEventListener('cancel', event => {
    if (popovers.handleEscape()) event.preventDefault();
  });
  $('dialog').addEventListener('close', () => {
    dialogBackAction = null; popovers.closeAll(false); if ($('dialogBack')) $('dialogBack').hidden = true;
    if (!$('dialog').open) {
      extensions.features?.stashSettingsControls?.();
      clearContent($('dialogBody'));
      const restore = dialogReturnFocus;
      dialogReturnFocus = null;
      if (restore && restore.isConnected && typeof restore.focus === 'function') restore.focus({preventScroll: true});
    }
  });

  document.querySelectorAll('.nav-item[data-view]').forEach(item => item.addEventListener('click', () => setView(item.dataset.view, {persist: true})));
  $('retryLocal').addEventListener('click', async () => {
    if (state.sources.local?.capabilities?.retryBackend !== true || localRetryPending) return;
    localRetryPending = true; renderConnection();
    try { const result = await invoke('backend:retry'); if (result) applySourceStatus(result); }
    finally { localRetryPending = false; renderConnection(); }
  });
  $('search').addEventListener('input', () => { syncSearchClear(); scheduleSearch(); });
  $('search').addEventListener('compositionstart', () => { composingSearch = true; cancelSearch(); });
  $('search').addEventListener('compositionend', () => { composingSearch = false; syncSearchClear(); scheduleSearch(); });
  $('search').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !composingSearch) { event.preventDefault(); const changed = cancelSearch(true); if (state.browseSource === 'local' && !state.immersive) render(changed ? {scrollTop: 0} : undefined); }
    else if (event.key === 'Escape' && !composingSearch) {
      event.preventDefault();
      if ($('search').value) { $('search').value = ''; const changed = cancelSearch(true); if (state.browseSource === 'local' && !state.immersive) render(changed ? {scrollTop: 0} : undefined); }
      else $('search').blur?.();
    }
  });
  $('searchClear')?.addEventListener('click', () => {
    $('search').value = '';
    const changed = cancelSearch(true);
    if (state.browseSource === 'local' && !state.immersive) render(changed ? {scrollTop: 0} : undefined);
    $('search').focus();
  });
  let sortMenuOpen = false, sortMenuBuilt = false;
  function setSortMenuOpen(open, returnFocus = false) {
    const trigger = $('sortTrigger'), menu = $('sortMenu'), wrap = $('sortControl');
    if (!trigger || !menu || !wrap) return;
    const next = Boolean(open) && !wrap.hidden;
    if (next === sortMenuOpen) return;
    if (next) popovers.notifyOpened('sort');
    sortMenuOpen = next;
    menu.hidden = !next;
    trigger.setAttribute('aria-expanded', String(next));
    wrap.classList.toggle('open', next);
    if (next) {
      const items = Array.from(menu.children).filter(item => !item.disabled);
      (items.find(item => item.classList.contains('selected')) || items[0])?.focus({preventScroll: true});
    } else if (returnFocus) trigger.focus({preventScroll: true});
  }
  function syncSortControl() {
    const select = $('sortSelect'), label = $('sortTriggerLabel'), menu = $('sortMenu');
    if (!select || !label || !menu) return;
    const options = Array.from(select.children).filter(child => child.tagName === 'OPTION');
    if (!sortMenuBuilt && options.length) {
      sortMenuBuilt = true;
      menu.replaceChildren();
      for (const opt of options) {
        const value = opt.value || opt.getAttribute?.('value') || '';
        const text = opt.textContent;
        const item = node('button', 'sort-option');
        item.type = 'button';
        item.setAttribute('role', 'option');
        item.dataset.sortValue = value;
        item.append(node('span', 'sort-option-label', text), node('span', 'order-option-check'));
        item.addEventListener('click', () => {
          setSortMenuOpen(false, true);
          if (state.sort !== value) {
            state.sort = value;
            select.value = value;
            clearTrackSelection();
            syncSortControl();
            render({scrollTop: 0});
          }
        });
        menu.append(item);
      }
    }
    const activeValue = state.sort || select.value || 'order';
    const current = options.find(opt => (opt.value || opt.getAttribute?.('value') || '') === activeValue) || options[0];
    if (current) label.textContent = current.textContent;
    for (const item of menu.children) {
      const selected = item.dataset.sortValue === activeValue;
      item.classList.toggle('selected', selected);
      item.setAttribute('aria-selected', String(selected));
    }
    if (sortMenuOpen && $('sortControl')?.hidden) setSortMenuOpen(false);
  }
  $('sortTrigger')?.addEventListener('click', () => { setSortMenuOpen(!sortMenuOpen); });
  $('sortTrigger')?.addEventListener('keydown', event => {
    if (event.key === 'Escape' && sortMenuOpen) { event.preventDefault(); event.stopPropagation?.(); setSortMenuOpen(false, true); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!sortMenuOpen) setSortMenuOpen(true);
    }
  });
  popover.wireMenuKeyboard($('sortMenu'), {
    onClose: returnFocus => setSortMenuOpen(false, returnFocus),
    onTab: () => { $('sortTrigger')?.focus({preventScroll: true}); setSortMenuOpen(false); }
  }, listenerOptions);
  $('sortSelect').addEventListener('change', event => { if (state.sort === event.target.value) return; state.sort = event.target.value; clearTrackSelection(); syncSortControl(); render({scrollTop: 0}); });
  syncSortControl();
  $('importFiles').addEventListener('click', () => importMusic('files'));
  $('importFolder').addEventListener('click', () => importMusic('folder'));
  $('topImportButton')?.addEventListener('click', event => {
    const writable = libraryWritable();
    openContextMenu({
      title: '导入与曲库',
      anchor: event.currentTarget,
      actions: [
        {label: '导入文件夹…', icon: 'folder', disabled: !writable, run: () => importMusic('folder')},
        {label: '导入音频文件…', icon: 'plus', disabled: !writable, run: () => importMusic('files')},
        {label: '导入 M3U8 播单…', icon: 'playlist', disabled: !writable, run: () => importM3U8()},
        ...(libraryStore.snapshot().roots?.length ? [{label: '迁移曲库目录…', icon: 'folder', disabled: !writable, run: () => extensions.features?.openRelocateDialog?.()}] : []),
        {label: '刷新音乐库', icon: 'refresh', dividerBefore: true, disabled: !writable, run: () => refreshLibrary()}
      ]
    });
  }, listenerOptions);
  $('facetBar')?.addEventListener('click', event => {
    const pill = event.target?.closest?.('.facet-pill');
    if (!pill || !pill.dataset.facet || state.facet === pill.dataset.facet) return;
    state.facet = pill.dataset.facet;
    clearTrackSelection();
    render({scrollTop: 0});
  }, listenerOptions);
  let dragDepth = 0;
  const setDropOverlay = show => { const el = $('dropOverlay'); if (el) el.hidden = !show; };
  window.addEventListener('dragenter', event => {
    if (!event.dataTransfer?.types?.includes?.('Files')) return;
    event.preventDefault();
    dragDepth++;
    setDropOverlay(true);
  }, listenerOptions);
  window.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types?.includes?.('Files')) return;
    event.preventDefault();
  }, listenerOptions);
  window.addEventListener('dragleave', () => {
    if (dragDepth > 0 && --dragDepth === 0) setDropOverlay(false);
  }, listenerOptions);
  window.addEventListener('blur', () => {
    if (dragDepth > 0) { dragDepth = 0; setDropOverlay(false); }
  }, listenerOptions);
  window.addEventListener('drop', event => {
    if (!event.dataTransfer?.types?.includes?.('Files')) return;
    event.preventDefault();
    dragDepth = 0;
    setDropOverlay(false);
    if (!libraryWritable()) { notify('当前音乐库为只读状态。'); return; }
    const dropped = Array.from(event.dataTransfer?.files || []);
    if (!dropped.length) return;
    void importDroppedMusic(dropped);
  }, listenerOptions);
  async function refreshLibrary() {
    if (libraryRefreshPending) return null;
    libraryRefreshPending = true;
    try {
      const result = await invoke('library:refresh');
      if (result) applyLibrary(result);
      extensions.glass?.retryArtwork();
      return result;
    } finally { libraryRefreshPending = false; }
  }
  $('closeDialog').addEventListener('click', closeDialog);
  async function commandTransport(id) {
    if (id === 'toggle' && !state.player.currentTrack && !state.player.currentTrackId && state.resumeBookmark) return extensions.features?.resumeFromBookmark?.() ?? null;
    const channel = {previous: 'player:previous', toggle: 'player:toggle', next: 'player:next'}[id];
    if (!channel || $(id).disabled) return null;
    if (id === 'previous' || id === 'next') { lastTrackDirection = id === 'previous' ? -1 : 1; lastTrackDirectionAt = Date.now(); }
    transportPending++;
    try {
      const res = await tryInvoke(channel);
      if (res.ok && res.value) { updatePlayer(res.value); return res.value; }
      if (!res.ok && res.code === 'PCM_SEEK_REOPEN_REQUIRED' && res.recoveryOptions?.length) extensions.features?.handlePausedFilterRecovery?.(res);
      return null;
    } finally { transportPending--; }
  }
  function consumeTrackDirection() { const d = lastTrackDirection && Date.now() - lastTrackDirectionAt < 4000 ? lastTrackDirection : 0; lastTrackDirection = 0; lastTrackDirectionAt = 0; return d; }
  for (const id of ['previous', 'toggle', 'next']) $(id).addEventListener('click', () => commandTransport(id));
  function playbackIdentity(player = state.player) { return JSON.stringify([browseTrackKey(player), player.generation]); }
  async function seekPlayer(position, {source, playbackOccurrence} = state.player) {
    const res = await tryInvoke('player:seek', {position, ...(source === 'local' && typeof playbackOccurrence === 'string' ? {source, playbackOccurrence} : {})});
    if (res.ok) return res.value;
    if (res.code === 'PCM_SEEK_REOPEN_REQUIRED' && res.recoveryOptions?.length) extensions.features?.handlePausedFilterRecovery?.(res);
    return null;
  }
  function paintDuration(elapsedSec, durationSec) {
    const el = $('duration');
    if (!el) return;
    const d = Math.max(0, Number(durationSec) || 0);
    const e = Math.max(0, Math.min(Number(elapsedSec) || 0, d));
    el.textContent = showRemainingTime && d > 0 ? `-${time(Math.max(0, d - e))}` : time(d);
    el.setAttribute('aria-pressed', String(showRemainingTime));
    const label = showRemainingTime ? '剩余时间（点击切换总时长）' : '总时长（点击切换剩余时间）';
    setTooltip(el, label);
    el.setAttribute('aria-label', label);
  }
  const durationBtn = $('duration');
  if (durationBtn) {
    durationBtn.addEventListener('pointerdown', () => { durationBtn._stillPointerDown = true; }, listenerOptions);
    durationBtn.addEventListener('pointercancel', () => { durationBtn._stillPointerDown = false; }, listenerOptions);
    durationBtn.addEventListener('blur', () => { durationBtn._stillPointerDown = false; }, listenerOptions);
    durationBtn.addEventListener('keydown', () => { durationBtn._stillPointerDown = false; }, listenerOptions);
    durationBtn.addEventListener('click', event => {
      showRemainingTime = !showRemainingTime;
      const max = Math.max(0, Number($('seek')?.max) || Number(state.player.duration) || 0);
      const current = Number($('seek')?.value);
      const elapsed = Number.isFinite(current) ? current : (Number(state.player.position) || 0);
      paintDuration(elapsed, max);
      releasePointerButtonFocus(durationBtn, event, state.immersive ? $('immersive') : $('content'));
    }, listenerOptions);
  }
  function syncFooterAudioTooltip() {}
  $('footerQueueButton')?.addEventListener('click', () => {
    if (extensions.drawer) extensions.drawer.toggle('queue', {trigger: $('footerQueueButton')});
    else extensions.features?.showQueue?.();
  }, listenerOptions);
  function syncLocateButtons() {
    const localBtn = $('locatePlayingButton');
    if (localBtn) {
      localBtn.hidden = !(state.ready && state.player.source === 'local' && state.player.currentTrackId && libraryStore.getTrack(state.player.currentTrackId));
    }
  }
  $('locatePlayingButton')?.addEventListener('click', () => {
    if (state.browseSource !== 'local') setBrowseSource('local');
    let needsRender = false;
    if (state.facet !== 'all') { state.facet = 'all'; syncFacetControls(); needsRender = true; }
    if (state.query) {
      $('search').value = '';
      if (cancelSearch(true)) needsRender = true;
    }
    if (needsRender && state.view !== 'lab') render({scrollTop: 0});
    if (!localTrackListState || localCurrentIndex() < 0) {
      setView('library');
    }
    requestBrowseLock('local', true);
    followBrowseTrack();
  }, listenerOptions);
  const toastEl = $('toast');
  if (toastEl) {
    toastEl.addEventListener('pointerenter', () => {
      if (toastEl.hidden || !currentToast || toastPaused) return;
      toastPaused = true;
      toastRemainingMs = Math.max(0, toastDeadline - Date.now());
      clearTimeout(toastTimer);
      toastTimer = null;
    }, listenerOptions);
    toastEl.addEventListener('pointerleave', () => {
      if (toastEl.hidden || !currentToast || !toastPaused) return;
      toastPaused = false;
      scheduleToastDismiss(Math.max(0, toastRemainingMs));
    }, listenerOptions);
    toastEl.addEventListener('click', () => {
      if (toastEl.hidden) return;
      toastPaused = false;
      advanceToastQueue();
    }, listenerOptions);
  }
  function showSeekReadout(fraction, seconds) {
    const wave = $('waveSeek'), readout = $('seekReadout');
    if (!wave || !readout || $('seek').disabled) return;
    const pct = Math.max(0, Math.min(1, fraction)) * 100;
    wave.style.setProperty('--seek-hover', `${pct}%`);
    readout.textContent = time(seconds);
    wave.classList.add('is-previewing');
  }
  function hideSeekReadout() { $('waveSeek')?.classList.remove('is-previewing'); }
  function cancelSeekPreview() {
    if (seeking || seekOwner) seekCanceled = true;
    seeking = false; seekOwner = null; hideSeekReadout();
    const duration = Math.max(0, Number(state.player.duration) || 0);
    const clamped = Math.max(0, Math.min(Number(state.player.position) || 0, duration));
    $('seek').value = String(clamped);
    $('elapsed').textContent = time(clamped);
    paintDuration(clamped, duration);
    paintRange($('seek'));
  }
  const beginSeek = () => { seekOwner = playbackIdentity(); seekCanceled = false; };
  $('seek').addEventListener('pointerdown', beginSeek);
  $('seek').addEventListener('keydown', event => { if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) beginSeek(); });
  $('seek').addEventListener('input', event => {
    if (seekCanceled) { cancelSeekPreview(); return; }
    if (!seekOwner) seekOwner = playbackIdentity();
    seeking = true;
    const value = Number(event.target.value), max = Number(event.target.max) || 0;
    $('elapsed').textContent = time(value);
    paintDuration(value, max);
    paintRange(event.target);
    if (max > 0) showSeekReadout(value / max, value);
  });
  $('seek').addEventListener('change', async event => {
    const canceled = seekCanceled || (seekOwner && seekOwner !== playbackIdentity()); seeking = false; seekOwner = null; seekCanceled = false;
    hideSeekReadout();
    if ($('seek').disabled || canceled) { updatePlayer(state.player); return; }
    const result = await seekPlayer(Number(event.target.value)); if (result) updatePlayer(result); else updatePlayer(state.player);
  });
  function cancelSeekHoverFrame() {
    if (seekHoverFrame !== null && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(seekHoverFrame);
    }
    seekHoverFrame = null;
    pendingSeekHoverX = null;
  }
  function applySeekHover(clientX) {
    const seek = $('seek');
    if (!seek || seek.disabled || !Number.isFinite(clientX)) return;
    const rect = cachedSeekRect || (cachedSeekRect = seek.getBoundingClientRect());
    if (!(rect?.width > 0)) return;
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const seconds = fraction * Number(seek.max);
    seek.title = time(seconds);
    showSeekReadout(fraction, seconds);
  }
  $('seek').addEventListener('pointercancel', () => { cancelSeekPreview(); updatePlayer(state.player); });
  $('seek').addEventListener('blur', () => { if (!seeking) hideSeekReadout(); });
  $('seek').addEventListener('pointerenter', () => { cachedSeekRect = $('seek').getBoundingClientRect(); }, listenerOptions);
  $('seek').addEventListener('pointermove', event => {
    const seek = $('seek');
    if (seek.disabled || !Number.isFinite(event.clientX)) return;
    pendingSeekHoverX = event.clientX;
    if (typeof window.requestAnimationFrame === 'function') {
      if (seekHoverFrame === null) {
        seekHoverFrame = window.requestAnimationFrame(() => {
          seekHoverFrame = null;
          const x = pendingSeekHoverX;
          pendingSeekHoverX = null;
          if (x !== null) applySeekHover(x);
        });
      }
    } else {
      const x = pendingSeekHoverX;
      pendingSeekHoverX = null;
      if (x !== null) applySeekHover(x);
    }
  }, listenerOptions);
  $('seek').addEventListener('pointerleave', () => { cachedSeekRect = null; cancelSeekHoverFrame(); $('seek').title = time(Number($('seek').value)); if (!seeking) hideSeekReadout(); }, listenerOptions);
  let volumeReadoutTimer = null, lastAudibleVolume = 0.72;
  function syncVolumeReadout(dragging) {
    const input = $('volume'), control = $('volumeControl'), readout = $('volumeReadout'), muteButton = $('volumeMute'), volumeIcon = $('volumeIcon');
    if (!input) return;
    const value = Math.max(0, Math.min(1, Number(input.value) || 0));
    if (value > 0.01) lastAudibleVolume = value;
    const muted = value <= 0.001;
    const percent = Math.round(value * 100);
    input.setAttribute('aria-valuetext', `${percent}%`);
    if (readout) readout.textContent = `${percent}%`;
    if (!input.disabled) input.title = `音量 ${percent}%`;
    if (muteButton) {
      muteButton.disabled = input.disabled;
      muteButton.setAttribute('aria-pressed', String(muted));
      muteButton.setAttribute('aria-label', muted ? '恢复音量' : '静音');
      setTooltip(muteButton, input.disabled ? input.title : (muted ? '恢复音量' : '静音'));
      muteButton.classList.toggle('is-muted', !input.disabled && muted);
    }
    if (volumeIcon) volumeIcon.setAttribute('href', muted ? '#i-volume-mute' : '#i-volume');
    if (!control) return;
    if (input.disabled) {
      if (volumeReadoutTimer) { clearTimeout(volumeReadoutTimer); volumeReadoutTimer = null; }
      control.classList.remove('is-dragging');
    } else if (typeof dragging === 'boolean') {
      if (volumeReadoutTimer) { clearTimeout(volumeReadoutTimer); volumeReadoutTimer = null; }
      control.classList.toggle('is-dragging', dragging);
    }
  }
  function clearVolumeWheelTimer() {
    if (volumeWheelTimer !== null) {
      clearTimeout(volumeWheelTimer);
      volumeWheelTimer = null;
    }
  }
  async function commitVolume(value) {
    const rev = state.player.outputRevision;
    const result = await invoke('player:volume', Number.isSafeInteger(rev) ? {volume: value, outputRevision: rev} : {volume: value});
    updatePlayer(result || state.player);
    const lim = Number(result?.volumeLimit ?? state.player.volumeLimit);
    if (result && Number.isFinite(lim) && lim < 1 && (result.volumeClamped === true || value > lim + 0.001)) extensions.features?.flashVolumeLimit?.(lim);
    return result;
  }
  function commitNudgedVolume(next, ownerAtWheel) { if (!$('volume')?.disabled && volumeOwnerKey() === ownerAtWheel) void commitVolume(next); }
  function nudgeVolume(delta, {debounce = true} = {}) {
    const input = $('volume');
    if (!input || input.disabled) return;
    const next = Math.round(Math.max(0, Math.min(1, (Number(input.value) || 0) + delta)) * 100) / 100, ownerAtWheel = volumeOwnerKey();
    input.value = String(next); paintRange(input); syncVolumeReadout(true);
    if (volumeReadoutTimer) clearTimeout(volumeReadoutTimer);
    volumeReadoutTimer = setTimeout(() => { volumeReadoutTimer = null; syncVolumeReadout(false); }, 900);
    clearVolumeWheelTimer();
    if (!debounce) { commitNudgedVolume(next, ownerAtWheel); return; }
    volumeWheelTimer = setTimeout(() => { volumeWheelTimer = null; commitNudgedVolume(next, ownerAtWheel); }, 80);
  }
  $('volumeControl')?.addEventListener('wheel', event => {
    const input = $('volume');
    if (!input || input.disabled || !event.deltaY) return;
    event.preventDefault();
    nudgeVolume(event.deltaY < 0 ? 0.05 : -0.05, {debounce: true});
  }, lifecycleController ? {passive: false, signal: lifecycleController.signal} : {passive: false});
  $('volumeMute')?.addEventListener('click', async () => {
    const input = $('volume');
    if (!input || input.disabled) return;
    clearVolumeWheelTimer();
    const current = Math.max(0, Math.min(1, Number(input.value) || 0));
    const target = current <= 0.001 ? Math.max(0.1, Math.min(1, lastAudibleVolume || 0.72)) : 0;
    if (current > 0.01) lastAudibleVolume = current;
    input.value = String(target); paintRange(input); syncVolumeReadout(false);
    await commitVolume(target);
  });
  const beginVolume = () => { clearVolumeWheelTimer(); volumeOwner = volumeOwnerKey(); volumeCanceled = false; if (!$('volume').disabled) syncVolumeReadout(true); };
  const endVolumeReadout = () => { syncVolumeReadout(false); };
  $('volume').addEventListener('pointerdown', beginVolume);
  $('volume').addEventListener('pointerup', endVolumeReadout);
  $('volume').addEventListener('blur', endVolumeReadout);
  $('volume').addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) return;
    beginVolume();
    if (!$('volume').disabled) {
      if (volumeReadoutTimer) clearTimeout(volumeReadoutTimer);
      volumeReadoutTimer = setTimeout(() => { volumeReadoutTimer = null; syncVolumeReadout(false); }, 900);
    }
  });
  $('volume').addEventListener('input', event => { clearVolumeWheelTimer(); if (volumeCanceled) { updatePlayer(state.player); return; } if (!volumeOwner) volumeOwner = volumeOwnerKey(); volumeEditing = true; paintRange(event.target); syncVolumeReadout(true); });
  $('volume').addEventListener('change', async event => { clearVolumeWheelTimer(); const canceled = volumeCanceled || (volumeOwner && volumeOwner !== volumeOwnerKey()); volumeEditing = false; volumeOwner = null; volumeCanceled = false; syncVolumeReadout(false); if ($('volume').disabled || canceled) { updatePlayer(state.player); return; } await commitVolume(Number(event.target.value)); });
  $('volume').addEventListener('pointercancel', () => { clearVolumeWheelTimer(); volumeEditing = false; volumeOwner = null; volumeCanceled = true; syncVolumeReadout(false); updatePlayer(state.player); });
  let orderOwner = null, orderMenuOpen = false, orderMenuSignature = '';
  const orderOwnerKey = () => JSON.stringify([state.player.source || state.player.lastSource || 'local', state.player.generation, $('playbackOrder').dataset.signature]);
  function orderVisual(name = '') {
    const text = String(name || '').trim().toLowerCase();
    if (/随机|shuffle|random/.test(text)) return {icon: 'order-shuffle', active: true};
    if (/单曲|重复[^a-z0-9]*(?:音轨|单曲)|repeat\s*\(?\s*(?:track|one|1)\s*\)?|repeat[-_\s]?1|loop\s*\(?\s*(?:one|track|1)\s*\)?|\bone\b/.test(text)) return {icon: 'order-repeat-one', active: true};
    if (/重复|循环|repeat|loop/.test(text)) return {icon: 'order-repeat', active: true};
    return {icon: 'order-default', active: false};
  }
  function setOrderMenuOpen(open, returnFocus = false) {
    const trigger = $('orderTrigger'), menu = $('orderMenu'), wrap = $('playbackOrderWrap');
    if (!trigger || !menu || !wrap) return;
    const next = Boolean(open) && !trigger.disabled && Array.isArray(state.player.playbackOrders) && state.player.playbackOrders.length > 0;
    if (next === orderMenuOpen) return;
    if (next) popovers.notifyOpened('order');
    orderMenuOpen = next;
    menu.hidden = !next;
    trigger.setAttribute('aria-expanded', String(next));
    wrap.classList.toggle('open', next);
    if (next) {
      orderOwner = orderOwnerKey();
      const items = Array.from(menu.children).filter(item => item.classList?.contains('order-option') && !item.disabled);
      (items.find(item => item.classList.contains('selected')) || items[0])?.focus({preventScroll: true});
    } else {
      orderOwner = null;
      if (returnFocus) trigger.focus({preventScroll: true});
    }
  }
  async function commitPlaybackOrder(rawId, ownerAtOpen) {
    const stale = ownerAtOpen !== null && ownerAtOpen !== orderOwnerKey();
    const player = state.player;
    const orders = Array.isArray(player.playbackOrders) ? player.playbackOrders : [];
    const matched = orders.find(order => order.id === rawId) || (rawId != null ? orders.find(order => String(order.id) === String(rawId)) : null);
    if ($('playbackOrder').disabled || stale || !matched) { updatePlayer(player); return; }
    const payload = {id: matched.id};
    if (Number.isSafeInteger(player.generation) && player.generation >= 0) Object.assign(payload, {source: player.source || player.lastSource || 'local', generation: player.generation});
    const result = await invoke('player:order', payload); if (result) updatePlayer(result); else updatePlayer(state.player);
  }
  function syncOrderControl() {
    const select = $('playbackOrder'), trigger = $('orderTrigger'), iconUse = $('orderIcon'), menu = $('orderMenu');
    if (!trigger || !iconUse || !menu) return;
    const orders = Array.isArray(state.player.playbackOrders) ? state.player.playbackOrders : [];
    const activeId = state.player.playbackOrder?.id != null ? String(state.player.playbackOrder.id) : '';
    const activeOrder = activeId ? (orders.find(order => String(order.id) === activeId) || state.player.playbackOrder) : null;
    const visual = orderVisual(activeOrder?.name);
    trigger.disabled = select.disabled;
    setTooltip(trigger, select.title);
    trigger.setAttribute('aria-label', select.title || '播放顺序');
    iconUse.setAttribute('href', `#i-${visual.icon}`);
    trigger.classList.toggle('is-active', !trigger.disabled && visual.active);
    const signature = select.dataset.signature || '';
    if (orderMenuSignature !== signature) {
      orderMenuSignature = signature;
      menu.replaceChildren();
      for (const order of orders) {
        const label = clean(order.name, String(order.id)), itemVisual = orderVisual(label);
        const option = node('button', 'order-option');
        option.type = 'button';
        option.setAttribute('role', 'option');
        option.dataset.orderId = String(order.id);
        option.append(icon(itemVisual.icon), node('span', 'order-option-label', label), node('span', 'order-option-check'));
        option.addEventListener('click', () => {
          const ownerAtOpen = orderOwner;
          setOrderMenuOpen(false, true);
          void commitPlaybackOrder(order.id, ownerAtOpen);
        });
        menu.append(option);
      }
    }
    for (const option of menu.children) {
      if (!option.dataset?.orderId) continue;
      const selected = activeId !== '' && option.dataset.orderId === activeId;
      option.classList.toggle('selected', selected);
      option.setAttribute('aria-selected', String(selected));
    }
    extensions.features?.syncOrderLatchMenu?.(menu, trigger, () => setOrderMenuOpen(false, true));
    if (orderMenuOpen && (trigger.disabled || (orderOwner !== null && orderOwner !== orderOwnerKey()))) setOrderMenuOpen(false);
  }
  $('orderTrigger')?.addEventListener('click', () => {
    setOrderMenuOpen(!orderMenuOpen);
  });
  $('orderTrigger')?.addEventListener('keydown', event => {
    if (event.key === 'Escape' && orderMenuOpen) { event.preventDefault(); event.stopPropagation?.(); setOrderMenuOpen(false, true); return; }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !$('orderTrigger').disabled) {
      event.preventDefault();
      if (!orderMenuOpen) setOrderMenuOpen(true);
      const items = Array.from($('orderMenu').children).filter(item => item.classList?.contains('order-option') && !item.disabled);
      const selected = items.find(item => item.classList.contains('selected')) || items[event.key === 'ArrowUp' ? items.length - 1 : 0];
      selected?.focus();
    }
  });
  popover.wireMenuKeyboard($('orderMenu'), {
    itemSelector: '.order-option',
    onClose: returnFocus => setOrderMenuOpen(false, returnFocus),
    onTab: () => { $('orderTrigger')?.focus({preventScroll: true}); setOrderMenuOpen(false); }
  }, listenerOptions);
  function wireTrackPlayDelegation(container) {
    if (!container) return () => {};
    const onPointerDown = event => {
      const playBtn = event.target?.closest?.('.track-play');
      if (playBtn && !playBtn.disabled) playBtn._stillPointerDown = true;
    };
    const onPointerCancel = event => {
      const playBtn = event.target?.closest?.('.track-play');
      if (playBtn) playBtn._stillPointerDown = false;
    };
    const onBlur = event => {
      const playBtn = event.target?.closest?.('.track-play');
      if (playBtn) playBtn._stillPointerDown = false;
    };
    const onKeyDown = event => {
      const playBtn = event.target?.closest?.('.track-play');
      if (playBtn) playBtn._stillPointerDown = false;
    };
    container.addEventListener('pointerdown', onPointerDown, listenerOptions);
    container.addEventListener('pointercancel', onPointerCancel, listenerOptions);
    container.addEventListener('blur', onBlur, captureListenerOptions);
    container.addEventListener('keydown', onKeyDown, listenerOptions);
    return () => {
      container.removeEventListener('pointerdown', onPointerDown, listenerOptions);
      container.removeEventListener('pointercancel', onPointerCancel, listenerOptions);
      container.removeEventListener('blur', onBlur, captureListenerOptions);
      container.removeEventListener('keydown', onKeyDown, listenerOptions);
    };
  }
  function wireBrowseDelegation() {
    const localHost = $('viewContent');
    if (localHost) {
      wireTrackPlayDelegation(localHost);
      localHost.addEventListener('click', event => {
        const trackRow = event.target?.closest?.('.track-row');
        const hasSelectionMod = Boolean(event.ctrlKey || event.metaKey || event.shiftKey);
        const actionBtn = event.target?.closest?.('.row-action');
        if (trackRow && hasSelectionMod && !actionBtn && !event.target?.closest?.('.track-drag-handle')) {
          const index = Number(trackRow.dataset.trackIndex);
          const playBtn = event.target?.closest?.('.track-play');
          if (localTrackListState && Number.isInteger(index) && index >= 0 && index < localTrackListState.entries.length) {
            event.preventDefault?.();
            applyTrackSelectionClick(index, event);
          }
          if (playBtn) releasePointerButtonFocus(playBtn, event, $('content'));
          return;
        }
        const playBtn = event.target?.closest?.('.track-play');
        if (playBtn) {
          const row = playBtn.closest?.('.track-row');
          const index = row ? Number(row.dataset.trackIndex) : -1;
          const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
          if (!playBtn.disabled && entry) {
            const payload = buildPlayableSelection(localTrackListState.entries, index);
            if (payload) playRequest(row, payload);
          }
          releasePointerButtonFocus(playBtn, event, $('content'));
          return;
        }
        const artWrap = event.target?.closest?.('.track-art-wrap');
        if (artWrap) {
          const row = artWrap.closest?.('.track-row');
          const index = row ? Number(row.dataset.trackIndex) : -1;
          const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
          const rowRecord = Number.isInteger(index) && index >= 0 ? localRowsByIndex.get(index) : null;
          if (entry && rowRecord && !rowRecord.play.disabled) {
            const payload = buildPlayableSelection(localTrackListState.entries, index);
            if (payload) playRequest(row, payload);
          }
          return;
        }
        const quickPlay = event.target?.closest?.('.tile-quick-play');
        if (quickPlay) {
          const meta = localNodeMeta.get(quickPlay);
          if (meta?.kind === 'album-play' && !quickPlay.disabled) {
            event.stopPropagation?.();
            playRequest(meta.card, {source: 'local', trackId: meta.ordered[meta.firstPlayable].id, trackIds: meta.ordered.map(track => track.id), startIndex: meta.firstPlayable});
          }
          return;
        }
        const quickMore = event.target?.closest?.('.tile-quick-more');
        if (quickMore) {
          if (quickMore.disabled) return;
          const meta = localNodeMeta.get(quickMore);
          if (meta?.kind === 'album-menu') {
            event.stopPropagation?.();
            openAlbumCollectionMenu(meta, quickMore);
          }
          return;
        }
        if (actionBtn) {
          if (actionBtn.disabled) return;
          const row = actionBtn.closest?.('.track-row');
          if (row) {
            const index = Number(row.dataset.trackIndex);
            const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
            if (entry && extensions.features?.openTrackMenu) {
              extensions.features.openTrackMenu(entry.track, entry.originalIndex, localTrackListState.detail ?? state.detail, actionBtn);
            }
            return;
          }
          const meta = localNodeMeta.get(actionBtn);
          if (meta?.kind === 'playlist-menu' && extensions.features?.openPlaylistMenu) {
            extensions.features.openPlaylistMenu(meta.listId, actionBtn);
          }
          return;
        }
        const detailBtn = event.target?.closest?.('.tile, .list-open');
        if (detailBtn) {
          const meta = localNodeMeta.get(detailBtn);
          if (meta?.kind === 'detail') openDetail(meta.detail);
          return;
        }
        if (trackRow && !event.target?.closest?.('.track-play, .track-art-wrap, .row-action, .track-drag-handle, button, a, input')) {
          const index = Number(trackRow.dataset.trackIndex);
          if (localTrackListState && Number.isInteger(index) && index >= 0 && index < localTrackListState.entries.length) {
            applyTrackSelectionClick(index, event);
          }
        }
      }, listenerOptions);
      localHost.addEventListener('dblclick', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.target?.closest?.('.track-drag-handle')) return;
        const row = event.target?.closest?.('.track-row');
        if (!row) return;
        const index = Number(row.dataset.trackIndex);
        const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
        const rowRecord = Number.isInteger(index) && index >= 0 ? localRowsByIndex.get(index) : null;
        if (entry && rowRecord && !rowRecord.play.disabled && !rowRecord.actions.contains(event.target) && event.target !== rowRecord.play) {
          const payload = buildPlayableSelection(localTrackListState.entries, index);
          if (payload) playRequest(row, payload);
        }
      }, listenerOptions);
      localHost.addEventListener('contextmenu', event => {
        if (event.target?.closest?.('input, textarea, select')) return;
        const row = event.target?.closest?.('.track-row');
        if (row) {
          const index = Number(row.dataset.trackIndex);
          const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
          if (entry) {
            if (selectedTrackIndices.size > 1 && selectedTrackIndices.has(index) && extensions.features?.openMultiTrackMenu) {
              event.preventDefault();
              extensions.features.openMultiTrackMenu(getSelectedTracks(), {anchor: event, onDone: () => clearTrackSelection()});
              return;
            }
            if (extensions.features?.openTrackMenu) {
              event.preventDefault();
              extensions.features.openTrackMenu(entry.track, entry.originalIndex, localTrackListState.detail ?? state.detail, event);
            }
          }
          return;
        }
        const card = event.target?.closest?.('.tile-card');
        const cardMeta = card ? localNodeMeta.get(card) : null;
        if (cardMeta?.kind === 'album-card' && extensions.features?.openCollectionMenu) {
          event.preventDefault();
          openAlbumCollectionMenu(cardMeta, event);
          return;
        }
        const listRow = event.target?.closest?.('.list-row');
        const meta = listRow ? localNodeMeta.get(listRow) : null;
        if (meta?.kind === 'playlist-row' && extensions.features?.openPlaylistMenu) {
          event.preventDefault();
          extensions.features.openPlaylistMenu(meta.listId, event);
        }
      }, listenerOptions);
      localHost.addEventListener('dragstart', event => {
        if (!canPlaylistDragReorder() || event.target?.closest?.('input, textarea, select')) return;
        const row = event.target?.closest?.('.track-row[data-track-index]');
        if (!row) return;
        const index = Number(row.dataset.trackIndex);
        const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
        if (!entry) return;
        cleanupPlaylistDrag();
        const playlistId = state.detail.id;
        const originalOrder = [...(getPlaylistTrackOrder(playlistId) || [])];
        const onDragEnd = () => { cleanupPlaylistDrag(); };
        row.addEventListener('dragend', onDragEnd, {once: true});
        playlistDragState = {
          playlistId,
          fromIndex: entry.originalIndex,
          originalOrder,
          sourceRow: row,
          dragOriginRow: row,
          sourceRowListener: onDragEnd,
          dropRow: null,
          targetIndex: -1,
          dropAfter: false,
          stale: false
        };
        row.classList.add('is-dragging');
        event.dataTransfer?.setData?.('text/plain', String(entry.originalIndex));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      }, listenerOptions);
      localHost.addEventListener('dragover', event => {
        if (!playlistDragState) return;
        const row = event.target?.closest?.('.track-row[data-track-index]');
        if (!row) return;
        const index = Number(row.dataset.trackIndex);
        const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
        if (!entry) return;
        if (entry.originalIndex === playlistDragState.fromIndex) {
          if (playlistDragState.dropRow) {
            playlistDragState.dropRow.classList.remove('drop-before', 'drop-after');
            playlistDragState.dropRow = null;
          }
          playlistDragState.targetIndex = -1;
          playlistDragState.dropAfter = false;
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        const rect = row.getBoundingClientRect?.();
        const dropAfter = Boolean(rect && rect.height > 0 && Number.isFinite(event.clientY) && event.clientY > rect.top + rect.height / 2);
        if (playlistDragState.dropRow && playlistDragState.dropRow !== row) {
          playlistDragState.dropRow.classList.remove('drop-before', 'drop-after');
        }
        playlistDragState.dropRow = row;
        playlistDragState.targetIndex = entry.originalIndex;
        playlistDragState.dropAfter = dropAfter;
        row.classList.toggle('drop-before', !dropAfter);
        row.classList.toggle('drop-after', dropAfter);
      }, listenerOptions);
      localHost.addEventListener('dragleave', event => {
        if (!playlistDragState?.dropRow) return;
        const row = event.target?.closest?.('.track-row[data-track-index]');
        if (!row || row !== playlistDragState.dropRow) return;
        const related = event.relatedTarget;
        if (related && row.contains?.(related)) return;
        row.classList.remove('drop-before', 'drop-after');
        playlistDragState.dropRow = null;
        playlistDragState.targetIndex = -1;
        playlistDragState.dropAfter = false;
      }, listenerOptions);
      localHost.addEventListener('drop', async event => {
        if (!playlistDragState) return;
        event.preventDefault();
        const drag = playlistDragState;
        let targetIndex = drag.targetIndex;
        let dropAfter = drag.dropAfter;
        if (targetIndex < 0) {
          const row = event.target?.closest?.('.track-row[data-track-index]');
          const index = row ? Number(row.dataset.trackIndex) : -1;
          const entry = localTrackListState && Number.isInteger(index) && index >= 0 ? localTrackListState.entries[index] : null;
          if (entry) {
            targetIndex = entry.originalIndex;
            const rect = row.getBoundingClientRect?.();
            dropAfter = Boolean(rect && rect.height > 0 && Number.isFinite(event.clientY) && event.clientY > rect.top + rect.height / 2);
          }
        }
        cleanupPlaylistDrag();
        const liveOrder = getPlaylistTrackOrder(drag.playlistId);
        if (isPlaylistDragStale(drag, liveOrder)) {
          notify('播放列表已改变，请重新排序。');
          return;
        }
        if (targetIndex < 0) return;
        if (!canPlaylistDragReorder() || state.detail?.id !== drag.playlistId || !liveOrder.length) return;
        const insertSlot = dropAfter ? targetIndex + 1 : targetIndex;
        const toIndex = Math.max(0, Math.min(liveOrder.length - 1, insertSlot > drag.fromIndex ? insertSlot - 1 : insertSlot));
        if (toIndex === drag.fromIndex) return;
        const result = await invoke('playlist:moveItem', {id: drag.playlistId, fromIndex: drag.fromIndex, toIndex});
        if (result) applyLibrary(result);
      }, listenerOptions);
      localHost.addEventListener('dragend', () => { cleanupPlaylistDrag(); }, listenerOptions);
    }
    $('content')?.addEventListener('scroll', () => {
      localVirtualList?.scheduleSync();
    }, passiveListenerOptions);
  }
  popovers.register('sort', {
    contains: target => Boolean($('sortControl')?.contains(target)),
    isOpen: () => sortMenuOpen,
    close: (returnFocus = false) => setSortMenuOpen(false, returnFocus),
    closeOnResize: false,
    closeOnScroll: false
  });
  popovers.register('order', {
    contains: target => Boolean($('playbackOrderWrap')?.contains(target)),
    isOpen: () => orderMenuOpen,
    close: (returnFocus = false) => setOrderMenuOpen(false, returnFocus),
    closeOnResize: false,
    closeOnScroll: false
  });
  popovers.register('glassSelect', {
    contains: target => Boolean(activeGlassPopover?.wrap?.contains(target)),
    isOpen: () => Boolean(activeGlassPopover),
    close: (returnFocus = false) => closeGlassPopover(returnFocus),
    closeOnResize: () => Boolean(activeGlassPopover?.menu?.classList?.contains('is-floating')),
    closeOnScroll: () => Boolean(activeGlassPopover?.menu?.classList?.contains('is-floating'))
  });
  popovers.register('contextMenu', {
    contains: target => Boolean(activeContextMenu?.menu?.contains(target)),
    isOpen: () => Boolean(activeContextMenu),
    close: (returnFocus = false) => closeContextMenu(returnFocus),
    closeOnResize: true,
    closeOnScroll: true
  });
  popovers.bindGlobalDismiss();
  wireBrowseDelegation();
  window.addEventListener('blur', () => { hideSeekReadout(); syncVolumeReadout(false); cleanupPlaylistDrag(); }, listenerOptions);
  window.addEventListener('resize', () => { cachedSeekRect = null; syncSlidingPills(); if (localVirtualList) { localVirtualList.resetRowHeightMeasure(); localVirtualList.scheduleSync(); } }, listenerOptions);
  document.fonts?.ready?.then?.(() => syncSlidingPills());
  function stepBackOverlay(allowDialogClose = false) {
    if (extensions.commandPalette?.handleEscape?.()) return true;
    if (allowDialogClose || !$('dialog')?.open) {
      if (activeContextMenu) { closeContextMenu(true); return true; }
      if (popovers.handleEscape()) return true;
      if (!$('dialog')?.open && extensions.drawer?.handleEscape?.()) return true;
    }
    return false;
  }
  function stepBackView() {
    if (state.immersive && extensions.features) { extensions.features.leaveImmersive(); return true; }
    if (state.qualityView) { backFromQuality(); return true; }
    if (state.view === 'lab') { if (!extensions.hifiLab?.isAbxLocked?.()) leaveLab(); return true; }
    if (state.detail) { backFromDetail(); return true; }
    return false;
  }
  document.addEventListener('mouseup', event => {
    if (event.button !== 3) return;
    if (stepBackOverlay(false)) { event.preventDefault(); return; }
    if (!$('dialog')?.open && stepBackView()) event.preventDefault();
  }, listenerOptions);
  $('playbackOrder').addEventListener('pointerdown', () => { orderOwner = orderOwnerKey(); });
  $('playbackOrder').addEventListener('keydown', event => { if (event.key === 'Escape') orderOwner = null; else orderOwner ??= orderOwnerKey(); });
  for (const event of ['blur', 'pointercancel']) $('playbackOrder').addEventListener(event, () => { orderOwner = null; });
  $('playbackOrder').addEventListener('change', async event => { const ownerAtOpen = orderOwner; orderOwner = null; await commitPlaybackOrder(event.target.value, ownerAtOpen); });
  document.addEventListener('keydown', event => {
    const editable = Boolean(event.target?.closest?.('input, textarea, select, [contenteditable="true"]'));
    if (event.key === 'Escape' && !event.defaultPrevented) {
      if (stepBackOverlay(true)) { event.preventDefault(); return; }
      if (!$('dialog')?.open && !editable && selectedTrackIndices.size > 0) { event.preventDefault(); clearTrackSelection(); return; }
      if (!$('dialog')?.open && !editable && stepBackView()) { event.preventDefault(); return; }
    }
    const inHiFiLab = state.view === 'lab' && !$('hifiLabView')?.hidden;
    const abxLocked = Boolean(inHiFiLab && extensions.hifiLab?.isAbxLocked?.());
    if (!event.defaultPrevented && !abxLocked && !$('dialog')?.open && !popovers.hasOpen() && !extensions.commandPalette?.isOpen?.() &&
        (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !editable) {
      event.preventDefault(); commandTransport(event.key === 'ArrowLeft' ? 'previous' : 'next'); return;
    }
    if (!event.defaultPrevented && !abxLocked && !$('dialog')?.open && !extensions.commandPalette?.isOpen?.() && ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f')) {
      event.preventDefault();
      if (state.immersive && extensions.features) extensions.features.leaveImmersive();
      const target = $('search');
      if (target && !target.disabled) { target.focus(); target.select?.(); }
      return;
    }
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.target?.closest?.('input, textarea, select, button, [contenteditable="true"]')) return;
    if ($('dialog')?.open || popovers.hasOpen() || extensions.commandPalette?.isOpen?.()) return;
    if (inHiFiLab || event.target?.closest?.('#hifiLabView')) return;
    if (event.key === '/') {
      event.preventDefault();
      if (state.immersive && extensions.features) extensions.features.leaveImmersive();
      const target = $('search');
      if (target && !target.disabled) { target.focus(); target.select?.(); }
      return;
    }
    if (event.key === 'm' || event.key === 'M') {
      if ($('volumeMute') && !$('volumeMute').disabled) {
        event.preventDefault();
        $('volumeMute').click();
      }
      return;
    }
    if (event.key === 'l' || event.key === 'L') {
      event.preventDefault();
      if (state.immersive) extensions.features?.leaveImmersive?.();
      else if (!$('nowTitle')?.disabled) extensions.features?.enterImmersive?.();
      return;
    }
    if (!inHiFiLab && extensions.features?.handleAbLoopKey?.(event)) return;
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.shiftKey) {
      let insideRoving = false;
      for (let node = event.target; node; node = node.parentElement) {
        if (rovingControllers.has(node)) { insideRoving = true; break; }
      }
      if (!insideRoving && !event.target?.closest?.('#content, #hifiLabView, #stillDrawer, #lyricsScroll, #cabinQueueBody, [role="menu"], [role="listbox"], .still-context-menu, .order-menu, .sort-menu, .still-select-menu') &&
          $('volume') && !$('volume').disabled) {
        event.preventDefault();
        nudgeVolume(event.key === 'ArrowUp' ? 0.05 : -0.05, {debounce: true});
      }
      return;
    }
    if (event.code === 'Space' && !$('toggle').disabled && !event.target?.closest?.('#lyricsScroll')) { event.preventDefault(); $('toggle').click(); }
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !$('seek').disabled) {
      event.preventDefault();
      const max = Number($('seek').max) || 0;
      const owner = playbackIdentity();
      const base = keyboardSeekTarget !== null && keyboardSeekIdentity === owner ? keyboardSeekTarget : Number($('seek').value);
      const position = Math.max(0, Math.min(max, base + (event.key === 'ArrowLeft' ? -5 : 5)));
      const seekId = ++keyboardSeekGeneration;
      keyboardSeekTarget = position; keyboardSeekIdentity = owner;
      clearTimeout(keyboardSeekResetTimer);
      keyboardSeekResetTimer = setTimeout(() => { keyboardSeekTarget = null; keyboardSeekIdentity = null; keyboardSeekResetTimer = null; }, 1200);
      $('elapsed').textContent = time(position);
      paintDuration(position, max);
      $('seek').value = String(position);
      paintRange($('seek'));
      seekPlayer(position).then(result => {
        if (seekId === keyboardSeekGeneration && owner === playbackIdentity()) {
          keyboardSeekTarget = null; keyboardSeekIdentity = null;
          clearTimeout(keyboardSeekResetTimer); keyboardSeekResetTimer = null;
        }
        if (result) updatePlayer(result);
      });
    }
  }, listenerOptions);
  function registerStillListener(channel, handler) {
    const unsub = window.still.on(channel, handler);
    if (typeof unsub === 'function') stillUnsubscribers.push(unsub);
  }
  async function start() {
    if (started) return; started = true;
    if (!window.still?.invoke || !window.still?.on) {
      state.ready = true; updatePlayer(state.player); render(); notify('无法连接应用服务。'); return;
    }
    registerStillListener('library', applyLibrary);
    registerStillListener('player', updatePlayer);
    registerStillListener('settings', applySettings);
    registerStillListener('source', applySourceStatus);
    registerStillListener('error', error => {
      if (error?.code === 'PCM_SEEK_REOPEN_REQUIRED' && Array.isArray(error.recoveryOptions) && error.recoveryOptions.length) extensions.features?.handlePausedFilterRecovery?.({code: error.code, error: error.message, recoveryOptions: error.recoveryOptions, holdGeneration: error.holdGeneration, generation: error.generation});
      else if (error?.channel === 'library:sync') notify(error.message);
    });
    const data = await invoke('app:bootstrap');
    if (data) {
      state.sources = data.sources || {}; state.capabilities = data.capabilities || {}; applyLibrary(data.library || state.library); state.resumeBookmark = data.resumeBookmark && typeof data.resumeBookmark === 'object' ? data.resumeBookmark : null; state.ready = true;
      const bootView = data.settings?.appearance?.localView; if (labels[bootView]) state.view = bootView === 'lab' ? 'albums' : bootView;
      document.querySelectorAll('.nav-item[data-view]').forEach(item => {
        const active = item.dataset.view === state.view; item.classList.toggle('active', active);
        if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
      });
      applySettings(data.settings || {}); extensions.features?.syncBookmarkBootstrap?.(data.library?.revision, state.resumeBookmark); updatePlayer(data.player);
      if (data.lyricsWarning) notify(data.lyricsWarning, {tone: 'error'});
      if (data.selectedSource === 'local') setBrowseSource('local');
    }
    else { state.ready = true; updatePlayer(state.player); }
    extensions.features?.flushPendingBookmark?.(); render(); paintBrowseSource(); syncSlidingPills();
  }
  function dispose() {
    lifecycleController?.abort();
    clearTimeout(toastTimer); toastTimer = null;
    clearTimeout(dialogAlertTimer); dialogAlertTimer = null;
    currentToast = null; toastQueue.length = 0; toastPaused = false; toastDeadline = 0; toastRemainingMs = 0;
    if ($('toast')) { $('toast').hidden = true; delete $('toast').dataset.tone; }
    if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
    if (volumeReadoutTimer !== null) { clearTimeout(volumeReadoutTimer); volumeReadoutTimer = null; }
    clearVolumeWheelTimer();
    if (keyboardSeekResetTimer !== null) { clearTimeout(keyboardSeekResetTimer); keyboardSeekResetTimer = null; }
    cancelSeekHoverFrame();
    cachedSeekRect = null;
    cancelPendingTrackList();
    clearLocalTrackState();
    const existingBar = batchActionBarState?.bar || $('batchActionBar');
    if (existingBar) { existingBar.hidden = true; existingBar.remove(); }
    batchActionBarState = null;
    popovers.dispose();
    for (const entry of scopedObservers) { entry.observer.disconnect(); entry.onDisconnect?.(); }
    scopedObservers.clear();
    for (const target of rovingRoots) { rovingControllers.get(target)?.abort?.abort(); rovingControllers.delete(target); }
    rovingRoots.clear();
    slidingPills.clear();
    while (stillUnsubscribers.length) { try { stillUnsubscribers.pop()(); } catch {} }
    libraryStore.dispose();
    covers.dispose(document.body);
  }
  attachSlidingPill($('localNavigation'), '.nav-item');
  const actions = Object.freeze({
    acceptAppearance(appearance) { if (!appearance || !/^#[0-9A-Fa-f]{6}$/.test(appearance.accentColor) || !['none', 'color'].includes(appearance.accentMode)) return false; state.settings = {...state.settings, appearance: {...state.settings.appearance, accentColor: appearance.accentColor.toUpperCase(), accentMode: appearance.accentMode}}; return true; },
    acceptMusicBrainzContact(contact) { if (typeof contact !== 'string' || contact.length > 200) return false; state.settings = {...state.settings, onlineCovers: {...state.settings.onlineCovers, musicBrainzContact: contact}}; return true; },
    setListening(value) { if (typeof value !== 'boolean') return false; if (value) { if (cancelSearch(true) || trackListRenderFrame !== null) state.viewDirty = true; cancelPendingTrackList({keepVirtual: true}); releaseCovers($('viewContent'), true); restoreCovers($('immersive')); } else { releaseCovers($('immersive'), true); if (!state.viewDirty) restoreCovers($('viewContent')); } state.immersive = value; return true; },
    clearViewDirty() { state.viewDirty = false; },
    clearResumeBookmark(opts) { const prev = state.resumeBookmark?.revision || 0; state.resumeBookmark = null; extensions.features?.noteBookmarkCleared?.(prev, opts?.suppress !== false); if (state.ready) updateControlAvailability(); },
    setResumeBookmark(bm) { state.resumeBookmark = bm && typeof bm === 'object' ? {...bm} : null; if (state.ready) updateControlAvailability(); }
  });
  for (const id of ['importFiles', 'importFolder', 'createPlaylist', 'topImportButton']) { if ($(id)) markLibraryWrite($(id)); }
  return Object.freeze({state: readonly(state), actions, start, dispose, $, node, icon, button, titled, setTooltip, clean, time, isMotionReduced, createEqualizerIcon, paintRange, paintDuration, syncVolumeReadout, cover, coverUrl, isSafeCoverUrl, coverReference, releaseCovers, clearContent, scrollTrackIntoView, browseTrackKey, getBrowseScroll, restoreBrowseScroll, configureRoving, retryVisibleArtwork, empty, notify, tryInvoke, invoke, importMusic, importM3U8, refreshLibrary, openQualityView, albumKey, leaveLab, playlistOrderSignature, openContextMenu, closeContextMenu, attachSlidingPill, syncSlidingPills, createGlassSelect, syncFooterAudioTooltip, closeOrderMenu: () => popovers.closeAll(false), libraryWritable, preEmphasisWritable, markLibraryWrite, tracks: () => readonly(tracks()), playlists: () => readonly(playlists()), roots: () => readonly(libraryStore.snapshot().roots || []), getTrack: id => readonly(libraryStore.getTrack(id)), localAvailable, playRequest, commandTransport, consumeTrackDirection, seekPlayer, cancelSeekPreview, isPlaybackPending: () => !!pendingRow || transportPending > 0, render, updatePlayer, applyLibrary, applySettings, openDetail, setView, selectSource, openDialog, closeDialog});
  }
  (window.StillModules ||= []).push({name: 'app', create: createApp});
})();
