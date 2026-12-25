'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(SCRIPT_FILES.map(f => [f, fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8')]));
const drawerHelpers = require(path.join(RENDERER_DIR, 'drawer.js'));

const OCC_1 = 'a'.repeat(64);
const STREAM_LIB = '11111111-1111-4111-8111-111111111111';
const STREAM_META = '22222222-2222-4222-8222-222222222222';

async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function createFakeTimers() {
  let seq = 1;
  const tasks = new Map();
  return {
    setTimeout(fn, delay = 0) {
      const id = seq++;
      tasks.set(id, {fn, delay: Number(delay) || 0});
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    fireAtLeast(minMs) {
      const due = [...tasks.entries()].filter(([, t]) => t.delay <= minMs);
      for (const [id, t] of due) {
        tasks.delete(id);
        t.fn();
      }
      return due.length;
    },
    pendingCount: () => tasks.size
  };
}

function createDomEnv(htmlSource) {
  class MiniEvent {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      this._stopped = false;
      this.target = init.target ?? null;
      this.currentTarget = null;
      for (const [k, v] of Object.entries(init)) if (!(k in this)) this[k] = v;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this._stopped = true; }
    stopImmediatePropagation() { this._stopped = true; }
  }

  class MiniEventTarget {
    constructor() { this._listeners = new Map(); }
    addEventListener(type, fn, opts) {
      if (typeof fn !== 'function') return;
      const o = typeof opts === 'boolean' ? {capture: opts} : (opts || {});
      if (o.signal?.aborted) return;
      let list = this._listeners.get(type);
      if (!list) { list = []; this._listeners.set(type, list); }
      if (list.some(e => e.fn === fn && e.capture === Boolean(o.capture))) return;
      const rec = {fn, capture: Boolean(o.capture), once: Boolean(o.once)};
      if (o.signal) o.signal.addEventListener('abort', () => this.removeEventListener(type, fn, o));
      list.push(rec);
    }
    removeEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      const i = list.findIndex(e => e.fn === fn && e.capture === cap);
      if (i >= 0) list.splice(i, 1);
    }
    dispatchEvent(ev) {
      const event = ev instanceof MiniEvent ? ev : new MiniEvent(ev?.type || 'event', ev);
      if (!event.target) event.target = this;
      const chain = [];
      let cur = this;
      while (cur) { chain.push(cur); cur = cur.parentElement || (cur === doc.body ? doc : null); }
      for (let i = chain.length - 1; i >= 0; i--) {
        const node = chain[i];
        event.currentTarget = node;
        for (const rec of [...(node._listeners.get(event.type) || [])]) {
          if (!rec.capture) continue;
          if (rec.once) node.removeEventListener(event.type, rec.fn, true);
          rec.fn.call(node, event);
        }
        if (event._stopped) break;
      }
      if (!event._stopped) {
        for (let i = 0; i < chain.length; i++) {
          const node = chain[i];
          if (i > 0 && !event.bubbles) break;
          event.currentTarget = node;
          for (const rec of [...(node._listeners.get(event.type) || [])]) {
            if (rec.capture) continue;
            if (rec.once) node.removeEventListener(event.type, rec.fn, false);
            rec.fn.call(node, event);
          }
          if (event._stopped) break;
        }
      }
      event.currentTarget = null;
      return !event.defaultPrevented;
    }
  }

  class MiniStyle {
    constructor() { this._props = new Map(); }
    setProperty(k, v) { this._props.set(k, String(v)); }
    getPropertyValue(k) { return this._props.get(k) || ''; }
    removeProperty(k) { this._props.delete(k); }
    set left(v) { this._props.set('left', String(v)); }
    get left() { return this._props.get('left') || ''; }
    set width(v) { this._props.set('width', String(v)); }
    get width() { return this._props.get('width') || ''; }
    set height(v) { this._props.set('height', String(v)); }
    get height() { return this._props.get('height') || ''; }
    set display(v) { this._props.set('display', String(v)); }
    get display() { return this._props.get('display') || ''; }
    set fontSize(v) { this._props.set('font-size', String(v)); }
    get fontSize() { return this._props.get('font-size') || ''; }
    set lineHeight(v) { this._props.set('line-height', String(v)); }
    get lineHeight() { return this._props.get('line-height') || ''; }
    set color(v) { this._props.set('color', String(v)); }
    get color() { return this._props.get('color') || ''; }
    set marginTop(v) { this._props.set('margin-top', String(v)); }
    get marginTop() { return this._props.get('margin-top') || ''; }
  }

  class MiniClassList {
    constructor(el) { this._el = el; }
    _set() { return new Set((this._el.getAttribute('class') || '').split(/\s+/).filter(Boolean)); }
    _save(s) { if (s.size) this._el._attrs.set('class', [...s].join(' ')); else this._el._attrs.delete('class'); }
    add(...names) { const s = this._set(); for (const n of names) if (n) s.add(n); this._save(s); }
    remove(...names) { const s = this._set(); for (const n of names) s.delete(n); this._save(s); }
    contains(name) { return this._set().has(name); }
    toggle(name, force) {
      const s = this._set();
      const next = force === undefined ? !s.has(name) : Boolean(force);
      if (next) s.add(name); else s.delete(name);
      this._save(s);
      return next;
    }
  }

  function matchesSimple(el, sel) {
    const s = sel.trim();
    if (!s || s === '*') return true;
    const parts = s.match(/(#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|\[[^\]]+\]|^[A-Za-z0-9-]+|:not\([^)]+\))/g);
    if (!parts || parts.join('') !== s) return false;
    for (const p of parts) {
      if (p.startsWith('#')) { if (el.id !== p.slice(1)) return false; }
      else if (p.startsWith('.')) { if (!el.classList.contains(p.slice(1))) return false; }
      else if (p.startsWith(':not(')) { if (matchesSelector(el, p.slice(5, -1))) return false; }
      else if (p.startsWith('[')) {
        const m = p.slice(1, -1).match(/^([A-Za-z0-9_-]+)(?:=["']?([^"']*)["']?)?$/);
        if (!m) return false;
        const val = el.getAttribute(m[1]);
        if (m[2] !== undefined ? val !== m[2] : val === null) return false;
      } else if (el.tagName !== p.toUpperCase()) return false;
    }
    return true;
  }

  function matchesSelector(el, selector) {
    if (!el || el.nodeType !== 1) return false;
    for (const raw of selector.split(',')) {
      const tokens = raw.trim().split(/\s+/).filter(Boolean);
      if (!tokens.length) continue;
      if (!matchesSimple(el, tokens[tokens.length - 1])) continue;
      let cur = el.parentElement, ok = true;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !matchesSimple(cur, tokens[i])) cur = cur.parentElement;
        if (!cur) { ok = false; break; }
        cur = cur.parentElement;
      }
      if (ok) return true;
    }
    return false;
  }

  class MiniElement extends MiniEventTarget {
    constructor(tag) {
      super();
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this._attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this._text = '';
      this.style = new MiniStyle();
      this.classList = new MiniClassList(this);
      this.dataset = new Proxy({}, {
        get: (_t, k) => this.getAttribute('data-' + String(k).replace(/[A-Z]/g, c => '-' + c.toLowerCase())) ?? undefined,
        set: (_t, k, v) => { this.setAttribute('data-' + String(k).replace(/[A-Z]/g, c => '-' + c.toLowerCase()), String(v)); return true; },
        deleteProperty: (_t, k) => { this.removeAttribute('data-' + String(k).replace(/[A-Z]/g, c => '-' + c.toLowerCase())); return true; }
      });
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.value = '';
      this.scrollTop = 0;
      this.clientHeight = 600;
      this.clientWidth = 400;
      this.tabIndex = 0;
      this._mockRect = null;
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return this.getAttribute('class') || ''; }
    set className(v) { this.setAttribute('class', v); }
    get title() { return this.getAttribute('title') || ''; }
    set title(v) { this.setAttribute('title', v); }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
    set textContent(v) { for (const c of this.children) c.parentElement = null; this.children = []; this._text = v == null ? '' : String(v); }
    get isConnected() { let c = this; while (c) { if (c === doc.documentElement) return true; c = c.parentElement; } return false; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    getAttribute(k) {
      if (k === 'hidden') return this.hidden ? '' : null;
      if (k === 'disabled') return this.disabled ? '' : null;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    setAttribute(k, v) {
      if (k === 'hidden') { this.hidden = true; return; }
      if (k === 'disabled') { this.disabled = true; return; }
      this._attrs.set(k, String(v));
      if (k === 'value') this.value = String(v);
    }
    removeAttribute(k) {
      if (k === 'hidden') this.hidden = false;
      if (k === 'disabled') this.disabled = false;
      this._attrs.delete(k);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string' || typeof n === 'number') { this._text += String(n); continue; }
        if (n._isFragment) { this.append(...n.children); n.children = []; continue; }
        if (n.parentElement) n.parentElement.removeChild(n);
        n.parentElement = this;
        this.children.push(n);
      }
    }
    prepend(...nodes) {
      const items = [];
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string' || typeof n === 'number') { this._text = String(n) + this._text; continue; }
        if (n._isFragment) { items.push(...n.children); n.children = []; continue; }
        if (n.parentElement) n.parentElement.removeChild(n);
        n.parentElement = this;
        items.push(n);
      }
      this.children.unshift(...items);
    }
    insertBefore(n, ref) {
      if (!ref) { this.append(n); return n; }
      if (n.parentElement) n.parentElement.removeChild(n);
      const idx = this.children.indexOf(ref);
      n.parentElement = this;
      if (idx < 0) this.children.push(n); else this.children.splice(idx, 0, n);
      return n;
    }
    appendChild(n) { this.append(n); return n; }
    removeChild(n) {
      const i = this.children.indexOf(n);
      if (i >= 0) { this.children.splice(i, 1); n.parentElement = null; }
      return n;
    }
    remove() { if (this.parentElement) this.parentElement.removeChild(this); }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    closest(selector) {
      let cur = this;
      while (cur) { if (matchesSelector(cur, selector)) return cur; cur = cur.parentElement; }
      return null;
    }
    matches(selector) { return matchesSelector(this, selector); }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (matchesSelector(c, selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    click() { if (!this.disabled) this.dispatchEvent(new MiniEvent('click', {bubbles: true, cancelable: true})); }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new MiniEvent('close')); }
    scrollIntoView() {}
    scrollTo() {}
    getBoundingClientRect() {
      return this._mockRect || {left: 100, top: 700, right: 500, bottom: 736, width: 400, height: 36};
    }
    getContext() {
      return {
        setTransform() {}, clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
        closePath() {}, stroke() {}, fill() {}, save() {}, restore() {}, fillText() {},
        createLinearGradient() { return {addColorStop() {}}; },
        createRadialGradient() { return {addColorStop() {}}; },
        measureText: t => ({width: String(t).length * 7})
      };
    }
    cloneNode() { return new MiniElement(this.tagName); }
  }

  const doc = new MiniEventTarget();
  doc.documentElement = new MiniElement('HTML');
  doc.head = new MiniElement('HEAD');
  doc.body = new MiniElement('BODY');
  doc.documentElement.append(doc.head, doc.body);
  doc.activeElement = doc.body;
  doc.visibilityState = 'visible';
  doc.createElement = tag => new MiniElement(tag);
  doc.createElementNS = (_ns, tag) => new MiniElement(tag);
  doc.createDocumentFragment = () => ({_isFragment: true, children: [], append(...n) { this.children.push(...n); }});
  doc.getElementById = id => {
    let found = null;
    const walk = node => {
      if (found) return;
      if (node.id === id) { found = node; return; }
      for (const c of node.children) walk(c);
    };
    walk(doc.documentElement);
    return found;
  };
  doc.querySelector = sel => doc.documentElement.querySelector(sel);
  doc.querySelectorAll = sel => doc.documentElement.querySelectorAll(sel);

  const bodyMatch = htmlSource.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    const stack = [doc.body];
    const tokenRe = /<!--[\s\S]*?-->|<\/([A-Za-z0-9-]+)\s*>|<([A-Za-z0-9-]+)([^>]*)>|([^<]+)/g;
    const voidTags = new Set(['INPUT', 'IMG', 'BR', 'HR', 'META', 'LINK', 'SOURCE']);
    let m;
    while ((m = tokenRe.exec(bodyMatch[1]))) {
      if (m[1]) {
        const closing = m[1].toUpperCase();
        while (stack.length > 1 && stack[stack.length - 1].tagName !== closing) stack.pop();
        if (stack.length > 1) stack.pop();
      } else if (m[2]) {
        const tag = m[2].toUpperCase();
        if (tag === 'SCRIPT') continue;
        const attrsStr = m[3] || '';
        const selfClosing = attrsStr.trim().endsWith('/') || voidTags.has(tag);
        const el = new MiniElement(tag);
        const attrRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g;
        let am;
        while ((am = attrRe.exec(attrsStr))) {
          if (am[1] === '/') continue;
          el.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '');
        }
        stack[stack.length - 1].append(el);
        if (!selfClosing) stack.push(el);
      } else if (m[4] && m[4].trim()) {
        stack[stack.length - 1]._text += m[4].trim();
      }
    }
  }
  return {MiniEvent, MiniEventTarget, MiniElement, doc};
}

