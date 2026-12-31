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

const STREAM_LIB = '11111111-1111-4111-8111-111111111111';
const STREAM_META = '22222222-2222-4222-8222-222222222222';
const ASSET_1 = 'ast1_11111111-1111-4111-8111-111111111111';
const ASSET_2 = 'ast1_22222222-2222-4222-8222-222222222222';
const EDITION_1 = 'ed1_' + 'a'.repeat(64);

async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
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
    editionKey: EDITION_1,
    ...overrides
  };
}

function makeEntry(id, overrides = {}) {
  return {
    entryId: id,
    targetKind: 'track',
    assetIds: [ASSET_1],
    titleSnapshot: 'Nocturne',
    artistSnapshot: 'Artist A',
    albumSnapshot: 'Night Session',
    editionHint: null,
    body: `Listening note ${id}`,
    revision: 1,
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:00.000Z',
    playbackSnapshot: null,
    orphaned: false,
    ...overrides
  };
}

function makeSnap(revision, tracks, extra = {}) {
  return {
    revision,
    tracks,
    playlists: extra.playlists || [],
    folders: extra.folders || ['D:\\Music'],
    status: extra.status || {status: 'ready', readOnly: false},
    eventCursors: {
      library: {streamId: STREAM_LIB, sequence: 1},
      metadata: {streamId: STREAM_META, sequence: 1}
    }
  };
}

function makePlayer(track, overrides = {}) {
  const pcm = {format: 'S16LE', sampleRate: 44100, bitsPerSample: 16, containerBits: 16, channels: 2, layout: 'interleaved'};
  return {
    available: true,
    state: 'playing',
    source: 'local',
    lastSource: 'local',
    generation: 1,
    revision: 1,
    position: 42,
    duration: 210,
    volume: 1,
    volumeLimit: 1,
    readOnly: false,
    currentTrackId: track ? track.id : null,
    currentTrack: track || null,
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
    endLatch: {mode: 'off', state: 'idle', canArmTrack: true, canArmAlbum: true, error: null},
    ...overrides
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

async function bootRenderer(t, {
  tracks,
  libraryRevision = 1,
  readOnly = false,
  recovered = false,
  persistUIState = !readOnly && !recovered,
  playerReadOnly = false,
  journalEnabled = true,
  theme = 'obsidian',
  innerWidth = 1440,
  innerHeight = 900,
  player,
  ipcOverrides = {}
} = {}) {
  const {MiniEvent, MiniEventTarget, MiniElement, doc} = createDomEnv(HTML_SOURCE);
  const sampleTracks = tracks || [
    makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1', trackNumber: 1}),
    makeTrack('t2', {assetId: ASSET_2, title: 'Mvt 2', trackNumber: 2})
  ];
  const samplePlayer = player !== undefined ? player : makePlayer(sampleTracks[0], {readOnly: playerReadOnly});
  const liveSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme, reducedMotion: false, localView: 'albums', showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true},
    library: {watchFolders: false}
  };
  const ipcCalls = [];
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: makeSnap(libraryRevision, sampleTracks, {status: {readOnly, recovered}}),
      player: samplePlayer,
      settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dac', name: 'DAC'}}}},
      capabilities: {persistUIState, spectrum: true, exportDiagnostics: !readOnly, journalEnabled},
      selectedSource: 'local'
    })],
    ['library:list', () => makeSnap(libraryRevision, sampleTracks, {status: {readOnly, recovered}})],
    ['queue:list', () => ({items: [], selectionToken: 'tok'})],
    ['player:context', () => ({status: 'ready', source: 'local', items: []})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'empty', lines: []})],
    ['hifi:abxState', () => ({status: 'idle'})],
    ['hifi:cancelAnalysis', () => ({cancelled: true})],
    ['journal:list', () => ({items: [], nextCursor: null, total: 0, available: true})]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const winEvents = new MiniEventTarget();
  const win = {
    document: doc, innerWidth, innerHeight, devicePixelRatio: 1,
    Event: MiniEvent, CustomEvent: MiniEvent, Element: MiniElement, HTMLElement: MiniElement,
    AbortController, TextEncoder,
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
      on: () => () => {}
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
  return {win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime, ipcCalls, MiniEvent};
}

