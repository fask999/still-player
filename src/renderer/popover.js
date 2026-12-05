'use strict';

(() => {
  const DEFAULT_PRIORITIES = Object.freeze({
    contextMenu: 30,
    glassSelect: 20,
    sort: 10,
    order: 10
  });

  function wireMenuKeyboard(menu, {itemSelector = null, getItems = null, onClose, onTab} = {}, listenerOptions = undefined) {
    if (!menu?.addEventListener) return () => {};
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation?.();
        onClose?.(true);
        return;
      }
      if (event.key === 'Tab') {
        if (typeof onTab === 'function') onTab(event);
        else onClose?.(true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = typeof getItems === 'function'
        ? (getItems() || [])
        : Array.from(itemSelector ? menu.querySelectorAll(itemSelector) : (menu.children || [])).filter(el => !el.disabled);
      if (!items.length) return;
      event.preventDefault();
      const doc = menu.ownerDocument || (typeof document !== 'undefined' ? document : null);
      const activeEl = doc?.activeElement || null;
      const index = items.indexOf(items.includes(event.target) ? event.target : activeEl);
      let next;
      if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      else if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length;
      else next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
      items[next]?.focus?.({preventScroll: true});
    };
    menu.addEventListener('keydown', onKeyDown, listenerOptions);
    return () => menu.removeEventListener?.('keydown', onKeyDown, listenerOptions);
  }

  function positionFloatingMenu({
    wrap,
    trigger,
    menu,
    win = typeof window !== 'undefined' ? window : null,
    pad = 12,
    gap = 8,
    minWidth = 152,
    maxWidth = 280,
    flipThreshold = 180
  }) {
    if (!trigger || !menu) return null;
    menu.classList.add('is-floating');
    menu.hidden = false;
    const rect = trigger.getBoundingClientRect();
    const dialogHost = wrap?.closest?.('dialog') || null;
    const getStyle = typeof win?.getComputedStyle === 'function'
      ? win.getComputedStyle.bind(win)
      : (typeof getComputedStyle === 'function' ? getComputedStyle : null);
    const dialogStyle = dialogHost && getStyle ? getStyle(dialogHost) : null;
    const createsBlock = Boolean(dialogHost && dialogStyle && (
      (dialogStyle.transform && dialogStyle.transform !== 'none') ||
      (dialogStyle.backdropFilter && dialogStyle.backdropFilter !== 'none') ||
      (dialogStyle.filter && dialogStyle.filter !== 'none')
    ));
    const block = createsBlock
      ? dialogHost.getBoundingClientRect()
      : {left: 0, top: 0, right: 0, bottom: 0};
    const vw = Number(win?.innerWidth) || 0;
    const vh = Number(win?.innerHeight) || 0;
    const minX = createsBlock ? block.left : 0;
    const maxX = createsBlock && Number.isFinite(block.right) && block.right > block.left ? block.right : vw;
    const minY = createsBlock ? block.top : 0;
    const maxY = createsBlock && Number.isFinite(block.bottom) && block.bottom > block.top ? block.bottom : vh;
    const edgePad = pad + 2;
    const spaceBelow = maxY - rect.bottom - edgePad;
    const spaceAbove = rect.top - minY - edgePad;
    const openAbove = spaceBelow < flipThreshold && spaceAbove > spaceBelow;
    const minW = Math.max(minWidth, Math.round(rect.width));
    const menuW = Math.max(minW, Math.min(maxWidth, menu.offsetWidth || minW));
    let popLeft = wrap?.classList?.contains('align-right') ? rect.right - menuW : rect.left;
    popLeft = Math.max(minX + pad, Math.min(maxX - menuW - pad, popLeft)) - block.left;
    const popTop = (openAbove ? rect.top - gap : rect.bottom + gap) - block.top;
    menu.classList.toggle('is-above', openAbove);
    menu.style.setProperty('--pop-width', `${minW}px`);
    menu.style.setProperty('--pop-left', `${Math.round(popLeft)}px`);
    menu.style.setProperty('--pop-top', `${Math.round(popTop)}px`);
    menu.style.setProperty('--pop-max-height', `${Math.max(120, Math.round((openAbove ? spaceAbove : spaceBelow) - gap))}px`);
    return {
      openAbove,
      width: minW,
      menuWidth: menuW,
      left: Math.round(popLeft),
      top: Math.round(popTop)
    };
  }

  function positionContextMenu({
    menu,
    anchor,
    anchorEl = null,
    win = typeof window !== 'undefined' ? window : null,
    pad = 12,
    gap = 6
  }) {
    if (!menu) return null;
    const isEventAnchor = Boolean(anchor && (typeof anchor.preventDefault === 'function' || 'clientX' in anchor));
    const resolvedAnchorEl = anchorEl ?? (isEventAnchor
      ? (anchor.currentTarget?.nodeType === 1 ? anchor.currentTarget : anchor.target?.closest?.('button, .track-row, .tile-card, .list-row') || null)
      : (anchor?.nodeType === 1 ? anchor : null));
    menu.hidden = false;
    menu.classList.remove('origin-right', 'origin-up');
    menu.style.setProperty('--ctx-left', '0px');
    menu.style.setProperty('--ctx-top', '0px');
    const vw = Number(win?.innerWidth) || 0;
    const vh = Number(win?.innerHeight) || 0;
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 160;
    let left = pad;
    let top = pad;
    let fromRight = false;
    let fromUp = false;
    const hasCoords = isEventAnchor && (anchor.clientX > 0 || anchor.clientY > 0);
    if (hasCoords) {
      left = anchor.clientX + 2;
      top = anchor.clientY + 2;
      if (left + mw > vw - pad) { left = Math.max(pad, anchor.clientX - mw - 2); fromRight = true; }
      if (top + mh > vh - pad) { top = Math.max(pad, anchor.clientY - mh - 2); fromUp = true; }
      left = Math.max(pad, Math.min(vw - mw - pad, left));
      top = Math.max(pad, Math.min(vh - mh - pad, top));
    } else if (resolvedAnchorEl?.getBoundingClientRect) {
      const rect = resolvedAnchorEl.getBoundingClientRect();
      if (rect.right - mw >= pad) { left = rect.right - mw; fromRight = true; }
      else left = rect.left;
      left = Math.max(pad, Math.min(vw - mw - pad, left));
      if (rect.bottom + gap + mh <= vh - pad || rect.top - gap - mh < pad) {
        top = Math.max(pad, Math.min(vh - mh - pad, rect.bottom + gap));
      } else {
        top = Math.max(pad, rect.top - mh - gap);
        fromUp = true;
      }
    }
    menu.classList.toggle('origin-right', fromRight);
    menu.classList.toggle('origin-up', fromUp);
    menu.style.setProperty('--ctx-left', `${Math.round(left)}px`);
    menu.style.setProperty('--ctx-top', `${Math.round(top)}px`);
    return {
      left: Math.round(left),
      top: Math.round(top),
      fromRight,
      fromUp
    };
  }

  function createPopoverManager({
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    signal = undefined
  } = {}) {
    const entries = new Map();
    const cleanups = [];
    let bound = false;

    const getPriority = (id, explicit) => Number.isFinite(explicit)
      ? explicit
      : (Object.hasOwn(DEFAULT_PRIORITIES, id) ? DEFAULT_PRIORITIES[id] : 0);

    function register(id, config = {}) {
      const entry = {
        id,
        contains: typeof config.contains === 'function' ? config.contains : () => false,
        isOpen: typeof config.isOpen === 'function' ? config.isOpen : () => false,
        close: typeof config.close === 'function' ? config.close : () => {},
        closeOnResize: config.closeOnResize ?? false,
        closeOnScroll: config.closeOnScroll ?? false,
        priority: getPriority(id, config.priority)
      };
      entries.delete(id);
      entries.set(id, entry);
      return () => {
        if (entries.get(id) === entry) entries.delete(id);
      };
    }

    function notifyOpened(id) {
      for (const entry of [...entries.values()]) {
        if (entry.id !== id && entry.isOpen()) entry.close(false);
      }
    }

    function closeAll(returnFocus = false, {except = null} = {}) {
      const skip = except instanceof Set ? except : Array.isArray(except) ? new Set(except) : null;
      for (const entry of [...entries.values()]) {
        if (entry.id === except || skip?.has(entry.id)) continue;
        if (entry.isOpen()) entry.close(returnFocus);
      }
    }

    function hasOpen() {
      for (const entry of entries.values()) {
        if (entry.isOpen()) return true;
      }
      return false;
    }

    function handleEscape() {
      let best = null;
      for (const entry of [...entries.values()].reverse()) {
        if (!entry.isOpen()) continue;
        if (!best || entry.priority > best.priority) best = entry;
      }
      if (!best) return false;
      best.close(true);
      return true;
    }

    function unbindGlobalDismiss() {
      while (cleanups.length) {
        try { cleanups.pop()(); } catch {}
      }
      bound = false;
    }

    function bindGlobalDismiss() {
      if (bound) return unbindGlobalDismiss;
      bound = true;
      const listenerOpts = signal ? {signal} : undefined;
      const captureOpts = signal ? {capture: true, signal} : true;

      const onPointerDown = event => {
        for (const entry of [...entries.values()]) {
          if (entry.isOpen() && !entry.contains(event.target)) entry.close(false);
        }
      };
      const onScroll = event => {
        for (const entry of [...entries.values()]) {
          const shouldClose = typeof entry.closeOnScroll === 'function' ? entry.closeOnScroll(event) : entry.closeOnScroll;
          if (shouldClose && entry.isOpen() && !entry.contains(event.target)) entry.close(false);
        }
      };
      const onBlur = () => {
        closeAll(false);
      };
      const onResize = () => {
        for (const entry of [...entries.values()]) {
          const shouldClose = typeof entry.closeOnResize === 'function' ? entry.closeOnResize() : entry.closeOnResize;
          if (shouldClose && entry.isOpen()) entry.close(false);
        }
      };

      doc?.addEventListener?.('pointerdown', onPointerDown, listenerOpts);
      cleanups.push(() => doc?.removeEventListener?.('pointerdown', onPointerDown, listenerOpts));
      doc?.addEventListener?.('scroll', onScroll, captureOpts);
      cleanups.push(() => doc?.removeEventListener?.('scroll', onScroll, captureOpts));
      win?.addEventListener?.('blur', onBlur, listenerOpts);
      cleanups.push(() => win?.removeEventListener?.('blur', onBlur, listenerOpts));
      win?.addEventListener?.('resize', onResize, listenerOpts);
      cleanups.push(() => win?.removeEventListener?.('resize', onResize, listenerOpts));
      return unbindGlobalDismiss;
    }

    function dispose() {
      closeAll(false);
      unbindGlobalDismiss();
      entries.clear();
    }

    return Object.freeze({
      register,
      notifyOpened,
      closeAll,
      hasOpen,
      handleEscape,
      bindGlobalDismiss,
      dispose
    });
  }

  const api = {wireMenuKeyboard, positionFloatingMenu, positionContextMenu, createPopoverManager};
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') (window.StillModules ||= []).push({name: 'popover', create: () => api});
})();
