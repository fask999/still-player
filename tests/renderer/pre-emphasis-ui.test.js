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
const libraryState = require(path.join(RENDERER_DIR, 'library-state.js'));
const drawerHelpers = require(path.join(RENDERER_DIR, 'drawer.js'));

const STREAM_LIB = '11111111-1111-4111-8111-111111111111';
const STREAM_META = '22222222-2222-4222-8222-222222222222';
const ASSET_1 = 'ast1_11111111-1111-4111-8111-111111111111';
const ASSET_2 = 'ast1_22222222-2222-4222-8222-222222222222';
const ASSET_3 = 'ast1_33333333-3333-4333-8333-333333333333';
const ASSET_4 = 'ast1_44444444-4444-4444-8444-444444444444';
const PRE_NOTE = '本版仅识别，未改样本（不改变 Bit-Perfect 判定）';

async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function makePre(overrides = {}) {
  return {
    status: 'none',
    sources: {cueFlags: null, flacCuesheet: null, tag: null, ...(overrides.sources || {})},
    override: null,
    overrideStale: false,
    boundaryAmbiguous: false,
    nonStandardCd: false,
    ...overrides,
    ...(overrides.sources ? {sources: {cueFlags: null, flacCuesheet: null, tag: null, ...overrides.sources}} : {})
  };
}

function makeTrack(id, overrides = {}) {
  return {
    id,
    title: `Track ${id}`,
    artist: 'Artist A',
    album: 'Night Session',
    duration: 210,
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
    editionKey: 'ed1_' + 'a'.repeat(64),
    ...overrides
  };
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

function makeBitPerfectPlayer(track) {
  const pcm = {format: 'S16LE', sampleRate: 44100, bitsPerSample: 16, containerBits: 16, channels: 2, layout: 'interleaved'};
  return {
    available: true,
    state: 'playing',
    source: 'local',
    lastSource: 'local',
    generation: 1,
    revision: 1,
    position: 12,
    duration: 210,
    volume: 1,
    volumeLimit: 1,
    currentTrackId: track.id,
    currentTrack: track,
    output: {mode: 'wasapi-exclusive', id: 'wasapi:dac'},
    signalPath: {mode: 'wasapi-exclusive', source: pcm, output: pcm},
    submittedSignalPath: {
      mode: 'wasapi-exclusive',
      source: pcm,
      output: pcm,
      hardware: pcm,
      precisionLoss: 'none',
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
    },
    pcmProcessing: null,
    pcmPolicy: {loudness: {mode: 'off', status: 'off'}},
    playbackOrders: [{id: 0, name: '顺序播放'}],
    playbackOrder: {id: 0, name: '顺序播放'},
    endLatch: {mode: 'off', state: 'idle', canArmTrack: true, canArmAlbum: true, error: null}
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
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 600;
      this.clientWidth = 960;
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
    getBoundingClientRect() { return {left: 40, top: 40, right: 440, bottom: 200, width: 400, height: 160}; }
    getContext() {
      return {
        setTransform() {}, clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
        closePath() {}, stroke() {}, fill() {}, save() {}, restore() {}, fillText() {},
        createLinearGradient: () => ({addColorStop() {}}),
        createRadialGradient: () => ({addColorStop() {}})
      };
    }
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
  return {MiniEvent, MiniEventTarget, MiniElement, doc};
}

async function bootRenderer(t, {tracks, libraryRevision = 1, readOnly = false, recovered = false, persistUIState = !readOnly, localView = 'albums', player, ipcOverrides = {}} = {}) {
  const {MiniEvent, MiniEventTarget, MiniElement, doc} = createDomEnv(HTML_SOURCE);
  const sampleTracks = tracks || [
    makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1', trackNumber: 1, preEmphasis: makePre({status: 'detected', sources: {cueFlags: true}})}),
    makeTrack('t2', {assetId: ASSET_2, title: 'Mvt 2', trackNumber: 2, preEmphasis: makePre({status: 'none', sources: {cueFlags: false}})})
  ];
  const samplePlayer = player || makeBitPerfectPlayer(sampleTracks[0]);
  const liveSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView, showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true},
    library: {watchFolders: false}
  };
  const ipcCalls = [];
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: makeSnap(libraryRevision, 1, 1, sampleTracks, {status: {readOnly, recovered}}),
      player: samplePlayer,
      settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dac', name: 'DAC'}}}},
      capabilities: {persistUIState, spectrum: true, exportDiagnostics: !readOnly},
      selectedSource: 'local'
    })],
    ['library:list', () => makeSnap(libraryRevision, 1, 1, sampleTracks, {status: {readOnly, recovered}})],
    ['queue:list', () => ({items: [], selectionToken: 'tok'})],
    ['player:context', () => ({status: 'ready', source: 'local', items: []})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'empty', lines: []})],
    ['hifi:abxState', () => ({status: 'idle'})],
    ['hifi:cancelAnalysis', () => ({cancelled: true})]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const winEvents = new MiniEventTarget();
  const listeners = new Map();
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
    addEventListener: (type, fn, opts) => winEvents.addEventListener(type, fn, opts),
    removeEventListener: (type, fn, opts) => winEvents.removeEventListener(type, fn, opts),
    dispatchEvent: ev => winEvents.dispatchEvent(ev),
    getComputedStyle: () => ({opacity: '1', transform: 'none', gridTemplateColumns: '180px 180px 180px', getPropertyValue: () => ''}),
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
  win.window = win;
  const ctx = vm.createContext(win);
  for (const file of SCRIPT_FILES) {
    vm.runInContext(SCRIPTS[file], ctx, {filename: path.join(RENDERER_DIR, file)});
  }
  doc.dispatchEvent(new MiniEvent('DOMContentLoaded'));
  await flush(16);
  t.after(() => { try { win.StillRuntime?.dispose?.(); } catch {} });
  return {win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime, ipcCalls, MiniEvent, listeners};
}

