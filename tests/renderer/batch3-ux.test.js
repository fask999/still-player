'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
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

function createDataTransfer() {
  const store = new Map();
  return {
    dropEffect: 'none',
    effectAllowed: 'uninitialized',
    setData(type, val) {
      store.set(String(type), String(val));
    },
    getData(type) {
      return store.get(String(type)) || '';
    },
    clearData(type) {
      if (type === undefined) store.clear();
      else store.delete(String(type));
    },
    get types() {
      return [...store.keys()];
    }
  };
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
      return {top: 100, left: 100, width: 120, height: 40, right: 220, bottom: 140};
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
    get draggable() {
      return this.getAttribute('draggable') === 'true';
    }
    set draggable(val) {
      this.setAttribute('draggable', val ? 'true' : 'false');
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
    constructor(canvas) {
      this.canvas = canvas;
      this.fillStyle = '#000000';
      this.filter = 'none';
      this.globalAlpha = 1;
      this._stateStack = [];
    }
    roundRect() {}
    save() { this._stateStack.push({fillStyle: this.fillStyle, filter: this.filter, globalAlpha: this.globalAlpha}); }
    restore() {
      const prev = this._stateStack.pop();
      if (prev) Object.assign(this, prev);
    }
    scale() {}
    clearRect() {}
    fillRect() {}
    beginPath() {}
    closePath() {}
    rect() {}
    clip() {}
    fill() {}
    moveTo() {}
    lineTo() {}
    arcTo() {}
    drawImage() {}
    createLinearGradient() {
      return {addColorStop() {}};
    }
  }

  class MockCanvasElement extends MockHTMLElement {
    constructor() {
      super('CANVAS');
      this.width = 300;
      this.height = 150;
      this._ctx2d = null;
    }
    getContext(type) {
      if (type !== '2d') return null;
      if (!this._ctx2d) this._ctx2d = new MockCanvas2DContext(this);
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
    }
    get src() { return this._src; }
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
      const expected = this._src;
      queueMicrotask(() => {
        if (this._src !== expected) return;
        this.complete = true;
        this.naturalWidth = 200;
        this.naturalHeight = 200;
        this.dispatchEvent(new MockEvent('load'));
      });
    }
    removeAttribute(name) {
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

  const reducedMotionMedia = {
    matches: Boolean(domOptions.reducedMotionMedia),
    media: '(prefers-reduced-motion: reduce)',
    addEventListener() {},
    removeEventListener() {}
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
    ResizeObserver: MockResizeObserver
  };
}

async function createHarness(t, options = {}) {
  const clock = createClock();
  const dom = createDomEnvironment(clock, options.domOptions);
  const {win, doc} = dom;

  if (options.contentClientHeight !== undefined) {
    doc.getElementById('content').clientHeight = options.contentClientHeight;
  }

  const storage = new Map();
  const ipcCalls = [];
  const ipcHandlers = new Map();
  const bridgeListeners = new Map();

  const mockTracks = options.tracks ? plain(options.tracks) : [
    {id: 't1', title: 'Track One', artist: 'Artist One', album: 'Album One', duration: 180, valid: true, supported: true},
    {id: 't2', title: 'Track Two', artist: 'Artist Two', album: 'Album Two', duration: 200, valid: true, supported: true}
  ];
  const mockPlaylists = options.playlists ? plain(options.playlists) : [];
  const mockLibrary = {
    tracks: mockTracks,
    playlists: mockPlaylists,
    folders: [],
    revision: options.libraryRevision ?? 1,
    eventCursors: {
      library: {streamId: 'lib-1', sequence: 1},
      metadata: {streamId: 'meta-1', sequence: 1}
    },
    ...(options.libraryStatus ? {status: options.libraryStatus} : {})
  };
  const snapshotLibrary = () => {
    mockLibrary.revision++;
    return plain(mockLibrary);
  };

  const mockSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'color', reducedMotion: false, localView: options.initialView || 'library'},
    lyrics: {showOriginal: true, showTranslation: true, fontSize: 30, translationSize: 18, lineHeight: 1.75},
    ...(options.settings ? plain(options.settings) : {})
  };

  const mockPlayer = {
    available: true,
    source: 'local',
    state: 'playing',
    position: 30,
    duration: 180,
    volume: 0.7,
    currentTrackId: mockTracks[0]?.id || 't1',
    currentTrack: mockTracks[0] ? plain(mockTracks[0]) : null,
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
    ...(options.sources ? plain(options.sources) : {})
  };

  ipcHandlers.set('app:bootstrap', () => ({
    library: plain(mockLibrary),
    sources: plain(mockSources),
    capabilities: {
      externalLyrics: true,
      persistUIState: true,
      exportDiagnostics: true,
      spectrum: false,
      ...(options.capabilities || {})
    },
    settings: plain(mockSettings),
    player: {...mockPlayer},
    selectedSource: options.selectedSource || 'local'
  }));
  ipcHandlers.set('library:list', () => plain(mockLibrary));
  ipcHandlers.set('player:toggle', () => {
    mockPlayer.state = mockPlayer.state === 'playing' ? 'paused' : 'playing';
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:previous', () => {
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:next', () => {
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:seek', payload => {
    mockPlayer.position = payload.position;
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:volume', payload => {
    mockPlayer.volume = payload.volume;
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:play', payload => {
    mockPlayer.source = payload.source || 'local';
    if (payload.trackId) {
      mockPlayer.currentTrackId = payload.trackId;
      mockPlayer.currentTrack = mockLibrary.tracks.find(item => item.id === payload.trackId) || mockPlayer.currentTrack;
    }
    mockPlayer.state = 'playing';
    mockPlayer.revision++;
    return {...mockPlayer};
  });
  ipcHandlers.set('player:context', () => ({status: 'unknown', source: mockPlayer.source}));
  ipcHandlers.set('queue:list', () => ({items: [], selectionToken: `local-queue:${'a'.repeat(64)}`}));
  ipcHandlers.set('queue:add', payload => ({
    items: (payload.trackIds || []).map((id, i) => ({index: i, trackId: id, title: id, artist: 'Artist'}))
  }));
  ipcHandlers.set('playlist:addTracks', payload => {
    const list = mockLibrary.playlists.find(p => p.id === payload.id);
    if (list) list.trackIds = [...(list.trackIds || []), ...(payload.trackIds || [])];
    return snapshotLibrary();
  });
  ipcHandlers.set('playlist:rename', payload => {
    const list = mockLibrary.playlists.find(p => p.id === payload.id);
    if (list) list.name = payload.name;
    return snapshotLibrary();
  });
  ipcHandlers.set('playlist:delete', payload => {
    const idx = mockLibrary.playlists.findIndex(p => p.id === payload.id);
    if (idx >= 0) mockLibrary.playlists.splice(idx, 1);
    return snapshotLibrary();
  });
  ipcHandlers.set('playlist:moveItem', payload => {
    const list = mockLibrary.playlists.find(p => p.id === payload.id);
    if (list && Array.isArray(list.trackIds)) {
      const [moved] = list.trackIds.splice(payload.fromIndex, 1);
      list.trackIds.splice(payload.toIndex, 0, moved);
    }
    return snapshotLibrary();
  });
  ipcHandlers.set('library:remove', payload => {
    const removeSet = new Set(payload.ids || []);
    mockLibrary.tracks = mockLibrary.tracks.filter(track => !removeSet.has(track.id));
    for (const pl of mockLibrary.playlists) {
      pl.trackIds = (pl.trackIds || []).filter(id => !removeSet.has(id));
    }
    return snapshotLibrary();
  });
  ipcHandlers.set('lyrics:resolve', payload => ({
    trackId: payload.trackId,
    status: 'ready',
    kind: 'line',
    offsetMs: 0,
    lines: [
      {startMs: 0, endMs: 5000, text: 'Line 0', translation: '行 0'},
      {startMs: 5000, endMs: 10000, text: 'Line 1', translation: '行 1'},
      {startMs: 10000, endMs: 15000, text: 'Line 2', translation: '行 2'}
    ]
  }));
  ipcHandlers.set('lyrics:offset', payload => ({
    trackId: payload.trackId,
    status: 'ready',
    kind: 'line',
    offsetCommitted: true,
    offsetMs: payload.offsetMs,
    lines: [
      {startMs: 0, endMs: 5000, text: 'Line 0', translation: '行 0'},
      {startMs: 5000, endMs: 10000, text: 'Line 1', translation: '行 1'},
      {startMs: 10000, endMs: 15000, text: 'Line 2', translation: '行 2'}
    ]
  }));
  ipcHandlers.set('lyrics:search', () => ({results: []}));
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
  ipcHandlers.set('settings:update', payload => {
    const patch = payload?.patch || {};
    for (const [sec, vals] of Object.entries(patch)) {
      if (vals && typeof vals === 'object' && !Array.isArray(vals)) {
        mockSettings[sec] = {...(mockSettings[sec] || {}), ...vals};
      }
    }
    return plain(mockSettings);
  });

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

  function pointerClick(el, {detail = 1, pointerDown = true, ...rest} = {}) {
    if (pointerDown) {
      el.dispatchEvent(new dom.Event('pointerdown', {bubbles: true, cancelable: true, ...rest}));
    }
    el.focus();
    const ev = new dom.Event('click', {bubbles: true, cancelable: true, detail, ...rest});
    el.dispatchEvent(ev);
    return ev;
  }

  function keyboardClick(el, rest = {}) {
    el.focus();
    const ev = new dom.Event('click', {bubbles: true, cancelable: true, detail: 0, ...rest});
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
    mockLibrary,
    mockSettings,
    snapshotLibrary,
    ipcCalls,
    ipcHandlers,
    dispatchKey,
    pointerClick,
    keyboardClick,
    emitBridge(channel, data) {
      for (const handler of [...(bridgeListeners.get(channel) || [])]) handler(data);
    },
    $: id => doc.getElementById(id),
    app: () => win.StillApp,
    glass: () => win.StillGlass,
    features: () => win.StillFeatures,
    timeline: () => win.StillTimeline,
    runtime: () => win.StillRuntime
  };
}