function makeBasePlayer(overrides = {}) {
  return {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 3, revision: 1,
    position: 10, duration: 100, volume: 1, playbackOccurrence: OCC_1,
    currentTrackId: 't1',
    currentTrack: {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac', valid: true, supported: true},
    output: {mode: 'wasapi-exclusive', name: 'USB DAC'},
    signalPath: {mode: 'wasapi-exclusive', source: {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2}},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none',
      source: {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2},
      output: {format: 'S32LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 48000, bitsPerSample: 32, containerBits: 32, channels: 2},
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
    },
    pcmProcessing: null,
    pcmPolicy: null,
    abLoop: {phase: 'off', paused: false, loopRevision: 0, aFrame: null, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null},
    playbackOrders: [{id: 0, name: '顺序播放'}],
    playbackOrder: {id: 0, name: '顺序播放'},
    ...overrides
  };
}

async function bootRenderer(t, {player, capabilities = {}, ipcOverrides = {}, timers = null} = {}) {
  const {MiniEvent, MiniEventTarget, MiniElement, doc} = createDomEnv(HTML_SOURCE);
  const sampleTracks = [
    {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac', valid: true, supported: true}
  ];
  const samplePlayer = player || makeBasePlayer();
  const listeners = new Map();
  const ipcCalls = [];
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: {
        tracks: sampleTracks, playlists: [], folders: ['D:\\Music'], revision: 1,
        eventCursors: {library: {streamId: STREAM_LIB, sequence: 1}, metadata: {streamId: STREAM_META, sequence: 1}},
        status: {readOnly: false}
      },
      player: samplePlayer,
      settings: {
        appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView: 'albums', showAudioSpecs: true},
        lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true}
      },
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dac', name: 'USB DAC'}}}},
      capabilities: {persistUIState: true, spectrum: true, abLoopEnabled: true, abLoop: 1, dspGaplessEnabled: true, trustedLoudnessCacheEnabled: true, ...capabilities},
      selectedSource: 'local'
    })],
    ['queue:list', () => ({selectionToken: 'tok-q0', items: []})],
    ['player:context', () => ({status: 'ready', source: 'local', contextId: 'ctx1', generation: samplePlayer.generation, currentIndex: 0, selectionToken: 'tok-c1', capabilities: {select: true}, items: []})],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dac', name: 'USB DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dac', name: 'USB DAC', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, pcmProcessingSupported: true, precisionPolicySupported: true, precisionPolicy: 'preserve', pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}}})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'USB DAC'}})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'not-found', lines: []})],
    ['player:abLoop', p => ({phase: p.action === 'mark-a' ? 'marked' : p.action === 'set' ? 'active' : 'off', loopRevision: p.expectedLoopRevision + 1, aFrame: p.aFrame ?? 48000, bFrame: p.action === 'set' ? (p.bFrame ?? 240000) : null, crossfadeFrames: p.action === 'set' ? 480 : 0, effectivePeriodFrames: p.action === 'set' ? 191520 : 0})]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const winEvents = new MiniEventTarget();
  const win = {
    document: doc, innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    Event: MiniEvent, CustomEvent: MiniEvent, Element: MiniElement, HTMLElement: MiniElement,
    AbortController,
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    CSS: {escape: s => String(s)},
    matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
    performance: {now: () => Date.now()},
    getComputedStyle: () => ({getPropertyValue: () => '', gridTemplateColumns: ''}),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    addEventListener: winEvents.addEventListener.bind(winEvents),
    removeEventListener: winEvents.removeEventListener.bind(winEvents),
    dispatchEvent: winEvents.dispatchEvent.bind(winEvents),
    StillModules: [],
    still: {
      invoke: async (channel, payload) => {
        ipcCalls.push([channel, payload]);
        const fn = handlers.get(channel);
        if (!fn) throw new Error(`Unhandled IPC: ${channel}`);
        return await fn(payload);
      },
      on: (channel, fn) => {
        const list = listeners.get(channel) || [];
        list.push(fn);
        listeners.set(channel, list);
        return () => {};
      }
    }
  };
  win.window = win;
  const ctx = vm.createContext({
    window: win, document: doc, StillModules: win.StillModules, Element: MiniElement, HTMLElement: MiniElement,
    Event: MiniEvent, CustomEvent: MiniEvent, AbortController,
    ResizeObserver: win.ResizeObserver, MutationObserver: win.MutationObserver, CSS: win.CSS,
    Intl, URL, WeakMap, Map, Set, Proxy, Reflect, JSON, Math, Number, String, Boolean, Array, Object, Promise, Error, TypeError,
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    console
  });
  for (const file of SCRIPT_FILES) vm.runInContext(SCRIPTS[file], ctx, {filename: file});
  doc.dispatchEvent(new MiniEvent('DOMContentLoaded'));
  await flush(24);
  t.after(() => win.StillRuntime?.dispose?.());
  return {
    $: id => doc.getElementById(id),
    doc, win, MiniEvent, ipcCalls,
    runtime: win.StillRuntime,
    emit: (channel, payload) => { for (const fn of listeners.get(channel) || []) fn(payload); }
  };
}

