'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const TOKENS_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'tokens.css'), 'utf8');
const ROOM_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(SCRIPT_FILES.map(f => [f, fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8')]));
const drawerHelpers = require(path.join(RENDERER_DIR, 'drawer.js'));

const STREAM_LIB = '11111111-1111-4111-8111-111111111111';
const STREAM_META = '22222222-2222-4222-8222-222222222222';
const ASSET_1 = 'ast1_11111111-1111-4111-8111-111111111111';
const PRE_NOTE = '本版仅识别，未改样本（不改变 Bit-Perfect 判定）';
const VALID_OCC = 'a'.repeat(64);
const DAC_ID = 'wasapi:usb-dac-1';
const SAMPLE_PRESET = {
  id: 'peq-hd650',
  name: 'HD650 Harman',
  preampDb: -6,
  bands: [
    {type: 'LS', fc: 105, gainDb: 5.5, q: 0.71},
    {type: 'PK', fc: 1000, gainDb: 6, q: 2},
    {type: 'HS', fc: 10000, gainDb: -3, q: 0.71}
  ],
  updatedAt: '2026-12-26T12:00:00.000Z'
};

async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function makeTrack(id, overrides = {}) {
  return {
    id,
    assetId: ASSET_1,
    title: `Track ${id}`,
    artist: 'Artist A',
    album: 'Studio Album',
    duration: 240,
    discNumber: 1,
    trackNumber: 1,
    codec: 'FLAC',
    sampleRate: 44100,
    bitsPerSample: 16,
    channels: 2,
    valid: true,
    supported: true,
    path: `D:\\Music\\${id}.flac`,
    subsong: 0,
    editionKey: 'ed1_' + 'b'.repeat(64),
    ...overrides
  };
}

function makeSnap(revision, tracks, {readOnly = false, recovered = false} = {}) {
  return {
    revision,
    tracks,
    playlists: [],
    folders: ['D:\\Music'],
    status: {status: 'ready', readOnly, recovered},
    eventCursors: {
      library: {streamId: STREAM_LIB, sequence: 1},
      metadata: {streamId: STREAM_META, sequence: 1}
    }
  };
}

function makeExclusivePlayer(track, overrides = {}) {
  const pcm = {format: 'S16LE', sampleRate: 44100, bitsPerSample: 16, containerBits: 16, channels: 2, layout: 'interleaved'};
  return {
    available: true,
    state: 'playing',
    source: 'local',
    lastSource: 'local',
    generation: 1,
    revision: 1,
    playbackOccurrence: VALID_OCC,
    position: 10,
    duration: 240,
    volume: 1,
    volumeLimit: 1,
    currentTrackId: track.id,
    currentTrack: track,
    output: {mode: 'wasapi-exclusive', id: DAC_ID},
    signalPath: {mode: 'wasapi-exclusive', source: pcm, output: pcm, ...(overrides.signalPath || {})},
    submittedSignalPath: {
      mode: 'wasapi-exclusive',
      source: pcm,
      output: pcm,
      hardware: pcm,
      precisionLoss: 'none',
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'},
      ...(overrides.submittedSignalPath || {})
    },
    pcmProcessing: null,
    pcmPolicy: {loudness: {mode: 'off', status: 'off'}, hasFilter: false, hasAppliedProcessing: false, ...(overrides.pcmPolicy || {})},
    deemphasisPolicy: 'detect-only',
    deemphasisApplied: false,
    deemphasisIgnoredReason: null,
    peqActive: null,
    peakGuard: null,
    playbackOrders: [{id: 0, name: '顺序播放'}],
    playbackOrder: {id: 0, name: '顺序播放'},
    endLatch: {mode: 'off', state: 'idle', canArmTrack: true, canArmAlbum: true, error: null},
    ...overrides,
    ...(overrides.signalPath ? {signalPath: {mode: 'wasapi-exclusive', source: pcm, output: pcm, ...overrides.signalPath}} : {}),
    ...(overrides.pcmPolicy ? {pcmPolicy: {loudness: {mode: 'off', status: 'off'}, hasFilter: false, hasAppliedProcessing: false, ...overrides.pcmPolicy}} : {})
  };
}

function makeOutputs(overrides = {}) {
  return {
    outputs: [{id: DAC_ID, name: 'USB DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}],
    selected: {id: DAC_ID, name: 'USB DAC', mode: 'wasapi-exclusive'},
    hifiAnalysisSupported: true,
    pcmProcessingSupported: true,
    precisionPolicySupported: true,
    precisionPolicy: 'preserve',
    deemphasisEnabled: true,
    deemphasisPolicy: 'detect-only',
    pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}},
    ...overrides
  };
}

function makePeqList(overrides = {}) {
  return {
    enabled: true,
    selectedDeviceId: DAC_ID,
    selectedDeviceWasapi: true,
    presets: [structuredClone(SAMPLE_PRESET)],
    bindings: {},
    activeBinding: null,
    ...overrides
  };
}

function createDomEnv(htmlSource) {
  const mutationObservers = [];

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
    set maxWidth(v) { this._props.set('max-width', String(v)); }
    get maxWidth() { return this._props.get('max-width') || ''; }
    set height(v) { this._props.set('height', String(v)); }
    get height() { return this._props.get('height') || ''; }
    set display(v) { this._props.set('display', String(v)); }
    get display() { return this._props.get('display') || ''; }
    set overflowX(v) { this._props.set('overflow-x', String(v)); }
    get overflowX() { return this._props.get('overflow-x') || ''; }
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
      this.clientWidth = 360;
      this.tabIndex = 0;
      this.drawCount = 0;
      this.lastStrokeStyles = [];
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
    getBoundingClientRect() { return {left: 0, top: 0, right: 320, bottom: 136, width: 320, height: 136}; }
    getContext() {
      const el = this;
      let strokeStyle = '';
      return {
        set strokeStyle(v) { strokeStyle = String(v); },
        get strokeStyle() { return strokeStyle; },
        set fillStyle(_v) {},
        set lineWidth(_v) {},
        set font(_v) {},
        setTransform() {}, clearRect() { el.drawCount++; el.lastStrokeStyles = []; }, fillRect() {},
        beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
        stroke() { el.lastStrokeStyles.push(strokeStyle); },
        fill() {}, save() {}, restore() {}, fillText() {},
        createLinearGradient: () => ({addColorStop() {}}),
        createRadialGradient: () => ({addColorStop() {}})
      };
    }
  }

  class MiniMutationObserver {
    constructor(cb) { this._cb = cb; this._targets = []; }
    observe(target) { this._targets.push(target); mutationObservers.push(this); }
    disconnect() {
      this._targets = [];
      const idx = mutationObservers.indexOf(this);
      if (idx >= 0) mutationObservers.splice(idx, 1);
    }
  }

  function triggerBodyMutation() {
    for (const obs of [...mutationObservers]) obs._cb([{type: 'attributes', target: doc.body}]);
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
          el.setAttribute(am[1], am[2] ?? '');
        }
        stack[stack.length - 1].append(el);
        if (!selfClosing) stack.push(el);
      } else if (m[4] && m[4].trim()) {
        stack[stack.length - 1]._text += m[4].trim();
      }
    }
  }
  return {MiniEvent, MiniEventTarget, MiniElement, MiniMutationObserver, triggerBodyMutation, doc};
}

