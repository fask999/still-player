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

const STREAM_LIB = '11111111-1111-4111-8111-111111111111';
const STREAM_META = '22222222-2222-4222-8222-222222222222';
const ASSET_1 = 'ast1_11111111-1111-4111-8111-111111111111';
const ASSET_2 = 'ast1_22222222-2222-4222-8222-222222222222';
const REF_LIVE = 'ref1_11111111-1111-4111-8111-111111111111';
const REF_HIST = 'ref1_22222222-2222-4222-8222-222222222222';
const REF_ALBUM = 'ref1_33333333-3333-4333-8333-333333333333';
const SESSION_1 = '44444444-4444-4444-8444-444444444444';

const THEME_VARS = {
  obsidian: {
    '--surface-canvas': '#0b0d11',
    '--ink-primary': '#f5f6f8',
    '--ink-secondary': '#d6dbe5c7',
    '--accent-readable': '#A8B9FF',
    '--accent-readable-rgb': '168, 185, 255'
  },
  'warm-studio': {
    '--surface-canvas': '#121110',
    '--ink-primary': '#f6f2ea',
    '--ink-secondary': '#e2dacec7',
    '--accent-readable': '#E8B87E',
    '--accent-readable-rgb': '232, 184, 126'
  },
  'paper-light': {
    '--surface-canvas': '#f4f2ed',
    '--ink-primary': '#17191f',
    '--ink-secondary': '#1c202abd',
    '--accent-readable': '#3b56c2',
    '--accent-readable-rgb': '59, 86, 194'
  }
};

async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

async function waitRaf() {
  await new Promise(resolve => setTimeout(resolve, 20));
  await flush(8);
}

function makeSnap(revision, libSeq, metaSeq, tracks, extra = {}) {
  return {
    revision,
    tracks,
    playlists: extra.playlists || [],
    folders: extra.folders || ['D:\\Music'],
    status: extra.status || {status: 'ready', readOnly: false},
    eventCursors: {
      library: {streamId: STREAM_LIB, sequence: libSeq},
      metadata: {streamId: STREAM_META, sequence: metaSeq}
    }
  };
}

function makeTrack(id, overrides = {}) {
  return {
    id,
    title: `Title ${id}`,
    artist: 'Artist A',
    album: 'Album 1',
    duration: 180,
    discNumber: 1,
    trackNumber: 1,
    sampleRate: 48000,
    valid: true,
    supported: true,
    path: `D:\\Music\\${id}.flac`,
    subsong: 0,
    editionKey: 'ed1_' + 'a'.repeat(64),
    ...overrides
  };
}

function makeStftMatrix(overrides = {}) {
  const freqBands = overrides.freqBands ?? 4;
  const timeBuckets = overrides.timeBuckets ?? 6;
  const values = overrides.values ?? Float32Array.from(
    {length: freqBands * timeBuckets},
    (_, idx) => -110 + (idx % 12) * 8
  );
  return {
    windowFrames: 2048,
    hopFrames: 512,
    nyquistHz: 24000,
    freqBands,
    timeBuckets,
    freqScale: 'linear',
    unit: 'dBFS',
    scaleRangeDb: [-120, 0],
    aggregationRule: 'channel-mean-power-max-per-bucket',
    freqBoundsHz: Array.from({length: freqBands}, (_, i) => [i * (24000 / freqBands), (i + 1) * (24000 / freqBands)]),
    timeBoundsSec: Array.from({length: timeBuckets}, (_, i) => [i * 0.5, (i + 1) * 0.5]),
    memoryBytesUsed: 1024,
    values,
    ...overrides
  };
}

function createDomEnv(htmlSource) {
  const canvasLog = new WeakMap();
  const canvasSizes = new WeakMap();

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
          if (!rec.capture && node !== this) continue;
          if (rec.capture) {
            if (rec.once) node.removeEventListener(event.type, rec.fn, true);
            rec.fn.call(node, event);
          }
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
    set width(v) { this._props.set('width', String(v)); }
    get width() { return this._props.get('width') || ''; }
    set height(v) { this._props.set('height', String(v)); }
    get height() { return this._props.get('height') || ''; }
    set display(v) { this._props.set('display', String(v)); }
    get display() { return this._props.get('display') || ''; }
    set flexWrap(v) { this._props.set('flex-wrap', String(v)); }
    get flexWrap() { return this._props.get('flex-wrap') || ''; }
  }

  class MiniClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    _sync() { this._el._attrs.set('class', [...this._set].join(' ')); }
    _load(str) { this._set = new Set(String(str || '').trim().split(/\s+/).filter(Boolean)); }
    add(...names) { for (const n of names) if (n) this._set.add(n); this._sync(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._sync(); }
    toggle(name, force) {
      const has = this._set.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this._set.add(name); else this._set.delete(name);
      this._sync();
      return next;
    }
    contains(name) { return this._set.has(name); }
  }

  function matchesSimple(el, sel) {
    const s = sel.trim();
    if (!s || s === '*') return true;
    const isMatch = s.match(/^:is\((.+)\)$/);
    if (isMatch) return isMatch[1].split(',').some(sub => matchesSimple(el, sub));
    let rest = s;
    const notMatches = [];
    rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner) => { notMatches.push(inner); return ''; });
    for (const nm of notMatches) if (matchesSimple(el, nm)) return false;
    const attrMatches = [];
    rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, k, v1, v2, v3) => {
      attrMatches.push([k.trim(), v1 ?? v2 ?? v3]);
      return '';
    });
    for (const [k, v] of attrMatches) {
      if (!el.hasAttribute(k)) return false;
      if (v !== undefined && el.getAttribute(k) !== v) return false;
    }
    const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch) { if (el.id !== idMatch[1]) return false; rest = rest.replace(idMatch[0], ''); }
    const classes = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/g)].map(m => m[1]);
    rest = rest.replace(/\.[A-Za-z0-9_-]+/g, '');
    for (const c of classes) if (!el.classList.contains(c)) return false;
    let failedPseudo = false;
    rest = rest.replace(/:disabled/g, () => { if (!el.disabled) failedPseudo = true; return ''; });
    if (failedPseudo) return false;
    const tag = rest.trim().toUpperCase();
    if (tag && el.tagName !== tag) return false;
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some(branch => {
      const parts = branch.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return false;
      if (!matchesSimple(el, parts[parts.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    });
  }

  class MiniElement extends MiniEventTarget {
    constructor(tagName) {
      super();
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentElement = null;
      this._attrs = new Map();
      this._text = '';
      this.style = new MiniStyle();
      this.classList = new MiniClassList(this);
      this.disabled = false;
      this.hidden = false;
      this._value = '';
      this.checked = false;
      this.type = '';
      this.open = false;
      this.width = 0;
      this.height = 0;
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 600;
      this.clientWidth = 560;
      this.tabIndex = 0;
      this.dataset = new Proxy({}, {
        get: (_, key) => {
          const attr = 'data-' + String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
          return this._attrs.get(attr);
        },
        set: (_, key, val) => {
          const attr = 'data-' + String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
          this._attrs.set(attr, String(val));
          return true;
        },
        deleteProperty: (_, key) => {
          const attr = 'data-' + String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
          this._attrs.delete(attr);
          return true;
        }
      });
    }
    get id() { return this._attrs.get('id') || ''; }
    set id(v) { this._attrs.set('id', String(v)); }
    get className() { return this._attrs.get('class') || ''; }
    set className(v) { this._attrs.set('class', String(v)); this.classList._load(v); }
    get textContent() {
      if (this.children.length) return this._text + this.children.map(c => c.textContent).join('');
      return this._text;
    }
    set textContent(v) { this.children = []; this._text = v == null ? '' : String(v); }
    get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
    get value() {
      if (this.tagName === 'SELECT' && !this._value) return this.options[0]?.value || '';
      return this._value;
    }
    set value(v) { this._value = v == null ? '' : String(v); }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === doc.documentElement) return true; cur = cur.parentElement; }
      return false;
    }
    setAttribute(k, v) {
      const key = String(k).toLowerCase();
      if (key === 'class') this.className = v;
      else if (key === 'hidden') this.hidden = true;
      else if (key === 'disabled') this.disabled = true;
      else if (key === 'value') this.value = String(v);
      else if (key === 'type') this.type = String(v);
      this._attrs.set(key, String(v));
    }
    getAttribute(k) {
      const key = String(k).toLowerCase();
      if (key === 'hidden') return this.hidden ? '' : null;
      if (key === 'disabled') return this.disabled ? '' : null;
      return this._attrs.has(key) ? this._attrs.get(key) : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    removeAttribute(k) {
      const key = String(k).toLowerCase();
      if (key === 'hidden') this.hidden = false;
      if (key === 'disabled') this.disabled = false;
      this._attrs.delete(key);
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
      if (!ref) return this.appendChild(n);
      const idx = this.children.indexOf(ref);
      if (idx < 0) return this.appendChild(n);
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.splice(idx, 0, n);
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
    close() { if (this.open) { this.open = false; this.dispatchEvent(new MiniEvent('close')); } }
    scrollIntoView() {}
    getBoundingClientRect() {
      const custom = canvasSizes.get(this);
      if (custom) return {left: 0, top: 0, right: custom.width, bottom: custom.height, width: custom.width, height: custom.height};
      return {left: 40, top: 40, right: 440, bottom: 260, width: 400, height: 220};
    }
    getContext() {
      let log = canvasLog.get(this);
      if (!log) {
        log = {draws: 0, fills: [], texts: [], transforms: [], fillStyle: ''};
        canvasLog.set(this, log);
      }
      return {
        set fillStyle(v) { log.fillStyle = v; },
        get fillStyle() { return log.fillStyle; },
        setTransform(...args) { log.transforms.push(args); },
        clearRect() { log.draws++; },
        fillRect(x, y, w, h) { log.fills.push({x, y, w, h, style: log.fillStyle}); },
        beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, fill() {}, save() {}, restore() {},
        fillText(text) { log.texts.push({text, style: log.fillStyle}); },
        createLinearGradient: () => ({addColorStop() {}}),
        createRadialGradient: () => ({addColorStop() {}})
      };
    }
  }

  const doc = new MiniEventTarget();
  doc.documentElement = new MiniElement('HTML');
  doc.head = new MiniElement('HEAD');
  doc.body = new MiniElement('BODY');
  doc.body.dataset.theme = 'obsidian';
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
          el.setAttribute(am[1], am[2] ?? '');
        }
        stack[stack.length - 1].append(el);
        if (!selfClosing) stack.push(el);
      } else if (m[4] && m[4].trim()) {
        stack[stack.length - 1]._text += m[4].trim();
      }
    }
  }
  return {MiniEvent, MiniEventTarget, MiniElement, doc, canvasLog, canvasSizes};
}

