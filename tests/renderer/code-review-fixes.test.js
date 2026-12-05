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
const popoverMod = require(path.join(RENDERER_DIR, 'popover.js'));

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function createDomEnv(htmlSource, {createdImages = []} = {}) {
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
          if (!rec.capture && node !== event.target) continue;
          if (rec.once) node.removeEventListener(event.type, rec.fn, rec.capture);
          rec.fn.call(node, event);
          if (event._stopped) return !event.defaultPrevented;
        }
      }
      if (event.bubbles) {
        for (let i = 1; i < chain.length; i++) {
          const node = chain[i];
          event.currentTarget = node;
          for (const rec of [...(node._listeners.get(event.type) || [])]) {
            if (rec.capture) continue;
            if (rec.once) node.removeEventListener(event.type, rec.fn, rec.capture);
            rec.fn.call(node, event);
            if (event._stopped) return !event.defaultPrevented;
          }
        }
      }
      return !event.defaultPrevented;
    }
  }

  class MiniElement extends MiniEventTarget {
    constructor(tag) {
      super();
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this._text = '';
      this._classes = new Set();
      this._styleProps = new Map();
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.value = '';
      this.checked = false;
      this.tabIndex = 0;
      this.scrollTop = 0;
      this.clientWidth = 800;
      this.clientHeight = 600;
      this.offsetWidth = 200;
      this.offsetHeight = 160;
      this.width = 0;
      this.height = 0;
      this.dataset = new Proxy({}, {
        get: (_, k) => this.attributes.get('data-' + String(k).replace(/[A-Z]/g, m => '-' + m.toLowerCase())),
        set: (_, k, v) => { this.attributes.set('data-' + String(k).replace(/[A-Z]/g, m => '-' + m.toLowerCase()), String(v)); return true; },
        deleteProperty: (_, k) => { this.attributes.delete('data-' + String(k).replace(/[A-Z]/g, m => '-' + m.toLowerCase())); return true; }
      });
      this.style = new Proxy(this._styleProps, {
        get: (t, k) => {
          if (k === 'setProperty') return (p, v) => t.set(p, String(v));
          if (k === 'removeProperty') return p => t.delete(p);
          if (k === 'getPropertyValue') return p => t.get(p) || '';
          return t.get(String(k)) || '';
        },
        set: (t, k, v) => { t.set(String(k), String(v)); return true; }
      });
      this.classList = {
        add: (...cs) => cs.filter(Boolean).forEach(c => this._classes.add(c)),
        remove: (...cs) => cs.filter(Boolean).forEach(c => this._classes.delete(c)),
        toggle: (c, f) => {
          const on = f === undefined ? !this._classes.has(c) : Boolean(f);
          if (on) this._classes.add(c); else this._classes.delete(c);
          return on;
        },
        contains: c => this._classes.has(c)
      };
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.attributes.set('id', String(v)); }
    get className() { return [...this._classes].join(' '); }
    set className(v) { this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
    get textContent() { return this.children.length ? this._text + this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(v) { this.children.forEach(c => { c.parentElement = null; }); this.children = []; this._text = v == null ? '' : String(v); }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === doc.body || cur === doc.documentElement) return true; cur = cur.parentElement; }
      return false;
    }
    get options() { return this.querySelectorAll('option'); }
    get selectedIndex() {
      const opts = this.options;
      const i = opts.findIndex(o => o.value === this.value);
      return i >= 0 ? i : (opts.length ? 0 : -1);
    }
    set selectedIndex(i) { const o = this.options[i]; if (o) this.value = o.value; }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
    }
    setAttribute(k, v) {
      const key = String(k), val = String(v);
      this.attributes.set(key, val);
      if (key === 'class') this.className = val;
      if (key === 'hidden') this.hidden = true;
      if (key === 'disabled') this.disabled = true;
      if (key === 'open') this.open = true;
      if (key === 'value') this.value = val;
      if (key === 'tabindex') this.tabIndex = Number(val);
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'hidden') this.hidden = false;
      if (k === 'disabled') this.disabled = false;
      if (k === 'open') this.open = false;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string' || typeof n === 'number') { this._text += String(n); continue; }
        if (n._isFragment) { this.append(...n.children); n.children = []; continue; }
        if (n.parentElement) n.remove();
        n.parentElement = this;
        this.children.push(n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    prepend(...nodes) {
      for (const n of nodes.reverse()) {
        if (n && typeof n === 'object') {
          if (n.parentElement) n.remove();
          n.parentElement = this;
          this.children.unshift(n);
        }
      }
    }
    insertBefore(n, ref) {
      if (!ref) return this.appendChild(n);
      const idx = this.children.indexOf(ref);
      if (idx < 0) return this.appendChild(n);
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.splice(idx, 0, n);
      return n;
    }
    replaceChildren(...nodes) {
      this.children.forEach(c => { c.parentElement = null; });
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      const i = this.parentElement.children.indexOf(this);
      if (i >= 0) this.parentElement.children.splice(i, 1);
      this.parentElement = null;
    }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    focus() { doc.activeElement = this; this.dispatchEvent(new MiniEvent('focus', {bubbles: false})); this.dispatchEvent(new MiniEvent('focusin', {bubbles: true})); }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
    click() { if (!this.disabled) this.dispatchEvent(new MiniEvent('click', {bubbles: true, cancelable: true})); }
    showModal() { this.open = true; this.setAttribute('open', ''); }
    close() { this.open = false; this.removeAttribute('open'); this.dispatchEvent(new MiniEvent('close')); }
    scrollIntoView() {}
    getBoundingClientRect() { return {left: 100, top: 100, right: 300, bottom: 260, width: this.offsetWidth || 200, height: this.offsetHeight || 160}; }
    getContext(kind) {
      if (kind !== '2d') return null;
      return {
        save() {}, restore() {}, setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
        beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, fill() {}, arc() {},
        fillText() {}, drawImage() {}, roundRect() {}, rect() {}, clip() {},
        getImageData: () => ({data: new Uint8ClampedArray(20 * 20 * 4).fill(180)}),
        createLinearGradient: () => ({addColorStop() {}}),
        createRadialGradient: () => ({addColorStop() {}})
      };
    }
    matches(sel) {
      return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => {
        const tokens = part.split(/\s+/);
        const last = tokens[tokens.length - 1];
        if (!matchesSimple(this, last)) return false;
        if (tokens.length === 1) return true;
        let cur = this.parentElement;
        for (let i = tokens.length - 2; i >= 0; i--) {
          if (tokens[i] === '>') {
            if (!cur || !matchesSimple(cur, tokens[i - 1])) return false;
            cur = cur.parentElement; i--;
          } else {
            while (cur && !matchesSimple(cur, tokens[i])) cur = cur.parentElement;
            if (!cur) return false;
            cur = cur.parentElement;
          }
        }
        return true;
      });
    }
    closest(sel) { let c = this; while (c) { if (c.matches(sel)) return c; c = c.parentElement; } return null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = n => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  function matchesSimple(el, sel) {
    let s = sel;
    if (s.includes(':not(')) {
      const m = s.match(/:not\(([^)]+)\)/);
      if (m) {
        if (matchesSimple(el, m[1])) return false;
        s = s.replace(m[0], '');
      }
    }
    const attrs = [...s.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
    for (const a of attrs) {
      if (a[2] !== undefined) {
        if (el.getAttribute(a[1]) !== a[2]) return false;
      } else if (a[1] === 'open') {
        if (!el.open) return false;
      } else if (a[1] === 'disabled') {
        if (!el.disabled) return false;
      } else if (!el.hasAttribute(a[1])) return false;
      s = s.replace(a[0], '');
    }
    const idM = s.match(/#([a-zA-Z0-9_-]+)/);
    if (idM) { if (el.id !== idM[1]) return false; s = s.replace(idM[0], ''); }
    const cls = [...s.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
    for (const c of cls) { if (!el._classes.has(c)) return false; s = s.replace('.' + c, ''); }
    if (s && s !== '*') { if (el.tagName !== s.toUpperCase()) return false; }
    return true;
  }

  const doc = new MiniEventTarget();
  doc.documentElement = new MiniElement('html');
  doc.head = new MiniElement('head');
  doc.body = new MiniElement('body');
  doc.documentElement.append(doc.head, doc.body);
  doc.activeElement = doc.body;
  doc.hidden = false;
  doc.visibilityState = 'visible';
  doc.createElement = tag => {
    const el = new MiniElement(tag);
    if (String(tag).toLowerCase() === 'img') createdImages.push(el);
    return el;
  };
  doc.createElementNS = (_, tag) => new MiniElement(tag);
  doc.createDocumentFragment = () => { const f = new MiniElement('#fragment'); f._isFragment = true; return f; };
  doc.getElementById = id => {
    const walk = n => { for (const c of n.children) { if (c.id === id) return c; const r = walk(c); if (r) return r; } return null; };
    return walk(doc.body);
  };
  doc.querySelector = sel => doc.body.querySelector(sel);
  doc.querySelectorAll = sel => doc.body.querySelectorAll(sel);

  const bodyMatch = htmlSource.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    const bodyHtml = bodyMatch[1].replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/gi, '');
    const stack = [doc.body];
    const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/g;
    const voidTags = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source']);
    let m;
    while ((m = tokenRe.exec(bodyHtml))) {
      if (m[2]) {
        const closing = m[1] === '/';
        const tag = m[2].toLowerCase();
        const attrStr = m[3] || '';
        const selfClosing = m[4] === '/' || voidTags.has(tag);
        if (closing) {
          for (let i = stack.length - 1; i > 0; i--) {
            if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break; }
          }
          continue;
        }
        const el = new MiniElement(tag);
        const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(attrStr))) {
          if (am[1] === '/') continue;
          el.setAttribute(am[1], am[2] ?? '');
        }
        stack[stack.length - 1].append(el);
        if (!selfClosing) stack.push(el);
      } else if (m[5] && m[5].trim()) {
        stack[stack.length - 1]._text += m[5].trim();
      }
    }
  }
  return {MiniEvent, MiniElement, doc};
}