const THEME_VARS = {
  obsidian: {'--surface-input': '#080a0fa3', '--hifi-src': '#7fd4f5', '--accent-readable': '#A8B9FF', '--hifi-warn': '#f2be72'},
  'warm-studio': {'--surface-input': '#0e0d0bad', '--hifi-src': '#7fd4f5', '--accent-readable': '#A8B9FF', '--hifi-warn': '#f2be72'},
  'paper-light': {'--surface-input': '#1418220d', '--hifi-src': '#0f7da8', '--accent-readable': '#3b56c2', '--hifi-warn': '#b5700d'}
};

async function bootRenderer(t, {tracks, readOnly = false, recovered = false, persistUIState = !readOnly, peqEnabled, deemphasisEnabled, player, outputs, peqList, ipcOverrides = {}, innerWidth = 1440, innerHeight = 900} = {}) {
  const {MiniEvent, MiniEventTarget, MiniElement, MiniMutationObserver, triggerBodyMutation, doc} = createDomEnv(HTML_SOURCE);
  doc.body.dataset.theme = 'obsidian';
  const sampleTracks = tracks || [makeTrack('t1')];
  const samplePlayer = player || makeExclusivePlayer(sampleTracks[0]);
  const liveSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView: 'albums', showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true},
    library: {watchFolders: false}
  };
  const ipcCalls = [];
  const capabilities = {persistUIState, spectrum: true, exportDiagnostics: !readOnly};
  if (peqEnabled !== undefined) capabilities.peqEnabled = peqEnabled;
  if (deemphasisEnabled !== undefined) capabilities.deemphasisEnabled = deemphasisEnabled;
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: makeSnap(1, sampleTracks, {readOnly, recovered}),
      player: samplePlayer,
      settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: DAC_ID, name: 'USB DAC'}}}},
      capabilities,
      selectedSource: 'local'
    })],
    ['library:list', () => makeSnap(1, sampleTracks, {readOnly, recovered})],
    ['audio:outputs', () => outputs || makeOutputs()],
    ['audio:details', () => ({backendReachable: true, outputConnection: {status: 'connected', output: {id: DAC_ID, name: 'USB DAC'}}, selection: {id: DAC_ID, name: 'USB DAC'}})],
    ['audio:peqList', () => peqList || makePeqList()],
    ['app:restoreInfo', () => ({dataDir: 'D:\\Temp\\still-data'})],
    ['queue:list', () => ({items: [], selectionToken: 'tok'})],
    ['player:context', () => ({status: 'ready', source: 'local', items: []})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'empty', lines: []})],
    ['hifi:abxState', () => ({status: 'idle'})],
    ['hifi:cancelAnalysis', () => ({cancelled: true})]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const winEvents = new MiniEventTarget();
  const win = {
    document: doc, innerWidth, innerHeight, devicePixelRatio: 1,
    Event: MiniEvent, CustomEvent: MiniEvent, Element: MiniElement, HTMLElement: MiniElement,
    AbortController,
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: MiniMutationObserver,
    CSS: {escape: s => String(s)},
    matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
    performance: {now: () => Date.now()},
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: (type, fn, opts) => winEvents.addEventListener(type, fn, opts),
    removeEventListener: (type, fn, opts) => winEvents.removeEventListener(type, fn, opts),
    dispatchEvent: ev => winEvents.dispatchEvent(ev),
    getComputedStyle: el => {
      const theme = el?.dataset?.theme || doc.body.dataset.theme || 'obsidian';
      const vars = THEME_VARS[theme] || THEME_VARS.obsidian;
      return {opacity: '1', transform: 'none', gridTemplateColumns: '180px 180px 180px', getPropertyValue: name => vars[name] || ''};
    },
    Intl, URL, console,
    still: {
      invoke: async (ch, payload = {}) => {
        ipcCalls.push([ch, JSON.parse(JSON.stringify(payload))]);
        const handler = handlers.get(ch);
        return handler ? await handler(payload) : null;
      },
      on: () => () => {}
    }
  };
  win.window = win;
  const ctx = vm.createContext(win);
  for (const file of SCRIPT_FILES) {
    vm.runInContext(SCRIPTS[file], ctx, {filename: path.join(RENDERER_DIR, file)});
  }
  doc.dispatchEvent(new MiniEvent('DOMContentLoaded'));
  await flush(18);
  t.after(() => { try { win.StillRuntime?.dispose?.(); } catch {} });
  return {win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime, ipcCalls, MiniEvent, triggerBodyMutation};
}

function findButton(root, label) {
  return root.querySelectorAll('button').find(b => b.textContent.trim() === label);
}

