'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const ASSETS_DIR = path.join(RENDERER_DIR, 'assets');
const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(
  SCRIPT_FILES.map(name => [name, fs.readFileSync(path.join(RENDERER_DIR, name), 'utf8')])
);

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function plain(value) {
  return structuredClone(value);
}

function createClock(initialMs = 1_700_000_000_000) {
  let nowMs = initialMs;
  let nextId = 1;
  const timers = new Map();

  function schedule(type, fn, delay = 0) {
    if (typeof fn !== 'function') return 0;
    const ms = Math.max(0, Number(delay) || 0);
    const id = nextId++;
    timers.set(id, {
      id,
      type,
      fn,
      delay: ms,
      intervalMs: type === 'interval' ? Math.max(1, ms) : 0,
      nextAt: nowMs + ms
    });
    return id;
  }

  function cancel(id) {
    timers.delete(id);
  }

  async function tickAsync(ms) {
    const target = nowMs + Math.max(0, Number(ms) || 0);
    await flushMicrotasks();
    while (true) {
      let next = null;
      for (const entry of timers.values()) {
        if (entry.nextAt <= target && (!next || entry.nextAt < next.nextAt || (entry.nextAt === next.nextAt && entry.id < next.id))) {
          next = entry;
        }
      }
      if (!next) break;
      nowMs = next.nextAt;
      if (next.type === 'interval') {
        next.nextAt += next.intervalMs;
      } else {
        timers.delete(next.id);
      }
      next.fn(nowMs);
      await flushMicrotasks();
    }
    nowMs = target;
    await flushMicrotasks();
  }

  return {
    now: () => nowMs,
    setTimeout: (fn, delay) => schedule('timeout', fn, delay),
    clearTimeout: cancel,
    setInterval: (fn, delay) => schedule('interval', fn, delay),
    clearInterval: cancel,
    requestAnimationFrame: fn => schedule('raf', fn, 16),
    cancelAnimationFrame: cancel,
    activeTimers: type => [...timers.values()].filter(entry => !type || entry.type === type),
    tickAsync,
    dispose: () => timers.clear()
  };
}

