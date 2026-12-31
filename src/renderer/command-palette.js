'use strict';

(() => {
  function createCommandPalette({app, extensions}) {
    const {$, node, icon, clean, invoke} = app;
    const lifecycle = typeof AbortController === 'function' ? new AbortController() : null;
    const opts = lifecycle ? {signal: lifecycle.signal} : undefined;
    let isOpen = false;
    let activeIndex = 0;
    let currentItems = [];
    let returnFocus = null;

    const backdrop = () => $('commandPaletteBackdrop');
    const input = () => $('commandPaletteInput');
    const list = () => $('commandPaletteList');

    function buildCommands() {
      const playing = app.state.player.state === 'playing';
      const theme = app.state.settings?.appearance?.theme || 'obsidian';
      const accentMode = app.state.settings?.appearance?.accentMode || 'none';
      const canSave = app.state.capabilities?.persistUIState === true;
      const writable = typeof app.libraryWritable === 'function' ? app.libraryWritable() : canSave;
      const hasRoots = Array.isArray(app.roots?.()) ? app.roots().length > 0 : (Array.isArray(app.state.library?.roots) && app.state.library.roots.length > 0);
      const commands = [
        {id: 'cmd:albums', group: '导航', icon: 'album', title: '专辑', sub: '', hint: '', run: () => app.setView('albums', {persist: true})},
        {id: 'cmd:library', group: '导航', icon: 'library', title: '曲目', sub: '', hint: '', run: () => app.setView('library', {persist: true})},
        {id: 'cmd:artists', group: '导航', icon: 'artist', title: '艺术家', sub: '', hint: '', run: () => app.setView('artists', {persist: true})},
        {id: 'cmd:playlists', group: '导航', icon: 'playlist', title: '列表', sub: '', hint: '', run: () => app.setView('playlists', {persist: true})},
        {id: 'cmd:lab', group: '导航', icon: 'lab', title: '音频实验室', sub: '', hint: '', run: () => app.setView('lab')},
        {id: 'cmd:quality', group: '曲库', icon: 'status', title: '成色筛查', sub: '封面、年份、削波风险、预加重与自定义 DR', hint: '', run: () => app.openQualityView?.('issues')},
        {id: 'cmd:editions', group: '曲库', icon: 'album', title: '管理版本分组', sub: '', hint: '', run: () => extensions.features?.openEditionManagerDialog?.({})},
        {id: 'cmd:signal', group: '音频', icon: 'signal', title: '信号路径', sub: '', hint: '', run: () => extensions.drawer?.open('signal')},
        {id: 'cmd:queue', group: '音频', icon: 'queue', title: '播放队列', sub: '', hint: '', run: () => extensions.drawer?.open('queue')},
        {id: 'cmd:inspector', group: '音频', icon: 'status', title: '曲目规格', sub: '', hint: '', run: () => extensions.drawer?.open('inspector')},
        {id: 'cmd:immersive', group: '播放', icon: 'lyrics', title: app.state.immersive ? '退出听音室' : '听音室', sub: '', hint: 'L', run: () => app.state.immersive ? extensions.features?.leaveImmersive?.() : extensions.features?.enterImmersive?.()},
        {id: 'cmd:toggle', group: '播放', icon: playing ? 'pause' : 'play', title: playing ? '暂停' : '播放', sub: '', hint: 'Space', run: () => app.commandTransport('toggle')},
        {id: 'cmd:next', group: '播放', icon: 'next', title: '下一曲', sub: '', hint: 'Ctrl →', run: () => app.commandTransport('next')},
        {id: 'cmd:prev', group: '播放', icon: 'previous', title: '上一曲', sub: '', hint: 'Ctrl ←', run: () => app.commandTransport('previous')},
        ...(() => {
          const latch = app.state.player?.endLatch;
          if (!canSave || app.state.player?.readOnly === true || !latch) return [];
          const armed = app.state.player.source === 'local' && latch.state === 'armed';
          const out = [];
          if (latch.canArmTrack) out.push({id: 'cmd:latch-track', group: '播放', icon: 'pause', title: '播完这首后停止', sub: '', hint: armed && latch.mode === 'track' ? '当前' : '', run: () => extensions.features?.setEndLatch?.('track')});
          if (latch.canArmAlbum) out.push({id: 'cmd:latch-album', group: '播放', icon: 'album', title: '播完这张专辑后停止', sub: '', hint: armed && latch.mode === 'album' ? '当前' : '', run: () => extensions.features?.setEndLatch?.('album')});
          if (latch.canArmWork) out.push({id: 'cmd:latch-work', group: '播放', icon: 'music', title: '播完这部作品后停止', sub: '', hint: armed && latch.mode === 'work' ? '当前' : '', run: () => extensions.features?.setEndLatch?.('work')});
          if (armed) out.push({id: 'cmd:latch-off', group: '播放', icon: 'close', title: '取消播完即停', sub: '', hint: '', run: () => extensions.features?.setEndLatch?.('off')});
          return out;
        })(),
        ...(() => {
          const cur = app.getTrack?.(app.state.player?.currentTrackId) || app.state.player?.currentTrack || null;
          if (!cur?.id || !cur?.work || app.localAvailable?.() === false) return [];
          const orderId = app.state.player?.playbackOrder?.id ?? 0;
          if (orderId >= 2) return [];
          return [
            {id: 'cmd:play-work', group: '播放', icon: 'music', title: '播放整部作品', sub: clean(cur.work, ''), hint: '', run: () => app.playRequest?.(null, {source: 'local', trackId: cur.id, workMode: 'work', endLatch: 'work'})},
            {id: 'cmd:play-work-current', group: '播放', icon: 'play', title: '从当前乐章继续整部作品', sub: clean(cur.work, ''), hint: '', run: () => app.playRequest?.(null, {source: 'local', trackId: cur.id, workMode: 'from-current', endLatch: 'work'})}
          ];
        })(),
        ...(() => {
          if (!app.state.immersive) return [];
          const ab = extensions.features?.getAbLoopContext?.();
          if (!ab) return [];
          const out = [];
          if (ab.eligible && (ab.phase === 'off' || ab.phase === 'marked')) {
            out.push({id: 'cmd:ab-mark-a', group: '播放', icon: 'signal', title: '标记 A 点', sub: 'A-B 段落针脚', hint: '[', run: () => extensions.features?.triggerAbLoop?.('mark-a')});
            out.push({id: 'cmd:ab-set-b', group: '播放', icon: 'signal', title: '标记 B 点并启动循环', sub: ab.phase === 'marked' ? 'A-B 段落针脚 · 继承已标 A 点' : 'A-B 段落针脚 · 需先标记 A 点', hint: ']', run: () => extensions.features?.triggerAbLoop?.('set')});
          }
          if (ab.canClear) {
            out.push({id: 'cmd:ab-clear', group: '播放', icon: 'close', title: '清除 A-B 循环', sub: 'A-B 段落针脚 · 退出循环', hint: '\\', run: () => extensions.features?.triggerAbLoop?.('clear')});
          }
          return out;
        })(),
        ...(() => {
          const wave = extensions.glass?.getWaveformSpineState?.();
          if (!wave || wave.restricted === true) return [];
          const out = [{
            id: 'cmd:waveform-toggle',
            group: '音频',
            icon: 'signal',
            title: wave.enabled ? '波形书脊：关闭' : '波形书脊：开启',
            sub: wave.enabled ? '切回实时频谱或默认进度条' : '在进度条展示源 PCM Peak+RMS 轮廓',
            hint: wave.enabled ? '已开启' : '已关闭',
            run: () => extensions.glass?.toggleWaveformSpine?.(!wave.enabled)
          }];
          const envDisabled = wave.status === 'unavailable' && wave.reason === 'disabled';
          const isDsd = wave.status === 'unsupported' && wave.reason === 'dsd';
          if (wave.trackId && !isDsd && !envDisabled) {
            out.push({
              id: 'cmd:waveform-generate',
              group: '音频',
              icon: 'refresh',
              title: '生成当前曲目波形书脊',
              sub: '按需计算源 PCM 波形（不改变播放音频）',
              hint: wave.status === 'pending' ? '生成中' : wave.status === 'ready' ? '已就绪' : '',
              run: () => extensions.glass?.requestCurrentWaveformSpine?.()
            });
          }
          return out;
        })(),
        {id: 'cmd:settings', group: '音频', icon: 'settings', title: '音频与设置', sub: '', hint: '', run: () => extensions.features?.showAudioSettings?.('audio')},
        {id: 'cmd:batch-state', group: '曲库', icon: 'lab', title: '查看后台批量分析状态', sub: '进度、独占让路原因与取消控制', hint: '', run: () => extensions.features?.openBatchDialog?.()},
        ...(() => {
          if (app.state.capabilities?.journalEnabled === false) return [];
          const restricted = app.state.capabilities?.persistUIState === false ||
            app.state.library?.status?.readOnly === true ||
            app.state.library?.status?.recovered === true ||
            app.state.player?.readOnly === true;
          const hint = restricted ? '只读' : '';
          const stored = app.getTrack?.(app.state.player?.currentTrackId);
          const track = stored && app.state.player?.currentTrack ? {...app.state.player.currentTrack, ...stored} : (stored || app.state.player?.currentTrack || null);
          const hasAsset = typeof track?.assetId === 'string' && Boolean(track.assetId);
          const edKey = hasAsset ? (track.editionKey || (typeof app.albumKey === 'function' ? app.albumKey(track) : '')) : '';
          const out = [];
          if (hasAsset) {
            out.push({
              id: 'cmd:journal-track',
              group: '手帐',
              icon: 'edit',
              title: '打开当前曲目手帐',
              sub: clean(track.title, ''),
              hint,
              run: () => extensions.features?.openJournalDialog?.({mode: 'track', track, title: clean(track.title, '')})
            });
          }
          if (edKey) {
            const albumTracks = app.tracks().filter(t => {
              const k = t?.editionKey || (typeof app.albumKey === 'function' ? app.albumKey(t) : '');
              return k && k === edKey;
            });
            const albumTitle = clean(track.album || track.editionShortLabel, '');
            out.push({
              id: 'cmd:journal-edition',
              group: '手帐',
              icon: 'edit',
              title: '打开当前唱片手帐',
              sub: albumTitle,
              hint,
              run: () => extensions.features?.openJournalDialog?.({mode: 'edition', editionKey: edKey, tracks: albumTracks.length ? albumTracks : [track], title: albumTitle})
            });
          }
          out.push({
            id: 'cmd:journal-orphaned',
            group: '手帐',
            icon: 'edit',
            title: '查看未关联手帐档案',
            sub: '已移除或被替换曲目的只读归档',
            hint,
            run: () => extensions.features?.openJournalDialog?.({mode: 'orphaned', title: '未关联手帐档案'})
          });
          return out;
        })(),
        ...(writable ? [
          {id: 'cmd:import-folder', group: '曲库', icon: 'folder', title: '导入文件夹', sub: '', hint: '', run: () => app.importMusic('folder')},
          {id: 'cmd:import-files', group: '曲库', icon: 'plus', title: '导入文件', sub: '', hint: '', run: () => app.importMusic('files')},
          {id: 'cmd:import-m3u8', group: '曲库', icon: 'playlist', title: '导入 M3U8 播单', sub: '', hint: '', run: () => app.importM3U8?.()},
          ...(hasRoots ? [{id: 'cmd:relocate', group: '曲库', icon: 'folder', title: '迁移曲库目录', sub: '', hint: '', run: () => extensions.features?.openRelocateDialog?.()}] : []),
          {id: 'cmd:refresh', group: '曲库', icon: 'refresh', title: '刷新曲库', sub: '', hint: '', run: () => app.refreshLibrary()}
        ] : [])
      ];
      if (canSave) {
        commands.push(
          {id: 'cmd:theme-obsidian', group: '主题', icon: 'palette', title: '黑曜石', sub: '', hint: theme === 'obsidian' ? '当前' : '', run: () => invoke('settings:update', {patch: {appearance: {theme: 'obsidian'}}}).then(res => res && app.applySettings(res))},
          {id: 'cmd:theme-warm', group: '主题', icon: 'palette', title: '暖石墨', sub: '', hint: theme === 'warm-studio' ? '当前' : '', run: () => invoke('settings:update', {patch: {appearance: {theme: 'warm-studio'}}}).then(res => res && app.applySettings(res))},
          {id: 'cmd:theme-paper', group: '主题', icon: 'palette', title: '宣纸', sub: '', hint: theme === 'paper-light' ? '当前' : '', run: () => invoke('settings:update', {patch: {appearance: {theme: 'paper-light'}}}).then(res => res && app.applySettings(res))},
          {id: 'cmd:cover-mode', group: '主题', icon: 'album', title: accentMode === 'none' ? '单色影调' : '原色封面', sub: '', hint: '', run: () => invoke('settings:update', {patch: {appearance: {accentMode: accentMode === 'none' ? 'color' : 'none'}}}).then(res => res && app.applySettings(res))}
        );
      }
      return commands;
    }

    function queryItems(rawQuery) {
      const q = String(rawQuery || '').trim().toLocaleLowerCase();
      const results = [];
      const commands = buildCommands();
      const matchedCmds = q
        ? commands.filter(c => `${c.title} ${c.sub} ${c.group} ${c.hint}`.toLocaleLowerCase().includes(q))
        : commands.slice(0, 10);
      results.push(...matchedCmds);

      if (q) {
        const allTracks = app.tracks();
        const albumSet = new Map();
        const artistSet = new Map();
        const trackHits = [];
        for (let i = 0; i < allTracks.length; i++) {
          const track = allTracks[i];
          const title = clean(track.title, '');
          const artist = clean(track.artist, '');
          const album = clean(track.album, '');
          if (trackHits.length < 8 && (`${title} ${artist} ${album}`).toLocaleLowerCase().includes(q)) {
            trackHits.push({
              id: `track:${track.id}`,
              group: '曲目',
              icon: 'play',
              title: title || '未知标题',
              sub: [artist, album].filter(Boolean).join(' · '),
              hint: track.codec ? String(track.codec).toUpperCase() : '播放',
              run: () => {
                if (track.valid === false || track.supported === false) return;
                app.playRequest(document.body, {source: 'local', trackId: track.id, trackIds: [track.id], startIndex: 0});
              }
            });
          }
          const albumTitle = album || clean(track.editionShortLabel, '');
          if (track.editionOrphan !== true && albumTitle && albumSet.size < 5 && albumTitle.toLocaleLowerCase().includes(q)) {
            const key = typeof app.albumKey === 'function'
              ? app.albumKey(track)
              : (track.editionKey || `${track.album || ''}\u0000${track.albumArtist || track.artist || ''}`);
            if (!albumSet.has(key)) {
              const ed = track.editionDisplay;
              const artistName = clean(track.albumArtist || track.artist, '未知艺术家');
              const shortLabel = clean(track.editionShortLabel, '');
              const edText = extensions?.features?.formatEditionDisplay?.([track]) || app.extensions?.features?.formatEditionDisplay?.([track]) ||
                [shortLabel, ed?.label, ed?.country, ed?.catalogNumber].filter(Boolean).join(' · ');
              const titlePrefix = `${albumTitle} · `;
              const edHint = edText === albumTitle ? '' : edText.startsWith(titlePrefix) ? edText.slice(titlePrefix.length) : edText;
              albumSet.set(key, {
                id: `album:${key}`,
                group: '专辑',
                icon: 'album',
                title: albumTitle,
                sub: [artistName, edHint].filter(Boolean).join(' · '),
                hint: '查看',
                run: () => {
                  app.setView('albums');
                  app.openDetail({type: 'album', key, title: albumTitle, subtitle: artistName});
                }
              });
            }
          }
          if (artist && artistSet.size < 4 && artist.toLocaleLowerCase().includes(q)) {
            if (!artistSet.has(artist)) {
              artistSet.set(artist, {
                id: `artist:${artist}`,
                group: '艺术家',
                icon: 'artist',
                title: artist,
                sub: '查看艺术家全部曲目',
                hint: '查看',
                run: () => {
                  app.setView('artists');
                  app.openDetail({type: 'artist', key: String(track.artist || ''), title: artist, subtitle: ''});
                }
              });
            }
          }
        }
        results.push(...trackHits, ...albumSet.values(), ...artistSet.values());
      }
      return results;
    }

    function syncActiveHighlight() {
      const host = list();
      const inp = input();
      if (!host) return;
      const buttons = host.querySelectorAll('.cmd-item');
      let activeId = '';
      buttons.forEach((el, idx) => {
        const active = idx === activeIndex;
        el.classList.toggle('is-active', active);
        el.setAttribute('aria-selected', String(active));
        if (active) {
          activeId = el.id || '';
          if (typeof el.scrollIntoView === 'function') el.scrollIntoView({block: 'nearest'});
        }
      });
      if (inp) {
        if (activeId) inp.setAttribute('aria-activedescendant', activeId);
        else inp.removeAttribute('aria-activedescendant');
      }
    }

    function renderResults() {
      const host = list();
      const inp = input();
      if (!host || !inp) return;
      currentItems = queryItems(inp.value);
      activeIndex = currentItems.length ? 0 : -1;
      host.replaceChildren();
      if (!currentItems.length) {
        inp.removeAttribute('aria-activedescendant');
        host.append(node('p', 'context-empty', '没有匹配的命令或曲目'));
        return;
      }
      let lastGroup = '';
      currentItems.forEach((item, idx) => {
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          host.append(node('div', 'cmd-group-label', item.group));
        }
        const row = node('button', `cmd-item${idx === activeIndex ? ' is-active' : ''}`);
        row.id = `cmd-item-${idx}`;
        row.type = 'button';
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(idx === activeIndex));
        const copy = node('span', 'cmd-item-copy');
        copy.append(node('span', 'cmd-item-title', item.title));
        if (item.sub) copy.append(node('span', 'cmd-item-sub', item.sub));
        row.append(icon(item.icon || 'search'), copy);
        if (item.hint) row.append(node('span', 'cmd-item-hint', item.hint));
        row.addEventListener('pointerenter', () => {
          activeIndex = idx;
          syncActiveHighlight();
        });
        row.addEventListener('click', () => executeIndex(idx));
        host.append(row);
      });
      if (activeIndex >= 0) inp.setAttribute('aria-activedescendant', `cmd-item-${activeIndex}`);
      else inp.removeAttribute('aria-activedescendant');
    }

    function executeIndex(idx) {
      const item = currentItems[idx];
      if (!item) return;
      close(false);
      try { void item.run?.(); } catch {}
    }

    function open() {
      const el = backdrop();
      const inp = input();
      if (!el || !inp || isOpen) return;
      if ($('dialog')?.open) return;
      app.closeOrderMenu?.();
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      isOpen = true;
      el.hidden = false;
      inp.setAttribute('role', 'combobox');
      inp.setAttribute('aria-controls', 'commandPaletteList');
      inp.setAttribute('aria-expanded', 'true');
      inp.value = '';
      renderResults();
      inp.focus({preventScroll: true});
    }

    function close(restore = true) {
      if (!isOpen) return;
      isOpen = false;
      const el = backdrop();
      if (el) el.hidden = true;
      const inp = input();
      inp?.setAttribute('aria-expanded', 'false');
      inp?.removeAttribute('aria-activedescendant');
      currentItems = [];
      activeIndex = -1;
      const target = restore ? returnFocus : null;
      returnFocus = null;
      if (target && target.isConnected && typeof target.focus === 'function') target.focus({preventScroll: true});
    }

    $('commandTrigger')?.addEventListener('click', () => open(), opts);
    $('commandPaletteClose')?.addEventListener('click', () => close(true), opts);
    backdrop()?.addEventListener('pointerdown', event => {
      if (event.target === backdrop()) close(true);
    }, opts);
    backdrop()?.addEventListener('keydown', event => {
      if (!isOpen) return;
      if (event.key === 'Tab') {
        const container = backdrop();
        const focusables = container ? Array.from(container.querySelectorAll('input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(el => !el.hidden) : [];
        if (focusables.length) {
          const current = focusables.indexOf(document.activeElement);
          const next = current < 0 ? 0 : (event.shiftKey ? (current - 1 + focusables.length) % focusables.length : (current + 1) % focusables.length);
          event.preventDefault();
          focusables[next].focus({preventScroll: true});
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation?.();
        close(true);
      }
    }, opts);
    input()?.addEventListener('input', renderResults, opts);
    input()?.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation?.();
        close(true);
        return;
      }
      if (!currentItems.length) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        activeIndex = (activeIndex + 1) % currentItems.length;
        syncActiveHighlight();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        activeIndex = (activeIndex - 1 + currentItems.length) % currentItems.length;
        syncActiveHighlight();
      } else if (event.key === 'Home') {
        event.preventDefault();
        activeIndex = 0;
        syncActiveHighlight();
      } else if (event.key === 'End') {
        event.preventDefault();
        activeIndex = currentItems.length - 1;
        syncActiveHighlight();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        executeIndex(activeIndex >= 0 ? activeIndex : 0);
      }
    }, opts);

    document.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (isOpen) close(true);
        else open();
      }
    }, opts);

    function handleEscape() {
      if (!isOpen) return false;
      close(true);
      return true;
    }

    function dispose() {
      close(false);
      lifecycle?.abort();
    }

    return Object.freeze({open, close, isOpen: () => isOpen, handleEscape, dispose});
  }

  if (typeof window !== 'undefined') {
    (window.StillModules ||= []).push({name: 'commandPalette', create: createCommandPalette});
  }
})();