// ============================================================================
// 1. Local Album Quick Menu, Collection Detail Overflow & Multi-Select Batch
// ============================================================================

test('1.1: local album .tile-quick-more & delegated .tile-card contextmenu open collection menu and execute ordered IPC actions', async t => {
  const tracks = [
    {id: 'a1', title: 'Song A1', artist: 'Artist A', album: 'Album Alpha', discNumber: 1, trackNumber: 1, duration: 150, valid: true, supported: true},
    {id: 'a2', title: 'Song A2', artist: 'Artist A', album: 'Album Alpha', discNumber: 1, trackNumber: 2, duration: 160, valid: true, supported: false},
    {id: 'a3', title: 'Song A3', artist: 'Artist A', album: 'Album Alpha', discNumber: 1, trackNumber: 3, duration: 170, valid: false, supported: false},
    {id: 'a4', title: 'Song A4', artist: 'Artist A', album: 'Album Alpha', discNumber: 1, trackNumber: 4, duration: 180, valid: true, supported: true},
    {id: 'b1', title: 'Song B1', artist: 'Artist B', album: 'Album Beta', discNumber: 1, trackNumber: 1, duration: 190, valid: true, supported: true}
  ];
  const h = await createHarness(t, {
    initialView: 'albums',
    tracks,
    playlists: [{id: 'pl-1', name: 'Favorites', trackIds: []}]
  });

  const cards = h.$('viewContent').querySelectorAll('.tile-card');
  assert.equal(cards.length, 2);
  const alphaCard = cards[0];
  const quickMore = alphaCard.querySelector('.tile-quick-more');
  const tileBtn = alphaCard.querySelector('.tile');
  const quickPlay = alphaCard.querySelector('.tile-quick-play');
  assert.ok(quickMore);

  // Zero direct per-card/per-button click or contextmenu listeners (delegated on #viewContent)
  for (const el of [alphaCard, quickMore, tileBtn, quickPlay]) {
    assert.equal(
      el.addEventListenerCalls.filter(c => c.type === 'click' || c.type === 'contextmenu').length,
      0
    );
  }

  // 1) Click .tile-quick-more -> opens collection menu
  h.pointerClick(quickMore);
  const menu = h.$('stillContextMenu');
  assert.equal(menu.hidden, false);
  assert.equal(h.$('stillContextMenuHeader').textContent, 'Album Alpha');
  let menuItems = menu.querySelectorAll('.ctx-item');
  assert.deepEqual(
    menuItems.map(el => el.querySelector('.ctx-label').textContent),
    ['播放', '全部加入临时队列', '全部添加到播放列表…']
  );

  // Click '播放' -> invokes player:play with full album order starting at firstPlayable
  h.ipcCalls.length = 0;
  menuItems[0].click();
  await flushMicrotasks();
  const playCall = h.ipcCalls.find(c => c.channel === 'player:play');
  assert.ok(playCall);
  assert.deepEqual(playCall.payload, {
    source: 'local',
    trackId: 'a1',
    trackIds: ['a1', 'a2', 'a3', 'a4'],
    startIndex: 0
  });
  assert.equal(menu.hidden, true);

  // 2) Dispatch contextmenu on .tile-card -> opens collection menu
  const ctxEv = new h.dom.Event('contextmenu', {bubbles: true, cancelable: true, clientX: 140, clientY: 160});
  alphaCard.dispatchEvent(ctxEv);
  assert.equal(ctxEv.defaultPrevented, true);
  assert.equal(menu.hidden, false);
  menuItems = menu.querySelectorAll('.ctx-item');

  // Click '全部加入临时队列' -> invokes queue:add with ordered playable IDs only (a1, a4)
  h.ipcCalls.length = 0;
  menuItems[1].click();
  await flushMicrotasks();
  const queueCall = h.ipcCalls.find(c => c.channel === 'queue:add');
  assert.ok(queueCall);
  assert.deepEqual(queueCall.payload, {trackIds: ['a1', 'a4']});

  // 3) Re-open and click '全部添加到播放列表…' -> invokes playlist:addTracks with ordered valid IDs (a1, a2, a4)
  h.pointerClick(quickMore);
  menuItems = menu.querySelectorAll('.ctx-item');
  menuItems[2].click();
  await flushMicrotasks();
  assert.equal(h.$('dialog').open, true);
  assert.equal(h.$('dialogTitle').textContent, '添加到播放列表');

  h.ipcCalls.length = 0;
  const plChoices = h.$('dialogBody').querySelectorAll('.menu-action');
  assert.equal(plChoices.length, 1);
  plChoices[0].click();
  await flushMicrotasks();
  const addPlCall = h.ipcCalls.find(c => c.channel === 'playlist:addTracks');
  assert.ok(addPlCall);
  assert.deepEqual(addPlCall.payload, {id: 'pl-1', trackIds: ['a1', 'a2', 'a4']});
  assert.equal(h.$('dialog').open, false);
});

test('1.2: local .collection-detail (album, artist, playlist) renders .detail-play + .detail-more inside .detail-actions', async t => {
  const tracks = [
    {id: 't1', title: 'Track 1', artist: 'Artist One', album: 'Album One', duration: 180, valid: true, supported: true},
    {id: 't2', title: 'Track 2', artist: 'Artist One', album: 'Album One', duration: 200, valid: true, supported: true}
  ];
  const h = await createHarness(t, {
    initialView: 'albums',
    tracks,
    playlists: [{id: 'pl-1', name: 'My Mix', trackIds: ['t1', 't2']}]
  });

  // 1) Album detail
  h.pointerClick(h.$('viewContent').querySelector('.tile'));
  let detailActions = h.$('viewContent').querySelector('.collection-detail .detail-actions');
  assert.ok(detailActions);
  assert.ok(detailActions.querySelector('.detail-play'));
  let moreBtn = detailActions.querySelector('.detail-more');
  assert.ok(moreBtn);
  h.pointerClick(moreBtn);
  assert.equal(h.$('stillContextMenu').hidden, false);
  assert.deepEqual(
    h.$('stillContextMenu').querySelectorAll('.ctx-label').map(n => n.textContent),
    ['播放', '全部加入临时队列', '全部添加到播放列表…']
  );
  h.app().closeContextMenu(false);

  // 2) Artist detail
  h.app().setView('artists');
  h.pointerClick(h.$('viewContent').querySelector('.list-open'));
  detailActions = h.$('viewContent').querySelector('.collection-detail .detail-actions');
  assert.ok(detailActions.querySelector('.detail-play'));
  moreBtn = detailActions.querySelector('.detail-more');
  assert.ok(moreBtn);
  h.pointerClick(moreBtn);
  assert.deepEqual(
    h.$('stillContextMenu').querySelectorAll('.ctx-label').map(n => n.textContent),
    ['播放', '全部加入临时队列', '全部添加到播放列表…']
  );
  h.ipcCalls.length = 0;
  h.$('stillContextMenu').querySelectorAll('.ctx-item')[1].click();
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'queue:add')?.payload, {trackIds: ['t1', 't2']});

  // 3) Playlist detail -> includes 重命名 & 删除列表
  h.app().setView('playlists');
  h.pointerClick(h.$('viewContent').querySelector('.list-open'));
  detailActions = h.$('viewContent').querySelector('.collection-detail .detail-actions');
  assert.ok(detailActions.querySelector('.detail-play'));
  moreBtn = detailActions.querySelector('.detail-more');
  assert.ok(moreBtn);
  h.pointerClick(moreBtn);
  let labels = h.$('stillContextMenu').querySelectorAll('.ctx-label').map(n => n.textContent);
  assert.deepEqual(labels, ['播放', '全部加入临时队列', '全部添加到播放列表…', '重命名', '删除列表']);

  // Rename via collection detail menu
  h.$('stillContextMenu').querySelectorAll('.ctx-item')[3].click();
  assert.equal(h.$('dialog').open, true);
  assert.equal(h.$('dialogTitle').textContent, '重命名列表');
  h.$('playlistNameInput').value = 'Renamed Mix';
  h.ipcCalls.length = 0;
  h.$('dialogBody').querySelector('.button.primary').click();
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'playlist:rename')?.payload, {id: 'pl-1', name: 'Renamed Mix'});
  assert.equal(h.$('sectionTitle').textContent, 'Renamed Mix');

  // Delete via collection detail menu
  moreBtn = h.$('viewContent').querySelector('.collection-detail .detail-more');
  h.pointerClick(moreBtn);
  h.$('stillContextMenu').querySelectorAll('.ctx-item')[4].click();
  assert.equal(h.$('dialog').open, true);
  assert.equal(h.$('dialogTitle').textContent, '删除列表');
  h.ipcCalls.length = 0;
  h.$('dialogBody').querySelector('.button.danger').click();
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'playlist:delete')?.payload, {id: 'pl-1'});
  assert.equal(h.app().state.detail, null);
});