function findButton(root, label) {
  return root.querySelectorAll('button').find(b => b.textContent.trim() === label);
}

test('pre-state: visibleFields detects preEmphasis mutations, clones safely, and ignores identical clones', () => {
  const changes = [];
  const store = libraryState.createLibraryState({
    fetchSnapshot: async () => makeSnap(1, 1, 1, []),
    onChange: (_val, change) => changes.push(change)
  });

  const basePre = makePre({status: 'none', sources: {cueFlags: false}});
  const initialTrack = makeTrack('t1', {assetId: ASSET_1, preEmphasis: basePre});
  assert.equal(store.receive(makeSnap(1, 1, 1, [initialTrack])), true);
  // Mutating input object after install must not corrupt stored state.
  basePre.status = 'conflict';
  basePre.sources.cueFlags = true;
  assert.equal(store.getTrack('t1').preEmphasis.status, 'none');
  assert.equal(store.getTrack('t1').preEmphasis.sources.cueFlags, false);

  let metaSeq = 1;
  // Identical cloned preEmphasis does not trigger structural rerender.
  assert.equal(store.receive({
    kind: 'library-delta',
    eventId: `metadata:${STREAM_META}:${++metaSeq}`,
    baseRevision: 1,
    revision: 1,
    tracks: [{...store.getTrack('t1'), preEmphasis: makePre({status: 'none', sources: {cueFlags: false}})}],
    removedTrackIds: []
  }), true);
  assert.equal(changes.at(-1).structural, false);

  // Every meaningful preEmphasis field change triggers structural:true.
  const preUpdates = [
    makePre({status: 'detected', sources: {cueFlags: true}}),
    makePre({status: 'detected', sources: {cueFlags: true, flacCuesheet: true}}),
    makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}}),
    makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}, boundaryAmbiguous: true}),
    makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}, boundaryAmbiguous: true, nonStandardCd: true}),
    makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}, boundaryAmbiguous: true, nonStandardCd: true, override: 'apply'}),
    makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}, boundaryAmbiguous: true, nonStandardCd: true, override: null, overrideStale: true}),
    makePre({status: 'tag-hint', sources: {tag: true}}),
    null,
    undefined
  ];
  for (const nextPre of preUpdates) {
    const updated = {...store.getTrack('t1')};
    if (nextPre === undefined) delete updated.preEmphasis;
    else updated.preEmphasis = nextPre;
    assert.equal(store.receive({
      kind: 'library-delta',
      eventId: `metadata:${STREAM_META}:${++metaSeq}`,
      baseRevision: 1,
      revision: 1,
      tracks: [updated],
      removedTrackIds: []
    }), true);
    assert.equal(changes.at(-1).structural, true, `expected structural:true for ${JSON.stringify(nextPre)}`);
  }
});