async function bootRenderer(t, {
  tracks,
  readOnly = false,
  playerReadOnly = false,
  capabilitiesOverrides = {},
  libraryStatusOverrides = {},
  disableObservers = false,
  ipcOverrides = {}
} = {}) {
  const {MiniEvent, MiniEventTarget, MiniElement, doc, canvasLog, canvasSizes} = createDomEnv(HTML_SOURCE);
  const sampleTracks = tracks || [
    makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1', trackNumber: 1}),
    makeTrack('t2', {assetId: ASSET_2, title: 'Mvt 2', trackNumber: 2})
  ];
  const samplePlayer = {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
    position: 10, duration: 180, volume: 1, currentTrackId: sampleTracks[0]?.id || null, currentTrack: sampleTracks[0] || null,
    playbackOrders: [{id: 0, name: '顺序播放'}],
    playbackOrder: {id: 0, name: '顺序播放'},
    ...(playerReadOnly ? {readOnly: true} : {})
  };
  const ipcCalls = [];
  const styleReads = [];
  const mutationObservers = [];
  const resizeObservers = [];
  const mediaQueries = [];
  const listeners = new Map();
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: makeSnap(1, 1, 1, sampleTracks, {status: {readOnly, ...libraryStatusOverrides}}),
      player: samplePlayer,
      settings: {
        appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView: 'albums', showAudioSpecs: true},
        lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true},
        library: {watchFolders: false}
      },
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dac', name: 'DAC'}}}},
      capabilities: {persistUIState: !readOnly, spectrum: true, exportDiagnostics: !readOnly, ...capabilitiesOverrides},
      selectedSource: 'local'
    })],
    ['library:list', () => makeSnap(1, 1, 1, sampleTracks, {status: {readOnly, ...libraryStatusOverrides}})],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dac', name: 'DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dac', name: 'DAC', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, abxSupported: true})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'DAC'}})],
    ['app:restoreInfo', () => ({dataDir: 'D:\\STILL\\data'})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'empty', lines: []})],
    ['hifi:abxState', () => ({status: 'idle'})],
    ['hifi:cancelAnalysis', () => ({cancelled: true})]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const winEvents = new MiniEventTarget();
  let uuidSeq = 1;
  const win = {
    document: doc, innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    Event: MiniEvent, CustomEvent: MiniEvent, Element: MiniElement, HTMLElement: MiniElement,
    AbortController,
    crypto: {randomUUID: () => `req-pr2-${uuidSeq++}`},
    CSS: {escape: s => String(s)},
    performance: {now: () => Date.now()},
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: (type, fn, opts) => winEvents.addEventListener(type, fn, opts),
    removeEventListener: (type, fn, opts) => winEvents.removeEventListener(type, fn, opts),
    dispatchEvent: ev => winEvents.dispatchEvent(ev),
    getComputedStyle: target => ({
      opacity: '1', transform: 'none', gridTemplateColumns: '180px 180px 180px',
      getPropertyValue: name => {
        if (target === doc.body) {
          styleReads.push(name);
          const isLight = doc.body.dataset.theme === 'paper-light' && !doc.body.classList.contains('listening');
          const key = isLight ? 'paper-light' : (doc.body.dataset.theme === 'warm-studio' ? 'warm-studio' : 'obsidian');
          return THEME_VARS[key][name] || '';
        }
        return '';
      }
    }),
    Intl, URL, console,
    still: {
      invoke: async (ch, payload = {}) => {
        ipcCalls.push([ch, JSON.parse(JSON.stringify(payload))]);
        const handler = handlers.get(ch);
        return handler ? await handler(payload) : null;
      },
      on: (channel, handler) => {
        if (!listeners.has(channel)) listeners.set(channel, new Set());
        const callbacks = listeners.get(channel);
        const listener = value => handler(value);
        callbacks.add(listener);
        return () => callbacks.delete(listener);
      }
    }
  };
  if (!disableObservers) {
    win.MutationObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.target = null;
        this.options = null;
        this.disconnected = false;
        mutationObservers.push(this);
      }
      observe(target, options) { this.target = target; this.options = options; this.disconnected = false; }
      disconnect() { this.disconnected = true; }
    };
    win.ResizeObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.observed = [];
        this.disconnected = false;
        resizeObservers.push(this);
      }
      observe(target) { this.observed.push(target); this.disconnected = false; }
      disconnect() { this.disconnected = true; }
    };
    win.matchMedia = query => {
      const mq = {
        query,
        matches: false,
        listeners: new Set(),
        addEventListener(type, fn) { if (type === 'change') mq.listeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'change') mq.listeners.delete(fn); },
        trigger() { for (const fn of [...mq.listeners]) fn({matches: false, media: query}); }
      };
      mediaQueries.push(mq);
      return mq;
    };
  }
  win.window = win;
  const ctx = vm.createContext(win);
  for (const file of SCRIPT_FILES) {
    vm.runInContext(SCRIPTS[file], ctx, {filename: path.join(RENDERER_DIR, file)});
  }
  doc.dispatchEvent(new MiniEvent('DOMContentLoaded'));
  await flush(16);
  t.after(() => { try { win.StillRuntime?.dispose?.(); } catch {} });
  return {
    win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime,
    ipcCalls, styleReads, mutationObservers, resizeObservers, mediaQueries,
    canvasLog, canvasSizes, MiniEvent,
    emit(channel, payload) {
      for (const cb of [...(listeners.get(channel) || [])]) cb(payload);
    }
  };
}

function findButton(root, label) {
  return root.querySelectorAll('button').find(b => b.textContent.trim() === label);
}