function createDomEnvironment(clock, domOptions = {}) {
  const mutationObservers = new Set();
  const resizeObservers = new Set();
  const pendingMutations = new Set();
  let mutationFlushScheduled = false;

  const stats = {
    getComputedStyleCalls: 0,
    getBoundingClientRectCalls: 0
  };

  function scheduleMutationDelivery(observer, record) {
    if (observer._disconnected) return;
    observer._queue.push(record);
    pendingMutations.add(observer);
    if (mutationFlushScheduled) return;
    mutationFlushScheduled = true;
    queueMicrotask(() => {
      mutationFlushScheduled = false;
      const batch = [...pendingMutations];
      pendingMutations.clear();
      for (const obs of batch) {
        if (obs._disconnected || !obs._queue.length) continue;
        const records = obs._queue.splice(0, obs._queue.length);
        obs._callback(records, obs);
      }
    });
  }

  function isAncestor(ancestor, node) {
    let cur = node?.parentNode || null;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function notifyMutations(target, type, detail = {}) {
    for (const obs of mutationObservers) {
      if (obs._disconnected) continue;
      for (const watch of obs._watches) {
        const matchesTarget = watch.target === target || (watch.options.subtree && isAncestor(watch.target, target));
        if (!matchesTarget) continue;
        if (type === 'attributes') {
          if (!watch.options.attributes) continue;
          const filter = watch.options.attributeFilter;
          if (Array.isArray(filter) && !filter.includes(detail.attributeName)) continue;
          scheduleMutationDelivery(obs, {type: 'attributes', target, attributeName: detail.attributeName});
          break;
        }
        if (type === 'childList' && watch.options.childList) {
          scheduleMutationDelivery(obs, {type: 'childList', target});
          break;
        }
      }
    }
  }

  class MockMutationObserver {
    constructor(callback) {
      this._callback = callback;
      this._watches = [];
      this._queue = [];
      this._disconnected = false;
      this.disconnectCount = 0;
      mutationObservers.add(this);
    }
    observe(target, options = {}) {
      this._disconnected = false;
      this._watches.push({target, options});
    }
    disconnect() {
      this._disconnected = true;
      this._watches.length = 0;
      this._queue.length = 0;
      this.disconnectCount++;
    }
    takeRecords() {
      return this._queue.splice(0, this._queue.length);
    }
  }

  class MockResizeObserver {
    constructor(callback) {
      this._callback = callback;
      this._targets = new Set();
      this._disconnected = false;
      this.disconnectCount = 0;
      resizeObservers.add(this);
    }
    observe(target) {
      this._disconnected = false;
      this._targets.add(target);
    }
    unobserve(target) {
      this._targets.delete(target);
    }
    disconnect() {
      this._disconnected = true;
      this._targets.clear();
      this.disconnectCount++;
    }
    trigger(entries) {
      if (this._disconnected) return;
      this._callback(entries, this);
    }
  }

  class MockEvent {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.detail = init.detail ?? 0;
      this.defaultPrevented = false;
      this.target = null;
      this.currentTarget = null;
      this._stopped = false;
      this._immediateStopped = false;
      for (const [key, value] of Object.entries(init)) {
        if (!(key in this)) this[key] = value;
      }
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this._stopped = true;
    }
    stopImmediatePropagation() {
      this._stopped = true;
      this._immediateStopped = true;
    }
  }

  class MockEventTarget {
    constructor() {
      this._listeners = new Map();
      this.addEventListenerCalls = [];
    }
    addEventListener(type, listener, options) {
      if (typeof listener !== 'function') return;
      const opts = typeof options === 'boolean' ? {capture: options} : (options || {});
      const capture = Boolean(opts.capture);
      const signal = opts.signal || null;
      this.addEventListenerCalls.push({type, capture, once: Boolean(opts.once)});
      if (signal?.aborted) return;
      let list = this._listeners.get(type);
      if (!list) {
        list = [];
        this._listeners.set(type, list);
      }
      if (list.some(entry => entry.listener === listener && entry.capture === capture)) return;
      const record = {listener, capture, once: Boolean(opts.once), signal, abortHandler: null};
      if (signal && typeof signal.addEventListener === 'function') {
        record.abortHandler = () => this.removeEventListener(type, listener, {capture});
        signal.addEventListener('abort', record.abortHandler, {once: true});
      }
      list.push(record);
    }
    removeEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.findIndex(entry => entry.listener === listener && entry.capture === capture);
      if (idx < 0) return;
      const [removed] = list.splice(idx, 1);
      if (removed.signal && removed.abortHandler) {
        removed.signal.removeEventListener('abort', removed.abortHandler);
      }
      if (!list.length) this._listeners.delete(type);
    }
    listenerCount(type, capture) {
      const list = this._listeners.get(type) || [];
      if (capture === undefined) return list.length;
      return list.filter(entry => entry.capture === Boolean(capture)).length;
    }
    totalListenerCount() {
      let total = 0;
      for (const list of this._listeners.values()) total += list.length;
      return total;
    }
    _invokePhase(event, capturePhase) {
      const list = this._listeners.get(event.type);
      if (!list || !list.length) return;
      event.currentTarget = this;
      for (const entry of [...list]) {
        if (entry.capture !== capturePhase) continue;
        if (entry.once) this.removeEventListener(event.type, entry.listener, {capture: entry.capture});
        entry.listener.call(this, event);
        if (event._immediateStopped) break;
      }
    }
    dispatchEvent(rawEvent) {
      const event = rawEvent instanceof MockEvent ? rawEvent : new MockEvent(rawEvent?.type || 'event', rawEvent);
      event.target = this;
      const path = [];
      let cur = this.parentNode || null;
      while (cur) {
        path.push(cur);
        cur = cur.parentNode || null;
      }
      if (this === doc) path.push(win);
      else if (path[path.length - 1] === doc) path.push(win);
      const ancestors = path.slice().reverse();
      for (const node of ancestors) {
        if (event._stopped) break;
        node._invokePhase(event, true);
      }
      if (!event._stopped) {
        event.currentTarget = this;
        const list = this._listeners.get(event.type);
        if (list) {
          for (const entry of [...list]) {
            if (entry.once) this.removeEventListener(event.type, entry.listener, {capture: entry.capture});
            entry.listener.call(this, event);
            if (event._immediateStopped) break;
          }
        }
      }
      if (event.bubbles) {
        for (const node of path) {
          if (event._stopped) break;
          node._invokePhase(event, false);
        }
      }
      event.currentTarget = null;
      return !event.defaultPrevented;
    }
  }

  class MockAbortSignal extends MockEventTarget {
    constructor() {
      super();
      this.aborted = false;
    }
  }
  class MockAbortController {
    constructor() {
      this.signal = new MockAbortSignal();
    }
    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.dispatchEvent(new MockEvent('abort'));
    }
  }

  function camelToKebab(str) {
    return str.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
  }

  function matchSimpleSelector(el, sel, scopeNode) {
    if (!el || el.nodeType !== 1) return false;
    let rest = sel.trim();
    if (!rest) return false;
    if (rest.startsWith(':scope')) {
      if (el !== scopeNode) return false;
      rest = rest.slice(6);
      if (!rest) return true;
    }
    const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest[0] === '#') {
        const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
        if (!m || el.id !== m[0]) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
        if (!m || !el.classList.contains(m[0])) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest[0] === '[') {
        const end = rest.indexOf(']');
        if (end < 0) return false;
        const inner = rest.slice(1, end);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (!el.hasAttribute(inner.trim())) return false;
        } else {
          const name = inner.slice(0, eq).trim();
          let val = inner.slice(eq + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (el.getAttribute(name) !== val) return false;
        }
        rest = rest.slice(end + 1);
      } else if (rest.startsWith(':disabled')) {
        if (!el.disabled) return false;
        rest = rest.slice(9);
      } else {
        return false;
      }
    }
    return true;
  }

  function splitSelectorTokens(selector) {
    const tokens = [];
    let buf = '';
    let bracket = 0;
    let quote = null;
    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      if (quote) {
        buf += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
      } else if (ch === '[') {
        bracket++;
        buf += ch;
      } else if (ch === ']') {
        bracket--;
        buf += ch;
      } else if (!bracket && ch === '>') {
        if (buf.trim()) tokens.push(buf.trim());
        tokens.push('>');
        buf = '';
      } else if (!bracket && /\s/.test(ch)) {
        if (buf.trim()) {
          tokens.push(buf.trim());
          tokens.push(' ');
          buf = '';
        }
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) tokens.push(buf.trim());
    const cleaned = [];
    for (const tok of tokens) {
      if (tok === ' ' && (cleaned[cleaned.length - 1] === '>' || cleaned[cleaned.length - 1] === ' ')) continue;
      if (tok === '>' && cleaned[cleaned.length - 1] === ' ') cleaned.pop();
      cleaned.push(tok);
    }
    return cleaned;
  }

  function matchesSingleChain(el, chain, scopeNode) {
    const tokens = splitSelectorTokens(chain);
    if (!tokens.length) return false;
    function matchAt(node, idx) {
      if (!node || node.nodeType !== 1) return false;
      if (!matchSimpleSelector(node, tokens[idx], scopeNode)) return false;
      if (idx === 0) return true;
      const combinator = tokens[idx - 1];
      if (combinator === '>') return matchAt(node.parentElement, idx - 2);
      let ancestor = node.parentElement;
      while (ancestor) {
        if (matchAt(ancestor, idx - 2)) return true;
        ancestor = ancestor.parentElement;
      }
      return false;
    }
    return matchAt(el, tokens.length - 1);
  }

  function matchesSelector(el, selector, scopeNode = null) {
    return String(selector)
      .split(',')
      .some(part => part.trim() && matchesSingleChain(el, part.trim(), scopeNode));
  }

  class MockNode extends MockEventTarget {
    constructor(nodeType) {
      super();
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.childNodes;
      const idx = siblings.indexOf(this);
      return idx >= 0 ? siblings[idx + 1] || null : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.childNodes;
      const idx = siblings.indexOf(this);
      return idx > 0 ? siblings[idx - 1] || null : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc || cur === doc.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    _insertSingle(child, refNode) {
      if (child == null) return;
      if (typeof child === 'string' || typeof child === 'number') {
        child = new MockTextNode(String(child));
      }
      if (child.nodeType === 11) {
        for (const item of [...child.childNodes]) {
          this._insertSingle(item, refNode);
        }
        return;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (refNode) {
        const idx = this.childNodes.indexOf(refNode);
        if (idx >= 0) this.childNodes.splice(idx, 0, child);
        else this.childNodes.push(child);
      } else {
        this.childNodes.push(child);
      }
    }
    insertBefore(newNode, refNode) {
      this._insertSingle(newNode, refNode);
      notifyMutations(this, 'childList');
      return newNode;
    }
    appendChild(child) {
      this._insertSingle(child, null);
      notifyMutations(this, 'childList');
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx < 0) return child;
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      notifyMutations(this, 'childList');
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this._insertSingle(n, null);
      notifyMutations(this, 'childList');
    }
    prepend(...nodes) {
      const first = this.childNodes[0] || null;
      for (const n of nodes) this._insertSingle(n, first);
      notifyMutations(this, 'childList');
    }
    replaceChildren(...nodes) {
      for (const old of [...this.childNodes]) old.parentNode = null;
      this.childNodes.length = 0;
      for (const n of nodes) this._insertSingle(n, null);
      notifyMutations(this, 'childList');
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class MockTextNode extends MockNode {
    constructor(data) {
      super(3);
      this.textContent = data;
    }
  }

  class MockDocumentFragment extends MockNode {
    constructor() {
      super(11);
    }
    get children() {
      return this.childNodes.filter(child => child.nodeType === 1);
    }
  }

  class MockClassList {
    constructor(el) {
      this._el = el;
    }
    _tokens() {
      const raw = this._el.getAttribute('class') || '';
      return raw ? raw.trim().split(/\s+/).filter(Boolean) : [];
    }
    _save(tokens) {
      if (tokens.length) this._el.setAttribute('class', tokens.join(' '));
      else this._el.removeAttribute('class');
    }
    contains(cls) {
      return this._tokens().includes(cls);
    }
    add(...names) {
      const tokens = this._tokens();
      let changed = false;
      for (const name of names) {
        if (name && !tokens.includes(name)) {
          tokens.push(name);
          changed = true;
        }
      }
      if (changed) this._save(tokens);
    }
    remove(...names) {
      const tokens = this._tokens().filter(t => !names.includes(t));
      this._save(tokens);
    }
    toggle(name, force) {
      const has = this.contains(name);
      const want = force === undefined ? !has : Boolean(force);
      if (want && !has) this.add(name);
      else if (!want && has) this.remove(name);
      return want;
    }
  }

  class MockStyle {
    constructor() {
      this._props = new Map();
    }
    setProperty(name, value) {
      if (value == null || value === '') this._props.delete(name);
      else this._props.set(name, String(value));
    }
    getPropertyValue(name) {
      return this._props.get(name) || '';
    }
    removeProperty(name) {
      const prev = this._props.get(name) || '';
      this._props.delete(name);
      return prev;
    }
  }

  function createStyleProxy(styleObj) {
    return new Proxy(styleObj, {
      get(target, prop) {
        if (prop in target) {
          const val = target[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        }
        return target.getPropertyValue(camelToKebab(String(prop)));
      },
      set(target, prop, value) {
        target.setProperty(camelToKebab(String(prop)), value);
        return true;
      }
    });
  }

  class MockElement extends MockNode {
    constructor(tagName) {
      super(1);
      this.tagName = String(tagName).toUpperCase();
      this._attrs = new Map();
      this.classList = new MockClassList(this);
      this.style = createStyleProxy(new MockStyle());
      this.scrollTop = 0;
      this.clientTop = 0;
      this.scrollWidth = 0;
      this.scrollCalls = [];
      this.rectCallCount = 0;
      this._mockRect = null;
      this._clientWidthOverride = undefined;
      this._clientHeightOverride = undefined;
      this._offsetWidthOverride = undefined;
      this._offsetHeightOverride = undefined;
      this.dataset = new Proxy({}, {
        get: (_, prop) => {
          if (typeof prop === 'symbol') return undefined;
          const attr = `data-${camelToKebab(prop)}`;
          return this.hasAttribute(attr) ? this.getAttribute(attr) : undefined;
        },
        set: (_, prop, value) => {
          this.setAttribute(`data-${camelToKebab(String(prop))}`, String(value));
          return true;
        },
        deleteProperty: (_, prop) => {
          this.removeAttribute(`data-${camelToKebab(String(prop))}`);
          return true;
        },
        has: (_, prop) => this.hasAttribute(`data-${camelToKebab(String(prop))}`)
      });
    }
    get children() {
      return this.childNodes.filter(child => child.nodeType === 1);
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get lastElementChild() {
      const ch = this.children;
      return ch[ch.length - 1] || null;
    }
    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    setAttribute(name, value) {
      const str = String(value);
      const prev = this._attrs.get(name);
      this._attrs.set(name, str);
      if (prev !== str) notifyMutations(this, 'attributes', {attributeName: name});
    }
    removeAttribute(name) {
      if (!this._attrs.has(name)) return;
      this._attrs.delete(name);
      notifyMutations(this, 'attributes', {attributeName: name});
    }
    get id() {
      return this.getAttribute('id') || '';
    }
    set id(val) {
      this.setAttribute('id', val);
    }
    get className() {
      return this.getAttribute('class') || '';
    }
    set className(val) {
      if (val) this.setAttribute('class', val);
      else this.removeAttribute('class');
    }
    get title() {
      return this.getAttribute('title') || '';
    }
    set title(val) {
      if (val === '' || val == null) this.removeAttribute('title');
      else this.setAttribute('title', val);
    }
    get hidden() {
      return this.hasAttribute('hidden');
    }
    set hidden(val) {
      if (val) this.setAttribute('hidden', '');
      else this.removeAttribute('hidden');
    }
    get htmlFor() {
      return this.getAttribute('for') || '';
    }
    set htmlFor(val) {
      this.setAttribute('for', val);
    }
    get tabIndex() {
      if (this.hasAttribute('tabindex')) {
        const parsed = Number.parseInt(this.getAttribute('tabindex'), 10);
        return Number.isNaN(parsed) ? -1 : parsed;
      }
      return ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(this.tagName) ? 0 : -1;
    }
    set tabIndex(val) {
      this.setAttribute('tabindex', String(val));
    }
    get textContent() {
      let out = '';
      for (const child of this.childNodes) {
        out += child.textContent || '';
      }
      return out;
    }
    set textContent(val) {
      for (const old of [...this.childNodes]) old.parentNode = null;
      this.childNodes.length = 0;
      const str = val == null ? '' : String(val);
      if (str !== '') this.childNodes.push(new MockTextNode(str));
      notifyMutations(this, 'childList');
    }
    _isEffectivelyHidden() {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.hidden) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get offsetWidth() {
      if (!this.isConnected || this._isEffectivelyHidden()) return 0;
      if (this._offsetWidthOverride !== undefined) return this._offsetWidthOverride;
      return 120;
    }
    set offsetWidth(val) {
      this._offsetWidthOverride = val;
    }
    get offsetHeight() {
      if (!this.isConnected || this._isEffectivelyHidden()) return 0;
      if (this._offsetHeightOverride !== undefined) return this._offsetHeightOverride;
      return 40;
    }
    set offsetHeight(val) {
      this._offsetHeightOverride = val;
    }
    get offsetLeft() {
      if (!this.parentElement) return 0;
      return Math.max(0, this.parentElement.children.indexOf(this)) * 80;
    }
    get clientWidth() {
      if (!this.isConnected || this._isEffectivelyHidden()) return 0;
      if (this._clientWidthOverride !== undefined) return this._clientWidthOverride;
      return 320;
    }
    set clientWidth(val) {
      this._clientWidthOverride = val;
    }
    get clientHeight() {
      if (!this.isConnected || this._isEffectivelyHidden()) return 0;
      if (this._clientHeightOverride !== undefined) return this._clientHeightOverride;
      return 400;
    }
    set clientHeight(val) {
      this._clientHeightOverride = val;
    }
    getBoundingClientRect() {
      this.rectCallCount++;
      stats.getBoundingClientRectCalls++;
      if (!this.isConnected || this._isEffectivelyHidden()) {
        return {top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0};
      }
      if (typeof this._mockRect === 'function') return this._mockRect();
      if (this._mockRect) return {...this._mockRect};
      if (this.id === 'content') {
        const h = this.clientHeight;
        return {top: 64, left: 72, width: 1100, height: h, right: 1172, bottom: 64 + h};
      }
      if (this.classList.contains('virtual-track-list')) {
        const contentEl = doc.getElementById('content');
        const scrollTop = Math.max(0, Number(contentEl?.scrollTop) || 0);
        const topSpacerH = Number.parseFloat(this.children[0]?.style?.height) || 0;
        const winCount = this.children[1]?.children?.length || 0;
        const bottomSpacerH = Number.parseFloat(this.children[2]?.style?.height) || 0;
        const height = topSpacerH + winCount * 56 + bottomSpacerH;
        const top = 64 - scrollTop;
        return {top, left: 72, width: 1100, height, right: 1172, bottom: top + height};
      }
      if (this.classList.contains('track-row')) {
        const idx = Number.parseInt(this.dataset.trackIndex, 10);
        const rowH = 56;
        if (Number.isFinite(idx) && this.parentElement?.classList?.contains('virtual-track-window')) {
          const contentEl = doc.getElementById('content');
          const scrollTop = Math.max(0, Number(contentEl?.scrollTop) || 0);
          const top = 64 - scrollTop + idx * rowH;
          return {top, left: 72, width: 1100, height: rowH, right: 1172, bottom: top + rowH};
        }
        const siblingIdx = this.parentElement ? Math.max(0, this.parentElement.children.indexOf(this)) : 0;
        const top = 64 + siblingIdx * rowH;
        return {top, left: 72, width: 1100, height: rowH, right: 1172, bottom: top + rowH};
      }
      if (this.classList.contains('lyric-line') && this.parentElement) {
        const idx = Math.max(0, this.parentElement.children.indexOf(this));
        const top = idx * 48;
        return {top, left: 0, width: 320, height: 40, right: 320, bottom: top + 40};
      }
      return {top: 0, left: 0, width: 320, height: 400, right: 320, bottom: 400};
    }
    scrollTo(options) {
      const top = typeof options === 'object' ? Number(options?.top) : Number(options);
      this.scrollCalls.push(options);
      if (Number.isFinite(top)) this.scrollTop = top;
    }
    animate() {
      return {
        cancel() {},
        finished: Promise.resolve()
      };
    }
    matches(selector) {
      return matchesSelector(this, selector, this);
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, selector, cur)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const child of node.children) {
          if (matchesSelector(child, selector, this)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  class MockHTMLElement extends MockElement {
    get disabled() {
      if (this.hasAttribute('disabled')) return true;
      const fs = this.closest('fieldset');
      return Boolean(fs && fs.hasAttribute('disabled'));
    }
    set disabled(val) {
      if (val) this.setAttribute('disabled', '');
      else this.removeAttribute('disabled');
    }
    get type() {
      return this.getAttribute('type') || (this.tagName === 'BUTTON' ? 'submit' : 'text');
    }
    set type(val) {
      this.setAttribute('type', val);
    }
    _canFocus() {
      if (!this.isConnected || this.disabled || this._isEffectivelyHidden()) return false;
      if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'DIALOG'].includes(this.tagName)) return true;
      return this.hasAttribute('tabindex');
    }
    focus() {
      if (!this._canFocus()) return;
      const prev = doc.activeElement;
      if (prev === this) return;
      if (prev && prev !== doc.body) {
        prev.dispatchEvent(new MockEvent('blur', {bubbles: false}));
        prev.dispatchEvent(new MockEvent('focusout', {bubbles: true}));
      }
      doc.activeElement = this;
      this.dispatchEvent(new MockEvent('focus', {bubbles: false}));
      this.dispatchEvent(new MockEvent('focusin', {bubbles: true}));
    }
    blur() {
      if (doc.activeElement !== this) return;
      doc.activeElement = doc.body;
      this.dispatchEvent(new MockEvent('blur', {bubbles: false}));
      this.dispatchEvent(new MockEvent('focusout', {bubbles: true}));
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new MockEvent('click', {bubbles: true, cancelable: true, detail: 0}));
    }
  }

  class MockCanvas2DContext {
    constructor(canvas, {supportRoundRect = true} = {}) {
      this.canvas = canvas;
      this.fillStyle = '#000000';
      this.filter = 'none';
      this.globalAlpha = 1;
      this.calls = [];
      this.gradients = [];
      this._stateStack = [];
      if (supportRoundRect) {
        this.roundRect = (x, y, w, h, r) => {
          this._record('roundRect', [x, y, w, h, r]);
        };
      }
    }
    _record(op, args = []) {
      this.calls.push({
        op,
        args,
        fillStyle: this.fillStyle,
        filter: this.filter,
        globalAlpha: this.globalAlpha
      });
    }
    save() {
      this._stateStack.push({fillStyle: this.fillStyle, filter: this.filter, globalAlpha: this.globalAlpha});
      this._record('save');
    }
    restore() {
      const prev = this._stateStack.pop();
      if (prev) {
        this.fillStyle = prev.fillStyle;
        this.filter = prev.filter;
        this.globalAlpha = prev.globalAlpha;
      }
      this._record('restore');
    }
    scale(sx, sy) { this._record('scale', [sx, sy]); }
    clearRect(x, y, w, h) { this._record('clearRect', [x, y, w, h]); }
    fillRect(x, y, w, h) { this._record('fillRect', [x, y, w, h]); }
    beginPath() { this._record('beginPath'); }
    closePath() { this._record('closePath'); }
    rect(x, y, w, h) { this._record('rect', [x, y, w, h]); }
    clip() { this._record('clip'); }
    fill() { this._record('fill'); }
    moveTo(x, y) { this._record('moveTo', [x, y]); }
    lineTo(x, y) { this._record('lineTo', [x, y]); }
    arcTo(x1, y1, x2, y2, r) { this._record('arcTo', [x1, y1, x2, y2, r]); }
    drawImage(...args) { this._record('drawImage', args); }
    createLinearGradient(x0, y0, x1, y1) {
      const grad = {
        x0, y0, x1, y1,
        stops: [],
        addColorStop(offset, color) {
          this.stops.push({offset, color});
        }
      };
      this.gradients.push(grad);
      this._record('createLinearGradient', [x0, y0, x1, y1]);
      return grad;
    }
  }

  class MockCanvasElement extends MockHTMLElement {
    constructor() {
      super('CANVAS');
      this.width = 300;
      this.height = 150;
      this._ctx2d = null;
      this._nullContext = Boolean(domOptions.nullCanvasContext);
    }
    getContext(type) {
      if (type !== '2d') return null;
      if (this._nullContext || doc._nullCanvasContext) return null;
      if (!this._ctx2d) {
        this._ctx2d = new MockCanvas2DContext(this, {
          supportRoundRect: domOptions.supportRoundRect !== false
        });
      }
      return this._ctx2d;
    }
  }

  class MockInputElement extends MockHTMLElement {
    constructor() {
      super('INPUT');
      this._value = undefined;
      this._checked = undefined;
    }
    get value() {
      return this._value !== undefined ? this._value : (this.getAttribute('value') ?? '');
    }
    set value(v) {
      this._value = String(v ?? '');
    }
    get checked() {
      return this._checked !== undefined ? this._checked : this.hasAttribute('checked');
    }
    set checked(v) {
      this._checked = Boolean(v);
    }
    get min() { return this.getAttribute('min') || ''; }
    set min(v) { this.setAttribute('min', v); }
    get max() { return this.getAttribute('max') || ''; }
    set max(v) { this.setAttribute('max', v); }
    get step() { return this.getAttribute('step') || ''; }
    set step(v) { this.setAttribute('step', v); }
    get maxLength() { return Number(this.getAttribute('maxlength')) || -1; }
    set maxLength(v) { this.setAttribute('maxlength', v); }
    get placeholder() { return this.getAttribute('placeholder') || ''; }
    set placeholder(v) { this.setAttribute('placeholder', v); }
    select() {}
  }

  class MockOptionElement extends MockHTMLElement {
    constructor() {
      super('OPTION');
      this._selected = undefined;
    }
    get value() {
      return this.hasAttribute('value') ? this.getAttribute('value') : this.textContent;
    }
    set value(v) {
      this.setAttribute('value', v);
    }
    get selected() {
      return this._selected !== undefined ? this._selected : this.hasAttribute('selected');
    }
    set selected(v) {
      this._selected = Boolean(v);
    }
  }

  class MockSelectElement extends MockHTMLElement {
    constructor() {
      super('SELECT');
    }
    get options() {
      return this.querySelectorAll('option');
    }
    get value() {
      const opts = this.options;
      if (!opts.length) return '';
      const explicit = opts.find(opt => opt.selected);
      if (explicit) return explicit.value;
      const firstEnabled = opts.find(opt => !opt.disabled) || opts[0];
      return firstEnabled ? firstEnabled.value : '';
    }
    set value(v) {
      const target = String(v);
      const opts = this.options;
      let matched = false;
      for (const opt of opts) {
        if (!matched && opt.value === target) {
          opt.selected = true;
          matched = true;
        } else {
          opt.selected = false;
        }
      }
    }
  }

  class MockDialogElement extends MockHTMLElement {
    constructor() {
      super('DIALOG');
      this.open = false;
    }
    showModal() {
      this.open = true;
    }
    close() {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent(new MockEvent('close', {bubbles: false}));
    }
  }

  class MockImgElement extends MockHTMLElement {
    constructor() {
      super('IMG');
      this._src = '';
      this.complete = false;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.alt = '';
      this.loading = '';
      this.decoding = '';
      this.removeAttributeCalls = [];
      doc.createdImages.push(this);
    }
    get src() {
      return this._src;
    }
    set src(url) {
      this._src = String(url || '');
      if (this._src) this._attrs.set('src', this._src);
      else this._attrs.delete('src');
      if (!this._src) {
        this.complete = false;
        this.naturalWidth = 0;
        this.naturalHeight = 0;
        return;
      }
      if (doc._syncCompleteUrls.has(this._src)) {
        this.complete = true;
        this.naturalWidth = 200;
        this.naturalHeight = 200;
        return;
      }
      this.complete = false;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      const expected = this._src;
      const trigger = () => {
        if (this._src !== expected) return;
        if (doc._failingImageUrls.has(expected)) {
          this.complete = true;
          this.naturalWidth = 0;
          this.naturalHeight = 0;
          this.dispatchEvent(new MockEvent('error'));
          return;
        }
        this.complete = true;
        this.naturalWidth = 200;
        this.naturalHeight = 200;
        this.dispatchEvent(new MockEvent('load'));
      };
      if (doc._holdImages) doc._pendingImages.push(trigger);
      else queueMicrotask(trigger);
    }
    removeAttribute(name) {
      this.removeAttributeCalls.push(name);
      if (name === 'src') {
        this._src = '';
        this.complete = false;
        this.naturalWidth = 0;
        this.naturalHeight = 0;
      }
      super.removeAttribute(name);
    }
    decode() {
      return Promise.resolve();
    }
  }

  class MockSVGElement extends MockElement {}

  function createElementByTag(tagName) {
    const upper = String(tagName).toUpperCase();
    if (upper === 'INPUT') return new MockInputElement();
    if (upper === 'SELECT') return new MockSelectElement();
    if (upper === 'OPTION') return new MockOptionElement();
    if (upper === 'DIALOG') return new MockDialogElement();
    if (upper === 'IMG') return new MockImgElement();
    if (upper === 'CANVAS') return new MockCanvasElement();
    return new MockHTMLElement(upper);
  }

  class MockDocument extends MockNode {
    constructor() {
      super(9);
      this.hidden = false;
      this.documentElement = new MockElement('HTML');
      this.documentElement.parentNode = this;
      this.head = new MockElement('HEAD');
      this.body = new MockElement('BODY');
      this.documentElement.append(this.head, this.body);
      this.childNodes.push(this.documentElement);
      this.activeElement = this.body;
      this._holdImages = false;
      this._pendingImages = [];
      this._failingImageUrls = new Set();
      this._syncCompleteUrls = new Set();
      this._nullCanvasContext = false;
      this.createdImages = [];
    }
    createElement(tag) {
      return createElementByTag(tag);
    }
    createElementNS(ns, tag) {
      if (String(ns).includes('svg')) return new MockSVGElement(tag);
      return createElementByTag(tag);
    }
    createDocumentFragment() {
      return new MockDocumentFragment();
    }
    getElementById(id) {
      if (!id) return null;
      const target = String(id);
      const walk = node => {
        for (const child of node.children) {
          if (child.id === target) return child;
          const nested = walk(child);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this.documentElement);
    }
    querySelectorAll(selector) {
      return this.documentElement.querySelectorAll(selector);
    }
    querySelector(selector) {
      return this.documentElement.querySelector(selector);
    }
    flushImages() {
      const jobs = this._pendingImages.splice(0, this._pendingImages.length);
      for (const fn of jobs) fn();
    }
  }

  const doc = new MockDocument();

  const VOID_TAGS = new Set(['meta', 'link', 'input', 'img', 'br', 'hr']);
  const bodyStart = HTML_SOURCE.indexOf('<body>');
  const bodyEnd = HTML_SOURCE.lastIndexOf('</body>');
  const bodyInner = HTML_SOURCE.slice(bodyStart + 6, bodyEnd);
  const stack = [doc.body];
  let cursor = 0;
  while (cursor < bodyInner.length) {
    const lt = bodyInner.indexOf('<', cursor);
    if (lt < 0) {
      const txt = bodyInner.slice(cursor);
      if (txt.trim()) stack[stack.length - 1].append(new MockTextNode(txt));
      break;
    }
    if (lt > cursor) {
      const txt = bodyInner.slice(cursor, lt);
      if (txt.trim()) stack[stack.length - 1].append(new MockTextNode(txt));
    }
    const gt = bodyInner.indexOf('>', lt);
    if (gt < 0) break;
    const rawTag = bodyInner.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (!rawTag || rawTag.startsWith('!')) continue;
    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().toUpperCase();
      while (stack.length > 1) {
        const top = stack.pop();
        if (top.tagName === closeName) break;
      }
      continue;
    }
    const selfClosing = rawTag.endsWith('/');
    const tagContent = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = tagContent.search(/\s/);
    const tagName = (spaceIdx < 0 ? tagContent : tagContent.slice(0, spaceIdx)).toLowerCase();
    const attrStr = spaceIdx < 0 ? '' : tagContent.slice(spaceIdx + 1);
    const inSvg = stack.some(el => el.tagName === 'SVG') || tagName === 'svg';
    const el = inSvg ? doc.createElementNS('http://www.w3.org/2000/svg', tagName) : doc.createElement(tagName);
    const attrRegex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = attrRegex.exec(attrStr)) !== null) {
      const attrName = m[1];
      const attrVal = m[2] ?? m[3] ?? m[4] ?? '';
      el.setAttribute(attrName, attrVal);
    }
    stack[stack.length - 1].appendChild(el);
    if (!selfClosing && !VOID_TAGS.has(tagName)) stack.push(el);
  }
  doc.body.scrollWidth = 1280;
  doc.documentElement.scrollWidth = 1280;

  const mediaQueryListeners = new Set();
  const reducedMotionMedia = {
    matches: false,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener(type, fn) { if (type === 'change') mediaQueryListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'change') mediaQueryListeners.delete(fn); }
  };

  class MockWindow extends MockEventTarget {
    constructor() {
      super();
      this.document = doc;
      this.innerWidth = 1280;
      this.innerHeight = 800;
      this.devicePixelRatio = 1;
      this.matchMedia = query => query.includes('prefers-reduced-motion') ? reducedMotionMedia : {matches: false, addEventListener() {}, removeEventListener() {}};
      this.getComputedStyle = el => {
        stats.getComputedStyleCalls++;
        return {
          opacity: el?.style?.opacity || '',
          transform: 'none',
          display: el?.hidden ? 'none' : 'block',
          gridTemplateColumns: ''
        };
      };
      this.requestAnimationFrame = clock.requestAnimationFrame;
      this.cancelAnimationFrame = clock.cancelAnimationFrame;
      this.performance = {now: () => clock.now()};
    }
  }
  const win = new MockWindow();
  win.window = win;
  win.self = win;
  win.globalThis = win;

  return {
    win,
    doc,
    stats,
    Event: MockEvent,
    Element: MockElement,
    HTMLElement: MockHTMLElement,
    AbortController: MockAbortController,
    MutationObserver: MockMutationObserver,
    ResizeObserver: MockResizeObserver,
    mutationObservers,
    resizeObservers,
    activeMutationObservers: () => [...mutationObservers].filter(o => !o._disconnected),
    activeResizeObservers: () => [...resizeObservers].filter(o => !o._disconnected),
    observersForTarget: target => [...resizeObservers].filter(o => !o._disconnected && o._targets.has(target))
  };
}