async function bootRenderer(t, {tracks, player, ipcOverrides = {}} = {}) {
  const createdImages = [];
  const {MiniEvent, MiniElement, doc} = createDomEnv(HTML_SOURCE, {createdImages});
  const sampleTracks = tracks || [
    {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 240, path: 'D:\\Music\\a.flac', valid: true, supported: true},
    {id: 't2', title: 'Track B', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 240, path: 'D:\\Music\\b.flac', valid: true, supported: true},
    {id: 't3', title: 'Track C', artist: 'Artist B', album: 'Album 2', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 200, path: 'D:\\Music\\c.flac', valid: true, supported: true}
  ];
  const samplePlayer = player || {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
    position: 20, duration: 240, volume: 1, currentTrackId: 't1', currentTrack: sampleTracks[0],
    output: {mode: 'wasapi-exclusive', name: 'DAC'},
    signalPath: {mode: 'wasapi-exclusive', source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2}},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none',
      source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      output: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 32, containerBits: 32, channels: 2},
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
    },
    pcmProcessing: {srcApplied: false, outputOverFullScaleSamples: '0', processedFrames: '0'},
    playbackOrders: [{id: 0, name: '默认'}],
    playbackOrder: {id: 0, name: '默认'}
  };
  let liveSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView: 'library', showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true}
  };
  const ipcCalls = [];
  const channelListeners = new Map();
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: {
        tracks: sampleTracks, playlists: [], folders: [], revision: 1,
        eventCursors: {
          library: {streamId: '11111111-1111-4111-8111-111111111111', sequence: 1},
          metadata: {streamId: '22222222-2222-4222-8222-222222222222', sequence: 1}
        },
        status: {readOnly: false}
      },
      player: samplePlayer,
      settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dx5', name: 'DAC'}}}},
      capabilities: {persistUIState: true, spectrum: true, exportDiagnostics: true},
      selectedSource: 'local'
    })],
    ['queue:list', () => ({selectionToken: 'tok-q1', items: []})],
    ['player:context', () => ({status: 'ready', source: 'local', contextId: 'ctx1', generation: 1, currentIndex: 0, selectionToken: 'tok-c1', capabilities: {select: true}, items: []})],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dx5', name: 'DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dx5', name: 'DAC', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, abxSupported: true, pcmProcessingSupported: true, precisionPolicySupported: true, precisionPolicy: 'preserve', pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}}})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'DAC'}})],
    ['app:restoreInfo', () => ({dataDir: 'D:\\STILL\\data'})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'ready', kind: 'line', offsetMs: 0, lines: [{startMs: 0, endMs: 5000, text: 'Line 1'}]})],
    ['hifi:abxState', () => ({status: 'idle'})],
    ['hifi:abxStart', () => ({status: 'active', sessionId: 'abx-1', trial: 1, plannedTrials: 4})],
    ['hifi:abxPreview', p => ({accepted: true, choice: p.choice})],
    ['hifi:abxAnswer', p => ({status: 'active', sessionId: p.sessionId, trial: p.trial + 1, plannedTrials: 4})],
    ['hifi:abxCancel', () => ({released: true})]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const win = {
    document: doc, innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    Event: MiniEvent, CustomEvent: MiniEvent, Element: MiniElement, HTMLElement: MiniElement,
    AbortController,
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    CSS: {escape: s => String(s)},
    matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
    performance: {now: () => Date.now()},
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {}, removeEventListener: () => {},
    getComputedStyle: () => ({opacity: '1', transform: 'none', backdropFilter: 'none', filter: 'none', gridTemplateColumns: '180px 180px 180px'}),
    Intl, URL, console,
    still: {
      invoke: async (ch, payload = {}) => { ipcCalls.push([ch, payload]); return handlers.get(ch)?.(payload) ?? null; },
      on: (ch, fn) => {
        if (!channelListeners.has(ch)) channelListeners.set(ch, new Set());
        channelListeners.get(ch).add(fn);
        return () => channelListeners.get(ch)?.delete(fn);
      }
    }
  };
  win.window = win;
  const ctx = vm.createContext(win);
  for (const file of SCRIPT_FILES) {
    vm.runInContext(SCRIPTS[file], ctx, {filename: path.join(RENDERER_DIR, file)});
  }
  doc.dispatchEvent(new MiniEvent('DOMContentLoaded'));
  await flush(14);
  t.after(() => { try { win.StillRuntime?.dispose?.(); } catch {} });
  const emitStill = (ch, data) => { for (const fn of [...(channelListeners.get(ch) || [])]) fn(data); };
  return {win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime, ipcCalls, MiniEvent, emitStill, createdImages, samplePlayer};
}