test('pr5-budget: CSS total <= 92928 B, room.css:818 untouched, app.js < 3400 lines', () => {
  const cssFiles = fs.readdirSync(RENDERER_DIR).filter(f => f.endsWith('.css'));
  const totalBytes = cssFiles.reduce((sum, f) => sum + fs.statSync(path.join(RENDERER_DIR, f)).size, 0);
  assert.ok(totalBytes <= 92928, `CSS total ${totalBytes} exceeds 92928`);
  const roomLines = ROOM_CSS.split(/\r?\n/);
  assert.equal(roomLines[817], '.lab-history-note.is-stale{color:var(--hifi-warn,var(--ar))}');
  const appLines = fs.readFileSync(path.join(RENDERER_DIR, 'app.js'), 'utf8').split(/\r?\n/).length;
  assert.ok(appLines < 3400, `app.js line count ${appLines} must be < 3400`);
  for (const theme of ['warm-studio', 'paper-light']) {
    assert.match(TOKENS_CSS, new RegExp(`data-theme="${theme}"`));
  }
});

test('pr5-signal-path: active filter turns off Bit-Perfect even at unity gain; read-only PRE keeps it lit', () => {
  const track = makeTrack('t1', {preEmphasis: {status: 'detected', sources: {cueFlags: true}, override: null}});

  const readOnlyPre = makeExclusivePlayer(track);
  assert.equal(drawerHelpers.classifySignalPath(readOnlyPre, track).bitPerfectVolume, true);

  for (const [label, patch] of [
    ['hasAppliedProcessing', {pcmPolicy: {hasAppliedProcessing: true, hasFilter: false}}],
    ['hasFilter', {pcmPolicy: {hasFilter: true, hasAppliedProcessing: false}}],
    ['signalPath.bitPerfect=false', {signalPath: {bitPerfect: false}}],
    ['deemphasisApplied=true', {deemphasisApplied: true}],
    ['peqActive', {peqActive: {presetId: 'p1', presetName: 'HD650', profileName: 'Desk', deviceId: DAC_ID, bandCount: 3, preampDb: -6}}]
  ]) {
    const cls = drawerHelpers.classifySignalPath(makeExclusivePlayer(track, patch), track);
    assert.equal(cls.bitPerfectVolume, false, `${label} must turn off Bit-Perfect even at totalGain=1`);
  }
});

test('pr5-drawer-and-abloop: honest signal path, ignored reasons, peakGuard, and abLoopEligible gate', async t => {
  const track = makeTrack('t1', {preEmphasis: {status: 'detected', sources: {cueFlags: true}, override: 'apply'}});
  const activePlayer = makeExclusivePlayer(track, {
    deemphasisApplied: true,
    peqActive: {presetId: 'peq-hd650', presetName: 'HD650 Harman', profileName: 'Open Back', deviceId: DAC_ID, bandCount: 3, preampDb: -6},
    peakGuard: {active: true, ceilingDbtp: -1, measuredPeakDbtp: -0.2, protectiveGainDb: -2.39, cacheDomain: 'filtered-pcm-v2'},
    pcmPolicy: {
      loudness: {mode: 'off', status: 'off'},
      hasFilter: true,
      hasAppliedProcessing: true,
      filter: {deemphasisCurveId: 'deemph-44100-minphase-v1'}
    },
    signalPath: {bitPerfect: false}
  });
  const {$, doc, runtime} = await bootRenderer(t, {tracks: [track], player: activePlayer});

  assert.equal($('localNavigation').querySelectorAll('.nav-item').length, 4);
  const extraBtns = doc.querySelector('.player-extras').querySelectorAll('button').filter(b => !$('orderMenu').contains(b)).map(b => b.id);
  assert.deepEqual(extraBtns, ['signalPathPill', 'orderTrigger', 'footerQueueButton', 'volumeMute']);
  assert.equal($('volumeBitPerfectDot').hidden, true);

  runtime.drawer.open('signal');
  await flush(8);
  const text = $('drawerBody').textContent;
  assert.match(text, /deemph-44100-minphase-v1/);
  assert.match(text, /HD650 Harman/);
  assert.match(text, /Open Back/);
  assert.match(text, /peakGuard/);
  assert.match(text, /-2\.39 dB/);
  assert.match(text, /-1\.00 dBTP/);
  assert.match(text, /-0\.20 dBTP/);
  assert.match(text, /filtered-pcm-v2/);
  assert.equal(text.includes('100% 直通'), false);

  // Audio settings signal path also displays honest details.
  await runtime.features.showAudioSettings('audio');
  await flush(8);
  const audioText = $('settings-pane-audio').textContent;
  assert.match(audioText, /deemph-44100-minphase-v1/);
  assert.match(audioText, /HD650 Harman/);
  assert.match(audioText, /filtered-pcm-v2/);

  // abLoopEligible rejects filtered playback.
  runtime.app.setView('albums');
  runtime.features.enterImmersive?.();
  assert.equal(runtime.features.getAbLoopContext(), null);

  // Ignored reasons stay honest and readable.
  const ignoredCases = [
    ['not-44100', /非 44\.1 kHz/],
    ['not-stereo', /非双声道/],
    ['dsd', /DSD/],
    ['not-wasapi', /非 WASAPI/],
    ['detect-only', /仅识别不滤波/]
  ];
  for (const [reason, re] of ignoredCases) {
    assert.match(drawerHelpers.formatDeemphasisIgnoredReason(reason), re);
  }
  const ignoredPlayer = makeExclusivePlayer(track, {revision: 2, deemphasisApplied: false, deemphasisIgnoredReason: 'not-44100'});
  runtime.app.updatePlayer(ignoredPlayer);
  runtime.drawer.open('signal');
  await flush(6);
  assert.match($('drawerBody').textContent, /非 44\.1 kHz/);
  assert.match($('drawerBody').textContent, new RegExp(PRE_NOTE.replace(/[()]/g, '\\$&')));
});