test('pre-helpers: summarizePreEmphasis formats all states honestly and leaves Bit-Perfect untouched', () => {
  assert.equal(drawerHelpers.hasPreEmphasisInfo(undefined), false);
  assert.equal(drawerHelpers.hasPreEmphasisInfo(null), false);
  assert.equal(drawerHelpers.hasPreEmphasisInfo(makePre({status: 'none', sources: {cueFlags: false}, nonStandardCd: true})), false);
  assert.equal(drawerHelpers.summarizePreEmphasis(makeTrack('n')), null);

  const detected = drawerHelpers.summarizePreEmphasis(makePre({status: 'detected', sources: {cueFlags: true}}));
  assert.equal(detected.label, '预加重标记 (CUE)');
  assert.equal(detected.tone, 'detected');
  assert.equal(detected.note, PRE_NOTE);

  const tagHint = drawerHelpers.summarizePreEmphasis(makePre({status: 'tag-hint', sources: {tag: true}}));
  assert.equal(tagHint.label, '仅标签提示预加重');
  assert.equal(tagHint.tone, 'hint');

  const conflict = drawerHelpers.summarizePreEmphasis(makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}}));
  assert.equal(conflict.label, '预加重标记冲突');
  assert.equal(conflict.tone, 'warn');

  const stale = drawerHelpers.summarizePreEmphasis(makePre({status: 'detected', sources: {flacCuesheet: true}, overrideStale: true}));
  assert.match(stale.label, /原预加重确认已失效/);
  assert.match(stale.sourcesText, /FLAC CUESHEET 0x40/);
  assert.equal(stale.tone, 'warn');

  const confirmed = drawerHelpers.summarizePreEmphasis(makePre({status: 'detected', sources: {cueFlags: true}, override: 'apply'}));
  assert.match(confirmed.label, /已确认需去加重/);

  const done = drawerHelpers.summarizePreEmphasis(makePre({status: 'detected', sources: {cueFlags: true}, override: 'already-deemphasized'}));
  assert.match(done.label, /已确认已去加重/);

  const track = makeTrack('t1', {preEmphasis: makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}})});
  const cls = drawerHelpers.classifySignalPath(makeBitPerfectPlayer(track), track);
  assert.equal(cls.quality, 'bitperfect');
  assert.equal(cls.bitPerfectVolume, true);
});

test('pre-ui: zero chrome additions, zero cover grid text, and zero extra DOM on ordinary albums', async t => {
  const ordinary = [
    makeTrack('o1', {assetId: ASSET_1, album: 'Plain Album', preEmphasis: makePre({status: 'none', sources: {cueFlags: false}})}),
    makeTrack('o2', {assetId: ASSET_2, album: 'Plain Album', trackNumber: 2, preEmphasis: makePre({status: 'none', sources: {cueFlags: false}})})
  ];
  const {doc, $, runtime} = await bootRenderer(t, {tracks: ordinary});

  // Topbar nav stays strictly 4 tabs and footer .player-extras stays strictly 4 permanent buttons (excluding #orderMenu options).
  assert.equal($('localNavigation').querySelectorAll('.nav-item').length, 4);
  const extras = doc.querySelector('.player-extras');
  const extraButtons = extras.querySelectorAll('button').filter(b => !$('orderMenu').contains(b)).map(b => b.id);
  assert.deepEqual(extraButtons, ['signalPathPill', 'orderTrigger', 'footerQueueButton', 'volumeMute']);

  // Open album detail for ordinary album -> zero PRE DOM nodes anywhere.
  runtime.app.openDetail({type: 'album', key: ordinary[0].editionKey, title: 'Plain Album', subtitle: 'Artist A'});
  await flush(8);
  assert.equal(doc.querySelectorAll('.detail-pre-emphasis').length, 0);
  assert.equal(doc.querySelectorAll('.track-pre-note').length, 0);

  // Signal drawer and inspector drawer stay silent for ordinary track.
  runtime.drawer.open('signal');
  await flush(6);
  assert.equal($('drawerBody').textContent.includes('预加重'), false);
  runtime.drawer.open('inspector', {track: ordinary[0]});
  await flush(6);
  assert.equal($('drawerBody').textContent.includes('预加重'), false);

  // When STILL_PRE_METADATA=0 (track.preEmphasis omitted), context menu hides the confirmation entry.
  const disabledTrack = makeTrack('d1', {assetId: ASSET_3, album: 'Disabled Album'});
  runtime.features.openTrackMenu(disabledTrack, 0, null, null);
  await flush(4);
  assert.equal(findButton($('stillContextMenu'), '预加重确认…'), undefined);
});