test('H17: popover.positionFloatingMenu converts and clamps coordinates inside backdrop-filter <dialog>', () => {
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: el => el._computed || {}
  };
  const dialog = {
    tagName: 'DIALOG',
    _computed: {backdropFilter: 'blur(34px)', transform: 'none', filter: 'none'},
    getBoundingClientRect: () => ({left: 200, top: 100, right: 900, bottom: 700, width: 700, height: 600})
  };
  const wrap = {
    closest: sel => sel === 'dialog' ? dialog : null,
    classList: {contains: () => false}
  };
  const trigger = {
    getBoundingClientRect: () => ({left: 820, top: 650, right: 880, bottom: 685, width: 60, height: 35})
  };
  const styleProps = new Map();
  const classes = new Set();
  const menu = {
    offsetWidth: 220,
    offsetHeight: 180,
    hidden: true,
    classList: {add: c => classes.add(c), toggle: (c, f) => f ? classes.add(c) : classes.delete(c)},
    style: {setProperty: (k, v) => styleProps.set(k, v)}
  };
  const pos = popoverMod.positionFloatingMenu({wrap, trigger, menu, win});
  assert.ok(pos, 'positionFloatingMenu must return position geometry');
  assert.equal(pos.openAbove, true, 'must flip above when near bottom of dialog');
  // Clamped inside dialog width (700) in dialog-local coordinates: [12, 700 - 220 - 12]
  assert.ok(pos.left >= 12 && pos.left + 220 <= 700 - 12, `expected dialog-local left in bounds, got ${pos.left}`);
  assert.equal(pos.top, (650 - 8) - 100, 'top must be converted to dialog-local coordinate space');
});