test('pr5-peq-math: analytic W3C biquad frequency response matches expected gains', async t => {
  const {runtime} = await bootRenderer(t);
  const pkResp = runtime.features.computePeqResponse([{type: 'PK', fc: 1000, gainDb: 6, q: 2}], -6, 48000, 201);
  const at20 = pkResp[0].db;
  const at1k = pkResp.reduce((best, p) => Math.abs(p.freq - 1000) < Math.abs(best.freq - 1000) ? p : best).db;
  const at20k = pkResp[pkResp.length - 1].db;
  assert.ok(Math.abs(at20 - (-6)) < 0.05, `expected -6 dB at 20 Hz, got ${at20}`);
  assert.ok(Math.abs(at1k - 0) < 0.1, `expected 0 dB at 1 kHz, got ${at1k}`);
  assert.ok(Math.abs(at20k - (-6)) < 0.05, `expected -6 dB at 20 kHz, got ${at20k}`);

  const lsResp = runtime.features.computePeqResponse([{type: 'LS', fc: 100, gainDb: -6, q: 0.7071}], 0, 48000, 201);
  assert.ok(Math.abs(lsResp[0].db - (-6)) < 0.25, `low shelf 20 Hz expected ~-6 dB, got ${lsResp[0].db}`);
  assert.ok(Math.abs(lsResp[lsResp.length - 1].db) < 0.05);

  const hsResp = runtime.features.computePeqResponse([{type: 'HS', fc: 5283, gainDb: -9.477, q: 0.4845}], 0, 44100, 201);
  assert.ok(Math.abs(hsResp[0].db) < 0.05);
  assert.ok(hsResp[hsResp.length - 1].db < -8.5);
});

test('pr5-audio-settings: deemphasis policy, PEQ binding, AutoEQ two-step import, no fader wall, 3 themes & 360px', async t => {
  let peqState = makePeqList();
  const {doc, $, runtime, ipcCalls, MiniEvent, triggerBodyMutation} = await bootRenderer(t, {
    innerWidth: 360,
    innerHeight: 640,
    peqList: peqState,
    ipcOverrides: {
      'audio:preferences': p => ({deemphasisPolicy: p.deemphasisPolicy}),
      'audio:peqList': () => structuredClone(peqState),
      'audio:peqSave': p => {
        if (p.action === 'bind-device') {
          peqState.bindings[p.deviceId] = {enabled: p.enabled, presetId: p.presetId, profileName: p.profileName};
        } else if (p.action === 'save-preset') {
          peqState.presets = peqState.presets.map(x => x.id === p.preset.id ? {...x, name: p.preset.name} : x);
        } else if (p.action === 'delete-preset') {
          peqState.presets = peqState.presets.filter(x => x.id !== p.presetId);
        }
        return {ok: true, list: structuredClone(peqState)};
      },
      'audio:peqImportFile': p => {
        if (p.action === 'preview') {
          return {
            canceled: false,
            previewToken: 'tok-preview-1',
            name: 'Aria EQ',
            preampDb: -4.5,
            bands: [{type: 'PK', fc: 3200, gainDb: 4, q: 1.8}],
            ignoredOffCount: 2,
            lineCount: 6,
            byteSize: 210
          };
        }
        const imported = {id: 'peq-aria', name: p.name, preampDb: -4.5, bands: [{type: 'PK', fc: 3200, gainDb: 4, q: 1.8}], updatedAt: '2026-12-26T12:05:00Z'};
        peqState.presets.push(imported);
        return {saved: true, preset: imported, list: structuredClone(peqState)};
      }
    }
  });

  await runtime.features.showAudioSettings('audio');
  await flush(10);

  // Deemphasis policy dropdown
  const deemphSelect = $('deemphasisPolicySelect');
  assert.ok(deemphSelect);
  assert.equal(deemphSelect.value, 'detect-only');
  deemphSelect.value = 'confirmed-apply';
  deemphSelect.dispatchEvent(new MiniEvent('change', {bubbles: true}));
  await flush(10);
  assert.deepEqual(
    ipcCalls.filter(([ch]) => ch === 'audio:preferences').map(([, p]) => p),
    [{deemphasisPolicy: 'confirmed-apply'}]
  );

  // Strictly NO fader wall (<input type="range">) inside PEQ section.
  const peqSection = doc.querySelector('[data-peq-section="true"]');
  assert.ok(peqSection);
  assert.equal(peqSection.querySelectorAll('input').filter(i => i.type === 'range').length, 0);
  assert.ok(peqSection.querySelector('table[data-peq-table="true"]'));
  const canvas = peqSection.querySelector('canvas[data-peq-canvas="true"]');
  assert.ok(canvas);
  assert.equal(canvas.style.width, '100%');
  assert.equal(canvas.style.maxWidth, '100%');

  // Canvas redraws across obsidian / warm-studio / paper-light themes (matching real tokens.css).
  assert.equal(canvas.dataset.themeSurface, '#080a0fa3');
  assert.equal(canvas.dataset.themeCurve, '#7fd4f5');
  doc.body.dataset.theme = 'warm-studio';
  triggerBodyMutation();
  assert.equal(canvas.dataset.themeSurface, '#0e0d0bad');
  assert.equal(canvas.dataset.themeCurve, '#7fd4f5');
  doc.body.dataset.theme = 'paper-light';
  triggerBodyMutation();
  assert.equal(canvas.dataset.themeSurface, '#1418220d');
  assert.equal(canvas.dataset.themeCurve, '#0f7da8');

  // DAC + monitor profile binding
  $('peqProfileNameInput').value = 'HD650 Balanced';
  $('peqProfileNameInput').dispatchEvent(new MiniEvent('input', {bubbles: true}));
  $('peqEnableCheck').checked = true;
  findButton(peqSection, '保存绑定').click();
  await flush(12);
  assert.deepEqual(
    ipcCalls.find(([ch, p]) => ch === 'audio:peqSave' && p.action === 'bind-device')[1],
    {action: 'bind-device', deviceId: DAC_ID, enabled: true, presetId: SAMPLE_PRESET.id, profileName: 'HD650 Balanced'}
  );

  // Two-step AutoEQ import: preview first, confirm second, then refresh audio:peqList.
  const listCountBefore = ipcCalls.filter(([ch]) => ch === 'audio:peqList').length;
  findButton(peqSection, '导入 AutoEQ 文件').click();
  await flush(10);
  const previewBox = peqSection.querySelector('[data-peq-preview="true"]');
  assert.ok(previewBox);
  assert.match(previewBox.textContent, /有效段数 1/);
  assert.match(previewBox.textContent, /忽略 OFF 2 段/);
  assert.equal(ipcCalls.filter(([ch, p]) => ch === 'audio:peqImportFile' && p.action === 'confirm').length, 0);

  assert.equal(findButton(peqSection, '删除预设').disabled, false);
  $('peqImportNameInput').value = 'Aria Night';
  findButton(previewBox, '确认导入预设').click();
  await flush(12);
  const confirmCall = ipcCalls.find(([ch, p]) => ch === 'audio:peqImportFile' && p.action === 'confirm');
  assert.deepEqual(confirmCall[1], {action: 'confirm', previewToken: 'tok-preview-1', name: 'Aria Night'});
  assert.ok(ipcCalls.filter(([ch]) => ch === 'audio:peqList').length > listCountBefore);
});