test('v14-pr2-metrics: displays PLR and custom DR with non-TT DR disclaimer, missing/zero distinction, legacy history notice, and zero Hi-Res verdict labels', async t => {
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly
        ? {
          kind: 'track',
          algorithmVersion: 'still-pcm-analysis-v1',
          integratedLufs: -15.4,
          truePeakDbtp: -1.1,
          plr: null,
          drScore: undefined,
          historical: true,
          stale: false,
          fromPersistedCache: true
        }
        : {
          kind: 'track',
          algorithmVersion: 'still-pcm-analysis-v2',
          drAlgorithmVersion: 'still-dr-3s-p95-p10-v1',
          drStandard: 'still-app-custom',
          integratedLufs: -14.0,
          truePeakDbtp: -0.5,
          plr: 13.5,
          drScore: 0,
          source: {container: 'flac', format: 'S24LE', rate: 48000, validBits: 24, channels: 2},
          measurementRef: REF_LIVE
        },
      'hifi:album': p => p.historyOnly
        // Legacy history mock without tracks / plr / drScore must not throw
        ? {integratedLufs: -12.0, truePeakDbtp: -0.8, historical: true, stale: true}
        : {
          kind: 'album',
          algorithmVersion: 'still-pcm-analysis-v2',
          integratedLufs: -13.2,
          truePeakDbtp: -0.4,
          plr: 12.8,
          drScore: null,
          tracks: [
            {title: 'One', integratedLufs: -13.5, truePeakDbtp: -0.6, plr: 12.9, drScore: 8.4},
            {title: 'Silence', integratedLufs: null, truePeakDbtp: null, plr: null, drScore: null}
          ],
          measurementRef: REF_ALBUM
        }
    }
  });
  const view = h.$('hifiLabView');
  h.runtime.app.setView('lab');
  await flush(10);

  // Track & album history slots
  const trackHist = view.querySelector('[data-history-slot="track"]');
  const albumHist = view.querySelector('[data-history-slot="album"]');
  assert.ok(trackHist && albumHist);
  assert.equal(trackHist.querySelector('[data-metric="plr"]').textContent, '—');
  assert.equal(trackHist.querySelector('[data-metric="dr"]').textContent, '—');
  assert.match(trackHist.querySelector('[data-dr-note="true"]').textContent, /本应用自定义动态跨度（3s P95–P10，非标准 TT DR）/);
  assert.match(trackHist.textContent, /旧算法历史记录，建议重测/);
  assert.doesNotMatch(trackHist.textContent, /文件已变更|可能已过期/);
  assert.equal(trackHist.querySelector('.lab-history-note').classList.contains('is-stale'), true);
  assert.equal(albumHist.querySelector('[data-metric="plr"]').textContent, '—');
  assert.equal(albumHist.querySelector('[data-metric="dr"]').textContent, '—');
  assert.match(albumHist.textContent, /文件已变更，建议重测/);

  // Live track measurement distinguishes genuine 0 from missing
  findButton(view.querySelector('.lab-source-bar'), '分析').click();
  await flush(10);
  const liveTrack = view.querySelector('[data-result-slot="active"]');
  assert.equal(liveTrack.querySelector('[data-metric="plr"]').textContent, '13.50 dB');
  assert.equal(liveTrack.querySelector('[data-metric="dr"]').textContent, '0.00 dB');
  assert.match(liveTrack.querySelector('[data-dr-note="true"]').textContent, /非标准 TT DR.*still-dr-3s-p95-p10-v1.*still-pcm-analysis-v2/);
  assert.doesNotMatch(view.textContent, /真\s*\/?\s*假\s*Hi-Res|真\s*Hi-Res|假\s*Hi-Res|假无损|伪无损/i);

  // Live album measurement displays per-track PLR & custom DR with explicit missing values
  findButton(view.querySelector('.lab-source-bar'), '测专辑').click();
  await flush(10);
  const liveAlbum = view.querySelector('[data-result-slot="active"]');
  assert.equal(liveAlbum.querySelector('[data-metric="plr"]').textContent, '12.80 dB');
  assert.equal(liveAlbum.querySelector('[data-metric="dr"]').textContent, '—');
  const dds = liveAlbum.querySelectorAll('dd').map(el => el.textContent);
  assert.match(dds[0], /PLR 12\.90 dB · 自定义 DR 8\.40 dB/);
  assert.match(dds[1], /PLR — · 自定义 DR —/);
  assert.doesNotMatch(view.textContent, /真\s*\/?\s*假\s*Hi-Res|真\s*Hi-Res|假\s*Hi-Res|假无损|伪无损/i);
});

test('v14-pr2-stft-canvas: opts in includeStft outside .lab-source-bar, renders accessible summary, redraws on theme/listening/resize/DPR without re-analyzing, and cleans up observers', async t => {
  const stft = makeStftMatrix();
  const trackNoRate = makeTrack('t1', {assetId: ASSET_1, title: 'Alpha', sampleRate: null});
  const trackTwo = makeTrack('t2', {assetId: ASSET_2, title: 'Beta', sampleRate: 48000});
  const h = await bootRenderer(t, {
    tracks: [trackNoRate, trackTwo],
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly
        ? {integratedLufs: -18, truePeakDbtp: -1, plr: 17, drScore: 7, historical: true}
        : {
          source: {container: 'flac', format: 'S24LE', rate: 48000, validBits: 24, channels: 2},
          integratedLufs: -14, truePeakDbtp: -0.5, plr: 13.5, drScore: 9.2,
          spectrum: {bands: [{minHz: 20, maxHz: 250, fraction: 0.4}, {minHz: 250, maxHz: 4000, fraction: 0.6}]},
          ...(p.includeStft ? {stft} : {})
        },
      'hifi:album': p => p.historyOnly ? null : {integratedLufs: -14, truePeakDbtp: -0.5, plr: 13.5, tracks: []},
      'hifi:abxStart': () => ({status: 'active', sessionId: SESSION_1, plannedTrials: 16, answered: 0, levelMatch: 'original', trial: 1})
    }
  });
  const view = h.$('hifiLabView');
  const bar = () => view.querySelector('.lab-source-bar');
  h.runtime.app.setView('lab');
  await flush(10);

  // STFT checkbox stays outside .lab-source-bar so search box remains first input inside .lab-source-bar
  assert.equal(bar().querySelector('input').type, 'search');
  const stftCheck = view.querySelector('[data-stft-control="true"] input');
  assert.ok(stftCheck);
  assert.equal(stftCheck.checked, false);

  // Default live analysis omits/false includeStft
  findButton(bar(), '分析').click();
  await waitRaf();
  const liveCalls = () => h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true);
  assert.equal(liveCalls().length, 1);
  assert.equal(Boolean(liveCalls()[0][1].includeStft), false);
  assert.equal(view.querySelector('[data-chart="stft"]'), null);

  // Enable STFT checkbox -> sends includeStft: true on single-track analyze only
  stftCheck.checked = true;
  stftCheck.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  findButton(bar(), '分析').click();
  await waitRaf();
  assert.equal(liveCalls().length, 2);
  assert.equal(liveCalls()[1][1].includeStft, true);
  assert.ok(h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly === true).every(([, p]) => !p.includeStft));

  const specCanvas = view.querySelector('[data-chart="spectrum"]');
  const stftCanvas = view.querySelector('[data-chart="stft"]');
  assert.ok(specCanvas && stftCanvas);
  assert.equal(specCanvas.classList.contains('lab-chart-canvas'), true);
  assert.equal(stftCanvas.classList.contains('lab-chart-canvas'), true);
  assert.equal(specCanvas.getAttribute('aria-label'), '频段能量分布图');
  assert.equal(stftCanvas.getAttribute('aria-label'), 'STFT 频谱图');

  const summary = view.querySelector('[data-chart-summary="stft"]').textContent;
  assert.match(summary, /2048.*512.*0–24000 Hz.*4 × 时间桶 6.*dBFS.*\[-120, 0\].*channel-mean-power-max-per-bucket/);

  const analyzeCountBeforeEnv = liveCalls().length;
  const stftLog = h.canvasLog.get(stftCanvas);
  const specLog = h.canvasLog.get(specCanvas);
  assert.ok(stftLog.draws >= 1 && specLog.draws >= 1);

  const bodyObserver = h.mutationObservers.find(obs =>
    obs.target === h.doc.body && !obs.disconnected &&
    obs.options?.attributeFilter?.includes('data-theme') &&
    obs.options?.attributeFilter?.includes('class'));
  const resizeObserver = h.resizeObservers.find(obs => obs.observed.includes(stftCanvas) && !obs.disconnected);
  assert.ok(bodyObserver && resizeObserver);
  assert.ok(bodyObserver.options.attributeFilter.includes('data-theme'));
  assert.ok(bodyObserver.options.attributeFilter.includes('class'));

  // 1) Theme switch to warm-studio redraws reading CSS vars without re-calling hifi:analyze
  const prevDraws = stftLog.draws;
  let fillStart = stftLog.fills.length;
  let textStart = stftLog.texts.length;
  h.styleReads.length = 0;
  h.doc.body.dataset.theme = 'warm-studio';
  bodyObserver.cb([{type: 'attributes', attributeName: 'data-theme'}]);
  assert.equal(stftLog.draws, prevDraws + 1);
  assert.ok(h.styleReads.includes('--surface-canvas'));
  assert.ok(h.styleReads.includes('--ink-primary'));
  assert.ok(h.styleReads.includes('--ink-secondary'));
  assert.ok(stftLog.fills.slice(fillStart).some(f => f.x === 0 && f.y === 0 && f.style === '#121110'));
  assert.ok(stftLog.texts.slice(textStart).some(entry => entry.style === '#f6f2ea'));
  assert.ok(stftLog.texts.slice(textStart).some(entry => entry.style === '#e2dacec7'));
  assert.equal(liveCalls().length, analyzeCountBeforeEnv);

  // 2) Theme switch to paper-light redraws with light canvas palette
  fillStart = stftLog.fills.length;
  textStart = stftLog.texts.length;
  h.doc.body.dataset.theme = 'paper-light';
  bodyObserver.cb([{type: 'attributes', attributeName: 'data-theme'}]);
  assert.equal(stftLog.draws, prevDraws + 2);
  assert.ok(stftLog.fills.slice(fillStart).some(f => f.x === 0 && f.y === 0 && f.style === '#f4f2ed'));
  assert.ok(stftLog.texts.slice(textStart).some(entry => entry.style === '#17191f'));
  assert.ok(stftLog.texts.slice(textStart).some(entry => entry.style === '#1c202abd'));
  assert.equal(liveCalls().length, analyzeCountBeforeEnv);

  // 3) Listening mode (.listening) forces dark palette redraw without re-analyzing
  fillStart = stftLog.fills.length;
  textStart = stftLog.texts.length;
  h.doc.body.classList.add('listening');
  bodyObserver.cb([{type: 'attributes', attributeName: 'class'}]);
  assert.equal(stftLog.draws, prevDraws + 3);
  assert.ok(stftLog.fills.slice(fillStart).some(f => f.x === 0 && f.y === 0 && f.style === '#0b0d11'));
  assert.ok(stftLog.texts.slice(textStart).some(entry => entry.style === '#f5f6f8'));
  assert.ok(stftLog.texts.slice(textStart).some(entry => entry.style === '#d6dbe5c7'));
  assert.equal(liveCalls().length, analyzeCountBeforeEnv);

  // 4) Resize & window.resize redraw without re-analyzing
  h.canvasSizes.set(stftCanvas, {width: 640, height: 240});
  resizeObserver.cb([{target: stftCanvas}]);
  assert.equal(stftCanvas.width, 640);
  assert.equal(stftCanvas.height, 240);
  assert.equal(liveCalls().length, analyzeCountBeforeEnv);
  const drawsBeforeWinResize = stftLog.draws;
  h.win.dispatchEvent(new h.MiniEvent('resize'));
  assert.equal(stftLog.draws, drawsBeforeWinResize + 1);

  // 5) DPR change rescales canvas buffer without re-analyzing
  const activeMq = h.mediaQueries.find(mq => mq.query.includes('resolution:') && mq.listeners.size > 0);
  assert.ok(activeMq);
  h.win.devicePixelRatio = 2;
  activeMq.trigger();
  assert.equal(stftCanvas.width, 1280);
  assert.equal(stftCanvas.height, 480);
  assert.equal(liveCalls().length, analyzeCountBeforeEnv);

  // 6) Unmount while STFT canvas is mounted disconnects observers & removes DPR listeners
  assert.equal(bodyObserver.disconnected, false);
  assert.equal(resizeObserver.disconnected, false);
  h.runtime.hifiLab.unmount();
  assert.equal(bodyObserver.disconnected, true);
  assert.equal(resizeObserver.disconnected, true);
  assert.ok(h.mediaQueries.filter(mq => mq.query.includes('resolution:')).every(mq => mq.listeners.size === 0));

  // 7) Album analysis never sends includeStft even while checkbox stays checked
  h.runtime.app.setView('lab');
  await flush(6);
  assert.equal(view.querySelector('[data-chart="stft"]'), null);
  findButton(bar(), '测专辑').click();
  await flush(8);
  const albumCall = h.ipcCalls.filter(([ch, p]) => ch === 'hifi:album' && p.historyOnly !== true).at(-1);
  assert.equal(Object.hasOwn(albumCall[1], 'includeStft'), false);

  // 8) ensureSampleRate never sends includeStft even when STFT checkbox was checked
  h.runtime.hifiLab.assignTrackSample('a', trackNoRate);
  h.runtime.hifiLab.assignTrackSample('b', trackTwo);
  view.querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  const beforeStart = liveCalls().length;
  findButton(view, '开始 ABX').click();
  await flush(12);
  const probeCalls = liveCalls().slice(beforeStart);
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0][1].probeOnly, true);
  assert.equal(Object.hasOwn(probeCalls[0][1], 'includeStft'), false);

  // 9) Environment without MutationObserver / ResizeObserver / matchMedia degrades cleanly
  const hDeg = await bootRenderer(t, {
    disableObservers: true,
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly ? null : {integratedLufs: -14, truePeakDbtp: -1, plr: 13, drScore: 8, stft}
    }
  });
  hDeg.runtime.app.setView('lab');
  await flush(6);
  const checkDeg = hDeg.$('hifiLabView').querySelector('[data-stft-control="true"] input');
  checkDeg.checked = true;
  checkDeg.dispatchEvent(new hDeg.MiniEvent('change', {bubbles: true}));
  findButton(hDeg.$('hifiLabView').querySelector('.lab-source-bar'), '分析').click();
  await waitRaf();
  assert.ok(hDeg.$('hifiLabView').querySelector('[data-chart="stft"]'));
});