test('pre-ui: displays detected/tag-hint/conflict/stale quietly and drawer keeps Bit-Perfect lit', async t => {
  const tracks = [
    makeTrack('t1', {assetId: ASSET_1, title: 'CUE Track', trackNumber: 1, preEmphasis: makePre({status: 'detected', sources: {cueFlags: true}})}),
    makeTrack('t2', {assetId: ASSET_2, title: 'Hint Track', trackNumber: 2, preEmphasis: makePre({status: 'tag-hint', sources: {tag: true}})}),
    makeTrack('t3', {assetId: ASSET_3, title: 'Conflict Track', trackNumber: 3, preEmphasis: makePre({status: 'conflict', sources: {cueFlags: true, flacCuesheet: false}})}),
    makeTrack('t4', {assetId: ASSET_4, title: 'Stale Track', trackNumber: 4, preEmphasis: makePre({status: 'detected', sources: {flacCuesheet: true}, overrideStale: true})})
  ];
  const {doc, $, runtime} = await bootRenderer(t, {tracks});

  // Cover grid must never show PRE text.
  const albumCard = doc.querySelector('.tile-card');
  assert.ok(albumCard);
  assert.equal(/预加重|PRE/i.test(albumCard.querySelector('.tile-caption').textContent), false);

  // Album detail shows quiet summary near .detail-edition and per-track notes.
  runtime.app.openDetail({type: 'album', key: tracks[0].editionKey, title: 'Night Session', subtitle: 'Artist A'});
  await flush(8);
  const albumPre = doc.querySelector('.detail-pre-emphasis');
  assert.ok(albumPre);
  assert.match(albumPre.textContent, /预加重标记冲突 1 首/);
  assert.match(albumPre.textContent, /原预加重确认已失效 1 首/);
  assert.match(albumPre.textContent, /预加重标记 1 首/);
  assert.match(albumPre.textContent, /仅标签提示预加重 1 首/);
  const notes = doc.querySelectorAll('.track-pre-note');
  assert.equal(notes.length, 4);
  assert.match(notes[0].textContent, /预加重标记 \(CUE\)/);
  assert.match(notes[1].textContent, /仅标签提示预加重/);
  assert.match(notes[2].textContent, /预加重标记冲突/);
  assert.match(notes[3].textContent, /原预加重确认已失效/);

  // #stillDrawer signal path shows source, state, and read-only note without turning off Bit-Perfect dot.
  assert.equal($('volumeBitPerfectDot').hidden, false);
  runtime.drawer.open('signal');
  await flush(6);
  const signalText = $('drawerBody').textContent;
  assert.match(signalText, /预加重/);
  assert.match(signalText, /CUE FLAGS PRE/);
  assert.match(signalText, new RegExp(PRE_NOTE.replace(/[()]/g, '\\$&')));
  assert.equal($('volumeBitPerfectDot').hidden, false);

  // Inspector tab displays PRE metadata.
  runtime.drawer.open('inspector', {track: tracks[3]});
  await flush(6);
  assert.match($('drawerBody').textContent, /原预加重确认已失效/);
  assert.match($('drawerBody').textContent, /FLAC CUESHEET 0x40/);
});