test('pr5-peq-non-wasapi: shows unavailable notice and defaults disabled', async t => {
  const {doc, $, runtime} = await bootRenderer(t, {
    outputs: makeOutputs({outputs: [{id: 'default', name: 'System', typeName: '共享', mode: 'default'}], selected: {id: 'default', name: 'System', mode: 'default'}}),
    peqList: makePeqList({selectedDeviceId: 'default', selectedDeviceWasapi: false})
  });
  await runtime.features.showAudioSettings('audio');
  await flush(8);
  const peqSection = doc.querySelector('[data-peq-section="true"]');
  assert.ok(peqSection);
  assert.match(peqSection.textContent, /不可用且默认关闭/);
  assert.equal($('peqEnableCheck').checked, false);
  assert.equal($('peqEnableCheck').disabled, true);
  assert.equal(findButton(peqSection, '保存绑定').disabled, true);
});

for (const mode of [
  {name: 'persistUIState=false', persistUIState: false},
  {name: 'readOnly=true', readOnly: true},
  {name: 'recovered=true', recovered: true},
  {name: 'peqEnabled=false', peqEnabled: false}
]) {
  test(`pr5-restricted (${mode.name}): blocks audio:peqSave and audio:peqImportFile with zero write IPC`, async t => {
    const {doc, $, runtime, ipcCalls} = await bootRenderer(t, mode);
    const saveRes = await runtime.app.tryInvoke('audio:peqSave', {action: 'delete-preset', presetId: SAMPLE_PRESET.id}, {quiet: true});
    const impRes = await runtime.app.tryInvoke('audio:peqImportFile', {action: 'preview'}, {quiet: true});
    assert.equal(saveRes.ok, false);
    assert.equal(saveRes.code, 'PEQ_READ_ONLY');
    assert.equal(impRes.ok, false);
    assert.equal(impRes.code, 'PEQ_READ_ONLY');

    await runtime.features.showAudioSettings('audio');
    await flush(10);
    if (mode.peqEnabled === false) {
      assert.equal(doc.querySelector('[data-peq-section="true"]'), null);
    } else {
      assert.equal($('deemphasisPolicySelect').disabled, true);
      const peqSection = doc.querySelector('[data-peq-section="true"]');
      assert.ok(peqSection);
      assert.equal(findButton(peqSection, '保存绑定').disabled, true);
      assert.equal(findButton(peqSection, '导入 AutoEQ 文件').disabled, true);
    }
    assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:peqSave' || ch === 'audio:peqImportFile').length, 0);
    assert.ok(ipcCalls.some(([ch]) => ch === 'audio:peqList'));
  });
}

for (const delivery of ['throw', 'return']) {
  test(`pr5-unverified-combination (${delivery}): single-shot dialog overrides player:play without changing saved prefs`, async t => {
    const track = makeTrack('t1');
    let firstCall = true;
    const {$, runtime, ipcCalls} = await bootRenderer(t, {
      tracks: [track],
      ipcOverrides: {
        'player:play': () => {
          if (firstCall) {
            firstCall = false;
            const payload = {
              code: 'ERR_PCM_COMBINATION_UNVERIFIED',
              message: '该采样率与去加重组合尚未验证',
              choices: [
                {id: 'bypass-once', label: '本次旁路去加重播放', detail: '保持当前采样率设置'},
                {id: 'same-rate-once', label: '本次以 44.1 kHz 同率播放'}
              ]
            };
            if (delivery === 'throw') {
              const err = new Error(payload.message);
              err.code = payload.code;
              err.choices = payload.choices;
              throw err;
            }
            return payload;
          }
          return makeExclusivePlayer(track, {deemphasisApplied: false, deemphasisIgnoredReason: 'bypass-once'});
        }
      }
    });

    const row = runtime.app.node('div');
    await runtime.app.playRequest(row, {source: 'local', trackId: track.id, trackIds: [track.id], startIndex: 0});
    await flush(10);
    assert.equal($('dialog').open, true);
    assert.match($('dialogBody').textContent, /尚未验证/);
    assert.ok(findButton($('dialogBody'), '本次旁路去加重播放'));
    assert.ok(findButton($('dialogBody'), '本次以 44.1 kHz 同率播放'));

    findButton($('dialogBody'), '本次旁路去加重播放').click();
    await flush(12);
    assert.equal($('dialog').open, false);
    const playCalls = ipcCalls.filter(([ch]) => ch === 'player:play');
    assert.equal(playCalls.length, 2);
    assert.equal(playCalls[1][1].filterPolicyOverride, 'bypass-once');
    assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:preferences' || ch === 'settings:update').length, 0);
  });
}