test('v14-pr2-abx-offset: sends maxOffsetFrames (default 16384, supports 0), keeps compare default 4096, sanitizes errors, and leaks no blind data', async t => {
  let abxError = null;
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:abxStart': () => {
        if (abxError) throw abxError;
        return {status: 'active', sessionId: SESSION_1, plannedTrials: 16, answered: 0, levelMatch: 'original', trial: 1};
      },
      'hifi:compare': () => ({status: 'equal', offsetFrames: 0, differingFrames: 0, differingFrameRate: 0, peakDifference: 0, rmsDifference: 0})
    }
  });
  const view = h.$('hifiLabView');
  const t1 = makeTrack('t1', {assetId: ASSET_1, title: 'Sample One', sampleRate: 48000});
  const t2 = makeTrack('t2', {assetId: ASSET_2, title: 'Sample Two', sampleRate: 48000});
  h.runtime.app.setView('lab');
  await flush(6);
  h.runtime.hifiLab.assignTrackSample('a', t1);
  h.runtime.hifiLab.assignTrackSample('b', t2);
  await flush(6);

  // Compare keeps default 4096 and supports up to 16384
  const cmpOffset = view.querySelector('[data-compare-offset="true"]');
  assert.equal(cmpOffset.value, '4096');
  findButton(view, '逐帧对比 A / B').click();
  await flush(8);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:compare').at(-1)[1].maxOffsetFrames, 4096);
  const cmpOffsetAfter = view.querySelector('[data-compare-offset="true"]');
  assert.ok(cmpOffsetAfter);
  cmpOffsetAfter.value = '16384';
  cmpOffsetAfter.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  findButton(view, '逐帧对比 A / B').click();
  await flush(8);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:compare').at(-1)[1].maxOffsetFrames, 16384);
  assert.equal(view.querySelectorAll('[data-export-format]').length, 0);

  // Switch to ABX tab -> default maxOffsetFrames is 16384
  view.querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  const abxOffset = view.querySelector('[data-abx-offset="true"]');
  assert.equal(abxOffset.value, '16384');

  // Out-of-range value rejected before hitting IPC
  abxOffset.value = '20000';
  findButton(view, '开始 ABX').click();
  await flush(6);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:abxStart').length, 0);
  assert.match(view.textContent, /0 至 16384/);

  // Backend overlap < 0.2s / alignment error displayed cleanly
  abxError = Object.assign(new Error('裁后重叠不足 0.2 秒，无法确认公平对齐'), {code: 'ABX_ALIGNMENT'});
  abxOffset.value = '0';
  abxOffset.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  findButton(view, '开始 ABX').click();
  await flush(8);
  const zeroStart = h.ipcCalls.filter(([ch]) => ch === 'hifi:abxStart').at(-1);
  assert.equal(zeroStart[1].maxOffsetFrames, 0);
  assert.match(view.textContent, /裁后重叠不足 0\.2 秒/);

  // Suspicious leak text (paths / hashes / gainDb / offsetFrames) is sanitized
  abxError = Object.assign(new Error('offsetFrames=123 C:\\secret\\a.wav gainDb=-2.1'), {code: 'ABX_ALIGNMENT'});
  findButton(view, '开始 ABX').click();
  await flush(8);
  assert.doesNotMatch(view.textContent, /offsetFrames|C:\\secret|gainDb/);
  assert.match(view.textContent, /无法确认两段公平对齐/);

  // Active blind console reveals no sensitive fields and offers no report export
  abxError = null;
  findButton(view, '开始 ABX').click();
  await flush(8);
  const consoleEl = view.querySelector('.abx-console');
  assert.ok(consoleEl);
  assert.doesNotMatch(consoleEl.textContent, /offset|gain|commonTrim|Sample One|Sample Two|\.flac|\.wav|\.tmp|[a-f0-9]{32}/i);
  assert.equal(view.querySelectorAll('[data-export-format]').length, 0);
});