test('1.3: multi-select in small library and virtualized 200-track list, #batchActionBar, context menus, Escape & clearing', async t => {
  const smallTracks = Array.from({length: 5}, (_, i) => ({
    id: `s${i}`,
    title: `Song ${i}`,
    artist: `Artist ${i}`,
    album: `Album ${i}`,
    duration: 180 + i,
    valid: true,
    supported: i !== 3
  }));
  const h = await createHarness(t, {
    initialView: 'library',
    tracks: smallTracks,
    playlists: [{id: 'pl-1', name: 'List 1', trackIds: []}]
  });

  const getRows = () => h.$('viewContent').querySelectorAll('.track-row');
  let rows = getRows();
  assert.equal(rows.length, 5);

  // Ctrl+Click on .track-play toggles .is-selected WITHOUT triggering playback
  h.ipcCalls.length = 0;
  const play0 = rows[0].querySelector('.track-play');
  h.pointerClick(play0, {ctrlKey: true});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play'), false);
  assert.equal(rows[0].classList.contains('is-selected'), true);
  assert.equal(rows[0].getAttribute('aria-selected'), 'true');
  assert.equal(h.doc.activeElement, h.$('content'));

  // Meta+Click on row 2 adds to selection
  h.pointerClick(rows[2], {metaKey: true});
  assert.equal(rows[2].classList.contains('is-selected'), true);
  const bar = h.$('batchActionBar');
  assert.ok(bar);
  assert.equal(bar.parentElement, h.$('content'));
  assert.equal(bar.hidden, false);
  assert.equal(h.$('batchActionCount').textContent, '已选 2 首');

  // Right-click unselected row 4 -> single-track openTrackMenu
  rows[4].dispatchEvent(new h.dom.Event('contextmenu', {bubbles: true, cancelable: true, clientX: 100, clientY: 120}));
  assert.equal(h.$('stillContextMenu').hidden, false);
  assert.equal(h.$('stillContextMenuHeader').textContent, 'Song 4');
  h.app().closeContextMenu(false);

  // Right-click selected row 2 (selected.size > 1) -> openMultiTrackMenu
  rows[2].dispatchEvent(new h.dom.Event('contextmenu', {bubbles: true, cancelable: true, clientX: 100, clientY: 120}));
  assert.equal(h.$('stillContextMenu').hidden, false);
  assert.equal(h.$('stillContextMenuHeader').textContent, '已选 2 首曲目');
  assert.deepEqual(
    h.$('stillContextMenu').querySelectorAll('.ctx-label').map(n => n.textContent),
    ['全部加入临时队列', '全部添加到播放列表…', '从曲目库移除']
  );
  h.app().closeContextMenu(false);

  // Batch bar: "加入队列"
  h.ipcCalls.length = 0;
  h.$('batchAddQueue').click();
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'queue:add')?.payload, {trackIds: ['s0', 's2']});
  assert.equal(bar.hidden, true);
  assert.equal(rows[0].classList.contains('is-selected'), false);

  // Select range 1..3 (includes unsupported s3) -> "加到列表" includes valid s1, s2, s3
  h.pointerClick(rows[1]);
  h.pointerClick(rows[3], {shiftKey: true});
  assert.equal(h.$('batchActionCount').textContent, '已选 3 首');
  h.$('batchAddPlaylist').click();
  assert.equal(h.$('dialog').open, true);
  h.ipcCalls.length = 0;
  h.$('dialogBody').querySelector('.menu-action').click();
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'playlist:addTracks')?.payload, {id: 'pl-1', trackIds: ['s1', 's2', 's3']});
  assert.equal(h.$('batchActionBar').hidden, true);

  // Batch bar: "移除" confirmation -> library:remove
  rows = getRows();
  h.pointerClick(rows[0]);
  h.pointerClick(rows[1], {ctrlKey: true});
  assert.equal(h.$('batchActionCount').textContent, '已选 2 首');
  h.$('batchRemoveTracks').click();
  assert.equal(h.$('dialog').open, true);
  assert.equal(h.$('dialogTitle').textContent, '移除曲目');
  h.ipcCalls.length = 0;
  h.$('dialogBody').querySelector('.button.danger').click();
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'library:remove')?.payload, {ids: ['s0', 's1']});
  assert.equal(h.$('dialog').open, false);
  assert.equal(h.$('batchActionBar').hidden, true);

  // Batch bar: "取消"
  rows = getRows();
  h.pointerClick(rows[0]);
  assert.equal(h.$('batchActionBar').hidden, false);
  h.$('batchClearSelection').click();
  assert.equal(h.$('batchActionBar').hidden, true);

  // Escape clears selection WITHOUT exiting immersive
  h.pointerClick(rows[0]);
  h.features().enterImmersive();
  await flushMicrotasks();
  assert.equal(h.app().state.immersive, true);
  assert.equal(h.$('batchActionBar').hidden, false);
  h.dispatchKey(h.$('immersive'), {key: 'Escape', code: 'Escape'});
  assert.equal(h.app().state.immersive, true);
  assert.equal(h.$('batchActionBar').hidden, true);
  h.features().leaveImmersive();

  // Clearing on view switch, detail open, search, source switch
  rows = getRows();
  h.pointerClick(rows[0]);
  assert.equal(h.$('batchActionBar').hidden, false);
  h.app().setView('albums');
  assert.equal(h.$('batchActionBar').hidden, true);

  h.pointerClick(h.$('viewContent').querySelector('.tile'));
  const detailRows = h.$('viewContent').querySelectorAll('.track-row');
  h.pointerClick(detailRows[0]);
  assert.equal(h.$('batchActionBar').hidden, false);
  h.app().openDetail({type: 'artist', key: 'Artist 2', title: 'Artist 2', subtitle: ''});
  assert.equal(h.$('batchActionBar').hidden, true);

  h.app().setView('library');
  h.pointerClick(getRows()[0]);
  assert.equal(h.$('batchActionBar').hidden, false);
  h.$('search').value = 'Song 4';
  h.dispatchKey(h.$('search'), {key: 'Enter', code: 'Enter'});
  assert.equal(h.$('batchActionBar').hidden, true);

  h.$('search').value = '';
  h.dispatchKey(h.$('search'), {key: 'Enter', code: 'Enter'});
  h.pointerClick(getRows()[0]);
  assert.equal(h.$('batchActionBar').hidden, false);
  h.app().setView('albums');
  assert.equal(h.$('batchActionBar').hidden, true);

  // Part B: Virtualized 200-track list Shift+Click across virtual window & scroll preservation
  const bigTracks = Array.from({length: 200}, (_, i) => ({
    id: `v${i}`,
    title: `Virtual ${i}`,
    artist: 'VArtist',
    album: 'VAlbum',
    duration: 200,
    valid: true,
    supported: true
  }));
  const hBig = await createHarness(t, {
    initialView: 'library',
    tracks: bigTracks,
    contentClientHeight: 400
  });
  const content = hBig.$('content');
  assert.ok(hBig.$('viewContent').querySelector('.virtual-track-list'));

  // Select row 3 near top
  const row3 = hBig.$('viewContent').querySelector('.track-row[data-track-index="3"]');
  assert.ok(row3);
  hBig.pointerClick(row3, {ctrlKey: true});
  assert.equal(row3.classList.contains('is-selected'), true);

  // Scroll down so row 150 mounts (and row 3 unmounts)
  content.scrollTop = 150 * 56 - 150;
  content.dispatchEvent(new hBig.dom.Event('scroll'));
  await hBig.clock.tickAsync(16);
  assert.equal(hBig.$('viewContent').querySelector('.track-row[data-track-index="3"]'), null);
  const row150 = hBig.$('viewContent').querySelector('.track-row[data-track-index="150"]');
  assert.ok(row150);

  // Shift+Click row 150 -> contiguous range 3..150 (148 tracks)
  hBig.pointerClick(row150, {shiftKey: true});
  assert.equal(row150.classList.contains('is-selected'), true);
  assert.equal(hBig.$('batchActionCount').textContent, '已选 148 首');

  // Scroll to bottom (row 195, outside selection) then back to top (row 5, inside selection)
  content.scrollTop = 195 * 56 - 200;
  content.dispatchEvent(new hBig.dom.Event('scroll'));
  await hBig.clock.tickAsync(16);
  const row195 = hBig.$('viewContent').querySelector('.track-row[data-track-index="195"]');
  assert.ok(row195);
  assert.equal(row195.classList.contains('is-selected'), false);

  content.scrollTop = 0;
  content.dispatchEvent(new hBig.dom.Event('scroll'));
  await hBig.clock.tickAsync(16);
  const remounted3 = hBig.$('viewContent').querySelector('.track-row[data-track-index="3"]');
  const remounted10 = hBig.$('viewContent').querySelector('.track-row[data-track-index="10"]');
  const remounted2 = hBig.$('viewContent').querySelector('.track-row[data-track-index="2"]');
  assert.equal(remounted3.classList.contains('is-selected'), true);
  assert.equal(remounted3.getAttribute('aria-selected'), 'true');
  assert.equal(remounted10.classList.contains('is-selected'), true);
  assert.equal(remounted2.classList.contains('is-selected'), false);
});