test('pr5-real-peq-list-integration: fresh install, switched DAC and non-WASAPI render PEQ section while STILL_PEQ=0 hides it', async t => {
  const repoRoot = path.join(__dirname, '../..');
  const {createPeqPresets} = require(path.join(repoRoot, 'src/main/peq-presets.js'));
  const store = createPeqPresets({dataDir: repoRoot, persist: false});
  const freshWasapi = store.list({deviceId: DAC_ID, wasapi: true, featureEnabled: true});
  const nonWasapi = store.list({deviceId: 'default', wasapi: false, featureEnabled: true});
  const disabledList = store.list({deviceId: DAC_ID, wasapi: true, featureEnabled: false});

  assert.equal(freshWasapi.enabled, true);
  assert.equal(freshWasapi.activeBinding, null);
  assert.equal(nonWasapi.enabled, true);
  assert.equal(disabledList.enabled, false);

  const env1 = await bootRenderer(t, {ipcOverrides: {'audio:peqList': () => freshWasapi}});
  env1.$('audioButton').click();
  await flush(12);
  assert.ok(env1.$('dialogBody').querySelector('[data-peq-section="true"]'));
  assert.ok(findButton(env1.$('dialogBody'), '导入 AutoEQ 文件'));

  const env2 = await bootRenderer(t, {
    ipcOverrides: {
      'audio:outputs': () => makeOutputs({selected: {id: 'default', name: '系统默认', mode: 'default'}}),
      'audio:peqList': () => nonWasapi
    }
  });
  env2.$('audioButton').click();
  await flush(12);
  assert.ok(env2.$('dialogBody').querySelector('[data-peq-section="true"]'));
  assert.match(env2.$('dialogBody').textContent, /当前未连接或未选择 WASAPI 独占 DAC 设备，PEQ 不可用且默认关闭/);

  const env3 = await bootRenderer(t, {
    capabilities: {peqEnabled: false},
    ipcOverrides: {'audio:peqList': () => disabledList}
  });
  env3.$('audioButton').click();
  await flush(12);
  assert.equal(env3.$('dialogBody').querySelector('[data-peq-section="true"]'), null);
});

for (const scenario of [
  {name: 'bypass-once uses info.generation when higher than state.player.generation', choiceId: 'bypass-once', choiceLabel: '本次旁路去加重播放', infoGen: 2, liveGenAfterOpen: null, expectedGen: 2},
  {name: 'same-rate-once uses state.player.generation when higher than info.generation', choiceId: 'same-rate-once', choiceLabel: '本次以 44.1 kHz 同率播放', infoGen: 2, liveGenAfterOpen: 3, expectedGen: 3},
  {name: 'invalid info.generation falls back to valid state.player.generation', choiceId: 'bypass-once', choiceLabel: '本次旁路去加重播放', infoGen: -1, liveGenAfterOpen: 4, expectedGen: 4}
]) {
  test(`pr5-unverified-combination selectionToken (${scenario.name})`, async t => {
    const track = makeTrack('t1');
    const selectionToken = 'local-select:ctx-tok-123';
    const request = {source: 'local', selectionToken, itemIndex: 0, generation: 1};
    let firstCall = true;
    const {$, runtime, ipcCalls} = await bootRenderer(t, {
      tracks: [track],
      player: makeExclusivePlayer(track, {generation: 1, revision: 1}),
      ipcOverrides: {
        'player:play': () => {
          if (firstCall) {
            firstCall = false;
            return {
              ok: false,
              code: 'ERR_PCM_COMBINATION_UNVERIFIED',
              message: '该采样率与去加重组合尚未验证',
              generation: scenario.infoGen,
              choices: [
                {id: 'bypass-once', label: '本次旁路去加重播放', detail: '保持当前采样率设置'},
                {id: 'same-rate-once', label: '本次以 44.1 kHz 同率播放'}
              ]
            };
          }
          return makeExclusivePlayer(track, {generation: scenario.expectedGen, revision: 1, deemphasisApplied: false, deemphasisIgnoredReason: scenario.choiceId});
        }
      }
    });

    const row = runtime.app.node('div');
    await runtime.app.playRequest(row, request);
    await flush(10);
    assert.equal($('dialog').open, true);

    if (scenario.liveGenAfterOpen !== null) {
      runtime.app.updatePlayer(makeExclusivePlayer(track, {generation: scenario.liveGenAfterOpen, revision: 1}));
      await flush(4);
    }

    findButton($('dialogBody'), scenario.choiceLabel).click();
    await flush(12);
    assert.equal($('dialog').open, false);

    const playCalls = ipcCalls.filter(([ch]) => ch === 'player:play');
    assert.equal(playCalls.length, 2);
    assert.deepEqual(playCalls[1][1], {
      source: 'local',
      selectionToken,
      itemIndex: 0,
      generation: scenario.expectedGen,
      filterPolicyOverride: scenario.choiceId
    });
    assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:preferences' || ch === 'settings:update').length, 0);
  });
}

test('pr5-unverified-combination selectionToken cancel triggers no playRequest and non-selectionToken stays unchanged', async t => {
  const track = makeTrack('t1');
  const selectionToken = 'local-select:ctx-tok-cancel';
  const unverifiedInfo = {
    ok: false,
    code: 'ERR_PCM_COMBINATION_UNVERIFIED',
    message: '该采样率与去加重组合尚未验证',
    generation: 2,
    choices: [
      {id: 'bypass-once', label: '本次旁路去加重播放'},
      {id: 'same-rate-once', label: '本次以 44.1 kHz 同率播放'}
    ]
  };
  const {$, runtime, ipcCalls} = await bootRenderer(t, {
    tracks: [track],
    player: makeExclusivePlayer(track, {generation: 1, revision: 1}),
    ipcOverrides: {'player:play': () => unverifiedInfo}
  });

  const row = runtime.app.node('div');
  await runtime.app.playRequest(row, {source: 'local', selectionToken, itemIndex: 0, generation: 1});
  await flush(10);
  assert.equal($('dialog').open, true);
  findButton($('dialogBody'), '取消').click();
  await flush(10);
  assert.equal($('dialog').open, false);
  assert.equal(ipcCalls.filter(([ch]) => ch === 'player:play').length, 1);

  // Non-selectionToken request must not have generation injected/rewritten.
  const plainReq = {source: 'local', trackId: track.id, trackIds: [track.id], startIndex: 0};
  runtime.features.handleUnverifiedPcmCombination(plainReq, unverifiedInfo, row);
  await flush(6);
  findButton($('dialogBody'), '本次旁路去加重播放').click();
  await flush(10);
  const playCalls = ipcCalls.filter(([ch]) => ch === 'player:play');
  assert.equal(playCalls.length, 2);
  assert.equal(Object.hasOwn(playCalls[1][1], 'generation'), false);
  assert.equal(playCalls[1][1].filterPolicyOverride, 'bypass-once');
  assert.equal(Object.hasOwn(playCalls[1][1], 'selectionToken'), false);
});