test('v14-pr3-g4-loudness-source: #drawerTabSignal and audio settings distinguish live vs verified-cache, hide when off/absent, and report DSP honesty', async t => {
  const h = await bootRenderer(t, {
    player: makeBasePlayer({
      revision: 1,
      signalPath: {
        mode: 'wasapi-exclusive',
        source: {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2},
        loudnessSource: 'live'
      },
      pcmProcessing: {
        loudness: 'album', sourceRate: 48000, outputRate: 48000, sourceValidBits: 24, endpointValidBits: 32,
        sourceFrames: '48000', processedFrames: '48000', sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
        preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0', preGainSamplePeak: 0.7, outputSamplePeak: 0.5,
        rangeMatched: true, srcApplied: false, gainApplied: true, endpointVerified: true
      },
      pcmPolicy: {
        active: true, loudnessSource: 'live',
        loudness: {mode: 'album', status: 'planned', gainDb: -3.2, integratedLufs: -10.8, inputTruePeakDbtp: -0.4, truePeakDbtp: -1.0}
      }
    }),
    ipcOverrides: {
      'audio:details': () => ({backendReachable: true, selection: {name: 'USB DAC'}, loudnessSource: 'live', crossBoundaryPeakVerified: false})
    }
  });

  // 1. Live source in #drawerTabSignal
  h.runtime.drawer.open('signal');
  await flush(8);
  let bodyText = h.$('drawerBody').textContent;
  assert.match(bodyText, /响度来源：实时测量/);
  assert.equal(bodyText.includes('已验证缓存'), false);
  assert.match(bodyText, /区间已匹配/);
  assert.match(bodyText, /端点已核验/);

  // 2. Verified-cache source + crossBoundaryPeakVerified: false
  h.emit('player', makeBasePlayer({
    revision: 2,
    signalPath: {
      mode: 'wasapi-exclusive',
      source: {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2},
      loudnessSource: 'verified-cache',
      crossBoundaryPeakVerified: false
    },
    pcmProcessing: {
      loudness: 'album', sourceRate: 48000, outputRate: 96000, sourceValidBits: 24, endpointValidBits: 32,
      sourceFrames: '48000', processedFrames: '96000', sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
      preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '1', preGainSamplePeak: 0.9, outputSamplePeak: 1.01,
      rangeMatched: true, srcApplied: true, gainApplied: true, endpointVerified: true
    },
    pcmPolicy: {
      active: true, loudnessSource: 'verified-cache',
      loudness: {mode: 'album', status: 'planned', gainDb: -2.0, integratedLufs: -12.0, inputTruePeakDbtp: -0.2, truePeakDbtp: -1.0}
    }
  }));
  await flush(8);
  bodyText = h.$('drawerBody').textContent;
  assert.match(bodyText, /响度来源：已验证缓存/);
  assert.equal(bodyText.includes('实时测量'), false);
  assert.match(bodyText, /跨界峰值未核验/);
  assert.match(bodyText, /超满幅 1/);

  // 3. Loudness off hides source row even if stale field appears
  h.emit('player', makeBasePlayer({
    revision: 3,
    signalPath: {
      mode: 'wasapi-exclusive',
      source: {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2},
      loudnessSource: 'verified-cache'
    },
    pcmPolicy: {active: false, loudness: {mode: 'off', status: 'off'}}
  }));
  await flush(8);
  bodyText = h.$('drawerBody').textContent;
  assert.equal(bodyText.includes('响度来源'), false);
  assert.equal(drawerHelpers.resolveLoudnessSource({pcmPolicy: {loudness: {mode: 'off'}}, signalPath: {loudnessSource: 'live'}}), null);

  // 4. Absent loudnessSource hides source row
  h.emit('player', makeBasePlayer({revision: 4}));
  await flush(8);
  assert.equal(h.$('drawerBody').textContent.includes('响度来源'), false);

  // 5. Audio settings signal panel also surfaces loudnessSource + crossBoundaryPeakVerified
  const hCfg = await bootRenderer(t, {
    player: makeBasePlayer({
      revision: 1,
      pcmProcessing: {
        loudness: 'album', sourceRate: 48000, outputRate: 48000, sourceValidBits: 24, endpointValidBits: 32,
        sourceFrames: '48000', processedFrames: '48000', sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
        preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0', preGainSamplePeak: 0.5, outputSamplePeak: 0.4,
        rangeMatched: true, srcApplied: false, gainApplied: true, endpointVerified: true
      },
      pcmPolicy: {
        active: true,
        loudness: {mode: 'album', status: 'planned', gainDb: -3.0, integratedLufs: -11.0, inputTruePeakDbtp: -0.5, truePeakDbtp: -1.0}
      }
    }),
    ipcOverrides: {
      'audio:details': () => ({backendReachable: true, selection: {name: 'USB DAC'}, loudnessSource: 'verified-cache', crossBoundaryPeakVerified: false})
    }
  });
  await hCfg.runtime.features.showAudioSettings('audio');
  await flush(12);
  const dialogText = hCfg.$('dialogBody').textContent;
  assert.match(dialogText, /已验证缓存/);
  assert.match(dialogText, /跨界峰值未核验/);
});