test('1.4: Ctrl/Meta/Shift/drag-handle dblclick guards and standby collection menu vs queue predicates', async t => {
  const tracks = [
    {id: 't0', title: 'Track 0', artist: 'Artist A', album: 'Album A', duration: 180, valid: true, supported: true},
    {id: 't1', title: 'Track 1', artist: 'Artist A', album: 'Album A', duration: 200, valid: true, supported: true}
  ];
  const h = await createHarness(t, {
    initialView: 'playlists',
    tracks,
    playlists: [{id: 'pl-1', name: 'Ordered', trackIds: ['t0', 't1']}]
  });

  // 1) Ctrl/Meta/Shift+dblclick and .track-drag-handle dblclick must NOT trigger player:play
  h.pointerClick(h.$('viewContent').querySelector('.list-open'));
  const row0 = h.$('viewContent').querySelector('.track-row');
  const handle0 = row0.querySelector('.track-drag-handle');
  assert.ok(handle0);
  h.ipcCalls.length = 0;
  for (const mod of [{ctrlKey: true}, {metaKey: true}, {shiftKey: true}]) {
    row0.dispatchEvent(new h.dom.Event('dblclick', {bubbles: true, cancelable: true, ...mod}));
  }
  handle0.dispatchEvent(new h.dom.Event('dblclick', {bubbles: true, cancelable: true}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play'), false);

  // Plain dblclick on .track-row DOES trigger player:play
  row0.dispatchEvent(new h.dom.Event('dblclick', {bubbles: true, cancelable: true}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:play'), true);

  // 2) Standby on-demand: collection menu enables '播放' via localCanPlayTarget() while queue actions require localAvailable()
  const hStandby = await createHarness(t, {
    initialView: 'albums',
    tracks,
    player: {available: false, source: 'local', state: 'stopped'},
    sources: {
      local: {
        status: 'standby',
        available: false,
        backendReachable: false,
        capabilities: {playback: true, canStartOnDemand: true}
      }
    }
  });

  hStandby.pointerClick(hStandby.$('viewContent').querySelector('.tile-quick-more'));
  let items = hStandby.$('stillContextMenu').querySelectorAll('.ctx-item');
  assert.equal(items[0].disabled, false); // 播放
  assert.equal(items[1].disabled, true);  // 全部加入临时队列
  hStandby.app().closeContextMenu(false);

  hStandby.pointerClick(hStandby.$('viewContent').querySelector('.tile'));
  hStandby.pointerClick(hStandby.$('viewContent').querySelector('.collection-detail .detail-more'));
  items = hStandby.$('stillContextMenu').querySelectorAll('.ctx-item');
  assert.equal(items[0].disabled, false); // 播放
  assert.equal(items[1].disabled, true);  // 全部加入临时队列
  hStandby.app().closeContextMenu(false);

  hStandby.app().setView('library');
  hStandby.pointerClick(hStandby.$('viewContent').querySelector('.track-row'));
  assert.equal(hStandby.$('batchAddQueue').disabled, true);
});

// ============================================================================
// 2. Local Playlist Drag-and-Drop Reorder
// ============================================================================

test('2.1: playlist detail drag-and-drop uses delegated listeners, computes exact toIndex, cleans classes, and preserves menu move actions', async t => {
  const tracks = Array.from({length: 5}, (_, i) => ({
    id: `t${i}`,
    title: `Track ${i}`,
    artist: 'Artist',
    album: 'Album',
    duration: 180,
    valid: true,
    supported: true
  }));
  const h = await createHarness(t, {
    initialView: 'playlists',
    tracks,
    playlists: [{id: 'pl-1', name: 'Ordered List', trackIds: ['t0', 't1', 't2', 't3', 't4']}]
  });

  h.pointerClick(h.$('viewContent').querySelector('.list-open'));
  const getRows = () => h.$('viewContent').querySelectorAll('.track-row');
  let rows = getRows();
  assert.equal(rows.length, 5);

  // Verify .is-draggable, draggable = true, .track-drag-handle (<use href="#i-grip">), ZERO per-row drag listeners
  for (const row of rows) {
    assert.equal(row.classList.contains('is-draggable'), true);
    assert.equal(row.draggable, true);
    assert.equal(row.querySelector('.track-drag-handle use')?.getAttribute('href'), '#i-grip');
    assert.equal(
      row.addEventListenerCalls.filter(c => c.type.startsWith('drag')).length,
      0
    );
  }

  // Drag row 0 -> drop after row 2 (bottom half -> toIndex = 2)
  const dt1 = createDataTransfer();
  rows[0].dispatchEvent(new h.dom.Event('dragstart', {bubbles: true, cancelable: true, dataTransfer: dt1}));
  assert.equal(rows[0].classList.contains('is-dragging'), true);
  assert.equal(dt1.getData('text/plain'), '0');
  assert.equal(dt1.effectAllowed, 'move');

  // dragover on row 1 then dragleave to outside clears .drop-before/.drop-after; inside-child dragleave keeps it
  const rect1 = rows[1].getBoundingClientRect();
  rows[1].dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rect1.top + 10, dataTransfer: dt1}));
  assert.equal(rows[1].classList.contains('drop-before'), true);
  rows[1].dispatchEvent(new h.dom.Event('dragleave', {bubbles: true, relatedTarget: rows[1].querySelector('.track-play')}));
  assert.equal(rows[1].classList.contains('drop-before'), true);
  rows[1].dispatchEvent(new h.dom.Event('dragleave', {bubbles: true, relatedTarget: rows[2]}));
  assert.equal(rows[1].classList.contains('drop-before'), false);

  const rect2 = rows[2].getBoundingClientRect();
  const over2 = new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rect2.top + 42, dataTransfer: dt1});
  rows[2].dispatchEvent(over2);
  assert.equal(over2.defaultPrevented, true);
  assert.equal(dt1.dropEffect, 'move');
  assert.equal(rows[2].classList.contains('drop-after'), true);
  assert.equal(rows[2].classList.contains('drop-before'), false);

  h.ipcCalls.length = 0;
  const drop2 = new h.dom.Event('drop', {bubbles: true, cancelable: true, clientY: rect2.top + 42, dataTransfer: dt1});
  rows[2].dispatchEvent(drop2);
  assert.equal(drop2.defaultPrevented, true);
  assert.equal(rows[0].classList.contains('is-dragging'), false);
  assert.equal(rows[2].classList.contains('drop-after'), false);
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'playlist:moveItem')?.payload, {
    id: 'pl-1',
    fromIndex: 0,
    toIndex: 2
  });
  assert.deepEqual(h.mockLibrary.playlists[0].trackIds, ['t1', 't2', 't0', 't3', 't4']);

  // Drag row 3 -> drop before row 1 (top half -> toIndex = 1)
  rows = getRows();
  const dt2 = createDataTransfer();
  rows[3].dispatchEvent(new h.dom.Event('dragstart', {bubbles: true, cancelable: true, dataTransfer: dt2}));
  const r1 = rows[1].getBoundingClientRect();
  rows[1].dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: r1.top + 10, dataTransfer: dt2}));
  assert.equal(rows[1].classList.contains('drop-before'), true);
  h.ipcCalls.length = 0;
  rows[1].dispatchEvent(new h.dom.Event('drop', {bubbles: true, cancelable: true, clientY: r1.top + 10, dataTransfer: dt2}));
  assert.equal(rows[3].classList.contains('is-dragging'), false);
  assert.equal(rows[1].classList.contains('drop-before'), false);
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'playlist:moveItem')?.payload, {
    id: 'pl-1',
    fromIndex: 3,
    toIndex: 1
  });

  // dragend cleans up classes if canceled without drop
  rows = getRows();
  rows[0].dispatchEvent(new h.dom.Event('dragstart', {bubbles: true, cancelable: true, dataTransfer: createDataTransfer()}));
  rows[2].dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rows[2].getBoundingClientRect().top + 42, dataTransfer: createDataTransfer()}));
  assert.equal(rows[0].classList.contains('is-dragging'), true);
  assert.equal(rows[2].classList.contains('drop-after'), true);
  rows[0].dispatchEvent(new h.dom.Event('dragend', {bubbles: true}));
  assert.equal(rows[0].classList.contains('is-dragging'), false);
  assert.equal(rows[2].classList.contains('drop-after'), false);

  // Preserves existing menu "在原列表中上移" / "在原列表中下移"
  rows = getRows();
  h.pointerClick(rows[1].querySelector('.row-action'));
  const ctxItems = h.$('stillContextMenu').querySelectorAll('.ctx-item');
  const upItem = ctxItems.find(el => el.querySelector('.ctx-label').textContent === '在原列表中上移');
  const downItem = ctxItems.find(el => el.querySelector('.ctx-label').textContent === '在原列表中下移');
  assert.ok(upItem && !upItem.disabled);
  assert.ok(downItem && !downItem.disabled);
  h.ipcCalls.length = 0;
  upItem.click();
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'playlist:moveItem')?.payload, {
    id: 'pl-1',
    fromIndex: 1,
    toIndex: 0
  });
});