test('v14-pr2-report-export: exports md/json with measurementRef, handles saved/cancelled/ERR_REPORT_REFERENCE, disables without ref or in readOnly/smoke, and omits from ABX', async t => {
  let exportReply = () => ({saved: true});
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly
        ? {kind: 'track', integratedLufs: -15, truePeakDbtp: -1, plr: 14, drScore: 7, historical: true, measurementRef: REF_HIST}
        : {kind: 'track', integratedLufs: -14, truePeakDbtp: -0.5, plr: 13.5, drScore: 8.5, measurementRef: REF_LIVE},
      'hifi:exportReport': p => exportReply(p)
    }
  });
  const view = h.$('hifiLabView');
  h.runtime.app.setView('lab');
  await flush(8);
  const exportCalls = () => h.ipcCalls.filter(([ch]) => ch === 'hifi:exportReport');

  // Live result with valid ref exports md/json in clean toast state
  exportReply = () => ({saved: true});
  findButton(view.querySelector('.lab-source-bar'), '分析').click();
  await flush(10);

  const active = view.querySelector('[data-result-slot="active"]');
  const mdBtn = active.querySelector('[data-export-format="md"]');
  const jsonBtn = active.querySelector('[data-export-format="json"]');
  assert.equal(mdBtn.disabled, false);
  assert.equal(jsonBtn.disabled, false);

  // {saved: true}
  mdBtn.click();
  await flush(10);
  assert.deepEqual(exportCalls()[0][1], {measurementRef: REF_LIVE, format: 'md'});
  assert.match(active.querySelector('[data-report-status="true"]').textContent, /已保存/);
  assert.equal(h.$('toast').dataset.tone, undefined);

  // {cancelled: true} -> quiet cancel without error
  const toastAfterSave = h.$('toast').textContent;
  exportReply = () => ({cancelled: true});
  jsonBtn.click();
  await flush(10);
  assert.deepEqual(exportCalls()[1][1], {measurementRef: REF_LIVE, format: 'json'});
  assert.equal(active.querySelector('[data-report-status="true"]').hidden, true);
  assert.equal(h.$('toast').dataset.tone, undefined);
  assert.equal(h.$('toast').textContent, toastAfterSave);

  // ERR_REPORT_REFERENCE -> expiration message and disabled buttons
  exportReply = () => { throw Object.assign(new Error('ERR_REPORT_REFERENCE'), {code: 'ERR_REPORT_REFERENCE'}); };
  mdBtn.click();
  await flush(10);
  assert.deepEqual(exportCalls()[2][1], {measurementRef: REF_LIVE, format: 'md'});
  assert.match(active.querySelector('[data-report-status="true"]').textContent, /引用已过期/);
  assert.equal(mdBtn.disabled, true);
  assert.equal(jsonBtn.disabled, true);

  // History slot with valid ref can export too; ERR_REPORT_WRITE surfaces error
  // (isolated instance: live track analysis clears trackHistoryResult and avoids toast queue interference)
  const hHist = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly
        ? {kind: 'track', integratedLufs: -15, truePeakDbtp: -1, plr: 14, drScore: 7, historical: true, measurementRef: REF_HIST}
        : {kind: 'track', integratedLufs: -14, truePeakDbtp: -0.5, plr: 13.5, drScore: 8.5, measurementRef: REF_LIVE},
      'hifi:exportReport': () => { throw Object.assign(new Error('ERR_REPORT_WRITE'), {code: 'ERR_REPORT_WRITE'}); }
    }
  });
  const histView = hHist.$('hifiLabView');
  hHist.runtime.app.setView('lab');
  await flush(8);
  const hist = histView.querySelector('[data-history-slot="track"]');
  assert.ok(hist);
  hist.querySelector('[data-export-format="json"]').click();
  await flush(10);
  const histExportCalls = hHist.ipcCalls.filter(([ch]) => ch === 'hifi:exportReport');
  assert.deepEqual(histExportCalls[0][1], {measurementRef: REF_HIST, format: 'json'});
  assert.match(hist.querySelector('[data-report-status="true"]').textContent, /写入失败/);
  assert.equal(hHist.$('toast').dataset.tone, 'error');
  assert.match(hHist.$('toast').textContent, /写入失败/);

  // Disabled without measurementRef
  const hNoRef = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly ? null : {kind: 'track', integratedLufs: -14, truePeakDbtp: -1, plr: 13, drScore: 8}
    }
  });
  hNoRef.runtime.app.setView('lab');
  await flush(6);
  findButton(hNoRef.$('hifiLabView').querySelector('.lab-source-bar'), '分析').click();
  await flush(8);
  assert.equal(hNoRef.$('hifiLabView').querySelector('[data-export-format="md"]').disabled, true);
  assert.equal(hNoRef.$('hifiLabView').querySelector('[data-export-format="json"]').disabled, true);

  // Disabled in readOnly and smoke/recovery modes
  for (const opts of [
    {readOnly: true},
    {capabilitiesOverrides: {smoke: true}},
    {capabilitiesOverrides: {smokeMode: true}},
    {capabilitiesOverrides: {recovery: true}},
    {capabilitiesOverrides: {reportExportEnabled: false}}
  ]) {
    const hGate = await bootRenderer(t, {
      ...opts,
      ipcOverrides: {
        'hifi:analyze': p => p.historyOnly ? null : {kind: 'track', integratedLufs: -14, truePeakDbtp: -1, plr: 13, drScore: 8, measurementRef: REF_LIVE}
      }
    });
    hGate.runtime.app.setView('lab');
    await flush(6);
    findButton(hGate.$('hifiLabView').querySelector('.lab-source-bar'), '分析').click();
    await flush(8);
    const gateView = hGate.$('hifiLabView');
    assert.equal(gateView.querySelector('[data-export-format="md"]').disabled, true);
    assert.equal(gateView.querySelector('[data-export-format="json"]').disabled, true);
  }
});

test('opening and leaving the lab in desktop smoke sends no restricted analysis or preview IPC', async t => {
  const h = await bootRenderer(t, {capabilitiesOverrides: {persistUIState: false}});
  h.runtime.app.setView('lab');
  await flush(6);
  assert.equal(h.$('hifiLabView').hidden, false);
  assert.ok(h.ipcCalls.some(([channel]) => channel === 'audio:outputs'));
  h.runtime.app.setView('albums');
  await flush(6);
  assert.deepEqual(h.ipcCalls.filter(([channel]) => channel.startsWith('hifi:')), []);
});

test('v14-pr2-budgets: app.js < 3400 lines, CSS <= 92928B, room.css:818 uses --hifi-warn, and zero new renderer source files', () => {
  const appSource = fs.readFileSync(path.join(RENDERER_DIR, 'app.js'), 'utf8');
  assert.ok(appSource.split('\n').length < 3400, `app.js split lines exceeded 3400: ${appSource.split('\n').length}`);

  const cssFiles = fs.readdirSync(RENDERER_DIR).filter(f => f.endsWith('.css')).sort();
  const jsFiles = fs.readdirSync(RENDERER_DIR).filter(f => f.endsWith('.js')).sort();
  const totalCssBytes = cssFiles.reduce((sum, name) => sum + fs.statSync(path.join(RENDERER_DIR, name)).size, 0);
  assert.ok(totalCssBytes <= 92928, `Total CSS bytes exceeded 92928: ${totalCssBytes}`);

  const roomCss = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
  const roomLines = roomCss.split('\n');
  assert.equal(roomLines[0], '/* Obsidian Gallery x Smoked Architectural Glass */');
  assert.match(roomLines[817], /--hifi-warn/);
  assert.equal(/--warn(?![a-z0-9-])/i.test(roomLines[817]), false);

  assert.deepEqual(jsFiles, [
    'acoustic-stage.js', 'app.js', 'bootstrap.js', 'command-palette.js', 'comparison-selection.js',
    'cover-pool.js', 'desktop-controls.js', 'drawer.js', 'features.js', 'glass.js', 'hifi-lab.js',
    'library-state.js', 'popover.js', 'timeline.js', 'track-format.js'
  ]);
  assert.deepEqual(cssFiles, [
    'desktop-controls.css', 'media-enhancements.css', 'room.css', 'styles.css', 'tokens.css'
  ]);
});

function assertNoBlindIdentityLeak(root, toast, stageLabel) {
  const forbidden = /secret-master-24bit\.flac|vinyl-rip\.wav|Sample One|Sample Two|96\s*kHz|48\s*kHz|96000|48000|offset|gainDb|commonTrim|[a-z]:[\\/]|file:\/\/|[a-f0-9]{32}/iu;
  assert.equal(forbidden.test(root.textContent), false, `${stageLabel}: #hifiLabView textContent leaked identity: ${root.textContent}`);
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const attr of ['aria-label', 'title', 'placeholder']) {
      const val = el.getAttribute(attr);
      if (val) assert.equal(forbidden.test(val), false, `${stageLabel}: ${attr} leaked identity: ${val}`);
    }
  }
  if (toast) {
    assert.equal(forbidden.test(toast.textContent), false, `${stageLabel}: #toast leaked identity: ${toast.textContent}`);
  }
}