test('v14-pr3-g4-bitperfect-and-ab-details: active/clearing A-B loop extinguishes #volumeBitPerfectDot and renders phase/crossfade/effective period in #drawerBody', async t => {
  const h = await bootRenderer(t, {player: makeBasePlayer({revision: 1})});
  h.runtime.drawer.open('signal');
  await flush(8);
  assert.equal(h.$('volumeBitPerfectDot').hidden, false);
  assert.equal(h.$('drawerBody').textContent.includes('A-B 循环'), false);

  // Marked: shows A point in drawer
  h.emit('player', makeBasePlayer({
    revision: 2,
    abLoop: {phase: 'marked', paused: false, loopRevision: 1, aFrame: 48000, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null}
  }));
  await flush(8);
  assert.match(h.$('drawerBody').textContent, /已标记 A 点/);
  assert.match(h.$('drawerBody').textContent, /48000 帧/);

  // Active: #volumeBitPerfectDot immediately extinguished even if signalPath.bitPerfect omitted
  h.emit('player', makeBasePlayer({
    revision: 3,
    abLoop: {phase: 'active', paused: false, loopRevision: 2, aFrame: 48000, bFrame: 240000, crossfadeFrames: 480, effectivePeriodFrames: 191520, sampleRate: 48000, processing: true, bitPerfect: false}
  }));
  await flush(8);
  assert.equal(h.$('volumeBitPerfectDot').hidden, true);
  assert.match(h.$('signalPathPill').dataset.tooltip, /A-B 循环处理/);
  const activeText = h.$('drawerBody').textContent;
  assert.match(activeText, /A-B 循环中/);
  assert.match(activeText, /480 帧/);
  assert.match(activeText, /10\.0 ms/);
  assert.match(activeText, /B−A−F = 191520 帧/);
  assert.match(activeText, /Bit-Perfect 已熄灭/);

  // Clearing: #volumeBitPerfectDot stays extinguished
  h.emit('player', makeBasePlayer({
    revision: 4,
    abLoop: {phase: 'clearing', paused: false, loopRevision: 3, aFrame: 48000, bFrame: 240000, crossfadeFrames: 480, effectivePeriodFrames: 191520, sampleRate: 48000, processing: true, bitPerfect: false}
  }));
  await flush(8);
  assert.equal(h.$('volumeBitPerfectDot').hidden, true);
  assert.match(h.$('drawerBody').textContent, /退出循环中/);

  // signalPath.bitPerfect === false alone extinguishes dot; no A-B node when phase === 'off'
  h.emit('player', makeBasePlayer({
    revision: 5,
    signalPath: {mode: 'wasapi-exclusive', bitPerfect: false, source: {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2}},
    abLoop: {phase: 'off', paused: false, loopRevision: 4, aFrame: null, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null}
  }));
  await flush(8);
  assert.equal(h.$('volumeBitPerfectDot').hidden, true);
  assert.equal(h.$('drawerBody').querySelectorAll('.signal-node-title').some(el => el.textContent === 'A-B 循环'), false);
});