test('2.2: playlist drag-and-drop stale-order guard and disabled when sort !== order, search non-empty, or readOnly', async t => {
  const tracks = [
    {id: 't0', title: 'Alpha', artist: 'A', album: 'Alb', duration: 180, valid: true, supported: true},
    {id: 't1', title: 'Beta', artist: 'B', album: 'Alb', duration: 200, valid: true, supported: true},
    {id: 't2', title: 'Gamma', artist: 'C', album: 'Alb', duration: 220, valid: true, supported: true}
  ];
  const h = await createHarness(t, {
    initialView: 'playlists',
    tracks,
    playlists: [{id: 'pl-1', name: 'Ordered', trackIds: ['t0', 't1', 't2']}]
  });

  h.pointerClick(h.$('viewContent').querySelector('.list-open'));

  // 1) Stale-order guard: playlist trackIds changed between dragstart and drop
  let rows = h.$('viewContent').querySelectorAll('.track-row');
  const dt = createDataTransfer();
  rows[0].dispatchEvent(new h.dom.Event('dragstart', {bubbles: true, cancelable: true, dataTransfer: dt}));
  assert.equal(rows[0].classList.contains('is-dragging'), true);

  // Simulate library playlist change arriving mid-drag
  h.mockLibrary.playlists[0].trackIds = ['t2', 't1', 't0'];
  h.emitBridge('library', h.snapshotLibrary());

  h.ipcCalls.length = 0;
  const targetRow = h.$('viewContent').querySelectorAll('.track-row')[2];
  const rect = targetRow.getBoundingClientRect();
  targetRow.dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rect.top + 42, dataTransfer: dt}));
  targetRow.dispatchEvent(new h.dom.Event('drop', {bubbles: true, cancelable: true, clientY: rect.top + 42, dataTransfer: dt}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'playlist:moveItem'), false);
  assert.equal(h.$('toast').hidden, false);
  assert.match(h.$('toast').textContent, /播放列表已改变/);

  // 2) Disabled when sort !== 'order'
  h.$('sortSelect').value = 'title';
  h.$('sortSelect').dispatchEvent(new h.dom.Event('change', {bubbles: true}));
  rows = h.$('viewContent').querySelectorAll('.track-row');
  for (const row of rows) {
    assert.equal(row.classList.contains('is-draggable'), false);
    assert.notEqual(row.draggable, true);
    assert.equal(row.querySelector('.track-drag-handle'), null);
  }
  h.$('sortSelect').value = 'order';
  h.$('sortSelect').dispatchEvent(new h.dom.Event('change', {bubbles: true}));

  // 3) Disabled when search query is non-empty
  h.$('search').value = 'Alpha';
  h.dispatchKey(h.$('search'), {key: 'Enter', code: 'Enter'});
  rows = h.$('viewContent').querySelectorAll('.track-row');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].classList.contains('is-draggable'), false);
  assert.notEqual(rows[0].draggable, true);
  assert.equal(rows[0].querySelector('.track-drag-handle'), null);
  h.$('search').value = '';
  h.dispatchKey(h.$('search'), {key: 'Enter', code: 'Enter'});

  // 4) Disabled when library is readOnly
  h.mockLibrary.status = {readOnly: true};
  h.emitBridge('library', h.snapshotLibrary());
  rows = h.$('viewContent').querySelectorAll('.track-row');
  for (const row of rows) {
    assert.equal(row.classList.contains('is-draggable'), false);
    assert.notEqual(row.draggable, true);
    assert.equal(row.querySelector('.track-drag-handle'), null);
  }
});

test('2.3: detached sourceRow dragend, window blur, self-hover guard, and dragleave targetIndex reset', async t => {
  const tracks = Array.from({length: 4}, (_, i) => ({
    id: `t${i}`,
    title: `Track ${i}`,
    artist: 'Artist',
    album: 'Album',
    duration: 180,
    valid: true,
    supported: true
  }));
  const h = await createHarness(t, {
    initialView: 'playlists',
    tracks,
    playlists: [{id: 'pl-1', name: 'Ordered', trackIds: ['t0', 't1', 't2', 't3']}]
  });

  h.pointerClick(h.$('viewContent').querySelector('.list-open'));
  const getRows = () => h.$('viewContent').querySelectorAll('.track-row');
  let rows = getRows();

  // 1) Self-hover clears any prior drop indicator without painting .drop-before/.drop-after on dragged row,
  //    and dragleave resets targetIndex so dropping onto #viewContent does nothing
  rows[0].dispatchEvent(new h.dom.Event('dragstart', {bubbles: true, cancelable: true, dataTransfer: createDataTransfer()}));
  rows[1].dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rows[1].getBoundingClientRect().top + 10, dataTransfer: createDataTransfer()}));
  assert.equal(rows[1].classList.contains('drop-before'), true);

  rows[0].dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rows[0].getBoundingClientRect().top + 10, dataTransfer: createDataTransfer()}));
  assert.equal(rows[0].classList.contains('drop-before'), false);
  assert.equal(rows[0].classList.contains('drop-after'), false);
  assert.equal(rows[1].classList.contains('drop-before'), false);

  rows[2].dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rows[2].getBoundingClientRect().top + 42, dataTransfer: createDataTransfer()}));
  assert.equal(rows[2].classList.contains('drop-after'), true);
  rows[2].dispatchEvent(new h.dom.Event('dragleave', {bubbles: true, relatedTarget: h.$('viewContent')}));
  assert.equal(rows[2].classList.contains('drop-after'), false);

  h.ipcCalls.length = 0;
  h.$('viewContent').dispatchEvent(new h.dom.Event('drop', {bubbles: true, cancelable: true, dataTransfer: createDataTransfer()}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'playlist:moveItem'), false);

  // 2) Detached sourceRow mid-drag -> dragend on detached row clears playlistDragState
  rows = getRows();
  const detachedRow = rows[0];
  detachedRow.dispatchEvent(new h.dom.Event('dragstart', {bubbles: true, cancelable: true, dataTransfer: createDataTransfer()}));
  assert.equal(detachedRow.classList.contains('is-dragging'), true);

  h.mockLibrary.playlists[0].trackIds = ['t2', 't1', 't0', 't3'];
  h.emitBridge('library', h.snapshotLibrary());
  assert.equal(detachedRow.isConnected, false);

  detachedRow.dispatchEvent(new h.dom.Event('dragend', {bubbles: true}));
  h.ipcCalls.length = 0;
  assert.equal(h.$('toast').hidden, true);
  h.$('viewContent').dispatchEvent(new h.dom.Event('drop', {bubbles: true, cancelable: true, dataTransfer: createDataTransfer()}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'playlist:moveItem'), false);
  assert.equal(h.$('toast').hidden, true);

  // 3) window blur mid-drag clears playlistDragState & classes
  rows = getRows();
  rows[0].dispatchEvent(new h.dom.Event('dragstart', {bubbles: true, cancelable: true, dataTransfer: createDataTransfer()}));
  rows[2].dispatchEvent(new h.dom.Event('dragover', {bubbles: true, cancelable: true, clientY: rows[2].getBoundingClientRect().top + 42, dataTransfer: createDataTransfer()}));
  assert.equal(rows[0].classList.contains('is-dragging'), true);
  assert.equal(rows[2].classList.contains('drop-after'), true);

  h.win.dispatchEvent(new h.dom.Event('blur'));
  assert.equal(rows[0].classList.contains('is-dragging'), false);
  assert.equal(rows[2].classList.contains('drop-after'), false);

  h.ipcCalls.length = 0;
  h.$('viewContent').dispatchEvent(new h.dom.Event('drop', {bubbles: true, cancelable: true, dataTransfer: createDataTransfer()}));
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'playlist:moveItem'), false);
  assert.equal(h.$('toast').hidden, true);
});

// ============================================================================
// 3. Immersive Cabin Quick Lyric Toolbar & features Exports
// ============================================================================

test('3.1: cabin header omits quick lyric toolbar & features exports remain intact', async t => {
  const lyricDoc = {
    trackId: 't1',
    status: 'ready',
    kind: 'line',
    offsetMs: 0,
    lines: [{startMs: 0, endMs: 5000, text: 'Hello', translation: '你好'}]
  };
  const h = await createHarness(t, {
    ipcOverrides: {
      'lyrics:resolve': () => plain(lyricDoc)
    }
  });

  // Verify required features exports
  const feat = h.features();
  for (const name of [
    'showQueue',
    'showAudioSettings',
    'choosePlaylistForTracks',
    'confirmRemoveTracks',
    'addTracksToQueue',
    'openCollectionMenu',
    'openMultiTrackMenu',
    'getAudioOutputLabel'
  ]) {
    assert.equal(typeof feat[name], 'function', `features.${name} must be exported`);
  }

  feat.enterImmersive();
  await flushMicrotasks();

  for (const removedId of [
    'cabinLyricTools',
    'cabinToggleTranslation',
    'cabinOffsetGroup',
    'cabinOffsetEarlier',
    'cabinOffsetValue',
    'cabinOffsetLater',
    'cabinFindLyrics',
    'lyricsSource'
  ]) {
    assert.equal(h.$(removedId), null, `#${removedId} should be removed from immersive lyrics page`);
  }

  // Cabin tabs still switch cleanly between Lyrics and Queue
  assert.equal(h.$('lyricsColumn').hidden, false);
  assert.equal(h.$('cabinQueueBody').hidden, true);
  h.pointerClick(h.$('cabinQueue'));
  assert.equal(h.$('lyricsColumn').hidden, true);
  assert.equal(h.$('cabinQueueBody').hidden, false);
  h.pointerClick(h.$('cabinLyrics'));
  assert.equal(h.$('lyricsColumn').hidden, false);
  assert.equal(h.$('cabinQueueBody').hidden, true);
});