function makeSpectrumFrame({trackId = 't1', generation = 1, sequence = 1, dbfs = -30} = {}) {
  return {
    available: true,
    status: 'running',
    source: 'local',
    trackId,
    generation,
    schemaVersion: 1,
    units: 'dBFS',
    floorDbfs: -100,
    ceilingDbfs: 0,
    calibration: 'rms-full-scale-1',
    fftSize: 4096,
    window: 'hann-periodic',
    analyzedSampleRate: 48000,
    channels: 2,
    streamId: 'f'.repeat(64),
    sequence,
    ageMs: 4,
    bands: Array.from({length: 48}, (_, i) => ({
      lowHz: 20 + i * 200,
      highHz: 20 + (i + 1) * 200,
      dbfs,
      hasBins: true
    }))
  };
}

async function createHarness(t, options = {}) {
  const clock = createClock();
  const dom = createDomEnvironment(clock, options.domOptions);
  const {win, doc} = dom;

  if (options.contentClientHeight !== undefined) {
    doc.getElementById('content').clientHeight = options.contentClientHeight;
  }
  if (options.waveSeekRect) {
    doc.getElementById('waveSeek')._mockRect = options.waveSeekRect;
  }
  if (options.seekRect) {
    doc.getElementById('seek')._mockRect = options.seekRect;
  }
  if (options.devicePixelRatio !== undefined) {
    win.devicePixelRatio = options.devicePixelRatio;
  }

  const storage = new Map();
  const ipcCalls = [];
  const ipcHandlers = new Map();
  const bridgeListeners = new Map();
  let featurePlayerReads = 0;

  const mockTracks = options.tracks || [
    {id: 't1', title: 'Track One', artist: 'Artist One', album: 'Album One', duration: 180, valid: true, supported: true},
    {id: 't2', title: 'Track Two', artist: 'Artist Two', album: 'Album Two', duration: 200, valid: true, supported: true}
  ];
  const mockPlaylists = options.playlists || [];

  const mockPlayer = {
    available: true,
    source: 'local',
    state: 'playing',
    position: 30,
    duration: 180,
    volume: 0.7,
    currentTrackId: mockTracks[0]?.id || 't1',
    currentTrack: mockTracks[0] || null,
    playbackOccurrence: 'a'.repeat(64),
    generation: 1,
    revision: 1,
    playbackOrders: [
      {id: 0, name: '顺序播放'},
      {id: 2, name: '随机播放'}
    ],
    playbackOrder: {id: 0, name: '顺序播放'},
    ...(options.player || {})
  };

  const mockSources = {
    local: {available: true, backendReachable: true, capabilities: {playback: true}},
    ...(options.sources || {})
  };

  ipcHandlers.set('app:bootstrap', () => ({
    library: {
      tracks: mockTracks,
      playlists: mockPlaylists,
      folders: [],
      revision: options.libraryRevision ?? 1,
      eventCursors: {
        library: {streamId: 'lib-1', sequence: 1},
        metadata: {streamId: 'meta-1', sequence: 1}
      }
    },
    sources: mockSources,
    capabilities: {
      externalLyrics: true,
      persistUIState: true,
      exportDiagnostics: true,
      spectrum: false,
      ...(options.capabilities || {})
    },
    settings: {
      appearance: {accentColor: '#A8B9FF', accentMode: 'color', reducedMotion: false, localView: options.initialView || 'library'},
      lyrics: {showOriginal: true, showTranslation: true, fontSize: 30, translationSize: 18, lineHeight: 1.75},
      ...(options.settings || {})
    },
    player: {...mockPlayer},
    selectedSource: options.selectedSource || 'local'
  }));
  ipcHandlers.set('library:list', () => ipcHandlers.get('app:bootstrap')().library);
  ipcHandlers.set('player:toggle', () => {
    mockPlayer.state = mockPlayer.state === 'playing' ? 'paused' : 'playing';
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:seek', payload => {
    mockPlayer.position = payload.position;
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:play', payload => {
    mockPlayer.source = payload.source || 'local';
    if (payload.trackId) {
      mockPlayer.currentTrackId = payload.trackId;
      mockPlayer.currentTrack = mockTracks.find(item => item.id === payload.trackId) || mockPlayer.currentTrack;
    }
    mockPlayer.state = 'playing';
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:context', () => ({status: 'unknown', source: mockPlayer.source}));
  ipcHandlers.set('lyrics:resolve', payload => ({
    trackId: payload.trackId,
    status: 'ready',
    kind: 'line',
    offsetMs: 0,
    lines: [
      {startMs: 0, endMs: 5000, text: 'Line 0'},
      {startMs: 5000, endMs: 10000, text: 'Line 1'},
      {startMs: 10000, endMs: 15000, text: 'Line 2'}
    ]
  }));
  ipcHandlers.set('audio:outputs', () => ({outputs: [], selected: null}));
  ipcHandlers.set('audio:details', () => ({backendReachable: true}));
  ipcHandlers.set('app:restoreInfo', () => ({}));
  ipcHandlers.set('desktop:status', () => ({
    available: true,
    readOnly: false,
    preferences: {preventSleep: true, systemMediaControls: true, globalShortcutsEnabled: false},
    sleepTimer: {status: 'idle', remainingSeconds: 0},
    power: {status: 'idle'},
    media: {status: 'idle'},
    shortcuts: {registrations: []}
  }));
  ipcHandlers.set('settings:update', payload => payload?.patch || {});

  if (options.ipcOverrides) {
    for (const [channel, handler] of Object.entries(options.ipcOverrides)) {
      ipcHandlers.set(channel, handler);
    }
  }

  const still = {
    async invoke(channel, payload = {}) {
      ipcCalls.push({channel, payload: plain(payload)});
      const handler = ipcHandlers.get(channel);
      return handler ? handler(payload) : null;
    },
    on(channel, handler) {
      if (!bridgeListeners.has(channel)) bridgeListeners.set(channel, new Set());
      const set = bridgeListeners.get(channel);
      set.add(handler);
      return () => set.delete(handler);
    }
  };

  Object.assign(win, {
    Event: dom.Event,
    CustomEvent: dom.Event,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    AbortController: dom.AbortController,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    CSS: {escape: s => String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&')},
    navigator: {clipboard: {writeText: async () => {}}},
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, val) => storage.set(key, String(val)),
      removeItem: key => storage.delete(key),
      clear: () => storage.clear()
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Intl,
    URL,
    console,
    still,
    __clockNow: () => clock.now()
  });

  const context = vm.createContext(win);
  vm.runInContext(`Date.now = () => __clockNow(); window.Date = Date;`, context);

  for (const file of SCRIPT_FILES) {
    vm.runInContext(SCRIPTS[file], context, {filename: path.join(RENDERER_DIR, file)});
  }

  if (options.trackFeaturePlayerReads) {
    const featMod = win.StillModules.find(m => m.name === 'features');
    const origCreate = featMod.create;
    featMod.create = deps => {
      const stateProxy = new Proxy(deps.app.state, {
        get(target, prop, receiver) {
          if (prop === 'player') featurePlayerReads++;
          return Reflect.get(target, prop, receiver);
        }
      });
      const appProxy = Object.freeze({...deps.app, state: stateProxy});
      return origCreate({...deps, app: appProxy});
    };
  }

  if (options.autoBoot !== false) {
    doc.dispatchEvent(new dom.Event('DOMContentLoaded'));
    await flushMicrotasks();
  }

  t.after(() => {
    try { win.StillRuntime?.dispose?.(); } catch {}
    clock.dispose();
  });

  function dispatchKey(target, init) {
    const ev = new dom.Event('keydown', {bubbles: true, cancelable: true, ...init});
    target.dispatchEvent(ev);
    return ev;
  }

  function pointerClick(el, {detail = 1, pointerDown = true} = {}) {
    if (pointerDown) {
      el.dispatchEvent(new dom.Event('pointerdown', {bubbles: true, cancelable: true}));
    }
    el.focus();
    const ev = new dom.Event('click', {bubbles: true, cancelable: true, detail});
    el.dispatchEvent(ev);
    return ev;
  }

  function keyboardClick(el) {
    el.focus();
    const ev = new dom.Event('click', {bubbles: true, cancelable: true, detail: 0});
    el.dispatchEvent(ev);
    return ev;
  }

  return {
    clock,
    dom,
    win,
    doc,
    context,
    mockPlayer,
    mockSources,
    ipcCalls,
    ipcHandlers,
    dispatchKey,
    pointerClick,
    keyboardClick,
    emitBridge(channel, data) {
      for (const handler of [...(bridgeListeners.get(channel) || [])]) handler(data);
    },
    resetFeaturePlayerReads() { featurePlayerReads = 0; },
    featurePlayerReads() { return featurePlayerReads; },
    $: id => doc.getElementById(id),
    app: () => win.StillApp,
    glass: () => win.StillGlass,
    features: () => win.StillFeatures,
    timeline: () => win.StillTimeline,
    runtime: () => win.StillRuntime
  };
}

// ============================================================================
// 1. P2 Focus Fixes (app.js, features.js)
// ============================================================================

test('1.1: local .track-play aborted drag + keydown (Enter/Space) + keyboard click (detail: 0) preserves focus', async t => {
  const h = await createHarness(t);

  // Local .track-play
  const localPlays = h.$('viewContent').querySelectorAll('.track-play');
  assert.equal(localPlays.length, 2);

  // Aborted drag (pointerdown, drag off without click/blur) -> Enter -> keyboard click (detail: 0)
  localPlays[0].focus();
  localPlays[0].dispatchEvent(new h.dom.Event('pointerdown', {bubbles: true, cancelable: true}));
  assert.equal(h.doc.activeElement, localPlays[0]);
  h.dispatchKey(localPlays[0], {key: 'Enter', code: 'Enter'});
  h.ipcCalls.length = 0;
  h.keyboardClick(localPlays[0]);
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play' && c.payload.trackId === 't1'), true);
  assert.equal(h.doc.activeElement, localPlays[0]);

  // Aborted drag -> Space -> keyboard click (detail: 0)
  localPlays[1].focus();
  localPlays[1].dispatchEvent(new h.dom.Event('pointerdown', {bubbles: true, cancelable: true}));
  h.dispatchKey(localPlays[1], {key: ' ', code: 'Space'});
  h.ipcCalls.length = 0;
  h.keyboardClick(localPlays[1]);
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play' && c.payload.trackId === 't2'), true);
  assert.equal(h.doc.activeElement, localPlays[1]);

  // Normal pointer click still releases focus to #content
  h.pointerClick(localPlays[0], {detail: 1, pointerDown: true});
  await flushMicrotasks();
  assert.equal(h.doc.activeElement, h.$('content'));
});

test('1.2: .lyric-line pointer click moves focus to #immersive for Space toggle while keyboard activation & aborted-drag + keydown preserve focus', async t => {
  const h = await createHarness(t, {player: {position: 1, duration: 180}});
  h.features().enterImmersive();
  await flushMicrotasks();

  const lines = h.$('lyricsBody').querySelectorAll('.lyric-line');
  assert.equal(lines.length, 3);

  // Pointer click moves focus to #immersive so Space toggles playback
  h.ipcCalls.length = 0;
  h.pointerClick(lines[1], {detail: 1, pointerDown: true});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:seek' && c.payload.position === 5), true);
  assert.equal(h.doc.activeElement, h.$('immersive'));

  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.activeElement, {code: 'Space', key: ' '});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:toggle'), true);

  // Keyboard activation (detail: 0, no pointerdown) preserves focus on .lyric-line
  h.ipcCalls.length = 0;
  h.keyboardClick(lines[2]);
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:seek' && c.payload.position === 10), true);
  assert.equal(h.doc.activeElement, lines[2]);

  // Aborted drag + keydown (Enter) + detail: 0 click preserves focus on .lyric-line
  lines[0].focus();
  lines[0].dispatchEvent(new h.dom.Event('pointerdown', {bubbles: true, cancelable: true}));
  h.dispatchKey(lines[0], {key: 'Enter', code: 'Enter'});
  h.keyboardClick(lines[0]);
  await flushMicrotasks();
  assert.equal(h.doc.activeElement, lines[0]);

  // Aborted drag + keydown (Space) + detail: 0 click preserves focus on .lyric-line
  lines[2].focus();
  lines[2].dispatchEvent(new h.dom.Event('pointerdown', {bubbles: true, cancelable: true}));
  h.dispatchKey(lines[2], {key: ' ', code: 'Space'});
  h.keyboardClick(lines[2]);
  await flushMicrotasks();
  assert.equal(h.doc.activeElement, lines[2]);
});

// ============================================================================
// 2. HiDPI <canvas> Spectrum Renderer (glass.js, app.js, room.css)
// ============================================================================

test('2.1: #waveSeek mounts single HiDPI <canvas class="spectrum-canvas"> with zero .spectrum-bar spans, ResizeObserver sizing, DPR clamping, and 8-key diagnosticsLayout', async t => {
  let seq = 1;
  const h = await createHarness(t, {
    capabilities: {spectrum: true},
    devicePixelRatio: 2,
    waveSeekRect: {top: 700, left: 300, width: 300, height: 48, right: 600, bottom: 748},
    ipcOverrides: {
      'player:spectrum': () => makeSpectrumFrame({sequence: seq++})
    }
  });

  const waveSeek = h.$('waveSeek');
  assert.ok(waveSeek);
  assert.ok(h.$('footerWave'));
  assert.ok(h.$('footerWavePlayed'));
  assert.ok(h.$('seek'));
  assert.ok(h.$('seekReadout'));
  assert.equal(h.$('footerWave').querySelectorAll('.spectrum-bar').length, 0);
  assert.equal(h.$('footerWavePlayed').querySelectorAll('.spectrum-bar').length, 0);

  await h.clock.tickAsync(32);

  const canvases = waveSeek.querySelectorAll('canvas.spectrum-canvas');
  assert.equal(canvases.length, 1);
  const canvas = canvases[0];
  assert.equal(canvas.getAttribute('aria-hidden'), 'true');
  assert.equal(canvas.classList.contains('spectrum-empty'), false);
  assert.equal(h.$('footerWave').querySelectorAll('.spectrum-bar').length, 0);
  assert.equal(h.$('footerWavePlayed').querySelectorAll('.spectrum-bar').length, 0);
  assert.equal(canvas.width, 600);
  assert.equal(canvas.height, 96);

  const ctx = canvas.getContext('2d');
  assert.equal(ctx.calls.some(c => c.op === 'scale' && c.args[0] === 2 && c.args[1] === 2), true);

  // ResizeObserver contentRect fallback when getBoundingClientRect returns 0x0
  const observers = h.dom.observersForTarget(waveSeek);
  assert.equal(observers.length, 1);
  waveSeek._mockRect = {top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0};
  waveSeek.clientWidth = 0;
  waveSeek.clientHeight = 0;
  waveSeek.offsetWidth = 0;
  waveSeek.offsetHeight = 0;
  observers[0].trigger([{target: waveSeek, contentRect: {width: 240, height: 40}}]);
  assert.equal(canvas.width, 480);
  assert.equal(canvas.height, 80);

  // Clamped DPR bounds: dpr = 6 -> clamped to 4; dpr = 0.5 -> clamped to 1
  waveSeek._mockRect = {top: 700, left: 300, width: 250, height: 44, right: 550, bottom: 744};
  h.win.devicePixelRatio = 6;
  observers[0].trigger([{target: waveSeek, contentRect: {width: 250, height: 44}}]);
  assert.equal(canvas.width, 1000);
  assert.equal(canvas.height, 176);

  h.win.devicePixelRatio = 0.5;
  observers[0].trigger([{target: waveSeek, contentRect: {width: 250, height: 44}}]);
  assert.equal(canvas.width, 250);
  assert.equal(canvas.height, 44);
  assert.equal(waveSeek.querySelectorAll('canvas.spectrum-canvas').length, 1);

  const diag = h.glass().diagnosticsLayout();
  assert.deepEqual(Object.keys(diag).sort(), [
    'accentColor',
    'appReducedMotion',
    'devicePixelRatio',
    'effectiveReducedMotion',
    'height',
    'horizontalOverflow',
    'systemReducedMotion',
    'width'
  ]);
});

test('2.2: paintSpectrum() and paintRange($("seek")) -> seekProgressChanged() draw clipped fills with cached accent and ZERO getComputedStyle calls', async t => {
  let seq = 1;
  const h = await createHarness(t, {
    capabilities: {spectrum: true},
    devicePixelRatio: 2,
    waveSeekRect: {top: 700, left: 300, width: 320, height: 48, right: 620, bottom: 748},
    ipcOverrides: {
      'player:spectrum': () => makeSpectrumFrame({sequence: seq++, dbfs: -25})
    }
  });

  await h.clock.tickAsync(32);
  const canvas = h.$('waveSeek').querySelector('canvas.spectrum-canvas');
  assert.ok(canvas);
  const ctx = canvas.getContext('2d');

  // Update accent via settingsChanged -> paintAccent() caches accent colors and invalidates gradient cache
  h.app().applySettings({
    appearance: {accentColor: '#83D7E8', accentMode: 'color', reducedMotion: false},
    lyrics: {showOriginal: true, showTranslation: true, fontSize: 30, translationSize: 18, lineHeight: 1.75}
  });

  // Measure getComputedStyle calls strictly during paintSpectrum & seekProgressChanged
  h.dom.stats.getComputedStyleCalls = 0;
  ctx.calls.length = 0;

  // Trigger paintRange($('seek')) -> glass.seekProgressChanged(0.5)
  h.$('seek').value = '90';
  h.app().paintRange(h.$('seek'));
  assert.equal(h.dom.stats.getComputedStyleCalls, 0);

  const clipCalls = ctx.calls.filter(c => c.op === 'clip');
  const fillCalls = ctx.calls.filter(c => c.op === 'fill');
  const roundRectCalls = ctx.calls.filter(c => c.op === 'roundRect');
  assert.equal(clipCalls.length, 2);
  assert.equal(fillCalls.length, 2);
  assert.equal(roundRectCalls.length, 96);
  assert.notEqual(fillCalls[0].fillStyle, fillCalls[1].fillStyle);
  assert.equal(fillCalls[0].fillStyle.stops.some(s => s.color === '#83D7E8'), true);

  // Tick next spectrum paintSpectrum() frame -> still 0 getComputedStyle calls
  ctx.calls.length = 0;
  await h.clock.tickAsync(16);
  assert.equal(h.dom.stats.getComputedStyleCalls, 0);
  assert.equal(ctx.calls.some(c => c.op === 'clearRect'), true);
  assert.equal(ctx.calls.filter(c => c.op === 'fill').length, 2);

  // Edge fractions 0 and 1 draw single unclipped pass
  ctx.calls.length = 0;
  h.glass().seekProgressChanged(0);
  assert.equal(ctx.calls.filter(c => c.op === 'clip').length, 0);
  assert.equal(ctx.calls.filter(c => c.op === 'fill').length, 1);

  ctx.calls.length = 0;
  h.glass().seekProgressChanged(1);
  assert.equal(ctx.calls.filter(c => c.op === 'clip').length, 0);
  assert.equal(ctx.calls.filter(c => c.op === 'fill').length, 1);
  assert.equal(h.dom.stats.getComputedStyleCalls, 0);
});

test('2.3: manual rounded-rect fallback when ctx.roundRect is undefined, null 2D context safety, and glass.dispose() cleanup', async t => {
  // 1. Manual rounded-rect fallback
  let seq1 = 1;
  const hFallback = await createHarness(t, {
    capabilities: {spectrum: true},
    domOptions: {supportRoundRect: false},
    waveSeekRect: {top: 700, left: 300, width: 320, height: 48, right: 620, bottom: 748},
    ipcOverrides: {'player:spectrum': () => makeSpectrumFrame({sequence: seq1++})}
  });
  await hFallback.clock.tickAsync(32);
  const canvasFb = hFallback.$('waveSeek').querySelector('canvas.spectrum-canvas');
  const ctxFb = canvasFb.getContext('2d');
  assert.equal(ctxFb.roundRect, undefined);
  assert.equal(ctxFb.calls.some(c => c.op === 'roundRect'), false);
  assert.ok(ctxFb.calls.filter(c => c.op === 'arcTo').length >= 48 * 4);
  assert.ok(ctxFb.calls.filter(c => c.op === 'moveTo').length >= 48);
  assert.ok(ctxFb.calls.filter(c => c.op === 'closePath').length >= 48);
  assert.ok(ctxFb.calls.some(c => c.op === 'fill'));

  // 2. Null getContext('2d') does not throw
  let seq2 = 1;
  const hNull = await createHarness(t, {
    capabilities: {spectrum: true},
    domOptions: {nullCanvasContext: true},
    waveSeekRect: {top: 700, left: 300, width: 320, height: 48, right: 620, bottom: 748},
    ipcOverrides: {'player:spectrum': () => makeSpectrumFrame({sequence: seq2++})}
  });
  await hNull.clock.tickAsync(32);
  const nullCanvas = hNull.$('waveSeek').querySelector('canvas.spectrum-canvas');
  assert.ok(nullCanvas);
  assert.equal(nullCanvas.getContext('2d'), null);
  assert.doesNotThrow(() => {
    hNull.glass().seekProgressChanged(0.4);
    hNull.glass().updateLayout();
    hNull.glass().dispose();
  });

  // 3. glass.dispose() disconnects spectrum ResizeObserver and removes canvas
  const waveSeek = hFallback.$('waveSeek');
  const observers = hFallback.dom.observersForTarget(waveSeek);
  assert.equal(observers.length, 1);
  const spectrumObs = observers[0];
  ctxFb.calls.length = 0;

  hFallback.glass().dispose();
  assert.equal(spectrumObs._disconnected, true);
  assert.equal(spectrumObs.disconnectCount, 1);
  assert.equal(waveSeek.querySelector('canvas.spectrum-canvas'), null);
  assert.equal(ctxFb.calls.some(c => c.op === 'clearRect'), true);
});

// ============================================================================
// 3. Pre-blurred Backdrop, Hidden backdrop-filter, WebP Asset
// ============================================================================

test('3.1: backdrop() pre-blurs onto 160x160 canvas, clears temp img.src, cleans up on exit, and falls back to <img> when 2D ctx is null', async t => {
  const coverUrl = `still-cover://art/${'c'.repeat(64)}.jpg`;
  const tracks = [{id: 't1', title: 'T1', artist: 'A1', album: 'Alb', duration: 180, coverLargeUrl: coverUrl, valid: true, supported: true}];

  // 1. Canvas 2D available -> pre-blurred 160x160 canvas
  const h = await createHarness(t, {tracks});
  h.doc.createdImages.length = 0;

  h.features().enterImmersive();
  await flushMicrotasks();

  const layers = [h.$('coverBackdropA'), h.$('coverBackdropB'), h.$('coverBackdropC')];
  const mountedCanvas = layers.map(l => l.querySelector('canvas.backdrop-image.backdrop-preblurred')).find(Boolean);
  assert.ok(mountedCanvas, 'Expected mounted preblurred backdrop canvas');
  assert.equal(mountedCanvas.width, 160);
  assert.equal(mountedCanvas.height, 160);
  assert.equal(mountedCanvas.getAttribute('aria-hidden'), 'true');
  assert.equal(layers.some(l => l.querySelector('img.backdrop-image')), false);

  const ctx = mountedCanvas.getContext('2d');
  const fillCall = ctx.calls.find(c => c.op === 'fillRect');
  assert.ok(fillCall);
  assert.deepEqual(fillCall.args, [0, 0, 160, 160]);
  assert.equal(fillCall.fillStyle, '#0e1015');

  const drawCall = ctx.calls.find(c => c.op === 'drawImage');
  assert.ok(drawCall);
  assert.equal(drawCall.filter, 'blur(12px)');
  assert.equal(ctx.filter, 'none');

  // Temp <img> had its src cleared via removeAttribute('src')
  const backdropImgs = h.doc.createdImages.filter(img => img.classList.contains('backdrop-image'));
  assert.ok(backdropImgs.length >= 1);
  for (const tempImg of backdropImgs) {
    assert.equal(tempImg.src, '');
    assert.equal(tempImg.hasAttribute('src'), false);
    assert.equal(tempImg.removeAttributeCalls.includes('src'), true);
  }

  // Exiting immersive clears all layers
  h.features().leaveImmersive();
  await flushMicrotasks();
  assert.equal(h.doc.body.classList.contains('has-cover-backdrop'), false);
  for (const layer of layers) {
    assert.equal(layer.childNodes.length, 0);
  }

  // 2. Null 2D context -> falls back cleanly to <img class="backdrop-image">
  const hNull = await createHarness(t, {tracks, domOptions: {nullCanvasContext: true}});
  hNull.features().enterImmersive();
  await flushMicrotasks();

  const nullLayers = [hNull.$('coverBackdropA'), hNull.$('coverBackdropB'), hNull.$('coverBackdropC')];
  const fallbackImg = nullLayers.map(l => l.querySelector('img.backdrop-image')).find(Boolean);
  assert.ok(fallbackImg);
  assert.equal(fallbackImg.src, coverUrl);
  assert.equal(nullLayers.some(l => l.querySelector('canvas')), false);
});

test('3.2: room.css preblurred/hidden backdrop-filter/WebP/signal-path rules and moonlit-lake-v1.webp asset checks', () => {
  const rules = [...CSS_SOURCE.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(([, sel, body]) => ({
    selector: sel.trim(),
    body: body.trim()
  }));

  // 1. Pre-blurred backdrop canvas has NO blur(...), while fallback img keeps blur(...)
  const preblurRules = rules.filter(r => r.selector.includes('.cover-backdrop canvas.backdrop-preblurred'));
  assert.ok(preblurRules.length >= 2);
  for (const r of preblurRules) {
    assert.equal(/filter\s*:[^;]*blur\(/i.test(r.body), false, `Expected no blur() in ${r.selector}`);
  }
  const fallbackImgRule = rules.find(r => r.selector === '.cover-backdrop img');
  assert.ok(fallbackImgRule);
  assert.match(fallbackImgRule.body, /blur\(/i);

  // 2. Hidden opacity:0 rules omit backdrop-filter; visible/active selectors apply backdrop-filter
  const pairs = [
    {
      name: '.sleeve-label',
      hiddenMatch: r => r.selector.includes('.sleeve-label') && /opacity\s*:\s*0\b/.test(r.body),
      visibleMatch: r => r.selector.includes('body[data-layout] .listening-sculpture .sleeve-neighbor:hover .sleeve-label')
    },
    {
      name: '.seek-readout',
      hiddenMatch: r => r.selector === '.seek-readout' && /opacity\s*:\s*0\b/.test(r.body),
      visibleMatch: r => r.selector.includes('#waveSeek.is-previewing') && r.selector.includes('.seek-readout')
    },
    {
      name: '.volume-readout',
      hiddenMatch: r => r.selector === '.volume-readout' && /opacity\s*:\s*0\b/.test(r.body),
      visibleMatch: r => r.selector.includes('.volume-control.is-dragging .volume-readout')
    },
    {
      name: 'tooltip ::after',
      hiddenMatch: r => r.selector === '[data-tooltip][data-tooltip-pos]::after' && /opacity\s*:\s*0\b/.test(r.body),
      visibleMatch: r => r.selector.includes('[data-tooltip][data-tooltip-pos]:not([data-tooltip=""]):hover::after')
    }
  ];
  for (const {name, hiddenMatch, visibleMatch} of pairs) {
    const hiddenRule = rules.find(hiddenMatch);
    const visibleRule = rules.find(visibleMatch);
    assert.ok(hiddenRule, `Missing hidden opacity:0 rule for ${name}`);
    assert.ok(visibleRule, `Missing visible rule for ${name}`);
    assert.equal(/backdrop-filter/i.test(hiddenRule.body), false, `Hidden rule for ${name} must not have backdrop-filter`);
    assert.match(visibleRule.body, /backdrop-filter\s*:\s*blur\(/i, `Visible rule for ${name} must apply backdrop-filter`);
  }

  // 3. WebP reference in room.css (and no PNG reference)
  assert.match(CSS_SOURCE, /assets\/moonlit-lake-v1\.webp/);
  assert.equal(CSS_SOURCE.includes('moonlit-lake-v1.png'), false);

  // 4. Codex audio signal-path rules preserved
  assert.ok(rules.some(r => r.selector.includes('.signal-path-grid') && /grid-template-columns/.test(r.body)));
  assert.ok(rules.some(r => r.selector === '.signal-path-grid[hidden]' && /display\s*:\s*none/.test(r.body)));
  assert.ok(rules.some(r => r.selector === '.signal-path-grid dd' && /word-break\s*:\s*keep-all/.test(r.body)));

  // 5. Asset file assertions
  const webpPath = path.join(ASSETS_DIR, 'moonlit-lake-v1.webp');
  const pngPath = path.join(ASSETS_DIR, 'moonlit-lake-v1.png');
  assert.equal(fs.existsSync(webpPath), true);
  assert.equal(fs.existsSync(pngPath), true);
  const webpBuf = fs.readFileSync(webpPath);
  const pngStat = fs.statSync(pngPath);
  assert.equal(webpBuf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(webpBuf.subarray(8, 12).toString('ascii'), 'WEBP');
  assert.ok(webpBuf.length < 150 * 1024, `Expected WebP < 150KB, got ${webpBuf.length}`);
  assert.ok(webpBuf.length < pngStat.size * 0.25, `Expected WebP much smaller than PNG (${webpBuf.length} vs ${pngStat.size})`);
});

// ============================================================================
// 4. Virtual Scrolling, Container Delegation, Chunked Grids, O(1) Lookups
// ============================================================================

test('4.1: small library (<= 120 tracks) renders direct .track-row nodes without .virtual-track-list', async t => {
  const tracks = Array.from({length: 120}, (_, i) => ({
    id: `t${i}`,
    title: `Track ${i}`,
    artist: `Artist ${i % 10}`,
    album: `Album ${i % 15}`,
    duration: 180 + i,
    valid: true,
    supported: true
  }));
  const h = await createHarness(t, {tracks, contentClientHeight: 560});
  assert.equal(h.$('viewContent').querySelector('.virtual-track-list'), null);
  assert.equal(h.$('viewContent').querySelectorAll('.track-row').length, 120);
});

test('4.2: large library (500 tracks) headless window, viewport spacers, rAF scroll node reuse & cover release, followBrowseTrack(400), and virtual roving', async t => {
  const tracks = Array.from({length: 500}, (_, i) => ({
    id: `t${i}`,
    title: `Track ${i}`,
    artist: `Artist ${i % 20}`,
    album: `Album ${i % 30}`,
    duration: 200,
    coverThumbnailUrl: `still-cover://art/${String(i).padStart(64, '0')}.jpg`,
    valid: true,
    supported: true
  }));

  // 1. Headless (clientHeight === 0) mounts ~60 rows inside .virtual-track-list
  const hHeadless = await createHarness(t, {tracks, contentClientHeight: 0});
  assert.ok(hHeadless.$('viewContent').querySelector('.virtual-track-list'));
  const headlessRows = hHeadless.$('viewContent').querySelectorAll('.track-row');
  assert.equal(headlessRows.length, 60);
  assert.ok(headlessRows.length < 500);

  // 2. Visible viewport (clientHeight: 560)
  const h = await createHarness(t, {tracks, contentClientHeight: 560});
  await flushMicrotasks();

  const content = h.$('content');
  const vList = h.$('viewContent').querySelector('.virtual-track-list');
  const topSpacer = vList.querySelector('.virtual-spacer-top');
  const bottomSpacer = vList.querySelector('.virtual-spacer-bottom');
  const windowEl = vList.querySelector('.virtual-track-window');
  assert.ok(vList && topSpacer && bottomSpacer && windowEl);

  const initialRows = windowEl.querySelectorAll('.track-row');
  assert.equal(initialRows.length, 22);
  assert.equal(topSpacer.style.height, '0px');
  assert.equal(bottomSpacer.style.height, `${(500 - 22) * 56}px`);

  const beforeByIndex = new Map();
  for (const row of initialRows) {
    beforeByIndex.set(Number(row.dataset.trackIndex), row);
    // Cover loaded onto initial mounted rows
    assert.ok(row.querySelector('.track-cover img'));
  }

  // 3. Scroll via rAF -> overlapping rows reused strictly (===), scrolled-out covers released
  content.scrollTop = 840; // 15 * 56 -> visible [15..25), window [3..37)
  content.dispatchEvent(new h.dom.Event('scroll'));
  // Not updated synchronously before rAF fires
  assert.equal(windowEl.querySelectorAll('.track-row').length, 22);

  await h.clock.tickAsync(16);
  const afterRows = windowEl.querySelectorAll('.track-row');
  assert.equal(afterRows.length, 34);
  assert.equal(topSpacer.style.height, `${3 * 56}px`);
  assert.equal(bottomSpacer.style.height, `${(500 - 37) * 56}px`);

  for (let i = 3; i < 22; i++) {
    const mountedRow = afterRows.find(r => Number(r.dataset.trackIndex) === i);
    assert.strictEqual(mountedRow, beforeByIndex.get(i), `Expected row ${i} DOM node reuse`);
  }
  for (let i = 0; i < 3; i++) {
    const oldRow = beforeByIndex.get(i);
    assert.equal(oldRow.parentElement, null);
    // releaseCovers replaced <img> back to fallback <svg> on unmounted row
    assert.equal(oldRow.querySelector('.track-cover img'), null);
    assert.ok(oldRow.querySelector('.track-cover svg'));
  }

  // 4. followBrowseTrack() jumps to unmounted active track 400
  h.mockPlayer.currentTrackId = 't400';
  h.mockPlayer.currentTrack = tracks[400];
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  await flushMicrotasks();

  const row400 = windowEl.querySelector('.track-row[data-track-index="400"]');
  assert.ok(row400, 'Expected row 400 mounted by followBrowseTrack');
  assert.equal(row400.classList.contains('current'), true);
  assert.ok(row400.querySelector('.eq-bars'));
  assert.ok(content.scrollTop > 15000);

  // 5. Virtual roving navigation across boundaries (Home, End, ArrowUp, ArrowDown)
  const play400 = row400.querySelector('.track-play');
  play400.focus();
  h.dispatchKey(play400, {key: 'Home', code: 'Home'});
  const row0 = windowEl.querySelector('.track-row[data-track-index="0"]');
  assert.ok(row0);
  assert.equal(h.doc.activeElement, row0.querySelector('.track-play'));

  h.dispatchKey(h.doc.activeElement, {key: 'End', code: 'End'});
  const row499 = windowEl.querySelector('.track-row[data-track-index="499"]');
  assert.ok(row499);
  assert.equal(h.doc.activeElement, row499.querySelector('.track-play'));

  // Scroll to middle window [188..222) and step across unmounted upper & lower boundaries
  content.scrollTop = 200 * 56;
  content.dispatchEvent(new h.dom.Event('scroll'));
  await h.clock.tickAsync(16);
  const topMounted = windowEl.firstElementChild;
  const topIdx = Number(topMounted.dataset.trackIndex);
  assert.equal(windowEl.querySelector(`.track-row[data-track-index="${topIdx - 1}"]`), null);
  topMounted.querySelector('.track-play').focus();
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowUp', code: 'ArrowUp'});
  const prevRow = windowEl.querySelector(`.track-row[data-track-index="${topIdx - 1}"]`);
  assert.ok(prevRow);
  assert.equal(h.doc.activeElement, prevRow.querySelector('.track-play'));

  const bottomMounted = windowEl.lastElementChild;
  const bottomIdx = Number(bottomMounted.dataset.trackIndex);
  assert.equal(windowEl.querySelector(`.track-row[data-track-index="${bottomIdx + 1}"]`), null);
  bottomMounted.querySelector('.track-play').focus();
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowDown', code: 'ArrowDown'});
  const nextRow = windowEl.querySelector(`.track-row[data-track-index="${bottomIdx + 1}"]`);
  assert.ok(nextRow);
  assert.equal(h.doc.activeElement, nextRow.querySelector('.track-play'));
});

test('4.3: container-level event delegation has ZERO direct listeners on rows/buttons and handles local interactions', async t => {
  const tracks = [
    {id: 't1', title: 'Local One', artist: 'Artist One', album: 'Album One', duration: 180, valid: true, supported: true},
    {id: 't2', title: 'Local Two', artist: 'Artist One', album: 'Album One', duration: 200, valid: true, supported: true}
  ];
  const playlists = [{id: 'pl-1', name: 'My Playlist', trackIds: ['t1', 't2']}];

  const h = await createHarness(t, {
    tracks,
    playlists
  });

  // 1. Local tracks: zero direct listeners on rows/buttons
  const localRow = h.$('viewContent').querySelector('.track-row');
  const localPlay = localRow.querySelector('.track-play');
  const localArt = localRow.querySelector('.track-art-wrap');
  const localAction = localRow.querySelector('.row-action');
  for (const el of [localRow, localPlay, localArt, localAction]) {
    assert.equal(el.listenerCount('click'), 0);
    assert.equal(el.listenerCount('dblclick'), 0);
    assert.equal(el.listenerCount('contextmenu'), 0);
    assert.equal(el.addEventListenerCalls.some(c => ['click', 'dblclick', 'contextmenu'].includes(c.type)), false);
  }

  // Click .track-play
  h.ipcCalls.length = 0;
  localPlay.click();
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play' && c.payload.trackId === 't1'), true);

  // Click .track-art-wrap
  h.ipcCalls.length = 0;
  localArt.dispatchEvent(new h.dom.Event('click', {bubbles: true, cancelable: true}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play' && c.payload.trackId === 't1'), true);

  // Click .row-action -> openTrackMenu
  localAction.click();
  assert.equal(h.$('stillContextMenu').hidden, false);
  h.app().closeContextMenu();

  // dblclick on .track-row cell -> playRequest
  h.ipcCalls.length = 0;
  localRow.querySelector('.track-artist').dispatchEvent(new h.dom.Event('dblclick', {bubbles: true, cancelable: true}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play' && c.payload.trackId === 't1'), true);

  // contextmenu on .track-row -> openTrackMenu
  const ctxEv = new h.dom.Event('contextmenu', {bubbles: true, cancelable: true, clientX: 100, clientY: 100});
  localRow.dispatchEvent(ctxEv);
  assert.equal(ctxEv.defaultPrevented, true);
  assert.equal(h.$('stillContextMenu').hidden, false);
  h.app().closeContextMenu();

  // 2. Local albums (.tile and .tile-quick-play)
  h.app().setView('albums');
  const quickPlay = h.$('viewContent').querySelector('.tile-quick-play');
  assert.equal(quickPlay.listenerCount('click'), 0);
  h.ipcCalls.length = 0;
  quickPlay.click();
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play' && c.payload.trackId === 't1'), true);

  const albumTile = h.$('viewContent').querySelector('.tile');
  assert.equal(albumTile.listenerCount('click'), 0);
  albumTile.click();
  assert.equal(h.app().state.detail?.type, 'album');

  // 3. Local artists (.list-open)
  h.app().setView('artists');
  const artistOpen = h.$('viewContent').querySelector('.list-open');
  assert.equal(artistOpen.listenerCount('click'), 0);
  artistOpen.click();
  assert.equal(h.app().state.detail?.type, 'artist');

  // 4. Local playlists (.list-open, .row-action, contextmenu)
  h.app().setView('playlists');
  const plRow = h.$('viewContent').querySelector('.list-row');
  const plAction = plRow.querySelector('.row-action');
  const plOpen = plRow.querySelector('.list-open');
  assert.equal(plRow.listenerCount('contextmenu'), 0);
  assert.equal(plAction.listenerCount('click'), 0);
  assert.equal(plOpen.listenerCount('click'), 0);

  plAction.click();
  assert.equal(h.$('stillContextMenu').hidden, false);
  h.app().closeContextMenu();

  const plCtx = new h.dom.Event('contextmenu', {bubbles: true, cancelable: true, clientX: 80, clientY: 80});
  plRow.dispatchEvent(plCtx);
  assert.equal(plCtx.defaultPrevented, true);
  assert.equal(h.$('stillContextMenu').hidden, false);
  h.app().closeContextMenu();

  plOpen.click();
  assert.equal(h.app().state.detail?.type, 'playlist');
});

test('4.4: large album & artist grids (260 groups) chunk 120 sync + rAF ticks and cancel cleanly on mid-chunk view switch', async t => {
  const tracks = Array.from({length: 260}, (_, i) => ({
    id: `g${i}`,
    title: `Song ${i}`,
    artist: `Artist ${String(i).padStart(3, '0')}`,
    album: `Album ${String(i).padStart(3, '0')}`,
    duration: 180,
    valid: true,
    supported: true
  }));
  const h = await createHarness(t, {tracks, initialView: 'albums'});

  // Albums: 120 sync -> 240 -> 260 across rAF ticks
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 120);
  await h.clock.tickAsync(16);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 240);
  await h.clock.tickAsync(16);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 260);

  // Artists: 120 sync -> 240 -> 260 across rAF ticks
  h.app().setView('artists');
  assert.equal(h.$('viewContent').querySelectorAll('.list-row').length, 120);
  await h.clock.tickAsync(16);
  assert.equal(h.$('viewContent').querySelectorAll('.list-row').length, 240);
  await h.clock.tickAsync(16);
  assert.equal(h.$('viewContent').querySelectorAll('.list-row').length, 260);

  // Mid-chunk switch from albums -> playlists cancels remaining rAF with zero leaked tiles
  h.app().setView('albums');
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 120);
  h.app().setView('playlists');
  await h.clock.tickAsync(100);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 0);
  assert.equal(h.$('viewContent').querySelector('.album-grid'), null);

  // Mid-chunk switch from artists -> library cancels remaining rAF with zero leaked artist rows
  h.app().setView('artists');
  assert.equal(h.$('viewContent').querySelectorAll('.list-row').length, 120);
  h.app().setView('library');
  await h.clock.tickAsync(100);
  assert.equal(h.$('viewContent').querySelector('.artist-grid'), null);
  assert.equal(h.$('viewContent').querySelectorAll('.list-row').length, 0);
});

test('4.5: O(1) paintLocalCurrent() highlights active rows including virtual rows', async t => {
  const tracks = Array.from({length: 200}, (_, i) => ({
    id: `lt-${i}`,
    title: `Local ${i}`,
    artist: 'Artist',
    album: 'Album',
    duration: 180,
    valid: true,
    supported: true
  }));
  const h = await createHarness(t, {
    tracks,
    contentClientHeight: 560,
    player: {currentTrackId: 'lt-0', currentTrack: tracks[0]}
  });

  // Local mounted switch: lt-0 -> lt-3
  assert.equal(h.$('viewContent').querySelector('.track-row[data-track-index="0"]').classList.contains('current'), true);
  h.mockPlayer.currentTrackId = 'lt-3';
  h.mockPlayer.currentTrack = tracks[3];
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  assert.equal(h.$('viewContent').querySelector('.track-row[data-track-index="0"]').classList.contains('current'), false);
  assert.equal(h.$('viewContent').querySelector('.track-row[data-track-index="3"]').classList.contains('current'), true);

  // Scroll away to 150, then update to lt-160 (unmounted) -> mounts & marks .current
  h.$('content').scrollTop = 100 * 56;
  h.$('content').dispatchEvent(new h.dom.Event('scroll'));
  await h.clock.tickAsync(16);
  h.mockPlayer.currentTrackId = 'lt-160';
  h.mockPlayer.currentTrack = tracks[160];
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  const row160 = h.$('viewContent').querySelector('.track-row[data-track-index="160"]');
  assert.ok(row160);
  assert.equal(row160.classList.contains('current'), true);
  assert.ok(row160.querySelector('.eq-bars'));
});

test('4.6: P1 metadata-only library-delta updates cover on mounted row, newly mounted scrolled row, and remounted row', async t => {
  const tracks = Array.from({length: 500}, (_, i) => ({
    id: `t${i}`,
    title: `Track ${i}`,
    artist: `Artist ${i % 20}`,
    album: `Album ${i % 30}`,
    duration: 200,
    valid: true,
    supported: true
  }));

  const h = await createHarness(t, {tracks, contentClientHeight: 560});
  await flushMicrotasks();

  const content = h.$('content');
  const windowEl = h.$('viewContent').querySelector('.virtual-track-window');
  assert.ok(windowEl);

  const initialRow2 = windowEl.querySelector('.track-row[data-track-index="2"]');
  assert.ok(initialRow2);
  assert.equal(initialRow2.querySelector('.track-cover').dataset.coverUrl, '');
  assert.equal(initialRow2.querySelector('.track-cover img'), null);
  assert.ok(initialRow2.querySelector('.track-cover svg'));
  assert.equal(windowEl.querySelector('.track-row[data-track-index="400"]'), null);

  const cover2 = `still-cover://art/${'a'.repeat(64)}.jpg`;
  const cover400 = `still-cover://art/${'b'.repeat(64)}.jpg`;
  h.emitBridge('library', {
    kind: 'library-delta',
    eventId: 'metadata:meta-1:2',
    baseRevision: 1,
    revision: 1,
    tracks: [
      {...tracks[2], coverThumbnailUrl: cover2},
      {...tracks[400], coverThumbnailUrl: cover400}
    ],
    removedTrackIds: []
  });
  await flushMicrotasks();

  // Mounted row 2 updates immediately
  assert.equal(initialRow2.querySelector('.track-cover').dataset.coverUrl, cover2);
  assert.equal(initialRow2.querySelector('.track-cover svg'), null);
  assert.equal(initialRow2.querySelector('.track-cover img')?.src, cover2);

  // Scroll away to index 400 -> mounts with newly arrived cover URL (not fallback SVG)
  content.scrollTop = 400 * 56;
  content.dispatchEvent(new h.dom.Event('scroll'));
  await h.clock.tickAsync(16);

  assert.equal(windowEl.querySelector('.track-row[data-track-index="2"]'), null);
  const row400 = windowEl.querySelector('.track-row[data-track-index="400"]');
  assert.ok(row400);
  assert.equal(row400.querySelector('.track-cover').dataset.coverUrl, cover400);
  assert.equal(row400.querySelector('.track-cover svg'), null);
  assert.equal(row400.querySelector('.track-cover img')?.src, cover400);

  // Scroll back to index 2 -> remounted row 2 STILL mounts with its new cover URL
  content.scrollTop = 0;
  content.dispatchEvent(new h.dom.Event('scroll'));
  await h.clock.tickAsync(16);

  const remountedRow2 = windowEl.querySelector('.track-row[data-track-index="2"]');
  assert.ok(remountedRow2);
  assert.equal(remountedRow2.querySelector('.track-cover').dataset.coverUrl, cover2);
  assert.equal(remountedRow2.querySelector('.track-cover svg'), null);
  assert.equal(remountedRow2.querySelector('.track-cover img')?.src, cover2);
});

test('4.7: P2 horizontal-only resize re-measures virtual rowHeight and updates spacers even when window range is unchanged', async t => {
  const tracks = Array.from({length: 500}, (_, i) => ({
    id: `rh-${i}`,
    title: `Track ${i}`,
    artist: 'Artist',
    album: 'Album',
    duration: 200,
    valid: true,
    supported: true
  }));

  const h = await createHarness(t, {tracks, contentClientHeight: 560});
  await flushMicrotasks();

  const content = h.$('content');
  const vList = h.$('viewContent').querySelector('.virtual-track-list');
  const topSpacer = vList.querySelector('.virtual-spacer-top');
  const bottomSpacer = vList.querySelector('.virtual-spacer-bottom');
  const windowEl = vList.querySelector('.virtual-track-window');

  let mockedRowHeight = 56;
  const origGetBoundingClientRect = h.dom.Element.prototype.getBoundingClientRect;
  h.dom.Element.prototype.getBoundingClientRect = function () {
    const rect = origGetBoundingClientRect.call(this);
    if (this.classList?.contains('track-row') && this.isConnected && !this._isEffectivelyHidden()) {
      return {...rect, height: mockedRowHeight, bottom: rect.top + mockedRowHeight};
    }
    return rect;
  };
  t.after(() => {
    h.dom.Element.prototype.getBoundingClientRect = origGetBoundingClientRect;
  });

  // Initial state at scrollTop = 0: range [0..22), rowHeight = 56
  assert.equal(windowEl.querySelectorAll('.track-row').length, 22);
  assert.equal(topSpacer.style.height, '0px');
  assert.equal(bottomSpacer.style.height, `${(500 - 22) * 56}px`);

  // Horizontal-only resize across 720px: clientHeight remains 560, rowHeight changes 56 -> 59
  h.win.innerWidth = 680;
  mockedRowHeight = 59;
  h.win.dispatchEvent(new h.dom.Event('resize'));
  await h.clock.tickAsync(16);

  assert.equal(windowEl.querySelectorAll('.track-row').length, 22);
  assert.equal(topSpacer.style.height, '0px');
  assert.equal(bottomSpacer.style.height, `${(500 - 22) * 59}px`);

  // Also verify scrolled resize: early-return measurement triggers syncWindow range refinement
  content.scrollTop = 840;
  content.dispatchEvent(new h.dom.Event('scroll'));
  await h.clock.tickAsync(16);
  const scrolledStart = Number(windowEl.firstElementChild.dataset.trackIndex);
  const scrolledEnd = Number(windowEl.lastElementChild.dataset.trackIndex) + 1;
  assert.equal(topSpacer.style.height, `${scrolledStart * 59}px`);
  assert.equal(bottomSpacer.style.height, `${(500 - scrolledEnd) * 59}px`);

  mockedRowHeight = 64;
  h.win.innerWidth = 1024;
  h.win.dispatchEvent(new h.dom.Event('resize'));
  await h.clock.tickAsync(16);
  const refinedStart = Number(windowEl.firstElementChild.dataset.trackIndex);
  const refinedEnd = Number(windowEl.lastElementChild.dataset.trackIndex) + 1;
  assert.equal(topSpacer.style.height, `${refinedStart * 64}px`);
  assert.equal(bottomSpacer.style.height, `${(500 - refinedEnd) * 64}px`);
});

test('4.8: P2 entering immersive mid-chunk cancels pending album grid rAF and re-renders cleanly on leaveImmersive()', async t => {
  const tracks = Array.from({length: 260}, (_, i) => ({
    id: `src-${i}`,
    title: `Song ${i}`,
    artist: `Artist ${String(i).padStart(3, '0')}`,
    album: `Album ${String(i).padStart(3, '0')}`,
    duration: 180,
    coverLargeUrl: `still-cover://art/${String(i).padStart(64, '0')}.jpg`,
    valid: true,
    supported: true
  }));

  const h = await createHarness(t, {tracks, initialView: 'albums', player: {state: 'stopped', currentTrackId: null, currentTrack: null}});
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 120);
  assert.ok(h.clock.activeTimers('raf').length >= 1);

  // Enter immersive while chunk rAF is pending
  h.features().enterImmersive();
  const imagesAtImmersive = h.doc.createdImages.length;

  await h.clock.tickAsync(100);
  assert.equal(h.app().state.immersive, true);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 120);
  assert.equal(h.doc.createdImages.length, imagesAtImmersive);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-cover img').length, 0);

  // Leave immersive -> viewDirty triggers clean re-render of all 260 album tiles across chunks
  h.features().leaveImmersive();
  assert.equal(h.app().state.immersive, false);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 120);
  await h.clock.tickAsync(16);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 240);
  await h.clock.tickAsync(16);
  assert.equal(h.$('viewContent').querySelectorAll('.tile-card').length, 260);
  assert.ok(h.$('viewContent').querySelector('.tile-cover img'));
});

// ============================================================================
// 5. Micro Hot-Path Optimizations (app.js, features.js)
// ============================================================================

test('5.1: #seek pointermove caches rect from pointerenter, invalidates on resize/pointerleave, coalesces into rAF, and cancels on pointerleave/dispose', async t => {
  const h = await createHarness(t, {
    player: {duration: 100, position: 10},
    seekRect: {top: 700, left: 100, width: 200, height: 40, right: 300, bottom: 740}
  });
  const seek = h.$('seek');
  const waveSeek = h.$('waveSeek');
  const readout = h.$('seekReadout');

  seek.rectCallCount = 0;
  seek.dispatchEvent(new h.dom.Event('pointerenter'));
  assert.equal(seek.rectCallCount, 1);

  // 10 pointermove events in same frame -> 1 rAF, rectCallCount stays 1, uses last clientX
  for (let i = 1; i <= 10; i++) {
    seek.dispatchEvent(new h.dom.Event('pointermove', {clientX: 100 + i * 10})); // ends at 200 -> 0.5 -> 0:50
  }
  assert.equal(seek.rectCallCount, 1);
  assert.equal(waveSeek.classList.contains('is-previewing'), false);

  await h.clock.tickAsync(16);
  assert.equal(seek.rectCallCount, 1);
  assert.equal(waveSeek.classList.contains('is-previewing'), true);
  assert.equal(readout.textContent, '0:50');

  // window resize invalidates cached rect -> next pointermove + rAF re-measures once
  seek._mockRect = {top: 700, left: 100, width: 400, height: 40, right: 500, bottom: 740};
  h.win.dispatchEvent(new h.dom.Event('resize'));
  seek.dispatchEvent(new h.dom.Event('pointermove', {clientX: 200})); // (200-100)/400 = 0.25 -> 0:25
  await h.clock.tickAsync(16);
  assert.equal(seek.rectCallCount, 2);
  assert.equal(readout.textContent, '0:25');

  // pointerleave cancels pending rAF & clears preview
  seek.dispatchEvent(new h.dom.Event('pointermove', {clientX: 400}));
  seek.dispatchEvent(new h.dom.Event('pointerleave'));
  assert.equal(waveSeek.classList.contains('is-previewing'), false);
  await h.clock.tickAsync(16);
  assert.equal(seek.rectCallCount, 2);
  assert.equal(waveSeek.classList.contains('is-previewing'), false);

  // app.dispose() cancels pending hover rAF cleanly
  seek.dispatchEvent(new h.dom.Event('pointerenter'));
  assert.equal(seek.rectCallCount, 3);
  seek.dispatchEvent(new h.dom.Event('pointermove', {clientX: 300}));
  h.app().dispose();
  assert.equal(h.clock.activeTimers('raf').length, 0);
  await h.clock.tickAsync(16);
  assert.equal(seek.rectCallCount, 3);
});

test('5.2: features.js syncLyricProximity() performs <= 6 proximity classList ops across 300 lines (visible & hidden)', async t => {
  function instrumentLines(lineEls) {
    const counts = {proximityOps: 0, totalOps: 0};
    const isProx = cls => cls === 'lyric-prev' || cls === 'lyric-next' || cls === 'lyric-next-far';
    for (const row of lineEls) {
      const origAdd = row.classList.add.bind(row.classList);
      const origRemove = row.classList.remove.bind(row.classList);
      row.classList.add = (...names) => {
        for (const n of names) {
          counts.totalOps++;
          if (isProx(n)) counts.proximityOps++;
        }
        return origAdd(...names);
      };
      row.classList.remove = (...names) => {
        for (const n of names) {
          counts.totalOps++;
          if (isProx(n)) counts.proximityOps++;
        }
        return origRemove(...names);
      };
    }
    return counts;
  }

  // 1. 300 all-visible lines
  const linesVisible = Array.from({length: 300}, (_, i) => ({
    startMs: i * 2000,
    endMs: (i + 1) * 2000,
    text: `Line ${i}`
  }));
  const h1 = await createHarness(t, {
    player: {position: 0.5, duration: 700},
    ipcOverrides: {
      'lyrics:resolve': payload => ({trackId: payload.trackId, status: 'ready', kind: 'line', offsetMs: 0, lines: linesVisible})
    }
  });
  h1.features().enterImmersive();
  await flushMicrotasks();

  const domLines1 = h1.$('lyricsBody').querySelectorAll('.lyric-line');
  assert.equal(domLines1.length, 300);
  const counts1 = instrumentLines(domLines1);

  h1.mockPlayer.position = 20.5; // Line 10
  h1.mockPlayer.revision++;
  h1.app().updatePlayer({...h1.mockPlayer});
  assert.ok(counts1.proximityOps <= 6, `Expected <= 6 proximity ops, got ${counts1.proximityOps}`);
  assert.ok(counts1.totalOps <= 8, `Expected O(1) <= 8 total ops, got ${counts1.totalOps}`);
  assert.equal(domLines1[9].classList.contains('lyric-prev'), true);
  assert.equal(domLines1[10].classList.contains('active'), true);
  assert.equal(domLines1[11].classList.contains('lyric-next'), true);
  assert.equal(domLines1[12].classList.contains('lyric-next-far'), true);

  counts1.proximityOps = 0;
  counts1.totalOps = 0;
  h1.mockPlayer.position = 22.5; // Line 11
  h1.mockPlayer.revision++;
  h1.app().updatePlayer({...h1.mockPlayer});
  assert.ok(counts1.proximityOps <= 6, `Expected <= 6 proximity ops, got ${counts1.proximityOps}`);
  assert.ok(counts1.totalOps <= 8, `Expected O(1) <= 8 total ops, got ${counts1.totalOps}`);
  assert.equal(domLines1[9].classList.contains('lyric-prev'), false);
  assert.equal(domLines1[10].classList.contains('lyric-prev'), true);
  assert.equal(domLines1[11].classList.contains('active'), true);
  assert.equal(domLines1[12].classList.contains('lyric-next'), true);
  assert.equal(domLines1[13].classList.contains('lyric-next-far'), true);

  // 2. 300 lines with showOriginal === false (150 hidden without translation, 150 visible)
  const linesMixed = Array.from({length: 300}, (_, i) => ({
    startMs: i * 2000,
    endMs: (i + 1) * 2000,
    text: `Original ${i}`,
    ...(i % 2 === 0 ? {translation: `Translated ${i}`} : {})
  }));
  const h2 = await createHarness(t, {
    settings: {lyrics: {showOriginal: false, showTranslation: true, fontSize: 30, translationSize: 18, lineHeight: 1.75}},
    player: {position: 4.5, duration: 700}, // Line 2
    ipcOverrides: {
      'lyrics:resolve': payload => ({trackId: payload.trackId, status: 'ready', kind: 'line', offsetMs: 0, lines: linesMixed})
    }
  });
  h2.features().enterImmersive();
  await flushMicrotasks();

  const domLines2 = h2.$('lyricsBody').querySelectorAll('.lyric-line');
  assert.equal(domLines2.length, 300);
  assert.equal(domLines2[3].hidden, true);
  const counts2 = instrumentLines(domLines2);

  h2.mockPlayer.position = 8.5; // Line 4 (skips hidden Line 3)
  h2.mockPlayer.revision++;
  h2.app().updatePlayer({...h2.mockPlayer});
  assert.ok(counts2.proximityOps <= 6, `Expected <= 6 proximity ops with hidden lines, got ${counts2.proximityOps}`);
  assert.ok(counts2.totalOps <= 8, `Expected O(1) <= 8 total ops with hidden lines, got ${counts2.totalOps}`);
  assert.equal(domLines2[2].classList.contains('lyric-prev'), true);
  assert.equal(domLines2[3].classList.contains('lyric-prev'), false);
  assert.equal(domLines2[3].classList.contains('lyric-next'), false);
  assert.equal(domLines2[4].classList.contains('active'), true);
  assert.equal(domLines2[6].classList.contains('lyric-next'), true);
  assert.equal(domLines2[8].classList.contains('lyric-next-far'), true);

  // Enter hidden Line 5, then leave it for translated Line 6.
  for (const [line, prev, next, far] of [[5, 2, 6, 8], [6, 4, 8, 10]]) {
    counts2.proximityOps = 0;
    counts2.totalOps = 0;
    h2.mockPlayer.position = line * 2 + .5;
    h2.mockPlayer.revision++;
    h2.app().updatePlayer({...h2.mockPlayer});
    assert.ok(counts2.proximityOps <= 6, `Line ${line}: expected <= 6 proximity ops, got ${counts2.proximityOps}`);
    assert.ok(counts2.totalOps <= 8, `Line ${line}: expected <= 8 total ops, got ${counts2.totalOps}`);
    assert.equal(domLines2[prev].classList.contains('lyric-prev'), true);
    assert.equal(domLines2[next].classList.contains('lyric-next'), true);
    assert.equal(domLines2[far].classList.contains('lyric-next-far'), true);
    assert.equal(domLines2[0].classList.contains('lyric-next'), false);
    assert.equal(domLines2[2].classList.contains('lyric-next-far'), false);
  }
});

test('5.3: features.js tick() / paintLyrics() reads state.player at most once per multi-word lyric tick (independent of word count)', async t => {
  const words1 = [{text: 'Solo', startMs: 0, endMs: 2000}];
  const words30 = Array.from({length: 30}, (_, i) => ({
    text: `W${i}`,
    startMs: 3000 + i * 100,
    endMs: 3000 + (i + 1) * 100
  }));
  const wordDoc = {
    trackId: 't1',
    status: 'ready',
    kind: 'word',
    offsetMs: 0,
    lines: [
      {startMs: 0, endMs: 2000, text: words1.map(w => w.text).join(''), words: words1},
      {startMs: 3000, endMs: 6000, text: words30.map(w => w.text).join(''), words: words30}
    ]
  };

  const h = await createHarness(t, {
    trackFeaturePlayerReads: true,
    player: {position: 0.5, duration: 60, state: 'playing'},
    ipcOverrides: {'lyrics:resolve': () => wordDoc}
  });

  h.features().enterImmersive();
  await flushMicrotasks();

  // 1-word line tick
  h.resetFeaturePlayerReads();
  await h.clock.tickAsync(16);
  const reads1 = h.featurePlayerReads();
  assert.equal(reads1, 1);

  // Move to 30-word line
  h.mockPlayer.position = 3.55;
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  await flushMicrotasks();

  const line1Words = h.$('lyricsBody').querySelectorAll('.lyric-line')[1].querySelectorAll('.lyric-word');
  assert.equal(line1Words.length, 30);

  h.resetFeaturePlayerReads();
  await h.clock.tickAsync(16);
  const reads30 = h.featurePlayerReads();
  assert.equal(reads30, 1, `Expected O(1) single state.player read on 30-word line, got ${reads30}`);
  assert.notEqual(line1Words[5].style.getPropertyValue('--word-progress'), '0%');
});

test('5.4: app.js cover() & releaseCover() keep fallback SVG until load, omit loading="lazy", swap sync on coverPool/complete, and abort unloaded covers safely', async t => {
  const h = await createHarness(t);
  h.doc._holdImages = true;

  const host = h.doc.createElement('div');
  const c1 = h.doc.createElement('div');
  const c2 = h.doc.createElement('div');
  const c3 = h.doc.createElement('div');
  const c4 = h.doc.createElement('div');
  const c5 = h.doc.createElement('div');
  host.append(c1, c2, c3, c4, c5);
  h.doc.body.append(host);

  const url1 = `still-cover://art/${'1'.repeat(64)}.jpg`;
  const url2 = `still-cover://art/${'2'.repeat(64)}.jpg`;
  const url3 = `still-cover://art/${'3'.repeat(64)}.jpg`;

  // 1. In-flight cover keeps fallback <svg> and does not set loading="lazy"
  h.app().cover(c1, url1, 'album');
  const img1 = h.doc.createdImages.at(-1);
  assert.equal(img1.loading, '');
  assert.equal(img1.hasAttribute('loading'), false);
  assert.equal(c1.children[0].tagName, 'SVG');

  h.doc.flushImages();
  assert.strictEqual(c1.children[0], img1);

  // 2. Recycling via releaseCovers -> coverPool hit swaps synchronously
  h.app().releaseCovers(c1);
  assert.equal(c1.children[0].tagName, 'SVG');
  h.app().cover(c2, url1, 'album');
  assert.strictEqual(c2.children[0], img1);

  // 3. Already-complete && naturalWidth > 0 swaps synchronously
  h.doc._syncCompleteUrls.add(url2);
  h.app().cover(c3, url2, 'album');
  assert.equal(c3.children[0].tagName, 'IMG');
  assert.equal(c3.children[0].src, url2);

  // 4. releaseCover() on an in-flight unloaded cover detaches handlers, calls removeAttribute('src'), and never pools it
  h.app().cover(c4, url3, 'music');
  const inflight = h.doc.createdImages.at(-1);
  assert.equal(c4.children[0].tagName, 'SVG');

  h.app().releaseCovers(c4);
  assert.equal(inflight.removeAttributeCalls.includes('src'), true);
  assert.equal(inflight.src, '');
  assert.equal(inflight.hasAttribute('src'), false);
  assert.equal(c4.children[0].tagName, 'SVG');

  // Even if late load fires on detached inflight <img>, owner was cleared -> c4 stays untouched
  inflight.dispatchEvent(new h.dom.Event('load'));
  assert.equal(c4.children[0].tagName, 'SVG');

  // Subsequent cover(c5, url3) must create a fresh <img> (unloaded inflight was NOT pooled)
  h.app().cover(c5, url3, 'music');
  const freshImg = h.doc.createdImages.at(-1);
  assert.notStrictEqual(freshImg, inflight);
  assert.equal(c5.children[0].tagName, 'SVG');
});