test('v14-pr3-g5-context-and-longpress: #waveSeek context menu & touch long-press invoke whitelisted player:abLoop without hijacking drag', async t => {
  const timers = createFakeTimers();
  let rev = 1;
  let currentAb = {phase: 'off', paused: false, loopRevision: 0, aFrame: null, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null};
  let h;
  h = await bootRenderer(t, {
    timers,
    ipcOverrides: {
      'player:abLoop': p => {
        if (p.action === 'mark-a') currentAb = {phase: 'marked', paused: false, loopRevision: p.expectedLoopRevision + 1, aFrame: p.aFrame ?? 48000, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null};
        else if (p.action === 'set') currentAb = {phase: 'active', paused: false, loopRevision: p.expectedLoopRevision + 1, aFrame: currentAb.aFrame, bFrame: p.bFrame ?? 240000, crossfadeFrames: 480, effectivePeriodFrames: (p.bFrame ?? 240000) - currentAb.aFrame - 480, sampleRate: 48000, processing: true, bitPerfect: false};
        else currentAb = {phase: 'off', paused: false, loopRevision: p.expectedLoopRevision + 1, aFrame: null, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null};
        h.emit('player', makeBasePlayer({revision: ++rev, abLoop: currentAb}));
        return {phase: currentAb.phase, loopRevision: currentAb.loopRevision, aFrame: currentAb.aFrame, bFrame: currentAb.bFrame, crossfadeFrames: currentAb.crossfadeFrames, effectivePeriodFrames: currentAb.effectivePeriodFrames};
      }
    }
  });
  const waveSeek = h.$('waveSeek');
  waveSeek._mockRect = {left: 100, top: 700, right: 500, bottom: 736, width: 400, height: 36};

  // Outside listening room: right-click does NOT open A-B menu
  const evOutside = new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 200, clientY: 718});
  waveSeek.dispatchEvent(evOutside);
  assert.equal(evOutside.defaultPrevented, false);
  assert.equal(h.$('stillContextMenu').hidden, true);

  // Enter listening room
  h.runtime.features.enterImmersive();
  await flush(8);

  // Right-click at 25% of 100s (25s * 48000 = 1200000 frames)
  const evMarkA = new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 200, clientY: 718});
  waveSeek.dispatchEvent(evMarkA);
  assert.equal(evMarkA.defaultPrevented, true);
  assert.equal(h.$('stillContextMenu').hidden, false);
  const menuButtons = () => h.$('stillContextMenu').querySelectorAll('.ctx-item');
  const findBtn = text => menuButtons().find(b => b.textContent.includes(text));
  assert.equal(findBtn('标记 A 点').disabled, false);
  assert.equal(findBtn('标记 B 点并启动循环').disabled, true);
  assert.equal(findBtn('清除 A-B 循环').disabled, true);

  findBtn('标记 A 点').click();
  await flush(10);
  let abCalls = h.ipcCalls.filter(([ch]) => ch === 'player:abLoop');
  assert.equal(abCalls.length, 1);
  const plain = v => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(abCalls[0][1]), {
    action: 'mark-a', generation: 3, playbackOccurrence: OCC_1, expectedLoopRevision: 0, aFrame: 1200000
  });
  assert.equal(h.$('nowSource').textContent, '已标 A 点');
  assert.ok(h.$('abLoopOverlay'));
  assert.ok(h.$('abLoopOverlay').querySelector('.ab-loop-pin-a'));
  assert.equal(h.$('abLoopOverlay').querySelector('.ab-loop-pin-b'), null);

  // Touch long-press cancelled when dragging > 8px (does NOT hijack seek!)
  waveSeek.dispatchEvent(new h.MiniEvent('pointerdown', {bubbles: true, pointerType: 'touch', pointerId: 1, clientX: 300, clientY: 718}));
  waveSeek.dispatchEvent(new h.MiniEvent('pointermove', {bubbles: true, pointerType: 'touch', pointerId: 1, clientX: 315, clientY: 718}));
  timers.fireAtLeast(600);
  assert.equal(h.$('stillContextMenu').hidden, true);

  // Stationary touch long-press opens menu at 50% (50s * 48000 = 2400000 frames)
  waveSeek.dispatchEvent(new h.MiniEvent('pointerdown', {bubbles: true, pointerType: 'touch', pointerId: 2, clientX: 300, clientY: 718}));
  timers.fireAtLeast(520);
  assert.equal(h.$('stillContextMenu').hidden, false);
  assert.equal(findBtn('标记 B 点并启动循环').disabled, false);
  assert.equal(findBtn('清除 A-B 循环').disabled, false);

  findBtn('标记 B 点并启动循环').click();
  await flush(10);
  abCalls = h.ipcCalls.filter(([ch]) => ch === 'player:abLoop');
  assert.equal(abCalls.length, 2);
  assert.deepEqual(plain(abCalls[1][1]), {
    action: 'set', generation: 3, playbackOccurrence: OCC_1, expectedLoopRevision: 1, bFrame: 2400000
  });
  assert.ok(h.$('abLoopOverlay').classList.contains('is-ab'));
  assert.ok(h.$('abLoopOverlay').querySelector('.ab-loop-range'));
  assert.ok(h.$('abLoopOverlay').querySelector('.ab-loop-pin-a'));
  assert.ok(h.$('abLoopOverlay').querySelector('.ab-loop-pin-b'));
  assert.match(h.$('listeningState').textContent, /B−A−F = 1199520 帧/);
  assert.match(h.$('nowSource').textContent, /A-B 循环/);

  // Active phase: clear sends strictly NO aFrame / bFrame
  waveSeek.dispatchEvent(new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 250, clientY: 718}));
  assert.equal(findBtn('标记 A 点').disabled, true);
  assert.equal(findBtn('标记 B 点并启动循环').disabled, true);
  assert.equal(findBtn('清除 A-B 循环').disabled, false);
  findBtn('清除 A-B 循环').click();
  await flush(10);
  abCalls = h.ipcCalls.filter(([ch]) => ch === 'player:abLoop');
  assert.equal(abCalls.length, 3);
  assert.deepEqual(Object.keys(abCalls[2][1]).sort(), ['action', 'expectedLoopRevision', 'generation', 'playbackOccurrence']);
  assert.deepEqual(plain(abCalls[2][1]), {action: 'clear', generation: 3, playbackOccurrence: OCC_1, expectedLoopRevision: 2});
  assert.equal(h.$('abLoopOverlay'), null);
  assert.equal(h.$('listeningState').hidden, true);
});