test('H18: createGlassSelect().dispose() detaches select focus listener and clearContent aborts nested roving listeners', async t => {
  const h = await bootRenderer(t);
  const host = h.doc.createElement('div');
  const select = h.doc.createElement('select');
  const opt1 = h.doc.createElement('option'); opt1.value = 'a'; opt1.textContent = 'A';
  const opt2 = h.doc.createElement('option'); opt2.value = 'b'; opt2.textContent = 'B';
  select.append(opt1, opt2);
  select.value = 'a';
  host.append(select);
  h.doc.body.append(host);

  const glassSelect = h.runtime.app.createGlassSelect(select, {host, label: 'Test Select'});
  assert.ok((select._listeners.get('focus') || []).length >= 1);
  glassSelect.dispose();
  assert.equal((select._listeners.get('focus') || []).length, 0, 'dispose() must remove focus listener from <select>');

  // Nested transient roving root inside a container cleared via clearContent()
  const container = h.doc.createElement('div');
  const nested = h.doc.createElement('div');
  const btn1 = h.doc.createElement('button');
  const btn2 = h.doc.createElement('button');
  nested.append(btn1, btn2);
  container.append(nested);
  h.doc.body.append(container);

  h.runtime.app.configureRoving(nested, [
    {key: 'k1', controls: [btn1]},
    {key: 'k2', controls: [btn2]}
  ]);
  assert.ok((nested._listeners.get('keydown') || []).length >= 1);
  h.runtime.app.clearContent(container);
  assert.equal((nested._listeners.get('keydown') || []).length, 0, 'clearContent must abort detached nested roving listeners');
});