function findButton(root, label) {
  return root.querySelectorAll('button').find(b => b.textContent.trim() === label);
}

test('journal-ui: lists track/edition/orphaned entries, pagination, editionHint, and sanitized playbackSnapshot', async t => {
  const page1 = [
    makeEntry('j1', {
      titleSnapshot: 'First Take',
      editionHint: '原 1984 日版首压',
      orphaned: false,
      body: '<img src=x onerror=alert(1)> 温暖通透',
      playbackSnapshot: {
        deviceDisplayName: 'RME ADI-2',
        outputMode: 'wasapi-exclusive',
        sampleRate: 44100,
        bitsPerSample: 16,
        transport: 'PCM',
        bitPerfect: true,
        deemphasisApplied: false,
        peqPresetName: null,
        loudnessMode: null,
        positionSec: 75
      }
    }),
    makeEntry('j2', {
      targetKind: 'edition',
      titleSnapshot: 'All-Null Snapshot',
      orphaned: true,
      playbackSnapshot: {
        deviceDisplayName: null, outputMode: null, sampleRate: null, bitsPerSample: null,
        transport: null, bitPerfect: null, deemphasisApplied: null, peqPresetName: null, loudnessMode: null, positionSec: null
      }
    })
  ];
  const page2 = [
    makeEntry('j1', {body: 'duplicate skipped'}),
    makeEntry('j3', {titleSnapshot: 'Page 2 Note', body: '动态扎实'})
  ];
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'journal:list': p => {
        if (p.cursor === 'cur-2') return {items: page2, nextCursor: null, total: 3, available: true};
        return {items: page1, nextCursor: 'cur-2', total: 3, available: true};
      }
    }
  });

  await h.runtime.features.openJournalDialog({
    mode: 'track',
    track: makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1'}),
    title: 'Mvt 1'
  });
  await flush(8);
  const text1 = h.$('dialogBody').textContent;
  assert.match(text1, /已加载 2 \/ 3 条/);
  assert.match(text1, /原版本提示：原 1984 日版首压/);
  assert.match(text1, /未关联档案/);
  assert.match(text1, /RME ADI-2/);
  assert.match(text1, /WASAPI 独占/);
  assert.match(text1, /44\.1 kHz/);
  assert.match(text1, /Bit-Perfect/);
  assert.match(text1, /位置 1:15/);
  assert.equal(h.$('dialogBody').querySelectorAll('.jrn-b')[0].textContent, '<img src=x onerror=alert(1)> 温暖通透');
  // All-null snapshot must not emit a fabricated snapshot label.
  const row2 = h.$('dialogBody').querySelectorAll('.pre-row')[1];
  assert.equal(row2.textContent.includes('回放快照：'), false);

  const loadMore = findButton(h.$('dialogBody'), '加载更多');
  assert.ok(loadMore);
  loadMore.click();
  await flush(8);
  const cards = h.$('dialogBody').querySelectorAll('.pre-row');
  assert.equal(cards.length, 3);
  assert.match(h.$('dialogBody').textContent, /共 3 条/);
  assert.match(h.$('dialogBody').textContent, /Page 2 Note/);
  assert.equal(findButton(h.$('dialogBody'), '加载更多'), undefined);

  // Orphaned query passes orphanedOnly:true and hides create textarea.
  await h.runtime.features.openJournalDialog({mode: 'orphaned', title: '未关联手帐档案'});
  await flush(6);
  const orphanReq = h.ipcCalls.filter(([ch]) => ch === 'journal:list').at(-1)[1];
  assert.equal(orphanReq.orphanedOnly, true);
  assert.equal(h.$('journalBodyInput'), null);
});