// ============================================================================
// 4. Footer Quick Buttons, Wheel Volume, Remaining Time, Shortcuts, Locate & Search
// ============================================================================

test('4.1: #footerQueueButton, #footerAudioOutput tooltip updates (local, audio:select), and #queueButton uniqueness', async t => {
  const outputs = [
    {id: 'out-1', name: 'Built-in Speakers', typeName: 'Shared'},
    {id: 'out-2', name: 'USB DAC', typeName: 'WASAPI'}
  ];
  let selectedId = 'out-1';
  const h = await createHarness(t, {
    sources: {
      local: {
        available: true,
        backendReachable: true,
        capabilities: {playback: true},
        outputConnection: {status: 'connected', output: {id: 'out-1', name: 'Built-in Speakers'}}
      }
    },
    ipcOverrides: {
      'audio:outputs': () => ({outputs, selected: outputs.find(o => o.id === selectedId)}),
      'audio:details': () => ({backendReachable: true, selection: outputs.find(o => o.id === selectedId)}),
      'audio:select': payload => {
        selectedId = payload.id;
        const chosen = outputs.find(o => o.id === selectedId);
        return {selected: chosen, outputConnection: {status: 'connected', output: chosen}};
      }
    }
  });

  assert.ok(h.$('queueButton'));
  assert.ok(h.$('settingsPlaybackControls').contains(h.$('queueButton')));
  assert.ok(h.$('footerQueueButton'));
  assert.equal(h.$('footerAudioOutput').dataset.tooltip, '音频输出：Built-in Speakers');

  // #footerQueueButton toggles non-blocking right slide-over Queue drawer
  h.pointerClick(h.$('footerQueueButton'));
  await flushMicrotasks();
  assert.equal(h.$('stillDrawer').hidden, false);
  assert.equal(h.$('dialog').open, false);
  assert.equal(h.$('drawerTabQueue').getAttribute('aria-selected'), 'true');
  h.pointerClick(h.$('footerQueueButton'));
  assert.equal(h.$('stillDrawer').hidden, true);

  // #footerAudioOutput opens audio settings on audio tab & updates tooltip after audio:select
  h.pointerClick(h.$('footerAudioOutput'));
  await flushMicrotasks();
  assert.equal(h.$('dialog').open, true);
  assert.equal(h.$('dialogTitle').textContent, '音频与设置');
  assert.equal(h.$('settings-tab-audio').getAttribute('aria-selected'), 'true');
  assert.equal(h.$('settings-pane-audio').hidden, false);

  const select = h.$('outputSelect');
  assert.ok(select);
  select.value = 'out-2';
  select.dispatchEvent(new h.dom.Event('change', {bubbles: true}));
  await flushMicrotasks();
  assert.equal(h.$('footerAudioOutput').dataset.tooltip, '音频输出：USB DAC');
  h.app().closeDialog();
});

test('4.2: wheel on #volumeControl adjusts volume +/-0.05 clamped [0,1], debounces ~80ms, ignores disabled, cancels on dispose', async t => {
  const h = await createHarness(t, {
    player: {volume: 0.95}
  });
  const volControl = h.$('volumeControl');
  const volInput = h.$('volume');
  const readout = h.$('volumeReadout');

  // Wheel up (+0.05 -> 1.00) and wheel up again (clamped at 1.00)
  const w1 = new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: -100});
  volControl.dispatchEvent(w1);
  assert.equal(w1.defaultPrevented, true);
  assert.equal(volInput.value, '1');
  assert.equal(readout.textContent, '100%');
  assert.equal(volControl.classList.contains('is-dragging'), true);

  volControl.dispatchEvent(new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: -100}));
  assert.equal(volInput.value, '1');

  // Debounced player:volume not yet sent before 80ms
  h.ipcCalls.length = 0;
  await h.clock.tickAsync(79);
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:volume'), false);
  await h.clock.tickAsync(1);
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'player:volume')?.payload, {volume: 1});

  // Multiple wheel down ticks within 80ms collapse into single IPC
  h.ipcCalls.length = 0;
  volControl.dispatchEvent(new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: 100}));
  volControl.dispatchEvent(new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: 100}));
  assert.equal(volInput.value, '0.9');
  assert.equal(readout.textContent, '90%');
  await h.clock.tickAsync(80);
  const volCalls = h.ipcCalls.filter(c => c.channel === 'player:volume');
  assert.equal(volCalls.length, 1);
  assert.deepEqual(volCalls[0].payload, {volume: 0.9});

  // Clamped at 0
  volInput.value = '0.02';
  volControl.dispatchEvent(new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: 100}));
  assert.equal(volInput.value, '0');
  await h.clock.tickAsync(80);

  // Disabled volume ignores wheel
  h.mockPlayer.available = false;
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  assert.equal(volInput.disabled, true);
  h.ipcCalls.length = 0;
  const wDisabled = new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: -100});
  volControl.dispatchEvent(wDisabled);
  assert.equal(wDisabled.defaultPrevented, false);
  await h.clock.tickAsync(100);
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:volume'), false);

  // Re-enable, verify wheel followed within 80ms by #volumeMute click cancels stale wheel debounce,
  // and verify app.dispose() cancels pending wheel timer
  h.mockPlayer.available = true;
  h.mockPlayer.volume = 0.5;
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});

  volControl.dispatchEvent(new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: -100}));
  assert.equal(volInput.value, '0.55');
  await h.clock.tickAsync(30);
  h.ipcCalls.length = 0;
  h.pointerClick(h.$('volumeMute'));
  await flushMicrotasks();
  await h.clock.tickAsync(100);
  assert.deepEqual(
    h.ipcCalls.filter(c => c.channel === 'player:volume').map(c => c.payload),
    [{volume: 0}]
  );
  assert.equal(volInput.value, '0');
  assert.equal(h.$('volumeMute').getAttribute('aria-pressed'), 'true');

  h.pointerClick(h.$('volumeMute'));
  await flushMicrotasks();
  h.ipcCalls.length = 0;
  volControl.dispatchEvent(new h.dom.Event('wheel', {bubbles: true, cancelable: true, deltaY: -100}));
  h.app().dispose();
  await h.clock.tickAsync(120);
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:volume'), false);
});

test('4.3: #duration toggles total <-> remaining time on click, ticks, and seek input, and releases pointer focus for Space', async t => {
  const h = await createHarness(t, {
    player: {position: 45, duration: 180, state: 'playing'}
  });
  const dur = h.$('duration');
  assert.equal(dur.tagName, 'BUTTON');
  assert.equal(dur.textContent, '3:00');
  assert.equal(dur.getAttribute('aria-pressed'), 'false');

  // Pointer click toggles to remaining time (-2:15) and releases focus to #content
  h.pointerClick(dur);
  assert.equal(dur.textContent, '-2:15');
  assert.equal(dur.getAttribute('aria-pressed'), 'true');
  assert.equal(h.doc.activeElement, h.$('content'));

  // Space still toggles play/pause after clicking #duration
  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.activeElement, {key: ' ', code: 'Space'});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:toggle'), true);

  // Live position tick updates remaining time
  h.mockPlayer.position = 60;
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  assert.equal(dur.textContent, '-2:00');

  // Seek input updates remaining time live
  const seek = h.$('seek');
  seek.value = '120';
  seek.dispatchEvent(new h.dom.Event('input', {bubbles: true}));
  assert.equal(dur.textContent, '-1:00');

  // Click again toggles back to total duration
  h.pointerClick(dur);
  assert.equal(dur.textContent, '3:00');
  assert.equal(dur.getAttribute('aria-pressed'), 'false');
});