test('v14-pr2-p1-5-blind-isolation: hides sample identity and rates across #hifiLabView and clears queued #toast during preparing, active, and closing, then restores after release', async t => {
  // Part A: real preparing (abxStarting with deferred rate probe) -> active -> closing -> cancel release
  let resolveProbe;
  const probePromise = new Promise(resolve => { resolveProbe = resolve; });
  const chosenFiles = [
    {kind: 'file', id: 'f-sec-a', label: 'secret-master-24bit.flac', sampleRate: 96000},
    {kind: 'file', id: 'f-sec-b', label: 'vinyl-rip.wav', sampleRate: null}
  ];
  let abxPhase = 'idle';
  const h = await bootRenderer(t, {
    tracks: [
      makeTrack('t1', {assetId: ASSET_1, title: 'Sample One', sampleRate: 96000}),
      makeTrack('t2', {assetId: ASSET_2, title: 'Sample Two', sampleRate: 48000})
    ],
    ipcOverrides: {
      'hifi:choose': () => chosenFiles.shift(),
      'hifi:analyze': async p => p.historyOnly ? null : probePromise,
      'hifi:abxState': () => abxPhase === 'idle'
        ? {status: 'idle'}
        : {status: abxPhase, sessionId: SESSION_1, plannedTrials: 1, answered: abxPhase === 'closing' ? 1 : 0, levelMatch: 'original', trial: abxPhase === 'active' ? 1 : null},
      'hifi:abxStart': () => {
        abxPhase = 'active';
        return {status: 'active', sessionId: SESSION_1, plannedTrials: 1, answered: 0, levelMatch: 'original', trial: 1};
      },
      'hifi:abxPreview': () => ({sessionId: SESSION_1, trial: 1, accepted: true}),
      'hifi:abxAnswer': () => {
        abxPhase = 'closing';
        return {status: 'closing', sessionId: SESSION_1, plannedTrials: 1, answered: 1, levelMatch: 'original', trial: null};
      },
      'hifi:abxFinish': () => {
        throw Object.assign(new Error('offsetFrames=12 D:\\secret\\secret-master-24bit.flac gainDb=-3.0'), {code: 'ABX_RELEASE_UNVERIFIED'});
      },
      'hifi:abxCancel': () => {
        abxPhase = 'idle';
        return {released: true};
      }
    }
  });
  const view = h.$('hifiLabView');
  const toast = h.$('toast');
  h.runtime.app.setView('lab');
  await flush(8);

  // Queue sample-bearing toasts via assignTrackSample
  h.runtime.hifiLab.assignTrackSample('a', h.runtime.app.getTrack('t1'));
  h.runtime.hifiLab.assignTrackSample('b', h.runtime.app.getTrack('t2'));
  assert.match(toast.textContent, /Sample One/);

  // Switch to ABX and load real file samples (secret-master-24bit.flac & vinyl-rip.wav)
  view.querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  view.querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[0].click();
  await flush(6);
  view.querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[1].click();
  await flush(6);
  assert.match(view.textContent, /secret-master-24bit\.flac/);
  assert.match(view.textContent, /vinyl-rip\.wav/);
  assert.match(view.textContent, /96 kHz/);

  // Enter preparing (abxStarting)
  findButton(view, '开始 ABX').click();
  await flush(6);
  assertNoBlindIdentityLeak(view, toast, 'preparing-abxStarting');
  assert.equal(view.querySelector('.lab-back-btn').disabled, true);
  assert.equal(view.querySelectorAll('.lab-tab')[0].disabled, true);
  assert.equal(view.querySelectorAll('.lab-tab')[1].disabled, true);
  assert.equal(toast.hidden, true);
  assert.equal(toast.textContent, '');

  // Resolve deferred probe -> enters active
  resolveProbe({source: {rate: 96000, channels: 2}, range: {frames: 960000}});
  await flush(16);
  assertNoBlindIdentityLeak(view, toast, 'active');
  assert.ok(view.querySelector('[data-blind-identity-hidden="true"]'));

  // Calling assignTrackSample while active must not leak sample name or swap cards
  h.runtime.hifiLab.assignTrackSample('a', h.runtime.app.getTrack('t1'));
  assertNoBlindIdentityLeak(view, toast, 'active-after-assign-attempt');

  // Preview X then answer final trial -> enters closing (release unverified)
  view.querySelectorAll('.abx-pad')[2].click();
  await flush(8);
  findButton(view, 'X = A').click();
  await flush(12);
  assertNoBlindIdentityLeak(view, toast, 'closing');

  // Cancel & confirm release -> restores normal sample cards & tabs
  findButton(view, '取消').click();
  await flush(12);
  assert.equal(view.querySelector('.lab-back-btn').disabled, false);
  assert.equal(view.querySelectorAll('.lab-tab')[0].disabled, false);
  assert.match(view.textContent, /secret-master-24bit\.flac/);
  assert.match(view.textContent, /vinyl-rip\.wav/);
  assert.match(view.textContent, /96 kHz/);

  // Part B: distinguishable 96000 Hz vs 48000 Hz samples across preparing / active / closing synced via hifi:abxState
  const chosenDistinct = [
    {kind: 'file', id: 'f-96', label: 'secret-master-24bit.flac', sampleRate: 96000},
    {kind: 'file', id: 'f-48', label: 'vinyl-rip.wav', sampleRate: 48000}
  ];
  let syncedState = {status: 'idle'};
  const hSync = await bootRenderer(t, {
    tracks: [
      makeTrack('t1', {assetId: ASSET_1, title: 'Sample One', sampleRate: 96000}),
      makeTrack('t2', {assetId: ASSET_2, title: 'Sample Two', sampleRate: 48000})
    ],
    ipcOverrides: {
      'hifi:choose': () => chosenDistinct.shift(),
      'hifi:abxState': () => syncedState
    }
  });
  const syncView = hSync.$('hifiLabView');
  const syncToast = hSync.$('toast');
  hSync.runtime.app.setView('lab');
  await flush(6);
  syncView.querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  syncView.querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[0].click();
  await flush(6);
  syncView.querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[1].click();
  await flush(6);
  assert.match(syncView.textContent, /96 kHz/);
  assert.match(syncView.textContent, /48 kHz/);

  for (const status of ['preparing', 'active', 'closing']) {
    hSync.runtime.app.setView('albums');
    await flush(4);
    syncToast.textContent = '已将「secret-master-24bit.flac」设为样本 A';
    syncToast.hidden = false;
    syncedState = {
      status,
      sessionId: SESSION_1,
      plannedTrials: 4,
      answered: status === 'closing' ? 4 : 0,
      levelMatch: 'original',
      trial: status === 'active' ? 1 : null
    };
    hSync.runtime.app.setView('lab');
    await flush(10);
    assertNoBlindIdentityLeak(syncView, syncToast, `synced-${status}`);
  }

  // Transition to aborted releases lock and restores both cards with 96 kHz and 48 kHz
  syncedState = {status: 'aborted'};
  hSync.emit('error', {channel: 'hifi:abxPreview', message: '盲听预览已中止。'});
  await flush(10);
  assert.match(syncView.textContent, /secret-master-24bit\.flac/);
  assert.match(syncView.textContent, /vinyl-rip\.wav/);
  assert.match(syncView.textContent, /96 kHz/);
  assert.match(syncView.textContent, /48 kHz/);
});