test('journal-ui: create capturePlayback and edit hides recapture, delete confirms, and export dispatches md/json', async t => {
  let entries = [makeEntry('e1', {body: 'Old text', revision: 2})];
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'journal:list': () => ({items: entries, nextCursor: null, total: entries.length, available: true}),
      'journal:save': p => {
        if (p.entryId) {
          entries = entries.map(e => e.entryId === p.entryId ? {...e, body: p.body, revision: e.revision + 1} : e);
          return entries.find(e => e.entryId === p.entryId);
        }
        const created = makeEntry('e2', {body: p.body, revision: 1});
        entries = [created, ...entries];
        return created;
      },
      'journal:delete': p => {
        entries = entries.filter(e => e.entryId !== p.entryId);
        return {deleted: true, entryId: p.entryId};
      },
      'journal:export': p => p.scope === 'entry' ? {cancelled: true} : {saved: true}
    }
  });

  await h.runtime.features.openJournalDialog({
    mode: 'track',
    track: makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1'}),
    title: 'Mvt 1'
  });
  await flush(8);

  // Create with capturePlayback checked.
  const ta = h.$('journalBodyInput');
  const capture = h.$('dialogBody').querySelector('[data-journal-capture="true"]');
  assert.ok(capture);
  ta.value = 'Fresh impression';
  ta.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  capture.checked = true;
  capture.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  findButton(h.$('dialogBody'), '保存手帐').click();
  await flush(10);
  const createCall = h.ipcCalls.filter(([ch]) => ch === 'journal:save')[0][1];
  assert.deepEqual(createCall, {targetKind: 'track', assetId: ASSET_1, body: 'Fresh impression', capturePlayback: true});

  // Edit hides capturePlayback checkbox and omits capturePlayback in IPC payload.
  const editBtns = h.$('dialogBody').querySelectorAll('button').filter(b => b.textContent.trim() === '编辑');
  editBtns[1].click();
  await flush(4);
  assert.equal(h.$('dialogBody').querySelector('[data-journal-capture="true"]'), null);
  assert.match(h.$('dialogBody').textContent, /不会重新拍摄回放快照/);
  const editTa = h.$('journalBodyInput');
  editTa.value = 'Edited text';
  editTa.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  findButton(h.$('dialogBody'), '保存修改').click();
  await flush(10);
  const editCall = h.ipcCalls.filter(([ch]) => ch === 'journal:save')[1][1];
  assert.equal(editCall.entryId, 'e1');
  assert.equal(editCall.expectedRevision, 2);
  assert.equal('capturePlayback' in editCall, false);

  // Export all md/json and single entry cancelled.
  findButton(h.$('dialogBody'), '导出 Markdown').click();
  await flush(6);
  findButton(h.$('dialogBody'), '导出 JSON').click();
  await flush(6);
  h.$('dialogBody').querySelectorAll('button').find(b => b.textContent.trim() === '导出 MD').click();
  await flush(6);
  const exportCalls = h.ipcCalls.filter(([ch]) => ch === 'journal:export').map(c => c[1]);
  assert.deepEqual(exportCalls, [
    {format: 'md', scope: 'all'},
    {format: 'json', scope: 'all'},
    {format: 'md', scope: 'entry', entryId: 'e2'}
  ]);

  // Delete requires explicit confirmation; cancel emits zero IPC.
  h.$('dialogBody').querySelectorAll('button').find(b => b.textContent.trim() === '删除').click();
  await flush(4);
  findButton(h.$('dialogBody'), '取消').click();
  await flush(4);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'journal:delete').length, 0);

  h.$('dialogBody').querySelectorAll('button').find(b => b.textContent.trim() === '删除').click();
  await flush(4);
  findButton(h.$('dialogBody'), '确认删除').click();
  await flush(10);
  assert.deepEqual(h.ipcCalls.filter(([ch]) => ch === 'journal:delete')[0][1], {entryId: 'e2', expectedRevision: 1});
});