test('pre-ui: per-track dialog never auto-selects album, submits only explicit changes, and handles errors', async t => {
  let tracks = [
    makeTrack('t1', {assetId: ASSET_1, title: 'Track 1', trackNumber: 1, preEmphasis: makePre({status: 'detected', sources: {cueFlags: true}})}),
    makeTrack('t2', {assetId: ASSET_2, title: 'Track 2', trackNumber: 2, preEmphasis: makePre({status: 'detected', sources: {cueFlags: true}})}),
    makeTrack('t3', {assetId: ASSET_3, title: 'Track 3', trackNumber: 3, preEmphasis: makePre({status: 'detected', sources: {cueFlags: true}, override: 'apply'})}),
    makeTrack('t4', {assetId: ASSET_4, title: 'Track 4', trackNumber: 4, preEmphasis: makePre({status: 'detected', sources: {flacCuesheet: true}})})
  ];
  let listRev = 5;
  const failQueue = ['ERR_STILL_REVISION', 'ERR_PRE_CONFLICT'];
  const {doc, $, runtime, ipcCalls, MiniEvent} = await bootRenderer(t, {
    tracks,
    libraryRevision: 5,
    ipcOverrides: {
      'library:list': () => makeSnap(listRev, 2, 1, tracks),
      'library:setPreEmphasisOverride': payload => {
        if (failQueue.length) {
          const code = failQueue.shift();
          listRev++;
          const err = new Error(code);
          err.code = code;
          throw err;
        }
        tracks = tracks.map(tr => {
          const found = payload.items.find(item => item.assetId === tr.assetId);
          if (!found) return tr;
          return {...tr, preEmphasis: {...tr.preEmphasis, override: found.mode === 'unset' ? null : found.mode}};
        });
        listRev++;
        return {revision: listRev, updated: payload.items.length, skipped: 0, library: makeSnap(listRev, 2, 1, tracks)};
      }
    }
  });

  // Open dialog from album detail menu.
  runtime.features.openCollectionMenu({title: 'Night Session', tracks, detail: {type: 'album', key: tracks[0].editionKey}});
  await flush(4);
  const menuEntry = findButton($('stillContextMenu'), '预加重确认…');
  assert.ok(menuEntry);
  menuEntry.click();
  await flush(6);

  const selects = $('dialogBody').querySelectorAll('select');
  assert.equal(selects.length, 4);
  // Strictly no auto-selection!
  for (const s of selects) assert.equal(s.value, '');
  const saveBtn = findButton($('dialogBody'), '保存确认');
  assert.equal(saveBtn.disabled, true);

  // Select Track 1 -> apply, leave Track 2 untouched, Track 3 -> unset, Track 4 -> already-deemphasized.
  selects[0].value = 'apply';
  selects[0].dispatchEvent(new MiniEvent('change', {bubbles: true}));
  selects[2].value = 'unset';
  selects[2].dispatchEvent(new MiniEvent('change', {bubbles: true}));
  selects[3].value = 'already-deemphasized';
  selects[3].dispatchEvent(new MiniEvent('change', {bubbles: true}));
  assert.equal(saveBtn.disabled, false);

  // Toggle Track 1 back to empty -> only Track 3 & Track 4 remain.
  selects[0].value = '';
  selects[0].dispatchEvent(new MiniEvent('change', {bubbles: true}));
  assert.match($('dialogBody').textContent, /2 首曲目/);
  selects[0].value = 'apply';
  selects[0].dispatchEvent(new MiniEvent('change', {bubbles: true}));

  // Trigger ERR_STILL_REVISION: refreshes library (rev -> 6), keeps dialog open, shows alert.
  saveBtn.click();
  await flush(14);
  assert.equal($('dialog').open, true);
  assert.equal(ipcCalls.filter(([ch]) => ch === 'library:list').length, 1);
  assert.equal($('dialogAlert').hidden, false);

  // Trigger ERR_PRE_CONFLICT: refreshes library (rev -> 7), keeps dialog open, shows alert.
  saveBtn.click();
  await flush(14);
  assert.equal($('dialog').open, true);
  assert.equal(ipcCalls.filter(([ch]) => ch === 'library:list').length, 2);
  assert.equal($('dialogAlert').hidden, false);

  // Retry succeeds with updated revision 7 and submits ONLY explicit Track 1, Track 3, Track 4!
  saveBtn.click();
  await flush(14);
  const writeCalls = ipcCalls.filter(([ch]) => ch === 'library:setPreEmphasisOverride');
  assert.equal(writeCalls.length, 3);
  assert.deepEqual(writeCalls[1][1].expectedRevision, 6);
  assert.deepEqual(writeCalls[2][1], {
    expectedRevision: 7,
    items: [
      {assetId: ASSET_1, mode: 'apply'},
      {assetId: ASSET_3, mode: 'unset'},
      {assetId: ASSET_4, mode: 'already-deemphasized'}
    ]
  });
  assert.equal($('dialog').open, false);
  assert.equal(runtime.app.getTrack('t1').preEmphasis.override, 'apply');
  assert.equal(runtime.app.getTrack('t2').preEmphasis.override, null);
  assert.equal(runtime.app.getTrack('t3').preEmphasis.override, null);
  assert.equal(runtime.app.getTrack('t4').preEmphasis.override, 'already-deemphasized');
  assert.equal(doc.querySelectorAll('.pre-row').length, 0);
});