test('v14-pr2-p1-9-stft-unmount: cancels in-flight STFT analysis on unmount, rejects delayed matrix writeback, clears hidden DOM, and decouples report export closures', async t => {
  const stft = makeStftMatrix();
  let resolveDeferred;
  const deferredAnalyze = new Promise(resolve => { resolveDeferred = resolve; });

  // Part A: in-flight STFT request cancelled on unmount, delayed payload ignored
  const hInFlight = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly ? null : deferredAnalyze
    }
  });
  const viewA = hInFlight.$('hifiLabView');
  hInFlight.runtime.app.setView('lab');
  await flush(8);
  const stftCheckA = viewA.querySelector('[data-stft-control="true"] input');
  stftCheckA.checked = true;
  stftCheckA.dispatchEvent(new hInFlight.MiniEvent('change', {bubbles: true}));
  findButton(viewA.querySelector('.lab-source-bar'), '分析').click();
  await flush(6);
  const cancelsBefore = hInFlight.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length;
  assert.equal(cancelsBefore, 0);

  hInFlight.runtime.hifiLab.unmount();
  const cancelsAfter = hInFlight.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length;
  assert.equal(cancelsAfter, 1);
  assert.equal(viewA.hidden, true);
  assert.equal(viewA.children.length, 0);

  // Resolve delayed STFT result and re-mount: old matrix must not be written back
  resolveDeferred({
    source: {container: 'flac', format: 'S24LE', rate: 48000, validBits: 24, channels: 2},
    integratedLufs: -11.1, truePeakDbtp: -0.2, plr: 10.9, drScore: 7.7,
    stft, measurementRef: REF_LIVE
  });
  await waitRaf();
  hInFlight.runtime.app.setView('lab');
  await flush(10);
  assert.equal(viewA.querySelector('[data-chart="stft"]'), null);
  assert.equal(viewA.querySelector('[data-result-slot="active"]'), null);
  assert.doesNotMatch(viewA.textContent, /-11\.10 LUFS/);

  // Part B: completed STFT analysis -> unmount clears DOM & drops STFT -> remount keeps scalar metrics without STFT ghost
  const hDone = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly
        ? null
        : {
          source: {container: 'flac', format: 'S24LE', rate: 48000, validBits: 24, channels: 2},
          integratedLufs: -14.0, truePeakDbtp: -0.5, plr: 13.5, drScore: 9.2,
          measurementRef: REF_LIVE,
          ...(p.includeStft ? {stft} : {})
        },
      'hifi:exportReport': () => ({saved: true})
    }
  });
  const viewB = hDone.$('hifiLabView');
  hDone.runtime.app.setView('lab');
  await flush(8);
  const stftCheckB = viewB.querySelector('[data-stft-control="true"] input');
  stftCheckB.checked = true;
  stftCheckB.dispatchEvent(new hDone.MiniEvent('change', {bubbles: true}));
  findButton(viewB.querySelector('.lab-source-bar'), '分析').click();
  await waitRaf();
  assert.ok(viewB.querySelector('[data-chart="stft"]'));
  const oldMdBtn = viewB.querySelector('[data-result-slot="active"] [data-export-format="md"]');
  assert.ok(oldMdBtn);

  const cancelsBeforeDoneUnmount = hDone.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length;
  hDone.runtime.hifiLab.unmount();
  assert.equal(hDone.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length, cancelsBeforeDoneUnmount);
  assert.equal(viewB.hidden, true);
  assert.equal(viewB.children.length, 0);
  assert.equal(oldMdBtn.isConnected, false);

  // Re-mount: scalar metrics remain normal with zero STFT canvas ghost
  hDone.runtime.app.setView('lab');
  await flush(10);
  assert.equal(viewB.querySelector('[data-chart="stft"]'), null);
  const activeBox = viewB.querySelector('[data-result-slot="active"]');
  assert.ok(activeBox);
  assert.match(activeBox.textContent, /-14\.00 LUFS/);
  assert.match(activeBox.textContent, /-0\.50 dBTP/);
  assert.equal(activeBox.querySelector('[data-metric="plr"]').textContent, '13.50 dB');
  assert.equal(activeBox.querySelector('[data-metric="dr"]').textContent, '9.20 dB');

  // Fresh export button still exports using primitive measurementRef
  activeBox.querySelector('[data-export-format="md"]').click();
  await flush(8);
  assert.deepEqual(hDone.ipcCalls.filter(([ch]) => ch === 'hifi:exportReport').at(-1)[1], {measurementRef: REF_LIVE, format: 'md'});

  // Export click handler helper stays hoisted outside appendReportActions and accepts scalar args only
  const labSource = fs.readFileSync(path.join(RENDERER_DIR, 'hifi-lab.js'), 'utf8');
  assert.match(labSource, /function makeReportClickHandler\(measurementRef, format, slotKind\)\s*\{\s*return \(\) => \{ void triggerReportExport\(measurementRef, format, slotKind\); \};\s*\}/);
  const appendFnStart = labSource.indexOf('function appendReportActions(');
  const appendFnEnd = labSource.indexOf('function measurementMeters(');
  const appendBody = labSource.slice(appendFnStart, appendFnEnd);
  assert.match(appendBody, /makeReportClickHandler\(measurementRef, 'md', slotKind\)/);
  assert.match(appendBody, /makeReportClickHandler\(measurementRef, 'json', slotKind\)/);
  assert.equal(appendBody.includes('async function exportReport'), false);
});

test('v14-pr2-p2-1-capabilities-and-closing: enforces stftEnabled/abxAlignmentEnabled/reportExportEnabled gates and non-preemptable ABX closing state machine until released', async t => {
  // Part A: all three bootstrap capability flags false
  const hCaps = await bootRenderer(t, {
    capabilitiesOverrides: {stftEnabled: false, abxAlignmentEnabled: false, reportExportEnabled: false},
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly
        ? null
        : {
          kind: 'track',
          integratedLufs: -13.5, truePeakDbtp: -0.7, plr: 12.8, drScore: 8.1,
          measurementRef: REF_LIVE
        },
      'hifi:abxStart': () => ({status: 'active', sessionId: SESSION_1, plannedTrials: 1, answered: 0, levelMatch: 'original', trial: 1})
    }
  });
  const capsView = hCaps.$('hifiLabView');
  hCaps.runtime.app.setView('lab');
  await flush(8);

  const stftCheck = capsView.querySelector('[data-stft-control="true"] input');
  assert.equal(stftCheck.checked, false);
  assert.equal(stftCheck.disabled, true);
  assert.equal(stftCheck.getAttribute('aria-disabled'), 'true');
  assert.match(capsView.querySelector('[data-stft-control="true"]').textContent, /禁用 STFT/);

  // Force-mutating checkbox still cannot send includeStft: true, while scalar analysis succeeds
  stftCheck.checked = true;
  stftCheck.dispatchEvent(new hCaps.MiniEvent('change', {bubbles: true}));
  findButton(capsView.querySelector('.lab-source-bar'), '分析').click();
  await flush(10);
  const scalarCall = hCaps.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true).at(-1);
  assert.equal(Boolean(scalarCall[1].includeStft), false);
  assert.equal(Object.hasOwn(scalarCall[1], 'includeStft'), false);
  const capsActive = capsView.querySelector('[data-result-slot="active"]');
  assert.match(capsActive.textContent, /-13\.50 LUFS/);
  assert.equal(capsActive.querySelector('[data-metric="plr"]').textContent, '12.80 dB');
  assert.equal(capsActive.querySelector('[data-metric="dr"]').textContent, '8.10 dB');

  // Report export buttons disabled with clear title hint
  const capsMd = capsActive.querySelector('[data-export-format="md"]');
  const capsJson = capsActive.querySelector('[data-export-format="json"]');
  assert.equal(capsMd.disabled, true);
  assert.equal(capsJson.disabled, true);
  assert.match(capsMd.title, /禁用报告导出/);
  assert.match(capsJson.title, /禁用报告导出/);

  // ABX offset locked to 0 and sends maxOffsetFrames: 0 even if mutated
  hCaps.runtime.hifiLab.assignTrackSample('a', hCaps.runtime.app.getTrack('t1'));
  hCaps.runtime.hifiLab.assignTrackSample('b', hCaps.runtime.app.getTrack('t2'));
  capsView.querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  const capsOffset = capsView.querySelector('[data-abx-offset="true"]');
  assert.equal(capsOffset.value, '0');
  assert.equal(capsOffset.disabled, true);
  assert.equal(capsOffset.getAttribute('aria-disabled'), 'true');
  assert.match(capsView.textContent, /零偏移模式/);
  capsOffset.value = '8192';
  capsOffset.dispatchEvent(new hCaps.MiniEvent('input', {bubbles: true}));
  assert.equal(capsOffset.value, '0');
  findButton(capsView, '开始 ABX').click();
  await flush(10);
  const capsStart = hCaps.ipcCalls.filter(([ch]) => ch === 'hifi:abxStart').at(-1);
  assert.equal(capsStart[1].maxOffsetFrames, 0);

  // Part B: ABX closing state machine stays locked & non-preemptable until backend confirms release
  let backendState = {status: 'idle'};
  let finishShouldFail = true;
  let startCount = 0;
  const hClose = await bootRenderer(t, {
    tracks: [
      makeTrack('t1', {assetId: ASSET_1, title: 'Sample One', sampleRate: 96000}),
      makeTrack('t2', {assetId: ASSET_2, title: 'Sample Two', sampleRate: 96000})
    ],
    ipcOverrides: {
      'hifi:abxState': () => backendState,
      'hifi:abxStart': () => {
        startCount++;
        backendState = {status: 'active', sessionId: SESSION_1, plannedTrials: 1, answered: 0, levelMatch: 'original', trial: 1};
        return backendState;
      },
      'hifi:abxPreview': () => ({sessionId: SESSION_1, trial: 1, accepted: true}),
      'hifi:abxAnswer': () => {
        backendState = {status: 'closing', sessionId: SESSION_1, plannedTrials: 1, answered: 1, levelMatch: 'original', trial: null};
        return backendState;
      },
      'hifi:abxFinish': () => {
        if (finishShouldFail) {
          throw Object.assign(new Error('offsetFrames=9 C:\\secret.flac gainDb=-1.5'), {code: 'ABX_RELEASE_UNVERIFIED'});
        }
        backendState = {status: 'idle'};
        return backendState;
      },
      'hifi:abxCancel': () => {
        if (finishShouldFail) {
          throw Object.assign(new Error('offsetFrames=9 C:\\secret.flac'), {code: 'ABX_RELEASE_UNVERIFIED'});
        }
        backendState = {status: 'idle'};
        return {released: true};
      }
    }
  });
  const closeView = hClose.$('hifiLabView');
  const closeToast = hClose.$('toast');
  hClose.runtime.app.setView('lab');
  await flush(6);
  hClose.runtime.hifiLab.assignTrackSample('a', hClose.runtime.app.getTrack('t1'));
  hClose.runtime.hifiLab.assignTrackSample('b', hClose.runtime.app.getTrack('t2'));
  closeView.querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  findButton(closeView, '开始 ABX').click();
  await flush(10);
  assert.equal(startCount, 1);

  // Preview X & answer single trial -> backend enters closing and finish rejects with ABX_RELEASE_UNVERIFIED
  closeView.querySelectorAll('.abx-pad')[2].click();
  await flush(6);
  findButton(closeView, 'X = A').click();
  await flush(12);

  assertNoBlindIdentityLeak(closeView, closeToast, 'closing-unverified');
  assert.match(closeView.textContent, /释放尚未确认/);
  assert.equal(closeView.querySelector('.lab-back-btn').disabled, true);
  assert.equal(closeView.querySelectorAll('.lab-tab')[0].disabled, true);
  assert.equal(closeView.querySelectorAll('.lab-tab')[1].disabled, true);
  const previewBtns = closeView.querySelectorAll('[data-abx-control="preview"]');
  const answerBtns = closeView.querySelectorAll('[data-abx-control="answer"]');
  const restartBtn = closeView.querySelector('[data-abx-control="restart"]');
  assert.equal(previewBtns.length, 3);
  assert.equal(answerBtns.length, 2);
  assert.ok(restartBtn);
  assert.ok(previewBtns.every(b => b.disabled === true));
  assert.ok(answerBtns.every(b => b.disabled === true));
  assert.equal(restartBtn.disabled, true);

  // Keyboard shortcuts blocked during closing
  const callsBeforeKeys = hClose.ipcCalls.length;
  for (const key of ['1', '2', '3', 'a', 'b', 'p']) {
    const ev = new hClose.MiniEvent('keydown', {key, target: hClose.doc.body, bubbles: true, cancelable: true});
    hClose.doc.dispatchEvent(ev);
    await flush(4);
    assert.equal(ev.defaultPrevented, false);
  }
  assert.equal(hClose.ipcCalls.slice(callsBeforeKeys).filter(([ch]) => ['hifi:abxPreview', 'hifi:abxAnswer', 'hifi:abxPause'].includes(ch)).length, 0);

  // Retry while still unverified keeps UI locked in closing
  findButton(closeView, '重试结算').click();
  await flush(10);
  assert.match(closeView.textContent, /释放尚未确认/);
  assert.equal(closeView.querySelector('[data-abx-control="restart"]').disabled, true);

  // Backend finishes release -> emit preview error event triggers syncAbxState() -> unlocks & allows restart
  finishShouldFail = false;
  backendState = {status: 'idle'};
  hClose.emit('error', {channel: 'hifi:abxPreview', message: '盲听预览已中止，本次结果无效。'});
  await flush(12);
  assert.equal(closeView.querySelector('.lab-back-btn').disabled, false);
  assert.equal(closeView.querySelectorAll('.lab-tab')[0].disabled, false);
  assert.match(closeView.textContent, /Sample One/);
  assert.match(closeView.textContent, /Sample Two/);
  findButton(closeView, '开始 ABX').click();
  await flush(10);
  assert.equal(startCount, 2);
  assertNoBlindIdentityLeak(closeView, closeToast, 'restarted-active');
});