test('4.4: keyboard shortcuts m/M, l/L, Ctrl/Meta+ArrowLeft/Right, and guarded ArrowUp/Down volume', async t => {
  const h = await createHarness(t, {
    initialView: 'library',
    player: {volume: 0.5}
  });

  // 1) m / M toggles mute (and unmutes), ignored inside inputs/dialogs/menus
  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.body, {key: 'm', code: 'KeyM'});
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'player:volume')?.payload, {volume: 0});
  assert.equal(h.$('volumeMute').getAttribute('aria-pressed'), 'true');

  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.body, {key: 'M', code: 'KeyM'});
  await flushMicrotasks();
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'player:volume')?.payload, {volume: 0.5});

  // Ignored in input
  h.ipcCalls.length = 0;
  h.dispatchKey(h.$('search'), {key: 'm', code: 'KeyM'});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:volume'), false);

  // Ignored in dialog
  h.features().showQueue();
  await flushMicrotasks();
  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.body, {key: 'm', code: 'KeyM'});
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:volume'), false);
  h.app().closeDialog();

  // Ignored in open menu
  h.pointerClick(h.$('orderTrigger'));
  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.body, {key: 'm', code: 'KeyM'});
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:volume'), false);
  h.app().closeOrderMenu();

  // 2) l / L toggles immersive mode, ignored inside inputs/dialogs
  assert.equal(h.app().state.immersive, false);
  h.dispatchKey(h.doc.body, {key: 'l', code: 'KeyL'});
  await flushMicrotasks();
  assert.equal(h.app().state.immersive, true);

  // Ignored in dialog
  h.features().showQueue();
  await flushMicrotasks();
  h.dispatchKey(h.doc.body, {key: 'L', code: 'KeyL'});
  assert.equal(h.app().state.immersive, true);
  h.app().closeDialog();

  h.dispatchKey(h.doc.body, {key: 'L', code: 'KeyL'});
  await flushMicrotasks();
  assert.equal(h.app().state.immersive, false);

  // Ignored inside search input
  h.dispatchKey(h.$('search'), {key: 'l', code: 'KeyL'});
  assert.equal(h.app().state.immersive, false);

  // 3) Ctrl+ArrowLeft / Ctrl+ArrowRight and Meta+ArrowLeft / Meta+ArrowRight (without Alt/Shift)
  for (const mod of [{ctrlKey: true}, {metaKey: true}]) {
    h.ipcCalls.length = 0;
    h.dispatchKey(h.doc.body, {key: 'ArrowLeft', code: 'ArrowLeft', ...mod});
    await flushMicrotasks();
    assert.equal(h.ipcCalls.some(c => c.channel === 'player:previous'), true);

    h.ipcCalls.length = 0;
    h.dispatchKey(h.doc.body, {key: 'ArrowRight', code: 'ArrowRight', ...mod});
    await flushMicrotasks();
    assert.equal(h.ipcCalls.some(c => c.channel === 'player:next'), true);
  }
  // Ctrl+Shift+ArrowLeft or Ctrl+Alt+ArrowLeft must NOT trigger player:previous
  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.body, {key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true, shiftKey: true});
  h.dispatchKey(h.doc.body, {key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true, altKey: true});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:previous'), false);

  // 4) ArrowUp / ArrowDown adjusts volume +/-0.05 on document.body and #immersive,
  //    but is BLOCKED inside #content, #lyricsScroll, roving roots, menus, inputs/buttons
  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.body, {key: 'ArrowUp', code: 'ArrowUp'});
  assert.equal(h.$('volume').value, '0.55');
  await h.clock.tickAsync(80);
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'player:volume')?.payload, {volume: 0.55});

  // Blocked inside #content, #lyricsScroll, and roving root
  const blockedTargets = [
    h.$('content'),
    h.$('lyricsScroll'),
    h.$('viewContent'), // roving root
    h.$('search'),
    h.$('toggle')
  ];
  for (const target of blockedTargets) {
    h.dispatchKey(target, {key: 'ArrowDown', code: 'ArrowDown'});
    assert.equal(h.$('volume').value, '0.55');
  }

  // Also test a standalone roving root outside #content
  const customRoving = h.doc.createElement('div');
  const rovingBtn = h.doc.createElement('span');
  rovingBtn.tabIndex = 0;
  customRoving.append(rovingBtn);
  h.doc.body.append(customRoving);
  h.app().configureRoving(customRoving, [{key: 'r1', controls: [rovingBtn]}], null, 'custom', 'Custom');
  h.dispatchKey(rovingBtn, {key: 'ArrowDown', code: 'ArrowDown'});
  assert.equal(h.$('volume').value, '0.55');

  // Works on #immersive
  h.features().enterImmersive();
  await flushMicrotasks();
  h.ipcCalls.length = 0;
  h.dispatchKey(h.$('immersive'), {key: 'ArrowDown', code: 'ArrowDown'});
  assert.equal(h.$('volume').value, '0.5');
  await h.clock.tickAsync(80);
  assert.deepEqual(h.ipcCalls.find(c => c.channel === 'player:volume')?.payload, {volume: 0.5});

  // Blocked inside #lyricsScroll while immersive
  h.dispatchKey(h.$('lyricsScroll'), {key: 'ArrowUp', code: 'ArrowUp'});
  assert.equal(h.$('volume').value, '0.5');

  // Blocked inside #cabinQueueBody while immersive
  h.pointerClick(h.$('cabinQueue'));
  const queueRow = h.doc.createElement('div');
  queueRow.className = 'context-row';
  queueRow.tabIndex = 0;
  h.$('cabinQueueBody').append(queueRow);
  queueRow.focus();
  h.dispatchKey(queueRow, {key: 'ArrowUp', code: 'ArrowUp'});
  h.dispatchKey(h.$('cabinQueueBody'), {key: 'ArrowDown', code: 'ArrowDown'});
  assert.equal(h.$('volume').value, '0.5');
});