test('v14-pr3-g5-palette-shortcuts-errors: command palette, [/]/\\ shortcuts, error toasts, and gating', async t => {
  let rev = 1;
  let currentAb = {phase: 'off', paused: false, loopRevision: 0, aFrame: null, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null};
  let nextError = null;
  let h;
  h = await bootRenderer(t, {
    ipcOverrides: {
      'player:abLoop': p => {
        if (nextError) {
          const e = Object.assign(new Error(nextError), {code: nextError});
          nextError = null;
          throw e;
        }
        if (p.action === 'mark-a') currentAb = {phase: 'marked', paused: false, loopRevision: p.expectedLoopRevision + 1, aFrame: 48000, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null};
        else if (p.action === 'set') currentAb = {phase: 'active', paused: false, loopRevision: p.expectedLoopRevision + 1, aFrame: 48000, bFrame: 240000, crossfadeFrames: 480, effectivePeriodFrames: 191520, sampleRate: 48000, processing: true, bitPerfect: false};
        else currentAb = {phase: 'off', paused: false, loopRevision: p.expectedLoopRevision + 1, aFrame: null, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null};
        h.emit('player', makeBasePlayer({revision: ++rev, abLoop: currentAb}));
        return {phase: currentAb.phase, loopRevision: currentAb.loopRevision, aFrame: currentAb.aFrame, bFrame: currentAb.bFrame, crossfadeFrames: currentAb.crossfadeFrames, effectivePeriodFrames: currentAb.effectivePeriodFrames};
      }
    }
  });

  // Outside listening room: palette hides A-B commands and keys do not trigger
  h.runtime.commandPalette.open();
  h.$('commandPaletteInput').value = 'A-B';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush(4);
  assert.equal(h.$('commandPaletteList').textContent.includes('标记 A 点'), false);
  h.runtime.commandPalette.close(false);
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: '[', bubbles: true, cancelable: true, target: h.doc.body}));
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'player:abLoop').length, 0);

  // Enter listening room
  h.runtime.features.enterImmersive();
  await flush(8);

  // Focus in input blocks shortcut
  const search = h.$('search');
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: '[', bubbles: true, cancelable: true, target: search}));
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'player:abLoop').length, 0);

  // Palette exposes mark-a & set-b in off phase
  h.runtime.commandPalette.open();
  h.$('commandPaletteInput').value = '标记';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush(4);
  const items = h.$('commandPaletteList').querySelectorAll('.cmd-item-title').map(el => el.textContent);
  assert.ok(items.includes('标记 A 点'));
  assert.ok(items.includes('标记 B 点并启动循环'));
  h.$('commandPaletteList').querySelectorAll('.cmd-item')[0].click();
  await flush(10);
  let abCalls = h.ipcCalls.filter(([ch]) => ch === 'player:abLoop');
  assert.equal(abCalls.length, 1);
  const plain = v => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(abCalls[0][1]), {action: 'mark-a', generation: 3, playbackOccurrence: OCC_1, expectedLoopRevision: 0});

  // Keyboard `]` sets B (omits frames)
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: ']', bubbles: true, cancelable: true, target: h.$('immersive')}));
  await flush(10);
  abCalls = h.ipcCalls.filter(([ch]) => ch === 'player:abLoop');
  assert.equal(abCalls.length, 2);
  assert.deepEqual(plain(abCalls[1][1]), {action: 'set', generation: 3, playbackOccurrence: OCC_1, expectedLoopRevision: 1});

  // Keyboard `\` clears (no aFrame / bFrame)
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: '\\', bubbles: true, cancelable: true, target: h.$('immersive')}));
  await flush(10);
  abCalls = h.ipcCalls.filter(([ch]) => ch === 'player:abLoop');
  assert.equal(abCalls.length, 3);
  assert.deepEqual(plain(abCalls[2][1]), {action: 'clear', generation: 3, playbackOccurrence: OCC_1, expectedLoopRevision: 2});

  // Error codes show clear Chinese #toast
  const errorCases = [
    ['ERR_AB_LOOP_UNSUPPORTED', /不支持/],
    ['ERR_AB_LOOP_RANGE', /区间无效/],
    ['ERR_AB_LOOP_BUDGET', /120 秒|96 MiB/],
    ['ERR_AB_LOOP_TOO_LATE', /安全切换点/],
    ['ERR_AB_LOOP_BUSY', /暂无法设置/],
    ['STILL_CONTEXT_CHANGED', /已变化/]
  ];
  for (const [code, re] of errorCases) {
    nextError = code;
    h.$('toast').click(); // dismiss previous
    h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: '[', bubbles: true, cancelable: true, target: h.$('immersive')}));
    await flush(10);
    assert.equal(h.$('toast').hidden, false, `Expected toast visible for ${code}`);
    assert.match(h.$('toast').textContent, re, `Unexpected toast for ${code}: ${h.$('toast').textContent}`);
  }

  // Disabled when capabilities.abLoopEnabled === false
  const hOff = await bootRenderer(t, {capabilities: {abLoopEnabled: false}});
  hOff.runtime.features.enterImmersive();
  await flush(6);
  hOff.doc.dispatchEvent(new hOff.MiniEvent('keydown', {key: '[', bubbles: true, cancelable: true, target: hOff.$('immersive')}));
  assert.equal(hOff.ipcCalls.filter(([ch]) => ch === 'player:abLoop').length, 0);
});