test('journal-ui-limit: enforces 2000 char / 8192 byte limits and handles revision conflict, limit, unavailable, not-found, and export errors', async t => {
  let listCount = 0;
  let saveError = 'ERR_JOURNAL_LIMIT';
  let exportError = 'ERR_REPORT_DESTINATION';
  let deleteError = 'ERR_JOURNAL_NOT_FOUND';
  let entries = [makeEntry('e1', {body: 'Base', revision: 1})];
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'journal:list': () => { listCount++; return {items: entries, nextCursor: null, total: entries.length, available: true}; },
      'journal:save': () => {
        const err = new Error(saveError);
        err.code = saveError;
        if (saveError === 'ERR_JOURNAL_REVISION') entries = [makeEntry('e1', {body: 'Updated elsewhere', revision: 3})];
        throw err;
      },
      'journal:delete': () => { const err = new Error(deleteError); err.code = deleteError; throw err; },
      'journal:export': () => { const err = new Error(exportError); err.code = exportError; throw err; }
    }
  });

  await h.runtime.features.openJournalDialog({
    mode: 'track',
    track: makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1'}),
    title: 'Mvt 1'
  });
  await flush(8);
  const ta = h.$('journalBodyInput');
  const saveBtn = findButton(h.$('dialogBody'), '保存手帐');
  const counter = h.$('dialogBody').querySelector('[data-journal-counter="true"]');

  // Exactly 2000 ASCII chars allowed.
  ta.value = 'a'.repeat(2000);
  ta.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  assert.match(counter.textContent, /2000 \/ 2000 字符/);
  assert.equal(saveBtn.disabled, false);

  // 2001 chars blocked with warning.
  ta.value = '乐'.repeat(2001);
  ta.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  assert.match(counter.textContent, /2001 \/ 2000 字符/);
  assert.match(counter.textContent, /已超出上限/);
  assert.equal(counter.classList.contains('is-warn'), true);
  assert.equal(saveBtn.disabled, true);
  saveBtn.click();
  await flush(4);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'journal:save').length, 0);

  // > 8192 bytes blocked.
  ta.value = 'x'.repeat(8193);
  ta.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  assert.match(counter.textContent, /8193 \/ 8192 字节/);
  assert.equal(saveBtn.disabled, true);

  // Valid length triggers ERR_JOURNAL_LIMIT while preserving user draft.
  ta.value = 'Keep my draft';
  ta.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  assert.equal(saveBtn.disabled, false);
  saveBtn.click();
  await flush(8);
  assert.match(h.$('dialogBody').textContent, /数量或体积上限/);
  assert.equal(h.$('journalBodyInput').value, 'Keep my draft');

  // ERR_REPORT_DESTINATION and ERR_REPORT_WRITE.
  findButton(h.$('dialogBody'), '导出 Markdown').click();
  await flush(6);
  assert.match(h.$('dialogBody').textContent, /导出目标路径无效/);
  exportError = 'ERR_REPORT_WRITE';
  findButton(h.$('dialogBody'), '导出 JSON').click();
  await flush(6);
  assert.match(h.$('dialogBody').textContent, /手帐导出写入失败/);

  // ERR_JOURNAL_REVISION auto-refreshes list and shows conflict.
  const beforeList = listCount;
  saveError = 'ERR_JOURNAL_REVISION';
  h.$('dialogBody').querySelectorAll('button').find(b => b.textContent.trim() === '编辑').click();
  await flush(4);
  findButton(h.$('dialogBody'), '保存修改').click();
  await flush(10);
  assert.equal(listCount > beforeList, true);
  assert.match(h.$('dialogBody').textContent, /已在别处更新，已刷新列表/);
  assert.match(h.$('dialogBody').textContent, /Updated elsewhere/);

  // ERR_JOURNAL_NOT_FOUND on delete auto-refreshes list.
  const beforeDelList = listCount;
  h.$('dialogBody').querySelectorAll('button').find(b => b.textContent.trim() === '删除').click();
  await flush(4);
  findButton(h.$('dialogBody'), '确认删除').click();
  await flush(10);
  assert.equal(listCount > beforeDelList, true);
  assert.match(h.$('dialogBody').textContent, /未找到该手帐条目/);

  // ERR_STILL_BAD_INPUT and ERR_JOURNAL_UNAVAILABLE surface clear messages.
  saveError = 'ERR_STILL_BAD_INPUT';
  h.$('journalBodyInput').value = 'bad input retry';
  h.$('journalBodyInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  findButton(h.$('dialogBody'), '保存手帐').click();
  await flush(8);
  assert.match(h.$('dialogBody').textContent, /手帐内容或参数无效/);

  saveError = 'ERR_JOURNAL_UNAVAILABLE';
  findButton(h.$('dialogBody'), '保存手帐').click();
  await flush(8);
  assert.match(h.$('dialogBody').textContent, /不可用或已损坏/);

  // Over-100 edition warning disables creating new edition note.
  const bigAlbum = Array.from({length: 101}, (_, i) => makeTrack(`b${i}`, {assetId: `ast1_${String(i).padStart(8, '0')}`}));
  await h.runtime.features.openJournalDialog({mode: 'edition', editionKey: EDITION_1, tracks: bigAlbum, title: 'Box Set'});
  await flush(6);
  assert.match(h.$('dialogBody').textContent, /超过 100 首曲目上限/);
  assert.equal(h.$('journalBodyInput'), null);
});