for (const scenario of [
  {name: 'readOnly=true', readOnly: true, recovered: false, persistUIState: true, expectedLibraryWritable: false, noticeRe: /只读/},
  {name: 'smoke persistUIState=false', readOnly: false, recovered: false, persistUIState: false, expectedLibraryWritable: true, noticeRe: /只读\/受限/},
  {name: 'recovered=true', readOnly: false, recovered: true, persistUIState: true, expectedLibraryWritable: true, noticeRe: /恢复态/}
]) {
  test(`pre-ui: restricted mode (${scenario.name}) disables confirmation controls and blocks write IPC`, async t => {
    const tracks = [
      makeTrack('t1', {assetId: ASSET_1, title: 'Track 1', preEmphasis: makePre({status: 'detected', sources: {cueFlags: true}})})
    ];
    const {$, runtime, ipcCalls, listeners} = await bootRenderer(t, {
      tracks,
      readOnly: scenario.readOnly,
      recovered: scenario.recovered,
      persistUIState: scenario.persistUIState
    });

    assert.equal(runtime.app.libraryWritable(), scenario.expectedLibraryWritable);
    assert.equal(runtime.app.preEmphasisWritable(), false);

    // Context menu marks confirmation entry as read-only in restricted modes.
    runtime.features.openTrackMenu(tracks[0], 0, null, null);
    await flush(4);
    assert.ok(findButton($('stillContextMenu'), '预加重确认（只读）…'));

    runtime.features.openPreEmphasisDialog({tracks, title: 'Night Session'});
    await flush(6);
    assert.match($('dialogBody').textContent, scenario.noticeRe);
    for (const s of $('dialogBody').querySelectorAll('select')) assert.equal(s.disabled, true);
    const saveBtn = findButton($('dialogBody'), '保存确认');
    assert.equal(saveBtn.disabled, true);
    saveBtn.click();
    await flush(6);

    // A library status delta must never re-enable the save button while still restricted.
    for (const cb of listeners.get('library') || []) {
      cb({
        kind: 'library-delta',
        eventId: `library:${STREAM_LIB}:2`,
        baseRevision: 1,
        revision: 2,
        tracks: [],
        removedTrackIds: [],
        status: {readOnly: scenario.readOnly, recovered: scenario.recovered, message: 'check'}
      });
    }
    await flush(6);
    assert.equal(saveBtn.disabled, true);

    const rejected = await runtime.app.tryInvoke('library:setPreEmphasisOverride', {
      expectedRevision: 1,
      items: [{assetId: ASSET_1, mode: 'apply'}]
    }, {quiet: true});
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'LIBRARY_READ_ONLY');
    assert.equal(ipcCalls.filter(([ch]) => ch === 'library:setPreEmphasisOverride').length, 0);
  });
}

test('pre-css: themes and 360x640 portrait touch-target/wrapping rules are defined', () => {
  for (const theme of ['warm-studio', 'paper-light']) {
    assert.match(TOKENS_CSS, new RegExp(`data-theme="${theme}"`));
  }
  assert.match(ROOM_CSS, /\.detail-pre-emphasis/);
  assert.match(ROOM_CSS, /\.track-pre-note/);
  assert.match(ROOM_CSS, /\.pre-dialog\s*:is\(select,\.button\)\{[^}]*min-height:44px;min-width:44px/);
  assert.match(ROOM_CSS, /\.pre-row-meta strong\{[^}]*overflow-wrap:anywhere/);
  assert.match(ROOM_CSS, /\.pre-row-control\{[^}]*flex-wrap:wrap/);
});
