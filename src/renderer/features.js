'use strict';

(() => {
  (window.StillModules ||= []).push({name: 'features', create({app, timeline, glass, extensions = {}}) {
  const {state, $, node, icon, button, titled, clean, time, invoke, notify, openDialog, closeDialog} = app;
  let lyricDocument = null, lyricTrackId = null, lyricDialogTrack = null, lyricRevision = 0, searchRevision = 0, dialogRevision = 0;
  let follow = true, activeLine = -1, renderedLines = [], visibleRenderedLines = [], markedProximity = [], frame = null, lyricTimer = null, anchorTime = 0, anchorPosition = 0;
  let lastArt = null, lastArtTrack = null, lastImmersiveTextIdentity = null, savedBrowseScroll = 0, coverMotion = null, textMotions = [];
  let layoutFollowPending = false;
  let contactSequence = 0, pendingContact = null, contactRunning = false;
  const offsetWrites = new Map(), settingsSections = new Map();
  let cachedLocalOutputLabel = '';
  let lastSourceOutputName = '';
  let volumeLimitHintTimer = null, resumePending = false, bookmarkRendered = false, relocateSession = null;
  let bookmarkWatermark = 0, bookmarkLibRev = -1, bookmarkSuppressed = false, pendingBookmark = null;
  const lifecycleController = typeof AbortController === 'function' ? new AbortController() : null;
  const listenerOptions = lifecycleController ? {signal: lifecycleController.signal} : undefined;
  const passiveListenerOptions = lifecycleController ? {passive: true, signal: lifecycleController.signal} : {passive: true};
  const reducedMotionMedia = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const cancelCoverMotion = () => { coverMotion?.cancel(); coverMotion = null; };
  const cancelTextMotion = () => { for (const motion of textMotions) motion?.cancel?.(); textMotions = []; };
  const motionPreferenceChanged = () => { if (motionReduced()) { cancelCoverMotion(); cancelTextMotion(); } };
  const onVisibilityChange = () => syncLyricFrame();
  reducedMotionMedia?.addEventListener?.('change', motionPreferenceChanged);
  document.addEventListener?.('visibilitychange', onVisibilityChange, listenerOptions);

  function currentTrack() {
    const stored = app.getTrack(state.player.currentTrackId);
    if (stored && state.player.currentTrack) return {...state.player.currentTrack, ...stored};
    return stored || state.player.currentTrack || null;
  }
  function currentTrackId() {
    return state.player.currentTrackId || currentTrack()?.id || null;
  }
  function sameTrack(id) { return !!id && currentTrackId() === id; }
  function motionReduced() { return !!state.settings.appearance?.reducedMotion || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }
  function now() { return window.performance?.now ? window.performance.now() : Date.now(); }
  function position(player = state.player) {
    const elapsed = player?.available && player.state === 'playing' ? Math.min(2, Math.max(0, (now() - anchorTime) / 1000)) : 0;
    const value = Math.max(0, anchorPosition + elapsed), duration = Number(player?.duration);
    return Number.isFinite(duration) && duration > 0 ? Math.min(value, duration) : value;
  }
  function makeRequestId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
    return `rel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  function cancelRelocatePreview() {
    const session = relocateSession;
    relocateSession = null;
    if (!session || session.submitting || !session.requestId) return;
    session.cancelled = true;
    session.loadGeneration = (session.loadGeneration || 0) + 1;
    void invoke('library:relocatePreview', {action: 'cancel', requestId: session.requestId}, {quiet: true});
  }
  async function refreshLibrarySnapshot() {
    const fresh = await invoke('library:list', {}, {quiet: true});
    if (fresh) updateLibrary(fresh);
    return fresh;
  }
  function normalizeShortLabel(raw) {
    if (typeof raw !== 'string') return {ok: false, error: '短标签格式无效。'};
    if (/[\p{Cc}\p{Cf}]/u.test(raw)) return {ok: false, error: '短标签不能包含控制字符。'};
    const value = raw.normalize('NFC').replace(/\s+/gu, ' ').trim();
    if ([...value].length > 32) return {ok: false, error: '短标签最多 32 个字符。'};
    return {ok: true, value};
  }
  function setDialog(title, body, options = {}) { cancelRelocatePreview(); lyricDialogTrack = null; dialogRevision++; openDialog(title, body, options); return dialogRevision; }
  const settingsBackOptions = () => $('dialog').open && $('dialogTitle').textContent === '音频与设置' ? {onBack: () => showAudioSettings(activeSettingsTab)} : {};
  function paragraph(text, className = 'dialog-note') { return node('p', className, text); }
  function section(title, ...children) { const wrap = node('section', 'dialog-section'); wrap.append(node('h3', '', title), ...children); return wrap; }
  function action(text, callback, iconName, disabled = false) {
    const result = button(text, 'menu-action', callback, iconName);
    result.disabled = disabled;
    return result;
  }
  function writeAction(text, callback, iconName, disabled = false) { return app.markLibraryWrite(action(text, callback, iconName, disabled), disabled); }
  function writeButton(...args) { return app.markLibraryWrite(button(...args)); }
  function updateLibrary(result) { if (result) app.applyLibrary(result); }
  function resetDialog() { cancelRelocatePreview(); lyricDialogTrack = null; syncDialogTiming = null; dialogRevision++; searchRevision++; closeDialog(); }
  $('dialog').addEventListener('close', () => {
    if ($('dialog').open) return;
    cancelRelocatePreview();
    lyricDialogTrack = null; syncDialogTiming = null; dialogRevision++; searchRevision++;
    stashSettingsControls();
  }, listenerOptions);

  function trackActions(parent, track, originalIndex, entries, detail) {
    const menu = button('', 'row-action', event => openTrackMenu(track, originalIndex, detail, event.currentTarget), 'more');
    menu.setAttribute('aria-label', `曲目操作：${clean(track.title, '未知标题')}`);
    menu.title = '曲目操作';
    parent.append(menu);
  }
  function playlistActions(parent, list) {
    const menu = button('', 'row-action', event => openPlaylistMenu(list.id, event.currentTarget), 'more');
    menu.setAttribute('aria-label', `列表操作：${clean(list.name, '未命名播放列表')}`);
    menu.title = '列表操作'; parent.append(menu);
  }
  function openTrackMenu(track, originalIndex, detail, anchor = null) {
    const getPlaylistSig = id => {
      const list = app.playlists().find(item => item.id === id);
      if (!list) return [];
      if (typeof app.playlistOrderSignature === 'function') return app.playlistOrderSignature(list) || [];
      return Array.isArray(list.trackIds) ? list.trackIds : [];
    };
    const originalOrder = detail?.type === 'playlist' ? [...getPlaylistSig(detail.id)] : null;
    const writable = app.libraryWritable();
    const hasTrackId = typeof track?.id === 'string' && track.id.length > 0;
    function orderStillCurrent() {
      const current = getPlaylistSig(detail?.id);
      if (originalOrder && current.length === originalOrder.length && current.every((id, index) => id === originalOrder[index])) return true;
      notify('播放列表已改变，请重新选择曲目。');
      return false;
    }
    const items = [
      {
        label: '加入本地临时队列', icon: 'queue',
        disabled: !app.localAvailable() || !hasTrackId || track.valid === false || track.supported === false,
        run: async () => {
          const result = await invoke('queue:add', {trackIds: [track.id]});
          if (result) {
            void extensions.drawer?.refreshQueue?.();
            notify('已加入临时队列。');
          }
        }
      },
      {
        label: '添加到播放列表', icon: 'playlist',
        disabled: !writable || !hasTrackId || track.valid === false,
        run: () => choosePlaylist(track)
      }
    ];
    if (detail?.type === 'playlist') {
      const list = app.playlists().find(item => item.id === detail.id);
      const length = Array.isArray(list?.items) ? list.items.length : (list?.trackIds?.length || 0);
      items.push(
        {
          label: '在原列表中上移', icon: 'up',
          disabled: !writable || originalIndex <= 0,
          run: async () => {
            if (!orderStillCurrent()) return;
            const result = await invoke('playlist:moveItem', {id: detail.id, fromIndex: originalIndex, toIndex: originalIndex - 1});
            if (result) { updateLibrary(result); if (state.sort !== 'order') notify('已调整原列表顺序；选择“原始顺序”查看。'); }
          }
        },
        {
          label: '在原列表中下移', icon: 'down',
          disabled: !writable || originalIndex >= length - 1,
          run: async () => {
            if (!orderStillCurrent()) return;
            const result = await invoke('playlist:moveItem', {id: detail.id, fromIndex: originalIndex, toIndex: originalIndex + 1});
            if (result) { updateLibrary(result); if (state.sort !== 'order') notify('已调整原列表顺序；选择“原始顺序”查看。'); }
          }
        },
        {
          label: '从此列表移除这一项', icon: 'trash', danger: true,
          disabled: !writable,
          run: async () => {
            if (!orderStillCurrent()) return;
            const result = await invoke('playlist:removeItem', {id: detail.id, index: originalIndex});
            if (result) updateLibrary(result);
          }
        }
      );
    }
    items.push(
      ...(typeof track?.work === 'string' && track.work.trim() ? [
        {
          label: '播放整部作品', icon: 'play',
          disabled: !hasTrackId || track.valid === false || track.supported === false || !app.localAvailable(),
          dividerBefore: detail?.type === 'playlist',
          run: () => app.playRequest?.(null, {source: 'local', trackId: track.id, workMode: 'work', endLatch: 'work'})
        },
        {
          label: '从当前乐章继续作品', icon: 'play',
          disabled: !hasTrackId || track.valid === false || track.supported === false || !app.localAvailable(),
          run: () => app.playRequest?.(null, {source: 'local', trackId: track.id, workMode: 'from-current', endLatch: 'work'})
        }
      ] : []),
      {
        label: '查看技术规格', icon: 'status',
        disabled: !hasTrackId,
        dividerBefore: detail?.type === 'playlist' && !(typeof track?.work === 'string' && track.work.trim()),
        run: () => extensions.drawer?.inspectTrack?.(track, anchor)
      },
      {
        label: '在音频实验室分析', icon: 'lab',
        disabled: !hasTrackId || track.valid === false || track.supported === false,
        run: () => {
          app.setView?.('lab');
          extensions.hifiLab?.analyzeTrack?.(track);
        }
      },
      {
        label: '设为对比样本 A', icon: 'signal',
        disabled: !hasTrackId || track.valid === false || track.supported === false,
        run: () => {
          app.setView?.('lab');
          extensions.hifiLab?.assignTrackSample?.('a', track);
        }
      },
      {
        label: '设为对比样本 B', icon: 'signal',
        disabled: !hasTrackId || track.valid === false || track.supported === false,
        run: () => {
          app.setView?.('lab');
          extensions.hifiLab?.assignTrackSample?.('b', track);
        }
      },
      ...(typeof track?.assetId === 'string' && track.assetId ? [{
        label: '管理版本分组…', icon: 'album', dividerBefore: true,
        run: () => openEditionManagerDialog({tracks: [track]})
      }] : []),
      ...(typeof track?.assetId === 'string' && track.assetId && track.preEmphasis && typeof track.preEmphasis === 'object' ? [{
        label: preEmphasisWritable() ? '预加重确认…' : '预加重确认（只读）…', icon: 'status',
        run: () => openPreEmphasisDialog({tracks: [track], title: clean(track.title, '')})
      }] : []),
      ...(typeof track?.assetId === 'string' && track.assetId && journalEnabled() ? [{
        label: journalWritable() ? '听音手帐…' : '听音手帐（只读）…', icon: 'edit',
        run: () => openJournalDialog({mode: 'track', track, title: clean(track.title, '')})
      }] : []),
      {
        label: '在文件夹中显示', icon: 'folder',
        disabled: !hasTrackId || track.valid === false, dividerBefore: !(typeof track?.assetId === 'string' && track.assetId),
        run: async () => { await invoke('library:reveal', {id: track.id}); }
      },
      {
        label: '从曲目库移除', icon: 'trash', danger: true,
        disabled: !writable || !hasTrackId,
        run: () => confirmRemoveTrack(track)
      }
    );
    app.openContextMenu({title: clean(track.title, '未知标题'), actions: items, anchor});
  }
  function validTrackIds(trackIds) {
    return [...new Set((Array.isArray(trackIds) ? trackIds : []).filter(id => typeof id === 'string' && id))];
  }
  function choosePlaylistForTracks(trackIds, label) {
    const ids = validTrackIds(trackIds);
    if (!ids.length) { notify('没有可添加到播放列表的曲目。'); return; }
    const body = node('div');
    let owner;
    body.append(paragraph(`将“${clean(label, `${ids.length} 首曲目`)}”添加到：`));
    const lists = app.playlists(), menu = node('div', 'menu-list'), roving = []; body.append(menu);
    if (!lists.length) body.append(paragraph('还没有播放列表。请先新建一个列表。'));
    for (const list of lists) {
      const entry = writeAction(clean(list.name, '未命名播放列表'), async () => {
        const result = await invoke('playlist:addTracks', {id: list.id, trackIds: ids});
        if (result) {
          updateLibrary(result);
          if (owner === dialogRevision) resetDialog();
          notify(ids.length === 1 ? '已添加到播放列表。' : `已将 ${ids.length} 首曲目添加到播放列表。`);
        }
      }, 'playlist');
      menu.append(entry); roving.push({key: list.id, controls: [entry]});
    }
    owner = setDialog('添加到播放列表', body);
    app.configureRoving(menu, roving, null, 'dialog', '选择播放列表');
  }
  function choosePlaylist(track) {
    if (!track) return;
    choosePlaylistForTracks([track.id], clean(track.title, '未知标题'));
  }
  function confirmRemoveTracks(trackList, {onRemoved} = {}) {
    const list = (Array.isArray(trackList) ? trackList : []).filter(Boolean);
    const ids = [...new Set(list.map(t => typeof t === 'string' ? t : t.id).filter(Boolean))];
    if (!ids.length) return;
    const body = node('div');
    let owner;
    const message = ids.length === 1
      ? `从 STILL 曲目库移除“${clean(list[0]?.title, '未知标题')}”？这不会删除音频文件。`
      : `从 STILL 曲目库移除所选的 ${ids.length} 首曲目？这不会删除音频文件。`;
    body.append(paragraph(message));
    const actions = node('div', 'dialog-actions');
    actions.append(button('取消', 'button', resetDialog), writeButton('移除', 'button danger', async () => {
      const result = await invoke('library:remove', {ids});
      if (result) { updateLibrary(result); onRemoved?.(); if (owner === dialogRevision) resetDialog(); }
    }));
    body.append(actions); owner = setDialog('移除曲目', body);
  }
  function confirmRemoveTrack(track) {
    if (!track) return;
    confirmRemoveTracks([track]);
  }
  async function addTracksToQueue(trackIds) {
    const ids = validTrackIds(trackIds);
    if (!ids.length) return null;
    const result = await invoke('queue:add', {trackIds: ids});
    if (result) {
      void extensions.drawer?.refreshQueue?.();
      notify(ids.length === 1 ? '已加入临时队列。' : `已将 ${ids.length} 首曲目加入临时队列。`);
    }
    return result;
  }
  function playlistNameDialog(list) {
    const body = node('div'), row = node('div', 'dialog-row'), label = node('label', '', '列表名称'), input = node('input');
    let owner;
    input.type = 'text'; input.maxLength = 200; input.value = list?.name || ''; input.placeholder = '给列表起个名字';
    label.htmlFor = 'playlistNameInput'; input.id = 'playlistNameInput'; row.append(label, input);
    const actions = node('div', 'dialog-actions');
    const save = async () => {
      const name = input.value.trim();
      if (!name) { notify('请输入列表名称。'); input.focus(); return; }
      const result = list ? await invoke('playlist:rename', {id: list.id, name}) : await invoke('playlist:create', {name});
      if (result) { updateLibrary(result); if (owner === dialogRevision) resetDialog(); }
    };
    const saveBtn = writeButton(list ? '保存' : '新建', 'button primary', save);
    input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); saveBtn.click(); } });
    actions.append(button('取消', 'button', resetDialog), saveBtn);
    body.append(row, actions); owner = setDialog(list ? '重命名列表' : '新建播放列表', body); input.focus();
  }
  function confirmDeletePlaylist(list) {
    if (!list) return;
    const confirmation = node('div');
    let owner;
    confirmation.append(paragraph(`删除 STILL 中的“${clean(list.name, '未命名播放列表')}”？${list.source === 'foobar2000' ? '原始列表不会被删除。' : '曲目文件不会被删除。'}`));
    const actions = node('div', 'dialog-actions');
    actions.append(button('取消', 'button', resetDialog), writeButton('删除列表', 'button danger', async () => {
      const result = await invoke('playlist:delete', {id: list.id});
      if (result) { updateLibrary(result); if (owner === dialogRevision) resetDialog(); }
    }));
    confirmation.append(actions); owner = setDialog('删除列表', confirmation);
  }
  function formatEditionDisplay(tracksOrTrack) {
    const list = Array.isArray(tracksOrTrack) ? tracksOrTrack : [tracksOrTrack];
    let shortLabel = '', autoText = '';
    for (const item of list) {
      if (!shortLabel && typeof item?.editionShortLabel === 'string' && item.editionShortLabel.trim()) {
        shortLabel = clean(item.editionShortLabel, '');
      }
      if (!autoText) {
        const ed = item?.editionDisplay;
        if (ed && typeof ed === 'object') {
          const parts = [ed.label, ed.country, ed.catalogNumber].map(v => clean(v, '')).filter(Boolean);
          if (parts.length) autoText = parts.join(' · ');
        }
      }
      if (shortLabel && autoText) break;
    }
    if (shortLabel && autoText && shortLabel !== autoText) return `${shortLabel} · ${autoText}`;
    return shortLabel || autoText;
  }
  function workGroupKey(track) {
    const work = typeof track?.work === 'string' ? track.work.trim() : '';
    const editionKey = typeof track?.editionKey === 'string' ? track.editionKey : '';
    if (!work || !editionKey) return '';
    const composer = typeof track?.workComposer === 'string' && track.workComposer.trim() ? track.workComposer.trim() : null;
    return JSON.stringify([editionKey, work, composer]);
  }
  function buildWorkHeaderNode(track, count) {
    const header = node('div', 'work-divider');
    header.setAttribute('role', 'presentation');
    header.append(node('span', 'work-divider-title', track.work.trim()));
    const composer = typeof track?.workComposer === 'string' && track.workComposer.trim() ? track.workComposer.trim() : '';
    const total = Number.isSafeInteger(track?.movementTotal) && track.movementTotal > 0 ? track.movementTotal : 0;
    const meta = [composer, count > 1 ? `${count} 乐章` : (total ? `${total} 乐章` : '')].filter(Boolean).join(' · ');
    if (meta) header.append(node('span', 'work-divider-meta', meta));
    return header;
  }
  function createWorkHeader(entries, index, prevKey = '') {
    const track = entries?.[index]?.track;
    const key = workGroupKey(track);
    if (!key) return {key: '', node: null};
    if (key === prevKey) return {key, node: null};
    let count = 1;
    for (let i = index + 1; i < entries.length; i++) {
      if (workGroupKey(entries[i]?.track) !== key) break;
      count++;
    }
    return {key, node: buildWorkHeaderNode(track, count)};
  }
  function createVirtualWorkLayout(entries, {headerHeight = 36} = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const n = list.length;
    if (!n) return null;
    const safeH = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
    const headerCountBefore = new Int32Array(n + 1);
    const headerIndexByTrack = new Map();
    const runs = new Map();
    let prevKey = '';
    for (let i = 0; i < n; i++) {
      headerCountBefore[i] = runs.size;
      const track = list[i]?.track;
      const key = workGroupKey(track);
      if (key && key !== prevKey) {
        let count = 1;
        for (let j = i + 1; j < n; j++) {
          if (workGroupKey(list[j]?.track) !== key) break;
          count++;
        }
        headerIndexByTrack.set(i, runs.size);
        runs.set(i, {track, count});
      }
      prevKey = key;
    }
    headerCountBefore[n] = runs.size;
    const H = runs.size;
    if (!H) return null;
    const defaultHdrH = safeH(headerHeight, 36);
    const headerHeights = new Float64Array(H);
    headerHeights.fill(defaultHdrH);
    const headerPrefix = new Float64Array(H + 1);
    let layoutRevision = 0;
    const rebuildPrefix = () => {
      headerPrefix[0] = 0;
      for (let k = 0; k < H; k++) headerPrefix[k + 1] = headerPrefix[k] + headerHeights[k];
    };
    rebuildPrefix();
    const slotTop = (index, rowH) => {
      const r = safeH(rowH, 56);
      const clamped = Math.max(0, Math.min(n, index));
      return headerPrefix[headerCountBefore[clamped]] + clamped * r;
    };
    const rowTop = (index, rowH) => {
      const r = safeH(rowH, 56);
      const clamped = Math.max(0, Math.min(n - 1, index));
      return headerPrefix[headerCountBefore[clamped + 1]] + clamped * r;
    };
    const totalHeight = rowH => slotTop(n, rowH);
    const spacerHeights = (start, end, rowH) => {
      const total = totalHeight(rowH);
      return [Math.max(0, slotTop(start, rowH)), Math.max(0, total - slotTop(end, rowH))];
    };
    const rangeFor = (relTop, relBottom, rowH) => {
      const r = safeH(rowH, 56);
      const top = Math.max(0, Number(relTop) || 0);
      const bottom = Math.max(top, Number(relBottom) || 0);
      let lo = 0, hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (headerPrefix[headerCountBefore[mid + 1]] + (mid + 1) * r > top) hi = mid;
        else lo = mid + 1;
      }
      const visibleStart = lo;
      let elo = visibleStart + 1, ehi = n;
      while (elo < ehi) {
        const mid = (elo + ehi) >> 1;
        if (headerPrefix[headerCountBefore[mid]] + mid * r >= bottom) ehi = mid;
        else elo = mid + 1;
      }
      return [visibleStart, elo];
    };
    const createHeader = index => {
      const run = runs.get(index);
      return run ? buildWorkHeaderNode(run.track, run.count) : null;
    };
    const readHeaderHeight = el => {
      const rectH = el?.getBoundingClientRect?.().height;
      return Number.isFinite(rectH) && rectH > 0 ? rectH : NaN;
    };
    const measureHeader = (el, trackIndex) => {
      const idx = headerIndexByTrack.get(trackIndex);
      if (!el || idx === undefined) return false;
      const rectH = readHeaderHeight(el);
      if (!Number.isFinite(rectH) || Math.abs(rectH - headerHeights[idx]) <= 0.5) return false;
      headerHeights[idx] = rectH;
      rebuildPrefix();
      layoutRevision++;
      return true;
    };
    const measureHeaders = mountedHeaders => {
      if (!mountedHeaders) return false;
      let changed = false;
      for (const [trackIndex, el] of mountedHeaders) {
        const idx = headerIndexByTrack.get(trackIndex);
        if (idx === undefined) continue;
        const rectH = readHeaderHeight(el);
        if (Number.isFinite(rectH) && Math.abs(rectH - headerHeights[idx]) > 0.5) {
          headerHeights[idx] = rectH;
          changed = true;
        }
      }
      if (changed) {
        rebuildPrefix();
        layoutRevision++;
      }
      return changed;
    };
    return {
      get headerHeight() { return H ? headerPrefix[H] / H : defaultHdrH; },
      get layoutRevision() { return layoutRevision; },
      hasHeader: index => runs.has(index),
      slotTop,
      rowTop,
      totalHeight,
      spacerHeights,
      rangeFor,
      createHeader,
      measureHeader,
      measureHeaders,
      resetHeaderHeight() { headerHeights.fill(defaultHdrH); rebuildPrefix(); layoutRevision++; }
    };
  }
  async function applyEditionMutation(payload, owner, onMutated) {
    const res = await app.tryInvoke('edition:updateOverride', payload, {quiet: true});
    if (!res.ok) {
      if (res.code === 'ERR_STILL_REVISION') {
        await refreshLibrarySnapshot();
        notify('曲库版本已变化，已刷新，请重试。', {tone: 'error'});
      } else if (!res.canceled) {
        notify(res.error || '版本分组操作失败，请重试。', {tone: 'error'});
      }
      return false;
    }
    const value = res.value;
    if (value?.invalidated === true) await refreshLibrarySnapshot();
    else if (value?.kind === 'library-delta') updateLibrary(value);
    else if (value) await refreshLibrarySnapshot();
    if (owner === dialogRevision) await onMutated?.();
    return true;
  }
  async function openEditionManagerDialog({tracks = [], title = '', onDone = null} = {}) {
    const assetIds = [...new Set((Array.isArray(tracks) ? tracks : []).filter(t => typeof t?.assetId === 'string' && t.assetId).map(t => t.assetId))];
    const body = node('div', 'edition-dialog');
    const owner = setDialog('管理版本分组', body);
    const current = () => owner === dialogRevision && $('dialog').open && $('dialogBody').contains(body);
    let listRevision = state.library?.revision ?? 0;
    let items = [];
    let nextCursor = null;
    let loading = false;

    async function fetchOverrides({cursor = null, append = false} = {}) {
      if (loading) return;
      loading = true;
      const res = await app.tryInvoke('edition:listOverrides', cursor ? {cursor, limit: 50} : {limit: 50}, {quiet: true});
      loading = false;
      if (!current()) return;
      if (!res.ok) {
        if (res.code === 'ERR_STILL_REVISION') {
          await refreshLibrarySnapshot();
          if (current()) notify('曲库版本已变化，已刷新列表。', {tone: 'error'});
        } else if (!res.canceled) {
          notify(res.error || '无法读取版本分组列表。', {tone: 'error'});
        }
        renderManager();
        return;
      }
      const data = res.value || {};
      if (Number.isSafeInteger(data.revision)) listRevision = data.revision;
      const pageItems = Array.isArray(data.items) ? data.items : [];
      items = append ? [...items, ...pageItems] : pageItems;
      nextCursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
      renderManager();
    }

    async function runMutation(payload) {
      const ok = await applyEditionMutation(payload, owner, async () => {
        onDone?.();
        await fetchOverrides({append: false});
      });
      if (!ok && current()) await fetchOverrides({append: false});
    }

    function renderManager() {
      if (!current()) return;
      body.replaceChildren();
      const writable = app.libraryWritable();
      const rev = Number.isSafeInteger(listRevision) ? listRevision : (state.library?.revision ?? 0);
      if (assetIds.length > 0) {
        const selectedSec = section(title ? `所选曲目 · ${clean(title, '')}` : `所选 ${assetIds.length} 首曲目`);
        const labelRow = node('div', 'dialog-row');
        const labelInput = node('input');
        labelInput.type = 'text';
        labelInput.maxLength = 32;
        labelInput.placeholder = '新版本短标签（可选，最多 32 字）';
        labelInput.setAttribute('aria-label', '新版本短标签');
        labelInput.disabled = !writable;
        const splitBtn = writeButton('拆分为新版本', 'button primary', () => {
          const parsed = normalizeShortLabel(labelInput.value);
          if (!parsed.ok) { notify(parsed.error, {tone: 'error'}); labelInput.focus?.(); return; }
          const payload = {action: 'split', expectedRevision: rev, assetIds, ...(parsed.value ? {shortLabel: parsed.value} : {})};
          return runMutation(payload);
        });
        labelRow.append(labelInput, splitBtn);
        selectedSec.append(labelRow);
        if (items.length > 0) {
          const mergeRow = node('div', 'dialog-row');
          const targetSelect = node('select');
          targetSelect.setAttribute('aria-label', '目标手动版本');
          targetSelect.disabled = !writable;
          for (const g of items) {
            const opt = node('option', '', `${clean(g.shortLabel, '未命名版本')} (${g.memberCount ?? 0} 首)`);
            opt.value = g.editionId;
            targetSelect.append(opt);
          }
          targetSelect.value = items[0].editionId;
          const mergeBtn = writeButton('合并到所选版本', 'button', () => {
            if (!targetSelect.value) return;
            return runMutation({action: 'merge', expectedRevision: rev, assetIds, editionId: targetSelect.value});
          });
          mergeRow.append(targetSelect, mergeBtn);
          selectedSec.append(mergeRow);
        }
        const restoreRow = node('div', 'edition-actions');
        restoreRow.append(writeButton('恢复自动归类', 'button', () => runMutation({action: 'restore-auto', expectedRevision: rev, assetIds})));
        selectedSec.append(restoreRow);
        body.append(selectedSec);
      } else {
        body.append(paragraph('可在专辑或曲目右键菜单中选择曲目，以拆分、合并或恢复自动归类。'));
      }

      const listSec = section('已有手动版本分组');
      if (!items.length) {
        listSec.append(paragraph('暂无手动版本分组。'));
      } else {
        const listEl = node('div', 'edition-list');
        for (const item of items) {
          const row = node('div', 'edition-item');
          const meta = node('div', 'edition-meta');
          const orphanText = item.orphanCount > 0 ? ` · 失联 ${item.orphanCount} 首` : '';
          meta.append(node('strong', '', clean(item.shortLabel, '未命名版本')), node('small', '', `成员 ${item.memberCount ?? 0} 首${orphanText}`));
          const renameRow = node('div', 'dialog-row');
          const renameInput = node('input');
          renameInput.type = 'text';
          renameInput.maxLength = 32;
          renameInput.value = item.shortLabel || '';
          renameInput.placeholder = '短标签（留空可清除）';
          renameInput.setAttribute('aria-label', `重命名版本 ${clean(item.shortLabel, '未命名版本')}`);
          renameInput.disabled = !writable;
          const renameBtn = writeButton('重命名', 'button', () => {
            const parsed = normalizeShortLabel(renameInput.value);
            if (!parsed.ok) { notify(parsed.error, {tone: 'error'}); renameInput.focus?.(); return; }
            return runMutation({action: 'rename', expectedRevision: rev, editionId: item.editionId, shortLabel: parsed.value});
          });
          renameRow.append(renameInput, renameBtn);
          row.append(meta, renameRow);
          listEl.append(row);
        }
        listSec.append(listEl);
        if (nextCursor) {
          listSec.append(button('加载更多', 'button', () => fetchOverrides({cursor: nextCursor, append: true})));
        }
      }
      body.append(listSec);
    }

    body.append(paragraph('正在读取版本分组…'));
    await fetchOverrides({append: false});
  }
  function openRelocateDialog() {
    const roots = Array.isArray(app.roots?.()) ? app.roots() : (Array.isArray(state.library?.roots) ? state.library.roots : []);
    if (!app.libraryWritable()) { notify('当前为只读状态，不能迁移曲库目录。'); return; }
    if (!roots.length) { notify('当前没有可迁移的已授权目录。'); return; }
    const body = node('div', 'relocate-dialog');
    const owner = setDialog('迁移曲库目录', body);
    const current = () => owner === dialogRevision && $('dialog').open && $('dialogBody').contains(body);
    let selectedRootRef = roots[0].rootRef;
    const choicesMap = new Map();

    function ensureChoice(item) {
      if (!choicesMap.has(item.candidateId)) {
        choicesMap.set(item.candidateId, {proofLevel: item.proofLevel, checked: item.proofLevel === 'verified'});
      }
      return choicesMap.get(item.candidateId);
    }
    function isActiveSession(session) {
      return current() && relocateSession === session && !session.cancelled && !session.submitting;
    }
    function syncSessionCounts(session, data) {
      if (Number.isSafeInteger(data?.sourceTrackCount) && data.sourceTrackCount >= 0) session.sourceTrackCount = data.sourceTrackCount;
      if (Number.isSafeInteger(data?.unmatchedSourceCount) && data.unmatchedSourceCount >= 0) session.unmatchedSourceCount = data.unmatchedSourceCount;
    }
    function computeStats(session) {
      let verified = 0, manual = 0;
      const candidateTrackIds = new Set();
      const selectedTrackIds = new Set();
      for (const item of session.items) {
        if (item.proofLevel === 'manual') manual++;
        else verified++;
        const tid = typeof item.trackId === 'string' && item.trackId ? item.trackId : item.candidateId;
        candidateTrackIds.add(tid);
        if (ensureChoice(item).checked) selectedTrackIds.add(tid);
      }
      const hasSourceTotal = Number.isSafeInteger(session.sourceTrackCount) && session.sourceTrackCount >= 0;
      const hasUnmatched = Number.isSafeInteger(session.unmatchedSourceCount) && session.unmatchedSourceCount >= 0;
      const unmatchedCount = hasUnmatched
        ? session.unmatchedSourceCount
        : (hasSourceTotal ? Math.max(0, session.sourceTrackCount - candidateTrackIds.size) : 0);
      const sourceTrackCount = hasSourceTotal ? session.sourceTrackCount : (candidateTrackIds.size + unmatchedCount);
      const projectedUnresolved = hasSourceTotal
        ? Math.max(0, sourceTrackCount - selectedTrackIds.size)
        : Math.max(0, candidateTrackIds.size - selectedTrackIds.size + unmatchedCount);
      return {
        total: session.items.length, verified, manual,
        selectedTrackCount: selectedTrackIds.size,
        sourceTrackCount, unmatchedCount, projectedUnresolved,
        hasSourceMeta: hasSourceTotal || hasUnmatched
      };
    }
    function summaryText(session) {
      const stats = computeStats(session);
      const srcPart = stats.hasSourceMeta ? `原目录共 ${stats.sourceTrackCount} 首（无匹配 ${stats.unmatchedCount} 首）· ` : '';
      if (session.nextCursor !== null) {
        return `${srcPart}已加载 ${stats.total} 项候选（已验证 ${stats.verified} 项 · 人工匹配 ${stats.manual} 项）· 当前已勾选 ${stats.selectedTrackCount} 项 · 需先加载全部候选后再确认迁移。`;
      }
      if (!session.items.length) {
        if (stats.hasSourceMeta) {
          return `原目录共 ${stats.sourceTrackCount} 首，其中 ${stats.unmatchedCount} 首无匹配候选将失联 · 预计失联/未迁移 ${stats.projectedUnresolved} 项。`;
        }
        return '未找到可迁移的匹配候选，无法确认迁移。';
      }
      const unresolvedLabel = stats.hasSourceMeta ? '预计失联/未迁移' : '未选将失联/未迁移';
      return `${srcPart}总候选 ${stats.total} 项（已验证 ${stats.verified} 项 · 人工匹配 ${stats.manual} 项）· 已勾选迁移 ${stats.selectedTrackCount} 项 · ${unresolvedLabel} ${stats.projectedUnresolved} 项。`;
    }

    function renderStep1(noteText = '') {
      if (!current()) return;
      body.replaceChildren();
      if (noteText) body.append(paragraph(noteText));
      const sec = section('选择要迁移的原曲库目录');
      const row = node('div', 'dialog-row');
      const lbl = node('label', '', '来源目录');
      const select = node('select');
      lbl.htmlFor = 'relocateRootSelect';
      select.id = lbl.htmlFor;
      for (const root of roots) {
        const opt = node('option', '', clean(root.label, '未命名目录'));
        opt.value = root.rootRef;
        select.append(opt);
      }
      select.value = selectedRootRef;
      select.addEventListener('change', () => { selectedRootRef = select.value; });
      row.append(lbl, select);
      sec.append(row, paragraph('仅使用已授权目录引用，由系统对话框选择新位置并校验内容证明。'));
      const actions = node('div', 'dialog-actions');
      actions.append(
        button('取消', 'button', resetDialog),
        writeButton('选择新目录并扫描', 'button primary', async () => {
          const requestId = makeRequestId();
          const expectedRevision = state.library?.revision ?? 0;
          const session = {
            requestId, token: null, revision: expectedRevision,
            sourceTrackCount: null, unmatchedSourceCount: null,
            items: [], seenIds: new Set(), nextCursor: null,
            submitting: false, cancelled: false, loadingMore: false, loadGeneration: 0
          };
          relocateSession = session;
          body.replaceChildren(paragraph('正在选择目录并扫描…'));
          const res = await app.tryInvoke('library:relocatePreview', {action: 'start', rootRef: selectedRootRef, expectedRevision, requestId}, {quiet: true});
          if (!current() || session.cancelled) {
            if (relocateSession === session) relocateSession = null;
            return;
          }
          if (!res.ok) {
            if (relocateSession === session) relocateSession = null;
            if (res.code === 'ERR_STILL_REVISION') {
              await refreshLibrarySnapshot();
              renderStep1('曲库版本已变化，已刷新，请重新选择目录扫描。');
            } else if (!res.canceled) {
              notify(res.error || '无法启动迁移预览。', {tone: 'error'});
              renderStep1();
            } else {
              renderStep1();
            }
            return;
          }
          if (res.value?.cancelled === true) {
            if (relocateSession === session) relocateSession = null;
            renderStep1();
            return;
          }
          const data = res.value || {};
          session.token = data.token;
          session.revision = Number.isSafeInteger(data.revision) ? data.revision : expectedRevision;
          syncSessionCounts(session, data);
          session.items = [];
          session.seenIds = new Set();
          choicesMap.clear();
          for (const item of Array.isArray(data.items) ? data.items : []) {
            if (item?.candidateId && session.seenIds.has(item.candidateId)) continue;
            if (item?.candidateId) session.seenIds.add(item.candidateId);
            ensureChoice(item);
            session.items.push(item);
          }
          session.nextCursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
          renderStep2(session);
        })
      );
      sec.append(actions);
      body.append(sec);
    }

    async function loadCandidates(session, {all = false} = {}) {
      if (!isActiveSession(session) || session.loadingMore || session.nextCursor === null) return;
      session.loadingMore = true;
      const gen = ++session.loadGeneration;
      renderStep2(session);
      const progressEl = body.querySelector('[data-relocate-progress="true"]');
      try {
        do {
          const prevCursor = session.nextCursor;
          if (progressEl) progressEl.textContent = `正在加载候选（已加载 ${session.items.length} 项）…`;
          const res = await app.tryInvoke('library:relocatePreview', {action: 'page', token: session.token, cursor: prevCursor, limit: 100}, {quiet: true});
          if (!isActiveSession(session) || gen !== session.loadGeneration) return;
          if (!res.ok) {
            if (relocateSession === session) relocateSession = null;
            if (res.code === 'ERR_STILL_REVISION') await refreshLibrarySnapshot();
            if (!res.canceled) notify(res.error || '预览已过期，请重新扫描。', {tone: 'error'});
            renderStep1();
            return;
          }
          if (res.value?.cancelled === true) {
            if (relocateSession === session) relocateSession = null;
            renderStep1();
            return;
          }
          const pageData = res.value || {};
          syncSessionCounts(session, pageData);
          const more = Array.isArray(pageData.items) ? pageData.items : [];
          for (const item of more) {
            if (item?.candidateId && session.seenIds.has(item.candidateId)) continue;
            if (item?.candidateId) session.seenIds.add(item.candidateId);
            ensureChoice(item);
            session.items.push(item);
          }
          const next = typeof pageData.nextCursor === 'string' && pageData.nextCursor ? pageData.nextCursor : null;
          if (next && next === prevCursor) {
            if (relocateSession === session) relocateSession = null;
            notify('候选分页游标异常，请重新扫描。', {tone: 'error'});
            renderStep1();
            return;
          }
          session.nextCursor = next;
        } while (all && session.nextCursor !== null && isActiveSession(session) && gen === session.loadGeneration);
      } finally {
        if (gen === session.loadGeneration) session.loadingMore = false;
        if (isActiveSession(session) && gen === session.loadGeneration) renderStep2(session);
      }
    }

    function renderStep2(session) {
      if (!isActiveSession(session)) return;
      body.replaceChildren();
      const hasMore = session.nextCursor !== null;
      const hasManual = session.items.some(item => item.proofLevel === 'manual');
      const sec = section(hasMore ? `确认迁移候选（已加载 ${session.items.length} 项）` : `确认迁移候选（共 ${session.items.length} 项）`);
      const summaryEl = node('p', 'relocate-summary', summaryText(session));
      summaryEl.dataset.relocateSummary = 'true';
      if (hasMore) {
        const incompleteWarn = node('p', 'relocate-warn', '尚有未加载候选页，需先加载全部候选后再确认迁移（替换原目录后未选曲目将失联）。');
        incompleteWarn.dataset.relocateIncomplete = 'true';
        sec.append(incompleteWarn);
      }
      if (hasManual) {
        sec.append(node('p', 'relocate-warn', '人工匹配缺少完整内容证明，不继承续听书签与响度历史。人工候选默认不勾选，需显式勾选确认。'));
      }
      if (!session.items.length) {
        sec.append(paragraph(hasMore ? '当前页暂无匹配候选，请继续加载后续页。' : '未找到可迁移的匹配候选。'));
      } else {
        const listEl = node('div', 'relocate-list');
        const checkboxById = new Map();
        for (const item of session.items) {
          const entry = ensureChoice(item);
          const row = node('div', `relocate-row is-${item.proofLevel === 'manual' ? 'manual' : 'verified'}`);
          const checkLabel = node('label', 'relocate-check');
          const checkbox = node('input');
          checkbox.type = 'checkbox';
          checkbox.checked = entry.checked;
          checkbox.dataset.candidateId = item.candidateId;
          checkboxById.set(item.candidateId, checkbox);
          checkbox.addEventListener('change', () => {
            entry.checked = checkbox.checked;
            if (checkbox.checked && item.trackId) {
              for (const other of session.items) {
                if (other === item || other.candidateId === item.candidateId || other.trackId !== item.trackId) continue;
                const otherEntry = ensureChoice(other);
                if (otherEntry.checked) {
                  otherEntry.checked = false;
                  const otherBox = checkboxById.get(other.candidateId);
                  if (otherBox) otherBox.checked = false;
                }
              }
            }
            summaryEl.textContent = summaryText(session);
          });
          const textWrap = node('span', 'relocate-copy');
          textWrap.append(
            node('strong', '', `${clean(item.oldLabel, '原文件')} → ${clean(item.newLabel, '新文件')}`),
            node('small', `relocate-badge is-${item.proofLevel === 'manual' ? 'manual' : 'verified'}`,
              item.proofLevel === 'manual' ? '需人工确认 · 缺完整内容证明' : '已验证内容')
          );
          checkLabel.append(checkbox, textWrap);
          row.append(checkLabel);
          listEl.append(row);
        }
        sec.append(listEl);
      }
      if (hasMore) {
        const pager = node('div', 'relocate-pager');
        const nextBtn = button('加载下一页', 'button', () => loadCandidates(session, {all: false}));
        const allBtn = button('加载全部候选', 'button', () => loadCandidates(session, {all: true}));
        nextBtn.disabled = session.loadingMore;
        allBtn.disabled = session.loadingMore;
        pager.append(nextBtn, allBtn);
        if (session.loadingMore) {
          const progress = paragraph(`正在加载候选（已加载 ${session.items.length} 项）…`, 'relocate-progress');
          progress.dataset.relocateProgress = 'true';
          pager.append(progress);
        }
        sec.append(pager);
      }
      sec.append(summaryEl);
      if (!hasMore && session.items.length > 0) {
        sec.append(paragraph('替换原目录后，未匹配或未勾选的原目录曲目将转为失联。'));
      }
      const confirmDisabled = hasMore || session.loadingMore || !session.items.length;
      const confirmBtn = app.markLibraryWrite(button('确认迁移', 'button primary', async () => {
        if (!isActiveSession(session) || session.nextCursor !== null || session.loadingMore || !session.items.length) {
          if (session.nextCursor !== null) notify('尚有未加载候选页，需先加载全部候选后再确认迁移。');
          return;
        }
        const selectedItems = session.items.filter(item => ensureChoice(item).checked);
        if (!selectedItems.length) { notify('请至少勾选一项要迁移的曲目。'); return; }
        const choices = selectedItems.map(item => item.proofLevel === 'manual'
          ? {candidateId: item.candidateId, confirmUnproven: true}
          : {candidateId: item.candidateId});
        const movedAssetIds = selectedItems.map(item => item.assetId).filter(Boolean);
        session.submitting = true;
        relocateSession = null;
        const res = await app.tryInvoke('library:relocateApply', {token: session.token, expectedRevision: session.revision, choices}, {quiet: true});
        if (!res.ok) {
          if (res.code === 'ERR_STILL_REVISION') await refreshLibrarySnapshot();
          if (!res.canceled) notify(res.error || '迁移未完成，请重新预览后重试。', {tone: 'error'});
          if (current()) renderStep1('迁移未完成，请重新选择目录并扫描。');
          return;
        }
        const receipt = res.value || {};
        await refreshLibrarySnapshot();
        if (!current()) return;
        const trackedCount = movedAssetIds.length ? movedAssetIds.filter(id => app.tracks().some(t => t.assetId === id)).length : 0;
        body.replaceChildren();
        const doneSec = section('迁移完成');
        doneSec.append(
          paragraph(`已迁移 ${Number(receipt.moved) || 0} 首，未解决 ${Number(receipt.unresolved) || 0} 首。`),
          ...(movedAssetIds.length ? [paragraph(`已按稳定曲目身份核对 ${trackedCount} / ${movedAssetIds.length} 项。`)] : []),
          ...(receipt.bookmarkPending ? [paragraph('续听书签迁移正在后台校验处理。')] : [])
        );
        const doneActions = node('div', 'dialog-actions');
        doneActions.append(button('完成', 'button primary', resetDialog));
        doneSec.append(doneActions);
        body.append(doneSec);
      }), confirmDisabled);
      const actions = node('div', 'dialog-actions');
      actions.append(button('取消', 'button', resetDialog), confirmBtn);
      sec.append(actions);
      body.append(sec);
    }

    renderStep1();
  }
  function formatDetailQualityNote(group) {
    if (!Array.isArray(group) || !group.length) return '';
    const issues = [];
    if (!group.some(t => Boolean(app.coverUrl(t, 'large') || app.coverUrl(t)))) {
      issues.push('缺封面');
    } else {
      let bestMinSide = null, bestPair = null;
      for (const t of group) {
        const w = Number(t?.coverWidth), h = Number(t?.coverHeight);
        if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
          const minSide = Math.min(w, h);
          if (bestMinSide === null || minSide > bestMinSide) { bestMinSide = minSide; bestPair = `${w}×${h}`; }
        }
      }
      if (bestMinSide !== null && bestMinSide < 500) issues.push(`封面偏小 (${bestPair})`);
    }
    if (!group.some(t => { const y = Number(t?.year); return Number.isFinite(y) && y > 1900 && y < 2200; })) issues.push('缺年份');
    return issues.join(' · ');
  }
  function appendAlbumDetailMeta(copy, detailTracks) {
    const editionText = formatEditionDisplay(detailTracks);
    if (editionText) copy.append(titled(node('p', 'detail-edition', editionText), editionText));
    const qualityNote = formatDetailQualityNote(detailTracks);
    if (qualityNote) copy.append(node('p', 'detail-quality-note', qualityNote));
    const preSummary = extensions.drawer?.summarizeAlbumPreEmphasis?.(detailTracks);
    if (preSummary) {
      const preEl = titled(node('p', `detail-pre-emphasis is-${preSummary.tone}`, preSummary.label), `${preSummary.label} · 本版仅识别，未改样本`);
      preEl.dataset.preEmphasisStatus = preSummary.tone;
      copy.append(preEl);
    }
  }
  function hasPreEmphasisCandidates(trackList) {
    return (Array.isArray(trackList) ? trackList : [trackList])
      .some(t => typeof t?.assetId === 'string' && t.assetId && t.preEmphasis && typeof t.preEmphasis === 'object');
  }
  function preEmphasisWritable() {
    return app.preEmphasisWritable?.() ?? app.libraryWritable();
  }
  function preEmphasisReadOnlyMessage() {
    if (state.library?.status?.readOnly === true) return '当前曲库为只读状态，不能保存预加重确认。';
    if (state.library?.status?.recovered === true) return '当前曲库处于恢复态，受限只读，不能保存预加重确认。';
    if (state.capabilities?.persistUIState === false) return '当前处于只读/受限模式，不能保存预加重确认。';
    return '当前处于只读/受限模式，不能保存预加重确认。';
  }
  function openPreEmphasisDialog({tracks = [], title = '', onDone = null} = {}) {
    const seenAssets = new Set();
    const candidates = [];
    for (const track of Array.isArray(tracks) ? tracks : []) {
      if (typeof track?.assetId !== 'string' || !track.assetId || !track.preEmphasis || typeof track.preEmphasis !== 'object') continue;
      if (seenAssets.has(track.assetId)) continue;
      seenAssets.add(track.assetId);
      candidates.push(track);
    }
    const body = node('div', 'pre-dialog');
    const owner = setDialog(title ? `预加重本地确认 · ${clean(title, '')}` : '预加重本地确认', body);
    const current = () => owner === dialogRevision && $('dialog').open && $('dialogBody').contains(body);
    if (!candidates.length) {
      body.append(paragraph('当前没有可确认的曲目（需要已启用预加重识别且具备稳定曲目身份）。'));
      const actions = node('div', 'dialog-actions');
      actions.append(button('关闭', 'button', resetDialog));
      body.append(actions);
      return;
    }
    const writable = preEmphasisWritable();
    let rev = Number.isSafeInteger(state.library?.revision) ? state.library.revision : 0;
    let submitting = false;
    const selections = new Map();
    const selects = [];
    const statusNodes = new Map();
    const describeTrackStatus = track => {
      const live = (track?.id && app.getTrack(track.id)) || track;
      const info = extensions.drawer?.summarizePreEmphasis?.(live);
      if (info) {
        const extra = info.nonStandardCd ? ' · 非标准 CD 结构' : '';
        return {text: `${info.label} · ${info.sourcesText}${extra}`, cls: `pre-row-status is-${info.tone}`};
      }
      const extra = live?.preEmphasis?.nonStandardCd === true ? ' · 非标准 CD 结构' : '';
      return {text: `未检测到预加重标记${extra}`, cls: 'pre-row-status'};
    };
    const refreshRowStatuses = () => {
      for (const track of candidates) {
        const statusEl = statusNodes.get(track.assetId);
        if (!statusEl) continue;
        const next = describeTrackStatus(track);
        statusEl.textContent = next.text;
        statusEl.className = next.cls;
      }
    };
    body.append(paragraph('本版仅做只读识别与本地确认记录，不会修改音频/CUE 文件，也不改变 Bit-Perfect 判定。默认不会自动选择整张专辑，请按单轨显式选择。'));
    if (!writable) {
      body.append(node('p', 'relocate-warn', preEmphasisReadOnlyMessage()));
    }
    if (candidates.length > 100) {
      body.append(node('p', 'relocate-warn', `当前共 ${candidates.length} 首曲目，单次最多提交 100 项修改，请分批确认。`));
    }
    const listEl = node('div', 'pre-list');
    const summaryEl = node('p', 'pre-summary', '尚未修改任何曲目（0 项待提交）');
    summaryEl.dataset.preSummary = 'true';
    let submitBtn = null;
    const getPendingItems = () => {
      const items = [];
      for (const track of candidates) {
        const mode = selections.get(track.assetId);
        if (mode === 'apply' || mode === 'already-deemphasized' || mode === 'unset') {
          items.push({assetId: track.assetId, mode});
        }
      }
      return items;
    };
    const syncSubmitState = () => {
      const pending = getPendingItems();
      const overLimit = pending.length > 100;
      const baseDisabled = pending.length === 0 || overLimit;
      summaryEl.textContent = overLimit
        ? `已选 ${pending.length} 项（单次上限 100 项，请先减少部分改动）`
        : pending.length > 0
          ? `已显式修改 ${pending.length} 首曲目，点击保存写入本地确认`
          : '尚未修改任何曲目（0 项待提交）';
      if (submitBtn) {
        submitBtn.dataset.libraryBaseDisabled = String(baseDisabled);
        submitBtn.disabled = !preEmphasisWritable() || baseDisabled || submitting;
      }
    };
    const choices = [
      ['', '暂不修改'],
      ['apply', '需要去加重 (apply)'],
      ['already-deemphasized', '已去加重 (already-deemphasized)'],
      ['unset', '清除确认 (unset)']
    ];
    candidates.forEach((track, idx) => {
      const row = node('div', 'pre-row');
      row.dataset.assetId = track.assetId;
      const meta = node('div', 'pre-row-meta');
      const numPrefix = Number.isInteger(track.trackNumber) && track.trackNumber > 0 ? `${track.trackNumber}. ` : '';
      const trackTitle = clean(track.title, '未知标题');
      meta.append(node('strong', '', `${numPrefix}${trackTitle}`));
      const initialStatus = describeTrackStatus(track);
      const statusEl = node('small', initialStatus.cls, initialStatus.text);
      statusNodes.set(track.assetId, statusEl);
      meta.append(statusEl);
      const ctrlRow = node('div', 'dialog-row pre-row-control');
      const label = node('label', '', '本地确认');
      const select = node('select');
      select.id = `preSelect-${idx}`;
      label.htmlFor = select.id;
      select.dataset.assetId = track.assetId;
      select.setAttribute('aria-label', `${trackTitle} 的预加重确认`);
      for (const [value, text] of choices) {
        const opt = node('option', '', text);
        opt.value = value;
        select.append(opt);
      }
      select.value = '';
      select.disabled = !writable;
      select.addEventListener('change', () => {
        if (select.value) selections.set(track.assetId, select.value);
        else selections.delete(track.assetId);
        syncSubmitState();
      });
      selects.push(select);
      ctrlRow.append(label, select);
      row.append(meta, ctrlRow);
      listEl.append(row);
    });
    const onSubmit = async () => {
      if (!current() || submitting) return;
      if (!preEmphasisWritable()) {
        notify(preEmphasisReadOnlyMessage(), {tone: 'error'});
        return;
      }
      const items = getPendingItems();
      if (!items.length || items.length > 100) {
        syncSubmitState();
        return;
      }
      submitting = true;
      for (const s of selects) s.disabled = true;
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await app.tryInvoke('library:setPreEmphasisOverride', {expectedRevision: rev, items}, {quiet: true});
        if (!current()) return;
        if (!res.ok) {
          if (res.code === 'ERR_STILL_REVISION') {
            await refreshLibrarySnapshot();
            if (current()) {
              if (Number.isSafeInteger(state.library?.revision)) rev = state.library.revision;
              refreshRowStatuses();
              notify('曲库版本已变化，已刷新，请核对后重试。', {tone: 'error'});
            }
          } else if (res.code === 'ERR_PRE_CONFLICT') {
            await refreshLibrarySnapshot();
            if (current()) {
              if (Number.isSafeInteger(state.library?.revision)) rev = state.library.revision;
              refreshRowStatuses();
              notify(res.error || '曲目无法核验或已失效，请刷新后重新确认。', {tone: 'error'});
            }
          } else if (res.code === 'LIBRARY_READ_ONLY') {
            notify(preEmphasisReadOnlyMessage(), {tone: 'error'});
          } else if (!res.canceled) {
            notify(res.error || '保存预加重确认失败，请重试。', {tone: 'error'});
          }
          return;
        }
        const value = res.value || {};
        if (value.library) updateLibrary(value.library);
        else await refreshLibrarySnapshot();
        const updatedCount = Number(value.updated) || 0;
        const skippedCount = Number(value.skipped) || 0;
        notify(`已更新 ${updatedCount} 首预加重确认${skippedCount ? `（跳过 ${skippedCount} 首）` : ''}。`);
        onDone?.();
        if (owner === dialogRevision) resetDialog();
      } finally {
        submitting = false;
        if (current()) {
          const canWrite = preEmphasisWritable();
          for (const s of selects) s.disabled = !canWrite;
          syncSubmitState();
        }
      }
    };
    submitBtn = writeButton('保存确认', 'button primary', onSubmit, true);
    submitBtn.dataset.preEmphasisWrite = 'true';
    const actions = node('div', 'dialog-actions');
    actions.append(button('取消', 'button', resetDialog), submitBtn);
    body.append(listEl, summaryEl, actions);
    syncSubmitState();
  }
  const JOURNAL_MAX_CHARS = 2000, JOURNAL_MAX_BYTES = 8192, JOURNAL_PAGE_LIMIT = 50;
  const journalUtf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  function journalCharCount(text) { return [...String(text || '')].length; }
  function journalByteLength(text) {
    const str = String(text || '');
    if (journalUtf8Encoder) return journalUtf8Encoder.encode(str).length;
    let bytes = 0;
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    }
    return bytes;
  }
  function journalEnabled() { return state.capabilities?.journalEnabled !== false; }
  function journalRestricted() {
    return state.capabilities?.persistUIState === false ||
      state.library?.status?.readOnly === true ||
      state.library?.status?.recovered === true ||
      state.player?.readOnly === true ||
      state.capabilities?.journalEnabled === false;
  }
  function journalWritable() { return journalEnabled() && !journalRestricted(); }
  function journalReadOnlyMessage() {
    if (!journalEnabled()) return '听音手帐已由环境关闭（STILL_JOURNAL=0）。';
    if (state.library?.status?.readOnly === true) return '当前曲库为只读状态，仅可查看已有手帐快照，无法新建、编辑、删除或导出。';
    if (state.library?.status?.recovered === true) return '当前曲库处于恢复态，仅可查看已有手帐快照，无法新建、编辑、删除或导出。';
    if (state.player?.readOnly === true) return '当前播放处于只读状态，仅可查看已有手帐快照，无法新建、编辑、删除或导出。';
    return '当前处于受限只读状态，仅可查看已有手帐快照，无法新建、编辑、删除或导出。';
  }
  function journalErrorMessage(code, fallback = '') {
    switch (code) {
      case 'ERR_JOURNAL_REVISION': return '该手帐条目已在别处更新，已刷新列表，请核对后重试。';
      case 'ERR_JOURNAL_LIMIT': return '已达到听音手帐数量或体积上限，旧数据已保全。';
      case 'ERR_JOURNAL_UNAVAILABLE': return '听音手帐库当前不可用或已损坏，原文件已保留。';
      case 'ERR_JOURNAL_NOT_FOUND': return '未找到该手帐条目，可能已被删除，已刷新列表。';
      case 'ERR_REPORT_DESTINATION': return '导出目标路径无效或不受允许（已拒绝音频/CUE/数据库别名或符号链接）。';
      case 'ERR_REPORT_WRITE': return '手帐导出写入失败，请检查目标目录权限与空间。';
      case 'ERR_STILL_BAD_INPUT': return '手帐内容或参数无效（正文上限 2000 字符 / 8192 字节）。';
      case 'JOURNAL_READ_ONLY': return journalReadOnlyMessage();
      default: return fallback || '听音手帐操作未完成，请稍后重试。';
    }
  }
  function resolveJournalEditionKey(trackList, explicitKey = '') {
    if (typeof explicitKey === 'string' && explicitKey.trim()) return explicitKey.trim();
    const first = (Array.isArray(trackList) ? trackList : []).find(Boolean);
    if (typeof first?.editionKey === 'string' && first.editionKey.trim()) return first.editionKey.trim();
    return first && typeof app.albumKey === 'function' ? String(app.albumKey(first) || '').trim() : '';
  }
  function formatJournalSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return '';
    const parts = [];
    if (typeof snap.deviceDisplayName === 'string' && snap.deviceDisplayName.trim()) parts.push(snap.deviceDisplayName.trim());
    if (typeof snap.outputMode === 'string' && snap.outputMode.trim()) {
      const modeMap = {'wasapi-exclusive': 'WASAPI 独占', 'wasapi-shared': 'WASAPI 共享'};
      parts.push(modeMap[snap.outputMode] || snap.outputMode.trim());
    }
    if (Number.isFinite(snap.sampleRate) && snap.sampleRate > 0) {
      const khz = snap.sampleRate / 1000;
      parts.push(`${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`);
    }
    if (Number.isFinite(snap.bitsPerSample) && snap.bitsPerSample > 0) parts.push(`${Math.round(snap.bitsPerSample)}-bit`);
    if (typeof snap.transport === 'string' && snap.transport.trim()) parts.push(snap.transport.trim());
    if (typeof snap.bitPerfect === 'boolean') parts.push(snap.bitPerfect ? 'Bit-Perfect' : '非 Bit-Perfect');
    if (typeof snap.deemphasisApplied === 'boolean') parts.push(snap.deemphasisApplied ? '已去加重' : '未去加重');
    if (typeof snap.peqPresetName === 'string' && snap.peqPresetName.trim()) parts.push(`PEQ: ${snap.peqPresetName.trim()}`);
    if (typeof snap.loudnessMode === 'string' && snap.loudnessMode.trim()) {
      const lMap = {off: '关闭', track: '逐曲', album: '专辑'};
      parts.push(`响度: ${lMap[snap.loudnessMode] || snap.loudnessMode.trim()}`);
    }
    if (Number.isFinite(snap.positionSec) && snap.positionSec >= 0) parts.push(`位置 ${time(snap.positionSec)}`);
    return parts.join(' · ');
  }
  async function openJournalDialog({mode = 'track', track = null, editionKey = '', tracks = [], title = '', subtitle = '', initialDraft = ''} = {}) {
    const resolvedMode = mode === 'edition' || mode === 'orphaned' ? mode : 'track';
    const trackList = Array.isArray(tracks) ? tracks.filter(Boolean) : [];
    const targetTrack = resolvedMode === 'track' ? (track || trackList[0] || null) : null;
    const assetId = typeof targetTrack?.assetId === 'string' && targetTrack.assetId ? targetTrack.assetId : '';
    const resolvedEditionKey = resolvedMode === 'edition' ? resolveJournalEditionKey(trackList, editionKey) : '';
    const memberAssetIds = [...new Set(trackList.map(t => t?.assetId).filter(id => typeof id === 'string' && id))];
    const baseTitle = resolvedMode === 'orphaned'
      ? '未关联手帐档案'
      : resolvedMode === 'edition'
        ? (clean(title, '') ? `唱片手帐 · ${clean(title, '')}` : '唱片手帐')
        : (clean(title, '') ? `听音手帐 · ${clean(title, '')}` : '听音手帐');
    const dialogTitle = journalWritable() ? baseTitle : `${baseTitle}（只读）`;
    const body = node('div', 'pre-dialog jrn-dialog');
    const owner = setDialog(dialogTitle, body);
    const current = () => owner === dialogRevision && $('dialog').open && $('dialogBody').contains(body);

    if (!journalEnabled()) {
      body.append(node('p', 'relocate-warn', journalReadOnlyMessage()));
      const actions = node('div', 'dialog-actions');
      actions.append(button('关闭', 'button', resetDialog));
      body.append(actions);
      return;
    }
    if ((resolvedMode === 'track' && !assetId) || (resolvedMode === 'edition' && !resolvedEditionKey && !memberAssetIds.length)) {
      body.append(paragraph('当前目标缺少稳定曲目身份或版本标识，无法关联听音手帐。'));
      const actions = node('div', 'dialog-actions');
      actions.append(button('关闭', 'button', resetDialog));
      body.append(actions);
      return;
    }

    let items = [], nextCursor = null, total = 0;
    let loading = false, submitting = false, loadedOnce = false;
    let backendAvailable = true, backendCorrupted = false, backendReadOnly = false;
    let errorBanner = '', infoBanner = '';
    let editing = null, draftBody = typeof initialDraft === 'string' ? initialDraft.slice(0, JOURNAL_MAX_CHARS) : '', draftSaved = false, capturePlayback = false, markedAnchor = null, searchQuery = '', confirmDeleteId = null;
    const canWrite = () => journalWritable() && backendAvailable && !backendCorrupted && !backendReadOnly;
    const canExport = () => journalEnabled() && backendAvailable && !backendCorrupted && state.capabilities?.smokeMode !== true;
    const canCreate = () => (resolvedMode === 'track' && Boolean(assetId)) ||
      (resolvedMode === 'edition' && Boolean(resolvedEditionKey) && memberAssetIds.length <= 100);

    function listPayload(cursor = null) {
      const payload = {limit: JOURNAL_PAGE_LIMIT};
      if (resolvedMode === 'orphaned') payload.orphanedOnly = true;
      else if (resolvedMode === 'edition') payload.editionKey = resolvedEditionKey;
      else payload.assetId = assetId;
      if (searchQuery.trim()) payload.query = searchQuery.trim();
      if (cursor) payload.cursor = cursor;
      return payload;
    }

    async function fetchEntries({cursor = null, append = false, preserveBanner = false} = {}) {
      if (loading || !journalEnabled()) return;
      loading = true;
      if (!preserveBanner) errorBanner = '';
      renderDialog();
      const res = await app.tryInvoke('journal:list', listPayload(cursor), {quiet: true});
      loading = false;
      if (!current()) return;
      loadedOnce = true;
      if (!res.ok) {
        errorBanner = journalErrorMessage(res.code, res.error);
        if (res.code === 'ERR_JOURNAL_UNAVAILABLE') backendAvailable = false;
        renderDialog();
        return;
      }
      const data = res.value || {};
      backendAvailable = data.available !== false;
      backendCorrupted = data.corrupted === true;
      backendReadOnly = data.readOnly === true;
      const pageItems = Array.isArray(data.items) ? data.items : [];
      if (append) {
        const seen = new Set(items.map(it => it?.entryId).filter(Boolean));
        items = [...items, ...pageItems.filter(it => !it?.entryId || !seen.has(it.entryId))];
      } else {
        items = pageItems;
      }
      nextCursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
      total = Number.isSafeInteger(data.total) && data.total >= 0 ? data.total : items.length;
      renderDialog();
    }

    async function runExport(format, scope, entryId = '') {
      if (!canExport() || submitting) return;
      submitting = true;
      errorBanner = '';
      infoBanner = '';
      renderDialog();
      try {
        const payload = {format, scope, ...(scope === 'entry' && entryId ? {entryId} : {})};
        const res = await app.tryInvoke('journal:export', payload, {quiet: true});
        if (!current()) return;
        if (!res.ok) {
          errorBanner = journalErrorMessage(res.code, res.error);
          notify(errorBanner, {tone: 'error'});
          return;
        }
        if (res.value?.saved === true) {
          infoBanner = format === 'md' ? '已导出为 Markdown。' : '已导出为 JSON。';
          notify(infoBanner);
        }
      } finally {
        submitting = false;
        if (current()) renderDialog();
      }
    }

    async function runMarkPlayhead() {
      if (!canWrite() || submitting || resolvedMode !== 'track' || !targetTrack?.id) return;
      const p = state.player || {};
      if (!p.available || !['playing', 'paused'].includes(p.state) || !p.playbackOccurrence) {
        errorBanner = '当前曲目未在可证明的播放状态，无法记录时间锚点。';
        renderDialog();
        return;
      }
      submitting = true;
      errorBanner = '';
      infoBanner = '';
      renderDialog();
      try {
        const res = await app.tryInvoke('journal:mark', {
          kind: 'playhead',
          trackId: targetTrack.id,
          generation: p.generation,
          playbackOccurrence: p.playbackOccurrence
        }, {quiet: true});
        if (!current()) return;
        if (!res.ok) {
          errorBanner = journalErrorMessage(res.code, res.error);
          notify(errorBanner, {tone: 'error'});
          return;
        }
        markedAnchor = res.value;
        capturePlayback = false;
        infoBanner = `已锁定时间锚点：${formatSecShort(markedAnchor.positionSec)}（保存正文时保持此刻位置）。`;
      } finally {
        submitting = false;
        if (current()) renderDialog();
      }
    }

    async function runReplayAnchor(entry, preRollMs = 0) {
      if (!canWrite() || submitting || !entry?.entryId || !entry.anchor) return;
      const p = state.player || {};
      if (!p.available || !['playing', 'paused'].includes(p.state) || !p.playbackOccurrence) {
        errorBanner = '请先播放该曲目，再从此处复听时间锚点。';
        renderDialog();
        return;
      }
      submitting = true;
      errorBanner = '';
      infoBanner = '';
      renderDialog();
      try {
        const res = await app.tryInvoke('journal:replay', {
          entryId: entry.entryId,
          expectedRevision: entry.revision,
          mode: 'current-track',
          preRollMs,
          generation: p.generation,
          playbackOccurrence: p.playbackOccurrence
        }, {quiet: true});
        if (!current()) return;
        if (!res.ok) {
          if (res.code === 'PCM_SEEK_REOPEN_REQUIRED' && Array.isArray(res.recoveryOptions) && res.recoveryOptions.length) {
            handlePausedFilterRecovery(res);
            return;
          }
          errorBanner = journalErrorMessage(res.code, res.error);
          notify(errorBanner, {tone: 'error'});
          return;
        }
        infoBanner = `已定位至 ${formatSecShort(res.value?.targetSec ?? 0)} 复听（保持当前输出与 DSP 配置不变）。`;
        notify(infoBanner);
      } finally {
        submitting = false;
        if (current()) renderDialog();
      }
    }

    function formatSecShort(sec) {
      if (!Number.isFinite(sec) || sec < 0) return '00:00';
      const totalMs = Math.round(sec * 1000);
      const mins = Math.floor(totalMs / 60000);
      const remSec = Math.floor((totalMs % 60000) / 1000);
      const ms = totalMs % 1000;
      const base = `${String(mins).padStart(2, '0')}:${String(remSec).padStart(2, '0')}`;
      return ms > 0 ? `${base}.${String(ms).padStart(3, '0')}` : base;
    }

    async function runSave() {
      if (!canWrite() || submitting) return;
      const chars = journalCharCount(draftBody), bytes = journalByteLength(draftBody);
      if (!draftBody.trim() || chars > JOURNAL_MAX_CHARS || bytes > JOURNAL_MAX_BYTES) return;
      submitting = true;
      errorBanner = '';
      infoBanner = '';
      renderDialog();
      let shouldRefresh = false;
      try {
        const payload = editing
          ? {
              entryId: editing.entryId,
              expectedRevision: editing.revision,
              targetKind: editing.targetKind === 'edition' ? 'edition' : 'track',
              ...(editing.targetKind === 'track' && editing.assetIds?.[0] ? {assetId: editing.assetIds[0]} : {}),
              ...(editing.targetKind === 'edition' && resolvedEditionKey ? {editionKey: resolvedEditionKey} : {}),
              body: draftBody
            }
          : {
              targetKind: resolvedMode === 'edition' ? 'edition' : 'track',
              ...(resolvedMode === 'edition' ? {editionKey: resolvedEditionKey} : {assetId}),
              body: draftBody,
              ...(markedAnchor?.markRef ? {markRef: markedAnchor.markRef} : {capturePlayback: Boolean(capturePlayback)})
            };
        const res = await app.tryInvoke('journal:save', payload, {quiet: true});
        if (!current()) return;
        if (!res.ok) {
          errorBanner = journalErrorMessage(res.code, res.error);
          notify(errorBanner, {tone: 'error'});
          if (res.code === 'ERR_JOURNAL_REVISION' || res.code === 'ERR_JOURNAL_NOT_FOUND') {
            editing = null;
            draftBody = '';
            capturePlayback = false;
            shouldRefresh = true;
          }
          return;
        }
        const wasNew = !editing;
        editing = null;
        if (wasNew) draftSaved = true;
        draftBody = '';
        capturePlayback = false;
        markedAnchor = null;
        confirmDeleteId = null;
        infoBanner = '已保存听音手帐。';
        notify(infoBanner);
        shouldRefresh = true;
      } finally {
        submitting = false;
        if (current()) {
          if (shouldRefresh) await fetchEntries({append: false, preserveBanner: true});
          else renderDialog();
        }
      }
    }

    async function runDelete(entry) {
      if (!canWrite() || submitting || !entry?.entryId) return;
      submitting = true;
      errorBanner = '';
      infoBanner = '';
      renderDialog();
      let shouldRefresh = false;
      try {
        const res = await app.tryInvoke('journal:delete', {entryId: entry.entryId, expectedRevision: entry.revision}, {quiet: true});
        if (!current()) return;
        if (!res.ok) {
          errorBanner = journalErrorMessage(res.code, res.error);
          notify(errorBanner, {tone: 'error'});
          confirmDeleteId = null;
          if (res.code === 'ERR_JOURNAL_REVISION' || res.code === 'ERR_JOURNAL_NOT_FOUND') shouldRefresh = true;
          return;
        }
        if (editing?.entryId === entry.entryId) { editing = null; draftBody = ''; capturePlayback = false; }
        confirmDeleteId = null;
        infoBanner = '已删除该条手帐。';
        notify(infoBanner);
        shouldRefresh = true;
      } finally {
        submitting = false;
        if (current()) {
          if (shouldRefresh) await fetchEntries({append: false, preserveBanner: true});
          else renderDialog();
        }
      }
    }

    function renderDialog({focusEditor = false} = {}) {
      if (!current()) return;
      body.replaceChildren();
      const writable = canWrite();
      if (clean(subtitle, '')) body.append(paragraph(clean(subtitle, '')));
      if (journalRestricted()) body.append(node('p', 'relocate-warn', journalReadOnlyMessage()));
      else if (backendCorrupted) body.append(node('p', 'relocate-warn', '听音手帐库已损坏或版本不受支持，原文件已保留，当前仅可只读查看。'));
      else if (backendReadOnly) body.append(node('p', 'relocate-warn', '听音手帐库当前处于只读保护状态，无法写入或删除（仍可导出备份）。'));
      else if (!backendAvailable) body.append(node('p', 'relocate-warn', '听音手帐库当前不可用，原文件已保留。'));
      if (resolvedMode === 'edition' && memberAssetIds.length > 100) {
        body.append(node('p', 'relocate-warn', '当前唱片超过 100 首曲目上限，无法新建唱片手帐，可改为记录单曲手帐。'));
      }
      if (errorBanner) {
        const errEl = node('p', 'relocate-warn', errorBanner);
        errEl.setAttribute('role', 'alert');
        body.append(errEl);
      }
      if (infoBanner) body.append(node('p', 'pre-summary', infoBanner));

      if (canExport()) {
        const exportBar = node('div', 'jrn-a');
        const exportMd = button('导出 Markdown', 'button', () => runExport('md', 'all'));
        const exportJson = button('导出 JSON', 'button', () => runExport('json', 'all'));
        exportMd.disabled = submitting;
        exportJson.disabled = submitting;
        exportBar.append(exportMd, exportJson);
        body.append(exportBar);
      }

      if (writable && (editing !== null || canCreate())) {
        const editorSec = section(editing ? '编辑手帐' : (resolvedMode === 'edition' ? '新建唱片手帐' : '新建曲目手帐'));
        if (editing) editorSec.append(paragraph('编辑已有条目不会重新拍摄回放快照。'));
        const textarea = node('textarea', 'jrn-t');
        textarea.id = 'journalBodyInput';
        textarea.placeholder = '记下此刻听感、版本差异或录音笔记（最多 2000 字符 / 8192 字节）';
        textarea.setAttribute('aria-label', '听音手帐正文');
        textarea.value = draftBody;
        textarea.disabled = submitting;
        const counterMeta = node('div', 'pre-row-meta');
        const counterEl = node('small', '', '');
        counterEl.dataset.journalCounter = 'true';
        counterMeta.append(counterEl);

        const saveBtn = button(editing ? '保存修改' : '保存手帐', 'button primary', () => runSave());
        const syncCounter = () => {
          const chars = journalCharCount(draftBody), bytes = journalByteLength(draftBody);
          const over = chars > JOURNAL_MAX_CHARS || bytes > JOURNAL_MAX_BYTES;
          counterEl.textContent = `${chars} / ${JOURNAL_MAX_CHARS} 字符 · ${bytes} / ${JOURNAL_MAX_BYTES} 字节${over ? ' · 已超出上限' : ''}`;
          counterEl.className = over ? 'is-warn' : '';
          saveBtn.disabled = submitting || !canWrite() || !draftBody.trim() || over;
        };
        textarea.addEventListener('input', () => {
          draftBody = textarea.value;
          syncCounter();
        });
        editorSec.append(textarea, counterMeta);

        if (!editing) {
          if (resolvedMode === 'track') {
            const markRow = node('div', 'jrn-a');
            const markBtn = button(markedAnchor ? `重新锁定时间点（当前 ${formatSecShort(markedAnchor.positionSec)}）` : '锁定此刻时间锚点', 'button', () => runMarkPlayhead());
            markBtn.disabled = submitting;
            markRow.append(markBtn);
            if (markedAnchor) {
              const clearMark = button('放弃时间锚点', 'button subtle', () => { markedAnchor = null; renderDialog(); });
              clearMark.disabled = submitting;
              markRow.append(clearMark);
            }
            editorSec.append(markRow);
          }
          if (!markedAnchor) {
            const captureLabel = node('label', 'relocate-check');
            const captureInput = node('input');
            captureInput.type = 'checkbox';
            captureInput.checked = capturePlayback;
            captureInput.disabled = submitting;
            captureInput.dataset.journalCapture = 'true';
            captureInput.addEventListener('change', () => { capturePlayback = Boolean(captureInput.checked); });
            captureLabel.append(captureInput, node('span', '', '记录此刻播放状态'));
            editorSec.append(captureLabel);
          }
        }

        const editorActions = node('div', 'jrn-a');
        editorActions.append(saveBtn);
        if (editing) {
          const cancelEdit = button('取消编辑', 'button', () => {
            editing = null;
            draftBody = typeof initialDraft === 'string' && !draftSaved ? initialDraft : '';
            capturePlayback = false;
            renderDialog();
          });
          cancelEdit.disabled = submitting;
          editorActions.append(cancelEdit);
        }
        editorSec.append(editorActions);
        syncCounter();
        body.append(editorSec);
        if (focusEditor) textarea.focus?.();
      }

      const listSec = section(resolvedMode === 'orphaned' ? '未关联档案列表' : '手帐记录');
      const countText = total > items.length ? `已加载 ${items.length} / ${total} 条` : `共 ${total} 条`;
      listSec.append(node('p', 'pre-summary', loadedOnce ? countText : '正在读取听音手帐…'));
      if (loadedOnce && !items.length) {
        listSec.append(paragraph(resolvedMode === 'orphaned' ? '暂无未关联的手帐档案。' : '还没有听音手帐记录。'));
      } else if (items.length) {
        const listEl = node('div', 'pre-list');
        for (const entry of items) {
          const card = node('div', 'pre-row');
          card.dataset.entryId = entry.entryId || '';
          const meta = node('div', 'pre-row-meta');
          const kindLabel = entry.targetKind === 'edition' ? '唱片' : '单曲';
          meta.append(node('strong', '', `${clean(entry.titleSnapshot, '未命名')} · ${kindLabel}`));
          const subParts = [
            clean(entry.artistSnapshot, ''),
            clean(entry.albumSnapshot, ''),
            clean(entry.updatedAt || entry.createdAt, ''),
            Number.isSafeInteger(entry.revision) ? `r${entry.revision}` : ''
          ].filter(Boolean);
          if (subParts.length) meta.append(node('small', '', subParts.join(' · ')));
          if (typeof entry.editionHint === 'string' && entry.editionHint.trim()) {
            meta.append(node('small', 'is-detected', `原版本提示：${entry.editionHint.trim()}`));
          }
          if (entry.orphaned === true) {
            const orphanEl = node('small', 'is-warn', '未关联档案（曲目已移除或文件已替换）');
            orphanEl.dataset.journalOrphan = 'true';
            meta.append(orphanEl);
          }
          const snapText = formatJournalSnapshot(entry.playbackSnapshot);
          if (snapText) meta.append(node('small', '', `回放快照：${snapText}`));
          if (entry.anchor && Number.isFinite(entry.anchor.positionSec)) {
            meta.append(node('small', 'is-detected', `时间锚点：${formatSecShort(entry.anchor.positionSec)}`));
          }
          const contentEl = node('p', 'jrn-b', entry.body || '');
          card.append(meta, contentEl);

          if (writable && entry.anchor && entry.orphaned !== true) {
            const replayRow = node('div', 'jrn-a');
            const btn0 = button('从此处复听', 'button', () => runReplayAnchor(entry, 0));
            const btn2 = button('提前 2 秒', 'button subtle', () => runReplayAnchor(entry, 2000));
            const btn5 = button('提前 5 秒', 'button subtle', () => runReplayAnchor(entry, 5000));
            btn0.disabled = submitting;
            btn2.disabled = submitting;
            btn5.disabled = submitting;
            replayRow.append(btn0, btn2, btn5);
            card.append(replayRow);
          }

          if (writable) {
            const rowActions = node('div', 'jrn-a');
            if (confirmDeleteId === entry.entryId) {
              const confirmBtn = button('确认删除', 'button danger', () => runDelete(entry));
              const cancelBtn = button('取消', 'button', () => { confirmDeleteId = null; renderDialog(); });
              confirmBtn.disabled = submitting;
              cancelBtn.disabled = submitting;
              rowActions.append(confirmBtn, cancelBtn);
            } else {
              const editBtn = button('编辑', 'button', () => {
                editing = entry;
                draftBody = entry.body || '';
                capturePlayback = false;
                confirmDeleteId = null;
                renderDialog({focusEditor: true});
              });
              const expMd = button('导出 MD', 'button', () => runExport('md', 'entry', entry.entryId));
              const expJson = button('导出 JSON', 'button', () => runExport('json', 'entry', entry.entryId));
              const delBtn = button('删除', 'button danger', () => { confirmDeleteId = entry.entryId; renderDialog(); });
              editBtn.disabled = submitting;
              expMd.disabled = submitting;
              expJson.disabled = submitting;
              delBtn.disabled = submitting;
              rowActions.append(editBtn, expMd, expJson, delBtn);
            }
            card.append(rowActions);
          }
          listEl.append(card);
        }
        listSec.append(listEl);
        if (nextCursor) {
          const moreBtn = button(loading ? '加载中…' : '加载更多', 'button', () => fetchEntries({cursor: nextCursor, append: true}));
          moreBtn.disabled = loading || submitting;
          listSec.append(moreBtn);
        }
      }
      body.append(listSec);
      const footerActions = node('div', 'dialog-actions');
      footerActions.append(button('关闭', 'button', resetDialog));
      body.append(footerActions);
    }

    await fetchEntries({append: false});
  }
  let m3u8ImportPending = false;
  async function importM3U8() {
    if (m3u8ImportPending) return null;
    if (!app.libraryWritable()) { notify('当前为只读状态，不能更改。'); return null; }
    m3u8ImportPending = true;
    try {
      const result = await invoke('playlist:importM3U8', {});
      if (!result) return null;
      if (result.library) updateLibrary(result.library);
      const summary = result.summary || {};
      const matched = Number(summary.matched) || 0;
      const missing = Number(summary.missing) || 0;
      const skipped = Number(summary.skipped) || 0;
      const playlist = result.playlist;
      const body = node('div');
      const nameText = playlist?.name ? `「${clean(playlist.name, '未命名播放列表')}」` : '';
      body.append(paragraph(`已导入播放列表${nameText}：已对应 ${matched} 首，失联 ${missing} 首${skipped ? `，忽略 ${skipped} 行` : ''}。`));
      if (missing > 0) body.append(paragraph('失联条目保留原路径，不会修改音频文件；后续入库同路径曲目后可自动接回。'));
      if (playlist?.id) {
        body.append(button('打开播放列表', 'button primary', () => {
          resetDialog();
          app.setView('playlists');
          app.openDetail({type: 'playlist', id: playlist.id, title: clean(playlist.name, '未命名播放列表'), subtitle: ''});
        }));
      }
      setDialog('导入 M3U8 结果', body);
      return result;
    } finally { m3u8ImportPending = false; }
  }
  const BATCH_STATUS_LABELS = Object.freeze({
    idle: '空闲',
    running: '分析中',
    yielded: '已让路等待',
    completed: '已完成',
    cancelled: '已取消',
    failed: '已中止'
  });
  const BATCH_YIELD_LABELS = Object.freeze({
    'exclusive-playback': '独占播放中，释放后自动继续',
    'abx-active': 'ABX 盲听中，结束后自动继续',
    'restricted-mode': '当前为只读或受限模式',
    shutdown: '应用正在退出'
  });
  let batchDialogTimer = null;
  function stopBatchDialogPolling() {
    if (batchDialogTimer !== null) {
      clearTimeout(batchDialogTimer);
      batchDialogTimer = null;
    }
  }
  async function openBatchDialog({trackIds = null, title = ''} = {}) {
    stopBatchDialogPolling();
    const body = node('div');
    const token = setDialog(title ? `后台批量分析 · ${clean(title, '')}` : '后台批量分析（独占让路）', body);
    const isCurrent = () => token === dialogRevision && $('dialog')?.open;
    const renderBatch = batch => {
      if (!isCurrent()) { stopBatchDialogPolling(); return; }
      body.replaceChildren();
      if (!batch) {
        body.append(paragraph('暂无法读取后台批量分析状态。', 'dialog-note'));
        return;
      }
      const statusText = BATCH_STATUS_LABELS[batch.status] || batch.status;
      const yieldText = batch.yieldReason ? `（${BATCH_YIELD_LABELS[batch.yieldReason] || batch.yieldReason}）` : '';
      const hasFailures = Number(batch.failed) > 0;
      body.append(paragraph(`状态：${statusText}${batch.status === 'completed' && hasFailures ? '（含失败项）' : ''}${yieldText}`));
      const unitLabel = batch.granularity === 'editions' ? '版本' : '轨';
      const memberSuffix = batch.granularity === 'editions' && Number(batch.membersTotal) > 0
        ? `（成员进度 ${batch.membersCompleted ?? 0}/${batch.membersTotal} 轨）`
        : '';
      body.append(paragraph(
        `总计 ${batch.total ?? 0} ${unitLabel}${memberSuffix} · 已保存 ${batch.completed ?? 0} · 已跳过 ${batch.skipped ?? 0} · 失败 ${batch.failed ?? 0} · 待处理 ${batch.remaining ?? 0}`,
        'dialog-note'
      ));
      body.append(paragraph(
        '仅由用户显式触发，单并发且独占播放/ABX 时立即让路；重启后不自动开扫，可显式恢复中断计划并以 SQLite 实际记录复核。',
        'dialog-note'
      ));
      if (Array.isArray(batch.errors) && batch.errors.length) {
        const errBox = node('details', 'diagnostics');
        errBox.append(node('summary', '', `失败摘要（${batch.errors.length} 项）`));
        for (const item of batch.errors) {
          errBox.append(paragraph(`错误码：${item.code || 'ERR_BATCH_ANALYZE'}`, 'dialog-note'));
        }
        body.append(errBox);
      }
      const actions = node('div', 'dialog-actions');
      const batchCancelAllowed = state.capabilities?.persistUIState === true &&
        state.library?.status?.readOnly !== true &&
        state.library?.status?.recovered !== true &&
        state.player?.readOnly !== true;
      const canCancel = (batch.status === 'running' || batch.status === 'yielded') && batchCancelAllowed;
      if (canCancel) {
        actions.append(button('取消本次批量分析', 'button', async () => {
          stopBatchDialogPolling();
          const res = await invoke('hifi:batchCancel', batch.jobId ? {jobId: batch.jobId} : {});
          if (res?.state) renderBatch(res.state);
        }));
      }
      if (!canCancel && batch.interruptedJob?.resumable && batchCancelAllowed) {
        actions.append(button(`恢复上次中断计划（${batch.interruptedJob.targetCount} 项）`, 'button primary', async () => {
          const resumed = await invoke('hifi:batchStart', {resumeJobId: batch.interruptedJob.jobId});
          if (resumed) renderBatch(resumed);
        }));
      }
      if (!canCancel && batchCancelAllowed) {
        actions.append(button('按发行版整碟分析', 'button', async () => {
          const startedEd = await invoke('hifi:batchStart', {granularity: 'editions'});
          if (startedEd) renderBatch(startedEd);
        }));
      }
      actions.append(button('刷新状态', 'button subtle', async () => {
        const next = await invoke('hifi:batchState', {}, {quiet: true});
        if (next) renderBatch(next);
      }));
      body.append(actions);
      const schedulePoll = lastGood => {
        stopBatchDialogPolling();
        batchDialogTimer = setTimeout(async () => {
          batchDialogTimer = null;
          if (!isCurrent()) return;
          const next = await invoke('hifi:batchState', {}, {quiet: true});
          if (!isCurrent()) return;
          if (next) renderBatch(next);
          else if (lastGood && (lastGood.status === 'running' || lastGood.status === 'yielded')) schedulePoll(lastGood);
        }, 1000);
      };
      if (batch.status === 'running' || batch.status === 'yielded') {
        schedulePoll(batch);
      } else {
        stopBatchDialogPolling();
      }
    };
    if (Array.isArray(trackIds) && trackIds.length) {
      const started = await invoke('hifi:batchStart', {trackIds}, {quiet: true});
      if (started) renderBatch(started);
      else if (isCurrent()) {
        const cur = await invoke('hifi:batchState', {}, {quiet: true});
        if (cur && (cur.status === 'running' || cur.status === 'yielded') && cur.jobId) {
          renderBatch(cur);
          body.append(paragraph('已有正在进行的批量分析任务。你可以继续等待，或确认取消旧任务并替换为本次分析。', 'dialog-note'));
          body.append(button('取消旧任务并启动本次分析', 'button', async () => {
            const replaced = await invoke('hifi:batchStart', {
              trackIds,
              replaceJobId: cur.jobId,
              replaceRevision: cur.revision
            });
            if (replaced) renderBatch(replaced);
          }));
        } else {
          body.replaceChildren(paragraph('未能启动后台批量分析，请确认当前不处于只读/恢复模式后重试。', 'dialog-note'));
        }
      }
    } else {
      const current = await invoke('hifi:batchState', {}, {quiet: true});
      renderBatch(current);
    }
  }
  function renderQualityView(content, qv, {onBack, onFilter, onSort, onOpenAlbum, onRegisterRoving}) {
    content.append(button('返回', 'back-button', onBack, 'back'));
    if (qv.storageStatus === 'unavailable') {
      content.append(paragraph('测量数据库当前不可用（原文件已保留，未统计为“已测量 0”）。', 'dialog-note'));
    }
    const filterRow = node('div', 'quality-filter-bar');
    filterRow.setAttribute('role', 'group');
    filterRow.setAttribute('aria-label', '成色筛选');
    const s = qv.summary || {missingCover: 0, smallCover: 0, missingYear: 0, measured: 0, clippingRisk: 0, preEmphasisPending: 0};
    const filters = [
      ['issues', '待整理'],
      ['missing-cover', `缺封面${s.missingCover ? ` (${s.missingCover})` : ''}`],
      ['small-cover', `封面偏小${s.smallCover ? ` (${s.smallCover})` : ''}`],
      ['missing-year', `缺年份${s.missingYear ? ` (${s.missingYear})` : ''}`],
      ['clipping-risk', `削波风险${s.clippingRisk ? ` (${s.clippingRisk})` : ''}`],
      ['pre-emphasis', `预加重待确认${s.preEmphasisPending ? ` (${s.preEmphasisPending})` : ''}`],
      ['measured', `已有测量${s.measured ? ` (${s.measured})` : ''}`],
      ['all', '全部']
    ];
    for (const [key, label] of filters) {
      const pill = node('button', `facet-pill${qv.filter === key ? ' active' : ''}`, label);
      pill.type = 'button';
      pill.setAttribute('aria-pressed', String(qv.filter === key));
      pill.addEventListener('click', () => { if (qv.filter !== key) onFilter(key); });
      filterRow.append(pill);
    }
    content.append(filterRow);
    const sortRow = node('div', 'quality-filter-bar');
    sortRow.setAttribute('role', 'group');
    sortRow.setAttribute('aria-label', '成色排序');
    const currentSort = qv.sort || 'default';
    for (const [sortKey, sortLabel] of [
      ['default', '默认顺序'],
      ['lufs', '响度 LUFS'],
      ['truePeak', '最高真峰 dBTP'],
      ['dr', '自定义 DR (still-dr-3s-p95-p10-v1)'],
      ['album', '专辑名']
    ]) {
      const pill = node('button', `facet-pill${currentSort === sortKey ? ' active' : ''}`, sortLabel);
      pill.type = 'button';
      pill.setAttribute('aria-pressed', String(currentSort === sortKey));
      pill.addEventListener('click', () => { if (currentSort !== sortKey) onSort?.(sortKey); });
      sortRow.append(pill);
    }
    if (state.capabilities?.persistUIState === true && app.libraryWritable()) {
      const batchTargets = [];
      const seenEditions = new Set();
      for (const item of qv.items || []) {
        if (item.editionKey && !seenEditions.has(item.editionKey)) {
          seenEditions.add(item.editionKey);
          for (const tr of app.tracks()) {
            if (tr.editionKey === item.editionKey && tr.valid !== false && tr.supported !== false && tr.id) batchTargets.push(tr.id);
          }
        } else if (item.sampleTrackId) {
          batchTargets.push(item.sampleTrackId);
        }
      }
      if (batchTargets.length) {
        sortRow.append(button(`分析当前结果 (${Math.min(batchTargets.length, 500)})`, 'button subtle', () => {
          void openBatchDialog({trackIds: batchTargets.slice(0, 500), title: '成色筛查结果'});
        }, 'lab'));
      }
      sortRow.append(button('查看批量状态', 'button subtle', () => { void openBatchDialog(); }));
    }
    content.append(sortRow);
    if (qv.loading) { content.append(app.empty('正在读取成色信息', '仅读取已有曲库与本地缓存，不扫描音频。', 'status')); return; }
    if (qv.error) { content.append(app.empty('无法读取成色信息', qv.error, 'status')); return; }
    if (!qv.items.length) { content.append(app.empty('还没有可筛的问题', '', 'status')); return; }
    const listEl = node('div', 'quality-list');
    const issueLabel = {
      'missing-cover': '缺封面',
      'small-cover': '封面偏小',
      'missing-year': '缺年份',
      'clipping-risk': '削波风险',
      'pre-emphasis': '预加重待确认'
    };
    for (const item of qv.items) {
      const row = node('div', 'list-row quality-row');
      const name = clean(item.album || item.title, '未知专辑');
      const artist = clean(item.artist, '未知艺术家');
      const open = titled(node('button', 'list-open'), `${name} · ${artist}`);
      open.type = 'button';
      const art = node('span', 'list-icon');
      const ref = item.sampleTrackId ? app.coverReference([item.sampleTrackId]) : {};
      app.cover(art, ref.resolve?.() || item.coverThumbnailUrl || item.coverUrl || '', 'album', ref);
      const copy = node('span', 'list-copy');
      const reasons = (Array.isArray(item.issues) ? item.issues : []).map(code => (
        code === 'small-cover' && Number(item.coverWidth) > 0 && Number(item.coverHeight) > 0
          ? `封面偏小 (${item.coverWidth}×${item.coverHeight})`
          : (issueLabel[code] || code)
      ));
      if (Number.isFinite(Number(item.lufs)) || Number.isFinite(Number(item.truePeak)) || Number.isFinite(Number(item.drScore))) {
        const metricParts = [];
        if (Number.isFinite(Number(item.lufs))) metricParts.push(`${Number(item.lufs).toFixed(1)} LUFS`);
        if (Number.isFinite(Number(item.truePeak))) metricParts.push(`最高 ${Number(item.truePeak).toFixed(1)} dBTP`);
        if (Number.isFinite(Number(item.drScore))) metricParts.push(`DR ${Number(item.drScore).toFixed(1)}`);
        if (Number.isInteger(item.measuredCount) && Number.isInteger(item.trackCount) && item.trackCount > 1) {
          metricParts.push(`已测 ${item.measuredCount}/${item.trackCount}`);
        }
        reasons.push(`${metricParts.join(' / ')}${item.stale ? '（已过期）' : ''}`);
      } else if (item.isDsd) {
        reasons.push('DSD · 未做 PCM 测量');
      }
      copy.append(node('strong', '', name), node('small', '', [artist, reasons.join(' · ') || '完整'].filter(Boolean).join(' · ')));
      const chevron = icon('chevron');
      chevron.setAttribute('class', 'icon list-chevron');
      open.append(art, copy, chevron);
      const targetKey = item.editionKey || `${item.album || ''}\u0000${item.artist || ''}`;
      open.addEventListener('click', () => onOpenAlbum({type: 'album', key: targetKey, title: name, subtitle: artist}));
      row.append(open);
      listEl.append(row);
      onRegisterRoving?.({key: `quality:${targetKey}`, controls: [open]});
    }
    content.append(listEl);
  }
  async function exportPlaylistM3U8(list) {
    if (!list?.id) return null;
    if (!app.libraryWritable()) { notify('当前为只读状态，不能更改。'); return null; }
    const result = await invoke('playlist:exportM3U8', {playlistId: list.id});
    if (!result || result.saved !== true) return result;
    const total = Number(result.exportedCount) || 0;
    const missing = Number(result.missingCount) || 0;
    notify(`已导出 M3U8（共 ${total} 首${missing ? `，含 ${missing} 首失联` : ''}）。`);
    return result;
  }
  function openPlaylistMenu(id, anchor = null) {
    const list = app.playlists().find(item => item.id === id);
    if (!list) return;
    const writable = app.libraryWritable();
    app.openContextMenu({
      title: clean(list.name, '未命名播放列表'),
      actions: [
        {label: '导出 M3U8…', icon: 'external', disabled: !writable, run: () => exportPlaylistM3U8(list)},
        {label: '重命名', icon: 'edit', dividerBefore: true, disabled: !writable, run: () => playlistNameDialog(list)},
        {label: '删除列表', icon: 'trash', danger: true, disabled: !writable, run: () => confirmDeletePlaylist(list)}
      ],
      anchor
    });
  }
  function openCollectionMenu({title, tracks = [], detail = null, onPlay = null, canPlay = null, anchor = null} = {}) {
    const ordered = Array.isArray(tracks) ? tracks.filter(Boolean) : [];
    const playableIds = ordered.filter(t => t.valid !== false && t.supported !== false && t.id).map(t => t.id);
    const validIds = ordered.filter(t => t.valid !== false && t.id).map(t => t.id);
    const menuTitle = clean(title, '合集');
    const writable = app.libraryWritable();
    const actions = [
      {label: '播放', icon: 'play', disabled: (typeof canPlay === 'boolean' ? !canPlay : !app.localAvailable()) || !playableIds.length || typeof onPlay !== 'function', run: () => onPlay()},
      {label: '全部加入临时队列', icon: 'queue', disabled: !app.localAvailable() || !playableIds.length, run: () => addTracksToQueue(playableIds)},
      {label: '全部添加到播放列表…', icon: 'playlist', disabled: !writable || !validIds.length, run: () => choosePlaylistForTracks(validIds, menuTitle)}
    ];
    if (detail?.type === 'playlist') {
      const list = app.playlists().find(item => item.id === detail.id);
      if (list) {
        actions.push(
          {label: '导出 M3U8…', icon: 'external', dividerBefore: true, disabled: !writable, run: () => exportPlaylistM3U8(list)},
          {label: '重命名', icon: 'edit', disabled: !writable, run: () => playlistNameDialog(list)},
          {label: '删除列表', icon: 'trash', danger: true, disabled: !writable, run: () => confirmDeletePlaylist(list)}
        );
      }
    }
    if (detail?.type !== 'playlist' && ordered.some(t => typeof t?.assetId === 'string' && t.assetId)) {
      actions.push({label: '管理版本分组…', icon: 'album', dividerBefore: true, run: () => openEditionManagerDialog({tracks: ordered, title: menuTitle})});
      if (detail?.type === 'album' && typeof detail.key === 'string' && detail.key) {
        const otherEditions = listOtherEditions(detail.key);
        if (otherEditions.length) {
          actions.push({
            label: '与其他发行版对照…', icon: 'lab',
            run: () => { void openEditionComparisonDialog({leftEditionKey: detail.key, title: menuTitle}); }
          });
        }
      }
      const allOrderIds = ordered.filter(t => t && t.id).map(t => t.id);
      if (allOrderIds.length > 1) {
        actions.push({
          label: '连续性只读预检…', icon: 'signal',
          run: async () => {
            const reqRev = dialogRevision;
            const preview = await invoke('library:continuityPreview', {trackIds: allOrderIds});
            if (!preview || reqRev !== dialogRevision) return;
            openContinuityPreviewDialog(preview, menuTitle);
          }
        });
      }
      if (playableIds.length && state.capabilities?.persistUIState === true && app.libraryWritable()) {
        actions.push({
          label: '后台批量分析（独占让路）…', icon: 'lab',
          run: () => { void openBatchDialog({trackIds: playableIds, title: menuTitle}); }
        });
      }
      if (hasPreEmphasisCandidates(ordered)) {
        actions.push({label: preEmphasisWritable() ? '预加重确认…' : '预加重确认（只读）…', icon: 'status', run: () => openPreEmphasisDialog({tracks: ordered, title: menuTitle})});
      }
      if (journalEnabled()) {
        const isSingleTrack = detail?.type !== 'album' && ordered.length === 1;
        actions.push({
          label: journalWritable() ? '听音手帐…' : '听音手帐（只读）…', icon: 'edit',
          run: () => openJournalDialog(isSingleTrack
            ? {mode: 'track', track: ordered[0], title: clean(ordered[0].title, menuTitle)}
            : {mode: 'edition', editionKey: detail?.type === 'album' ? detail.key : resolveJournalEditionKey(ordered), tracks: ordered, title: menuTitle})
        });
      }
    }
    app.openContextMenu({title: menuTitle, actions, anchor});
  }
  function openMultiTrackMenu(selectedTracks = [], {anchor = null, onDone = null} = {}) {
    const list = (Array.isArray(selectedTracks) ? selectedTracks : []).filter(Boolean);
    if (!list.length) return;
    const playableIds = list.filter(t => t.valid !== false && t.supported !== false && t.id).map(t => t.id);
    const validIds = list.filter(t => t.valid !== false && t.id).map(t => t.id);
    const writable = app.libraryWritable();
    const actions = [
      {label: '全部加入临时队列', icon: 'queue', disabled: !app.localAvailable() || !playableIds.length, run: async () => { const r = await addTracksToQueue(playableIds); if (r) onDone?.(); }},
      {label: '全部添加到播放列表…', icon: 'playlist', disabled: !writable || !validIds.length, run: () => choosePlaylistForTracks(validIds, `已选 ${validIds.length} 首曲目`)},
      {label: '从曲目库移除', icon: 'trash', danger: true, dividerBefore: true, disabled: !writable, run: () => confirmRemoveTracks(list, {onRemoved: onDone})}
    ];
    if (list.some(t => typeof t?.assetId === 'string' && t.assetId)) {
      actions.push({label: '管理版本分组…', icon: 'album', run: () => openEditionManagerDialog({tracks: list, onDone})});
      const selectedOrderIds = list.filter(t => t && t.id).map(t => t.id);
      if (selectedOrderIds.length > 1) {
        actions.push({
          label: '连续性只读预检…', icon: 'signal',
          run: async () => {
            const preview = await invoke('library:continuityPreview', {trackIds: selectedOrderIds});
            if (preview) openContinuityPreviewDialog(preview, `已选 ${selectedOrderIds.length} 首`);
          }
        });
      }
      if (playableIds.length && state.capabilities?.persistUIState === true && app.libraryWritable()) {
        actions.push({
          label: '后台批量分析（独占让路）…', icon: 'lab',
          run: () => { void openBatchDialog({trackIds: playableIds, title: `已选 ${playableIds.length} 首`}); }
        });
      }
      if (hasPreEmphasisCandidates(list)) {
        actions.push({label: preEmphasisWritable() ? '预加重确认…' : '预加重确认（只读）…', icon: 'status', run: () => openPreEmphasisDialog({tracks: list, onDone})});
      }
    }
    app.openContextMenu({title: `已选 ${list.length} 首曲目`, anchor, actions});
  }
  $('createPlaylist').addEventListener('click', () => playlistNameDialog(null), listenerOptions);

  async function showQueue() {
    const body = node('div'); body.append(paragraph('正在读取队列…'));
    const token = setDialog('本地临时队列', body, settingsBackOptions());
    const result = await invoke('queue:list', {}, {quiet: true});
    if (token !== dialogRevision) return;
    renderQueue(body, result, token);
  }
  function renderQueue(body, queue, token, isCurrent = () => token === dialogRevision) {
    if (!isCurrent()) return;
    body.replaceChildren();
    if (!queue) {
      body.append(paragraph('无法读取队列。请检查播放器连接后重试。'));
      return;
    }
    const items = Array.isArray(queue.items) ? queue.items : [];
    body.append(paragraph('本地临时队列独立于保存的播放列表。'));
    if (!items.length) body.append(paragraph('队列是空的。可从曲目操作中添加。'));
    items.forEach((item, index) => {
      const row = node('div', 'queue-item'), copy = node('span', 'list-copy');
      copy.append(node('strong', '', clean(item.title, '未知标题')), node('small', '', clean(item.artist, '未知艺术家')));
      const remove = button('', 'row-action', async () => {
        const latest = await invoke('queue:list');
        if (!isCurrent() || !latest) return;
        const signature = value => JSON.stringify((value.items || []).map(entry => [entry.index ?? null, entry.playlistId ?? null, entry.itemIndex ?? null, entry.trackId ?? null, entry.path ?? null, entry.subsong ?? null, entry.title ?? null, entry.artist ?? null]));
        if (signature(latest) !== signature(queue)) {
          renderQueue(body, latest, token, isCurrent); notify('队列已改变，请重新选择要移除的曲目。'); return;
        }
        const result = await invoke('queue:remove', {index: item.index ?? index, selectionToken: latest.selectionToken});
        if (result) {
          void extensions.drawer?.refreshQueue?.();
          renderQueue(body, result, token, isCurrent);
        }
      }, 'close');
      remove.title = '从队列移除'; remove.setAttribute('aria-label', `从队列移除 ${clean(item.title, '未知标题')}`);
      row.append(copy, remove); body.append(row);
    });
    if (items.length) {
      const actions = node('div', 'dialog-actions');
      actions.append(button('清空队列', 'button', async () => {
        const result = await invoke('queue:clear');
        if (result) {
          void extensions.drawer?.refreshQueue?.();
          renderQueue(body, result, token, isCurrent);
        }
      }));
      body.append(actions);
    }
  }
  $('queueButton').addEventListener('click', showQueue, listenerOptions);

  const CONTEXT_REVALIDATE_MS = 10000, CONTEXT_LEGACY_MS = 2000;
  const CONTEXT_RETRY_DELAYS = [100, 250, 500, 1000, 1000];
  const CONTEXT_RETRY_REASONS = new Set(['context-busy', 'context-changed', 'context-timeout']);
  let contextRevision = 0, currentPlaybackContext = null, contextKey = '', lastContextOccurrence = null;
  let contextLoading = false, contextTimer = null;
  const contextReads = new Set();
  let renderedContextSignature = '', renderedContext = null, contextFocus = null, lastLockedContextAnchor = '';
  const renderedContextRows = new Map();
  let markedContextRow = null, markedContextStatus = null, markedContextState = '';
  function playbackContextKey(player = state.player) {
    const list = player.source === 'local' ? player.playbackList : null;
    return player.source === 'local' ? JSON.stringify([app.browseTrackKey(player), player.generation, list?.id, list?.index,
      player.available === true, player.stale === true, player.playbackOrder?.id]) : '';
  }
  function canSelectLocalContext(result) {
    return result?.source === 'local' && state.player.source === 'local' && state.player.available === true && state.player.stale !== true &&
      result.capabilities?.select === true &&
      typeof result.selectionToken === 'string' && result.selectionToken.length > 0 && Number.isSafeInteger(result.generation) &&
      result.generation >= 0 && result.generation === state.player.generation;
  }
  function canSelectContext(result) {
    return canSelectLocalContext(result);
  }
  function rememberContextFocus(body) {
    const active = document.activeElement;
    if (active?.parentElement === body && active.tagName === 'BUTTON' && active.classList.contains('context-row')) {
      contextFocus = {element: active, contextId: body.dataset.contextId, key: active.dataset.key, index: active.dataset.index};
    }
  }
  function restoreContextFocus(target = $('cabinQueue')) {
    const active = document.activeElement, saved = contextFocus;
    contextFocus = null;
    if (saved && (!active || active === document.body || active === saved.element)) target.focus({preventScroll: true});
  }
  async function selectContextItem(body, row, result, item) {
    const latest = currentPlaybackContext, key = playbackContextKey();
    if (!state.immersive || body.hidden || row.parentElement !== body || !key || key !== contextKey || app.isPlaybackPending() ||
        !canSelectContext(latest) || result.generation !== latest.generation || result.contextId !== latest.contextId ||
        result.selectionToken !== latest.selectionToken) return;
    await app.playRequest(row, {source: 'local', selectionToken: result.selectionToken, itemIndex: item.index, generation: result.generation});
    if (state.immersive && !body.hidden && key === playbackContextKey() && !contextLoading && !app.isPlaybackPending()) void loadPlaybackContext(false);
  }
  function paintContextOccurrence(body, index, occurrence, {forceLock = false, instant = false} = {}) {
    const entry = renderedContextRows.get(index), row = entry?.element || null;
    const status = row && ['playing', 'paused'].includes(state.player.state) ? state.player.state : '';
    if (row !== markedContextRow || status !== markedContextState) {
      markedContextRow?.classList.remove('current');
      markedContextRow?.removeAttribute('aria-current');
      markedContextStatus?.remove();
      markedContextRow = row; markedContextState = status; markedContextStatus = null;
      if (row) {
        row.classList.add('current'); row.setAttribute('aria-current', 'true');
        if (status) {
          const playing = status === 'playing';
          markedContextStatus = node('span', 'context-status');
          markedContextStatus.append(icon(playing ? 'still' : 'pause'), node('span', 'sr-only', playing ? '正在播放' : '已暂停'));
          row.append(markedContextStatus);
        }
      }
    }
    const anchor = entry ? JSON.stringify([renderedContext?.source, renderedContext?.playlist?.id, index, entry.trackId, occurrence]) : '';
    if (anchor && (forceLock || anchor !== lastLockedContextAnchor) &&
        app.scrollTrackIntoView(body, row, !instant && Boolean(lastLockedContextAnchor))) lastLockedContextAnchor = anchor;
  }
  function localOccurrenceProof(player) {
    const occurrence = player.playbackOccurrence, list = player.playbackList;
    return player.source === 'local' && player.available === true && player.stale !== true && typeof occurrence === 'string' &&
      /^[0-9a-f]{64}$/.test(occurrence) && typeof list?.id === 'string' && list.id && Number.isSafeInteger(list.index) && list.index >= 0 &&
      Number.isSafeInteger(player.generation) && player.generation >= 0 ? occurrence : null;
  }
  function paintLocalPlayerOccurrence(body, player) {
    const list = player.playbackList, id = player.currentTrackId || player.currentTrack?.id;
    const occurrence = localOccurrenceProof(player);
    if (body.hidden || !occurrence || renderedContext?.source !== 'local' ||
        renderedContext.generation !== player.generation || renderedContext.playlist?.id !== list.id) return;
    // Player status can identify an occurrence in the cached rows. Selection and neighbors still use the verified context.
    const current = renderedContext.currentIndex === list.index && renderedContext.playbackOccurrence === occurrence;
    const index = current || (id && renderedContextRows.get(list.index)?.trackId === id) ? list.index : null;
    paintContextOccurrence(body, index, occurrence);
  }
  function renderPlaybackContext(body, result, {forceLock = false, instant = false} = {}) {
    const items = Array.isArray(result?.items) ? result.items.filter(item => item && typeof item === 'object') : [];
    const selectable = canSelectContext(result);
    const ready = result?.status === 'ready';
    const resultStatus = $('contextResultStatus'), count = ready && Number.isSafeInteger(result.total) && Number.isSafeInteger(result.offset) ?
      `当前播放列表，${result.total} 首，显示第 ${result.offset + 1} 至 ${result.offset + items.length} 首` :
      ready ? `当前播放列表，${items.length} 首` : '当前播放列表暂不可用';
    if (resultStatus.textContent !== count) resultStatus.textContent = count;
    const signature = JSON.stringify([result?.source, result?.status, result?.contextId, result?.generation, result?.playlist?.name,
      result?.selectionToken, selectable, items.map(item => [item.key, item.index, item.trackId, item.title, item.artist, item.coverUrl, item.playable])]);
    renderedContext = ready ? result : null;
    if (signature === renderedContextSignature && body.children.length) {
      paintContextOccurrence(body, result?.currentIndex, result?.playbackOccurrence, {forceLock, instant});
      return;
    }
    renderedContextSignature = signature; const scroll = body.scrollTop;
    renderedContextRows.clear(); paintContextOccurrence(body, null);
    rememberContextFocus(body);
    app.clearContent(body);
    body.dataset.contextId = result?.contextId || '';
    if (!ready) {
      lastLockedContextAnchor = '';
      body.append(node('p', 'context-empty', result?.status === 'unknown' ? '暂无播放列表' : '暂时无法读取'));
      body.append(button('重试', 'text-button context-retry', () => loadPlaybackContext(true), 'refresh'));
      restoreContextFocus(); return;
    }
    if (!items.length) { lastLockedContextAnchor = ''; body.append(node('p', 'context-empty', '列表为空')); restoreContextFocus(); return; }
    let focusedRow;
    const rows = [];
    for (const item of items) {
      const canPlay = selectable && item.playable === true && Number.isSafeInteger(item.index) && item.index >= 0;
      const row = node(canPlay ? 'button' : 'div', 'context-row');
      row.dataset.key = String(item.key || '');
      row.dataset.index = String(item.index ?? '');
      if (Number.isSafeInteger(item.index)) renderedContextRows.set(item.index, {element: row, trackId: item.trackId});
      if (canPlay) {
        row.type = 'button';
        row.addEventListener('click', () => selectContextItem(body, row, result, item));
        if (contextFocus?.contextId === body.dataset.contextId && contextFocus.key === row.dataset.key && contextFocus.index === row.dataset.index) focusedRow = row;
      }
      const art = node('span', 'track-cover context-cover'), title = node('span', 'context-title', clean(item.title, '未知标题'));
      app.cover(art, item.coverUrl); title.title = [clean(item.title, '未知标题'), item.artist].filter(Boolean).join(' · ');
      row.append(art, title);
      rows.push(row);
    }
    if (typeof document.createDocumentFragment === 'function') {
      const fragment = document.createDocumentFragment();
      fragment.append(...rows);
      body.append(fragment);
    } else body.append(...rows);
    body.scrollTop = scroll;
    paintContextOccurrence(body, result.currentIndex, result.playbackOccurrence, {forceLock, instant});
    restoreContextFocus(focusedRow);
  }
  function showContextLoading(body, source) {
    if (body.hidden || renderedContext?.source === source) return;
    renderedContextSignature = ''; renderedContext = null; lastLockedContextAnchor = '';
    renderedContextRows.clear(); paintContextOccurrence(body, null);
    rememberContextFocus(body);
    app.clearContent(body, node('p', 'context-empty', '读取中…'));
  }
  function clearContextTimer() {
    if (contextTimer !== null) { clearTimeout(contextTimer); contextTimer = null; }
  }
  function scheduleContextRead(delay, attempt = 0) {
    if (lifecycleController?.signal?.aborted) return;
    const token = contextRevision;
    contextTimer = setTimeout(() => {
      contextTimer = null;
      if (lifecycleController?.signal?.aborted || token !== contextRevision || !state.immersive || contextKey !== playbackContextKey()) return;
      if (app.isPlaybackPending()) scheduleContextRead(CONTEXT_LEGACY_MS, attempt);
      else void loadPlaybackContext(false, attempt);
    }, delay);
  }
  function followConfirmedContext(result) {
    if (!Number.isSafeInteger(result.currentIndex)) return;
    const item = Array.isArray(result.items) ? result.items.find(entry => entry?.index === result.currentIndex) : null;
    const occurrence = {index: result.currentIndex, playlist: result.playlist?.id, proof: result.playbackOccurrence, trackId: item?.trackId};
    // Keep the last confirmed occurrence through transient failures for legacy backends.
    const previous = lastContextOccurrence;
    lastContextOccurrence = occurrence;
    if (!previous) return;
    const compareTrack = previous.proof && occurrence.proof ? 'proof' : 'trackId';
    if (previous.index !== occurrence.index || ['playlist', compareTrack].some(field =>
      previous[field] && occurrence[field] && previous[field] !== occurrence[field])) {
      app.cancelSeekPreview(); follow = true; renderLyrics();
    }
  }
  async function loadPlaybackContext(clearFirst = true, attempt = 0) {
    if (lifecycleController?.signal?.aborted || !state.immersive) return;
    clearContextTimer();
    const source = state.player.source, body = $('cabinQueueBody');
    const key = playbackContextKey(), token = ++contextRevision;
    contextKey = key; contextLoading = Boolean(key);
    if (clearFirst) { currentPlaybackContext = null; glass?.contextChanged(null); }
    if (!key) {
      lastContextOccurrence = null; lastLockedContextAnchor = '';
      if (!body.hidden) renderPlaybackContext(body, {status: 'unknown'});
      return;
    }
    if (clearFirst) showContextLoading(body, source);
    if (contextReads.has(source)) return;
    contextReads.add(source);
    const isCurrent = () => !lifecycleController?.signal?.aborted && token === contextRevision && state.immersive && key === playbackContextKey();
    const result = await invoke('player:context', {source}, {quiet: true, isCurrent}).finally(() => contextReads.delete(source));
    if (!isCurrent()) {
      if (!lifecycleController?.signal?.aborted && state.immersive && contextLoading && state.player.source === source) void loadPlaybackContext(false);
      return;
    }
    const player = state.player;
    const generationMatches = !Number.isInteger(result?.generation) || !Number.isInteger(player.generation) || result.generation === player.generation;
    const list = player.playbackList;
    const listMatches = source !== 'local' || !list?.id || !result?.playlist?.id || (result.playlist.id === list.id &&
      (!Number.isSafeInteger(list.index) || !Number.isSafeInteger(result.currentIndex) || result.currentIndex === list.index));
    const occurrenceMatches = source === 'local' ? !result?.playbackOccurrence || !player.playbackOccurrence || result.playbackOccurrence === player.playbackOccurrence :
      !Number.isSafeInteger(result?.currentIndex) || !Number.isSafeInteger(player.queuePosition) || result.currentIndex === player.queuePosition;
    const matches = generationMatches && listMatches && occurrenceMatches;
    const retryable = result?.source === source && (!matches || CONTEXT_RETRY_REASONS.has(result.reason));
    if (retryable) {
      if (currentPlaybackContext) { currentPlaybackContext = null; glass?.contextChanged(null); }
      if (attempt < CONTEXT_RETRY_DELAYS.length) {
        scheduleContextRead(CONTEXT_RETRY_DELAYS[attempt], attempt + 1);
        return;
      }
      if (renderedContext?.source === source) {
        contextLoading = false;
        $('contextResultStatus').textContent = '正在确认当前播放列表';
        scheduleContextRead(CONTEXT_REVALIDATE_MS, attempt);
        return;
      }
    }
    contextLoading = false;
    const valid = result?.source === source && matches ? result : null;
    currentPlaybackContext = valid?.status === 'ready' ? valid : null;
    if (currentPlaybackContext) followConfirmedContext(currentPlaybackContext);
    glass?.contextChanged(currentPlaybackContext);
    if (!body.hidden) renderPlaybackContext(body, valid);
    const proof = localOccurrenceProof(player);
    const legacy = source === 'local' && player.available === true && (!proof || (currentPlaybackContext &&
      (proof !== valid.playbackOccurrence || valid.playlist?.id !== list.id || valid.currentIndex !== list.index || valid.generation !== player.generation)));
    const delay = !retryable && legacy ? CONTEXT_LEGACY_MS : CONTEXT_REVALIDATE_MS;
    scheduleContextRead(delay, currentPlaybackContext ? 0 : CONTEXT_RETRY_DELAYS.length);
  }
  function selectCabin(target) {
    const mode = target === true ? 'queue' : target === false ? 'lyrics' : (['lyrics', 'queue', 'acoustic'].includes(target) ? target : 'lyrics');
    const isLyrics = mode === 'lyrics', isQueue = mode === 'queue', isAcoustic = mode === 'acoustic';
    $('cabinLyrics')?.classList.toggle('active', isLyrics); $('cabinLyrics')?.setAttribute('aria-pressed', String(isLyrics));
    $('cabinQueue')?.classList.toggle('active', isQueue); $('cabinQueue')?.setAttribute('aria-pressed', String(isQueue));
    $('cabinAcoustic')?.classList.toggle('active', isAcoustic); $('cabinAcoustic')?.setAttribute('aria-pressed', String(isAcoustic));
    $('lyricsColumn').hidden = !isLyrics;
    $('cabinQueueBody').hidden = !isQueue;
    if ($('cabinAcousticBody')) $('cabinAcousticBody').hidden = !isAcoustic;
    if (isAcoustic) extensions.acousticStage?.mount?.();
    else extensions.acousticStage?.unmount?.();
    syncLyricFrame();
    if (isLyrics) { contextFocus = null; paintLyrics(); return; }
    if (isAcoustic) return;
    lastLockedContextAnchor = '';
    const body = $('cabinQueueBody');
    if (currentPlaybackContext) renderPlaybackContext(body, currentPlaybackContext, {forceLock: true, instant: true});
    else { showContextLoading(body, state.player.source); paintLocalPlayerOccurrence(body, state.player); }
    if (!contextLoading && !currentPlaybackContext) void loadPlaybackContext(true);
  }
  $('cabinLyrics').addEventListener('click', () => selectCabin('lyrics'), listenerOptions);
  $('cabinQueue').addEventListener('click', () => selectCabin('queue'), listenerOptions);
  $('cabinAcoustic')?.addEventListener('click', () => selectCabin('acoustic'), listenerOptions);
  $('immersiveFullscreen')?.addEventListener('click', () => {
    if (document.fullscreenElement) void document.exitFullscreen?.()?.catch?.(() => {});
    else void document.documentElement?.requestFullscreen?.()?.catch?.(() => {});
  }, listenerOptions);

  async function settingPatch(sectionName, key, value) {
    const result = await invoke('settings:update', {patch: {[sectionName]: {[key]: value}}});
    if (result) app.applySettings(result);
    return result;
  }
  function switchRow(labelText, sectionName, key, fallback = false) {
    const label = node('label', 'switch-row'), input = node('input'), text = node('span', '', labelText);
    input.type = 'checkbox'; input.checked = state.settings[sectionName]?.[key] ?? fallback;
    input.addEventListener('change', async () => {
      const origVisible = state.settings.lyrics?.showOriginal ?? true;
      const transVisible = state.settings.lyrics?.showTranslation ?? true;
      if (sectionName === 'lyrics' && !input.checked && ((key === 'showOriginal' && !transVisible) || (key === 'showTranslation' && !origVisible))) {
        input.checked = true; notify('请至少保留原文或译文中的一种。'); return;
      }
      const result = await settingPatch(sectionName, key, input.checked);
      if (!result) input.checked = state.settings[sectionName]?.[key] ?? fallback;
    });
    label.append(input, text); return label;
  }
  const lyricCssProp = {fontSize: ['--lyric-font-size', 'px'], translationSize: ['--translation-size', 'px'], lineHeight: ['--lyric-line-height', '']};
  function rangeRow(labelText, key, min, max, step, fallback, suffix = '') {
    const row = node('div', 'dialog-row'), label = node('label', '', labelText), input = node('input'), output = node('output');
    input.type = 'range'; input.min = String(min); input.max = String(max); input.step = String(step); input.value = String(state.settings.lyrics?.[key] ?? fallback);
    label.htmlFor = `setting-${key}`; input.id = label.htmlFor; output.textContent = `${input.value}${suffix}`;
    app.paintRange?.(input);
    const preview = value => {
      const prop = lyricCssProp[key];
      if (prop) $('lyricsBody').style.setProperty(prop[0], `${value}${prop[1]}`);
    };
    input.addEventListener('input', () => {
      output.textContent = `${input.value}${suffix}`;
      app.paintRange?.(input);
      preview(input.value);
    });
    input.addEventListener('change', async () => {
      const result = await settingPatch('lyrics', key, Number(input.value));
      if (!result) {
        input.value = String(state.settings.lyrics?.[key] ?? fallback);
        output.textContent = `${input.value}${suffix}`;
        app.paintRange?.(input);
        preview(input.value);
      }
    });
    row.append(label, input, output); return row;
  }
  let syncDialogTiming = null;
  function showLyricSettings() {
    const backOptions = settingsBackOptions();
    const body = node('div'), display = section('歌词显示'), toggles = node('div', 'switch-pair');
    let owner, paintTiming = null;
    syncDialogTiming = null;
    toggles.append(switchRow('显示原文', 'lyrics', 'showOriginal', true), switchRow('显示译文', 'lyrics', 'showTranslation', true));
    display.append(rangeRow('原文字号', 'fontSize', 14, 72, 1, 30, ' px'), rangeRow('译文字号', 'translationSize', 10, 48, 1, 18, ' px'), rangeRow('行距', 'lineHeight', 1, 3, 0.05, 1.75), toggles);
    const timing = section('当前曲目时间');
    const id = currentTrackId();
    if (id) {
      const row = node('div', 'dialog-row'), label = node('label', '', '偏移（毫秒）'), input = node('input');
      input.type = 'number'; input.min = '-600000'; input.max = '600000'; input.step = '50'; input.value = ''; input.disabled = true; input.placeholder = '读取中';
      label.htmlFor = 'lyricOffset'; input.id = 'lyricOffset'; row.append(label, input);
      const apply = button('应用', 'button', async () => {
        if (!sameTrack(id)) return;
        const offsetMs = Number(input.value);
        if (!Number.isFinite(offsetMs) || Math.abs(offsetMs) > 600000) { notify('偏移须在 -600000 至 600000 毫秒之间。'); return; }
        setOffset(id, offsetMs); input.value = String(Number(lyricDocument?.offsetMs) || 0);
      }); apply.disabled = true; row.append(apply);
      input.addEventListener('keydown', event => { if (event.key === 'Enter' && !apply.disabled) { event.preventDefault(); apply.click(); } });
      const quick = node('div', 'lyric-timing-quick');
      const quickSteps = [
        {label: '-500 ms', delta: -500},
        {label: '-100 ms', delta: -100},
        {label: '+100 ms', delta: 100},
        {label: '+500 ms', delta: 500},
        {label: '重置', reset: true}
      ].map(step => {
        const btn = button(step.label, 'button subtle lyric-timing-step', () => {
          if (!sameTrack(id)) return;
          adjustOffset(step.delta || 0, !!step.reset);
        });
        btn.disabled = true;
        quick.append(btn);
        return {...step, button: btn};
      });
      timing.append(row, quick, paragraph('正值让歌词稍晚出现；点击歌词定位时也会计入偏移。'));
      let bindingAdded = false;
      paintTiming = doc => {
        const ready = !!doc && ['ready', 'plain', 'instrumental'].includes(doc.status);
        const value = ready ? (Number(doc.offsetMs) || 0) : 0;
        input.disabled = apply.disabled = !ready; input.value = ready ? String(value) : ''; input.placeholder = ready ? '' : '暂无歌词';
        for (const step of quickSteps) {
          step.button.disabled = !ready || (step.reset ? value === 0 : step.delta < 0 ? value <= -600000 : value >= 600000);
        }
        if (doc?.bound && !bindingAdded) {
          bindingAdded = true; timing.append(button('解除此曲目绑定', 'button', async () => {
            const result = await lyricCommand('lyrics:unbind', {trackId: id});
            if (result) { if (owner === dialogRevision) resetDialog(); notify('已解除歌词绑定。'); }
          }));
        }
      };
      syncDialogTiming = doc => { if (owner === dialogRevision && sameTrack(id)) paintTiming(doc); };
    } else timing.append(paragraph('播放库中的曲目后，可以调整该曲目的歌词偏移。'));
    const source = section('歌词来源与缓存');
    const sourceInfo = paragraph(sourceText(lyricDocument)); sourceInfo.hidden = !sourceInfo.textContent; source.append(sourceInfo);
    source.append(switchRow('允许在线搜索歌词', 'lyrics', 'onlineEnabled', true), switchRow('保存歌词缓存，供离线使用', 'lyrics', 'cacheEnabled', true), paragraph('手动绑定与本地歌词优先。纯文本歌词没有时间戳，不会逐句高亮。'));
    body.append(display, timing, source); owner = setDialog('歌词设置', body, backOptions); lyricDialogTrack = id;
    if (id && paintTiming) {
      if (lyricDocument && lyricDocument.status !== 'searching' && (!lyricDocument.trackId || lyricDocument.trackId === id)) paintTiming(lyricDocument);
      else void loadLyrics(id).then(doc => {
        if (owner !== dialogRevision || !sameTrack(id)) return;
        paintTiming(doc); sourceInfo.textContent = sourceText(doc); sourceInfo.hidden = !sourceInfo.textContent;
      });
    }
  }
  $('lyricsTools').addEventListener('click', showLyricSettings, listenerOptions);

  function detailRow(list, label, value) {
    const field = node('dd', '', value || '未知');
    list.append(node('dt', '', label), field);
    return field;
  }
  function setDetailText(field, value) {
    if (field.textContent !== value) field.textContent = value;
  }
  function hasLocalAudio(player) {
    return player.source === 'local' && player.available === true && ['playing', 'paused'].includes(player.state) &&
      player.stale !== true && player.controlUncertain !== true && !player.conflictingSources?.length;
  }
  const signalPathModes = Object.freeze({default: '系统共享输出', 'wasapi-exclusive': 'WASAPI 独占', 'alsa-hw': 'ALSA 硬件直通'});
  const signalRate = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 3});
  const signalVolume = new Intl.NumberFormat('zh-CN', {style: 'percent', maximumFractionDigits: 2});
  function describePcm(pcm) {
    if (!pcm) return '未知';
    const layout = pcm.containerBits === null ? '' : pcm.layout === 'interleaved' ? '交错' : pcm.layout === 'non-interleaved' ? '非交错' : '';
    const container = pcm.containerBits === null ? '压缩源' : `${pcm.containerBits} 位容器`;
    return [pcm.format, `${signalRate.format(pcm.sampleRate / 1000)} kHz`, `${pcm.bitsPerSample} 有效位（${container}）`,
      `${pcm.channels} 声道`, layout].filter(Boolean).join(' · ');
  }
  function describeGain(submission) {
    if (!submission) return '未知';
    if (submission.silent && submission.gainFirst === 0 && submission.gainLast === 0) return '静音（0%）';
    const percent = gain => gain < 1 && signalVolume.format(gain) === '100%' ? '低于 100%' : signalVolume.format(gain);
    return submission.gainRamp ? `${percent(submission.gainFirst)} → ${percent(submission.gainLast)}` : percent(submission.gainLast);
  }
  function createSignalPath() {
    const list = node('dl', 'detail-grid signal-path-grid'), status = paragraph(''), limit = paragraph('');
    const mode = detailRow(list, '输出模式'), source = detailRow(list, '源音频'), output = detailRow(list, '应用输出 PCM');
    const hardware = detailRow(list, '驱动端点 PCM'), precision = detailRow(list, '输出精度');
    const volume = detailRow(list, '数字音量'), dither = detailRow(list, 'TPDF 抖动');
    const decode = detailRow(list, '解码 PCM'), conversion = detailRow(list, '应用采样率转换');
    const loudness = detailRow(list, '响度与真峰保护');
    const loudnessSourceDt = node('dt', '', '响度来源'), loudnessSourceDd = node('dd', '', '');
    loudnessSourceDt.hidden = loudnessSourceDd.hidden = true;
    list.append(loudnessSourceDt, loudnessSourceDd);
    const clipping = detailRow(list, '应用 PCM 超满幅样本');
    const dsd = detailRow(list, 'DSD 传输');
    const deemphDt = node('dt', '', '去加重'), deemphDd = node('dd', '', '');
    deemphDt.hidden = deemphDd.hidden = true;
    const peqDt = node('dt', '', '设备级 PEQ'), peqDd = node('dd', '', '');
    peqDt.hidden = peqDd.hidden = true;
    const pgDt = node('dt', '', 'peakGuard 保护'), pgDd = node('dd', '', '');
    pgDt.hidden = pgDd.hidden = true;
    list.append(deemphDt, deemphDd, peqDt, peqDd, pgDt, pgDd);
    const abLoopDt = node('dt', '', 'A-B 循环'), abLoopDd = node('dd', '', '');
    abLoopDt.hidden = abLoopDd.hidden = true;
    list.append(abLoopDt, abLoopDd);
    const live = node('div');
    live.setAttribute('role', 'status');
    live.append(list, status, limit);
    return {element: section('本地音频信号路径', live), update(player, localAudio, audioDetails = null) {
      const path = localAudio ? player.submittedSignalPath : null;
      const submission = path?.submission;
      const transport = localAudio ? player.dsdTransport : null, processing = localAudio ? player.pcmProcessing : null;
      const planned = localAudio ? player.pcmPolicy : null;
      const decoded = localAudio ? player.signalPath?.source : null;
      setDetailText(decode, describePcm(decoded));
      setDetailText(conversion, processing?.srcApplied ? processing.sourceRate + ' → ' + processing.outputRate + ' Hz · GStreamer quality 10' :
        planned?.rate?.status === 'pending-open' ? '计划待应用' :
        decoded && decoded.sampleRate === player.signalPath?.output?.sampleRate ? '沿用解码采样率' : '未知');
      const normalized = planned?.loudness;
      const gain = normalized?.mode !== 'off' && normalized?.status === 'planned' && processing && processing.processedFrames !== '0';
      setDetailText(loudness, gain ? [
        normalized.mode === 'album' ? '专辑' : '曲目', normalized.gainDb.toFixed(2) + ' dB',
        normalized.integratedLufs.toFixed(2) + ' LUFS', normalized.inputTruePeakDbtp.toFixed(2) + ' dBTP 输入',
        normalized.truePeakDbtp.toFixed(2) + ' dBTP 上限'
      ].join(' · ') : normalized?.status === 'pending-measurement' ? '待测量 · 单位增益' : '关闭或未知');
      const rawLoudSource = localAudio && normalized?.mode !== 'off'
        ? (player.signalPath?.loudnessSource ?? audioDetails?.loudnessSource ?? (normalized?.status === 'planned' ? planned?.loudnessSource : null))
        : null;
      const loudSourceLabel = rawLoudSource === 'live' ? '实时测量' : rawLoudSource === 'verified-cache' ? '已验证缓存' : '';
      loudnessSourceDt.hidden = loudnessSourceDd.hidden = !loudSourceLabel;
      if (loudSourceLabel) setDetailText(loudnessSourceDd, loudSourceLabel);
      const peakUnverified = localAudio && (player.signalPath?.crossBoundaryPeakVerified === false || audioDetails?.crossBoundaryPeakVerified === false);
      setDetailText(clipping, processing
        ? `${processing.outputOverFullScaleSamples}${peakUnverified ? ' · 跨界峰值未核验（分段保护）' : ''}`
        : (peakUnverified ? '未知 · 跨界峰值未核验（分段保护）' : '未知'));
      setDetailText(dsd, transport ? [transport.source, transport.bitRate + ' bit/s',
        transport.route === 'dop' ? 'DoP · ' + transport.endpointRate + ' Hz · ' + transport.validBits + '/' + transport.containerBits + ' bit' :
          '原生 ASIO · ' + transport.callbackBufferFrames + ' 采样/回调',
        transport.submissions === '0' ? '等待首次提交' : '已提交 ' + transport.submissions + ' 包'].join(' · ') : '未启用');
      const drawerExt = typeof extensions !== 'undefined' ? extensions?.drawer : null;
      const deemphActive = localAudio && player.deemphasisApplied === true;
      const deemphCurve = typeof planned?.filter?.deemphasis === 'string' && planned.filter.deemphasis !== 'none'
        ? planned.filter.deemphasis
        : (typeof planned?.filter?.deemphasisCurveId === 'string' && planned.filter.deemphasisCurveId !== 'none'
          ? planned.filter.deemphasisCurveId : 'deemph-44100-minphase-v1');
      const deemphIgnored = localAudio && !deemphActive
        ? (drawerExt?.formatDeemphasisIgnoredReason?.(player.deemphasisIgnoredReason) || (typeof player.deemphasisIgnoredReason === 'string' ? player.deemphasisIgnoredReason : ''))
        : '';
      deemphDt.hidden = deemphDd.hidden = !(deemphActive || deemphIgnored);
      if (deemphActive) setDetailText(deemphDd, `已激活 · ${deemphCurve}（Bit-Perfect 已熄灭）`);
      else if (deemphIgnored) setDetailText(deemphDd, `未启用 · ${deemphIgnored}`);
      const peqActive = localAudio && player.peqActive && typeof player.peqActive === 'object' ? player.peqActive : null;
      peqDt.hidden = peqDd.hidden = !peqActive;
      if (peqActive) {
        setDetailText(peqDd, [
          peqActive.presetName || '已启用预设',
          peqActive.profileName ? `监听方案：${peqActive.profileName}` : '',
          Number.isSafeInteger(peqActive.bandCount) ? `${peqActive.bandCount} 段` : '',
          Number.isFinite(peqActive.preampDb) ? `Preamp ${peqActive.preampDb.toFixed(1)} dB` : '',
          'Bit-Perfect 已熄灭'
        ].filter(Boolean).join(' · '));
      }
      const pgSummary = localAudio ? (drawerExt?.formatPeakGuardSummary?.(player) || '') : '';
      pgDt.hidden = pgDd.hidden = !pgSummary;
      if (pgSummary) setDetailText(pgDd, pgSummary);
      const ab = localAudio && player.abLoop && typeof player.abLoop === 'object' ? player.abLoop : null;
      const abPhaseText = {marked: '已标记 A 点', preparing: '准备循环中', active: 'A-B 循环中', clearing: '退出循环中'}[ab?.phase] || '';
      abLoopDt.hidden = abLoopDd.hidden = !abPhaseText;
      if (abPhaseText) {
        const abRate = Number.isSafeInteger(ab.sampleRate) && ab.sampleRate > 0 ? ab.sampleRate : 0;
        const fmtAb = f => abRate ? `${(f / abRate).toFixed(2)}s (${f} 帧)` : `${f} 帧`;
        const abParts = [abPhaseText + (ab.paused ? '（已暂停）' : '')];
        if (Number.isSafeInteger(ab.aFrame) && Number.isSafeInteger(ab.bFrame)) abParts.push(`A ${fmtAb(ab.aFrame)} → B ${fmtAb(ab.bFrame)}`);
        else if (Number.isSafeInteger(ab.aFrame)) abParts.push(`A ${fmtAb(ab.aFrame)}`);
        if (Number.isSafeInteger(ab.crossfadeFrames) && ab.crossfadeFrames > 0) abParts.push(`${ab.crossfadeFrames} 帧重叠淡化`);
        if (Number.isSafeInteger(ab.effectivePeriodFrames) && ab.effectivePeriodFrames > 0) abParts.push(`稳态有效周期 B−A−F = ${ab.effectivePeriodFrames} 帧`);
        setDetailText(abLoopDd, abParts.join(' · '));
      }
      list.hidden = !localAudio;
      status.hidden = Boolean(path || transport);
      limit.hidden = !(path || transport);
      setDetailText(status, !localAudio ? '播放本地曲目后显示实时 PCM 信息。' :
        player.output?.mode === 'default' ? '共享输出的驱动内部处理未知。' : '当前流暂无可核对的端点提交。');
      setDetailText(limit, '数据来自最近一次有效的驱动提交。DAC 实际接收的格式未独立测量。');
      setDetailText(mode, transport ? transport.route === 'dop' ? '独占 DoP' : '原生 ASIO' : signalPathModes[path?.mode] || '未知');
      setDetailText(source, describePcm(path?.source));
      setDetailText(output, describePcm(path?.output));
      setDetailText(hardware, describePcm(path?.hardware));
      const loss = {none: '端点保留精度', 'integer-narrowing': '端点有效位减少',
        'float-narrowing': '端点浮点精度降低', 'float-to-integer': '端点从浮点转换为整数'}[path?.precisionLoss];
      const quantized = {gain: '衰减后量化', silence: '提交静音'}[submission?.quantization];
      setDetailText(precision, [loss, quantized].filter(Boolean).join(' · ') || '未知');
      setDetailText(volume, describeGain(submission));
      setDetailText(dither, submission ? submission.tpdfSamples === '0' ? '未应用' : `已应用（${submission.tpdfSamples} 个声道样本）` : '未知');
    }};
  }
  function createPrecisionPolicySetting(outputs, current) {
    const row = node('div', 'dialog-row'), label = node('label', '', 'WASAPI 有效位策略'), select = node('select');
    label.htmlFor = 'wasapiPrecisionPolicy'; select.id = label.htmlFor;
    const labels = {preserve: '保留有效位', compatible: '必要时允许降位'};
    for (const [value, title] of Object.entries(labels)) {
      const option = node('option', '', title);
      option.value = value; select.append(option);
    }
    let confirmed = outputs.precisionPolicy || 'preserve';
    select.value = confirmed;
    select.disabled = outputs.precisionPolicySupported !== true;
    select.addEventListener('change', async () => {
      if (outputs.precisionPolicySupported !== true || !Object.hasOwn(labels, select.value)) return;
      select.disabled = true;
      try {
        const result = await invoke('audio:precisionPolicy', {precisionPolicy: select.value}, {isCurrent: current});
        if (current() && Object.hasOwn(labels, result?.precisionPolicy)) confirmed = result.precisionPolicy;
      } finally {
        if (current()) { select.value = confirmed; select.disabled = false; }
      }
    });
    row.append(label, select);
    return [row, paragraph(select.disabled ? '当前本地内核未提供有效位策略设置。' :
      '更改策略会释放当前 WASAPI 独占流，下次播放时应用。')];
  }

  function hifiSelect(title, choices, value) {
    const row = node('label', 'dialog-row'), select = node('select');
    row.append(node('span', '', title), select);
    for (const [key, label] of choices) {
      const option = node('option', '', label);
      option.value = key;
      select.append(option);
    }
    select.value = value;
    return {row, select};
  }

  function hifiNumber(title, value, min, max, step = 1) {
    const row = node('label', 'dialog-row'), input = node('input');
    input.type = 'number'; input.value = value; input.min = min; input.max = max; input.step = step; input.required = true;
    row.append(node('span', '', title), input);
    return {row, input};
  }

  function isAudioSettingsRestricted() {
    return state.capabilities?.persistUIState === false || state.library?.status?.readOnly === true ||
      state.library?.status?.recovered === true || state.player?.readOnly === true;
  }
  const peqCanvasDrawers = new Set();
  let peqThemeObserver = null;
  function redrawPeqCanvases() {
    for (const draw of [...peqCanvasDrawers]) { try { draw(); } catch (_err) { /* ignore detached canvas */ } }
  }
  function disconnectPeqThemeObserver() {
    peqCanvasDrawers.clear();
    if (peqThemeObserver) { peqThemeObserver.disconnect(); peqThemeObserver = null; }
  }
  function ensurePeqThemeObserver() {
    if (peqThemeObserver || typeof MutationObserver !== 'function' || !document.body) return;
    peqThemeObserver = new MutationObserver(() => redrawPeqCanvases());
    peqThemeObserver.observe(document.body, {attributes: true, attributeFilter: ['data-theme', 'class']});
  }
  function computeBiquadCoeffs(band, sampleRate = 48000) {
    const rawType = String(band?.type || '').toUpperCase();
    const type = rawType === 'LSC' ? 'LS' : rawType === 'HSC' ? 'HS' : rawType;
    const fs = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : 48000;
    const fc = Number(band?.fc);
    const gainDb = Number(band?.gainDb);
    const q = Number(band?.q);
    if (!['PK', 'LS', 'HS'].includes(type) || !Number.isFinite(fc) || fc < 20 || fc > Math.min(20000, fs * 0.45) ||
        !Number.isFinite(gainDb) || !Number.isFinite(q) || q <= 0) return null;
    const w0 = 2 * Math.PI * fc / fs;
    const cosW = Math.cos(w0), sinW = Math.sin(w0);
    const A = Math.pow(10, gainDb / 40);
    const alpha = sinW / (2 * q);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'PK') {
      b0 = 1 + alpha * A; b1 = -2 * cosW; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cosW; a2 = 1 - alpha / A;
    } else if (type === 'LS') {
      const sA = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cosW + sA);
      b1 = 2 * A * ((A - 1) - (A + 1) * cosW);
      b2 = A * ((A + 1) - (A - 1) * cosW - sA);
      a0 = (A + 1) + (A - 1) * cosW + sA;
      a1 = -2 * ((A - 1) + (A + 1) * cosW);
      a2 = (A + 1) + (A - 1) * cosW - sA;
    } else {
      const sA = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cosW + sA);
      b1 = -2 * A * ((A - 1) + (A + 1) * cosW);
      b2 = A * ((A + 1) + (A - 1) * cosW - sA);
      a0 = (A + 1) - (A - 1) * cosW + sA;
      a1 = 2 * ((A - 1) - (A + 1) * cosW);
      a2 = (A + 1) - (A - 1) * cosW - sA;
    }
    if (!Number.isFinite(a0) || Math.abs(a0) < 1e-18) return null;
    return {b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0};
  }
  function computePeqResponse(bands, preampDb = 0, sampleRate = 48000, points = 160) {
    const fs = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : 48000;
    const pre = Number.isFinite(preampDb) ? preampDb : 0;
    const sections = (Array.isArray(bands) ? bands : []).map(b => computeBiquadCoeffs(b, fs)).filter(Boolean);
    const count = Math.max(16, Math.min(512, Math.round(Number(points) || 160)));
    const logMin = Math.log10(20), logMax = Math.log10(20000);
    const out = [];
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const freq = Math.pow(10, logMin + (logMax - logMin) * t);
      const outOfBand = freq > fs * 0.45;
      const evalFreq = Math.min(freq, fs * 0.495);
      const w = 2 * Math.PI * evalFreq / fs;
      const cw = Math.cos(w), sw = Math.sin(w);
      const c2w = Math.cos(2 * w), s2w = Math.sin(2 * w);
      let db = pre;
      for (const s of sections) {
        const nr = s.b0 + s.b1 * cw + s.b2 * c2w;
        const ni = -(s.b1 * sw + s.b2 * s2w);
        const dr = 1 + s.a1 * cw + s.a2 * c2w;
        const di = -(s.a1 * sw + s.a2 * s2w);
        const num = nr * nr + ni * ni;
        const den = dr * dr + di * di;
        if (den > 1e-24) db += 10 * Math.log10(Math.max(1e-24, num / den));
      }
      out.push({freq, db, outOfBand});
    }
    return out;
  }
  function readPeqThemeColors() {
    const body = document.body;
    const computed = typeof window.getComputedStyle === 'function' && body ? window.getComputedStyle(body) : null;
    const readVar = (name, fallback) => ((body?.style?.getPropertyValue?.(name) || computed?.getPropertyValue?.(name) || '').trim()) || fallback;
    return {
      surface: readVar('--surface-input', '#080a0fa3'),
      grid: readVar('--border-subtle', '#ffffff1c'),
      zero: readVar('--border-strong', '#ffffff2e'),
      label: readVar('--ink-tertiary', '#b2bac89e'),
      curve: readVar('--hifi-src', readVar('--accent-readable', '#7fd4f5')),
      warn: readVar('--hifi-warn', '#f2be72')
    };
  }
  function createPeqCanvas(initialBands, initialPreampDb, sampleRate) {
    let curBands = initialBands;
    let curPreampDb = initialPreampDb;
    let curCompareBands = null;
    let curComparePreampDb = 0;
    const canvas = node('canvas');
    canvas.dataset.peqCanvas = 'true';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'PEQ 理论频响曲线预览（20 Hz 至 20 kHz 只读）');
    canvas.style.width = '100%';
    canvas.style.maxWidth = '100%';
    canvas.style.height = '136px';
    canvas.style.display = 'block';
    canvas.style.boxSizing = 'border-box';
    canvas.style.borderRadius = '10px';
    canvas.style.border = '1px solid var(--border-subtle)';
    canvas.style.background = 'var(--surface-input)';
    canvas.style.marginTop = '8px';
    const draw = () => {
      const ctx = canvas.getContext?.('2d');
      if (!ctx) return;
      const rect = canvas.getBoundingClientRect?.();
      const width = Math.max(240, Math.round(rect?.width || canvas.clientWidth || 320));
      const height = 136;
      const dpr = Math.min(2, Number(window.devicePixelRatio) || 1);
      if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
      if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
      ctx.setTransform?.(dpr, 0, 0, dpr, 0, 0);
      const colors = readPeqThemeColors();
      canvas.dataset.themeCurve = colors.curve;
      canvas.dataset.themeSurface = colors.surface;
      const padL = 34, padR = 10, padT = 12, padB = 22;
      const plotW = Math.max(40, width - padL - padR), plotH = Math.max(40, height - padT - padB);
      const response = computePeqResponse(curBands, curPreampDb, sampleRate, Math.min(240, Math.max(120, Math.round(plotW * 0.75))));
      const compareResponse = Array.isArray(curCompareBands) && curCompareBands.length
        ? computePeqResponse(curCompareBands, curComparePreampDb, sampleRate, Math.min(240, Math.max(120, Math.round(plotW * 0.75))))
        : null;
      let minDb = -18, maxDb = 12;
      for (const pt of response) {
        if (pt.db < minDb) minDb = Math.max(-36, Math.floor(pt.db / 6) * 6);
        if (pt.db > maxDb) maxDb = Math.min(24, Math.ceil(pt.db / 6) * 6);
      }
      if (compareResponse) {
        for (const pt of compareResponse) {
          if (pt.db < minDb) minDb = Math.max(-36, Math.floor(pt.db / 6) * 6);
          if (pt.db > maxDb) maxDb = Math.min(24, Math.ceil(pt.db / 6) * 6);
        }
      }
      const logMin = Math.log10(20), logMax = Math.log10(20000);
      const xOf = f => padL + ((Math.log10(Math.max(20, Math.min(20000, f))) - logMin) / (logMax - logMin)) * plotW;
      const yOf = db => padT + ((maxDb - Math.max(minDb, Math.min(maxDb, db))) / (maxDb - minDb)) * plotH;
      ctx.clearRect?.(0, 0, width, height);
      ctx.fillStyle = colors.surface;
      ctx.fillRect?.(0, 0, width, height);
      ctx.lineWidth = 1;
      ctx.font = '10px var(--font-mono, monospace)';
      for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
        const x = Math.round(xOf(f)) + 0.5;
        ctx.strokeStyle = colors.grid;
        ctx.beginPath?.(); ctx.moveTo?.(x, padT); ctx.lineTo?.(x, padT + plotH); ctx.stroke?.();
        if (width >= 300 || [20, 100, 1000, 10000, 20000].includes(f)) {
          ctx.fillStyle = colors.label;
          ctx.fillText?.(f >= 1000 ? `${f / 1000}k` : String(f), Math.max(padL - 4, Math.min(width - 22, x - 8)), height - 6);
        }
      }
      for (let db = minDb; db <= maxDb; db += 6) {
        const y = Math.round(yOf(db)) + 0.5;
        ctx.strokeStyle = db === 0 ? colors.zero : colors.grid;
        ctx.beginPath?.(); ctx.moveTo?.(padL, y); ctx.lineTo?.(padL + plotW, y); ctx.stroke?.();
        if (db % 12 === 0 || db === 0) {
          ctx.fillStyle = colors.label;
          ctx.fillText?.(`${db > 0 ? '+' : ''}${db}`, 4, y + 3);
        }
      }
      if (compareResponse) {
        ctx.save?.();
        ctx.setLineDash?.([4, 3]);
        ctx.strokeStyle = colors.label;
        ctx.lineWidth = 1.5;
        ctx.beginPath?.();
        let startedCompare = false;
        for (const pt of compareResponse) {
          if (pt.outOfBand) break;
          const x = xOf(pt.freq), y = yOf(pt.db);
          if (!startedCompare) { ctx.moveTo?.(x, y); startedCompare = true; } else ctx.lineTo?.(x, y);
        }
        ctx.stroke?.();
        ctx.restore?.();
      }
      let overZero = false;
      ctx.strokeStyle = colors.curve;
      ctx.lineWidth = 2;
      ctx.beginPath?.();
      let startedMain = false;
      for (const pt of response) {
        if (pt.outOfBand) break;
        if (pt.db > 0.05) overZero = true;
        const x = xOf(pt.freq), y = yOf(pt.db);
        if (!startedMain) { ctx.moveTo?.(x, y); startedMain = true; } else ctx.lineTo?.(x, y);
      }
      ctx.stroke?.();
      if (overZero) {
        ctx.strokeStyle = colors.warn;
        ctx.lineWidth = 1;
        const y0 = Math.round(yOf(0)) + 0.5;
        ctx.beginPath?.(); ctx.moveTo?.(padL, y0); ctx.lineTo?.(padL + plotW, y0); ctx.stroke?.();
      }
    };
    const update = (nextBands, nextPreampDb, nextCompareBands = null, nextComparePreampDb = 0) => {
      curBands = nextBands;
      curPreampDb = nextPreampDb;
      curCompareBands = nextCompareBands;
      curComparePreampDb = nextComparePreampDb;
      draw();
    };
    return {canvas, draw, update};
  }
  function createPeqSummaryTable(bands, preampDb) {
    const wrap = node('div');
    wrap.style.overflowX = 'auto';
    wrap.style.maxWidth = '100%';
    wrap.style.marginTop = '8px';
    const table = node('table');
    table.dataset.peqTable = 'true';
    table.style.width = '100%';
    table.style.borderCollapse = 'collapse';
    table.style.fontSize = '11.5px';
    table.style.fontVariantNumeric = 'tabular-nums';
    const thead = node('thead'), headRow = node('tr');
    for (const label of ['#', '类型', 'Fc (Hz)', 'Gain (dB)', 'Q', 'Preamp (dB)']) {
      const th = node('th', '', label);
      th.style.textAlign = 'left';
      th.style.padding = '4px 6px';
      th.style.borderBottom = '1px solid var(--border-subtle)';
      th.style.color = 'var(--ink-tertiary)';
      th.style.whiteSpace = 'nowrap';
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = node('tbody');
    const list = Array.isArray(bands) ? bands : [];
    const preText = Number.isFinite(preampDb) ? preampDb.toFixed(1) : '0.0';
    if (!list.length) {
      const tr = node('tr'), td = node('td', '', '无有效滤波段');
      td.setAttribute('colspan', '6');
      td.style.padding = '6px';
      td.style.color = 'var(--ink-tertiary)';
      tr.append(td); tbody.append(tr);
    } else {
      list.forEach((band, idx) => {
        const tr = node('tr');
        const cells = [
          String(idx + 1),
          String(band.type || '').toUpperCase(),
          Number.isFinite(Number(band.fc)) ? String(Math.round(Number(band.fc) * 10) / 10) : '—',
          Number.isFinite(Number(band.gainDb)) ? Number(band.gainDb).toFixed(1) : '—',
          Number.isFinite(Number(band.q)) ? Number(band.q).toFixed(2) : '—',
          idx === 0 ? preText : ''
        ];
        for (const text of cells) {
          const td = node('td', '', text);
          td.style.padding = '4px 6px';
          td.style.borderBottom = '1px solid var(--border-hairline)';
          td.style.whiteSpace = 'nowrap';
          tr.append(td);
        }
        tbody.append(tr);
      });
    }
    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }
  function createDeemphasisPolicySection(outputs, current) {
    const initial = outputs?.deemphasisPolicy ?? outputs?.pcmPreferences?.deemphasisPolicy ?? state.player?.deemphasisPolicy ?? 'detect-only';
    const deemphDisabled = isAudioSettingsRestricted() || outputs?.deemphasisEnabled === false || state.capabilities?.deemphasisEnabled === false;
    const selectInfo = hifiSelect('CD 去加重策略', [
      ['detect-only', '仅识别提示（默认，不自动滤波）'],
      ['confirmed-apply', '对已确认曲目启用 44.1 kHz 去加重']
    ], initial === 'confirmed-apply' ? 'confirmed-apply' : 'detect-only');
    selectInfo.select.id = 'deemphasisPolicySelect';
    let confirmed = selectInfo.select.value;
    selectInfo.select.disabled = deemphDisabled;
    selectInfo.select.addEventListener('change', async () => {
      if (deemphDisabled || !['detect-only', 'confirmed-apply'].includes(selectInfo.select.value)) {
        selectInfo.select.value = confirmed;
        return;
      }
      const next = selectInfo.select.value;
      selectInfo.select.disabled = true;
      try {
        const res = await app.tryInvoke('audio:preferences', {deemphasisPolicy: next}, {isCurrent: current, quiet: true});
        if (!current()) return;
        if (res.ok) {
          confirmed = next;
          notify('已保存 CD 去加重策略。');
        } else {
          selectInfo.select.value = confirmed;
          if (!res.canceled) notify(res.error || '无法保存 CD 去加重策略。', {tone: 'error'});
        }
      } finally {
        if (current()) selectInfo.select.disabled = deemphDisabled;
      }
    });
    const note = outputs?.deemphasisEnabled === false || state.capabilities?.deemphasisEnabled === false
      ? '当前环境未启用去加重播放。'
      : isAudioSettingsRestricted()
        ? '当前处于受限只读状态，不能修改去加重策略。'
        : '仅对已逐轨确认的 44.1 kHz 双声道无损 PCM 且经 peakGuard 保护后生效；默认仅识别不改样本。';
    return section('CD 去加重策略', selectInfo.row, paragraph(note));
  }
  function createPeqSection(initialData, outputs, current) {
    if (!initialData || typeof initialData !== 'object' || initialData.enabled === false || state.capabilities?.peqEnabled === false) return null;
    const host = section('设备级受限 PEQ');
    host.dataset.peqSection = 'true';
    let peqData = initialData;
    let selectedPresetId = '';
    let comparePresetId = '';
    let profileDraft = null;
    let draftPresetId = null;
    let draftName = '';
    let draftPreamp = 0;
    let draftPreampText = '0';
    let draftBands = [];
    let lastDeviceId = '';
    let importPreview = null;
    let busy = false;
    let localDrawers = [];
    const syncDraftFromPreset = (preset, force = false) => {
      if (!preset) {
        draftPresetId = null;
        draftName = '';
        draftPreamp = 0;
        draftPreampText = '0';
        draftBands = [];
        return;
      }
      if (!force && draftPresetId === preset.id) return;
      draftPresetId = preset.id;
      draftName = preset.name || '';
      draftPreamp = Number.isFinite(preset.preampDb) ? preset.preampDb : 0;
      draftPreampText = String(draftPreamp);
      draftBands = (Array.isArray(preset.bands) ? preset.bands : []).map(b => {
        const fc = Number(b.fc) || 1000;
        const gainDb = Number(b.gainDb) || 0;
        const q = Number(b.q) || 1;
        return {
          type: String(b.type || 'PK').toUpperCase(),
          fc,
          gainDb,
          q,
          fcText: String(fc),
          gainText: String(gainDb),
          qText: String(q)
        };
      });
    };
    const clearLocalDrawers = () => {
      for (const fn of localDrawers) peqCanvasDrawers.delete(fn);
      localDrawers = [];
    };
    const getSampleRate = () => {
      const sr = Number(state.player?.signalPath?.output?.sampleRate || state.player?.signalPath?.source?.sampleRate || 48000);
      return Number.isFinite(sr) && sr >= 8000 && sr <= 768000 ? sr : 48000;
    };
    const refreshPeq = async () => {
      const res = await app.tryInvoke('audio:peqList', {}, {isCurrent: current, quiet: true});
      if (!current()) return false;
      if (res.ok && res.value && typeof res.value === 'object') {
        peqData = res.value;
        profileDraft = null;
        draftPresetId = null;
        render();
        return true;
      }
      return false;
    };
    const render = () => {
      if (!current()) return;
      clearLocalDrawers();
      host.replaceChildren(node('h3', '', '设备级受限 PEQ'));
      if (peqData.enabled === false || state.capabilities?.peqEnabled === false) {
        host.hidden = true;
        return;
      }
      host.hidden = false;
      const presets = Array.isArray(peqData.presets) ? peqData.presets : [];
      const selectedDeviceId = peqData.selectedDeviceId || outputs?.selected?.id || '';
      if (selectedDeviceId !== lastDeviceId) { lastDeviceId = selectedDeviceId; profileDraft = null; }
      const isWasapi = Boolean(peqData.selectedDeviceWasapi === true || (typeof selectedDeviceId === 'string' && selectedDeviceId.startsWith('wasapi:')));
      const binding = selectedDeviceId && peqData.bindings && typeof peqData.bindings === 'object' ? peqData.bindings[selectedDeviceId] || null : null;
      const restricted = isAudioSettingsRestricted();
      const peqWritable = !restricted && state.capabilities?.peqEnabled !== false && peqData.enabled !== false;
      if (!selectedPresetId || !presets.some(p => p.id === selectedPresetId)) {
        selectedPresetId = (binding?.presetId && presets.some(p => p.id === binding.presetId)) ? binding.presetId : (presets[0]?.id || '');
      }
      const activePreset = presets.find(p => p.id === selectedPresetId) || null;
      if (profileDraft === null) profileDraft = binding?.profileName || '';

      if (!isWasapi || !selectedDeviceId) {
        host.append(paragraph('当前未连接或未选择 WASAPI 独占 DAC 设备，PEQ 不可用且默认关闭（不会跨设备继承）。'));
      }
      if (restricted) {
        host.append(paragraph('当前处于受限只读状态，仅可浏览已保存预设（无法修改或导入）。'));
      }

      const devRow = node('div', 'dialog-row');
      devRow.append(node('span', '', '绑定 DAC'), node('small', 'dialog-note', selectedDeviceId || '未连接 WASAPI DAC'));
      host.append(devRow);

      const profileRow = node('div', 'dialog-row');
      const profileLabel = node('label', '', '监听方案短名');
      const profileInput = node('input');
      profileInput.type = 'text'; profileInput.maxLength = 32; profileInput.id = 'peqProfileNameInput';
      profileLabel.htmlFor = profileInput.id;
      profileInput.placeholder = '如：HD650 开放式耳机';
      profileInput.value = profileDraft;
      profileInput.disabled = !peqWritable || !isWasapi || !selectedDeviceId || busy;
      profileInput.addEventListener('input', () => { profileDraft = profileInput.value; });
      profileRow.append(profileLabel, profileInput);
      host.append(profileRow);

      const presetRow = node('div', 'dialog-row');
      const presetLabel = node('label', '', 'PEQ 预设');
      const presetSelect = node('select');
      presetSelect.id = 'peqPresetSelect'; presetLabel.htmlFor = presetSelect.id;
      if (!presets.length) {
        const emptyOpt = node('option', '', '暂无预设（可导入 AutoEQ）');
        emptyOpt.value = '';
        presetSelect.append(emptyOpt);
      } else {
        for (const p of presets) {
          const bandCount = Array.isArray(p.bands) ? p.bands.length : 0;
          const opt = node('option', '', `${clean(p.name, '未命名预设')}（${bandCount} 段）`);
          opt.value = p.id;
          presetSelect.append(opt);
        }
      }
      presetSelect.value = selectedPresetId;
      presetSelect.disabled = !presets.length || busy;
      presetSelect.addEventListener('change', () => {
        selectedPresetId = presetSelect.value;
        draftPresetId = null;
        render();
      });
      presetRow.append(presetLabel, presetSelect);
      host.append(presetRow);

      const globalOn = peqData.globalEnabled !== false;
      const globalLabel = node('label', 'switch-row');
      const globalCheck = node('input');
      globalCheck.type = 'checkbox';
      globalCheck.id = 'peqGlobalEnableCheck';
      globalCheck.checked = globalOn;
      globalCheck.disabled = !peqWritable || busy;
      globalCheck.addEventListener('change', async () => {
        if (!peqWritable || busy) return;
        const nextVal = Boolean(globalCheck.checked);
        busy = true; render();
        const res = await app.tryInvoke('audio:peqSave', {action: 'set-global-enabled', enabled: nextVal}, {isCurrent: current, quiet: true});
        busy = false;
        if (!current()) return;
        if (res.ok) {
          notify(nextVal ? '已恢复全局 PEQ 启用（下次开流生效）。' : '已全局旁路 PEQ（不丢失各 DAC 绑定，下次开流生效）。');
          await refreshPeq();
        } else {
          if (!res.canceled) notify(res.error || '切换全局 PEQ 旁路失败。', {tone: 'error'});
          render();
        }
      });
      globalLabel.append(globalCheck, node('span', '', globalOn ? '全局 PEQ 开关（已开启）' : '全局 PEQ 开关（当前已全局旁路，保留各 DAC 绑定）'));
      host.append(globalLabel);

      const enableLabel = node('label', 'switch-row');
      const enableCheck = node('input');
      enableCheck.type = 'checkbox';
      enableCheck.id = 'peqEnableCheck';
      enableCheck.checked = Boolean(isWasapi && selectedDeviceId && binding?.enabled === true && activePreset && binding.presetId === activePreset.id);
      enableCheck.disabled = !peqWritable || !isWasapi || !selectedDeviceId || !activePreset || busy;
      enableLabel.append(enableCheck, node('span', '', globalOn
        ? '为此 DAC 启用所选 PEQ（默认关闭，下次开流生效）'
        : '为此 DAC 启用所选 PEQ（全局旁路中，当前不会实际生效）'));
      host.append(enableLabel);
      if (activePreset?.compatibility?.rates) {
        const compatRates = Object.entries(activePreset.compatibility.rates)
          .map(([r, info]) => `${Math.round(Number(r) / 1000 * 10) / 10}k:${info?.ok ? '✓' : '超带'}`)
          .join(' · ');
        const sug = Number.isFinite(activePreset.compatibility.suggestedPreampDb) ? ` · 建议 Preamp ${activePreset.compatibility.suggestedPreampDb.toFixed(1)} dB` : '';
        host.append(paragraph(`采样率兼容（0.45×fs 上限）：${compatRates}${sug}`));
      }

      const applyNowLabel = node('label', 'switch-row');
      const applyNowCheck = node('input');
      applyNowCheck.type = 'checkbox';
      applyNowCheck.id = 'peqApplyNowCheck';
      applyNowCheck.checked = false;
      applyNowCheck.disabled = !peqWritable || !isWasapi || !selectedDeviceId || busy;
      applyNowLabel.append(applyNowCheck, node('span', '', '保存绑定后立即重开生效（会有短暂停顿，不做热滑块改参）'));
      host.append(applyNowLabel);

      const btnRow = node('div', 'settings-shortcuts');
      const bindBtn = button('保存绑定', 'button', async () => {
        if (!peqWritable || !isWasapi || !selectedDeviceId || busy) return;
        const nextProfile = profileInput.value.trim();
        const nextEnabled = Boolean(enableCheck.checked && selectedPresetId);
        const applyNow = Boolean(applyNowCheck.checked);
        busy = true; render();
        const res = await app.tryInvoke('audio:peqSave', {
          action: 'bind-device',
          deviceId: selectedDeviceId,
          enabled: nextEnabled,
          presetId: selectedPresetId || null,
          profileName: nextProfile,
          ...(applyNow ? {applyNow: true} : {})
        }, {isCurrent: current, quiet: true});
        busy = false;
        if (!current()) return;
        if (res.ok) {
          let appliedMsg = '已保存 DAC 的 PEQ 绑定。';
          if (applyNow) {
            if (res.value?.applied === true) {
              appliedMsg = res.value?.reason === 'reopened-at-position'
                ? '已保存并从当前位置重新开流应用 PEQ。'
                : '已保存并从本曲起点重新开流应用 PEQ。';
            } else if (res.value?.reason === 'paused-next-resume') {
              appliedMsg = '已保存 PEQ 绑定（当前暂停中，下次恢复播放时生效）。';
            } else if (res.value?.stopped === true) {
              appliedMsg = `已保存绑定，但重开失败并已停止播放：${res.value?.applyError || res.value?.reason || 'reopen-failed'}`;
            } else {
              appliedMsg = `已保存绑定（未立即重开：${res.value?.reason || '下次开流生效'}）。`;
            }
          }
          notify(appliedMsg, res.value?.stopped === true ? {tone: 'error'} : undefined);
          await refreshPeq();
        }
        else { if (!res.canceled) notify(res.error || '保存 PEQ 绑定失败。', {tone: 'error'}); render(); }
      });
      bindBtn.disabled = !peqWritable || !isWasapi || !selectedDeviceId || busy;

      const newPresetBtn = button('+ 新建预设', 'button', async () => {
        if (!peqWritable || busy) return;
        busy = true; render();
        const res = await app.tryInvoke('audio:peqSave', {
          action: 'save-preset',
          preset: {
            name: `自定义 PEQ ${presets.length + 1}`,
            preampDb: 0,
            bands: [{type: 'PK', fc: 1000, gainDb: 0, q: 1}]
          }
        }, {isCurrent: current, quiet: true});
        busy = false;
        if (!current()) return;
        if (res.ok) {
          if (res.value?.id) selectedPresetId = res.value.id;
          notify('已新建 PEQ 预设，可直接编辑频段。');
          await refreshPeq();
        } else {
          if (!res.canceled) notify(res.error || '新建 PEQ 预设失败。', {tone: 'error'});
          render();
        }
      });
      newPresetBtn.disabled = !peqWritable || busy;

      const delBtn = button('删除预设', 'button', async () => {
        if (!peqWritable || !activePreset || busy) return;
        busy = true; render();
        const res = await app.tryInvoke('audio:peqSave', {action: 'delete-preset', presetId: activePreset.id}, {isCurrent: current, quiet: true});
        busy = false;
        if (!current()) return;
        if (res.ok) { selectedPresetId = ''; notify('已删除 PEQ 预设。'); await refreshPeq(); }
        else { if (!res.canceled) notify(res.error || '删除 PEQ 预设失败。', {tone: 'error'}); render(); }
      });
      delBtn.disabled = !peqWritable || !activePreset || busy;

      const importBtn = button('导入 AutoEQ 文件', 'button', async () => {
        if (!peqWritable || busy) return;
        busy = true; render();
        const res = await app.tryInvoke('audio:peqImportFile', {action: 'preview'}, {isCurrent: current, quiet: true});
        busy = false;
        if (!current()) return;
        if (!res.ok) {
          if (!res.canceled) notify(res.error || '无法读取 AutoEQ 文件。', {tone: 'error'});
          render();
          return;
        }
        if (res.value?.canceled === true) { render(); return; }
        importPreview = res.value || null;
        render();
      });
      importBtn.disabled = !peqWritable || busy;
      btnRow.append(bindBtn, newPresetBtn, delBtn, importBtn);
      host.append(btnRow);

      if (activePreset) {
        syncDraftFromPreset(activePreset);
        const sr = getSampleRate();
        const fcCap = Math.min(20000, Math.floor(sr * 0.45));
        const renameRow = node('div', 'dialog-row');
        const renameLabel = node('label', '', '预设名称');
        const renameInput = node('input');
        renameInput.type = 'text'; renameInput.maxLength = 64; renameInput.id = 'peqPresetNameInput';
        renameLabel.htmlFor = renameInput.id;
        renameInput.value = draftName;
        renameInput.disabled = !peqWritable || busy;

        const preRow = node('div', 'dialog-row');
        const preLabel = node('label', '', '全局前级 Preamp (dB, -24..0)');
        const preInput = node('input');
        preInput.type = 'number'; preInput.step = '0.1'; preInput.min = '-24'; preInput.max = '0';
        preInput.id = 'peqPresetPreampInput';
        preLabel.htmlFor = preInput.id;
        preInput.value = draftPreampText;
        preInput.disabled = !peqWritable || busy;
        preRow.append(preLabel, preInput);

        const summaryNote = paragraph('');
        const compareRow = node('div', 'dialog-row');
        const compareLabel = node('label', '', '叠加参考预设（虚线对比）');
        const compareSelect = node('select');
        compareSelect.id = 'peqComparePresetSelect';
        compareLabel.htmlFor = compareSelect.id;
        const noneOpt = node('option', '', '不叠加');
        noneOpt.value = '';
        compareSelect.append(noneOpt);
        for (const p of presets) {
          if (p.id === activePreset.id) continue;
          const opt = node('option', '', `${clean(p.name, '未命名预设')}（${Array.isArray(p.bands) ? p.bands.length : 0} 段）`);
          opt.value = p.id;
          compareSelect.append(opt);
        }
        if (!presets.some(p => p.id === comparePresetId && p.id !== activePreset.id)) comparePresetId = '';
        compareSelect.value = comparePresetId;
        compareSelect.disabled = presets.length < 2 || busy;
        compareRow.append(compareLabel, compareSelect);
        const {canvas, draw, update} = createPeqCanvas(draftBands, draftPreamp, sr);
        const editorHost = node('div');

        const redrawDraft = () => {
          const overLimit = draftBands.filter(b => b.fc > fcCap).length;
          const cmpPreset = comparePresetId ? presets.find(p => p.id === comparePresetId) : null;
          const cmpText = cmpPreset ? ` · 虚线参考：${clean(cmpPreset.name, '')} (Preamp ${Number(cmpPreset.preampDb || 0).toFixed(1)} dB)` : '';
          summaryNote.textContent = `当前预设：${clean(draftName.trim() || activePreset.name, '未命名预设')} · ${draftBands.length}/10 段 · Preamp ${draftPreamp.toFixed(1)} dB · 预览采样率 ${sr} Hz（频点安全上限 ${fcCap} Hz${overLimit ? `，${overLimit} 段超限将拒绝开流` : ''}）${cmpText}`;
          update(draftBands, draftPreamp, cmpPreset?.bands || null, Number(cmpPreset?.preampDb) || 0);
        };
        renameInput.addEventListener('input', () => {
          draftName = renameInput.value;
          redrawDraft();
        });
        compareSelect.addEventListener('change', () => {
          comparePresetId = compareSelect.value;
          redrawDraft();
        });

        const renderBandEditor = () => {
          editorHost.replaceChildren();
          const wrap = node('div');
          wrap.style.overflowX = 'auto';
          wrap.style.maxWidth = '100%';
          wrap.style.marginTop = '8px';
          const table = node('table');
          table.dataset.peqTable = 'true';
          table.style.width = '100%';
          table.style.borderCollapse = 'collapse';
          table.style.fontSize = '11.5px';
          const thead = node('thead'), headRow = node('tr');
          for (const label of ['#', '类型', 'Fc (Hz)', 'Gain (dB)', 'Q', '操作']) {
            const th = node('th', '', label);
            th.style.textAlign = 'left'; th.style.padding = '4px 6px';
            th.style.borderBottom = '1px solid var(--border-subtle)';
            th.style.color = 'var(--ink-tertiary)';
            headRow.append(th);
          }
          thead.append(headRow);
          const tbody = node('tbody');
          draftBands.forEach((band, idx) => {
            const tr = node('tr');
            const numTd = node('td', '', String(idx + 1));
            numTd.style.padding = '4px 6px';

            const typeTd = node('td');
            const typeSel = node('select');
            typeSel.disabled = !peqWritable || busy;
            for (const code of ['PK', 'LS', 'HS']) {
              const opt = node('option', '', code);
              opt.value = code;
              typeSel.append(opt);
            }
            typeSel.value = ['PK', 'LS', 'HS'].includes(band.type) ? band.type : 'PK';
            typeSel.addEventListener('change', () => { band.type = typeSel.value; redrawDraft(); });
            typeTd.append(typeSel);

            const fcTd = node('td');
            const fcIn = node('input');
            fcIn.type = 'number'; fcIn.min = '20'; fcIn.max = '20000'; fcIn.step = '1'; fcIn.style.width = '76px';
            fcIn.value = band.fcText ?? String(band.fc);
            fcIn.disabled = !peqWritable || busy;
            if (band.fc > fcCap) fcIn.style.borderColor = 'var(--tone-warn, #d97706)';
            fcIn.addEventListener('input', () => {
              band.fcText = fcIn.value;
              const raw = fcIn.value.trim();
              if (raw === '') {
                fcIn.style.borderColor = 'var(--tone-warn, #d97706)';
                return;
              }
              const v = Number(raw);
              if (Number.isFinite(v)) {
                band.fc = v;
                fcIn.style.borderColor = (v < 20 || v > fcCap) ? 'var(--tone-warn, #d97706)' : '';
                redrawDraft();
              }
            });
            fcTd.append(fcIn);

            const gainTd = node('td');
            const gainIn = node('input');
            gainIn.type = 'number'; gainIn.min = '-12'; gainIn.max = '12'; gainIn.step = '0.1'; gainIn.style.width = '64px';
            gainIn.value = band.gainText ?? String(band.gainDb);
            gainIn.disabled = !peqWritable || busy;
            gainIn.addEventListener('input', () => {
              band.gainText = gainIn.value;
              const raw = gainIn.value.trim();
              if (raw === '') return;
              const v = Number(raw);
              if (Number.isFinite(v)) { band.gainDb = v; redrawDraft(); }
            });
            gainTd.append(gainIn);

            const qTd = node('td');
            const qIn = node('input');
            qIn.type = 'number'; qIn.min = '0.25'; qIn.max = '10'; qIn.step = '0.05'; qIn.style.width = '60px';
            qIn.value = band.qText ?? String(band.q);
            qIn.disabled = !peqWritable || busy;
            qIn.addEventListener('input', () => {
              band.qText = qIn.value;
              const raw = qIn.value.trim();
              if (raw === '') return;
              const v = Number(raw);
              if (Number.isFinite(v)) { band.q = v; redrawDraft(); }
            });
            qTd.append(qIn);

            const actTd = node('td');
            const rmBtn = button('移除', 'button', () => {
              if (draftBands.length <= 1) return;
              draftBands.splice(idx, 1);
              renderBandEditor();
              redrawDraft();
            });
            rmBtn.disabled = !peqWritable || busy || draftBands.length <= 1;
            actTd.append(rmBtn);

            tr.append(numTd, typeTd, fcTd, gainTd, qTd, actTd);
            tbody.append(tr);
          });
          table.append(thead, tbody);
          wrap.append(table);
          const editorActions = node('div', 'settings-shortcuts');
          const addBandBtn = button('+ 添加段', 'button', () => {
            if (draftBands.length >= 10) return;
            draftBands.push({type: 'PK', fc: 1000, gainDb: 0, q: 1, fcText: '1000', gainText: '0', qText: '1'});
            renderBandEditor();
            redrawDraft();
          });
          addBandBtn.disabled = !peqWritable || busy || draftBands.length >= 10;
          editorActions.append(addBandBtn);
          editorHost.append(wrap, editorActions);
        };

        preInput.addEventListener('input', () => {
          draftPreampText = preInput.value;
          const raw = preInput.value.trim();
          if (raw === '') return;
          const v = Number(raw);
          if (Number.isFinite(v)) { draftPreamp = v; redrawDraft(); }
        });

        const savePresetBtn = button('保存预设', 'button', async () => {
          if (!peqWritable || busy) return;
          const nextName = draftName.trim();
          if (!nextName || nextName.length > 64) { notify('请输入 1..64 字符的预设名称。', {tone: 'error'}); renameInput.focus?.(); return; }
          const preRaw = draftPreampText.trim();
          const parsedPreamp = preRaw === '' ? NaN : Number(preRaw);
          if (!Number.isFinite(parsedPreamp) || parsedPreamp < -24 || parsedPreamp > 0) {
            notify('全局前级 Preamp 必须在 -24 至 0 dB 之间。', {tone: 'error'});
            preInput.focus?.();
            return;
          }
          if (!draftBands.length || draftBands.length > 10) {
            notify('PEQ 预设需包含 1 至 10 个有效频段。', {tone: 'error'});
            return;
          }
          const payloadBands = [];
          for (let i = 0; i < draftBands.length; i++) {
            const b = draftBands[i];
            const fcRaw = String(b.fcText ?? b.fc).trim();
            const gainRaw = String(b.gainText ?? b.gainDb).trim();
            const qRaw = String(b.qText ?? b.q).trim();
            const fc = fcRaw === '' ? NaN : Number(fcRaw);
            const gainDb = gainRaw === '' ? NaN : Number(gainRaw);
            const q = qRaw === '' ? NaN : Number(qRaw);
            if (!['PK', 'LS', 'HS'].includes(b.type)) {
              notify(`第 ${i + 1} 段滤波器类型无效。`, {tone: 'error'});
              return;
            }
            if (!Number.isFinite(fc) || fc < 20 || fc > 20000) {
              notify(`第 ${i + 1} 段频点 Fc 必须在 20 至 20000 Hz 之间。`, {tone: 'error'});
              return;
            }
            if (!Number.isFinite(gainDb) || gainDb < -12 || gainDb > 12) {
              notify(`第 ${i + 1} 段增益 Gain 必须在 -12 至 12 dB 之间。`, {tone: 'error'});
              return;
            }
            if (!Number.isFinite(q) || q < 0.25 || q > 10) {
              notify(`第 ${i + 1} 段 Q 值必须在 0.25 至 10 之间。`, {tone: 'error'});
              return;
            }
            payloadBands.push({type: b.type, fc, gainDb, q});
          }
          draftPreamp = parsedPreamp;
          busy = true; render();
          const res = await app.tryInvoke('audio:peqSave', {
            action: 'save-preset',
            preset: {id: activePreset.id, name: nextName, preampDb: parsedPreamp, bands: payloadBands}
          }, {isCurrent: current, quiet: true});
          busy = false;
          if (!current()) return;
          if (res.ok) { notify('已保存 PEQ 预设。'); await refreshPeq(); }
          else { if (!res.canceled) notify(res.error || '保存 PEQ 预设失败。', {tone: 'error'}); render(); }
        });
        savePresetBtn.disabled = !peqWritable || busy;
        renameRow.append(renameLabel, renameInput, savePresetBtn);
        host.append(renameRow, preRow, compareRow, summaryNote, canvas, editorHost);
        peqCanvasDrawers.add(draw); localDrawers.push(draw);
        ensurePeqThemeObserver();
        renderBandEditor();
        summaryNote.textContent = `当前预设：${clean(activePreset.name, '未命名预设')} · ${draftBands.length}/10 段 · Preamp ${draftPreamp.toFixed(1)} dB · 预览采样率 ${sr} Hz（频点安全上限 ${fcCap} Hz）`;
        redrawDraft();
      }

      if (importPreview) {
        const pBox = node('div');
        pBox.dataset.peqPreview = 'true';
        pBox.style.marginTop = '12px';
        pBox.style.paddingTop = '10px';
        pBox.style.borderTop = '1px dashed var(--border-subtle)';
        const pBands = Array.isArray(importPreview.bands) ? importPreview.bands : [];
        const pPre = Number.isFinite(importPreview.preampDb) ? importPreview.preampDb : 0;
        const pSr = getSampleRate();
        pBox.append(node('strong', '', 'AutoEQ 导入只读预览'));
        pBox.append(paragraph(`有效段数 ${pBands.length} · Preamp ${pPre.toFixed(1)} dB · 忽略 OFF ${importPreview.ignoredOffCount ?? 0} 段 · ${importPreview.lineCount ?? 0} 行 / ${importPreview.byteSize ?? 0} B`));
        if (importPreview.compatibility?.rates) {
          const compatText = Object.entries(importPreview.compatibility.rates)
            .map(([r, info]) => `${Math.round(Number(r) / 1000 * 10) / 10}k:${info?.ok ? '✓' : '超带'}`)
            .join(' · ');
          const sugText = Number.isFinite(importPreview.compatibility.suggestedPreampDb) ? ` · 建议 Preamp ${importPreview.compatibility.suggestedPreampDb.toFixed(1)} dB` : '';
          pBox.append(paragraph(`多采样率兼容性（0.45×fs）：${compatText}${sugText}`));
        }
        const nameRow = node('div', 'dialog-row');
        const nameLabel = node('label', '', '导入预设名');
        const nameInput = node('input');
        nameInput.type = 'text'; nameInput.maxLength = 64; nameInput.id = 'peqImportNameInput';
        nameLabel.htmlFor = nameInput.id;
        nameInput.value = importPreview.name || '';
        nameInput.disabled = !peqWritable || busy;
        nameRow.append(nameLabel, nameInput);
        pBox.append(nameRow);
        const {canvas: pCanvas, draw: pDraw} = createPeqCanvas(pBands, pPre, pSr);
        pBox.append(pCanvas, createPeqSummaryTable(pBands, pPre));
        peqCanvasDrawers.add(pDraw); localDrawers.push(pDraw);
        ensurePeqThemeObserver();
        pDraw();
        const pActions = node('div', 'dialog-actions');
        const cancelPrev = button('取消预览', 'button', () => { importPreview = null; render(); });
        const confirmPrev = button('确认导入预设', 'button primary', async () => {
          if (!peqWritable || !importPreview?.previewToken || busy) return;
          const nextName = nameInput.value.trim() || importPreview.name || 'Imported PEQ';
          const tokenToSend = importPreview.previewToken;
          busy = true; render();
          const res = await app.tryInvoke('audio:peqImportFile', {action: 'confirm', previewToken: tokenToSend, name: nextName}, {isCurrent: current, quiet: true});
          busy = false;
          if (!current()) return;
          if (res.ok) {
            const newId = res.value?.preset?.id || '';
            importPreview = null;
            if (newId) selectedPresetId = newId;
            notify('已导入并保存 PEQ 预设。');
            await refreshPeq();
          } else {
            if (res.code === 'ERR_PEQ_EXPIRED') importPreview = null;
            if (!res.canceled) notify(res.error || '导入 PEQ 预设失败。', {tone: 'error'});
            render();
          }
        });
        confirmPrev.disabled = !peqWritable || busy;
        pActions.append(cancelPrev, confirmPrev);
        pBox.append(pActions);
        host.append(pBox);
      }
    };
    render();
    return host;
  }
  function listOtherEditions(excludeKey) {
    const byKey = new Map();
    for (const tr of app.tracks()) {
      if (!tr || tr.editionOrphan || !tr.editionKey || tr.editionKey === excludeKey) continue;
      if (!byKey.has(tr.editionKey)) {
        const label = [clean(tr.album, '未知专辑'), tr.editionShortLabel ? `(${clean(tr.editionShortLabel, '')})` : '', tr.year ? String(tr.year) : ''].filter(Boolean).join(' · ');
        byKey.set(tr.editionKey, {key: tr.editionKey, album: clean(tr.album, ''), label});
      }
    }
    return [...byKey.values()];
  }
  async function openEditionComparisonDialog({leftEditionKey, title = ''} = {}) {
    const candidates = listOtherEditions(leftEditionKey);
    if (!candidates.length) { notify('曲库中尚无其他可对照的发行版本。'); return; }
    const leftSample = app.tracks().find(t => t.editionKey === leftEditionKey);
    const leftAlbum = clean(leftSample?.album, '');
    candidates.sort((a, b) => Number(b.album === leftAlbum) - Number(a.album === leftAlbum) || a.label.localeCompare(b.label));
    const body = node('div');
    const token = setDialog(`双发行版母带横评 · ${clean(title || leftAlbum, '')}`, body);
    const isCurrent = () => token === dialogRevision && $('dialog')?.open;
    const selectorRow = node('div', 'dialog-row');
    const select = node('select');
    select.setAttribute('aria-label', '选择对照发行版本');
    for (const c of candidates) {
      const opt = node('option', '', c.label);
      opt.value = c.key;
      select.append(opt);
    }
    const resultHost = node('div');
    let comparisonRequestToken = 0;
    const loadComparison = async () => {
      const reqId = ++comparisonRequestToken;
      const rightEditionKey = select.value;
      resultHost.replaceChildren(paragraph('正在读取已落库测量数据（只读，不触发扫描）…', 'dialog-note'));
      const data = await invoke('library:quality', {
        scope: 'edition-comparison',
        leftEditionKey,
        rightEditionKey
      }, {quiet: true});
      if (!isCurrent() || reqId !== comparisonRequestToken) return;
      resultHost.replaceChildren();
      if (!data) {
        resultHost.append(paragraph('无法读取发行版本对照数据。', 'dialog-note'));
        return;
      }
      if (data.storageStatus === 'unavailable') {
        resultHost.append(paragraph('测量数据库当前不可用，无法读取已有测量；原文件已保留。', 'dialog-note'));
      }
      if (data.evidenceState === 'stale' || data.retryRequired) {
        resultHost.append(paragraph('此对照结果基于旧曲库快照，请刷新后再判断。', 'dialog-note'));
      }
      const fmtVal = (v, unit = '') => Number.isFinite(v) ? `${v.toFixed(2)}${unit}` : '未知';
      const fmtDelta = (v, unit = '') => Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}${unit}` : '—';
      const summary = node('dl', 'detail-grid');
      const leftLabel = clean(data.left?.editionShortLabel || data.left?.album, '版本 A');
      const rightLabel = clean(data.right?.editionShortLabel || data.right?.album, '版本 B');
      summary.append(
        node('dt', '', `A：${leftLabel}`),
        node('dd', '', `已测 ${data.left.measuredCurrentCount}/${data.left.totalTracks} 轨 · 整碟 LUFS ${fmtVal(data.left.albumIntegratedLufs, ' LUFS')} · 最高真峰 ${fmtVal(data.left.maxTruePeakDbtp, ' dBTP')} · 削波风险 ${data.left.clippingRiskCount} 轨`),
        node('dt', '', `B：${rightLabel}`),
        node('dd', '', `已测 ${data.right.measuredCurrentCount}/${data.right.totalTracks} 轨 · 整碟 LUFS ${fmtVal(data.right.albumIntegratedLufs, ' LUFS')} · 最高真峰 ${fmtVal(data.right.maxTruePeakDbtp, ' dBTP')} · 削波风险 ${data.right.clippingRiskCount} 轨`),
        node('dt', '', '配对统计'),
        node('dd', '', `匹配 ${data.pairing.matchedCount} · 歧义 ${data.pairing.ambiguousCount} · 仅 A ${data.pairing.leftOnlyCount} · 仅 B ${data.pairing.rightOnlyCount}`)
      );
      resultHost.append(summary);
      for (const note of data.comparabilityNotes || []) {
        resultHost.append(paragraph(note, 'dialog-note'));
      }
      const listWrap = node('div', 'menu-list');
      listWrap.style.maxHeight = '280px';
      listWrap.style.overflowY = 'auto';
      for (const row of data.rows || []) {
        const prefix = row.pairKey ? `[${row.pairKey}]` : '[未编号]';
        if (row.matchStatus === 'matched') {
          const d = row.deltas || {};
          const warn = row.durationWarning ? ` · 时长差 ${row.durationDiffSec}s` : '';
          const line = node('div', 'dialog-row');
          line.style.justifyContent = 'space-between';
          line.append(paragraph(
            `${prefix} ${clean(row.left?.title || row.right?.title, '')} · LUFS ${fmtVal(row.left?.lufs)} vs ${fmtVal(row.right?.lufs)} (${fmtDelta(d.lufs, ' LU')}) · TP ${fmtVal(row.left?.truePeak)} vs ${fmtVal(row.right?.truePeak)} · DR ${fmtVal(row.left?.drScore)} vs ${fmtVal(row.right?.drScore)}${warn}`,
            'dialog-note'
          ));
          if (row.left?.trackId && row.right?.trackId) {
            line.append(button('逐帧对比', 'button subtle', () => {
              const tA = app.getTrack(row.left.trackId);
              const tB = app.getTrack(row.right.trackId);
              if (tA && tB) {
                resetDialog();
                app.setView?.('lab');
                extensions.hifiLab?.assignTrackSample?.('a', tA);
                extensions.hifiLab?.assignTrackSample?.('b', tB);
              }
            }));
          }
          listWrap.append(line);
        } else {
          const label = row.matchStatus === 'ambiguous' ? '歧义未配对' : (row.matchStatus === 'left-only' ? '仅版本 A' : '仅版本 B');
          const titleText = clean(row.left?.title || row.right?.title, '未知曲目');
          listWrap.append(paragraph(`${prefix} ${titleText}（${label}）`, 'dialog-note'));
        }
      }
      resultHost.append(listWrap);
      const unmeasuredIds = [];
      for (const tr of app.tracks()) {
        if ((tr.editionKey === leftEditionKey || tr.editionKey === rightEditionKey) && tr.valid !== false && tr.supported !== false && tr.id) {
          unmeasuredIds.push(tr.id);
        }
      }
      if (unmeasuredIds.length && state.capabilities?.persistUIState === true && app.libraryWritable() &&
          (data.left.unmeasuredCount > 0 || data.right.unmeasuredCount > 0 || data.left.truncated || data.right.truncated)) {
        const actions = node('div', 'dialog-actions');
        actions.append(button('后台补测这两个版本（独占让路）', 'button primary', () => {
          void openBatchDialog({trackIds: unmeasuredIds.slice(0, 500), title: '双版本补测'});
        }, 'lab'));
        resultHost.append(actions);
      }
    };
    select.addEventListener('change', () => { void loadComparison(); });
    selectorRow.append(node('span', 'dialog-note', '对照版本 B：'), select);
    body.append(selectorRow, resultHost);
    void loadComparison();
  }
  const CONTINUITY_STATUS_LABELS = Object.freeze({
    eligible: '可尝试连续',
    'requires-reopen': '需重新开流',
    'needs-measurement': '需连续峰值测量',
    blocked: '已阻断',
    unknown: '未知（待开流确认）'
  });
  const CONTINUITY_ROUTE_LABELS = Object.freeze({
    'cue-contiguous': '同源 CUE 连续',
    'cue-dsp-album-gain': '同源 CUE 专辑响度连续',
    'cue-dsp-src': '同源 CUE 连续 SRC',
    'file-gapless': '同格式文件无缝',
    dsd: 'DSD 重开'
  });
  const CONTINUITY_REASON_LABELS = Object.freeze({
    MISSING_MEMBER: '该位置曲目缺失，不跨轨虚构相邻边界',
    UNPLAYABLE_MEMBER: '该曲目不可播放或不受支持，无法连续',
    RESOLVE_FAILED: '物理音频源解析失败，无法判断连续性',
    END_LATCH_TERMINAL: '已设播完即停终点',
    DSD_REOPEN_REQUIRED: 'DSD 曲目需独立重开输出',
    FILTER_TOPOLOGY_CHANGED: '相邻曲目去加重或滤波拓扑变化',
    FILTERED_CONTINUATION_UNSUPPORTED: '当前滤波（PEQ / 去加重）规划不支持连续播放，将安全重开',
    DIFFERENT_BACKING_FILE: '多文件 CUE 指向不同物理音频源',
    NON_CONTIGUOUS_CUE: 'CUE 分轨不连续或区间存在间隔',
    HELPER_CAPABILITY_UNKNOWN: '当前未开流或播放内核能力未知，无法提前断言连续',
    SAME_SOURCE_CUE: '同一物理音频源相邻 CUE 分轨',
    NON_EXCLUSIVE_OUTPUT: '当前非独占 PCM 处理输出',
    FORMAT_NOT_ANALYZABLE: '底层格式非可扫描 WAV/FLAC，无法用于 DSP 连续测量',
    PER_TRACK_LOUDNESS: '已开启单曲响度归一化，切轨增益变化需重开',
    EDITION_CHANGED: '跨发行版本切换',
    CONTINUOUS_SRC_GATE_DISABLED: '连续 SRC 门控默认关闭（STILL_CONTINUOUS_SRC_CUE=0）',
    CONTINUOUS_SRC_PEAK_REQUIRED: '需整段连续 SRC 峰值证据核验',
    SAME_SOURCE_ALBUM_GAIN: '同源相邻 CUE 且专辑增益一致',
    INDEPENDENT_FILE_DSP_REOPEN: '独立文件在 PCM 处理态下需重新开流',
    DUPLICATE_URI_REOPEN: '同一物理文件连续重复，独立文件无缝不复用',
    CONTAINER_MISMATCH: '音频容器不同或非 WAV/FLAC',
    SAMPLE_RATE_CHANGED: '采样率变化',
    BIT_DEPTH_CHANGED: '有效位深变化',
    CHANNELS_CHANGED: '声道数变化',
    MATCHING_PCM_FILES: '同容器、同采样率、同位深与声道的独立 PCM 文件'
  });
  function openContinuityPreviewDialog(preview, title = '') {
    const body = node('div');
    const counts = preview.statusCounts || {};
    const countParts = Object.entries(CONTINUITY_STATUS_LABELS)
      .filter(([key]) => Number(counts[key]) > 0)
      .map(([key, label]) => `${label} ${counts[key]}`);
    const reqInfo = preview.truncated
      ? `（请求 ${preview.requestedCount ?? preview.trackCount} 轨，已按上限截取前 ${preview.trackCount} 轨）`
      : '';
    body.append(paragraph(
      `${title ? `「${clean(title, '')}」` : ''}共 ${preview.trackCount} 轨 · ${preview.boundaries.length} 处边界${reqInfo}。${countParts.length ? `汇总：${countParts.join(' · ')}。` : ''}`
    ));
    body.append(paragraph(
      `只读预检 · 硬件实测：未取得（hardwareMeasured = false）· 连续 SRC 门控：${preview.continuousSrcEnabled ? '已显式开启' : '默认关闭'} · 实际播放时仍须重新核验。`,
      'dialog-note'
    ));
    if (preview.evidenceState === 'stale' || preview.retryRequired) {
      body.append(paragraph(
        '提示：此结果基于旧曲库或输出快照，请刷新后重新预检。',
        'dialog-note'
      ));
    }
    if (preview.libraryRevision != null || preview.outputRevision != null) {
      body.append(paragraph(
        `快照修订：曲库 #${preview.libraryRevision ?? '—'} · 输出 #${preview.outputRevision ?? '—'}`,
        'dialog-note'
      ));
    }
    const listWrap = node('div', 'menu-list');
    listWrap.style.maxHeight = '320px';
    listWrap.style.overflowY = 'auto';
    if (!preview.boundaries.length) {
      listWrap.append(paragraph('少于 2 首曲目，无切换边界。', 'dialog-note'));
    } else {
      for (const b of preview.boundaries) {
        const statusLabel = CONTINUITY_STATUS_LABELS[b.status] || b.status;
        const routeLabel = b.route ? `（${CONTINUITY_ROUTE_LABELS[b.route] || b.route}）` : '';
        const reasonLabel = CONTINUITY_REASON_LABELS[b.reason] || b.reason;
        const pregapSuffix = Number.isInteger(b.pregapFrames) && b.pregapFrames > 0
          ? ` · 预间隙 ${b.pregapFrames} 帧 (${(b.pregapFrames / 75).toFixed(2)}s)${b.pregapNotice ? `（${b.pregapNotice}）` : ''}`
          : '';
        listWrap.append(paragraph(
          `#${b.fromIndex + 1}→#${b.toIndex + 1} · ${statusLabel}${routeLabel}：${reasonLabel}${pregapSuffix}`,
          'dialog-note'
        ));
      }
    }
    body.append(listWrap);
    setDialog('唱片连续性只读预检', body);
  }
  function handlePausedFilterRecovery(info) {
    if (info?.code !== 'PCM_SEEK_REOPEN_REQUIRED' || !Array.isArray(info.recoveryOptions) || !info.recoveryOptions.length) return;
    if (!Number.isSafeInteger(info.holdGeneration) || info.holdGeneration < 1) {
      notify(info.error || '当前播放状态未建立可恢复的暂停锚点，请停止后重新播放。', {tone: 'error'});
      return;
    }
    const boundHoldGen = info.holdGeneration;
    const boundGen = Number.isSafeInteger(info.generation) && info.generation >= 0 ? info.generation : undefined;
    const recoveryRestricted = state.capabilities?.persistUIState === false ||
      state.library?.status?.readOnly === true ||
      state.library?.status?.recovered === true ||
      state.player?.readOnly === true;
    const body = node('div');
    body.append(paragraph(info.error || '当前滤波路线无法直接从暂停位置恢复，请选择继续播放方式（不会修改已保存音频偏好）：'));
    if (recoveryRestricted) {
      body.append(paragraph('当前处于只读/恢复受限模式，暂停恢复操作已禁用。', 'dialog-note'));
    }
    const menu = node('div', 'menu-list');
    for (const option of info.recoveryOptions) {
      if (!option || typeof option.id !== 'string' || option.id === 'keep-paused') continue;
      const btn = button(clean(option.label, option.id), 'menu-action', async () => {
        resetDialog();
        const result = await invoke('player:recoverPaused', {
          action: option.id,
          ...(boundGen !== undefined ? {generation: boundGen} : {}),
          holdGeneration: boundHoldGen
        });
        if (result) app.updatePlayer?.(result);
      });
      btn.disabled = recoveryRestricted;
      btn.dataset.recoveryAction = option.id;
      menu.append(btn);
      if (typeof option.detail === 'string' && option.detail.trim()) {
        const detailNote = paragraph(option.detail.trim(), 'dialog-note');
        detailNote.style.overflowWrap = 'anywhere';
        menu.append(detailNote);
      }
    }
    if (menu.children.length) body.append(menu);
    const keep = info.recoveryOptions.find(item => item?.id === 'keep-paused');
    const actions = node('div', 'dialog-actions');
    actions.append(button(clean(keep?.label, '保持暂停'), 'button', () => {
      resetDialog();
      if (recoveryRestricted) return;
      void invoke('player:recoverPaused', {
        action: 'keep-paused',
        ...(boundGen !== undefined ? {generation: boundGen} : {}),
        holdGeneration: boundHoldGen
      }, {quiet: true});
    }));
    body.append(actions);
    setDialog('选择暂停恢复方式', body);
  }

  function handleUnverifiedPcmCombination(request, info, row) {
    if (info?.code !== 'ERR_PCM_COMBINATION_UNVERIFIED') return;
    const body = node('div');
    body.append(paragraph(info.error || info.message || '当前输出偏好与滤波组合尚未通过本版验证，请选择本次播放方式（不会修改已保存的音频偏好）：'));
    const choices = Array.isArray(info.choices) ? info.choices : [];
    const actionChoices = choices.filter(c => c && (c.id === 'bypass-once' || c.id === 'same-rate-once'));
    const cancelChoice = choices.find(c => c && c.id === 'cancel');
    const menu = node('div', 'menu-list');
    for (const choice of actionChoices) {
      const label = clean(choice.label, choice.id === 'bypass-once' ? '本次旁路滤波播放' : '本次使用同率路线播放');
      const btn = button(label, 'menu-action', () => {
        resetDialog();
        const retryRequest = {...request, filterPolicyOverride: choice.id};
        if (Object.hasOwn(retryRequest, 'selectionToken')) {
          const liveGen = Number.isSafeInteger(state.player?.generation) && state.player.generation >= 0 ? state.player.generation : null;
          const infoGen = Number.isSafeInteger(info?.generation) && info.generation >= 0 ? info.generation : null;
          const nextGen = liveGen !== null && infoGen !== null ? Math.max(liveGen, infoGen) : (liveGen ?? infoGen);
          if (nextGen !== null) retryRequest.generation = nextGen;
        }
        void app.playRequest(row || node('div'), retryRequest);
      });
      btn.dataset.filterOverride = choice.id;
      menu.append(btn);
      if (typeof choice.detail === 'string' && choice.detail.trim()) {
        const detailNote = paragraph(choice.detail.trim(), 'dialog-note');
        detailNote.style.overflowWrap = 'anywhere';
        menu.append(detailNote);
      }
    }
    if (menu.children.length) body.append(menu);
    const actions = node('div', 'dialog-actions');
    actions.append(button(clean(cancelChoice?.label, '取消'), 'button', resetDialog));
    body.append(actions);
    setDialog('确认本次播放路线', body);
  }

  function createHifiPreferences(outputs, current) {
    const controls = [];
    const selected = outputs.selected, pcm = outputs.pcmPreferences;
    function confirmFullScaleDsdDialog(mode) {
      const body = node('div');
      body.append(paragraph('当前设备音量或上限低于 100%。开启 DSD（DoP / 原生 ASIO）将绕过 PCM 数字音量与上限，以 100% 满幅直通输出到 DAC。请先调低功放或耳放音量。'));
      const actions = node('div', 'dialog-actions');
      actions.append(
        button('取消（保留 PCM）', 'button', () => { void showAudioSettings('audio'); }),
        button('确认满幅直通', 'button primary', async () => {
          const ok = await invoke('audio:preferences', {dsdMode: mode, confirmFullScaleDsd: true});
          if (ok) {
            notify('已启用 DSD 直通。');
            void showAudioSettings('audio');
          }
        })
      );
      body.append(actions);
      setDialog('确认满幅 DSD 直通', body, {onBack: () => showAudioSettings('audio')});
    }
    async function save(payload, target) {
      target.disabled = true;
      try {
        const res = await app.tryInvoke('audio:preferences', payload, {isCurrent: current, quiet: true});
        if (!current()) return;
        if (res.ok) {
          notify('已保存音频设置。');
          void showAudioSettings('audio');
          return;
        }
        if (res.code === 'DSD_FULL_SCALE_CONFIRMATION_REQUIRED' && payload?.dsdMode) {
          confirmFullScaleDsdDialog(payload.dsdMode);
          return;
        }
        if (!res.canceled) notify(res.error || '操作未完成，请稍后重试。', {tone: 'error'});
      } finally {if (current()) target.disabled = false;}
    }
    if (selected?.mode === 'wasapi-exclusive' && pcm && outputs.pcmProcessingSupported) {
      const rules = pcm.rateRules.filter(rule => rule.deviceId === selected.id);
      const first = rules[0];
      const source = hifiNumber('解码源采样率 (Hz)', first?.sourceRate ?? 44100, 8000, 768000);
      const target = hifiNumber('目标采样率 (Hz)', first?.targetRate ?? 48000, 8000, 768000);
      const conversion = hifiSelect('转换策略', [['follow', '跟随源（清除规则）'], ['off', '禁用规则'], ['fixed', '固定目标采样率']], first?.mode ?? 'follow');
      const sync = () => {target.row.hidden = conversion.select.value !== 'fixed';};
      sync();
      conversion.select.addEventListener('change', sync);
      source.input.addEventListener('change', () => {
        const rule = rules.find(item => item.sourceRate === source.input.valueAsNumber);
        conversion.select.value = rule?.mode ?? 'follow';
        if (rule?.targetRate) target.input.value = rule.targetRate;
        sync();
      });
      const ruleList = node('ul');
      for (const rule of rules) ruleList.append(node('li', '', rule.mode === 'fixed' ?
        rule.sourceRate + ' → ' + rule.targetRate + ' Hz' : rule.sourceRate + ' Hz · 已禁用'));
      controls.push(section('当前设备的采样率规则', source.row, conversion.row, target.row,
        button('保存采样率规则', 'button', event => {
          const mode = conversion.select.value;
          if (!source.input.reportValidity() || (mode === 'fixed' && !target.input.reportValidity())) return;
          void save({rateRule: {deviceId: selected.id, sourceRate: source.input.valueAsNumber, mode,
            ...(mode === 'fixed' && {targetRate: target.input.valueAsNumber})}}, event.currentTarget);
        }), ...(rules.length ? [ruleList] : [])));
      const loudness = hifiSelect('响度整平', [['off', '关闭'], ['track', '按曲目'], ['album', '按专辑']], pcm.loudness.mode);
      const lufs = hifiNumber('目标响度 (LUFS)', pcm.loudness.targetLufs, -80, -5, 0.1);
      const peak = hifiNumber('真峰上限 (dBTP)', pcm.loudness.truePeakDbtp, -20, 0, 0.1);
      controls.push(section('响度与真峰', loudness.row, lufs.row, peak.row, button('保存响度设置', 'button', event => {
        if (lufs.input.reportValidity() && peak.input.reportValidity())
          void save({loudness: {mode: loudness.select.value, targetLufs: lufs.input.valueAsNumber,
            truePeakDbtp: peak.input.valueAsNumber}}, event.currentTarget);
      })));
    }
    if (outputs.dsdTransportSupported && selected?.mode === 'wasapi-exclusive') {
      const choices = [['off', '关闭'], ...(outputs.verifiedDsdModes || []).map(mode =>
        [mode, mode === 'dop' ? 'WASAPI 独占 DoP' : '匹配驱动原生 ASIO'])];
      const dsd = hifiSelect('DSD 输出', choices, choices.some(([mode]) => mode === outputs.dsdMode) ? outputs.dsdMode : 'off');
      controls.push(choices.length === 1
        ? section('DSD 输出', paragraph('当前设备没有已核验的 DoP 载波或匹配的原生 ASIO 驱动。'))
        : section('DSD 输出', dsd.row, button('保存 DSD 路线', 'button', event => void save({dsdMode: dsd.select.value}, event.currentTarget))));
    }
    return controls;
  }

  function validContact(value) {
    if (!value) return true;
    if (value.length > 200 || /[\u0000-\u0020\u007f-\u009f()<>"\\]/u.test(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return false;
    if (/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value)) return true;
    try { const url = new URL(value); return /^https:\/\//i.test(value) && url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !/[^\x21-\x7e]/u.test(value) && !/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value); } catch { return false; }
  }
  async function drainContacts() {
    if (contactRunning) return; contactRunning = true;
    while (pendingContact) {
      const intent = pendingContact; pendingContact = null;
      const result = await invoke('settings:update', {patch: {onlineCovers: {musicBrainzContact: intent.value}}}, {quiet: true});
      const confirmed = result?.onlineCovers?.musicBrainzContact;
      const accepted = typeof confirmed === 'string' && validContact(confirmed) && app.actions.acceptMusicBrainzContact(confirmed);
      if (intent.sequence === contactSequence && intent.current()) {
        intent.input.value = state.settings.onlineCovers?.musicBrainzContact || '';
        intent.status.textContent = accepted ? '已保存' : '未保存，已保留原设置';
      }
    }
    contactRunning = false;
  }
  function contactSettings(current) {
    const body = section('在线封面联系信息'), row = node('div', 'dialog-row'), label = node('label', '', 'MusicBrainz'), input = node('input'), status = paragraph('');
    input.type = 'text'; input.maxLength = 200; input.value = state.settings.onlineCovers?.musicBrainzContact || ''; input.placeholder = '邮箱或 HTTPS 联系页'; input.setAttribute('aria-label', 'MusicBrainz 联系信息'); input.disabled = state.capabilities.persistUIState !== true;
    const save = button('保存', 'button', () => {
      if (!current() || state.capabilities.persistUIState !== true) return;
      const value = input.value.trim();
      if (!validContact(value)) { status.textContent = '请输入有效邮箱或 HTTPS 联系页'; return; }
      pendingContact = {value, input, status, current, sequence: ++contactSequence}; status.textContent = '保存中…'; void drainContacts();
    }); save.disabled = input.disabled;
    input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); save.click(); } });
    row.append(label, input, save); body.append(row, status); return body;
  }
  function cacheLocalOutputLabel(label) {
    if (!label) return;
    cachedLocalOutputLabel = label;
    lastSourceOutputName = state.sources.local?.outputConnection?.output?.name || lastSourceOutputName;
  }
  function getAudioOutputLabel() {
    const sourceName = state.sources.local?.outputConnection?.output?.name || '';
    if (sourceName && sourceName !== lastSourceOutputName) {
      lastSourceOutputName = sourceName;
      cachedLocalOutputLabel = '';
    }
    return cachedLocalOutputLabel || sourceName || '';
  }
  let activeSettingsTab = 'general', refreshAudioSettings = null;
  async function showAudioSettings(initialTab = 'general') {
    if (typeof initialTab === 'string' && ['general', 'audio', 'lyrics', 'desktop'].includes(initialTab)) activeSettingsTab = initialTab;
    const body = node('div', 'settings-shell'), loading = paragraph('正在读取播放器与输出信息…');
    const token = setDialog('音频与设置', body);
    const current = () => token === dialogRevision && $('dialog').open && $('dialogBody').contains(body);
    const topStrip = node('div', 'settings-top-strip');
    claimSettingsControl('connectionStrip', topStrip);
    body.append(topStrip);
    body.append(loading);
    const initialPlayer = state.player;
    const [outputs, details, restore, peqRes] = await Promise.all([invoke('audio:outputs', {}, {quiet: true}), invoke('audio:details', {}, {quiet: true}), invoke('app:restoreInfo', {}, {quiet: true}), app.tryInvoke('audio:peqList', {}, {quiet: true})]);
    if (!current()) return;
    loading.remove();
    const selectedOutput = outputs?.outputs?.find(output => output.id === outputs?.selected?.id);
    const resolvedOutputLabel = details?.selection?.name || details?.outputConnection?.output?.name || outputs?.selected?.name || selectedOutput?.name || '';
    cacheLocalOutputLabel(resolvedOutputLabel);
    app.syncFooterAudioTooltip?.(getAudioOutputLabel());

    const tabs = node('div', 'settings-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '设置分类');
    const panes = {
      general: node('div', 'settings-pane'),
      audio: node('div', 'settings-pane'),
      lyrics: node('div', 'settings-pane'),
      desktop: node('div', 'settings-pane')
    };
    const tabButtons = {};
    const tabKeys = ['general', 'audio', 'lyrics', 'desktop'];
    const selectTab = (key, focus = false) => {
      activeSettingsTab = key;
      for (const [id, pane] of Object.entries(panes)) {
        const active = id === key;
        pane.hidden = !active;
        tabButtons[id].classList.toggle('active', active);
        tabButtons[id].setAttribute('aria-selected', String(active));
        tabButtons[id].tabIndex = active ? 0 : -1;
      }
      if (focus) tabButtons[key]?.focus?.({preventScroll: true});
      if (key === 'audio') refreshAudioSettings?.();
    };
    for (const [id, label] of [['general', '常规'], ['audio', '音频'], ['lyrics', '歌词'], ['desktop', '桌面']]) {
      const tab = button(label, 'settings-tab', () => selectTab(id));
      tab.id = `settings-tab-${id}`;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', `settings-pane-${id}`);
      panes[id].id = `settings-pane-${id}`;
      panes[id].setAttribute('role', 'tabpanel');
      panes[id].setAttribute('aria-labelledby', tab.id);
      tabButtons[id] = tab;
      tabs.append(tab);
    }
    tabs.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const idx = tabKeys.indexOf(activeSettingsTab);
      if (idx < 0) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabKeys.length - 1 :
        event.key === 'ArrowRight' ? (idx + 1) % tabKeys.length : (idx - 1 + tabKeys.length) % tabKeys.length;
      selectTab(tabKeys[next], true);
    });

    const appearanceSection = section('界面与外观');
    const canSaveAppearance = state.capabilities.persistUIState === true;
    const currentTheme = state.settings.appearance?.theme || 'obsidian';
    const currentAccentMode = state.settings.appearance?.accentMode ?? 'none';
    const themeCards = node('div', 'theme-cards');
    const themeButtons = [];
    for (const [id, title] of [
      ['obsidian', '黑曜石'],
      ['warm-studio', '暖石墨'],
      ['paper-light', '宣纸']
    ]) {
      const card = node('button', 'theme-card');
      card.type = 'button';
      card.dataset.themeChoice = id;
      card.disabled = !canSaveAppearance;
      card.setAttribute('aria-pressed', String(currentTheme === id));
      card.append(node('div', `theme-preview ${id}`), node('strong', '', title));
      card.addEventListener('click', async () => {
        const res = await settingPatch('appearance', 'theme', id);
        if (res && current()) {
          for (const b of themeButtons) b.setAttribute('aria-pressed', String(b.dataset.themeChoice === (res.appearance?.theme || id)));
        }
      });
      themeButtons.push(card);
      themeCards.append(card);
    }
    const modeRow = node('div', 'appearance-modes');
    const modeButtons = [];
    for (const [modeId, modeLabel] of [['none', '原色封面'], ['color', '单色影调']]) {
      const btn = node('button', 'button appearance-mode', modeLabel);
      btn.type = 'button';
      btn.dataset.modeChoice = modeId;
      btn.disabled = !canSaveAppearance;
      btn.setAttribute('aria-pressed', String(currentAccentMode === modeId));
      btn.addEventListener('click', async () => {
        const res = await settingPatch('appearance', 'accentMode', modeId);
        if (res && current()) {
          for (const b of modeButtons) b.setAttribute('aria-pressed', String(b.dataset.modeChoice === (res.appearance?.accentMode || modeId)));
        }
      });
      modeButtons.push(btn);
      modeRow.append(btn);
    }
    const appearanceRow = node('div', 'settings-inline-row'), appearanceSwitches = node('div', 'switch-stack');
    appearanceRow.append(modeRow, button('调色板', 'button', () => glass?.openAppearance({onBack: () => showAudioSettings('general')}), 'palette'));
    appearanceSwitches.append(switchRow('减少界面动效', 'appearance', 'reducedMotion'), switchRow('听音页显示音质规格', 'appearance', 'showAudioSpecs', true));
    appearanceSection.append(themeCards, appearanceRow, appearanceSwitches);
    const playback = section('播放与歌词');
    claimSettingsControl('settingsPlaybackControls', playback);
    const librarySection = section('音乐库'), libraryActions = node('div', 'settings-shortcuts');
    libraryActions.append(
      app.markLibraryWrite(button('导入文件夹', 'button', () => app.importMusic('folder'), 'plus')),
      app.markLibraryWrite(button('导入文件', 'button', () => app.importMusic('files'))),
      app.markLibraryWrite(button('刷新', 'button', () => app.refreshLibrary(), 'refresh'))
    );
    librarySection.append(libraryActions);
    const watchWrap = node('div', 'watch-settings');
    const watchLabel = node('label', 'switch-row');
    const watchInput = node('input');
    watchInput.type = 'checkbox';
    watchInput.checked = state.settings.library?.watchFolders === true;
    watchInput.disabled = state.capabilities.persistUIState !== true || !app.libraryWritable();
    watchLabel.append(watchInput, node('span', '', '监听已授权目录变化'));
    const watchList = node('div', 'watch-list');
    const watchStateLabels = {idle: '空闲', scanning: '扫描中', unavailable: '不可用', disabled: '已关闭'};
    let watchItems = [], watchCursor = null, watchReqSeq = 0;
    const renderWatchStatus = (statusData, append = false) => {
      watchList.replaceChildren();
      if (!statusData) return;
      const rows = Array.isArray(statusData.items) ? statusData.items : [];
      watchItems = append ? [...watchItems, ...rows] : rows;
      watchCursor = typeof statusData.nextCursor === 'string' && statusData.nextCursor ? statusData.nextCursor : null;
      if (!watchItems.length) {
        watchList.append(paragraph(statusData.enabled ? '暂无已授权的监听目录。' : '目录值守已关闭；仅监听已授权的曲库目录。'));
        return;
      }
      for (const item of watchItems) {
        const wRow = node('div', 'watch-row');
        const st = watchStateLabels[item.state] || item.state || '未知';
        wRow.append(node('span', 'watch-label', clean(item.label, '未命名目录')), node('span', `watch-state is-${clean(item.state, 'disabled')}`, st));
        watchList.append(wRow);
      }
      if (watchCursor) {
        watchList.append(button('加载更多', 'button', () => { void loadWatchStatus({cursor: watchCursor, append: true}); }));
      }
    };
    const loadWatchStatus = async ({cursor = null, append = false} = {}) => {
      const seq = ++watchReqSeq;
      const res = await app.tryInvoke('library:watchStatus', cursor ? {cursor, limit: 50} : {limit: 50}, {quiet: true});
      if (!current() || seq !== watchReqSeq) return;
      if (!res.ok) {
        if (res.code === 'ERR_STILL_REVISION' && append) { void loadWatchStatus({append: false}); }
        return;
      }
      if (res.value) renderWatchStatus(res.value, append);
    };
    watchInput.addEventListener('change', async () => {
      if (watchInput.disabled) return;
      const next = watchInput.checked;
      watchInput.disabled = true;
      try {
        const updated = await settingPatch('library', 'watchFolders', next);
        if (!current()) return;
        watchInput.checked = updated ? updated.library?.watchFolders === true : (state.settings.library?.watchFolders === true);
        if (updated) await loadWatchStatus({append: false});
      } finally {
        if (current()) watchInput.disabled = state.capabilities.persistUIState !== true || !app.libraryWritable();
      }
    });
    watchWrap.append(watchLabel, watchList);
    librarySection.append(watchWrap);
    void loadWatchStatus({append: false});
    const outputSection = section('输出设备');
    if (outputs?.outputs?.length) {
      const row = node('div', 'dialog-row'), label = node('label', '', '本地播放输出'), select = node('select');
      const savedId = outputs.selected?.id || '';
      let confirmedId = outputs.outputs.some(output => output.id === savedId) ? savedId : '';
      label.htmlFor = 'outputSelect'; select.id = label.htmlFor;
      for (const output of outputs.outputs) {
        const option = node('option', '', [output.typeName, output.name].filter(Boolean).join(' · ') || output.id);
        option.value = output.id; select.append(option);
      }
      if (confirmedId) select.value = confirmedId;
      else {
        const option = node('option', '', savedId ? '已保存设备不可用，请重新选择' : '当前输出未确认，请重新选择');
        option.value = ''; option.disabled = true; option.selected = true; select.append(option); select.value = '';
      }
      let outputGlass = null;
      select.addEventListener('change', async () => {
        if (!select.value) return;
        select.disabled = true; outputGlass?.sync();
        $('volume')?.setAttribute('aria-busy', 'true');
        try {
          const selected = await invoke('audio:select', {id: select.value}, {isCurrent: current});
          if (!current()) return;
          if (selected?.selected?.id && outputs.outputs.some(output => output.id === selected.selected.id)) {
            confirmedId = selected.selected.id; select.value = confirmedId;
            const chosen = outputs.outputs.find(output => output.id === confirmedId);
            const nextLabel = selected.selected.name || chosen?.name || '';
            cacheLocalOutputLabel(nextLabel);
            app.syncFooterAudioTooltip?.(getAudioOutputLabel());
            notify('已选择设备，下次播放时打开。');
            void showAudioSettings('audio');
            return;
          }
          select.value = confirmedId;
        } finally {
          $('volume')?.removeAttribute('aria-busy');
          if (current()) { select.disabled = false; outputGlass?.sync(); }
        }
      });
      row.append(label, select);
      outputGlass = app.createGlassSelect?.(select, {align: 'right'});
      outputSection.append(row);
      const limitValue = Number(outputs.volumeLimit ?? outputs.limit);
      if (confirmedId && Number.isFinite(limitValue)) {
        const canWrite = state.capabilities.persistUIState === true;
        const limitRow = node('div', 'dialog-row'), limitLabel = node('label', '', '这台设备音量上限 (%)');
        const limitInput = node('input');
        limitLabel.htmlFor = 'outputVolumeLimit'; limitInput.id = limitLabel.htmlFor;
        limitInput.type = 'number'; limitInput.min = '5'; limitInput.max = '100'; limitInput.step = '1';
        limitInput.value = String(Math.round(Math.max(0.05, Math.min(1, limitValue)) * 100));
        limitInput.disabled = !canWrite;
        const saveLimit = button('保存上限', 'button', async () => {
          const pct = Math.round(Number(limitInput.value));
          if (!Number.isFinite(pct) || pct < 5 || pct > 100) { notify('请输入 5 到 100 之间的音量上限百分比。'); return; }
          const rev = outputs.outputRevision;
          const payload = {volumeLimit: {deviceId: confirmedId, limit: pct / 100, ...(Number.isSafeInteger(rev) ? {outputRevision: rev} : {})}};
          if (await invoke('audio:preferences', payload, {isCurrent: current}) && current()) {
            notify(`已保存设备音量上限（${pct}%）。`);
            void showAudioSettings('audio');
          }
        });
        saveLimit.disabled = !canWrite;
        limitRow.append(limitLabel, limitInput, saveLimit);
        outputSection.append(limitRow, paragraph('新设备默认音量 20%，上限 100%；设低于 100% 将熄灭 Bit-Perfect。'));
      }
    } else outputSection.append(paragraph('无法读取输出设备'));
    if (outputs?.selected?.mode === 'wasapi-exclusive')
      outputSection.append(...createPrecisionPolicySetting(outputs, current));
    const hifiPreferences = outputs ? createHifiPreferences(outputs, current) : [];
    if (outputs?.hifiAnalysisSupported && extensions.hifiLab) {
      outputSection.append(button('音频实验室', 'button primary', () => {
        closeDialog();
        app.setView?.('lab');
      }, 'lab'));
    }
    const evidence = section('本地音频信息'), dl = node('dl', 'detail-grid');
    const outputConnection = details?.outputConnection || state.sources.local?.outputConnection;
    const backendReachable = details?.backendReachable ?? state.sources.local?.backendReachable ?? state.sources.local?.available;
    detailRow(dl, '本地内核连接', backendReachable === true ? '已连接' : '未连接');
    detailRow(dl, '所选设备', outputConnection?.status === 'connected' ? '已检测到' : outputConnection?.status === 'disconnected' ? '已断开或不可用' : '未知');
    const playerStatus = detailRow(dl, '本地播放器状态');
    detailRow(dl, '本地已选输出', details?.selection?.name || outputConnection?.output?.name || outputs?.selected?.name || '未确认');
    const activeOutput = details?.active;
    const audioStream = detailRow(dl, '当前音频流'), fileFormat = detailRow(dl, '曲目文件规格');
    const signalPath = createSignalPath();
    refreshAudioSettings = () => {
      if (!current() || activeSettingsTab !== 'audio') return;
      const player = state.player, localAudio = hasLocalAudio(player);
      const sameStream = localAudio && hasLocalAudio(initialPlayer) &&
        (player === initialPlayer || Boolean(player.playbackOccurrence && player.playbackOccurrence === initialPlayer.playbackOccurrence));
      const stateLabel = {playing: '播放中', paused: '已暂停', stopped: '已停止'}[player.state];
      setDetailText(playerStatus, player.available ? stateLabel || '未确认' : '未连接');
      setDetailText(audioStream, sameStream && activeOutput ? [activeOutput.typeName, activeOutput.name].filter(Boolean).join(' · ') || '未确认' :
        player.state === 'stopped' && details?.released === true ? '已释放' : '未确认');
      const track = localAudio ? currentTrack() : null;
      setDetailText(fileFormat, track ? [track.codec, track.sampleRate ? `${track.sampleRate} Hz` : '', track.bitsPerSample ? `${track.bitsPerSample} bit` : '',
        track.channels ? `${track.channels} 声道` : ''].filter(Boolean).join(' · ') || '未知' : '未知');
      signalPath.update(player, localAudio, details);
    };
    evidence.append(dl);
    if (outputConnection?.message) evidence.append(paragraph(outputConnection.message));
    if (outputConnection?.retryRequired) evidence.append(paragraph('设备重连后不会自动切换输出或恢复播放；请明确重试连接或选择播放。'));
    if (Array.isArray(details?.unknowns)) evidence.append(paragraph(details.unknowns.join('；')));
    const preferences = section('数据与诊断');
    if (state.sources.local?.message) preferences.append(paragraph(`本地内核：${state.sources.local.message}`));
    const diagnostic = state.sources.local?.backendDiagnostic || restore?.backendError || details?.error || state.player.error;
    if (diagnostic) {
      const details = node('details', 'diagnostics'), raw = typeof diagnostic === 'string' ? diagnostic : JSON.stringify(diagnostic, null, 2);
      details.append(node('summary', '', '查看详细诊断'), node('pre', '', raw)); preferences.append(details);
    }
    if (restore?.dataDir) preferences.append(paragraph(`STILL 数据目录：${restore.dataDir}`));
    const diagActions = node('div', 'settings-shortcuts');
    if (state.capabilities.exportDiagnostics === true) diagActions.append(button('保存诊断状态', 'button', async () => {
      const layout = glass?.diagnosticsLayout();
      const result = await invoke('app:exportDiagnostics', layout ? {layout} : {});
      if (result?.saved === true) notify('诊断状态已保存到 STILL 数据目录。');
    }));
    diagActions.append(button('打开 STILL 数据目录', 'button', () => invoke('app:openDataFolder')));
    preferences.append(diagActions);

    panes.general.append(appearanceSection, librarySection, contactSettings(current), preferences);
    const deemphasisSection = createDeemphasisPolicySection(outputs, current);
    const peqSection = createPeqSection(peqRes?.ok ? peqRes.value : null, outputs, current);
    panes.audio.append(outputSection, deemphasisSection, ...hifiPreferences, ...(peqSection ? [peqSection] : []), signalPath.element, evidence);
    panes.lyrics.append(playback);
    for (const [id, renderSection] of settingsSections) {
      const targetPane = id === 'desktop' ? panes.desktop : panes.audio;
      try { const element = renderSection({app, current}); if (element) targetPane.append(element); }
      catch (_error) { targetPane.append(paragraph(`设置区块 ${id} 暂不可用。`)); }
    }
    if (!panes.desktop.children.length) panes.desktop.append(section('桌面控制', paragraph('当前环境未启用桌面控制。')));
    const settingsLayout = node('div', 'settings-layout');
    const panesHost = node('div', 'settings-panes');
    panesHost.append(panes.general, panes.audio, panes.lyrics, panes.desktop);
    settingsLayout.append(tabs, panesHost);
    body.append(settingsLayout);
    selectTab(activeSettingsTab);
    updateLyricActionAvailability();
  }
  function registerSettingsSection(id, renderSection) {
    if (typeof id !== 'string' || !id.trim() || typeof renderSection !== 'function' || settingsSections.has(id)) throw new TypeError('Invalid or duplicate settings section');
    settingsSections.set(id, renderSection);
  }
  const SETTINGS_CONTROL_IDS = Object.freeze(['settingsPlaybackControls', 'connectionStrip']);
  function claimSettingsControl(id, host) {
    if (!SETTINGS_CONTROL_IDS.includes(id) || !host) return null;
    const control = $(id);
    if (control) host.append(control);
    return control;
  }
  function stashSettingsControls() {
    refreshAudioSettings = null;
    disconnectPeqThemeObserver();
    const home = $('settingsControlsHome');
    if (!home) return;
    for (const id of SETTINGS_CONTROL_IDS) {
      const control = $(id); if (control && control.parentElement !== home) home.append(control);
    }
  }
  $('audioButton').addEventListener('click', () => { void showAudioSettings('general'); }, listenerOptions);

  function clampNumber(value, min, max, fallback) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.max(min, Math.min(max, numeric)) : fallback;
  }
  function settingsChanged(settings) {
    if (motionReduced()) cancelCoverMotion();
    const lyric = settings?.lyrics || {};
    $('lyricsBody').style.setProperty('--lyric-font-size', `${clampNumber(lyric.fontSize, 14, 72, 30)}px`);
    $('lyricsBody').style.setProperty('--translation-size', `${clampNumber(lyric.translationSize, 10, 48, 18)}px`);
    $('lyricsBody').style.setProperty('--lyric-line-height', String(clampNumber(lyric.lineHeight, 1, 3, 1.75)));
    if (state.immersive) { updateImmersiveTrack(); renderLyrics(); }
    redrawPeqCanvases();
  }
  function flashVolumeLimit(limit) {
    const pct = Math.round(Math.max(0.05, Math.min(1, Number(limit) || 1)) * 100);
    const control = $('volumeControl'), readout = $('volumeReadout'), hintText = `这台设备上限 ${pct}%`;
    if (readout) readout.textContent = hintText;
    if (control && !$('volume')?.disabled) {
      control.classList.add('is-dragging');
      if (volumeLimitHintTimer) clearTimeout(volumeLimitHintTimer);
      volumeLimitHintTimer = setTimeout(() => {
        volumeLimitHintTimer = null;
        if (!readout || readout.textContent === hintText) app.syncVolumeReadout?.(false);
      }, 1200);
    }
    notify(`这台设备音量上限 ${pct}%`);
  }
  async function setEndLatch(mode) {
    if (state.capabilities.persistUIState !== true || state.player.readOnly === true) return null;
    const p = state.player;
    const payload = {
      mode,
      ...(Number.isSafeInteger(p.generation) && p.generation >= 0 ? {generation: p.generation} : {}),
      ...(typeof p.playbackOccurrence === 'string' && /^[a-f0-9]{64}$/.test(p.playbackOccurrence) ? {playbackOccurrence: p.playbackOccurrence} : {})
    };
    const res = await app.tryInvoke('player:endLatch', payload, {quiet: true});
    if (res.ok && res.value) { app.updatePlayer(res.value); return res.value; }
    if (!res.canceled) notify(res.error || '没能设上播完即停', {tone: 'error'});
    return null;
  }
  const LATCH_SUFFIX_RE = /(?:\s*·\s*(?:播完这首|播完这张|播完这部作品))+$/u;
  function orderVisualActive(player) {
    const orders = Array.isArray(player?.playbackOrders) ? player.playbackOrders : [];
    const activeId = player?.playbackOrder?.id != null ? String(player.playbackOrder.id) : '';
    const activeOrder = activeId ? (orders.find(order => String(order.id) === activeId) || player.playbackOrder) : null;
    const text = String(activeOrder?.name || '').trim().toLowerCase();
    return /随机|shuffle|random|重复|循环|repeat|loop|单曲|\bone\b/.test(text);
  }
  function resolveOrderBaseTooltip(trigger) {
    const current = trigger.dataset.tooltip || '';
    const stripped = current.replace(LATCH_SUFFIX_RE, '').trim();
    const stored = (trigger.dataset.baseTooltip || '').replace(LATCH_SUFFIX_RE, '').trim();
    const orderName = clean(state.player?.playbackOrder?.name, '');
    const base = (stripped && !LATCH_SUFFIX_RE.test(current))
      ? stripped
      : (stored || (orderName ? `播放顺序：${orderName}` : (stripped || '播放顺序')));
    trigger.dataset.baseTooltip = base;
    return base;
  }
  function syncOrderLatchMenu(menu, trigger, closeMenu) {
    if (!menu) return;
    for (const old of Array.from(menu.querySelectorAll('[data-latch-node="true"]'))) old.remove();
    const player = state.player, latch = player.endLatch;
    const armed = player.source === 'local' && latch?.state === 'armed' && (latch.mode === 'track' || latch.mode === 'album' || latch.mode === 'work');
    if (trigger) {
      const base = resolveOrderBaseTooltip(trigger);
      const latchText = latch?.mode === 'album' ? '播完这张' : latch?.mode === 'work' ? '播完这部作品' : '播完这首';
      const nextTip = armed ? `${base} · ${latchText}` : base;
      app.setTooltip?.(trigger, nextTip);
      trigger.setAttribute('aria-label', nextTip);
      trigger.classList.toggle('is-active', armed || (!trigger.disabled && orderVisualActive(player)));
    }
    if (state.capabilities.persistUIState !== true || player.readOnly === true) return;
    const divider = node('div', 'ctx-divider');
    divider.setAttribute('role', 'separator');
    divider.dataset.latchNode = 'true';
    menu.append(divider);
    const entries = [
      {mode: 'track', label: '播完这首后停止', iconName: 'pause', disabled: latch?.canArmTrack !== true, selected: armed && latch.mode === 'track'},
      {mode: 'work', label: '播完这部作品后停止', iconName: 'music', disabled: latch?.canArmWork !== true, selected: armed && latch.mode === 'work'},
      {mode: 'album', label: '播完这张专辑后停止', iconName: 'album', disabled: latch?.canArmAlbum !== true, selected: armed && latch.mode === 'album'}
    ];
    if (armed) entries.push({mode: 'off', label: '取消播完即停', iconName: 'close', disabled: false, selected: false});
    for (const item of entries) {
      const opt = node('button', `order-option${item.selected ? ' selected' : ''}`);
      opt.type = 'button';
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', String(item.selected));
      opt.dataset.latchNode = 'true';
      opt.dataset.latchMode = item.mode;
      opt.disabled = item.disabled;
      opt.append(icon(item.iconName), node('span', 'order-option-label', item.label), node('span', 'order-option-check'));
      opt.addEventListener('click', () => {
        closeMenu?.();
        void setEndLatch(item.selected ? 'off' : item.mode);
      });
      menu.append(opt);
    }
  }
  async function resumeFromBookmark() {
    const bm = state.resumeBookmark;
    if (resumePending || !bm || !Number.isSafeInteger(bm.revision) || bm.revision < 1) return null;
    resumePending = true;
    try {
      const res = await app.tryInvoke('player:resumeBookmark', {bookmarkRevision: bm.revision}, {quiet: true});
      if (res.ok && res.value) {
        app.actions.clearResumeBookmark?.();
        app.updatePlayer(res.value);
        return res.value;
      }
      if (res.code === 'PCM_SEEK_REOPEN_REQUIRED' && Array.isArray(res.recoveryOptions) && res.recoveryOptions.length &&
          Number.isSafeInteger(res.holdGeneration) && res.holdGeneration >= 1) {
        handlePausedFilterRecovery(res);
      } else if (res.code === 'STILL_BOOKMARK_CHANGED') {
        app.actions.clearResumeBookmark?.();
        notify('续听书签已失效，请重新选择曲目播放。');
        syncFooterAndListeningExtras(state.player, state.player);
      } else if (!res.canceled) {
        notify(res.error || '无法从上次位置续听。', {tone: 'error'});
      }
      return null;
    } finally { resumePending = false; }
  }
  function setNowSourceBadge(text) {
    const el = $('nowSource');
    if (!el) return;
    if (text) {
      if (el.textContent !== text) el.textContent = text;
      if (el.style.display !== 'block') {
        el.style.display = 'block';
        el.style.fontSize = '10px';
        el.style.lineHeight = '1.2';
        el.style.color = 'var(--faint)';
      }
    } else if (el.style.display) {
      el.style.display = '';
      el.style.fontSize = '';
      el.style.lineHeight = '';
      el.style.color = '';
    }
  }
  function clearBookmarkGhost(player) {
    bookmarkRendered = false;
    $('playerFooter')?.classList.add('is-idle');
    $('nowTitle').textContent = 'STILL';
    $('nowTitle').title = '';
    $('nowTitle').disabled = true;
    $('nowArtist').textContent = player?.available === true ? '' : '来源未连接';
    $('nowArtist').title = $('nowArtist').textContent;
    app.cover($('miniCover'), '', 'music');
    $('seek').max = '0'; $('seek').value = '0'; $('seek').disabled = true;
    $('waveSeek')?.classList.add('disabled');
    $('elapsed').textContent = '0:00';
    app.paintDuration?.(0, 0);
    app.paintRange?.($('seek'));
    if ($('toggle')) $('toggle').disabled = player?.available !== true || !app.localAvailable();
  }
  const AB_LOOP_ERROR_MESSAGES = Object.freeze({
    ERR_AB_LOOP_UNSUPPORTED: '当前播放路线或音频格式不支持 A-B 循环。',
    ERR_AB_LOOP_RANGE: 'A-B 循环区间无效或超出当前曲目范围。',
    ERR_AB_LOOP_BUDGET: 'A-B 循环超过 120 秒或 96 MiB 预算上限。',
    ERR_AB_LOOP_TOO_LATE: '已错过当前区间安全切换点，请重新定位后标记。',
    ERR_AB_LOOP_BUSY: '当前状态暂无法设置 A-B 循环，请先清除现有循环。',
    STILL_CONTEXT_CHANGED: '播放会话或循环状态已变化，请重试。',
    ERR_STILL_BAD_INPUT: 'A-B 循环参数无效。',
    STILL_OUTPUT_RELEASE_UNVERIFIED: '输出释放尚未确认，A-B 循环已停止。',
    ABX_RELEASE_UNVERIFIED: 'A-B 循环尚未确认退出。'
  });
  const AB_LOOP_PHASE_TEXT = Object.freeze({marked: '已标记 A 点', preparing: '准备循环中', active: 'A-B 循环中', clearing: '退出循环中'});
  let abLoopPending = false, abLoopLongPressTimer = null, abLoopLongPressStart = null;
  function abLoopState(player = state.player) {
    return player?.abLoop && typeof player.abLoop === 'object' ? player.abLoop : null;
  }
  function hasValidAbOccurrence(player = state.player) {
    return Number.isSafeInteger(player?.generation) && player.generation >= 0 &&
      typeof player?.playbackOccurrence === 'string' && /^[a-f0-9]{64}$/u.test(player.playbackOccurrence);
  }
  function abLoopEligible(player = state.player) {
    if (!state.immersive || state.capabilities?.persistUIState === false || state.capabilities?.abLoopEnabled === false ||
        state.capabilities?.abLoop === 0 || player?.readOnly === true) return false;
    if (!hasLocalAudio(player) || !hasValidAbOccurrence(player)) return false;
    if (player.dsdTransport || player.pcmProcessing || player.pcmPolicy?.active || player.pcmPolicy?.hasFilter === true || player.pcmPolicy?.hasAppliedProcessing === true || player.deemphasisApplied === true || player.peqActive) return false;
    const track = currentTrack();
    if (track?.path && /\.(?:dsf|dff)$/iu.test(track.path)) return false;
    return true;
  }
  function canClearAbLoop(player = state.player) {
    const ab = abLoopState(player);
    return Boolean(ab && ab.phase && ab.phase !== 'off' && state.capabilities?.persistUIState !== false &&
      player?.readOnly !== true && hasValidAbOccurrence(player));
  }
  function getAbLoopContext() {
    const ab = abLoopState(), phase = ab?.phase || 'off';
    const eligible = abLoopEligible(), canClear = canClearAbLoop();
    if (!eligible && !canClear) return null;
    return {phase, eligible, canClear};
  }
  function formatAbLoopBadge(ab) {
    if (!ab || !AB_LOOP_PHASE_TEXT[ab.phase]) return null;
    const rate = Number.isSafeInteger(ab.sampleRate) && ab.sampleRate > 0 ? ab.sampleRate : 0;
    const eff = Number.isSafeInteger(ab.effectivePeriodFrames) && ab.effectivePeriodFrames > 0 ? ab.effectivePeriodFrames : 0;
    const cf = Number.isSafeInteger(ab.crossfadeFrames) && ab.crossfadeFrames > 0 ? ab.crossfadeFrames : 0;
    const pauseNote = ab.paused ? ' · 暂停' : '';
    if (ab.phase === 'marked') return {short: `已标 A 点${pauseNote}`, full: `已标 A 点${pauseNote}`};
    if (ab.phase === 'preparing') return {short: `准备 A-B${pauseNote}`, full: `准备 A-B 循环${pauseNote}`};
    if (ab.phase === 'clearing') return {short: `退出 A-B${pauseNote}`, full: `退出 A-B 循环中${pauseNote}`};
    const cfText = cf > 0 ? (rate ? `${(cf * 1000 / rate).toFixed(1).replace(/\.0$/, '')} ms（${cf} 帧）` : `${cf} 帧`) : '0 帧';
    const effText = eff > 0 ? (rate ? `${eff} 帧 / ${(eff / rate).toFixed(2)}s` : `${eff} 帧`) : '';
    return {
      short: eff > 0 ? `A-B 循环 · 周期 ${rate ? `${(eff / rate).toFixed(2)}s` : `${eff} 帧`}` : `A-B 循环${pauseNote}`,
      full: eff > 0
        ? `A-B 循环 · 交叉淡化 ${cfText} · 有效周期 B−A−F = ${effText}${pauseNote}`
        : `A-B 循环中 · 交叉淡化 ${cfText}${pauseNote}`
    };
  }
  function abLoopFrameFromClientX(clientX, targetEl) {
    const player = state.player, ab = abLoopState(player);
    const rate = Number(ab?.sampleRate || player?.signalPath?.source?.sampleRate || currentTrack()?.sampleRate);
    const duration = Number(player?.duration);
    if (!Number.isFinite(clientX) || !Number.isFinite(rate) || rate < 1 || !Number.isFinite(duration) || duration <= 0) return null;
    const rect = targetEl?.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0) || clientX < rect.left || clientX > rect.right) return null;
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const totalFrames = Math.max(1, Math.round(duration * rate));
    return Math.max(0, Math.min(totalFrames, Math.round(fraction * totalFrames)));
  }
  function removeAbLoopOverlay() {
    $('abLoopOverlay')?.remove?.();
  }
  function syncAbLoopOverlay(player = state.player) {
    const waveSeek = $('waveSeek');
    if (!waveSeek) return;
    const ab = abLoopState(player);
    if (!ab || !ab.phase || ab.phase === 'off') {
      removeAbLoopOverlay();
      return;
    }
    const rate = Number(ab.sampleRate || player?.signalPath?.source?.sampleRate || currentTrack()?.sampleRate);
    const duration = Number(player?.duration);
    const totalFrames = Number.isFinite(rate) && rate > 0 && Number.isFinite(duration) && duration > 0 ? duration * rate : 0;
    const pctOf = f => totalFrames > 0 && Number.isSafeInteger(f) && f >= 0 ? Math.max(0, Math.min(100, (f / totalFrames) * 100)) : null;
    const aPct = pctOf(ab.aFrame);
    const bPct = pctOf(ab.bFrame);
    let overlay = $('abLoopOverlay');
    if (!overlay || overlay.parentElement !== waveSeek) {
      overlay?.remove?.();
      overlay = node('div', 'ab-loop-overlay');
      overlay.id = 'abLoopOverlay';
      overlay.setAttribute('aria-hidden', 'true');
      waveSeek.append(overlay);
    }
    overlay.classList.toggle('is-ab', ab.phase === 'active' || ab.phase === 'clearing');
    overlay.dataset.phase = ab.phase;
    overlay.replaceChildren();
    if (aPct !== null && bPct !== null && bPct > aPct) {
      const range = node('span', 'ab-loop-range');
      range.style.left = `${aPct}%`;
      range.style.width = `${bPct - aPct}%`;
      overlay.append(range);
    }
    const addPin = (kind, pct, label) => {
      if (pct === null) return;
      const pin = node('span', `ab-loop-pin ab-loop-pin-${kind}`);
      pin.style.left = `${pct}%`;
      const hit = node('button', `ab-loop-hit ab-loop-hit-${kind}`);
      hit.type = 'button';
      hit.setAttribute('aria-label', label);
      hit.style.setProperty('--p', `${pct}%`);
      hit.addEventListener('click', event => {
        event.stopPropagation?.();
        openAbLoopContextMenu(hit, null);
      });
      overlay.append(pin, hit);
    };
    addPin('a', aPct, 'A 点标记');
    addPin('b', bPct, 'B 点标记');
  }
  async function triggerAbLoop(action, frameOpts = {}) {
    if (!['mark-a', 'set', 'clear'].includes(action)) return null;
    if (abLoopPending) { notify(AB_LOOP_ERROR_MESSAGES.ERR_AB_LOOP_BUSY, {tone: 'error'}); return null; }
    const player = state.player, ab = abLoopState(player), phase = ab?.phase || 'off';
    if (action === 'clear') {
      if (!canClearAbLoop(player)) { notify('当前没有可清除的 A-B 循环。'); return null; }
    } else {
      if (!abLoopEligible(player)) { notify(AB_LOOP_ERROR_MESSAGES.ERR_AB_LOOP_UNSUPPORTED, {tone: 'error'}); return null; }
      if (action === 'set' && phase === 'off' && !Number.isSafeInteger(frameOpts.aFrame)) {
        notify('请先标记 A 点。');
        return null;
      }
    }
    const payload = {
      action,
      generation: player.generation,
      playbackOccurrence: player.playbackOccurrence,
      expectedLoopRevision: Number.isSafeInteger(ab?.loopRevision) && ab.loopRevision >= 0 ? ab.loopRevision : 0
    };
    if (action === 'mark-a' && Number.isSafeInteger(frameOpts.aFrame) && frameOpts.aFrame >= 0) {
      payload.aFrame = frameOpts.aFrame;
    } else if (action === 'set') {
      if (Number.isSafeInteger(frameOpts.aFrame) && frameOpts.aFrame >= 0) payload.aFrame = frameOpts.aFrame;
      if (Number.isSafeInteger(frameOpts.bFrame) && frameOpts.bFrame >= 0) payload.bFrame = frameOpts.bFrame;
    }
    abLoopPending = true;
    try {
      const res = await app.tryInvoke('player:abLoop', payload, {quiet: true});
      if (!res.ok) {
        const msg = (res.code && AB_LOOP_ERROR_MESSAGES[res.code]) || res.error || 'A-B 循环操作失败。';
        if (!res.canceled || (res.code && AB_LOOP_ERROR_MESSAGES[res.code])) notify(msg, {tone: 'error'});
        return null;
      }
      return res.value || null;
    } finally { abLoopPending = false; }
  }
  function waveformContextActions() {
    const wave = glass?.getWaveformSpineState?.();
    if (!wave) return [];
    const restricted = wave.restricted === true;
    const enabled = wave.enabled === true;
    const isDsd = wave.status === 'unsupported' && wave.reason === 'dsd';
    const envDisabled = wave.status === 'unavailable' && wave.reason === 'disabled';
    const statusLabel = isDsd ? 'DSD 不支持波形书脊'
      : envDisabled ? '波形书脊已由环境关闭'
      : wave.status === 'pending' ? '波形书脊生成中…'
      : wave.status === 'unavailable' && wave.reason === 'timeout' ? '波形书脊生成超时，可重试'
      : restricted ? '受限只读模式（仅可读缓存）'
      : '';
    const actions = [];
    if (statusLabel) actions.push({label: statusLabel, icon: 'status', disabled: true, run: () => {}});
    actions.push({
      label: enabled ? '关闭波形书脊' : '开启波形书脊',
      icon: 'signal',
      disabled: restricted,
      run: () => glass?.toggleWaveformSpine?.(!enabled)
    });
    if (!restricted && wave.trackId && !isDsd) {
      actions.push({
        label: '按需生成波形书脊',
        icon: 'refresh',
        disabled: wave.status === 'pending' || envDisabled,
        run: () => glass?.requestCurrentWaveformSpine?.()
      });
    }
    return actions;
  }
  function journalListeningActions() {
    if (!journalEnabled()) return [];
    const track = currentTrack();
    if (typeof track?.assetId !== 'string' || !track.assetId) return [];
    return [{
      label: journalWritable() ? '听音手帐…' : '听音手帐（只读）…',
      icon: 'edit',
      run: () => openJournalDialog({mode: 'track', track, title: clean(track.title, '')})
    }];
  }
  function openAbLoopContextMenu(anchor, relFrame = null) {
    const phase = abLoopState()?.phase || 'off';
    const eligible = abLoopEligible();
    const canClear = canClearAbLoop();
    const waveActions = waveformContextActions();
    const journalActions = journalListeningActions();
    if (!eligible && !canClear && !waveActions.length && !journalActions.length) return;
    const hasFrame = Number.isSafeInteger(relFrame) && relFrame >= 0;
    const actions = [];
    if (eligible || canClear) {
      actions.push(
        {
          label: '标记 A 点 ([)',
          icon: 'signal',
          disabled: !eligible || !['off', 'marked'].includes(phase),
          run: () => triggerAbLoop('mark-a', hasFrame ? {aFrame: relFrame} : {})
        },
        {
          label: '标记 B 点并启动循环 (])',
          icon: 'signal',
          disabled: !eligible || phase !== 'marked',
          run: () => triggerAbLoop('set', hasFrame ? {bFrame: relFrame} : {})
        },
        {
          label: '清除 A-B 循环 (\\)',
          icon: 'close',
          dividerBefore: true,
          disabled: !canClear,
          run: () => triggerAbLoop('clear')
        }
      );
    }
    if (waveActions.length) {
      actions.push(...waveActions.map((entry, idx) => idx === 0 && actions.length ? {...entry, dividerBefore: true} : entry));
    }
    if (journalActions.length) {
      actions.push(...journalActions.map((entry, idx) => idx === 0 && actions.length ? {...entry, dividerBefore: true} : entry));
    }
    app.openContextMenu({
      title: eligible || canClear ? 'A-B 段落针脚' : (waveActions.length ? '波形书脊' : '听音手帐'),
      anchor,
      actions
    });
  }
  function handleAbLoopKey(event) {
    if (!state.immersive) return false;
    if (event.key === '[') {
      if (!abLoopEligible()) return false;
      event.preventDefault();
      void triggerAbLoop('mark-a');
      return true;
    }
    if (event.key === ']') {
      if (!abLoopEligible()) return false;
      event.preventDefault();
      void triggerAbLoop('set');
      return true;
    }
    if (event.key === '\\') {
      if (!canClearAbLoop()) return false;
      event.preventDefault();
      void triggerAbLoop('clear');
      return true;
    }
    return false;
  }
  function clearAbLoopLongPress() {
    if (abLoopLongPressTimer !== null) { clearTimeout(abLoopLongPressTimer); abLoopLongPressTimer = null; }
    abLoopLongPressStart = null;
  }
  const waveSeekEl = $('waveSeek');
  if (waveSeekEl) {
    const canOpenWaveMenu = () => abLoopEligible() || canClearAbLoop() || waveformContextActions().length > 0 || journalListeningActions().length > 0;
    waveSeekEl.addEventListener('contextmenu', event => {
      if (!state.immersive || !canOpenWaveMenu()) return;
      event.preventDefault();
      openAbLoopContextMenu(event, abLoopFrameFromClientX(event.clientX, waveSeekEl));
    }, listenerOptions);
    waveSeekEl.addEventListener('pointerdown', event => {
      clearAbLoopLongPress();
      if (!state.immersive || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return;
      if (!canOpenWaveMenu()) return;
      const startX = event.clientX, startY = event.clientY, pointerId = event.pointerId;
      abLoopLongPressStart = {x: startX, y: startY, pointerId};
      abLoopLongPressTimer = setTimeout(() => {
        abLoopLongPressTimer = null;
        abLoopLongPressStart = null;
        if (!state.immersive || !canOpenWaveMenu()) return;
        app.cancelSeekPreview?.();
        openAbLoopContextMenu({clientX: startX, clientY: startY, currentTarget: waveSeekEl}, abLoopFrameFromClientX(startX, waveSeekEl));
      }, 520);
    }, listenerOptions);
    waveSeekEl.addEventListener('pointermove', event => {
      if (!abLoopLongPressStart || event.pointerId !== abLoopLongPressStart.pointerId) return;
      if (Math.hypot((event.clientX || 0) - abLoopLongPressStart.x, (event.clientY || 0) - abLoopLongPressStart.y) > 8) {
        clearAbLoopLongPress();
      }
    }, listenerOptions);
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
      waveSeekEl.addEventListener(ev, clearAbLoopLongPress, listenerOptions);
    }
  }
  function syncFooterAndListeningExtras(player, previous = {}) {
    const track = currentTrack(), bm = !track ? state.resumeBookmark : null;
    const latch = player?.endLatch;
    const armed = player?.source === 'local' && latch?.state === 'armed' && (latch.mode === 'track' || latch.mode === 'album' || latch.mode === 'work');
    const latchText = armed ? (latch.mode === 'album' ? '播完这张' : latch.mode === 'work' ? '播完这部作品' : '播完这首') : '';
    const ab = abLoopState(player);
    const abBadge = ab && ab.phase !== 'off' ? formatAbLoopBadge(ab) : null;
    syncAbLoopOverlay(player);
    if (bm) {
      bookmarkRendered = true;
      const bmTrack = app.getTrack(bm.trackId);
      const bmDur = Math.max(0, Number(bm.duration) || Number(bmTrack?.duration) || 0);
      const bmPos = Math.max(0, Math.min(Number(bm.position) || 0, bmDur || Number(bm.position) || 0));
      $('playerFooter')?.classList.remove('is-idle');
      const bmTitle = clean(bm.title || bmTrack?.title, '未知标题');
      $('nowTitle').textContent = bmTitle;
      $('nowTitle').title = bmTitle;
      $('nowTitle').disabled = false;
      $('nowArtist').textContent = clean(bm.artist || bmTrack?.artist, '');
      $('nowArtist').title = $('nowArtist').textContent;
      const artUrl = app.coverUrl(bmTrack) || bm.coverThumbnailUrl || bm.coverUrl || '';
      app.cover($('miniCover'), artUrl, 'music', bmTrack ? app.coverReference([bmTrack.id]) : {});
      $('seek').max = String(bmDur);
      $('seek').value = String(bmPos);
      $('seek').disabled = true;
      $('seek').title = '开始播放后才能拖动';
      $('waveSeek')?.classList.add('disabled');
      $('elapsed').textContent = time(bmPos);
      app.paintDuration?.(bmPos, bmDur);
      app.paintRange?.($('seek'));
      const bmCtx = bm.listeningContext && bm.listeningContext.kind === 'work' ? bm.listeningContext : null;
      const bmWorkSummary = bmCtx
        ? `上次听到这里 · ${clean(bmCtx.work, '作品')}${Number.isInteger(bmCtx.remainingCount) ? `（余 ${bmCtx.remainingCount} 乐章）` : ''}`
        : '上次听到这里';
      setNowSourceBadge(bmWorkSummary);
      const ls = $('listeningState');
      if (ls) { ls.textContent = bmWorkSummary; ls.hidden = false; }
      const lc = $('listeningContext');
      if (lc && bmCtx) {
        lc.textContent = `${clean(bmCtx.work, '')}${bmCtx.workComposer ? ` · ${clean(bmCtx.workComposer, '')}` : ''}${Number.isInteger(bmCtx.memberCount) ? ` (${(bmCtx.currentIndex ?? 0) + 1}/${bmCtx.memberCount})` : ''}`;
        lc.hidden = false;
      }
    } else {
      if (bookmarkRendered && !track) clearBookmarkGhost(player);
      else if (track) bookmarkRendered = false;
      if (abBadge) {
        setNowSourceBadge(armed ? `${abBadge.short} · ${latchText}` : abBadge.short);
        const ls = $('listeningState');
        if (ls) { ls.textContent = abBadge.full; ls.hidden = false; }
      } else if (armed) {
        setNowSourceBadge(latchText);
        const ls = $('listeningState');
        if (ls) { ls.textContent = latchText; ls.hidden = false; }
      } else {
        setNowSourceBadge('');
        const ls = $('listeningState');
        if (ls && !ls.hidden) ls.hidden = true;
      }
    }
    const prevReason = previous?.abLoop?.reason || null;
    const nextReason = ab?.reason || null;
    if (nextReason && AB_LOOP_ERROR_MESSAGES[nextReason] && (nextReason !== prevReason || (previous?.abLoop?.phase && previous.abLoop.phase !== 'off' && ab?.phase === 'off'))) {
      notify(AB_LOOP_ERROR_MESSAGES[nextReason], {tone: 'error'});
    }
    if (previous?.endLatch?.state !== 'error' && latch?.state === 'error') {
      notify(latch.error || '已停播，独占释放未确认', {tone: 'error'});
    }
    if (Number.isSafeInteger(previous?.outputRevision) && Number.isSafeInteger(player?.outputRevision) &&
        previous.outputRevision !== player.outputRevision && player.volumeClamped === true &&
        Number.isFinite(player.volumeLimit) && player.volumeLimit < 1) {
      flashVolumeLimit(player.volumeLimit);
    }
  }
  function suppressBookmark(suppress = true, prevRev = 0) {
    if (Number.isSafeInteger(prevRev) && prevRev > bookmarkWatermark) bookmarkWatermark = prevRev;
    if (suppress) { bookmarkSuppressed = true; pendingBookmark = null; }
  }
  function noteBookmarkCleared(prevRev = 0, suppress = true) { suppressBookmark(suppress, prevRev); }
  function syncBookmarkBootstrap(libRev, bm) {
    if (Number.isSafeInteger(libRev) && libRev >= 0) bookmarkLibRev = Math.max(bookmarkLibRev, libRev);
    if (bm && typeof bm === 'object' && Number.isSafeInteger(bm.revision) && bm.revision >= 1) bookmarkWatermark = Math.max(bookmarkWatermark, bm.revision);
  }
  function flushPendingBookmark() {
    const entry = pendingBookmark;
    if (!entry || !state.ready) return;
    const libRev = state.library?.revision;
    if (!Number.isSafeInteger(libRev) || libRev < entry.libraryRevision) return;
    pendingBookmark = null;
    const bm = entry.resumeBookmark;
    if (bm === null) {
      if (entry.libraryRevision < bookmarkLibRev) return;
      bookmarkLibRev = entry.libraryRevision;
      if (state.resumeBookmark && !state.player.currentTrack && !state.player.currentTrackId) {
        app.actions.setResumeBookmark?.(null);
        syncFooterAndListeningExtras(state.player, state.player);
        if (state.immersive) updateImmersiveTrack();
      }
      return;
    }
    if (state.capabilities?.persistUIState !== true || bookmarkSuppressed || state.player.source === 'local' ||
        state.player.currentTrack || state.player.currentTrackId || bm.revision <= bookmarkWatermark) return;
    const track = app.getTrack(bm.trackId);
    if (!track || track.valid === false || track.supported === false) return;
    bookmarkWatermark = bm.revision;
    bookmarkLibRev = entry.libraryRevision;
    app.actions.setResumeBookmark?.(bm);
    syncFooterAndListeningExtras(state.player, state.player);
    if (state.immersive) updateImmersiveTrack();
  }
  function receiveBookmark(payload) {
    const rev = payload?.libraryRevision, bm = payload?.resumeBookmark;
    if (!Number.isSafeInteger(rev) || rev < 0) return;
    if (bm !== null && (!bm || typeof bm !== 'object' || !Number.isSafeInteger(bm.revision) || bm.revision < 1 || typeof bm.trackId !== 'string' || !bm.trackId)) return;
    if (bm && bm.revision <= bookmarkWatermark) return;
    if (pendingBookmark) {
      if (rev < pendingBookmark.libraryRevision) return;
      const prevRev = pendingBookmark.resumeBookmark?.revision || 0;
      if (bm && rev === pendingBookmark.libraryRevision && bm.revision < prevRev) return;
      if (bm && prevRev > 0 && bm.revision < prevRev) return;
    }
    pendingBookmark = {libraryRevision: rev, resumeBookmark: bm ? {...bm} : null};
    flushPendingBookmark();
  }
  function libraryChanged() {
    const bm = state.resumeBookmark, tr = bm?.trackId ? app.getTrack(bm.trackId) : null;
    if (bm?.trackId && (!tr || tr.valid === false || tr.supported === false)) {
      app.actions.clearResumeBookmark?.({suppress: false});
      syncFooterAndListeningExtras(state.player, state.player);
    }
    if (state.immersive) updateImmersiveTrack();
  }
  function updateTimingControls() {
    const ready = !!currentTrackId() && !!lyricDocument && lyricDocument.trackId === currentTrackId() && ['ready', 'plain', 'instrumental'].includes(lyricDocument.status);
    const value = Number(lyricDocument?.offsetMs) || 0;
    const dialogInput = $('lyricOffset'); if (dialogInput && lyricDialogTrack === currentTrackId() && ready) dialogInput.value = String(value);
    if (syncDialogTiming) syncDialogTiming(ready ? lyricDocument : null);
  }
  function displayOffset(id, value) {
    if (!sameTrack(id) || lyricDocument?.trackId !== id) return;
    lyricDocument = {...lyricDocument, offsetMs: value}; updateTimingControls(); renderLyrics();
  }
  function offsetSnapshot(id) {
    const record = offsetWrites.get(id);
    return {epoch: record?.epoch || 0, pending: !!record?.running};
  }
  function overlayOffset(id, doc, started) {
    const record = offsetWrites.get(id);
    return record && (record.running || started.pending || record.epoch > started.epoch) ? {...doc, offsetMs: record.desired} : doc;
  }
  async function persistOffset(id, record) {
    record.running = true;
    try {
      while (record.desired !== record.confirmed) {
        const value = record.desired;
        const result = await invoke('lyrics:offset', {trackId: id, offsetMs: value}, {quiet: true});
        // A superseded document can follow a successful offset commit: the
        // service commits before resolving or refreshing the lyric document.
        if (result && (!result.trackId || result.trackId === id) && (result.offsetCommitted === true || !result.canceled)) {
          record.confirmed = value;
          if (result.offsetWarning && sameTrack(id)) notify('歌词时间已保存，但歌词内容暂未刷新。');
        } else if (record.desired === value) {
          record.desired = record.confirmed;
          if (sameTrack(id)) notify('歌词时间保存失败，已恢复上次保存的偏移。');
        }
        displayOffset(id, record.desired);
      }
    } finally {
      record.running = false;
      if (record.desired === record.confirmed && offsetWrites.get(id) === record) offsetWrites.delete(id);
    }
  }
  function setOffset(id, value) {
    if (!sameTrack(id) || lyricDocument?.trackId !== id || !['ready', 'plain', 'instrumental'].includes(lyricDocument.status)) return;
    const target = Math.max(-600000, Math.min(600000, Math.round(value)));
    let record = offsetWrites.get(id);
    if (!record) { record = {confirmed: Number(lyricDocument.offsetMs) || 0, desired: target, running: false, epoch: 0}; offsetWrites.set(id, record); }
    else { if (!record.running) record.confirmed = Number(lyricDocument.offsetMs) || 0; record.desired = target; }
    record.epoch++;
    displayOffset(id, target);
    if (!record.running) {
      if (record.desired !== record.confirmed) void persistOffset(id, record);
      else if (offsetWrites.get(id) === record) offsetWrites.delete(id);
    }
  }
  function adjustOffset(delta, reset = false) {
    const id = currentTrackId(); if (!id || !lyricDocument) return;
    setOffset(id, reset ? 0 : (Number(lyricDocument.offsetMs) || 0) + delta);
  }
  function playerChanged(player, previous = {}) {
    refreshAudioSettings?.();
    updateLyricActionAvailability();
    syncFooterAndListeningExtras(player, previous);
    anchorPosition = Math.max(0, Number(player.position) || 0); anchorTime = now();
    const id = currentTrackId();
    const identityChanged = app.browseTrackKey(previous) !== app.browseTrackKey(player) || previous.generation !== player.generation;
    const list = player.source === 'local' && previous.source === 'local' && player.available === true && player.stale !== true ? player.playbackList : null;
    const previousList = Number.isSafeInteger(previous.playbackList?.index) ? previous.playbackList :
      {id: lastContextOccurrence?.playlist, index: lastContextOccurrence?.index};
    const listPositionChanged = list?.id && Number.isSafeInteger(list.index) && Number.isSafeInteger(previousList.index) &&
      (list.index !== previousList.index || (previousList.id && list.id !== previousList.id));
    if (identityChanged || listPositionChanged) lastContextOccurrence = null;
    let changed = false;
    if (id !== lyricTrackId) {
      lyricRevision++; searchRevision++;
      if (lyricDialogTrack && lyricDialogTrack !== id) { resetDialog(); notify('曲目已切换，已关闭上一首的歌词操作。'); }
      lyricTrackId = id; lyricDocument = null; activeLine = -1; follow = true;
      extensions.drawer?.setLiveLyric?.('');
      changed = true;
      if (id && (state.immersive || ['playing', 'paused'].includes(player.state))) loadLyrics(id);
    } else if (id && (identityChanged || listPositionChanged)) {
      if (state.immersive && !identityChanged) app.cancelSeekPreview();
      follow = true; changed = true;
    }
    if (state.immersive) {
      updateImmersiveTrack();
      if (changed || previous.available !== player.available) renderLyrics();
      paintLyrics(player);
      const body = $('cabinQueueBody');
      if (playbackContextKey(player) !== contextKey) {
        paintLocalPlayerOccurrence(body, player);
        void loadPlaybackContext(true);
      } else if (!body.hidden && previous.state !== player.state) {
        if (currentPlaybackContext) paintContextOccurrence(body, currentPlaybackContext.currentIndex, currentPlaybackContext.playbackOccurrence);
        else paintLocalPlayerOccurrence(body, player);
      }
    } else {
      syncFooterLyric(player);
    }
    syncLyricFrame(player);
  }
  function formatAudioSpecs(track) {
    if (!track || state.settings.appearance?.showAudioSpecs === false) return '';
    const codec = typeof track.codec === 'string' ? track.codec.trim().toUpperCase() : '';
    const bits = Number.isFinite(track.bitsPerSample) && track.bitsPerSample > 0 ? `${Math.round(track.bitsPerSample)}-bit` : '';
    const rate = Number.isFinite(track.sampleRate) && track.sampleRate > 0
      ? `${(track.sampleRate / 1000).toFixed(track.sampleRate % 1000 === 0 ? 0 : 1)} kHz` : '';
    const pcm = [bits, rate].filter(Boolean).join(' / ');
    return [codec, pcm].filter(Boolean).join(' · ');
  }
  function updateImmersiveTrack() {
    const track = currentTrack(), bm = !track ? state.resumeBookmark : null;
    const displayTrack = track || (bm ? (app.getTrack(bm.trackId) || bm) : null);
    $('immersiveTitle').textContent = displayTrack ? clean(displayTrack.title, '未知标题') : '没有正在播放的音乐';
    $('immersiveTitle').title = $('immersiveTitle').textContent;
    $('immersiveArtist').textContent = displayTrack ? clean(displayTrack.artist, '未知艺术家') : '选择一首曲目开始聆听';
    $('immersiveArtist').title = $('immersiveArtist').textContent;
    const specsNode = $('immersiveSpecs');
    if (specsNode) {
      const specs = formatAudioSpecs(track);
      specsNode.textContent = specs;
      specsNode.hidden = !specs;
    }
    $('lyricsFixture').hidden = state.player.simulatedUIFixture !== true;
    $('lyricsFixture').textContent = state.player.simulatedUIFixture === true ? clean(state.player.fixtureLabel, '测试歌词 / 非真实匹配') : '';
    const identity = `${state.player.source || state.player.lastSource || ''}:${state.player.currentTrackId || displayTrack?.id || bm?.trackId || ''}`;
    if (lastImmersiveTextIdentity !== null && identity !== lastImmersiveTextIdentity && state.immersive && !motionReduced()) {
      cancelTextMotion();
      for (const el of [$('immersiveTitle'), $('immersiveArtist')]) {
        if (typeof el?.animate === 'function') {
          const motion = el.animate([
            {opacity: 0.42, transform: 'translateY(6px)'},
            {opacity: 1, transform: 'none'}
          ], {duration: 220, easing: 'cubic-bezier(.16, 1, .3, 1)'});
          textMotions.push(motion);
          const clear = () => { const idx = textMotions.indexOf(motion); if (idx >= 0) textMotions.splice(idx, 1); };
          motion.finished?.then?.(clear, clear);
        }
      }
    }
    lastImmersiveTextIdentity = identity;
    const art = app.coverUrl(displayTrack, 'large') || bm?.coverUrl || bm?.coverThumbnailUrl || '';
    if (art !== lastArt || identity !== lastArtTrack) {
      const turn = lastArtTrack !== null && identity !== lastArtTrack;
      const direction = turn ? (app.consumeTrackDirection?.() || 1) : 1;
      cancelCoverMotion(); lastArt = art; lastArtTrack = identity;
      app.cover($('largeCover'), art, 'album');
      if (turn && !motionReduced() && typeof $('largeCover').animate === 'function') {
        const shift = direction < 0 ? -20 : 20, tilt = direction < 0 ? 7 : -7;
        const motion = $('largeCover').animate([
          {transform: `translateX(${shift}px) rotateY(${tilt}deg) scale(.965)`, opacity: .68},
          {transform: 'none', opacity: 1}
        ], {duration: 320, easing: 'cubic-bezier(.16, 1, .3, 1)'});
        coverMotion = motion;
        motion.finished.then(() => { if (coverMotion === motion) coverMotion = null; }, () => { if (coverMotion === motion) coverMotion = null; });
      }
    }
    glass?.renderListening(track);
    updateLyricActionAvailability();
  }
  function updateLyricActionAvailability() {
    const enabled = !!currentTrackId();
    $('findLyrics').disabled = !enabled;
    $('importLyrics').disabled = !enabled;
  }
  function carryCover(target, from) {
    cancelCoverMotion();
    if (!app.coverUrl(currentTrack(), 'large') || motionReduced() || typeof target.animate !== 'function') return;
    const to = target.getBoundingClientRect();
    if (!(from.width > 0 && from.height > 0 && to.width > 0 && to.height > 0)) return;
    const rawX = from.left + from.width / 2 - to.left - to.width / 2;
    const rawY = from.top + from.height / 2 - to.top - to.height / 2;
    const ratio = from.width / to.width;
    const shrinking = ratio > 1;
    const scale = shrinking ? Math.min(ratio, 1.32) : ratio;
    const x = shrinking ? Math.max(-64, Math.min(64, rawX * 0.14)) : rawX;
    const y = shrinking ? Math.max(-48, Math.min(48, rawY * 0.14)) : rawY;
    const motion = target.animate([
      {transform: `translate(${x}px, ${y}px) scale(${scale})`, opacity: shrinking ? 0.55 : 0.42},
      {transform: 'none', opacity: 1}
    ], {duration: shrinking ? 240 : 340, easing: 'cubic-bezier(.16, 1, .3, 1)'});
    coverMotion = motion;
    motion.finished.then(() => { if (coverMotion === motion) coverMotion = null; }, () => { if (coverMotion === motion) coverMotion = null; });
  }
  function focusImmersiveRoot() {
    $('immersive')?.focus?.({preventScroll: true});
    const active = document.activeElement;
    if (active && (active === $('nowTitle') || active === $('miniCover'))) active.blur?.();
  }
  function mountAudioButton(immersive) {
    const button = $('audioButton');
    const host = $(immersive ? 'immersiveTopActions' : 'localTopActions');
    if (button && host && button.parentElement !== host) host.append(button);
  }
  function enterImmersive() {
    if (state.immersive) {
      const active = document.activeElement;
      if (active && (active === $('nowTitle') || active === $('miniCover') || active === $('footerLyric'))) focusImmersiveRoot();
      return;
    }
    app.closeOrderMenu?.();
    const from = $('miniCover').getBoundingClientRect();
    savedBrowseScroll = app.getBrowseScroll();
    mountAudioButton(true);
    app.actions.setListening(true); document.body.classList.add('listening'); glass?.refreshTheme?.(); $('topbar').hidden = true; $('content').hidden = true; if (extensions.hifiLab?.isMounted?.()) extensions.hifiLab.unmount(); else if ($('hifiLabView')) $('hifiLabView').hidden = true; $('immersive').hidden = false;
    selectCabin('lyrics');
    updateImmersiveTrack();
    void loadPlaybackContext(true);
    carryCover($('largeCover'), from);
    const id = currentTrackId();
    if (id && (!lyricDocument || lyricDocument.trackId !== id)) loadLyrics(id);
    else renderLyrics();
    focusImmersiveRoot();
    syncLyricFrame();
  }
  function leaveImmersive() {
    if (!state.immersive) return;
    clearAbLoopLongPress();
    app.closeOrderMenu?.();
    cancelCoverMotion();
    cancelTextMotion();
    lastImmersiveTextIdentity = null;
    const from = $('largeCover').getBoundingClientRect();
    app.actions.setListening(false);
    glass?.updateBackdrop?.();
    mountAudioButton(false);
    document.body.classList.remove('listening'); glass?.refreshTheme?.(); $('immersive').hidden = true; $('topbar').hidden = false;
    contextRevision++; clearContextTimer(); contextLoading = false; currentPlaybackContext = null; lastContextOccurrence = null; contextFocus = null;
    renderedContextSignature = ''; renderedContext = null; lastLockedContextAnchor = '';
    renderedContextRows.clear(); paintContextOccurrence($('cabinQueueBody'), null);
    app.clearContent($('cabinQueueBody'));
    app.clearContent($('sleeveNeighbors'));
    extensions.acousticStage?.unmount?.();
    glass?.contextChanged(null);
    if (state.view === 'lab' && $('hifiLabView')) {
      extensions.hifiLab?.mount?.();
      $('hifiLabView').hidden = false;
    } else {
      $('content').hidden = false;
      app.restoreBrowseScroll(savedBrowseScroll);
    }
    stopLyricSchedule();
    syncLyricFrame();
    carryCover($('miniCover'), from);
    (state.view === 'lab' ? $('hifiLabView') : $('content'))?.focus?.({preventScroll: true});
    if (document.activeElement === $('leaveImmersive')) $('leaveImmersive')?.blur?.();
  }
  function stopLyricSchedule() {
    if (frame != null) { window.cancelAnimationFrame(frame); frame = null; }
    if (lyricTimer != null) { clearTimeout(lyricTimer); lyricTimer = null; }
  }
  function nextLineDelayMs(player = state.player) {
    const doc = lyricDocument;
    const lines = Array.isArray(doc?.lines) ? doc.lines : [];
    if (!lines.length) return 250;
    const nowMs = timeline.effectiveTime(position(player), doc.offsetMs);
    let nextBoundary = Infinity;
    const startIdx = activeLine >= 0 ? activeLine : 0;
    const activeEnd = activeLine >= 0 ? Number(lines[activeLine]?.endMs) : NaN;
    if (Number.isFinite(activeEnd) && activeEnd > nowMs) nextBoundary = Math.min(nextBoundary, activeEnd);
    for (let i = startIdx; i < lines.length; i++) {
      const start = Number(lines[i]?.startMs);
      if (Number.isFinite(start) && start > nowMs) { nextBoundary = Math.min(nextBoundary, start); break; }
    }
    return Number.isFinite(nextBoundary) ? Math.max(32, Math.min(500, Math.ceil(nextBoundary - nowMs))) : 500;
  }
  function syncFooterLyric(player, knownIndex = null) {
    const doc = lyricDocument;
    if (doc?.status !== 'ready' || !Array.isArray(doc.lines) || !doc.lines.length) {
      extensions.drawer?.setLiveLyric?.('');
      return;
    }
    const idx = knownIndex !== null ? knownIndex : timeline.lineIndex(doc.lines, position(player), doc.offsetMs);
    const line = idx >= 0 ? doc.lines[idx] : null;
    extensions.drawer?.setLiveLyric?.(line?.text || '');
  }
  function tick() {
    frame = null; lyricTimer = null;
    const player = state.player;
    if (document.hidden || player.state !== 'playing' || lyricDocument?.status !== 'ready') return;
    if (state.immersive && !$('lyricsColumn').hidden) paintLyrics(player);
    else syncFooterLyric(player);
    syncLyricFrame(player);
  }
  function syncLyricFrame(player = state.player) {
    const doc = lyricDocument;
    const immersiveVisible = state.immersive && !$('lyricsColumn').hidden;
    const needed = !document.hidden && player.state === 'playing' && doc?.status === 'ready';
    if (!needed) { stopLyricSchedule(); return; }
    if (immersiveVisible && doc.kind === 'word') {
      if (lyricTimer != null) { clearTimeout(lyricTimer); lyricTimer = null; }
      if (frame == null) frame = window.requestAnimationFrame(tick);
    } else {
      if (frame != null) { window.cancelAnimationFrame(frame); frame = null; }
      if (lyricTimer == null) lyricTimer = setTimeout(tick, nextLineDelayMs(player));
    }
  }
  function openLyrics() {
    if (!state.immersive) enterImmersive();
    else {
      selectCabin('lyrics');
      focusImmersiveRoot();
    }
  }
  $('leaveImmersive').addEventListener('click', leaveImmersive, listenerOptions);
  $('nowTitle').addEventListener('click', enterImmersive, listenerOptions);
  $('miniCover').addEventListener('click', enterImmersive, listenerOptions);
  $('footerLyric')?.addEventListener('click', openLyrics, listenerOptions);

  async function loadLyrics(id, force = false) {
    const token = ++lyricRevision, offsetAtStart = offsetSnapshot(id);
    lyricDocument = {trackId: id, status: 'searching', kind: 'none', lines: []}; renderLyrics();
    const result = await invoke('lyrics:resolve', {trackId: id, ...(force ? {force: true} : {})}, {isCurrent: () => token === lyricRevision && sameTrack(id)});
    if (token !== lyricRevision || !sameTrack(id)) return null;
    lyricDocument = overlayOffset(id, result && (!result.trackId || result.trackId === id) ? result : {trackId: id, status: 'unavailable', kind: 'none', lines: [], error: '无法读取歌词，请重试。'}, offsetAtStart);
    renderLyrics(); syncLyricFrame(); return lyricDocument;
  }
  async function lyricCommand(channel, payload) {
    const id = payload.trackId, token = ++lyricRevision, before = lyricDocument, offsetAtStart = offsetSnapshot(id);
    if (!sameTrack(id)) return null;
    const result = await invoke(channel, payload, {isCurrent: () => token === lyricRevision && sameTrack(id)});
    if (token !== lyricRevision || !sameTrack(id)) return null;
    if (result?.canceled || !result) { lyricDocument = before ? overlayOffset(id, before, offsetAtStart) : before; renderLyrics(); return null; }
    if (result.trackId && result.trackId !== id) return null;
    lyricDocument = overlayOffset(id, result, offsetAtStart); renderLyrics(); return result;
  }
  function statusText(document) {
    if (!document) return currentTrack() && !currentTrackId() ? '当前播放来源未提供可匹配的歌词。' : '选择曲目后显示歌词。';
    switch (document.status) {
      case 'searching': return '正在查找歌词…';
      case 'ready': return document.kind === 'word' ? '逐词歌词' : '逐行歌词';
      case 'plain': return '纯文本歌词 · 无时间轴';
      case 'instrumental': return '纯音乐';
      case 'network-error': return '歌词暂时无法获取';
      case 'parse-error': return '歌词解析失败';
      case 'not-found':
        if (document.reason === 'online-disabled' || document.reason === 'source-disabled') return '在线歌词已关闭';
        if (document.reason === 'selection-required') return '找到多个版本，请手动选择';
        return '没有找到歌词';
      default: return '歌词不可用';
    }
  }
  function sourceText(document) {
    if (!document) return '';
    const parts = [];
    if (document.source) parts.push(document.source);
    if (document.bound) parts.push('手动绑定');
    else if (document.local) parts.push('本地歌词');
    if (document.fromCache) parts.push('离线缓存');
    if (Number(document.offsetMs)) parts.push(`偏移 ${Number(document.offsetMs) > 0 ? '+' : ''}${document.offsetMs} ms`);
    if (document.refreshStatus === 'network-error') parts.push('更新失败，正在使用缓存');
    else if (document.refreshStatus === 'parse-error') parts.push('更新内容解析失败，正在使用缓存');
    if (document.translationWarning) parts.push(document.translationWarning);
    return parts.join(' · ');
  }
  function releaseLyricLineFocus(row, event) {
    if (!row) return;
    const pointerTriggered = Boolean(event?.detail > 0 || row._stillPointerDown);
    row._stillPointerDown = false;
    if (!pointerTriggered || document.activeElement !== row) return;
    const immersive = $('immersive');
    if (immersive && !immersive.hidden && typeof immersive.focus === 'function') {
      immersive.focus({preventScroll: true});
    }
    if (document.activeElement === row) row.blur?.();
  }
  function wireLyricLineFocus(row, options) {
    if (!row) return;
    row.addEventListener('pointerdown', () => { row._stillPointerDown = true; }, options);
    row.addEventListener('pointercancel', () => { row._stillPointerDown = false; }, options);
    row.addEventListener('blur', () => { row._stillPointerDown = false; }, options);
    row.addEventListener('keydown', () => { row._stillPointerDown = false; }, options);
  }
  function renderLyrics() {
    const doc = lyricDocument, player = state.player, body = $('lyricsBody'), prefs = state.settings.lyrics || {};
    syncFooterLyric(player);
    if (!state.immersive) return;
    syncLyricFrame(player);
    updateTimingControls();
    $('lyricsStatus').textContent = statusText(doc);
    body.replaceChildren(); renderedLines = []; visibleRenderedLines = []; markedProximity = []; activeLine = -1;
    const statusOnly = !doc || !['ready', 'plain'].includes(doc.status);
    body.classList.toggle('lyrics-status-body', statusOnly);
    $('lyricsColumn').classList.toggle('has-status', statusOnly);
    if (!doc || !['ready', 'plain', 'instrumental'].includes(doc.status)) {
      const loading = doc?.status === 'searching';
      const message = loading ? '正在查找歌词' : !currentTrack() ? '选择一首音乐' : !currentTrackId() ? '此来源暂不提供歌词' : doc?.reason === 'online-disabled' || doc?.reason === 'source-disabled' ? '在线歌词已关闭' : doc?.status === 'not-found' ? '暂未找到歌词' : doc?.status === 'parse-error' ? '此版本无法显示' : '歌词暂时无法获取';
      const card = node('div', 'lyric-status-card');
      card.append(icon('lyrics'), node('h3', '', message));
      if (currentTrackId()) {
        const id = currentTrackId(), actions = node('div', 'lyric-status-actions');
        if (!loading) actions.append(button('重试', 'button', () => { if (sameTrack(id)) return loadLyrics(id, true); }, 'refresh'));
        actions.append(button('搜索', 'text-button', () => { if (sameTrack(id)) showSearch(); }),
          button('导入', 'text-button', () => { if (sameTrack(id)) return importCurrentLyrics(); }));
        card.append(actions);
      }
      if (doc?.error && !loading) {
        const details = node('details', 'lyric-error-details');
        details.append(node('summary', '', '详情'), node('p', '', doc.error)); card.append(details);
      }
      body.append(card);
      $('resumeFollow').hidden = true; return;
    }
    if (doc.status === 'instrumental') {
      const card = node('div', 'lyric-status-card'); card.append(icon('music'), node('h3', '', '纯音乐')); body.append(card);
      $('resumeFollow').hidden = true; return;
    }
    if (doc.status === 'plain' || doc.kind === 'plain') {
      body.append(node('div', 'lyrics-note', '以下文本没有时间戳，原文与译文分别展示。'));
      const original = doc.plainText || (Array.isArray(doc.lines) ? doc.lines.map(line => line.text || '').join('\n') : '');
      if (prefs.showOriginal !== false && original) body.append(node('div', 'plain-lyrics', original));
      if (prefs.showTranslation !== false && doc.plainTranslation) body.append(node('div', 'plain-lyrics translation', doc.plainTranslation));
      if (prefs.showOriginal === false && !doc.plainTranslation) body.append(node('div', 'lyrics-empty', '此版本没有可显示的译文。'));
      $('resumeFollow').hidden = true; return;
    }
    const lines = Array.isArray(doc.lines) ? doc.lines : [];
    if (!lines.length) { body.append(node('div', 'lyrics-empty', '此版本没有可显示的歌词行。')); return; }
    if (prefs.showOriginal === false && !lines.some(line => line.translation) && !doc.plainTranslation) body.append(node('div', 'lyrics-note', '此版本没有按时间匹配的译文。'));
    lines.forEach((line, index) => {
      const row = node('button', 'lyric-line'), words = [];
      row.type = 'button';
      const seek = timeline.seekPosition(line, doc.offsetMs);
      row.disabled = seek == null || !player.available;
      if (prefs.showOriginal !== false) {
        const original = node('span', 'original');
        const timed = doc.kind === 'word' && Array.isArray(line.words) ? line.words.filter(word => typeof word.text === 'string') : [];
        const joined = timed.map(word => word.text).join(''), text = String(line.text || '');
        if (timed.length && text.endsWith(joined)) {
          const prefix = text.slice(0, text.length - joined.length);
          if (prefix) original.append(node('span', '', prefix));
          for (const word of timed) {
            const span = node('span', 'lyric-word', word.text);
            span.style.setProperty('--word-progress', '0%'); original.append(span); words.push({span, word, lastProgress: '0%'});
          }
        } else original.textContent = text;
        row.append(original);
      }
      if (prefs.showTranslation !== false && line.translation) row.append(node('span', 'translation', line.translation));
      if (prefs.showOriginal === false && !line.translation) row.hidden = true;
      const bindLyricContextMenu = () => {
        row.addEventListener('contextmenu', event => {
          const tr = currentTrack();
          if (!journalEnabled() || !tr?.assetId || !sameTrack(doc.trackId)) return;
          event.preventDefault();
          const lineText = String(line.text || '').trim();
          const trText = typeof line.translation === 'string' && line.translation.trim() ? `\n${line.translation.trim()}` : '';
          const stamp = `[${time(seek)}] `;
          const draft = `${stamp}${lineText}${trText}`.trim();
          const menuActions = [];
          if (!row.disabled) menuActions.push({label: '定位到此句', icon: 'play', run: () => row.click()});
          menuActions.push({label: '记入手帐草稿…', icon: 'edit', disabled: !journalWritable(), run: () => {
            void openJournalDialog({mode: 'track', track: tr, title: clean(tr.title, ''), initialDraft: draft});
          }});
          app.openContextMenu({title: '歌词行操作', anchor: event, actions: menuActions});
        });
      };
      if (Number.isFinite(seek)) bindLyricContextMenu();
      if (!row.disabled) {
        wireLyricLineFocus(row);
        row.addEventListener('click', async event => {
          releaseLyricLineFocus(row, event);
          if (!sameTrack(doc.trackId) || app.browseTrackKey(player) !== app.browseTrackKey(state.player)) return;
          const limit = Number(state.player.duration), target = Number.isFinite(limit) && limit > 0 ? Math.min(seek, limit) : seek;
          const result = await app.seekPlayer(target, player);
          if (result) {
            const prevActive = activeLine;
            if (sameTrack(doc.trackId)) {
              follow = true;
              $('resumeFollow').hidden = true;
            }
            app.updatePlayer(result);
            if (sameTrack(doc.trackId) && follow && activeLine >= 0 && activeLine === prevActive) scrollToActive();
          }
        });
      }
      const visibleIndex = row.hidden ? -1 : visibleRenderedLines.length;
      const entry = {row, words, visibleIndex, prevVisibleIndex: visibleRenderedLines.length - 1};
      if (!row.hidden) visibleRenderedLines.push(entry);
      body.append(row); renderedLines[index] = entry;
    });
    if (prefs.showTranslation !== false && doc.plainTranslation) {
      body.append(node('div', 'untimed-translation-label', '完整译文 · 无时间轴'), node('div', 'plain-lyrics translation untimed-translation', doc.plainTranslation));
    }
    $('resumeFollow').hidden = follow;
    syncLyricProximity();
    paintLyrics(player);
  }
  function visibleAnchorIndex(lineIndex) {
    const entry = renderedLines[lineIndex];
    if (lineIndex < 0 || !entry) return -1;
    if (entry.visibleIndex >= 0) return entry.visibleIndex;
    if (entry.prevVisibleIndex >= 0) return entry.prevVisibleIndex;
    return visibleRenderedLines.length ? 0 : -1;
  }
  function scrollToActive() {
    const entry = visibleRenderedLines[visibleAnchorIndex(activeLine)];
    if (!entry) return;
    const scroll = $('lyricsScroll');
    const rowRect = entry.row.getBoundingClientRect(), scrollRect = scroll.getBoundingClientRect();
    const top = Math.max(0, scroll.scrollTop + rowRect.top - scrollRect.top - scroll.clientHeight * .34);
    scroll.scrollTo({top, behavior: motionReduced() ? 'auto' : 'smooth'});
  }
  function layoutChanged() {
    if (layoutFollowPending) return;
    layoutFollowPending = true;
    // Coalesce this turn's resize notifications after the layout mode is applied.
    // The rectangle read below flushes the updated CSS layout, even while paused.
    // This is one bounded microtask, not an additional animation-frame loop.
    Promise.resolve().then(() => {
      layoutFollowPending = false;
      const doc = lyricDocument, player = state.player;
      if (!state.immersive || $('lyricsColumn').hidden || !follow || doc?.status !== 'ready' || $('lyricsScroll').clientHeight <= 0) return;
      const current = timeline.lineIndex(doc.lines, position(player), doc.offsetMs);
      if (visibleAnchorIndex(current) < 0) return;
      if (current !== activeLine) paintLyrics(player);
      else scrollToActive();
    });
  }
  function syncLyricProximity() {
    for (const entry of markedProximity) entry.row.classList.remove(entry.cls);
    markedProximity.length = 0;
    const activePos = visibleAnchorIndex(activeLine);
    const mark = (idx, cls) => {
      const target = visibleRenderedLines[idx];
      if (!target) return;
      target.row.classList.add(cls);
      markedProximity.push({row: target.row, cls});
    };
    if (activePos > 0) mark(activePos - 1, 'lyric-prev');
    mark(activePos >= 0 ? activePos + 1 : 0, 'lyric-next');
    mark(activePos >= 0 ? activePos + 2 : 1, 'lyric-next-far');
  }
  function paintLyrics(player = state.player) {
    const doc = lyricDocument;
    if (!state.immersive || doc?.status !== 'ready') return;
    const offsetMs = doc.offsetMs;
    const currentPos = position(player);
    const next = timeline.lineIndex(doc.lines, currentPos, offsetMs);
    if (next !== activeLine) {
      const old = renderedLines[activeLine];
      if (old) {
        old.row.classList.remove('active');
        for (const entryWord of old.words) {
          if (entryWord.lastProgress !== '0%') { entryWord.span.style.setProperty('--word-progress', '0%'); entryWord.lastProgress = '0%'; }
        }
      }
      activeLine = next;
      if (renderedLines[next]) renderedLines[next].row.classList.add('active');
      syncLyricProximity();
      syncFooterLyric(player, next);
      if (follow && next >= 0) scrollToActive();
    }
    const entry = renderedLines[activeLine];
    if (entry?.words.length) for (const entryWord of entry.words) {
      const progress = timeline.wordProgress(entryWord.word, currentPos, offsetMs);
      const formatted = `${progress == null ? 0 : Math.round(progress * 1000) / 10}%`;
      if (entryWord.lastProgress !== formatted) {
        entryWord.span.style.setProperty('--word-progress', formatted);
        entryWord.lastProgress = formatted;
      }
    }
  }
  function pauseFollow() {
    if (!state.immersive || lyricDocument?.status !== 'ready') return;
    follow = false; $('resumeFollow').hidden = false;
  }
  $('lyricsScroll').addEventListener('wheel', pauseFollow, passiveListenerOptions);
  $('lyricsScroll').addEventListener('touchmove', pauseFollow, passiveListenerOptions);
  $('lyricsScroll').addEventListener('pointerdown', event => { if (event.target === $('lyricsScroll')) pauseFollow(); }, listenerOptions);
  $('lyricsScroll').addEventListener('keydown', event => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) pauseFollow(); }, listenerOptions);
  $('resumeFollow').addEventListener('click', () => { follow = true; $('resumeFollow').hidden = true; scrollToActive(); }, listenerOptions);

  function resultStatus(result) {
    if (!result) return '无法读取搜索结果，请重试。';
    if (result.status === 'network-error') return `网络连接失败：${result.error || '请检查网络。'}`;
    if (result.status === 'parse-error') return `歌词源返回内容无法解析：${result.error || '请稍后重试。'}`;
    if (result.reason === 'online-disabled' || result.reason === 'source-disabled') return '在线歌词已关闭，可在歌词设置中开启。';
    if (result.reason === 'source-unavailable' || result.reason === 'provider-unavailable' || result.status === 'unavailable') return '该来源当前不可用。';
    if (result.reason === 'missing-metadata') return '曲目信息不足，请输入搜索词。';
    if (!result.results?.length) return '没有找到匹配结果，请尝试其他关键词。';
    return `找到 ${result.results.length} 个版本${result.fromCache ? ' · 搜索缓存' : ''}`;
  }
  function previewText(document) {
    if (!document) return '预览失败，请重试。';
    if (document.status === 'instrumental') return '纯音乐';
    if (document.status === 'plain') return [document.plainText, document.plainTranslation ? `完整译文（无时间轴）\n${document.plainTranslation}` : ''].filter(Boolean).join('\n\n') || '纯文本歌词为空';
    if (document.status === 'ready') {
      const lines = (document.lines || []).slice(0, 8).map(line => [line.text, line.translation].filter(Boolean).join('\n')).join('\n');
      return [lines, document.plainTranslation ? `完整译文（无时间轴）\n${document.plainTranslation}` : ''].filter(Boolean).join('\n\n') || '歌词内容为空';
    }
    return `${statusText(document)}${document.error ? `：${document.error}` : ''}`;
  }
  function showSearch() {
    const id = currentTrackId();
    if (!id) return;
    const backOptions = settingsBackOptions();
    const body = node('div'), track = currentTrack(), description = paragraph(`为“${clean(track?.title, '未知标题')}”选择歌词版本。可预览后手动绑定。`);
    const row = node('div', 'dialog-row'), input = node('input'), source = node('select'), results = node('div'), status = paragraph('正在搜索…');
    source.setAttribute('aria-label', '歌词搜索来源');
    for (const [value, label] of [['lrclib', 'LRCLIB'], ['qq', 'QQ 音乐']]) { const option = node('option', '', label); option.value = value; source.append(option); }
    source.value = 'lrclib';
    input.type = 'text'; input.maxLength = 500; input.placeholder = '曲名、艺术家或其他关键词';
    input.setAttribute('aria-label', '歌词搜索词');
    const search = async () => {
      const token = ++searchRevision, dialog = dialogRevision, query = input.value.trim(), provider = source.value;
      status.textContent = `正在搜索 ${provider === 'qq' ? 'QQ 音乐' : 'LRCLIB'}…`; results.replaceChildren();
      const found = await invoke('lyrics:search', {trackId: id, source: provider, ...(query ? {query} : {})}, {isCurrent: () => token === searchRevision && dialog === dialogRevision && sameTrack(id)});
      if (token !== searchRevision || dialog !== dialogRevision || !sameTrack(id)) return;
      status.textContent = `${provider === 'qq' ? 'QQ 音乐' : 'LRCLIB'}：${resultStatus(found)}`;
      for (const candidate of found?.results || []) {
        const item = node('div', 'candidate'), preview = node('div', 'preview-box');
        item.append(node('div', 'candidate-title', clean(candidate.title, '未知标题')));
        const kind = {word: '逐词', line: '逐行', plain: '纯文本', instrumental: '纯音乐'}[candidate.kind] || '类型待预览';
        item.append(node('div', 'candidate-meta', [clean(candidate.artist, '未知艺术家'), candidate.album, candidate.duration ? time(candidate.duration) : '', candidate.source, candidate.format, kind].filter(Boolean).join(' · ')));
        const controls = node('div', 'candidate-actions');
        controls.append(button('预览', 'button', async () => {
          const selectedSearch = searchRevision, selectedDialog = dialogRevision;
          preview.textContent = '正在读取预览…';
          const document = await invoke('lyrics:preview', {trackId: id, candidate}, {isCurrent: () => selectedSearch === searchRevision && selectedDialog === dialogRevision && sameTrack(id)});
          if (selectedSearch !== searchRevision || selectedDialog !== dialogRevision || !sameTrack(id)) return;
          preview.textContent = previewText(document);
        }), button('绑定此版本', 'button primary', async () => {
          const selectedDialog = dialogRevision;
          const result = await lyricCommand('lyrics:bind', {trackId: id, candidate});
          if (!result) return;
          if (['ready', 'plain', 'instrumental'].includes(result.status)) { if (selectedDialog === dialogRevision) resetDialog(); notify('歌词版本已绑定。'); }
          else if (selectedDialog === dialogRevision) preview.textContent = previewText(result);
        }));
        item.append(controls, preview); results.append(item);
      }
    };
    input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); search(); } });
    source.addEventListener('change', search);
    row.append(source, input, button('搜索', 'button primary', search, 'search'));
    app.createGlassSelect?.(source);
    body.append(description, row, status, results); setDialog('搜索歌词', body, backOptions); lyricDialogTrack = id; search();
  }
  async function importCurrentLyrics() {
    const id = currentTrackId();
    if (!id) return;
    const result = await lyricCommand('lyrics:import', {trackId: id});
    if (result && ['ready', 'plain', 'instrumental'].includes(result.status)) notify('本地歌词已绑定。');
  }
  $('findLyrics').addEventListener('click', showSearch, listenerOptions);
  $('importLyrics').addEventListener('click', () => { void importCurrentLyrics(); }, listenerOptions);

  function dispose() {
    stopBatchDialogPolling();
    clearAbLoopLongPress();
    removeAbLoopOverlay();
    cancelRelocatePreview();
    mountAudioButton(false);
    refreshAudioSettings = null;
    disconnectPeqThemeObserver();
    cachedLocalOutputLabel = '';
    lastSourceOutputName = '';
    if (volumeLimitHintTimer) { clearTimeout(volumeLimitHintTimer); volumeLimitHintTimer = null; }
    lifecycleController?.abort();
    contextRevision++;
    stopLyricSchedule();
    clearContextTimer();
    cancelCoverMotion();
    cancelTextMotion();
    offsetWrites.clear();
    reducedMotionMedia?.removeEventListener?.('change', motionPreferenceChanged);
    document.removeEventListener?.('visibilitychange', onVisibilityChange);
  }
  return Object.freeze({trackActions, playlistActions, openTrackMenu, openPlaylistMenu, openCollectionMenu, openMultiTrackMenu, openEditionManagerDialog, openPreEmphasisDialog, openJournalDialog, openRelocateDialog, openBatchDialog, openContinuityPreviewDialog, choosePlaylistForTracks, confirmRemoveTracks, addTracksToQueue, importM3U8, renderQualityView, appendAlbumDetailMeta, formatEditionDisplay, createWorkHeader, createVirtualWorkLayout, flashVolumeLimit, setEndLatch, syncOrderLatchMenu, getAbLoopContext, triggerAbLoop, handleAbLoopKey, openAbLoopContextMenu, resumeFromBookmark, receiveBookmark, flushPendingBookmark, syncBookmarkBootstrap, suppressBookmark, noteBookmarkCleared, showQueue, showAudioSettings, handleUnverifiedPcmCombination, handlePausedFilterRecovery, computePeqResponse, getAudioOutputLabel, playerChanged, settingsChanged, libraryChanged, enterImmersive, leaveImmersive, openLyrics, layoutChanged, stashSettingsControls, registerSettingsSection, dispose});
  }});
})();