test('4.5: #locatePlayingButton visibility, clearing search, switching view, and scrolling/mounting index 300; search .is-searching + .count CSS', async t => {
  const bigTracks = Array.from({length: 350}, (_, i) => ({
    id: `t${i}`,
    title: `Track ${i}`,
    artist: `Artist ${i % 10}`,
    album: `Album ${i % 20}`,
    duration: 200,
    valid: true,
    supported: true
  }));
  const h = await createHarness(t, {
    initialView: 'albums',
    tracks: bigTracks,
    contentClientHeight: 400,
    player: {
      source: 'local',
      currentTrackId: 't300',
      currentTrack: bigTracks[300]
    }
  });

  const localLocate = h.$('locatePlayingButton');
  assert.equal(localLocate.hidden, false);

  // Set local search query -> .is-searching class toggles on #content
  h.$('search').value = 'Track 1';
  h.dispatchKey(h.$('search'), {key: 'Enter', code: 'Enter'});
  assert.equal(h.$('content').classList.contains('is-searching'), true);

  // Click #locatePlayingButton from Albums view + active search -> clears search, switches to library, mounts/scrolls index 300
  h.pointerClick(localLocate);
  assert.equal(h.app().state.query, '');
  assert.equal(h.$('search').value, '');
  assert.equal(h.$('content').classList.contains('is-searching'), false);
  assert.equal(h.app().state.view, 'library');
  const row300 = h.$('viewContent').querySelector('.track-row[data-track-index="300"]');
  assert.ok(row300);
  assert.equal(row300.classList.contains('current'), true);
  assert.ok(h.$('content').scrollTop > 0);

  // Idle hides locate button
  h.mockPlayer.currentTrackId = null;
  h.mockPlayer.currentTrack = null;
  h.mockPlayer.state = 'stopped';
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  assert.equal(localLocate.hidden, true);

  // Verify room.css reveals .count when .is-searching
  assert.match(CSS_SOURCE, /\.count\s*\{\s*display:\s*none;\s*\}/);
  assert.match(CSS_SOURCE, /#content\.is-searching\s+\.count\s*\{[^}]*display:\s*inline-flex/);
});

// ============================================================================
// 5. Toast Queue / Hover-Pause / Click-Dismiss, Glass Tooltips & CSS/HTML Audit
// ============================================================================

test('5.1: notify() toast sync display, #dialogAlert path, max-3 queue, error protection, hover pause/resume, click dismiss & dispose', async t => {
  const h = await createHarness(t);
  const toast = h.$('toast');
  const dialog = h.$('dialog');
  const dialogAlert = h.$('dialogAlert');

  // 1) Synchronous display when #toast is hidden
  assert.equal(toast.hidden, true);
  h.app().notify('First notice');
  assert.equal(toast.hidden, false);
  assert.equal(toast.textContent, 'First notice');
  assert.equal(toast.dataset.tone, undefined);

  // 2) Hover pause & resume
  await h.clock.tickAsync(2000); // 3000ms remaining
  toast.dispatchEvent(new h.dom.Event('pointerenter', {bubbles: false}));
  await h.clock.tickAsync(10000); // paused: remains visible
  assert.equal(toast.hidden, false);
  assert.equal(toast.textContent, 'First notice');
  toast.dispatchEvent(new h.dom.Event('pointerleave', {bubbles: false}));
  await h.clock.tickAsync(2999);
  assert.equal(toast.hidden, false);
  await h.clock.tickAsync(1);
  assert.equal(toast.hidden, true);

  // 3) Error protection (<1500ms) + max-3 queue (drops oldest non-error) + click to advance immediately
  h.app().notify('Critical failure', {tone: 'error', duration: 5000});
  assert.equal(toast.hidden, false);
  assert.equal(toast.textContent, 'Critical failure');
  assert.equal(toast.dataset.tone, 'error');

  await h.clock.tickAsync(200); // < 1500ms
  h.app().notify('Info 1');
  h.app().notify('Info 2');
  h.app().notify('Info 3');
  h.app().notify('Info 4'); // overflows queue of 3 -> drops Info 1
  assert.equal(toast.textContent, 'Critical failure');
  assert.equal(toast.dataset.tone, 'error');

  // Click advances immediately through queued messages
  toast.click();
  assert.equal(toast.hidden, false);
  assert.equal(toast.textContent, 'Info 2');
  assert.equal(toast.dataset.tone, undefined);

  toast.click();
  assert.equal(toast.textContent, 'Info 3');
  toast.click();
  assert.equal(toast.textContent, 'Info 4');
  toast.click();
  assert.equal(toast.hidden, true);

  // 4) #dialogAlert path when #dialog.open
  h.features().showQueue();
  await flushMicrotasks();
  assert.equal(dialog.open, true);
  h.app().notify('Dialog warning', {duration: 2500});
  assert.equal(dialogAlert.hidden, false);
  assert.equal(dialogAlert.textContent, 'Dialog warning');
  assert.equal(toast.hidden, true);
  await h.clock.tickAsync(2500);
  assert.equal(dialogAlert.hidden, true);
  h.app().closeDialog();

  // 5) app.dispose() clears toast timers/queue cleanly
  h.app().notify('Active toast');
  h.app().notify('Queued toast');
  assert.equal(toast.hidden, false);
  h.app().dispose();
  assert.equal(toast.hidden, true);
  assert.equal(toast.dataset.tone, undefined);
  await h.clock.tickAsync(10000);
  assert.equal(toast.hidden, true);
});

test('5.2: dynamic data-tooltip sync without conflicting title attr on footer/header/transport controls', async t => {
  const h = await createHarness(t, {
    sources: {
      local: {
        available: true,
        backendReachable: true,
        capabilities: {playback: true},
        outputConnection: {status: 'connected', output: {id: 'd1', name: 'Studio DAC'}}
      }
    }
  });

  const ids = ['previous', 'toggle', 'next', 'orderTrigger', 'volumeMute', 'refreshButton', 'duration', 'footerAudioOutput'];
  for (const id of ids) {
    const el = h.$(id);
    assert.ok(el, `#${id} must exist`);
    assert.ok(el.dataset.tooltip && el.dataset.tooltip.length > 0, `#${id} must have non-empty data-tooltip`);
    assert.equal(el.hasAttribute('title'), false, `#${id} must NOT have conflicting title attribute`);
  }

  // Toggle play/pause updates #toggle tooltip
  assert.equal(h.$('toggle').dataset.tooltip, '暂停');
  h.mockPlayer.state = 'paused';
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  assert.equal(h.$('toggle').dataset.tooltip, '播放');
  assert.equal(h.$('toggle').hasAttribute('title'), false);

  // Mute updates #volumeMute tooltip
  h.pointerClick(h.$('volumeMute'));
  await flushMicrotasks();
  assert.equal(h.$('volumeMute').dataset.tooltip, '恢复音量');
  assert.equal(h.$('volumeMute').hasAttribute('title'), false);

  // #duration toggle updates tooltip
  h.pointerClick(h.$('duration'));
  assert.equal(h.$('duration').dataset.tooltip, '剩余时间（点击切换总时长）');
  assert.equal(h.$('duration').hasAttribute('title'), false);

  // #footerAudioOutput synced
  assert.equal(h.$('footerAudioOutput').dataset.tooltip, '音频输出：Studio DAC');
  assert.equal(h.$('footerAudioOutput').hasAttribute('title'), false);

  // #refreshButton during & after refresh
  let resolveRefresh;
  h.ipcHandlers.set('library:refresh', () => new Promise(res => { resolveRefresh = res; }));
  h.$('refreshButton').click();
  assert.equal(h.$('refreshButton').dataset.tooltip, '正在刷新音乐库…');
  assert.equal(h.$('refreshButton').hasAttribute('title'), false);
  resolveRefresh(h.snapshotLibrary());
  await flushMicrotasks();
  assert.equal(h.$('refreshButton').dataset.tooltip, '刷新音乐库');
  assert.equal(h.$('refreshButton').hasAttribute('title'), false);
});

test('5.3: static HTML & CSS audit (unique IDs, tooltip backdrop-filter & align, @media 900px/720px landscape, scrollbar rules)', () => {
  // 1) Zero duplicate IDs in index.html; #queueButton + #footerQueueButton + all Batch 3 IDs present
  const ids = [...HTML_SOURCE.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map(m => m[1]);
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1);
  assert.deepEqual(duplicates, [], `Duplicate IDs in index.html: ${JSON.stringify(duplicates)}`);
  for (const requiredId of [
    'queueButton',
    'footerQueueButton',
    'footerAudioOutput',
    'duration',
    'locatePlayingButton'
  ]) {
    assert.equal(counts.has(requiredId), true, `Missing required ID #${requiredId}`);
  }
  assert.equal(counts.has('cabinLyricTools'), false, '#cabinLyricTools must be removed');
  assert.equal(counts.has('lyricsSource'), false, '#lyricsSource must be removed');
  assert.equal(counts.has('sourceLocal'), false, '#sourceLocal must be removed');
  assert.equal(HTML_SOURCE.includes('source-rail'), false, '.source-rail must be removed');
  assert.match(HTML_SOURCE, /<button[^>]*\bid="duration"[^>]*>/);

  // 2) [data-tooltip][data-tooltip-pos]::after has NO backdrop-filter at rest (opacity:0) and DOES on :hover/:focus-visible
  const baseTooltipMatch = CSS_SOURCE.match(/\[data-tooltip\]\[data-tooltip-pos\]::after\s*\{([^}]*)\}/);
  assert.ok(baseTooltipMatch, 'Missing [data-tooltip][data-tooltip-pos]::after base rule');
  assert.match(baseTooltipMatch[1], /opacity:\s*0/);
  assert.equal(/backdrop-filter/.test(baseTooltipMatch[1]), false, 'Base hidden tooltip must NOT apply backdrop-filter');
  assert.match(baseTooltipMatch[1], /height:\s*auto/);
  assert.match(baseTooltipMatch[1], /right:\s*auto/);
  const baseTooltipIdx = CSS_SOURCE.indexOf('[data-tooltip][data-tooltip-pos]::after');
  const rightAlignTooltipIdx = CSS_SOURCE.indexOf('[data-tooltip][data-tooltip-pos][data-tooltip-align="right"]::after');
  assert.ok(baseTooltipIdx >= 0 && rightAlignTooltipIdx > baseTooltipIdx);

  const hoverTooltipMatch = CSS_SOURCE.match(/\[data-tooltip\]\[data-tooltip-pos\]:not\(\[data-tooltip=""\]\):hover::after\s*,\s*\[data-tooltip\]\[data-tooltip-pos\]:not\(\[data-tooltip=""\]\):focus-visible::after\s*\{([^}]*)\}/);
  assert.ok(hoverTooltipMatch, 'Missing hover/focus-visible tooltip rule');
  assert.match(hoverTooltipMatch[1], /backdrop-filter\s*:/);

  // Right-edge buttons carry data-tooltip-align="right"
  for (const rightId of [
    'refreshButton',
    'audioButton',
    'locatePlayingButton',
    'listeningSearch',
    'duration',
    'orderTrigger',
    'footerQueueButton',
    'footerAudioOutput',
    'volumeMute'
  ]) {
    const tagMatch = HTML_SOURCE.match(new RegExp(`<[^>]*\\bid="${rightId}"[^>]*>`));
    assert.ok(tagMatch, `Missing element #${rightId}`);
    assert.match(tagMatch[0], /data-tooltip-align="right"/, `#${rightId} must have data-tooltip-align="right"`);
  }

  // 3) @media(max-width:900px) .topbar does not squeeze row 2 with --titlebar-inset-right
  const last900Start = CSS_SOURCE.lastIndexOf('@media(max-width:900px)');
  assert.ok(last900Start >= 0);
  const block900 = CSS_SOURCE.slice(last900Start, CSS_SOURCE.indexOf('@media(min-width:721px)', last900Start));
  const topbar900 = block900.match(/\.topbar\s*\{([^}]*)\}/);
  assert.ok(topbar900);
  assert.equal(/--titlebar-inset-right/.test(topbar900[1]), false, '@media(max-width:900px) .topbar must not apply --titlebar-inset-right padding');
  assert.match(block900, /\.topbar\s+\.navigation\s*\{[^}]*margin-right:\s*var\(--titlebar-inset-right\)/);
  assert.match(block900, /\.topbar\s+\.top-actions\s*\{[^}]*flex:\s*1\s+0\s+100%/);

  // 4) Compact landscape @media(max-width:720px) and (min-aspect-ratio:1/1) overrides body.listening:not([data-layout=portrait]) .immersive-art
  const baseWideArtIdx = CSS_SOURCE.indexOf('body.listening:not([data-layout=portrait]) .immersive-art');
  const compactLandscapeIdx = CSS_SOURCE.lastIndexOf('@media(max-width:720px) and (min-aspect-ratio:1/1)');
  assert.ok(baseWideArtIdx >= 0 && compactLandscapeIdx > baseWideArtIdx);
  const compactBlock = CSS_SOURCE.slice(compactLandscapeIdx, CSS_SOURCE.indexOf('body[data-layout=portrait] .topbar', compactLandscapeIdx));
  assert.match(compactBlock, /body\.listening:not\(\[data-layout=portrait\]\)\s+\.immersive-art\s*\{[^}]*display:\s*block/);

  // 5) .still-select-menu and .still-context-menu have NO scrollbar-width:thin and share ::-webkit-scrollbar 5px rules
  assert.equal(/scrollbar-width:\s*thin/.test(CSS_SOURCE.slice(CSS_SOURCE.indexOf('.still-select-menu'))), false);
  const thinLines = CSS_SOURCE.split('\n').filter(line => /scrollbar-width:\s*thin/.test(line));
  for (const line of thinLines) {
    assert.equal(line.includes('still-select-menu'), false);
    assert.equal(line.includes('still-context-menu'), false);
  }
  assert.match(CSS_SOURCE, /\.still-select-menu\s*,\s*\.still-context-menu\s*\{\s*scrollbar-width:\s*auto/);
  assert.match(CSS_SOURCE, /\.still-select-menu::-webkit-scrollbar\s*,\s*\.still-context-menu::-webkit-scrollbar\s*\{\s*width:\s*5px;\s*height:\s*5px;\s*\}/);
});