test('v14-pr2-p1-4-abx-rate-probe-only: ensureSampleRate sends probeOnly: true without invoking public analysis or includeStft', async t => {
  const trackNoRate = makeTrack('t1', {assetId: ASSET_1, title: 'Alpha', sampleRate: null});
  const trackTwo = makeTrack('t2', {assetId: ASSET_2, title: 'Beta', sampleRate: 48000});
  const h = await bootRenderer(t, {
    tracks: [trackNoRate, trackTwo],
    ipcOverrides: {
      'hifi:analyze': p => p.historyOnly ? null : {source: {rate: 48000, channels: 2}, range: {frames: 480000}},
      'hifi:abxStart': () => ({status: 'active', sessionId: SESSION_1, plannedTrials: 4, answered: 0, levelMatch: 'original', trial: 1})
    }
  });
  const view = h.$('hifiLabView');
  h.runtime.app.setView('lab');
  await flush(6);
  const stftCheck = view.querySelector('[data-stft-control="true"] input');
  stftCheck.checked = true;
  stftCheck.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  h.runtime.hifiLab.assignTrackSample('a', trackNoRate);
  h.runtime.hifiLab.assignTrackSample('b', trackTwo);
  view.querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  const before = h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true).length;
  findButton(view, '开始 ABX').click();
  await flush(12);
  const rateCalls = h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true).slice(before);
  assert.equal(rateCalls.length, 1);
  assert.deepEqual(rateCalls[0][1], {source: {kind: 'track', id: 't1'}, probeOnly: true});
  assert.equal(Object.hasOwn(rateCalls[0][1], 'includeStft'), false);
});

test('v14-pr2-p1-5-choose-unmount-guard: ignores resolved hifi:choose dialogs after unmount or unmount+remount without triggering analyze/STFT or setSample', async t => {
  let resolveChoose;
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:choose': () => new Promise(resolve => { resolveChoose = resolve; }),
      'hifi:analyze': p => p.historyOnly ? null : {integratedLufs: -14, truePeakDbtp: -1, plr: 13, drScore: 8}
    }
  });
  const view = h.$('hifiLabView');
  h.runtime.app.setView('lab');
  await flush(8);

  // 1) Analyzer local-file choose with STFT enabled -> unmount before resolve
  const stftCheck = view.querySelector('[data-stft-control="true"] input');
  stftCheck.checked = true;
  stftCheck.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  findButton(view.querySelector('.lab-source-bar'), '本地文件').click();
  await flush(4);
  const liveBefore1 = h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true).length;
  h.runtime.hifiLab.unmount();
  resolveChoose({kind: 'file', id: 'stale-file-1', label: 'stale-1.wav', sampleRate: 96000});
  await flush(12);
  assert.equal(h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true).length, liveBefore1);

  // 2) Analyzer local-file choose -> unmount and remount before resolve (generation guard)
  h.runtime.app.setView('lab');
  await flush(8);
  assert.equal(view.querySelector('[data-result-slot="active"]'), null);
  findButton(view.querySelector('.lab-source-bar'), '本地文件').click();
  await flush(4);
  const liveBefore2 = h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true).length;
  h.runtime.hifiLab.unmount();
  h.runtime.app.setView('lab');
  await flush(6);
  resolveChoose({kind: 'file', id: 'stale-file-2', label: 'stale-2.wav', sampleRate: 96000});
  await flush(12);
  assert.equal(h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly !== true).length, liveBefore2);
  assert.equal(view.querySelector('[data-result-slot="active"]'), null);

  // 3) Sample picker choose -> unmount and remount before resolve must not call setSample
  view.querySelectorAll('.lab-tab')[1].click();
  await flush(6);
  view.querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[0].click();
  await flush(4);
  h.runtime.hifiLab.unmount();
  h.runtime.app.setView('lab');
  await flush(6);
  resolveChoose({kind: 'file', id: 'stale-sample-a', label: 'should-not-stick.wav', sampleRate: 96000});
  await flush(12);
  view.querySelectorAll('.lab-tab')[1].click();
  await flush(6);
  assert.doesNotMatch(view.textContent, /should-not-stick\.wav/);
  assert.doesNotMatch(view.textContent, /96 kHz/);
});

test('v14-pr2-p2-history-status-states: distinguishes stale, legacy algorithm, and fresh historical records with exact copy and .is-stale class', async t => {
  const cases = [
    {
      name: 'stale',
      row: {algorithmVersion: 'still-pcm-analysis-v2', integratedLufs: -14, truePeakDbtp: -1, plr: 13, drScore: 8, historical: true, stale: true},
      expectText: /文件已变更，建议重测/,
      forbidText: /旧算法历史记录|可能已过期/,
      expectStaleClass: true
    },
    {
      name: 'legacy',
      row: {algorithmVersion: 'still-pcm-analysis-v1', integratedLufs: -14, truePeakDbtp: -1, plr: null, drScore: null, historical: true, stale: false},
      expectText: /旧算法历史记录，建议重测/,
      forbidText: /文件已变更|可能已过期/,
      expectStaleClass: true
    },
    {
      name: 'historical-current',
      row: {algorithmVersion: 'still-pcm-analysis-v2', integratedLufs: -14, truePeakDbtp: -1, plr: 13, drScore: 8, historical: true, stale: false},
      expectText: /历史测量记录/,
      forbidText: /文件已变更|旧算法历史记录|可能已过期/,
      expectStaleClass: false
    }
  ];

  for (const tc of cases) {
    const h = await bootRenderer(t, {
      ipcOverrides: {
        'hifi:analyze': p => p.historyOnly ? tc.row : null,
        'hifi:album': () => null
      }
    });
    const view = h.$('hifiLabView');
    h.runtime.app.setView('lab');
    await flush(10);
    const slot = view.querySelector('[data-history-slot="track"]');
    assert.ok(slot, tc.name);
    const headerNote = slot.querySelector('.lab-history-note');
    const drNote = slot.querySelector('[data-dr-note="true"]');
    assert.match(headerNote.textContent, tc.expectText, `${tc.name} header`);
    assert.doesNotMatch(headerNote.textContent, tc.forbidText, `${tc.name} header`);
    assert.equal(headerNote.classList.contains('is-stale'), tc.expectStaleClass, `${tc.name} header class`);
    assert.match(drNote.textContent, tc.expectText, `${tc.name} drNote`);
    assert.doesNotMatch(drNote.textContent, tc.forbidText, `${tc.name} drNote`);
    assert.equal(drNote.classList.contains('is-stale'), tc.expectStaleClass, `${tc.name} drNote class`);
  }
});