test('journal-ui-restricted-readonly: readOnly, recovered, persistUIState=false, playerReadOnly, and corrupt DB emit zero write IPCs', async t => {
  const cases = [
    {label: 'readOnly', opts: {readOnly: true}},
    {label: 'recovered', opts: {recovered: true}},
    {label: 'persistUIState=false', opts: {persistUIState: false}},
    {label: 'playerReadOnly', opts: {playerReadOnly: true}}
  ];
  for (const c of cases) {
    const h = await bootRenderer(t, {
      ...c.opts,
      ipcOverrides: {
        'journal:list': () => ({items: [makeEntry('ro1', {body: 'Readonly snapshot'})], nextCursor: null, total: 1, available: true})
      }
    });
    // Track menu and album collection menu mark readonly.
    const track = makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1'});
    h.runtime.features.openTrackMenu(track, 0, null, null);
    await flush(4);
    assert.ok(findButton(h.$('stillContextMenu'), '听音手帐（只读）…'), c.label);
    h.runtime.app.closeContextMenu(false);

    await h.runtime.features.openJournalDialog({mode: 'track', track, title: 'Mvt 1'});
    await flush(8);
    assert.match(h.$('dialogBody').textContent, /Readonly snapshot/, c.label);
    assert.equal(h.$('journalBodyInput'), null, c.label);
    assert.equal(findButton(h.$('dialogBody'), '编辑'), undefined, c.label);
    assert.equal(findButton(h.$('dialogBody'), '删除'), undefined, c.label);
    // v1.7: read-only / recovery mode allows rescue export while strictly blocking writes & replay
    assert.ok(findButton(h.$('dialogBody'), '导出 Markdown'), c.label);
    assert.ok(findButton(h.$('dialogBody'), '导出 JSON'), c.label);

    // Direct tryInvoke write channels are intercepted with zero IPC emitted.
    for (const [ch, payload] of [
      ['journal:save', {targetKind: 'track', assetId: ASSET_1, body: 'blocked'}],
      ['journal:delete', {entryId: 'ro1', expectedRevision: 1}],
      ['journal:mark', {kind: 'playhead', trackId: 't1', generation: 1, playbackOccurrence: 'a'.repeat(64)}],
      ['journal:replay', {entryId: 'ro1', expectedRevision: 1, mode: 'current-track', preRollMs: 0, generation: 1, playbackOccurrence: 'a'.repeat(64)}]
    ]) {
      const res = await h.runtime.app.tryInvoke(ch, payload, {quiet: true});
      assert.equal(res.ok, false, `${c.label}:${ch}`);
      assert.equal(res.code, 'JOURNAL_READ_ONLY', `${c.label}:${ch}`);
    }
    assert.equal(h.ipcCalls.filter(([ch]) => ch === 'journal:save' || ch === 'journal:delete' || ch === 'journal:mark' || ch === 'journal:replay').length, 0, c.label);
  }

  // Corrupted database returned by backend stays read-only with alert.
  const hCorrupt = await bootRenderer(t, {
    ipcOverrides: {
      'journal:list': () => ({items: [], nextCursor: null, total: 0, available: false, corrupted: true, readOnly: true})
    }
  });
  await hCorrupt.runtime.features.openJournalDialog({mode: 'track', track: makeTrack('t1', {assetId: ASSET_1}), title: 'Mvt 1'});
  await flush(6);
  assert.match(hCorrupt.$('dialogBody').textContent, /已损坏/);
  assert.equal(hCorrupt.$('journalBodyInput'), null);
  assert.equal(findButton(hCorrupt.$('dialogBody'), '导出 Markdown'), undefined);
});

