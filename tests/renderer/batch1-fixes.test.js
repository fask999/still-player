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

function createDomEnvironment(clock) {
  const mutationObservers = new Set();
  const resizeObservers = new Set();
  const pendingMutations = new Set();
  let mutationFlushScheduled = false;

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

  function isAncestor(ancestor, node) {
    let cur = node?.parentNode || null;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || null;
    }
    return false;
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
    }
    addEventListener(type, listener, options) {
      if (typeof listener !== 'function') return;
      const opts = typeof options === 'boolean' ? {capture: options} : (options || {});
      const capture = Boolean(opts.capture);
      const signal = opts.signal || null;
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
  function kebabToCamel(str) {
    return str.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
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
      return 120;
    }
    get offsetHeight() {
      if (!this.isConnected || this._isEffectivelyHidden()) return 0;
      return 40;
    }
    get offsetLeft() {
      if (!this.parentElement) return 0;
      return Math.max(0, this.parentElement.children.indexOf(this)) * 80;
    }
    get clientHeight() {
      if (!this.isConnected || this._isEffectivelyHidden()) return 0;
      return 400;
    }
    getBoundingClientRect() {
      if (!this.isConnected || this._isEffectivelyHidden()) {
        return {top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0};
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
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.alt = '';
      this.loading = '';
      this.decoding = '';
    }
    get src() {
      return this._src;
    }
    set src(url) {
      this._src = String(url || '');
      if (!this._src) return;
      const expected = this._src;
      const trigger = () => {
        if (this._src !== expected) return;
        if (doc._failingImageUrls.has(expected)) {
          this.dispatchEvent(new MockEvent('error'));
          return;
        }
        this.naturalWidth = 200;
        this.naturalHeight = 200;
        this.dispatchEvent(new MockEvent('load'));
      };
      if (doc._holdImages) doc._pendingImages.push(trigger);
      else queueMicrotask(trigger);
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

  // Populate body from real index.html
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
      this.getComputedStyle = el => ({
        opacity: el?.style?.opacity || '',
        transform: 'none',
        display: el?.hidden ? 'none' : 'block',
        gridTemplateColumns: ''
      });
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
    Event: MockEvent,
    Element: MockElement,
    HTMLElement: MockHTMLElement,
    AbortController: MockAbortController,
    MutationObserver: MockMutationObserver,
    ResizeObserver: MockResizeObserver,
    mutationObservers,
    resizeObservers,
    activeMutationObservers: () => [...mutationObservers].filter(o => !o._disconnected),
    activeResizeObservers: () => [...resizeObservers].filter(o => !o._disconnected)
  };
}

async function createHarness(t, options = {}) {
  const clock = createClock();
  const dom = createDomEnvironment(clock);
  const {win, doc} = dom;

  const storage = new Map();
  const ipcCalls = [];
  const ipcHandlers = new Map();
  const bridgeListeners = new Map();
  const bridgeOnHistory = [];
  const windowEventHistory = [];
  const capturedMaps = [];
  let currentScript = null;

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
  ipcHandlers.set('player:order', payload => {
    const found = (mockPlayer.playbackOrders || []).find(item => item.id === payload.id);
    if (found) mockPlayer.playbackOrder = {...found};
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
  ipcHandlers.set('lyrics:offset', payload => ({trackId: payload.trackId, offsetCommitted: true, offsetMs: payload.offsetMs}));
  ipcHandlers.set('audio:outputs', () => ({outputs: [], selected: null}));
  ipcHandlers.set('audio:details', () => ({backendReachable: true}));
  ipcHandlers.set('app:restoreInfo', () => ({}));
  ipcHandlers.set('desktop:status', () => ({
    available: true,
    readOnly: false,
    preferences: {preventSleep: true, systemMediaControls: true, globalShortcutsEnabled: false, hotkeyToggle: '', hotkeyPrevious: '', hotkeyNext: '', hotkeyShowWindow: ''},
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

  function scriptFromStack() {
    const stack = new Error().stack || '';
    const m = stack.match(/(timeline\.js|library-state\.js|glass\.js|app\.js|features\.js|desktop-controls\.js|bootstrap\.js)/);
    return m ? m[1] : currentScript;
  }

  const still = {
    async invoke(channel, payload = {}) {
      ipcCalls.push({channel, payload: plain(payload)});
      const handler = ipcHandlers.get(channel);
      return handler ? handler(payload) : null;
    },
    on(channel, handler) {
      bridgeOnHistory.push({script: scriptFromStack(), channel});
      if (!bridgeListeners.has(channel)) bridgeListeners.set(channel, new Set());
      const set = bridgeListeners.get(channel);
      set.add(handler);
      return () => set.delete(handler);
    }
  };

  function emitBridge(channel, data) {
    for (const handler of [...(bridgeListeners.get(channel) || [])]) {
      handler(data);
    }
  }

  const rawWinAdd = win.addEventListener.bind(win);
  win.addEventListener = (type, listener, opts) => {
    windowEventHistory.push({script: scriptFromStack(), type, capture: typeof opts === 'boolean' ? opts : Boolean(opts?.capture), once: Boolean(opts?.once)});
    return rawWinAdd(type, listener, opts);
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
    __clockNow: () => clock.now(),
    __captureMaps: Boolean(options.captureMaps),
    __getScript: scriptFromStack
  });

  const context = vm.createContext(win);
  vm.runInContext(
    `Date.now = () => __clockNow();
     window.Date = Date;
     if (__captureMaps) {
       const OrigMap = Map;
       window.__capturedMaps = [];
       Map = class TrackedMap extends OrigMap {
         constructor(...args) {
           super(...args);
           window.__capturedMaps.push({script: __getScript(), map: this});
         }
       };
     }`,
    context
  );

  for (const file of SCRIPT_FILES) {
    currentScript = file;
    vm.runInContext(SCRIPTS[file], context, {filename: path.join(RENDERER_DIR, file)});
  }
  currentScript = null;

  if (options.autoBoot !== false) {
    doc.dispatchEvent(new dom.Event('DOMContentLoaded'));
    await flushMicrotasks();
  }

  if (options.captureMaps) {
    for (const entry of win.__capturedMaps || []) capturedMaps.push(entry);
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
    bridgeOnHistory,
    windowEventHistory,
    capturedMaps,
    emitBridge,
    dispatchKey,
    pointerClick,
    keyboardClick,
    $: id => doc.getElementById(id),
    app: () => win.StillApp,
    glass: () => win.StillGlass,
    features: () => win.StillFeatures,
    timeline: () => win.StillTimeline,
    runtime: () => win.StillRuntime
  };
}

// ============================================================================
// (A) Global shortcut focus hijacking (1 - 5)
// ============================================================================

test('A1: index.html has tabindex="-1" on #immersive/#content and room.css suppresses focus outline/box-shadow', async t => {
  const h = await createHarness(t, {autoBoot: false});
  assert.equal(h.$('immersive').getAttribute('tabindex'), '-1');
  assert.equal(h.$('content').getAttribute('tabindex'), '-1');

  const ruleMatches = [...CSS_SOURCE.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
  const focusRule = ruleMatches.find(([, selector]) =>
    selector.includes('#immersive:focus') &&
    selector.includes('#immersive:focus-visible') &&
    selector.includes('#content:focus') &&
    selector.includes('#content:focus-visible')
  );
  assert.ok(focusRule, 'Expected focus suppression rule for #immersive, #content in room.css');
  assert.match(focusRule[2], /outline\s*:\s*none/i);
  assert.match(focusRule[2], /box-shadow\s*:\s*none/i);
});

test('A2: enterImmersive() focuses #immersive so Space toggles playback and ArrowLeft/ArrowRight seek +/-5s without exiting', async t => {
  const h = await createHarness(t);
  h.features().enterImmersive();
  await flushMicrotasks();

  assert.equal(h.app().state.immersive, true);
  assert.equal(h.doc.activeElement, h.$('immersive'));
  assert.notEqual(h.doc.activeElement, h.$('leaveImmersive'));

  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.activeElement, {code: 'Space', key: ' '});
  await flushMicrotasks();
  assert.equal(h.app().state.immersive, true);
  assert.equal(h.ipcCalls.some(c => c.channel === 'player:toggle'), true);

  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowLeft', code: 'ArrowLeft'});
  await flushMicrotasks();
  const leftSeek = h.ipcCalls.find(c => c.channel === 'player:seek');
  assert.ok(leftSeek);
  assert.equal(leftSeek.payload.position, 25);

  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowRight', code: 'ArrowRight'});
  await flushMicrotasks();
  const rightSeek = h.ipcCalls.find(c => c.channel === 'player:seek');
  assert.ok(rightSeek);
  assert.equal(rightSeek.payload.position, 30);
  assert.equal(h.app().state.immersive, true);
});

test('A3: clicking #nowTitle or #miniCover while already immersive does not trap focus and preserves Space/Arrow shortcuts', async t => {
  const h = await createHarness(t);
  h.features().enterImmersive();
  await flushMicrotasks();
  assert.equal(h.app().state.immersive, true);

  for (const triggerId of ['nowTitle', 'miniCover']) {
    const trigger = h.$(triggerId);
    h.pointerClick(trigger);
    await flushMicrotasks();

    assert.equal(h.app().state.immersive, true);
    assert.notEqual(h.doc.activeElement, trigger);
    assert.equal(h.doc.activeElement, h.$('immersive'));

    h.ipcCalls.length = 0;
    h.dispatchKey(h.doc.activeElement, {code: 'Space', key: ' '});
    h.dispatchKey(h.doc.activeElement, {key: 'ArrowLeft', code: 'ArrowLeft'});
    h.dispatchKey(h.doc.activeElement, {key: 'ArrowRight', code: 'ArrowRight'});
    await flushMicrotasks();

    assert.equal(h.ipcCalls.filter(c => c.channel === 'player:toggle').length, 1);
    assert.equal(h.ipcCalls.filter(c => c.channel === 'player:seek').length, 2);
  }
});

test('A4: leaveImmersive() focuses #content instead of #nowTitle so Space/Arrows still work', async t => {
  const h = await createHarness(t);

  // Local browse source
  assert.equal(h.$('audioButton').parentElement, h.$('localTopActions'));
  h.features().enterImmersive();
  await flushMicrotasks();
  assert.equal(h.$('audioButton').parentElement, h.$('immersiveTopActions'));
  h.pointerClick(h.$('leaveImmersive'));
  await flushMicrotasks();

  assert.equal(h.app().state.immersive, false);
  assert.equal(h.$('audioButton').parentElement, h.$('localTopActions'));
  assert.equal(h.doc.activeElement, h.$('content'));
  assert.notEqual(h.doc.activeElement, h.$('nowTitle'));

  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.activeElement, {code: 'Space', key: ' '});
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowLeft', code: 'ArrowLeft'});
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowRight', code: 'ArrowRight'});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.filter(c => c.channel === 'player:toggle').length, 1);
  assert.deepEqual(h.ipcCalls.filter(c => c.channel === 'player:seek').map(c => c.payload.position), [25, 30]);
});

test('A5: pointer-clicking .track-play releases focus to #content while keyboard activation preserves focus and roving navigation', async t => {
  const h = await createHarness(t);

  // 1. Local trackList
  const localPlays = h.$('viewContent').querySelectorAll('.track-play');
  assert.equal(localPlays.length, 2);

  // Pointer click via detail: 1 (without pointerdown)
  h.pointerClick(localPlays[0], {detail: 1, pointerDown: false});
  await flushMicrotasks();
  assert.equal(h.doc.activeElement, h.$('content'));
  h.ipcCalls.length = 0;
  h.dispatchKey(h.doc.activeElement, {code: 'Space', key: ' '});
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowLeft', code: 'ArrowLeft'});
  h.dispatchKey(h.doc.activeElement, {key: 'ArrowRight', code: 'ArrowRight'});
  await flushMicrotasks();
  assert.equal(h.ipcCalls.filter(c => c.channel === 'player:toggle').length, 1);
  assert.equal(h.ipcCalls.filter(c => c.channel === 'player:seek').length, 2);

  // Pointer click via pointerdown + click (even with detail: 0)
  h.pointerClick(localPlays[1], {detail: 0, pointerDown: true});
  await flushMicrotasks();
  assert.equal(h.doc.activeElement, h.$('content'));

  // Keyboard activation (detail: 0, no pointerdown)
  h.keyboardClick(localPlays[0]);
  await flushMicrotasks();
  assert.equal(h.doc.activeElement, localPlays[0]);

  // Roving ArrowDown moves to next track-play; ArrowRight moves to row action button
  h.dispatchKey(localPlays[0], {key: 'ArrowDown', code: 'ArrowDown'});
  assert.equal(h.doc.activeElement, localPlays[1]);
  h.dispatchKey(localPlays[1], {key: 'ArrowRight', code: 'ArrowRight'});
  assert.equal(h.doc.activeElement.classList.contains('row-action'), true);
});

// ============================================================================
// (B) groupCache metadata-delta invalidation (6)
// ============================================================================

test('B6: metadata-only library-delta invalidates groupCache covers and updates album sort rank across view switches', async t => {
  const tracks = [
    {id: 't1', title: 'Alpha Song', artist: 'Artist A', album: 'Alpha Album', duration: 180, valid: true, supported: true},
    {id: 't2', title: 'Zebra Song', artist: 'Artist Z', album: 'Zebra Album', duration: 210, valid: true, supported: true}
  ];
  const h = await createHarness(t, {tracks, libraryRevision: 7, initialView: 'albums'});

  const getAlbumTiles = () => h.$('viewContent').querySelectorAll('.tile-card').map(card => ({
    title: card.querySelector('.tile-title')?.textContent,
    imgSrc: card.querySelector('.tile-cover img')?.src || null
  }));
  const getArtistRows = () => h.$('viewContent').querySelectorAll('.list-row').map(row => ({
    name: row.querySelector('strong')?.textContent,
    imgSrc: row.querySelector('.list-icon img')?.src || null
  }));

  // Initial albums & artists have no covers; Alpha Album precedes Zebra Album alphabetically
  assert.deepEqual(getAlbumTiles(), [
    {title: 'Alpha Album', imgSrc: null},
    {title: 'Zebra Album', imgSrc: null}
  ]);

  h.app().setView('artists');
  assert.deepEqual(getArtistRows(), [
    {name: 'Artist A', imgSrc: null},
    {name: 'Artist Z', imgSrc: null}
  ]);

  h.app().setView('library');

  const thumbUrl = `still-cover://art/${'1'.repeat(64)}.png`;
  const largeUrl = `still-cover://art/${'2'.repeat(64)}.png`;

  // Apply metadata-only delta at same revision 7
  h.emitBridge('library', {
    kind: 'library-delta',
    eventId: 'metadata:meta-1:2',
    baseRevision: 7,
    revision: 7,
    tracks: [{
      ...tracks[1],
      coverThumbnailUrl: thumbUrl,
      coverLargeUrl: largeUrl
    }],
    removedTrackIds: []
  });
  await flushMicrotasks();
  assert.equal(h.app().state.library.revision, 7);

  // Switch library -> albums -> artists -> library -> albums -> artists
  h.app().setView('albums');
  await flushMicrotasks();
  assert.deepEqual(getAlbumTiles(), [
    {title: 'Zebra Album', imgSrc: largeUrl},
    {title: 'Alpha Album', imgSrc: null}
  ]);

  h.app().setView('artists');
  await flushMicrotasks();
  assert.deepEqual(getArtistRows(), [
    {name: 'Artist A', imgSrc: null},
    {name: 'Artist Z', imgSrc: thumbUrl}
  ]);

  h.app().setView('library');
  h.app().setView('albums');
  assert.deepEqual(getAlbumTiles(), [
    {title: 'Zebra Album', imgSrc: largeUrl},
    {title: 'Alpha Album', imgSrc: null}
  ]);

  h.app().setView('artists');
  assert.deepEqual(getArtistRows(), [
    {name: 'Artist A', imgSrc: null},
    {name: 'Artist Z', imgSrc: thumbUrl}
  ]);
});

// ============================================================================
// (C) Immersive backdrop lifecycle & transitionend reliability (7 - 8)
// ============================================================================

test('C7: entering immersive loads backdrop layers and leaveImmersive / updateBackdrop(!immersive) immediately clears them', async t => {
  const cover1 = `still-cover://art/${'a'.repeat(64)}.jpg`;
  const tracks = [{id: 't1', title: 'T1', artist: 'A1', album: 'Alb', duration: 180, coverLargeUrl: cover1, valid: true, supported: true}];
  const h = await createHarness(t, {tracks});

  const layers = () => [h.$('coverBackdropA'), h.$('coverBackdropB'), h.$('coverBackdropC')];

  h.features().enterImmersive();
  await flushMicrotasks();

  assert.equal(h.doc.body.classList.contains('has-cover-backdrop'), true);
  assert.equal(layers().some(layer => layer.querySelector('img.backdrop-image')?.src === cover1), true);

  h.features().leaveImmersive();
  await flushMicrotasks();

  assert.equal(h.doc.body.classList.contains('has-cover-backdrop'), false);
  for (const layer of layers()) {
    assert.equal(layer.childNodes.length, 0);
  }

  // Re-populate and verify direct glass.updateBackdrop() when !immersive clears immediately
  h.features().enterImmersive();
  await flushMicrotasks();
  assert.equal(h.doc.body.classList.contains('has-cover-backdrop'), true);
  h.app().actions.setListening(false);
  h.glass().updateBackdrop();
  assert.equal(h.doc.body.classList.contains('has-cover-backdrop'), false);
  for (const layer of layers()) {
    assert.equal(layer.childNodes.length, 0);
  }
});

test('C8: crossfade filters transitionend by target & opacity, uses ~800ms fallback timer, and glass.dispose() cancels pending timers', async t => {
  const cover1 = `still-cover://art/${'1'.repeat(64)}.jpg`;
  const cover2 = `still-cover://art/${'2'.repeat(64)}.jpg`;
  const cover3 = `still-cover://art/${'3'.repeat(64)}.jpg`;
  const cover4 = `still-cover://art/${'4'.repeat(64)}.jpg`;
  const tracks = [
    {id: 't1', title: 'T1', artist: 'A', album: 'Alb', duration: 180, coverLargeUrl: cover1, valid: true, supported: true},
    {id: 't2', title: 'T2', artist: 'A', album: 'Alb', duration: 180, coverLargeUrl: cover2, valid: true, supported: true},
    {id: 't3', title: 'T3', artist: 'A', album: 'Alb', duration: 180, coverLargeUrl: cover3, valid: true, supported: true},
    {id: 't4', title: 'T4', artist: 'A', album: 'Alb', duration: 180, coverLargeUrl: cover4, valid: true, supported: true}
  ];
  const h = await createHarness(t, {tracks});
  const layers = () => [h.$('coverBackdropA'), h.$('coverBackdropB'), h.$('coverBackdropC')];
  const fadingLayers = () => layers().filter(layer => layer.childNodes.length > 0 && !layer.classList.contains('is-active'));

  h.features().enterImmersive();
  await flushMicrotasks();

  // Switch to Track 2 -> triggers crossfade from Track 1's layer
  h.mockPlayer.currentTrackId = 't2';
  h.mockPlayer.currentTrack = tracks[1];
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  await flushMicrotasks();

  const fading1 = fadingLayers();
  assert.equal(fading1.length, 1);
  const oldLayer1 = fading1[0];
  assert.equal(oldLayer1.childNodes.length, 1);

  // Wrong propertyName must not clear
  oldLayer1.dispatchEvent(new h.dom.Event('transitionend', {bubbles: true, propertyName: 'transform'}));
  assert.equal(oldLayer1.childNodes.length, 1);

  // Child target bubbling opacity must not clear
  oldLayer1.firstElementChild.dispatchEvent(new h.dom.Event('transitionend', {bubbles: true, propertyName: 'opacity'}));
  assert.equal(oldLayer1.childNodes.length, 1);

  // Opacity on the layer itself clears it immediately and cancels its fallback timer
  oldLayer1.dispatchEvent(new h.dom.Event('transitionend', {bubbles: true, propertyName: 'opacity'}));
  assert.equal(oldLayer1.childNodes.length, 0);
  assert.equal(h.clock.activeTimers('timeout').filter(entry => entry.delay === 800).length, 0);

  // Switch to Track 3 and omit transitionend -> ~800ms bounded fallback timer cleans up
  h.mockPlayer.currentTrackId = 't3';
  h.mockPlayer.currentTrack = tracks[2];
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  await flushMicrotasks();

  const fading2 = fadingLayers();
  assert.equal(fading2.length, 1);
  const oldLayer2 = fading2[0];
  assert.equal(oldLayer2.childNodes.length, 1);

  await h.clock.tickAsync(750);
  assert.equal(oldLayer2.childNodes.length, 1);
  await h.clock.tickAsync(50);
  assert.equal(oldLayer2.childNodes.length, 0);

  // Switch to Track 4 and call glass.dispose() -> pending ~800ms fallback timer is cancelled cleanly
  h.mockPlayer.currentTrackId = 't4';
  h.mockPlayer.currentTrack = tracks[3];
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  await flushMicrotasks();

  const timersBeforeDispose = h.clock.activeTimers('timeout').filter(entry => entry.delay === 800);
  assert.equal(timersBeforeDispose.length, 1);

  h.glass().dispose();
  const timersAfterDispose = h.clock.activeTimers('timeout').filter(entry => entry.delay === 800);
  assert.equal(timersAfterDispose.length, 0);
  await h.clock.tickAsync(1000);
});

// ============================================================================
// (D) scopedObservers & detached dialog DOM leaks (9 - 12)
// ============================================================================

test('D9: createGlassSelect and attachSlidingPill dispose() disconnect observers and remove them from scopedObservers', async t => {
  const h = await createHarness(t);

  // 1. createGlassSelect
  const host = h.doc.createElement('div');
  const select = h.doc.createElement('select');
  for (const val of ['a', 'b']) {
    const opt = h.doc.createElement('option');
    opt.value = val;
    opt.textContent = val.toUpperCase();
    select.append(opt);
  }
  host.append(select);
  h.doc.body.append(host);

  const beforeMutCount = h.dom.activeMutationObservers().length;
  const first = h.app().createGlassSelect(select);
  assert.equal(typeof first.dispose, 'function');
  assert.equal(h.dom.activeMutationObservers().length, beforeMutCount + 1);
  const mutObs = h.dom.activeMutationObservers().at(-1);

  // Mutation sync works before dispose
  select.disabled = true;
  await flushMicrotasks();
  assert.equal(first.trigger.disabled, true);

  // Cached re-call returns handle without creating another observer
  const cached = h.app().createGlassSelect(select);
  assert.equal(h.dom.activeMutationObservers().length, beforeMutCount + 1);

  // Disposing via cached handle disconnects MutationObserver once
  cached.dispose();
  assert.equal(h.dom.activeMutationObservers().length, beforeMutCount);
  assert.equal(mutObs.disconnectCount, 1);

  // Subsequent mutations no longer trigger sync
  select.disabled = false;
  await flushMicrotasks();
  assert.equal(first.trigger.disabled, true);

  // Disposing app does NOT call disconnect again (was removed from scopedObservers)
  h.app().dispose();
  assert.equal(mutObs.disconnectCount, 1);

  // 2. attachSlidingPill (on a fresh harness)
  const h2 = await createHarness(t);
  const nav = h2.doc.createElement('div');
  const item1 = h2.doc.createElement('button');
  item1.className = 'nav-item active';
  nav.append(item1);
  h2.doc.body.append(nav);

  const beforeResizeCount = h2.dom.activeResizeObservers().length;
  const sync = h2.app().attachSlidingPill(nav, '.nav-item');
  assert.equal(typeof sync, 'function');
  assert.equal(typeof sync.dispose, 'function');
  assert.equal(h2.dom.activeResizeObservers().length, beforeResizeCount + 1);
  const resObs = h2.dom.activeResizeObservers().at(-1);

  sync.dispose();
  assert.equal(h2.dom.activeResizeObservers().length, beforeResizeCount);
  assert.equal(resObs.disconnectCount, 1);

  h2.app().dispose();
  assert.equal(resObs.disconnectCount, 1);
});

test('D10: desktop-controls.js calls presetGlass.dispose() on dispose() and re-mount()', async t => {
  const h = await createHarness(t);
  const handles = [];
  const origCreateGlassSelect = h.app().createGlassSelect;
  const wrappedApp = {
    ...h.app(),
    createGlassSelect(select, opts) {
      const glass = origCreateGlassSelect(select, opts);
      let disposeCalls = 0;
      const wrapped = {
        ...glass,
        dispose() {
          disposeCalls++;
          glass.dispose();
        },
        get disposeCalls() { return disposeCalls; }
      };
      handles.push(wrapped);
      return wrapped;
    }
  };

  const controller = h.win.STILLDesktopControls.create({app: wrappedApp, bridge: h.win.still});
  const container1 = h.doc.createElement('div');
  const container2 = h.doc.createElement('div');
  h.doc.body.append(container1, container2);

  const baseObservers = h.dom.activeMutationObservers().length;
  controller.mount(container1);
  await flushMicrotasks();
  assert.equal(handles.length, 1);
  assert.equal(handles[0].disposeCalls, 0);
  assert.equal(h.dom.activeMutationObservers().length, baseObservers + 1);

  // Re-mount disposes first presetGlass before creating second
  controller.mount(container2);
  await flushMicrotasks();
  assert.equal(handles.length, 2);
  assert.equal(handles[0].disposeCalls, 1);
  assert.equal(handles[1].disposeCalls, 0);
  assert.equal(h.dom.activeMutationObservers().length, baseObservers + 1);

  // dispose() disposes current presetGlass
  controller.dispose();
  assert.equal(handles[1].disposeCalls, 1);
  assert.equal(h.dom.activeMutationObservers().length, baseObservers);
});

test('D11: clearContent disconnects observers in root and sweeps detached observers AFTER mounting children (keeping showSearch select observed)', async t => {
  const h = await createHarness(t);
  const root = h.doc.createElement('div');
  h.doc.body.append(root);

  const insideSelect = h.doc.createElement('select');
  insideSelect.append(Object.assign(h.doc.createElement('option'), {value: '1', textContent: 'One'}));
  root.append(insideSelect);
  h.app().createGlassSelect(insideSelect);
  const insideObserver = h.dom.activeMutationObservers().at(-1);

  // Unmounted detached select
  const detachedSelect = h.doc.createElement('select');
  detachedSelect.append(Object.assign(h.doc.createElement('option'), {value: 'd', textContent: 'Detached'}));
  h.app().createGlassSelect(detachedSelect);
  const detachedObserver = h.dom.activeMutationObservers().at(-1);

  // Select created inside unmounted child container, then passed to clearContent(root, child)
  const childWrap = h.doc.createElement('div');
  const childSelect = h.doc.createElement('select');
  childSelect.append(Object.assign(h.doc.createElement('option'), {value: 'n', textContent: 'New'}));
  childWrap.append(childSelect);
  const childGlass = h.app().createGlassSelect(childSelect);
  const childObserver = h.dom.activeMutationObservers().at(-1);

  h.app().clearContent(root, childWrap);

  assert.equal(insideObserver._disconnected, true);
  assert.equal(detachedObserver._disconnected, true);
  assert.equal(childObserver._disconnected, false);

  childSelect.disabled = true;
  await flushMicrotasks();
  assert.equal(childGlass.trigger.disabled, true);

  // Real features.js showSearch path via #findLyrics click
  h.$('findLyrics').click();
  await flushMicrotasks();
  const dialogSelect = h.$('dialogBody').querySelector('select');
  assert.ok(dialogSelect, 'Expected showSearch source select inside #dialogBody');
  const dialogTrigger = h.$('dialogBody').querySelector('.still-select-trigger');
  assert.ok(dialogTrigger);
  dialogSelect.disabled = true;
  await flushMicrotasks();
  assert.equal(dialogTrigger.disabled, true);
});

test('D12: closing #dialog stashes #settingsPlaybackControls and #connectionStrip back to #settingsControlsHome BEFORE clearContent(#dialogBody)', async t => {
  const h = await createHarness(t, {
    ipcOverrides: {
      'audio:outputs': () => ({
        outputs: [{id: 'out-1', typeName: 'WASAPI', name: 'Headphones'}],
        selected: {id: 'out-1', typeName: 'WASAPI', name: 'Headphones'}
      })
    }
  });

  const baseMutCount = h.dom.activeMutationObservers().length;
  const baseResizeCount = h.dom.activeResizeObservers().length;

  h.$('audioButton').click();
  await flushMicrotasks();

  assert.equal(h.$('dialog').open, true);
  assert.equal(h.$('dialogBody').contains(h.$('settingsPlaybackControls')), true);
  assert.equal(h.$('dialogBody').contains(h.$('connectionStrip')), true);
  assert.equal(h.$('settingsControlsHome').contains(h.$('queueButton')), false);
  // Output select + desktop preset select -> +2 MutationObservers; .settings-tabs no longer mounts a hidden ResizeObserver
  assert.ok(h.dom.activeMutationObservers().length >= baseMutCount + 2);
  assert.equal(h.dom.activeResizeObservers().length, baseResizeCount);

  h.$('closeDialog').click();
  await flushMicrotasks();

  assert.equal(h.$('dialog').open, false);
  assert.equal(h.$('dialogBody').children.length, 0);
  // Because getElementById only finds connected DOM nodes, these assertions prove stashing happened before clearContent
  assert.equal(h.$('settingsControlsHome').contains(h.$('settingsPlaybackControls')), true);
  assert.equal(h.$('settingsControlsHome').contains(h.$('connectionStrip')), true);
  assert.ok(h.$('queueButton'));
  assert.ok(h.$('connectionText'));
  assert.equal(h.dom.activeMutationObservers().length, baseMutCount);
  assert.equal(h.dom.activeResizeObservers().length, baseResizeCount);
});

// ============================================================================
// (E) Remaining edge-case bugs & cleanup (13 - 21)
// ============================================================================

test('E13: clicking .lyric-line after pauseFollow() seeks, restores follow, hides #resumeFollow, and calls scrollToActive() even on active line', async t => {
  const h = await createHarness(t, {
    player: {position: 6, duration: 60},
    ipcOverrides: {
      'lyrics:resolve': payload => ({
        trackId: payload.trackId,
        status: 'ready',
        kind: 'line',
        offsetMs: 0,
        lines: [
          {startMs: 0, endMs: 5000, text: 'Line 0'},
          {startMs: 5000, endMs: 10000, text: 'Line 1'},
          {startMs: 10000, endMs: 15000, text: 'Line 2'}
        ]
      })
    }
  });

  h.features().enterImmersive();
  await flushMicrotasks();

  const lyricLines = h.$('lyricsBody').querySelectorAll('.lyric-line');
  assert.equal(lyricLines.length, 3);
  assert.equal(lyricLines[1].classList.contains('active'), true);

  // Pause follow via wheel on #lyricsScroll
  h.$('lyricsScroll').dispatchEvent(new h.dom.Event('wheel', {bubbles: true}));
  assert.equal(h.$('resumeFollow').hidden, false);

  // Click line 2 (different line)
  h.ipcCalls.length = 0;
  h.$('lyricsScroll').scrollCalls.length = 0;
  lyricLines[2].click();
  await flushMicrotasks();

  const seek1 = h.ipcCalls.find(c => c.channel === 'player:seek');
  assert.ok(seek1);
  assert.equal(seek1.payload.position, 10);
  assert.equal(h.$('resumeFollow').hidden, true);
  assert.equal(lyricLines[2].classList.contains('active'), true);
  assert.equal(h.$('lyricsScroll').scrollCalls.length, 1);

  // Pause follow again, then click the ALREADY-ACTIVE line 2
  h.$('lyricsScroll').dispatchEvent(new h.dom.Event('wheel', {bubbles: true}));
  assert.equal(h.$('resumeFollow').hidden, false);

  h.ipcCalls.length = 0;
  h.$('lyricsScroll').scrollCalls.length = 0;
  lyricLines[2].click();
  await flushMicrotasks();

  const seek2 = h.ipcCalls.find(c => c.channel === 'player:seek');
  assert.ok(seek2);
  assert.equal(seek2.payload.position, 10);
  assert.equal(h.$('resumeFollow').hidden, true);
  assert.equal(lyricLines[2].classList.contains('active'), true);
  assert.equal(h.$('lyricsScroll').scrollCalls.length, 1);
});

test('E14: offsetWrites Map evicts settled entries on success, failure/rollback, and equal-to-confirmed without leaving stale overlay', async t => {
  let offsetGate = null;
  let importGate = null;
  let nextOffsetOutcome = 'commit';
  let resolveOffset = 0;

  const h = await createHarness(t, {
    captureMaps: true,
    ipcOverrides: {
      'lyrics:resolve': payload => ({
        trackId: payload.trackId,
        status: 'ready',
        kind: 'line',
        offsetMs: resolveOffset,
        lines: [{startMs: 0, endMs: 5000, text: 'Line 0'}]
      }),
      'lyrics:offset': payload => new Promise(resolve => {
        offsetGate = () => {
          if (nextOffsetOutcome === 'commit') resolve({trackId: payload.trackId, offsetCommitted: true, offsetMs: payload.offsetMs});
          else resolve({canceled: true});
        };
      }),
      'lyrics:import': payload => new Promise(resolve => {
        importGate = doc => resolve({trackId: payload.trackId, ...doc});
      })
    }
  });

  // offsetWrites is the first Map constructed in features.js
  const featuresMaps = h.capturedMaps.filter(entry => entry.script === 'features.js').map(entry => entry.map);
  assert.ok(featuresMaps.length >= 2);
  const offsetWrites = featuresMaps[0];

  h.features().enterImmersive();
  await flushMicrotasks();

  h.$('lyricsTools').click();
  await flushMicrotasks();
  const laterBtn = [...h.$('dialogBody').querySelectorAll('.lyric-timing-step')].find(btn => btn.textContent === '+100 ms');
  assert.ok(laterBtn, 'Expected +100 ms timing button in lyric settings dialog');

  // 1. Success path: start +100ms write, start lyrics:import while in-flight, settle write, then resolve import with fresh server offset
  laterBtn.click();
  assert.equal(offsetWrites.size, 1);

  h.$('importLyrics').click();
  nextOffsetOutcome = 'commit';
  offsetGate();
  await flushMicrotasks();
  assert.equal(offsetWrites.size, 0);

  importGate({status: 'ready', kind: 'line', lines: [{startMs: 0, endMs: 5000, text: 'Imported'}], offsetMs: 450});
  await flushMicrotasks();
  assert.equal(h.$('lyricOffset').value, '450');

  // 2. Failure / rollback path: start +100ms write (desired 550, confirmed 450), fail write -> evicts & no stale overlay on import
  laterBtn.click();
  assert.equal(offsetWrites.size, 1);

  h.$('importLyrics').click();
  nextOffsetOutcome = 'fail';
  offsetGate();
  await flushMicrotasks();
  assert.equal(offsetWrites.size, 0);

  importGate({status: 'ready', kind: 'line', lines: [{startMs: 0, endMs: 5000, text: 'Imported 2'}], offsetMs: 320});
  await flushMicrotasks();
  assert.equal(h.$('lyricOffset').value, '320');

  // 3. Setting offset equal to confirmed via lyric settings dialog input ("320") evicts immediately
  const applyBtn = h.$('lyricOffset').parentElement.querySelector('button');
  h.ipcCalls.length = 0;
  applyBtn.click();
  await flushMicrotasks();
  assert.equal(offsetWrites.size, 0);
  assert.equal(h.ipcCalls.some(c => c.channel === 'lyrics:offset'), false);

  // 4. Subsequent lyrics:resolve after track switch & return gets fresh server offset without stale overlay
  h.$('closeDialog').click();
  resolveOffset = 777;
  h.mockPlayer.currentTrackId = 't2';
  h.mockPlayer.currentTrack = {id: 't2', title: 'Track Two', artist: 'Artist Two', album: 'Album Two'};
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  await flushMicrotasks();
  // Return to t1
  resolveOffset = 888;
  h.mockPlayer.currentTrackId = 't1';
  h.mockPlayer.currentTrack = {id: 't1', title: 'Track One', artist: 'Artist One', album: 'Album One'};
  h.mockPlayer.revision++;
  h.app().updatePlayer({...h.mockPlayer});
  await flushMicrotasks();
  assert.equal(offsetWrites.size, 0);
  h.$('lyricsTools').click();
  await flushMicrotasks();
  assert.equal(h.$('lyricOffset').value, '888');
});

test('E15: timeline.lineIndex() handles overlapping intervals, nested lines, open-ended lines, equal-start ties, and gaps in both <=16 and >16 paths', async t => {
  const h = await createHarness(t);
  const {lineIndex} = h.timeline();

  // Build reusable overlapping block (5 lines) and test both <=16 (5 lines) and >16 (padded to 20 lines)
  function runSuite(padBeforeCount) {
    const pad = Array.from({length: padBeforeCount}, (_, idx) => ({
      startMs: idx * 200,
      endMs: idx * 200 + 100,
      text: `Pad ${idx}`
    }));
    const base = padBeforeCount * 200 + 1000;
    const lines = [
      ...pad,
      {startMs: base + 1000, endMs: base + 10000, text: 'Long outer'},     // idx + 0
      {startMs: base + 3000, endMs: base + 5000, text: 'Nested short'},    // idx + 1
      {startMs: base + 12000, endMs: null, text: 'Open-ended earlier'},    // idx + 2
      {startMs: base + 14000, endMs: base + 16000, text: 'Equal start 1'}, // idx + 3
      {startMs: base + 14000, endMs: base + 15000, text: 'Equal start 2'}, // idx + 4
      {startMs: base + 20000, endMs: base + 22000, text: 'After gap'}      // idx + 5
    ];
    const i = pad.length;

    // Gap before first overlapping line
    assert.equal(lineIndex(lines, (base + 500) / 1000, 0), -1);
    // Outer line before nested short
    assert.equal(lineIndex(lines, (base + 2000) / 1000, 0), i + 0);
    // Nested short inside outer line
    assert.equal(lineIndex(lines, (base + 4000) / 1000, 0), i + 1);
    // Back to outer line after nested short ends
    assert.equal(lineIndex(lines, (base + 7000) / 1000, 0), i + 0);
    // Gap between [10000, 12000)
    assert.equal(lineIndex(lines, (base + 11000) / 1000, 0), -1);
    // Open-ended line active before equal-start lines
    assert.equal(lineIndex(lines, (base + 13000) / 1000, 0), i + 2);
    // Equal-start ties: at 14500 both active -> later index (i+4); at 15500 i+4 ended -> i+3
    assert.equal(lineIndex(lines, (base + 14500) / 1000, 0), i + 4);
    assert.equal(lineIndex(lines, (base + 15500) / 1000, 0), i + 3);
    // After finite lines end, open-ended earlier line (i+2) is still active at 18000!
    assert.equal(lineIndex(lines, (base + 18000) / 1000, 0), i + 2);
    // Offset support: position (base+21)/1000 with offsetMs=4000 -> effective = base+17000 -> open-ended i+2
    assert.equal(lineIndex(lines, (base + 21000) / 1000, 4000), i + 2);
    // Beyond After gap (base+25000): open-ended i+2 still active
    assert.equal(lineIndex(lines, (base + 25000) / 1000, 0), i + 2);
  }

  // Path 1: <= 16 lines (linear)
  runSuite(0);
  // Path 2: > 16 lines (binary search + prefixMaxEnd)
  runSuite(15);

  // Finite-only gaps return -1 in both <= 16 and > 16 paths
  const finiteSmall = [
    {startMs: 1000, endMs: 2000, text: 'A'},
    {startMs: 5000, endMs: 6000, text: 'B'}
  ];
  assert.equal(lineIndex(finiteSmall, 0.5, 0), -1);
  assert.equal(lineIndex(finiteSmall, 3.0, 0), -1);
  assert.equal(lineIndex(finiteSmall, 7.0, 0), -1);

  const finiteLarge = Array.from({length: 20}, (_, idx) => ({
    startMs: idx * 3000 + 1000,
    endMs: idx * 3000 + 2000,
    text: `F${idx}`
  }));
  assert.equal(lineIndex(finiteLarge, 0.5, 0), -1);
  assert.equal(lineIndex(finiteLarge, 2.5, 0), -1);
  assert.equal(lineIndex(finiteLarge, 100, 0), -1);
});

test('E16: content.scrollTop resets to 0 on local search changes (debounce, Enter, Escape, #searchClear) and sort changes (#sortMenu, #sortSelect)', async t => {
  const h = await createHarness(t);
  const content = h.$('content');
  const search = h.$('search');

  // 1. Debounced scheduleSearch
  content.scrollTop = 320;
  search.value = 'Track One';
  search.dispatchEvent(new h.dom.Event('input', {bubbles: true}));
  await h.clock.tickAsync(149);
  assert.equal(content.scrollTop, 320);
  await h.clock.tickAsync(1);
  assert.equal(content.scrollTop, 0);

  // 2. Enter
  content.scrollTop = 260;
  search.value = 'Track Two';
  h.dispatchKey(search, {key: 'Enter', code: 'Enter'});
  assert.equal(content.scrollTop, 0);

  // 3. Escape
  content.scrollTop = 240;
  h.dispatchKey(search, {key: 'Escape', code: 'Escape'});
  assert.equal(search.value, '');
  assert.equal(content.scrollTop, 0);

  // 4. #searchClear click
  search.value = 'Track One';
  h.dispatchKey(search, {key: 'Enter', code: 'Enter'});
  content.scrollTop = 280;
  h.$('searchClear').click();
  assert.equal(search.value, '');
  assert.equal(content.scrollTop, 0);

  // 5. #sortMenu click
  content.scrollTop = 300;
  h.$('sortTrigger').click();
  const titleOpt = h.$('sortMenu').querySelector('[data-sort-value="title"]');
  assert.ok(titleOpt);
  titleOpt.click();
  assert.equal(h.app().state.sort, 'title');
  assert.equal(content.scrollTop, 0);

  // 6. #sortSelect change
  content.scrollTop = 310;
  h.$('sortSelect').value = 'artist';
  h.$('sortSelect').dispatchEvent(new h.dom.Event('change', {bubbles: true}));
  assert.equal(h.app().state.sort, 'artist');
  assert.equal(content.scrollTop, 0);
});

test('E17: commitPlaybackOrder preserves numeric and string order.id types via #orderMenu click and #playbackOrder select change', async t => {
  // 1. Numeric IDs
  const hNum = await createHarness(t, {
    player: {
      playbackOrders: [{id: 0, name: '顺序播放'}, {id: 2, name: '随机播放'}],
      playbackOrder: {id: 0, name: '顺序播放'}
    }
  });

  hNum.ipcCalls.length = 0;
  hNum.$('orderTrigger').click();
  const opt2 = hNum.$('orderMenu').querySelector('[data-order-id="2"]');
  assert.ok(opt2);
  opt2.click();
  await flushMicrotasks();
  const numMenuCall = hNum.ipcCalls.find(c => c.channel === 'player:order');
  assert.ok(numMenuCall);
  assert.strictEqual(numMenuCall.payload.id, 2);
  assert.equal(typeof numMenuCall.payload.id, 'number');

  hNum.ipcCalls.length = 0;
  hNum.$('playbackOrder').dispatchEvent(new hNum.dom.Event('pointerdown', {bubbles: true}));
  hNum.$('playbackOrder').value = '0';
  hNum.$('playbackOrder').dispatchEvent(new hNum.dom.Event('change', {bubbles: true}));
  await flushMicrotasks();
  const numSelectCall = hNum.ipcCalls.find(c => c.channel === 'player:order');
  assert.ok(numSelectCall);
  assert.strictEqual(numSelectCall.payload.id, 0);
  assert.equal(typeof numSelectCall.payload.id, 'number');

  // 2. String IDs
  const hStr = await createHarness(t, {
    player: {
      source: 'local',
      playbackOrders: [
        {id: 'default', name: '默认'},
        {id: 'shuffle', name: '随机'},
        {id: 'repeat-one', name: '单曲循环'}
      ],
      playbackOrder: {id: 'default', name: '默认'}
    }
  });

  hStr.ipcCalls.length = 0;
  hStr.$('orderTrigger').click();
  const optShuffle = hStr.$('orderMenu').querySelector('[data-order-id="shuffle"]');
  assert.ok(optShuffle);
  optShuffle.click();
  await flushMicrotasks();
  const strMenuCall = hStr.ipcCalls.find(c => c.channel === 'player:order');
  assert.ok(strMenuCall);
  assert.strictEqual(strMenuCall.payload.id, 'shuffle');
  assert.equal(typeof strMenuCall.payload.id, 'string');

  hStr.ipcCalls.length = 0;
  hStr.$('playbackOrder').dispatchEvent(new hStr.dom.Event('pointerdown', {bubbles: true}));
  hStr.$('playbackOrder').value = 'repeat-one';
  hStr.$('playbackOrder').dispatchEvent(new hStr.dom.Event('change', {bubbles: true}));
  await flushMicrotasks();
  const strSelectCall = hStr.ipcCalls.find(c => c.channel === 'player:order');
  assert.ok(strSelectCall);
  assert.strictEqual(strSelectCall.payload.id, 'repeat-one');
  assert.equal(typeof strSelectCall.payload.id, 'string');
});

test('E18: desktop-controls 1s panel timer runs only when armed & visible, pauses on hidden, restarts + repaints on visible, and stops on dispose', async t => {
  let desktopStatus = {
    available: true,
    readOnly: false,
    preferences: {preventSleep: true, systemMediaControls: true, globalShortcutsEnabled: false},
    sleepTimer: {status: 'idle', remainingSeconds: 0},
    power: {status: 'idle'},
    media: {status: 'idle'},
    shortcuts: {registrations: []}
  };
  const h = await createHarness(t, {
    ipcOverrides: {'desktop:status': () => desktopStatus}
  });
  // Detach #sleepTimerBadge so we measure strictly the panel timer without rail badge interval overlap
  h.$('sleepTimerBadge')?.remove();

  const controller = h.win.STILLDesktopControls.create({app: h.app(), bridge: h.win.still});
  const container = h.doc.createElement('div');
  h.doc.body.append(container);

  // 1. status !== 'armed' -> no 1s interval
  controller.mount(container);
  await flushMicrotasks();
  assert.equal(h.clock.activeTimers('interval').length, 0);

  // 2. status === 'armed' and visible -> 1s interval runs and counts down
  desktopStatus = {...desktopStatus, sleepTimer: {status: 'armed', remainingSeconds: 90}};
  h.emitBridge('desktop', desktopStatus);
  await flushMicrotasks();
  assert.equal(h.clock.activeTimers('interval').length, 1);
  assert.match(container.textContent, /1 分 30 秒/);

  await h.clock.tickAsync(2000);
  assert.match(container.textContent, /1 分 28 秒/);

  // 3. document.hidden = true -> visibilitychange stops timer
  h.doc.hidden = true;
  h.doc.dispatchEvent(new h.dom.Event('visibilitychange'));
  assert.equal(h.clock.activeTimers('interval').length, 0);

  await h.clock.tickAsync(5000);
  // Still frozen at 1:28 while hidden
  assert.match(container.textContent, /1 分 28 秒/);

  // 4. document.hidden = false -> visibilitychange restarts timer and immediately repaints elapsed remaining time
  h.doc.hidden = false;
  h.doc.dispatchEvent(new h.dom.Event('visibilitychange'));
  assert.equal(h.clock.activeTimers('interval').length, 1);
  assert.match(container.textContent, /1 分 23 秒/);

  // 5. dispose() stops timer cleanly
  controller.dispose();
  assert.equal(h.clock.activeTimers('interval').length, 0);
});

test('Desktop switches revert blocked changes without IPC or losing a shortcut draft', async t => {
  const confirmed = {available: true, readOnly: false,
    preferences: {preventSleep: false, systemMediaControls: true, globalShortcutsEnabled: true}};
  const write = Promise.withResolvers();
  const h = await createHarness(t, {
    ipcOverrides: {'desktop:status': () => confirmed, 'settings:update': () => write.promise}
  });
  let active = true;
  const controller = h.win.STILLDesktopControls.create({app: h.app(), bridge: h.win.still, isCurrent: () => active});
  t.after(() => controller.dispose());
  const container = h.doc.createElement('div');
  h.doc.body.append(container);
  controller.mount(container);
  const switches = [...container.querySelectorAll('.desktop-controls__switch input')];
  assert.equal(switches.length, 3);
  const shortcut = container.querySelector('.desktop-controls__shortcut-row input');
  const updateCount = () => h.ipcCalls.filter(({channel}) => channel === 'settings:update').length;
  const flip = input => {
    input.checked = !input.checked;
    input.dispatchEvent(new h.dom.Event('change', {bubbles: true}));
  };
  const assertBlocked = (expected, status) => {
    const count = updateCount();
    switches.forEach((input, index) => {
      assert.equal(input.checked, expected[index], status);
      flip(input);
      assert.equal(input.checked, expected[index], status);
    });
    assert.equal(updateCount(), count, status);
  };

  assertBlocked([true, true, false], 'waiting for initial status');
  await flushMicrotasks();
  shortcut.value = 'Control+Alt+P';
  shortcut.dispatchEvent(new h.dom.Event('input', {bubbles: true}));
  const count = updateCount();
  flip(switches[0]);
  assert.equal(updateCount(), count + 1);
  assertBlocked([false, true, true], 'write pending');
  assert.equal(shortcut.value, 'Control+Alt+P');
  write.resolve({});
  await flushMicrotasks();
  for (const [status, value] of [['read only', {...confirmed, readOnly: true}], ['unavailable', {...confirmed, available: false}]]) {
    h.emitBridge('desktop', value);
    assertBlocked([false, true, true], status);
    assert.equal(shortcut.value, 'Control+Alt+P', status);
  }

  h.emitBridge('desktop', confirmed);
  const panel = container.firstElementChild;
  active = false;
  flip(switches[0]);
  assert.equal(container.firstElementChild, panel, 'an inactive handler must not touch the mounted DOM');
  assert.equal(switches[0].checked, true);
  controller.dispose();
  flip(switches[1]);
  assert.equal(container.firstElementChild, null);
  assert.equal(switches[1].checked, false);
  assert.equal(updateCount(), count + 1);
});

test('E19: desktop-controls createModule registers exactly 1 bridge.on("desktop") subscription and updates rail sleep badge once per event while mounted', async t => {
  const h = await createHarness(t);

  const desktopBridgeSubs = h.bridgeOnHistory.filter(item => item.script === 'desktop-controls.js' && item.channel === 'desktop');
  assert.equal(desktopBridgeSubs.length, 1);

  let badgeUpdates = 0;
  const audioBtn = h.$('audioButton');
  const origSetAttr = audioBtn.setAttribute.bind(audioBtn);
  audioBtn.setAttribute = (name, value) => {
    if (name === 'aria-label') badgeUpdates++;
    return origSetAttr(name, value);
  };

  // Unmounted event -> updates rail sleep badge once
  badgeUpdates = 0;
  h.emitBridge('desktop', {available: true, sleepTimer: {status: 'armed', remainingSeconds: 120}});
  assert.equal(badgeUpdates, 1);
  assert.equal(h.$('sleepTimerBadge').hidden, false);

  // Open settings dialog -> mounts desktop controls
  h.$('audioButton').click();
  await flushMicrotasks();
  badgeUpdates = 0;

  // Mounted event -> updates rail sleep badge ONCE (not twice!)
  h.emitBridge('desktop', {available: true, sleepTimer: {status: 'armed', remainingSeconds: 180}});
  assert.equal(badgeUpdates, 1);

  // Close and re-open dialog (unmount + re-mount)
  h.$('closeDialog').click();
  await flushMicrotasks();
  h.$('audioButton').click();
  await flushMicrotasks();

  // Still only 1 bridge.on('desktop') subscription across all lifecycles
  const subsAfterLifecycle = h.bridgeOnHistory.filter(item => item.script === 'desktop-controls.js' && item.channel === 'desktop');
  assert.equal(subsAfterLifecycle.length, 1);

  badgeUpdates = 0;
  h.emitBridge('desktop', {available: true, sleepTimer: {status: 'idle', remainingSeconds: 0}});
  assert.equal(badgeUpdates, 1);
  assert.equal(h.$('sleepTimerBadge').hidden, true);
});

test('E20: desktop-controls acceleratorFromEvent maps all 11 event.code punctuation keys including shifted symbols', async t => {
  const h = await createHarness(t);
  const controller = h.win.STILLDesktopControls.create({app: h.app(), bridge: h.win.still});
  const container = h.doc.createElement('div');
  h.doc.body.append(container);
  controller.mount(container);
  await flushMicrotasks();

  const input = container.querySelector('.desktop-controls__shortcut-row input[type="text"]');
  assert.ok(input);

  const cases = [
    ['Minus', '_', {ctrlKey: true, shiftKey: true}, 'Control+Shift+-'],
    ['Equal', '+', {ctrlKey: true, shiftKey: true}, 'Control+Shift+='],
    ['BracketLeft', '{', {ctrlKey: true, shiftKey: true}, 'Control+Shift+['],
    ['BracketRight', '}', {ctrlKey: true, shiftKey: true}, 'Control+Shift+]'],
    ['Backslash', '|', {ctrlKey: true, shiftKey: true}, 'Control+Shift+\\'],
    ['Semicolon', ':', {ctrlKey: true, shiftKey: true}, 'Control+Shift+;'],
    ['Quote', '"', {ctrlKey: true, shiftKey: true}, "Control+Shift+'"],
    ['Comma', '<', {ctrlKey: true, shiftKey: true}, 'Control+Shift+,'],
    ['Period', '>', {ctrlKey: true, shiftKey: true}, 'Control+Shift+.'],
    ['Slash', '?', {ctrlKey: true, shiftKey: true}, 'Control+Shift+/'],
    ['Backquote', '~', {ctrlKey: true, shiftKey: true}, 'Control+Shift+`'],
    ['Minus', '-', {ctrlKey: true, altKey: true}, 'Control+Alt+-']
  ];

  for (const [code, key, mods, expected] of cases) {
    input.value = '';
    const ev = h.dispatchKey(input, {code, key, ...mods});
    assert.equal(ev.defaultPrevented, true, `Expected defaultPrevented for ${code}`);
    assert.equal(input.value, expected, `Expected ${code} (${key}) -> ${expected}`);
  }

  controller.dispose();
});

test('E21: glass.dispose() and features.dispose() clean up listeners, no duplicate beforeunload, and diagnosticsLayout() returns exact 8 keys', async t => {
  const h = await createHarness(t);

  // 1. beforeunload registrations: 0 from glass.js & features.js, 1 from bootstrap.js
  const beforeunloadRegs = h.windowEventHistory.filter(entry => entry.type === 'beforeunload');
  assert.equal(beforeunloadRegs.filter(e => e.script === 'glass.js').length, 0);
  assert.equal(beforeunloadRegs.filter(e => e.script === 'features.js').length, 0);
  assert.equal(beforeunloadRegs.filter(e => e.script === 'app.js').length, 0);
  assert.equal(beforeunloadRegs.filter(e => e.script === 'bootstrap.js').length, 1);

  // 2. diagnosticsLayout() exact 8 keys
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
  assert.equal(diag.horizontalOverflow, false);

  // 3. glass.dispose() removes all 7 #listeningDeck listeners (including capture click) and #listeningSearch click
  const deck = h.$('listeningDeck');
  const searchBtn = h.$('listeningSearch');
  assert.equal(deck.listenerCount('dragstart'), 1);
  assert.equal(deck.listenerCount('pointerdown'), 1);
  assert.equal(deck.listenerCount('pointermove'), 1);
  assert.equal(deck.listenerCount('pointerup'), 1);
  assert.equal(deck.listenerCount('pointercancel'), 1);
  assert.equal(deck.listenerCount('lostpointercapture'), 1);
  assert.equal(deck.listenerCount('click', true), 1);
  assert.equal(searchBtn.listenerCount('click'), 1);

  h.glass().dispose();

  assert.equal(deck.totalListenerCount(), 0);
  assert.equal(searchBtn.totalListenerCount(), 0);

  // Behavioral check after glass.dispose(): #listeningSearch no longer leaves immersive
  h.features().enterImmersive();
  await flushMicrotasks();
  assert.equal(h.app().state.immersive, true);
  searchBtn.click();
  assert.equal(h.app().state.immersive, true);

  // 4. features.dispose() aborts its AbortController so persistent DOM listeners stop firing
  const leaveBtn = h.$('leaveImmersive');
  const nowTitle = h.$('nowTitle');
  const miniCover = h.$('miniCover');
  const audioBtn = h.$('audioButton');
  const lyricsTools = h.$('lyricsTools');
  const findLyrics = h.$('findLyrics');
  const importLyrics = h.$('importLyrics');
  const queueBtn = h.$('queueButton');
  const cabinQueue = h.$('cabinQueue');
  const resumeFollow = h.$('resumeFollow');
  const lyricsScroll = h.$('lyricsScroll');

  assert.ok(leaveBtn.totalListenerCount() > 0);
  assert.ok(nowTitle.totalListenerCount() > 0);
  assert.ok(lyricsScroll.totalListenerCount() > 0);

  h.features().dispose();

  assert.equal(leaveBtn.totalListenerCount(), 0);
  assert.equal(nowTitle.totalListenerCount(), 0);
  assert.equal(miniCover.totalListenerCount(), 0);
  assert.equal(audioBtn.totalListenerCount(), 0);
  assert.equal(lyricsTools.totalListenerCount(), 0);
  assert.equal(findLyrics.totalListenerCount(), 0);
  assert.equal(importLyrics.totalListenerCount(), 0);
  assert.equal(queueBtn.totalListenerCount(), 0);
  assert.equal(cabinQueue.totalListenerCount(), 0);
  assert.equal(resumeFollow.totalListenerCount(), 0);
  assert.equal(lyricsScroll.totalListenerCount(), 0);

  // Clicking #leaveImmersive or #audioButton after features.dispose() has no effect
  leaveBtn.click();
  assert.equal(h.app().state.immersive, true);
  audioBtn.click();
  assert.equal(h.$('dialog').open, false);
});