test('pr5-unverified-combination selectionToken keeps original generation when both state.player.generation and info.generation are invalid', async t => {
  const track = makeTrack('t1');
  const selectionToken = 'local-select:ctx-tok-fallback';
  const {$, runtime, ipcCalls} = await bootRenderer(t, {
    tracks: [track],
    player: makeExclusivePlayer(track, {generation: undefined, revision: 1}),
    ipcOverrides: {'player:play': () => makeExclusivePlayer(track, {generation: 1, revision: 2})}
  });
  const row = runtime.app.node('div');
  runtime.features.handleUnverifiedPcmCombination(
    {source: 'local', selectionToken, itemIndex: 0, generation: 1},
    {code: 'ERR_PCM_COMBINATION_UNVERIFIED', message: '未验证', generation: 'invalid', choices: [{id: 'bypass-once', label: '本次旁路去加重播放'}]},
    row
  );
  await flush(6);
  findButton($('dialogBody'), '本次旁路去加重播放').click();
  await flush(10);
  const playCalls = ipcCalls.filter(([ch]) => ch === 'player:play');
  assert.equal(playCalls.length, 1);
  assert.deepEqual(playCalls[0][1], {
    source: 'local',
    selectionToken,
    itemIndex: 0,
    generation: 1,
    filterPolicyOverride: 'bypass-once'
  });
});

for (const choice of [
  {id: 'bypass-once', label: '本次旁路去加重播放'},
  {id: 'same-rate-once', label: '本次以 44.1 kHz 同率播放'}
]) {
  test(`pr5-context-bridge-clone (${choice.id}): resolved structuredClone ERR_PCM_COMBINATION_UNVERIFIED object normalizes tryInvoke/invoke and retries cleanly`, async t => {
    const track = makeTrack('t1');
    const selectionToken = 'local-select:bridge-clone-tok';
    const request = {source: 'local', selectionToken, itemIndex: 0, generation: 1};
    const choices = [
      {id: 'bypass-once', label: '本次旁路去加重播放', detail: '保持当前采样率设置'},
      {id: 'same-rate-once', label: '本次以 44.1 kHz 同率播放'}
    ];
    const clonedFailure = () => structuredClone({
      ok: false,
      code: 'ERR_PCM_COMBINATION_UNVERIFIED',
      error: '该采样率与去加重组合尚未验证',
      choices,
      generation: 2
    });
    let allowPlaySuccess = false;
    const {$, runtime, ipcCalls} = await bootRenderer(t, {
      tracks: [track],
      player: makeExclusivePlayer(track, {generation: 1, revision: 1}),
      ipcOverrides: {
        'player:play': payload => {
          if (!allowPlaySuccess || !payload.filterPolicyOverride) return clonedFailure();
          return makeExclusivePlayer(track, {generation: 2, revision: 1, deemphasisApplied: false, deemphasisIgnoredReason: payload.filterPolicyOverride});
        }
      }
    });

    // Direct tryInvoke normalizes resolved {ok:false} failure; invoke returns null (never truthy failure object).
    const tryRes = await runtime.app.tryInvoke('player:play', request, {quiet: true});
    assert.deepEqual(structuredClone(tryRes), {
      ok: false,
      error: '该采样率与去加重组合尚未验证',
      code: 'ERR_PCM_COMBINATION_UNVERIFIED',
      canceled: false,
      choices,
      generation: 2
    });
    const invRes = await runtime.app.invoke('player:play', request, {quiet: true});
    assert.equal(invRes, null);

    // playRequest opens confirmation dialog and retries with preserved selectionToken + refreshed generation + filterPolicyOverride.
    allowPlaySuccess = true;
    const playCallsBefore = ipcCalls.filter(([ch]) => ch === 'player:play').length;
    const row = runtime.app.node('div');
    await runtime.app.playRequest(row, request);
    await flush(10);
    assert.equal($('dialog').open, true);
    assert.match($('dialogBody').textContent, /尚未验证/);

    findButton($('dialogBody'), choice.label).click();
    await flush(12);
    assert.equal($('dialog').open, false);

    const retryCalls = ipcCalls.filter(([ch]) => ch === 'player:play').slice(playCallsBefore);
    assert.equal(retryCalls.length, 2);
    assert.deepEqual(structuredClone(retryCalls[1][1]), {
      source: 'local',
      selectionToken,
      itemIndex: 0,
      generation: 2,
      filterPolicyOverride: choice.id
    });
    assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:preferences' || ch === 'settings:update').length, 0);
  });
}

test('F-10: signal drawer boundary health avoids 600ms IPC flood, prevents toggle double-fire, and resets open flags on close', async t => {
  const track = makeTrack('t1');
  const activePlayer = makeExclusivePlayer(track, {position: 10, revision: 1});
  const boundaryRows = [
    {seq: 1, kind: 'pause-release', reusedOutput: false, observationState: 'observed', healthDelta: {submittedFrames: 1024, unexpectedZeroFillFrames: 0, xrunCount: 0, driverTimeouts: 0}, releaseEvidence: 'native-output-released'}
  ];
  const {doc, runtime, ipcCalls, MiniEvent} = await bootRenderer(t, {
    tracks: [track],
    player: activePlayer,
    ipcOverrides: {
      'audio:details': () => ({boundaryHealth: boundaryRows})
    }
  });

  runtime.drawer.open('signal');
  await flush(10);
  assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:details').length, 0, 'closed boundary health details should not fetch audio:details');

  const bh = doc.querySelector('details[data-boundary-health="true"]');
  assert.ok(bh);
  bh.open = true;
  bh.dispatchEvent(new MiniEvent('toggle'));
  await flush(10);
  assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:details').length, 1, 'opening boundary health should fetch audio:details exactly once');
  assert.match(bh.textContent, /pause-release/);

  // Simulate repeated 600ms playback position polls (same track, occurrence, state, outputRevision, generation)
  for (let sec = 11; sec <= 15; sec++) {
    runtime.app.updatePlayer({...activePlayer, position: sec, revision: sec});
    const rebuilt = doc.querySelector('details[data-boundary-health="true"]');
    rebuilt.dispatchEvent(new MiniEvent('toggle'));
    await flush(6);
  }
  assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:details').length, 1, '600ms position polls must reuse cached boundaryHealth without extra audio:details IPC');
  assert.match(doc.querySelector('details[data-boundary-health="true"]').textContent, /pause-release/);

  runtime.drawer.close();
  runtime.drawer.open('signal');
  await flush(10);
  const afterReopen = doc.querySelector('details[data-boundary-health="true"]');
  assert.equal(afterReopen.open, false, 'closing drawer must reset boundaryDetailsOpen');
  assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:details').length, 1, 'reopening drawer must not auto-fetch boundary health');
});