test('v14-pr3-zero-bloat-and-budgets: 4 nav tabs, no extra .player-extras buttons, room.css touch/theme rules, and app/CSS budgets', async t => {
  const h = await bootRenderer(t);
  assert.equal(h.$('localNavigation').querySelectorAll('.nav-item').length, 4);
  const extras = h.doc.querySelector('.player-extras');
  const extraButtons = extras.querySelectorAll('button').filter(b => !h.$('orderMenu').contains(b)).map(b => b.id);
  assert.deepEqual(extraButtons, ['signalPathPill', 'orderTrigger', 'footerQueueButton', 'volumeMute']);
  assert.equal(h.$('waveSeek').querySelector('#abLoopOverlay'), null);

  const appSource = fs.readFileSync(path.join(RENDERER_DIR, 'app.js'), 'utf8');
  assert.ok(appSource.split('\n').length < 3400, `app.js exceeded 3400 lines: ${appSource.split('\n').length}`);

  const cssFiles = fs.readdirSync(RENDERER_DIR).filter(f => f.endsWith('.css')).sort();
  const totalCssBytes = cssFiles.reduce((sum, name) => sum + fs.statSync(path.join(RENDERER_DIR, name)).size, 0);
  assert.ok(totalCssBytes <= 92928, `Total CSS bytes exceeded 92928: ${totalCssBytes}`);

  const roomCss = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
  assert.match(roomCss, /\.ab-loop-hit\{[^}]*width:44px;height:44px/);
  assert.match(roomCss, /\.ab-loop-hit\{[^}]*clamp\(22px,var\(--p,0%\),calc\(100% - 22px\)\)/);
  assert.match(roomCss, /\.ab-loop-overlay\.is-ab>\*\{--ab:var\(--wn\);--abr:var\(--wr\)\}/);
});