test('journal-ui-restricted-disabled: STILL_JOURNAL=0 hides all menus/commands and blocks list/write IPC; missing assetId hides target entries', async t => {
  const hOff = await bootRenderer(t, {journalEnabled: false});
  const track = makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1'});
  hOff.runtime.features.openTrackMenu(track, 0, null, null);
  await flush(4);
  assert.equal(findButton(hOff.$('stillContextMenu'), '听音手帐…'), undefined);
  assert.equal(findButton(hOff.$('stillContextMenu'), '听音手帐（只读）…'), undefined);
  hOff.runtime.app.closeContextMenu(false);

  hOff.runtime.features.openCollectionMenu({title: 'Night Session', tracks: [track], detail: {type: 'album', key: EDITION_1}});
  await flush(4);
  assert.equal(findButton(hOff.$('stillContextMenu'), '听音手帐…'), undefined);
  hOff.runtime.app.closeContextMenu(false);

  hOff.runtime.commandPalette.open();
  hOff.$('commandPaletteInput').value = '手帐';
  hOff.$('commandPaletteInput').dispatchEvent(new hOff.MiniEvent('input', {bubbles: true}));
  assert.equal(hOff.$('commandPaletteList').textContent.includes('手帐'), false);
  hOff.runtime.commandPalette.close(false);

  await hOff.runtime.features.openJournalDialog({mode: 'track', track, title: 'Mvt 1'});
  await flush(6);
  assert.match(hOff.$('dialogBody').textContent, /STILL_JOURNAL=0/);
  assert.equal(hOff.ipcCalls.filter(([ch]) => ch.startsWith('journal:')).length, 0);

  // Track without assetId hides journal entry in track menu & palette track/edition commands.
  const noAssetTrack = makeTrack('na1', {title: 'Legacy Track'});
  const hNoAsset = await bootRenderer(t, {tracks: [noAssetTrack], player: makePlayer(noAssetTrack)});
  hNoAsset.runtime.features.openTrackMenu(noAssetTrack, 0, null, null);
  await flush(4);
  assert.equal(findButton(hNoAsset.$('stillContextMenu'), '听音手帐…'), undefined);
  hNoAsset.runtime.app.closeContextMenu(false);
  hNoAsset.runtime.commandPalette.open();
  hNoAsset.$('commandPaletteInput').value = '手帐';
  hNoAsset.$('commandPaletteInput').dispatchEvent(new hNoAsset.MiniEvent('input', {bubbles: true}));
  const titles = hNoAsset.$('commandPaletteList').querySelectorAll('.cmd-item-title').map(n => n.textContent);
  assert.deepEqual(titles, ['查看未关联手帐档案']);
  hNoAsset.runtime.commandPalette.close(false);
});