test('H19: updatePlayer updates #signalPathPill and Signal Drawer when only submittedSignalPath/pcmProcessing changes', async t => {
  const h = await bootRenderer(t);
  // Open signal drawer so we also verify drawer refresh
  h.$('signalPathPill').click();
  await flush(6);
  assert.equal(h.$('signalPathPill').dataset.quality, 'bitperfect');

  // Push updated player snapshot with SAME track/state/volume, but now SRC is active
  h.emitStill('player', {
    ...h.samplePlayer,
    revision: 2,
    pcmProcessing: {srcApplied: true, outputOverFullScaleSamples: '0', processedFrames: '48000', targetRate: 48000},
    submittedSignalPath: {
      ...h.samplePlayer.submittedSignalPath,
      output: {format: 'S32LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 48000, bitsPerSample: 32, containerBits: 32, channels: 2}
    }
  });
  await flush(6);
  assert.equal(h.$('signalPathPill').dataset.quality, 'src', 'signal pill must refresh to SRC when pcmProcessing changes');
  assert.ok(h.$('drawerBody').textContent.includes('48'), 'open signal drawer must refresh on signalPath change');
});

test('H20: source event in lab view preserves hidden #content; immersive enter/leave unmounts and remounts Lab', async t => {
  const h = await bootRenderer(t);
  h.runtime.app.setView('lab');
  await flush(8);
  assert.equal(h.$('hifiLabView').hidden, false);
  assert.equal(h.$('content').hidden, true);

  // Source status push while in lab must NOT unhide #content
  h.emitStill('source', {
    local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dx5', name: 'DAC'}}}
  });
  await flush(6);
  assert.equal(h.$('content').hidden, true, '#content must stay hidden when source updates in Lab view');
  assert.equal(h.$('hifiLabView').hidden, false);

  // Entering immersive hides Lab; leaving immersive restores Lab without exposing #content
  h.runtime.features.enterImmersive();
  await flush(6);
  assert.equal(h.$('hifiLabView').hidden, true);
  h.runtime.features.leaveImmersive();
  await flush(6);
  assert.equal(h.$('hifiLabView').hidden, false);
  assert.equal(h.$('content').hidden, true);
});

test('H21: acoustic-stage sets crossOrigin=anonymous, clears --cover-ambient-rgb on error/null, and retries after error', async t => {
  const h = await bootRenderer(t);
  const url1 = 'still-cover://art/' + 'a'.repeat(64) + '.jpg';
  const url2 = 'still-cover://art/' + 'b'.repeat(64) + '.jpg';

  h.emitStill('player', {
    ...h.samplePlayer,
    revision: 2,
    currentTrackId: 'ext-1',
    currentTrack: {...h.samplePlayer.currentTrack, id: 'ext-1', coverUrl: url1, coverThumbnailUrl: url1}
  });
  await flush(6);
  const img1 = h.createdImages.find(img => img.src === url1 && img.crossOrigin === 'anonymous');
  assert.ok(img1, 'expected acoustic-stage ambient <img> with crossOrigin=anonymous for url1');

  // Successful load sets --cover-ambient-rgb
  img1.dispatchEvent(new h.MiniEvent('load'));
  assert.ok(h.doc.body.style.getPropertyValue('--cover-ambient-rgb'), 'expected ambient RGB variable after load');

  // Switching to a second cover that errors must clear --cover-ambient-rgb and reset lastAmbientUrl so retry works
  h.emitStill('player', {
    ...h.samplePlayer,
    revision: 3,
    currentTrackId: 'ext-2',
    currentTrack: {...h.samplePlayer.currentTrack, id: 'ext-2', coverUrl: url2, coverThumbnailUrl: url2}
  });
  await flush(6);
  const img2 = h.createdImages.find(img => img.src === url2 && img.crossOrigin === 'anonymous');
  assert.ok(img2, 'expected acoustic-stage ambient <img> with crossOrigin=anonymous for url2');
  img2.dispatchEvent(new h.MiniEvent('error'));
  assert.equal(h.doc.body.style.getPropertyValue('--cover-ambient-rgb'), '');

  // Retrying the same url2 after error must spawn a fresh ambient <img>
  const countBefore = h.createdImages.filter(img => img.src === url2 && img.crossOrigin === 'anonymous').length;
  h.runtime.acousticStage.playerChanged();
  assert.equal(h.createdImages.filter(img => img.src === url2 && img.crossOrigin === 'anonymous').length, countBefore + 1);
});

test('H22: hifi-lab rejects mismatched sample rates, locks pickers/tabs during active ABX, and refreshes outputs on dialog close', async t => {
  let resolveAnswer;
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:abxAnswer': p => new Promise(resolve => {
        resolveAnswer = () => resolve({status: 'active', sessionId: p.sessionId, trial: p.trial + 1, plannedTrials: 4});
      })
    }
  });
  h.runtime.app.setView('lab');
  await flush(8);
  const getTabs = () => h.$('hifiLabView').querySelectorAll('.lab-tab');

  // 1. Mismatched sample rates (t1 96k vs t3 44.1k) must be rejected before calling hifi:abxStart
  h.runtime.hifiLab.assignTrackSample('a', h.runtime.app.getTrack('t1'));
  h.runtime.hifiLab.assignTrackSample('b', h.runtime.app.getTrack('t3'));
  getTabs()[2].click();
  await flush(4);
  h.$('hifiLabView').querySelector('.button.primary').click();
  await flush(8);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:abxStart').length, 0);
  assert.ok(h.$('hifiLabView').textContent.includes('采样率不一致'));

  // 2. Matching sample rates (t1 96k vs t2 96k) starts ABX and locks tabs + sample pickers
  h.runtime.hifiLab.assignTrackSample('b', h.runtime.app.getTrack('t2'));
  getTabs()[2].click();
  await flush(4);
  h.$('hifiLabView').querySelector('.button.primary').click();
  await flush(10);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:abxStart').length, 1);
  assert.equal(getTabs()[0].disabled, true, 'analyzer tab must be locked while ABX is active');
  assert.equal(getTabs()[1].disabled, true, 'compare tab must be locked while ABX is active');

  // 3. Audition X first, then re-entrant keyboard answer while hifi:abxAnswer is in-flight must only submit once (abxBusy guard)
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: '3', bubbles: true, cancelable: true}));
  await flush(6);
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: 'a', bubbles: true, cancelable: true}));
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: 'a', bubbles: true, cancelable: true}));
  await flush(4);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:abxAnswer').length, 1);
  resolveAnswer();
  await flush(6);
  assert.ok(h.$('hifiLabView').textContent.includes('第 2 / 4 轮'));

  // 4. Closing #dialog triggers audio:outputs refresh in hifi-lab
  const outputsBefore = h.ipcCalls.filter(([ch]) => ch === 'audio:outputs').length;
  h.$('dialog').close();
  await flush(6);
  assert.ok(h.ipcCalls.filter(([ch]) => ch === 'audio:outputs').length > outputsBefore);
});

test('L3: Settings Center does not attach hidden sliding-pill to .settings-tabs and opens Hi-Fi Lab directly', async t => {
  const h = await bootRenderer(t);
  await h.runtime.features.showAudioSettings('audio');
  await flush(10);
  const tabs = h.$('dialogBody').querySelector('.settings-tabs');
  assert.ok(tabs);
  assert.equal(tabs.querySelector('.sliding-pill'), null, '.settings-tabs must not attach unused hidden sliding-pill');
  const labBtn = [...h.$('dialogBody').querySelectorAll('button')].find(b => b.textContent.includes('音频实验室'));
  assert.ok(labBtn);
  labBtn.click();
  await flush(8);
  assert.equal(h.$('dialog').open, false);
  assert.equal(h.$('hifiLabView').hidden, false);
});
