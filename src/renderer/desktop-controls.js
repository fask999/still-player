'use strict';
(() => {
  const defaults = {preventSleep: true, systemMediaControls: true, closeToTray: false, globalShortcutsEnabled: false,
    hotkeyToggle: '', hotkeyPrevious: '', hotkeyNext: '', hotkeyShowWindow: ''};
  const actions = [
    ['toggle', 'hotkeyToggle', '播放／暂停'], ['previous', 'hotkeyPrevious', '上一首'],
    ['next', 'hotkeyNext', '下一首'], ['showWindow', 'hotkeyShowWindow', '显示窗口']
  ];
  const timerMessages = {idle: '未设置定时停止。', firing: '正在停止播放并释放音频…',
    completed: '定时停止已完成。', cancelled: '定时停止已取消。', error: '定时停止未完成。'};
  const powerMessages = {active: '播放时防止系统睡眠已生效。', idle: '等待播放。', disabled: '已关闭。', unavailable: '当前不可用。'};
  const mediaMessages = {disabled: '已关闭。', idle: '等待播放。', starting: '正在准备。', ready: '已就绪。', unavailable: '当前不可用。', failed: '未能启用。'};
  const trayMessages = {active: '托盘图标已驻留。', enabled: '关闭窗口时将最小化到系统托盘。', disabled: '关闭窗口将直接退出。', unavailable: '仅 Windows 可用。'};
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function message(text, error) { return text + (error ? ` ${String(error)}` : ''); }
  const CODE_PUNCTUATION = Object.freeze({
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`'
  });
  const PUNCTUATION_KEYS = new Set(Object.values(CODE_PUNCTUATION));
  const NAMED_KEYS = new Set(['space', 'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown', 'insert', 'delete']);
  function validHotkey(value) {
    if (!value) return true;
    if (typeof value !== 'string' || value.length > 64 || value !== value.trim()) return false;
    const parts = value.split('+');
    if (parts.length < 2 || parts.length > 4 || parts.some(part => !part)) return false;
    const rawKey = parts[parts.length - 1];
    if (/^(media.*|volumeup|volumedown|volumemute)$/i.test(rawKey)) return false;
    const keyValid = /^[a-z0-9]$/i.test(rawKey)
      || PUNCTUATION_KEYS.has(rawKey)
      || /^f(?:[1-9]|1\d|2[0-4])$/i.test(rawKey)
      || NAMED_KEYS.has(rawKey.toLowerCase());
    if (!keyValid) return false;
    const modifiers = new Set();
    for (const part of parts.slice(0, -1)) {
      const mod = /^(?:control|ctrl)$/i.test(part) ? 'Control' : /^alt$/i.test(part) ? 'Alt' : /^shift$/i.test(part) ? 'Shift' : null;
      if (!mod || modifiers.has(mod)) return false;
      modifiers.add(mod);
    }
    if (!modifiers.has('Control') && !modifiers.has('Alt')) return false;
    const lowerKey = rawKey.toLowerCase();
    if (modifiers.has('Alt') && !modifiers.has('Control') && (lowerKey === 'f4' || lowerKey === 'space')) return false;
    if (modifiers.has('Control') && modifiers.has('Alt') && lowerKey === 'delete') return false;
    return true;
  }
  function acceleratorFromEvent(event) {
    if (!event || event.metaKey || !(event.ctrlKey || event.altKey)) return '';
    const key = String(event.key || ''), code = String(event.code || '');
    if (['Control', 'Shift', 'Alt', 'Meta', 'Tab', 'Escape', 'Enter', 'Backspace'].includes(key)) return '';
    let main = '';
    if (/^Key([A-Z])$/.test(code)) main = code.slice(3);
    else if (/^Digit([0-9])$/.test(code)) main = code.slice(5);
    else if (/^F(?:[1-9]|1\d|2[0-4])$/i.test(key)) main = key.toUpperCase();
    else if (code === 'Space' || key === ' ') main = 'Space';
    else if (/^Arrow(Up|Down|Left|Right)$/.test(key)) main = key.slice(5);
    else if (['Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete'].includes(key)) main = key;
    else if (Object.hasOwn(CODE_PUNCTUATION, code)) main = CODE_PUNCTUATION[code];
    else if (key.length === 1 && (/^[a-z0-9]$/i.test(key) || PUNCTUATION_KEYS.has(key))) main = key.toUpperCase();
    if (!main) return '';
    const parts = [];
    if (event.ctrlKey) parts.push('Control');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    parts.push(main);
    const value = parts.join('+');
    return validHotkey(value) ? value : '';
  }
  let railBadgeTimer = null, railBadgeDeadline = 0;
  function stopRailSleepBadge() {
    if (railBadgeTimer != null) { clearInterval(railBadgeTimer); railBadgeTimer = null; }
    railBadgeDeadline = 0;
  }
  function setAudioButtonTooltip(audioButton, text) {
    audioButton.dataset.tooltip = text;
    audioButton.setAttribute('aria-label', text);
    if (audioButton.hasAttribute('title')) audioButton.removeAttribute('title');
  }
  function updateRailSleepBadge(timer, remainingSeconds) {
    const badge = document.getElementById?.('sleepTimerBadge');
    const audioButton = document.getElementById?.('audioButton');
    if (!badge || !audioButton) return;
    const armed = timer?.status === 'armed' && remainingSeconds > 0;
    const firing = timer?.status === 'firing';
    badge.hidden = !armed && !firing;
    if (!armed && !firing) {
      stopRailSleepBadge();
      setAudioButtonTooltip(audioButton, '音频与设置');
      return;
    }
    if (firing) {
      stopRailSleepBadge();
      setAudioButtonTooltip(audioButton, '音频与设置 · 定时停止执行中');
      return;
    }
    const nextDeadline = Date.now() + remainingSeconds * 1000;
    const paint = () => {
      const left = Math.max(0, Math.ceil((railBadgeDeadline - Date.now()) / 1000));
      if (left <= 0) {
        badge.hidden = true;
        setAudioButtonTooltip(audioButton, '音频与设置');
        stopRailSleepBadge();
        return;
      }
      const mins = Math.floor(left / 60), secs = String(left % 60).padStart(2, '0');
      badge.hidden = false;
      setAudioButtonTooltip(audioButton, `音频与设置 · 定时停止剩余 ${mins}:${secs}`);
    };
    const reuseTimer = railBadgeTimer != null && Math.abs(nextDeadline - railBadgeDeadline) < 1500;
    railBadgeDeadline = nextDeadline;
    paint();
    if (!reuseTimer) {
      if (railBadgeTimer != null) clearInterval(railBadgeTimer);
      railBadgeTimer = setInterval(paint, 1000);
    }
  }
  function create({app = null, bridge = window.still, onError, isCurrent = () => true} = {}) {
    let host = null, root = null, view = null, state = null, unsubscribe = null, interval = null;
    let generation = 0, eventVersion = 0, refreshVersion = 0, pending = false, timerAnchor = 0, timerRemaining = 0;
    let subscriptionToken = null, intervalToken = null, visibilityListener = null;
    let feedback = '';
    function current(token, disposeInactive = true) {
      if (token !== generation || !root) return false;
      let active = false;
      try { active = isCurrent() === true; } catch (_) { /* Treat a stale host as closed. */ }
      if (!active && disposeInactive) dispose();
      return active;
    }
    function stopPanelTimer() {
      intervalToken = null;
      if (interval != null) { clearInterval(interval); interval = null; }
    }
    function syncPanelTimer() {
      const shouldRun = Boolean(root && state?.sleepTimer?.status === 'armed' && document.hidden !== true);
      if (!shouldRun) { stopPanelTimer(); return; }
      if (interval != null) return;
      const token = {}; intervalToken = token;
      interval = setInterval(() => {
        if (intervalToken !== token) return;
        if (document.hidden === true || state?.sleepTimer?.status !== 'armed') {
          stopPanelTimer();
          return;
        }
        renderTimer();
      }, 1000);
    }
    function report(error, token) {
      if (!current(token)) return;
      feedback = message('操作未完成，请重试。', error?.message);
      render();
      if (typeof onError === 'function') { try { onError(error); } catch (_) { /* A host callback must not break the panel. */ } }
    }
    function update(value) {
      if (!value || typeof value !== 'object') return;
      state = value;
      timerRemaining = Math.max(0, Number(value.sleepTimer?.remainingSeconds) || 0);
      timerAnchor = Date.now();
      updateRailSleepBadge(value.sleepTimer || {}, timerRemaining);
      render();
      syncPanelTimer();
    }
    async function refresh(token) {
      const request = ++refreshVersion, seen = eventVersion;
      try {
        const result = await bridge.invoke('desktop:status', {});
        if (current(token) && request === refreshVersion && seen === eventVersion) update(result);
      } catch (error) {
        if (current(token) && request === refreshVersion && seen === eventVersion) {
          state = {available: false, readOnly: true};
          report(error, token);
        }
      }
    }
    async function command(channel, payload) {
      const token = generation;
      // A stale command must not dispose or repaint the view.
      if (!current(token, false)) return;
      if (!state?.available || state.readOnly || pending) { render(); return; }
      pending = true; feedback = ''; render();
      try {
        await bridge.invoke(channel, payload);
        if (current(token)) await refresh(token);
      } catch (error) { report(error, token); }
      finally { if (current(token)) { pending = false; render(); } }
    }
    function patch(key, value) { return command('settings:update', {patch: {desktop: {[key]: value}}}); }
    function controlButton(label, callback) {
      const token = generation;
      const button = element('button', 'button desktop-controls__button', label);
      button.type = 'button'; button.addEventListener('click', () => { if (current(token)) callback(); }); return button;
    }
    function switchControl(labelText, detail, key) {
      const token = generation;
      const wrap = element('div', 'desktop-controls__switch');
      const label = element('label', 'desktop-controls__switch-label');
      const input = element('input'); input.type = 'checkbox';
      label.append(input, element('span', '', labelText));
      input.addEventListener('change', () => { if (current(token, false)) void patch(key, input.checked); });
      wrap.append(label);
      if (detail) wrap.append(element('p', 'desktop-controls__note', detail));
      return {wrap, input};
    }
    function createView() {
      const token = generation;
      const panel = element('section', 'desktop-controls');
      panel.setAttribute('aria-label', '桌面控制');
      panel.append(element('h3', '', '桌面控制'));
      const availability = element('p', 'desktop-controls__status');
      availability.setAttribute('role', 'status'); availability.setAttribute('aria-live', 'polite'); panel.append(availability);
      const content = element('div', 'desktop-controls__content'); panel.append(content);
      const power = switchControl('播放时防止系统睡眠', '', 'preventSleep');
      const powerStatus = element('p', 'desktop-controls__status'); power.wrap.append(powerStatus); content.append(power.wrap);
      const media = switchControl('Windows 媒体卡片和媒体键', '', 'systemMediaControls');
      const mediaStatus = element('p', 'desktop-controls__status'); media.wrap.append(mediaStatus); content.append(media.wrap);
      const trayHost = element('div'); content.append(trayHost);
      const tray = switchControl('关闭窗口时最小化到托盘', '', 'closeToTray');
      const trayStatus = element('p', 'desktop-controls__status'); tray.wrap.append(trayStatus);
      const timer = element('div', 'desktop-controls__group');
      timer.append(element('h4', '', '定时停止'));
      const timerRow = element('div', 'desktop-controls__timer-row');
      const presetLabel = element('label', 'desktop-controls__field', '常用时长');
      const preset = element('select');
      for (const [value, label] of [['', '选择时长'], ['15', '15 分钟'], ['30', '30 分钟'], ['60', '60 分钟'], ['90', '90 分钟'], ['120', '120 分钟']]) {
        const option = element('option', '', label); option.value = value; preset.append(option);
      }
      presetLabel.append(preset);
      const presetGlass = app?.createGlassSelect?.(preset) || null;
      const minutesLabel = element('label', 'desktop-controls__field', '分钟（1–1440）');
      const minutes = element('input'); minutes.type = 'number'; minutes.min = '1'; minutes.max = '1440'; minutes.step = '1'; minutes.value = '30'; minutesLabel.append(minutes);
      preset.addEventListener('change', () => { if (current(token) && preset.value) minutes.value = preset.value; });
      const start = controlButton('设置定时停止', () => {
        const raw = minutes.value.trim(), value = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < 1 || value > 1440) {
          feedback = '请输入 1 到 1440 之间的整数分钟。'; render(); return;
        }
        void command('desktop:sleepTimer:set', {minutes: value});
      });
      const cancel = controlButton('取消定时', () => { void command('desktop:sleepTimer:cancel', {}); });
      timerRow.append(presetLabel, minutesLabel, start, cancel); timer.append(timerRow);
      const timerStatus = element('p', 'desktop-controls__status'); timerStatus.setAttribute('aria-live', 'off'); timer.append(timerStatus); content.append(timer);
      const shortcuts = element('div', 'desktop-controls__group');
      shortcuts.append(element('h4', '', '全局自定义快捷键'));
      const enable = switchControl('启用全局快捷键', '', 'globalShortcutsEnabled'); shortcuts.append(enable.wrap);
      const shortcutRows = [];
      for (const [action, key, title] of actions) {
        const row = element('div', 'desktop-controls__shortcut-row');
        const label = element('label', 'desktop-controls__field', title);
        const input = element('input'); input.type = 'text'; input.maxLength = 64; input.placeholder = '如 Control+Alt+P'; label.append(input);
        let dirty = false;
        input.addEventListener('input', () => { if (current(token)) dirty = true; });
        const commitShortcut = () => {
          const value = input.value.trim().split('+').map(part => part.trim()).join('+');
          if (!validHotkey(value)) { feedback = '请输入包含 Ctrl 或 Alt 的组合，且不要使用媒体键。'; render(); return; }
          dirty = false; void patch(key, value);
        };
        input.addEventListener('keydown', event => {
          if (!current(token) || input.disabled) return;
          if (event.key === 'Enter') { event.preventDefault?.(); commitShortcut(); return; }
          const recorded = acceleratorFromEvent(event);
          if (recorded) {
            event.preventDefault?.();
            input.value = recorded;
            dirty = true;
            feedback = '';
            render();
          }
        });
        const save = controlButton('保存', commitShortcut);
        save.setAttribute('aria-label', `保存${title}快捷键`);
        const clear = controlButton('清除', () => { input.value = ''; dirty = false; void patch(key, ''); });
        clear.setAttribute('aria-label', `清除${title}快捷键`);
        const status = element('p', 'desktop-controls__status'); status.setAttribute('role', 'status'); row.append(label, save, clear, status); shortcuts.append(row);
        shortcutRows.push({action, key, input, save, clear, status, isDirty: () => dirty});
      }
      content.append(shortcuts);
      const feedbackNode = element('p', 'desktop-controls__feedback'); feedbackNode.setAttribute('role', 'alert'); panel.append(feedbackNode);
      return {panel, content, availability, power, powerStatus, media, mediaStatus, trayHost, tray, trayStatus, preset, presetGlass, minutes, start, cancel, timerStatus, enable, shortcutRows, feedbackNode};
    }
    function renderTimer() {
      if (!current(generation) || !view || !state) return;
      const timer = state.sleepTimer || {};
      if (timer.status === 'armed') {
        const remaining = Math.max(0, Math.ceil(timerRemaining - (Date.now() - timerAnchor) / 1000));
        view.timerStatus.textContent = remaining > 0 ? `距离定时停止约 ${Math.floor(remaining / 60)} 分 ${String(remaining % 60).padStart(2, '0')} 秒。` : '等待定时停止状态更新…';
      } else {
        view.timerStatus.textContent = message(timerMessages[timer.status] || '未设置定时停止。', timer.error);
      }
    }
    function render() {
      if (!current(generation) || !view) return;
      const prefs = {...defaults, ...(state?.preferences || {})};
      const writable = state?.available === true && state.readOnly !== true && !pending;
      view.availability.textContent = !state ? '正在读取桌面控制状态…' : !state.available ? '桌面控制当前不可用。' : state.readOnly ? '当前为只读状态，不能更改桌面控制。' : '';
      view.content.hidden = !state?.available;
      view.power.input.checked = !!prefs.preventSleep; view.media.input.checked = !!prefs.systemMediaControls; view.tray.input.checked = !!prefs.closeToTray; view.enable.input.checked = !!prefs.globalShortcutsEnabled;
      const traySupported = state?.tray?.supported === true || state?.traySupported === true;
      if (traySupported) {
        if (view.tray.wrap.parentElement !== view.trayHost) view.trayHost.append(view.tray.wrap);
        view.tray.input.disabled = !writable;
        const trayState = state?.tray?.active ? 'active' : state?.tray?.enabled ? 'enabled' : 'disabled';
        view.trayStatus.textContent = trayMessages[trayState] || '';
      } else if (view.tray.wrap.parentElement) {
        view.tray.wrap.remove();
      }
      for (const input of [view.power.input, view.media.input, view.enable.input, view.preset, view.minutes, view.start]) input.disabled = !writable;
      view.presetGlass?.sync?.();
      view.cancel.disabled = !writable || !['armed', 'firing'].includes(state?.sleepTimer?.status);
      view.powerStatus.textContent = message(powerMessages[state?.power?.status] || '状态未知。', state?.power?.error);
      view.mediaStatus.textContent = message(mediaMessages[state?.media?.status] || '状态未知。', state?.media?.error);
      for (const row of view.shortcutRows) {
        // Preserve an in-progress edit while unrelated status events arrive.
        if (!row.isDirty() && document.activeElement !== row.input) row.input.value = String(prefs[row.key] || '');
        row.input.disabled = row.save.disabled = !writable;
        if (row.clear) row.clear.disabled = !writable || (!row.input.value && !prefs[row.key]);
        const registration = state?.shortcuts?.registrations?.find(item => item.action === row.action);
        row.status.textContent = !registration || !registration.accelerator ? '' : registration.registered ? '已启用。' : message('未能启用。', registration.error);
      }
      view.feedbackNode.textContent = feedback;
      renderTimer();
      syncPanelTimer();
    }
    function mount(container) {
      if (!container || typeof container.replaceChildren !== 'function') throw new TypeError('A container is required');
      generation++; pending = false; state = null; feedback = ''; refreshVersion++;
      stopPanelTimer();
      view?.presetGlass?.dispose?.();
      if (root) root.remove();
      root = host = view = null;
      host = container; view = createView(); root = view.panel; host.replaceChildren(root);
      if (!unsubscribe && typeof bridge?.on === 'function') {
        const token = {}; subscriptionToken = token;
        const result = bridge.on('desktop', value => { if (subscriptionToken !== token || !current(generation)) return; eventVersion++; update(value); });
        if (subscriptionToken !== token) { if (typeof result === 'function') result(); return; }
        unsubscribe = typeof result === 'function' ? result : () => {};
      }
      if (!visibilityListener && typeof document?.addEventListener === 'function') {
        visibilityListener = () => {
          if (!current(generation)) return;
          syncPanelTimer();
          if (document.hidden !== true && state?.sleepTimer?.status === 'armed') renderTimer();
        };
        document.addEventListener('visibilitychange', visibilityListener);
      }
      render(); if (current(generation)) void refresh(generation);
    }
    function dispose() {
      generation++; refreshVersion++; pending = false;
      subscriptionToken = null;
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
      stopPanelTimer();
      if (visibilityListener && typeof document?.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', visibilityListener);
      }
      visibilityListener = null;
      view?.presetGlass?.dispose?.();
      if (root) root.remove();
      root = host = view = state = null;
    }
    return Object.freeze({mount, dispose});
  }
  function createModule({app, bridge = window.still, onError} = {}) {
    if (!app || typeof app.$ !== 'function') throw new TypeError('An app with a dialog is required');
    const dialog = app.$('dialog');
    if (!dialog || typeof dialog.addEventListener !== 'function') throw new TypeError('A dialog is required');
    let ownerCurrent = null, disposed = false, mountedListener = null;
    const active = () => {
      try { return typeof ownerCurrent === 'function' && ownerCurrent() === true; } catch (_) { return false; }
    };
    const moduleBridge = {
      invoke: (...args) => bridge.invoke(...args),
      on(channel, listener) {
        if (channel !== 'desktop' || typeof listener !== 'function') {
          return typeof bridge?.on === 'function' ? bridge.on(channel, listener) : () => {};
        }
        mountedListener = listener;
        return () => {
          if (mountedListener === listener) mountedListener = null;
        };
      }
    };
    const controller = create({app, bridge: moduleBridge, onError, isCurrent: active});
    const syncBadge = value => {
      if (disposed || !value || typeof value !== 'object') return;
      updateRailSleepBadge(value.sleepTimer || {}, Math.max(0, Number(value.sleepTimer?.remainingSeconds) || 0));
    };
    const onDesktopEvent = value => {
      if (disposed || !value || typeof value !== 'object') return;
      if (mountedListener && active()) {
        mountedListener(value);
        return;
      }
      if (mountedListener) controller.dispose();
      syncBadge(value);
    };
    const moduleUnsub = typeof bridge?.on === 'function' ? bridge.on('desktop', onDesktopEvent) : null;
    if (typeof bridge?.invoke === 'function') {
      Promise.resolve(bridge.invoke('desktop:status', {})).then(value => {
        if (!disposed && !mountedListener) syncBadge(value);
      }, () => {});
    }
    const close = () => { if (!active()) { controller.dispose(); ownerCurrent = null; } };
    dialog.addEventListener('close', close);
    function render({current} = {}) {
      if (disposed) throw new Error('Desktop controls module is disposed');
      if (typeof current !== 'function') throw new TypeError('A current predicate is required');
      controller.dispose(); ownerCurrent = current;
      const host = element('div', 'desktop-controls-slot');
      controller.mount(host);
      return host;
    }
    function dispose() {
      if (disposed) return;
      disposed = true; ownerCurrent = null; controller.dispose();
      if (typeof moduleUnsub === 'function') moduleUnsub();
      stopRailSleepBadge();
      dialog.removeEventListener('close', close);
    }
    return Object.freeze({render, dispose});
  }
  window.STILLDesktopControls = Object.freeze({create, createModule, stopRailSleepBadge});
})();