test('F-11: PEQ editor preserves unsaved draft on save failure, never coerces empty input to 0, and validates ranges before IPC', async t => {
  const peqState = makePeqList();
  const {$, doc, runtime, ipcCalls, MiniEvent} = await bootRenderer(t, {
    peqList: peqState,
    ipcOverrides: {
      'audio:peqList': () => structuredClone(peqState),
      'audio:peqSave': p => {
        if (p.action === 'save-preset') {
          throw Object.assign(new Error('模拟保存失败'), {code: 'ERR_PEQ_INVALID'});
        }
        return {ok: true, list: structuredClone(peqState)};
      }
    }
  });

  await runtime.features.showAudioSettings('audio');
  await flush(10);

  const peqSection = doc.querySelector('[data-peq-section="true"]');
  assert.ok(peqSection);
  const nameIn = $('peqPresetNameInput');
  const preIn = $('peqPresetPreampInput');
  nameIn.value = 'Unsaved Custom Name';
  nameIn.dispatchEvent(new MiniEvent('input', {bubbles: true}));
  preIn.value = '-4.5';
  preIn.dispatchEvent(new MiniEvent('input', {bubbles: true}));

  const table = peqSection.querySelector('table[data-peq-table="true"]');
  const firstRowInputs = table.querySelectorAll('tbody tr')[0].querySelectorAll('input');
  firstRowInputs[0].value = '';
  firstRowInputs[0].dispatchEvent(new MiniEvent('input', {bubbles: true}));
  const savesBeforeEmpty = ipcCalls.filter(([ch]) => ch === 'audio:peqSave').length;
  findButton(peqSection, '保存预设').click();
  await flush(8);
  assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:peqSave').length, savesBeforeEmpty, 'empty Fc input must fail client validation without calling audio:peqSave');

  firstRowInputs[0].value = '250';
  firstRowInputs[0].dispatchEvent(new MiniEvent('input', {bubbles: true}));
  findButton(peqSection, '保存预设').click();
  await flush(12);
  assert.equal(ipcCalls.filter(([ch]) => ch === 'audio:peqSave').length, savesBeforeEmpty + 1);
  assert.equal($('peqPresetNameInput').value, 'Unsaved Custom Name', 'unsaved preset name must survive failed save render');
  assert.equal($('peqPresetPreampInput').value, '-4.5', 'unsaved preamp must survive failed save render');
  const afterTable = doc.querySelector('[data-peq-section="true"] table[data-peq-table="true"]');
  const afterFirstFc = afterTable.querySelectorAll('tbody tr')[0].querySelectorAll('input')[0].value;
  assert.equal(afterFirstFc, '250', 'unsaved band Fc must survive failed save render');
});

test('F-12 & F-13: Hi-Fi Lab batch progress updates only the strip without full re-render and keeps polling after running cancel until cancelled', async t => {
  const track = makeTrack('t1');
  let batchSnapshot = {
    jobId: 'job-1',
    status: 'running',
    total: 5,
    completed: 1,
    skipped: 0,
    failed: 0,
    remaining: 4,
    yieldReason: null
  };
  let batchStateCalls = 0;
  let cancelCalls = 0;
  const {doc, runtime} = await bootRenderer(t, {
    tracks: [track],
    player: makeExclusivePlayer(track),
    ipcOverrides: {
      'hifi:batchState': () => {
        batchStateCalls += 1;
        return structuredClone(batchSnapshot);
      },
      'hifi:batchCancel': () => {
        cancelCalls += 1;
        return {cancelled: true, state: structuredClone(batchSnapshot)};
      },
      'hifi:history': () => null
    }
  });

  const labHost = doc.getElementById('hifiLabView');
  assert.ok(labHost);
  runtime.app.setView('lab');
  await flush(12);

  const headerNodeBefore = labHost.querySelector('.lab-header');
  assert.ok(headerNodeBefore);
  assert.ok(labHost.querySelector('.lab-batch-strip'));
  assert.match(labHost.querySelector('.lab-batch-strip').textContent, /已保存 1 \/ 总计 5/);

  batchSnapshot = {...batchSnapshot, completed: 2, remaining: 3};
  await new Promise(r => setTimeout(r, 1080));
  await flush(10);
  assert.equal(labHost.querySelector('.lab-header'), headerNodeBefore, 'F-13: batch progress poll must NOT destroy/rebuild lab header & DOM');
  assert.match(labHost.querySelector('.lab-batch-strip').textContent, /已保存 2 \/ 总计 5/);

  const cancelBtn = findButton(labHost, '取消批量');
  assert.ok(cancelBtn);
  const callsBeforeCancel = batchStateCalls;
  cancelBtn.click();
  await flush(10);
  assert.equal(cancelCalls, 1);
  batchSnapshot = {...batchSnapshot, status: 'cancelled'};
  await new Promise(r => setTimeout(r, 320));
  await flush(10);
  assert.ok(batchStateCalls > callsBeforeCancel, 'F-12: cancel returning running must keep polling until terminal cancelled state');
  assert.match(labHost.querySelector('.lab-batch-strip').textContent, /后台批量已取消/);
  assert.equal(findButton(labHost, '取消批量'), undefined, 'cancel button must disappear once cancelled');
  runtime.app.leaveLab();
});