test('journal-ui: command palette keeps default top 10 untouched, listening room menu opens journal, themes/portrait/budgets hold', async t => {
  const h = await bootRenderer(t, {theme: 'paper-light', innerWidth: 360, innerHeight: 640});

  // Default top 10 command palette items remain first, and v1.7 exposes all commands on empty query.
  h.runtime.commandPalette.open();
  const emptyItems = h.$('commandPaletteList').querySelectorAll('.cmd-item-title').map(n => n.textContent);
  assert.deepEqual(emptyItems.slice(0, 10), ['专辑', '曲目', '艺术家', '列表', '音频实验室', '成色筛查', '管理版本分组', '信号路径', '播放队列', '曲目规格']);
  assert.ok(emptyItems.length > 10, 'v1.7 empty query should show all commands without slicing at 10');

  // Searching '手帐' reveals all 3 commands.
  h.$('commandPaletteInput').value = '手帐';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  const jTitles = h.$('commandPaletteList').querySelectorAll('.cmd-item-title').map(n => n.textContent);
  assert.deepEqual(jTitles, ['打开当前曲目手帐', '打开当前唱片手帐', '查看未关联手帐档案']);
  h.runtime.commandPalette.close(false);

  // Listening room #waveSeek context menu exposes quiet journal entry.
  h.runtime.features.enterImmersive();
  await flush(6);
  h.$('waveSeek').dispatchEvent(new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 120, clientY: 500}));
  assert.equal(h.$('stillContextMenu').hidden, false);
  const roomEntry = findButton(h.$('stillContextMenu'), '听音手帐…');
  assert.ok(roomEntry);
  roomEntry.click();
  await flush(8);
  assert.equal(h.$('dialog').open, true);
  assert.match(h.$('dialogTitle').textContent, /听音手帐/);

  // Zero chrome additions and zero cover grid text.
  assert.equal(h.$('localNavigation').querySelectorAll('.nav-item').length, 4);
  const extraButtons = h.doc.querySelector('.player-extras').querySelectorAll('button').filter(b => !h.$('orderMenu').contains(b)).map(b => b.id);
  assert.deepEqual(extraButtons, ['signalPathPill', 'orderTrigger', 'footerQueueButton', 'volumeMute']);
  const caption = h.doc.querySelector('.tile-card .tile-caption');
  assert.ok(caption);
  assert.equal(/手帐/.test(caption.textContent), false);

  // Three themes (obsidian default :root, warm-studio, paper-light) expose the CSS vars reused by journal controls.
  assert.match(HTML_SOURCE, /data-theme="obsidian"/);
  assert.match(TOKENS_CSS, /:root\s*\{/);
  assert.match(TOKENS_CSS, /body\[data-theme="warm-studio"\]/);
  assert.match(TOKENS_CSS, /body\[data-theme="paper-light"\]:not\(\.listening\)/);
  assert.match(TOKENS_CSS, /--in:var\(--surface-input\)/);
  assert.match(TOKENS_CSS, /--ink:var\(--ink-primary\)/);
  assert.match(ROOM_CSS, /--i:var\(--ink\)/);
  assert.match(ROOM_CSS, /\.jrn-t\{[^}]*width:100%[^}]*min-height:88px[^}]*background:var\(--in\)[^}]*color:var\(--i\)/);
  assert.match(ROOM_CSS, /\.jrn-b\{white-space:pre-wrap;overflow-wrap:anywhere\}/);
  assert.match(ROOM_CSS, /\.jrn-a\{display:flex;flex-wrap:wrap;gap:6px\}/);
  assert.match(ROOM_CSS, /\.pre-dialog :is\(select,\.button\)\{min-height:44px;min-width:44px;max-width:100%\}/);

  // Hard budgets & line 818 lock.
  const appSource = fs.readFileSync(path.join(RENDERER_DIR, 'app.js'), 'utf8');
  assert.ok(appSource.split('\n').length < 3400, `app.js lines=${appSource.split('\n').length}`);
  const cssFiles = fs.readdirSync(RENDERER_DIR).filter(f => f.endsWith('.css')).sort();
  const totalCssBytes = cssFiles.reduce((sum, name) => sum + fs.statSync(path.join(RENDERER_DIR, name)).size, 0);
  assert.ok(totalCssBytes <= 92928, `CSS bytes=${totalCssBytes}`);
  assert.equal(ROOM_CSS.split(/\r?\n/)[817], '.lab-history-note.is-stale{color:var(--hifi-warn,var(--ar))}');
});
