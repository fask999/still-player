'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const TOKENS_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'tokens.css'), 'utf8');
const STYLES_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'styles.css'), 'utf8');
const ROOM_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
const DESKTOP_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'desktop-controls.css'), 'utf8');
const MEDIA_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'media-enhancements.css'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(SCRIPT_FILES.map(f => [f, fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8')]));
const libraryState = require(path.join(RENDERER_DIR, 'library-state.js'));

const STREAM_LIB = '11111111-1111-4111-8111-111111111111';
const STREAM_META = '22222222-2222-4222-8222-222222222222';
const ASSET_1 = 'ast1_11111111-1111-4111-8111-111111111111';
const ASSET_2 = 'ast1_22222222-2222-4222-8222-222222222222';
const ASSET_3 = 'ast1_33333333-3333-4333-8333-333333333333';
const ASSET_4 = 'ast1_44444444-4444-4444-8444-444444444444';
const EDM_1 = 'edm1_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EDM_2 = 'edm1_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function makeSnap(revision, libSeq, metaSeq, tracks, extra = {}) {
  return {
    revision,
    tracks,
    playlists: extra.playlists || [],
    folders: extra.folders || ['D:\\Music'],
    ...(Object.hasOwn(extra, 'roots') ? {roots: extra.roots} : {}),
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
    valid: true,
    supported: true,
    path: `D:\\Music\\${id}.flac`,
    subsong: 0,
    editionKey: 'ed1_' + 'a'.repeat(64),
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

async function bootRenderer(t, {tracks, libraryRevision = 1, playlists = [], roots = [], readOnly = false, localView = 'albums', player, ipcOverrides = {}, settingsOverrides = {}} = {}) {
  const {MiniEvent, MiniEventTarget, MiniElement, doc} = createDomEnv(HTML_SOURCE);
  const sampleTracks = tracks || [
    makeTrack('t1', {assetId: ASSET_1, title: 'Mvt 1', trackNumber: 1}),
    makeTrack('t2', {assetId: ASSET_2, title: 'Mvt 2', trackNumber: 2})
  ];
  const samplePlayer = player || {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
    position: 10, duration: 180, volume: 1, currentTrackId: sampleTracks[0]?.id || null, currentTrack: sampleTracks[0] || null,
    playbackOrders: [{id: 0, name: '顺序播放'}, {id: 1, name: '随机播放'}],
    playbackOrder: {id: 0, name: '顺序播放'},
    endLatch: {mode: 'off', state: 'idle', canArmTrack: true, canArmAlbum: true, error: null}
  };
  let liveSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView, showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true},
    library: {watchFolders: false, ...(settingsOverrides.library || {})}
  };
  const ipcCalls = [];
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: makeSnap(libraryRevision, 1, 1, sampleTracks, {playlists, roots, status: {readOnly}}),
      player: samplePlayer,
      settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dac', name: 'DAC'}}}},
      capabilities: {persistUIState: !readOnly, spectrum: true, exportDiagnostics: !readOnly},
      selectedSource: 'local'
    })],
    ['library:list', () => makeSnap(1, 1, 1, sampleTracks, {playlists, roots, status: {readOnly}})],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dac', name: 'DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dac', name: 'DAC', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, abxSupported: true, pcmProcessingSupported: true, precisionPolicySupported: true, precisionPolicy: 'preserve', pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}}})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'DAC'}})],
    ['app:restoreInfo', () => ({dataDir: 'D:\\STILL\\data'})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'empty', lines: []})],
    ['settings:update', p => {
      for (const [sec, vals] of Object.entries(p.patch || {})) liveSettings = {...liveSettings, [sec]: {...liveSettings[sec], ...vals}};
      return liveSettings;
    }],
    ['hifi:abxState', () => ({status: 'idle'})],
    ['hifi:cancelAnalysis', () => ({cancelled: true})]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const winEvents = new MiniEventTarget();
  const listeners = new Map();
  let uuidSeq = 1;
  const win = {
    document: doc, innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    Event: MiniEvent, CustomEvent: MiniEvent, Element: MiniElement, HTMLElement: MiniElement,
    AbortController,
    crypto: {randomUUID: () => `req-test-${uuidSeq++}`},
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

test('v14-state: visibleFields detect edition/work changes and install/ingestDelta validate & clone roots', async () => {
  const changes = [];
  let syncCalls = 0;
  let nextSnap = makeSnap(1, 1, 1, [makeTrack('t1', {assetId: ASSET_1})], {roots: [{rootRef: 'root1_a', label: 'Music'}]});
  const store = libraryState.createLibraryState({
    fetchSnapshot: async () => { syncCalls++; return nextSnap; },
    onChange: (_val, change) => changes.push(change)
  });

  // Initial state includes roots: []
  assert.deepEqual(store.snapshot().roots, []);

  // install() clones roots safely
  const inputRoots = [{rootRef: 'root1_a', label: 'Music'}];
  assert.equal(store.receive(makeSnap(1, 1, 1, [makeTrack('t1', {assetId: ASSET_1})], {roots: inputRoots})), true);
  inputRoots[0].label = 'Mutated';
  assert.deepEqual(store.snapshot().roots, [{rootRef: 'root1_a', label: 'Music'}]);
  assert.equal(changes.at(-1).rootsChanged, true);

  // Every new visibleField triggers structural:true on metadata-only delta
  let metaSeq = 1;
  const fieldUpdates = [
    {assetId: ASSET_2},
    {autoEditionKey: 'ed1_' + 'b'.repeat(64)},
    {editionKey: EDM_1},
    {editionShortLabel: 'JP First'},
    {editionOrphan: true},
    {work: 'Symphony No. 9'},
    {movementName: 'Allegro'},
    {movementNumber: 1},
    {movementTotal: 4},
    {workComposer: 'Beethoven'}
  ];
  for (const patch of fieldUpdates) {
    const ok = store.receive({
      kind: 'library-delta',
      eventId: `metadata:${STREAM_META}:${++metaSeq}`,
      baseRevision: 1,
      revision: 1,
      tracks: [{...store.getTrack('t1'), ...patch}],
      removedTrackIds: []
    });
    assert.equal(ok, true, `field patch failed: ${JSON.stringify(patch)}`);
    assert.equal(changes.at(-1).structural, true, `expected structural:true for ${Object.keys(patch).join(',')}`);
    assert.equal(changes.at(-1).rootsChanged, false);
  }

  // B Round 2: sameRevision delta containing roots must trigger requestSync and return false
  nextSnap = makeSnap(1, 1, metaSeq + 1, [store.getTrack('t1')], {roots: [{rootRef: 'root1_a', label: 'Music'}]});
  const sameRevRoots = store.receive({
    kind: 'library-delta',
    eventId: `metadata:${STREAM_META}:${++metaSeq}`,
    baseRevision: 1,
    revision: 1,
    tracks: [],
    removedTrackIds: [],
    roots: [{rootRef: 'root1_x', label: 'Bad'}]
  });
  assert.equal(sameRevRoots, false);
  await store.whenSettled();
  assert.equal(syncCalls, 1);

  // Invalid roots (non-array or blank rootRef/label) trigger requestSync and return false
  for (const badRoots of [{rootRef: 'r', label: 'x'}, 'bad', [{rootRef: '', label: 'Music'}], [{rootRef: 'root1_b', label: '   '}], [null]]) {
    const prevSync = syncCalls;
    nextSnap = makeSnap(1, 1, metaSeq + 1, [store.getTrack('t1')], {roots: [{rootRef: 'root1_a', label: 'Music'}]});
    const res = store.receive({
      kind: 'library-delta',
      eventId: `library:${STREAM_LIB}:2`,
      baseRevision: 1,
      revision: 2,
      tracks: [],
      removedTrackIds: [],
      roots: badRoots
    });
    assert.equal(res, false, `expected invalid roots rejected: ${JSON.stringify(badRoots)}`);
    await store.whenSettled();
    assert.equal(syncCalls, prevSync + 1);
  }

  // Valid roots delta clones roots and emits rootsChanged:true
  const deltaRoots = [{rootRef: 'root1_b', label: 'Archive'}];
  const okRoots = store.receive({
    kind: 'library-delta',
    eventId: `library:${STREAM_LIB}:2`,
    baseRevision: 1,
    revision: 2,
    tracks: [],
    removedTrackIds: [],
    roots: deltaRoots
  });
  assert.equal(okRoots, true);
  deltaRoots[0].label = 'Tampered';
  assert.deepEqual(store.snapshot().roots, [{rootRef: 'root1_b', label: 'Archive'}]);
  assert.equal(changes.at(-1).rootsChanged, true);
});

test('v14-app: write gate covers 3 new channels, editionOrphan excluded from albums, lab localView falls back, import menu uses roots only', async t => {
  const orphanTrack = makeTrack('orphan-1', {assetId: ASSET_1, album: 'Ghost Album', editionKey: EDM_1, editionOrphan: true});
  const liveTrack = makeTrack('live-1', {assetId: ASSET_2, album: 'Real Album', editionKey: 'ed1_' + 'b'.repeat(64)});
  const ro = await bootRenderer(t, {
    tracks: [orphanTrack, liveTrack],
    roots: [{rootRef: 'root1_abc', label: 'Master Library'}],
    readOnly: true,
    localView: 'lab'
  });

  // Old localView:'lab' silently falls back to 'albums'
  assert.equal(ro.runtime.app.state.view, 'albums');
  assert.equal(ro.ipcCalls.some(([ch]) => ch === 'settings:update'), false);

  // Orphan excluded from visible album grid and album detail
  assert.equal(ro.$('viewContent').querySelectorAll('.tile-card').length, 1);
  assert.doesNotMatch(ro.$('viewContent').textContent, /Ghost Album/);
  assert.match(ro.$('viewContent').textContent, /Real Album/);
  ro.runtime.app.openDetail({type: 'album', key: EDM_1, title: 'Ghost Album', subtitle: 'Artist A'});
  assert.equal(ro.$('viewContent').querySelectorAll('.track-row').length, 0);

  // Read-only intercepts all 3 new write channels before hitting window.still.invoke
  ro.ipcCalls.length = 0;
  for (const ch of ['edition:updateOverride', 'library:relocatePreview', 'library:relocateApply']) {
    const res = await ro.runtime.app.tryInvoke(ch, {}, {quiet: true});
    assert.equal(res.ok, false);
    assert.equal(res.code, 'LIBRARY_READ_ONLY');
  }
  assert.equal(ro.ipcCalls.length, 0);

  // Read-only disables #topImportButton so the context menu stays closed
  assert.equal(ro.$('topImportButton').disabled, true);
  ro.$('topImportButton').click();
  assert.equal(ro.$('stillContextMenu').hidden, true);
  assert.equal(ro.$('stillContextMenu').classList.contains('open'), false);
  const relItemRo = findButton(ro.$('stillContextMenu'), '迁移曲库目录…');
  assert.ok(!relItemRo);

  // Writable mode enables #topImportButton, shows relocate menu item, displays sanitized label, and sends rootRef only
  const rw = await bootRenderer(t, {
    tracks: [liveTrack],
    roots: [{rootRef: 'root1_abc', label: 'Master Library'}],
    readOnly: false,
    ipcOverrides: {
      'library:relocatePreview': p => {
        if (p.action === 'cancel') return {cancelled: true};
        if (p.action === 'start') return {
          token: 'tok-rel-app', expiresAt: '2026-12-22T02:00:00Z', revision: 1,
          items: [], nextCursor: null
        };
        return null;
      }
    }
  });
  assert.equal(rw.$('topImportButton').disabled, false);
  rw.$('topImportButton').click();
  assert.equal(rw.$('stillContextMenu').hidden, false);
  const relItemRw = findButton(rw.$('stillContextMenu'), '迁移曲库目录…');
  assert.ok(relItemRw);
  assert.equal(relItemRw.disabled, false);
  relItemRw.click();
  await flush(8);
  assert.equal(rw.$('dialog').open, true);
  assert.equal(rw.$('dialogTitle').textContent, '迁移曲库目录');
  const rootSelect = rw.$('relocateRootSelect');
  assert.ok(rootSelect);
  assert.equal(rootSelect.value, 'root1_abc');
  assert.equal(rootSelect.options.length, 1);
  assert.equal(rootSelect.options[0].textContent, 'Master Library');
  assert.match(rw.$('dialogBody').textContent, /Master Library/);
  findButton(rw.$('dialogBody'), '选择新目录并扫描').click();
  await flush(12);
  const startCall = rw.ipcCalls.filter(([ch, p]) => ch === 'library:relocatePreview' && p.action === 'start').at(-1);
  assert.ok(startCall);
  assert.deepEqual(Object.keys(startCall[1]).sort(), ['action', 'expectedRevision', 'requestId', 'rootRef']);
  assert.equal(startCall[1].action, 'start');
  assert.equal(startCall[1].rootRef, 'root1_abc');
  assert.equal(startCall[1].expectedRevision, 1);
  assert.equal(typeof startCall[1].requestId, 'string');
  assert.equal(Object.hasOwn(startCall[1], 'path'), false);
  rw.runtime.app.closeDialog();
  await flush(8);
});

test('v14-hifi: audio settings fallback replaces footerAudioOutput and album historyOnly slot guards stale selection', async t => {
  let resolveTrack1, resolveAlbum1, resolveAlbum2;
  const t1 = makeTrack('t1', {assetId: ASSET_1, title: 'First'});
  const t2 = makeTrack('t2', {assetId: ASSET_2, title: 'Second'});
  const h = await bootRenderer(t, {
    tracks: [t1, t2],
    ipcOverrides: {
      'audio:outputs': () => ({outputs: [], selected: null, abxSupported: false, hifiAnalysisSupported: true}),
      'hifi:analyze': p => p.historyOnly
        ? (p.source.id === 't1'
          ? new Promise(r => { resolveTrack1 = r; })
          : {integratedLufs: -12.3, truePeakDbtp: -0.5, fromPersistedCache: true, measuredAt: '2026-12-20T08:00:00Z', stale: false})
        : null,
      'hifi:album': p => p.historyOnly
        ? (p.trackId === 't1'
          ? new Promise(r => { resolveAlbum1 = r; })
          : new Promise(r => { resolveAlbum2 = r; }))
        : null
    }
  });

  h.runtime.app.setView('lab');
  await flush(6);
  // Switch selected track from t1 to t2 BEFORE t1 history resolves
  const select = h.$('hifiLabView').querySelector('select');
  select.value = 't2';
  select.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  await flush(6);

  // Resolve stale t1 responses AFTER switching to t2 -> must be ignored!
  resolveTrack1({integratedLufs: -30.0, truePeakDbtp: -9.0, fromPersistedCache: true, stale: true});
  resolveAlbum1({integratedLufs: -31.0, truePeakDbtp: -8.0, fromPersistedCache: true, stale: true});
  await flush(8);
  assert.doesNotMatch(h.$('hifiLabView').textContent, /-30\.00|-31\.00/);

  // Resolve current t2 album history -> renders in separate [data-history-slot="album"]
  resolveAlbum2({integratedLufs: -14.8, truePeakDbtp: -1.2, fromPersistedCache: true, measuredAt: '2026-12-21T08:00:00Z', stale: true});
  await flush(8);
  const trackSlot = h.$('hifiLabView').querySelector('[data-history-slot="track"]');
  const albumSlot = h.$('hifiLabView').querySelector('[data-history-slot="album"]');
  assert.ok(trackSlot && albumSlot);
  assert.match(trackSlot.textContent, /单曲历史测量.*-12\.30 LUFS/);
  assert.match(albumSlot.textContent, /专辑历史测量.*文件已变更，建议重测.*-14\.80 LUFS/);
  // Never triggered any non-historyOnly decode
  assert.equal(h.ipcCalls.filter(([ch, p]) => ['hifi:analyze', 'hifi:album'].includes(ch) && p.historyOnly !== true).length, 0);

  // Broken #footerAudioOutput replaced with showAudioSettings('audio')
  h.$('hifiLabView').querySelectorAll('.lab-tab')[2].click();
  await flush(6);
  const settingsBtn = findButton(h.$('hifiLabView'), '音频设置');
  assert.ok(settingsBtn);
  settingsBtn.click();
  await flush(12);
  assert.equal(h.$('dialog').open, true);
  assert.equal(h.$('dialogTitle').textContent, '音频与设置');
  assert.equal(h.$('settings-tab-audio').getAttribute('aria-selected'), 'true');
});

test('v14-hifi: same selection reloads on split, merge, rename, revision and restore-auto, with scoped listeners', async t => {
  const one = makeTrack('one', {assetId: ASSET_1});
  const two = makeTrack('two', {assetId: ASSET_2});
  let albums = 0, singles = 0;
  const h = await bootRenderer(t, {
    tracks: [one, two],
    ipcOverrides: {
      'hifi:analyze': () => ({integratedLufs: -20 - ++singles}),
      'hifi:album': () => ({integratedLufs: -10 - ++albums})
    }
  });
  const {app, hifiLab} = h.runtime;
  const view = h.$('hifiLabView');
  const callbacks = h.listeners.get('library');
  const baseline = callbacks.size;
  const push = async snapshot => {
    // Exercise the case where the lab hears the event before the app store.
    for (const callback of [...callbacks].reverse()) callback(snapshot);
    await flush();
  };
  const check = n => {
    assert.equal(view.querySelector('select').value, one.id);
    assert.equal(albums, n);
    assert.equal(view.querySelector('[data-history-slot="album"] .lab-meter-val').textContent, `-${10 + n}.00 LUFS`);
  };
  app.setView('lab');
  await flush();
  hifiLab.mount();
  await flush();
  assert.equal(callbacks.size, baseline + 1);
  check(1);

  // Only the other member moves. Neither revision nor the selected edition key changes.
  await push({kind: 'library-delta', eventId: `library:${STREAM_LIB}:2`, baseRevision: 1, revision: 1,
    tracks: [{...two, editionKey: EDM_2}], removedTrackIds: []});
  check(2);
  await push(makeSnap(1, 3, 1, [one, two]));
  check(3);
  const manual = {...one, editionKey: EDM_1, editionShortLabel: '初版'};
  await push(makeSnap(2, 4, 1, [manual, two]));
  check(4);
  const renamed = {...manual, editionShortLabel: '修订版'};
  await push(makeSnap(2, 5, 1, [renamed, two]));
  check(5);
  const beforeRevision = singles;
  await push(makeSnap(3, 6, 1, [renamed, two]));
  check(6);
  assert.equal(singles, beforeRevision + 1);
  assert.equal(view.querySelector('[data-history-slot="track"] .lab-meter-val').textContent, `-${20 + singles}.00 LUFS`);

  app.setView('albums');
  assert.equal(callbacks.size, baseline);
  await push(makeSnap(4, 7, 1, [one, two]));
  assert.equal(albums, 6);
  app.setView('lab');
  assert.equal(view.querySelector('[data-history-slot="album"]'), null);
  await flush();
  check(7);
  assert.equal(callbacks.size, baseline + 1);
  assert.ok(h.ipcCalls.filter(([ch]) => ['hifi:album', 'hifi:analyze'].includes(ch)).every(([, p]) => p.historyOnly === true));
  hifiLab.dispose();
  assert.equal(callbacks.size, baseline);
});

test('v14-hifi: late history replies cannot replace a new edition or render after a silent library change', async t => {
  const one = makeTrack('one', {assetId: ASSET_1});
  const two = makeTrack('two', {assetId: ASSET_2});
  const pending = [];
  const h = await bootRenderer(t, {
    tracks: [one, two], libraryRevision: null,
    ipcOverrides: {
      'hifi:album': p => p.historyOnly ? new Promise(resolve => pending.push(resolve)) : null,
      'hifi:analyze': () => ({integratedLufs: -22})
    }
  });
  const {app} = h.runtime;
  const view = h.$('hifiLabView');
  app.setView('lab');
  await flush();
  const split = [one, {...two, editionOrphan: true}];
  for (const callback of h.listeners.get('library')) callback(makeSnap(null, 2, 1, split));
  await flush();
  assert.equal(pending.length, 2);
  pending[1]({integratedLufs: -12});
  await flush();
  pending[0]({integratedLufs: -32});
  await flush();
  assert.match(view.textContent, /-12\.00 LUFS/);
  assert.doesNotMatch(view.textContent, /-32\.00 LUFS/);

  // Apply without broadcasting. A normal tab render must notice the new asset.
  const replacement = {...one, assetId: ASSET_3};
  const trackCalls = () => h.ipcCalls.filter(([ch, p]) => ch === 'hifi:analyze' && p.historyOnly).length;
  const before = trackCalls();
  app.applyLibrary(makeSnap(null, 3, 1, [replacement, split[1]]));
  view.querySelector('.lab-tab').click();
  assert.equal(view.querySelector('[data-history-slot="album"]'), null);
  await flush();
  assert.equal(trackCalls(), before + 1);
  assert.equal(pending.length, 3);
  app.applyLibrary(makeSnap(null, 4, 1, [replacement, two]));
  pending[2]({integratedLufs: -39});
  await flush();
  assert.doesNotMatch(view.textContent, /-39\.00 LUFS/);
  assert.equal(pending.length, 3, 'a stale reply must not trigger a render');
  view.querySelector('.lab-tab').click();
  assert.equal(pending.length, 4);
  pending[3]({integratedLufs: -16});
  await flush();
  assert.match(view.textContent, /-16\.00 LUFS/);
});

for (const value of [null, 0]) {
  test(`v14-hifi: album history and live meters distinguish ${value} from missing or zero measurements`, async t => {
    const row = {
      integratedLufs: value, truePeakDbtp: value, samplePeakDbfs: value, crestFactorDb: value,
      tracks: [
        {title: 'Missing', integratedLufs: null, truePeakDbtp: null},
        {title: 'Zero', integratedLufs: 0, truePeakDbtp: 0},
        {title: 'Invalid', integratedLufs: '  ', truePeakDbtp: false}
      ]
    };
    const h = await bootRenderer(t, {ipcOverrides: {'hifi:album': () => row}});
    h.runtime.app.setView('lab');
    await flush();
    const view = h.$('hifiLabView');
    function checkMeters(slot, history) {
      assert.ok(slot);
      const labels = ['LUFS', 'True Peak', 'Sample Peak', 'Crest'];
      const count = history && value === null ? 2 : 4;
      assert.deepEqual(slot.querySelectorAll('.lab-meter-label').map(el => el.textContent), labels.slice(0, count));
      const values = slot.querySelectorAll('.lab-meter-val');
      if (value === null) {
        assert.deepEqual(values.map(el => el.textContent), Array(count).fill('未知'));
        assert.ok(values.every(el => el.className === 'lab-meter-val'));
        assert.equal(slot.querySelectorAll('.lab-meter-bar').length, 0);
      } else {
        assert.deepEqual(values.map(el => el.textContent), ['0.00 LUFS', '0.00 dBTP', '0.00 dBFS', '0.00 dB']);
        assert.ok(values.every(el => el.classList.contains('is-warn')));
        assert.equal(slot.querySelectorAll('.lab-meter-bar').length, 4);
      }
      assert.deepEqual(slot.querySelectorAll('dd').map(el => el.textContent), ['未知 · 未知', '0.00 LUFS · 0.00 dBTP', '未知 · 未知']);
    }
    checkMeters(view.querySelector('[data-history-slot="album"]'), true);
    findButton(view, '测专辑').click();
    await flush();
    checkMeters(view.querySelector('.lab-active-result'), false);
  });
}

test('v14-order: syncOrderLatchMenu rebuilds clean tooltip/aria-label/is-active with zero suffix accumulation', async t => {
  const h = await bootRenderer(t, {
    player: {
      available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
      position: 5, duration: 180, volume: 1, currentTrackId: 't1', currentTrack: makeTrack('t1'),
      playbackOrders: [{id: 0, name: '顺序播放'}, {id: 1, name: '随机播放'}],
      playbackOrder: {id: 0, name: '顺序播放'},
      endLatch: {mode: 'track', state: 'armed', canArmTrack: true, canArmAlbum: true, error: null}
    }
  });
  const trigger = h.$('orderTrigger');
  const menu = h.$('orderMenu');
  assert.equal(trigger.dataset.tooltip, '播放顺序：顺序播放 · 播完这首');
  assert.equal(trigger.getAttribute('aria-label'), '播放顺序：顺序播放 · 播完这首');
  assert.equal(trigger.classList.contains('is-active'), true);

  // Standalone repeated calls must never accumulate suffixes
  h.runtime.features.syncOrderLatchMenu(menu, trigger);
  h.runtime.features.syncOrderLatchMenu(menu, trigger);
  assert.equal(trigger.dataset.tooltip, '播放顺序：顺序播放 · 播完这首');

  // Switch track -> album directly via standalone call
  h.runtime.app.updatePlayer({...h.runtime.app.state.player, revision: 2, endLatch: {mode: 'album', state: 'armed', canArmTrack: true, canArmAlbum: true, error: null}});
  assert.equal(trigger.dataset.tooltip, '播放顺序：顺序播放 · 播完这张');
  assert.equal(trigger.getAttribute('aria-label'), '播放顺序：顺序播放 · 播完这张');

  // Disarm on non-active order -> removes latch suffix and is-active
  h.runtime.app.updatePlayer({...h.runtime.app.state.player, revision: 3, endLatch: {mode: 'off', state: 'idle', canArmTrack: true, canArmAlbum: true, error: null}});
  assert.equal(trigger.dataset.tooltip, '播放顺序：顺序播放');
  assert.equal(trigger.getAttribute('aria-label'), '播放顺序：顺序播放');
  assert.equal(trigger.classList.contains('is-active'), false);

  // Disarm on active shuffle order -> restores shuffle tooltip and preserves is-active
  h.runtime.app.updatePlayer({
    ...h.runtime.app.state.player, revision: 4,
    playbackOrder: {id: 1, name: '随机播放'},
    endLatch: {mode: 'off', state: 'idle', canArmTrack: true, canArmAlbum: true, error: null}
  });
  assert.equal(trigger.dataset.tooltip, '播放顺序：随机播放');
  assert.equal(trigger.classList.contains('is-active'), true);
});

test('v14-edition: .detail-edition shows short label, 4 override actions send exact fields, handles delta/invalidated/ERR_STILL_REVISION', async t => {
  const t1 = makeTrack('t1', {assetId: ASSET_1, editionShortLabel: '日版首版', editionDisplay: {label: 'ECM', country: 'DE', catalogNumber: 'ECM 1064'}});
  let updateReply = null;
  let listRev = 1;
  const h = await bootRenderer(t, {
    tracks: [t1],
    ipcOverrides: {
      'edition:listOverrides': p => p.cursor
        ? {revision: listRev, items: [{editionId: EDM_2, shortLabel: '欧版二版', memberCount: 2, orphanCount: 1}], nextCursor: null}
        : {revision: listRev, items: [{editionId: EDM_1, shortLabel: '日版首版', memberCount: 1, orphanCount: 0}], nextCursor: 'cur-2'},
      'edition:updateOverride': () => updateReply
    }
  });

  h.runtime.app.openDetail({type: 'album', key: t1.editionKey, title: 'Album 1', subtitle: 'Artist A'});
  assert.equal(h.$('viewContent').querySelector('.detail-edition').textContent, '日版首版 · ECM · DE · ECM 1064');

  // Open edition manager dialog with selected track
  const openPromise = h.runtime.features.openEditionManagerDialog({tracks: [t1], title: 'Album 1'});
  await flush(12);
  await openPromise;
  assert.equal(h.$('dialog').open, true);

  // Load page 2
  findButton(h.$('dialogBody'), '加载更多').click();
  await flush(12);
  assert.match(h.$('dialogBody').textContent, /欧版二版.*失联 1 首/);

  // 1) split with shortLabel returning library-delta with top-level editionId
  updateReply = {
    kind: 'library-delta', editionId: EDM_2,
    eventId: `library:${STREAM_LIB}:2`, baseRevision: 1, revision: 2,
    tracks: [{...t1, editionKey: EDM_2, editionShortLabel: '拆出版本'}], removedTrackIds: []
  };
  listRev = 2;
  const inputs = h.$('dialogBody').querySelectorAll('input');
  inputs[0].value = '拆出版本';
  findButton(h.$('dialogBody'), '拆分为新版本').click();
  await flush(14);
  const splitCall = h.ipcCalls.find(([ch, p]) => ch === 'edition:updateOverride' && p.action === 'split');
  assert.deepEqual(splitCall[1], {action: 'split', expectedRevision: 1, assetIds: [ASSET_1], shortLabel: '拆出版本'});
  assert.equal(h.runtime.app.getTrack('t1').editionShortLabel, '拆出版本');

  // 2) merge returning invalidated:true -> refreshes via library:list
  const listsBefore = h.ipcCalls.filter(([ch]) => ch === 'library:list').length;
  updateReply = {invalidated: true, revision: 3};
  listRev = 3;
  findButton(h.$('dialogBody'), '合并到所选版本').click();
  await flush(14);
  const mergeCall = h.ipcCalls.find(([ch, p]) => ch === 'edition:updateOverride' && p.action === 'merge');
  assert.deepEqual(mergeCall[1], {action: 'merge', expectedRevision: 2, assetIds: [ASSET_1], editionId: EDM_1});
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:list').length, listsBefore + 1);

  // 3) rename clears/updates shortLabel
  updateReply = {invalidated: true, revision: 4};
  listRev = 4;
  const renameInput = h.$('dialogBody').querySelector('.edition-item input');
  renameInput.value = '新名称';
  findButton(h.$('dialogBody').querySelector('.edition-item'), '重命名').click();
  await flush(14);
  const renameCall = h.ipcCalls.find(([ch, p]) => ch === 'edition:updateOverride' && p.action === 'rename');
  assert.deepEqual(renameCall[1], {action: 'rename', expectedRevision: 3, editionId: EDM_1, shortLabel: '新名称'});

  // 4) restore-auto handles ERR_STILL_REVISION cleanly
  updateReply = null;
  h.runtime.app.closeDialog();
  const h2 = await bootRenderer(t, {
    tracks: [t1],
    ipcOverrides: {
      'edition:listOverrides': () => ({revision: 1, items: [], nextCursor: null}),
      'edition:updateOverride': () => { throw Object.assign(new Error('changed'), {code: 'ERR_STILL_REVISION'}); }
    }
  });
  await h2.runtime.features.openEditionManagerDialog({tracks: [t1]});
  await flush(10);
  findButton(h2.$('dialogBody'), '恢复自动归类').click();
  await flush(14);
  const restoreCall = h2.ipcCalls.find(([ch, p]) => ch === 'edition:updateOverride' && p.action === 'restore-auto');
  assert.deepEqual(restoreCall[1], {action: 'restore-auto', expectedRevision: 1, assetIds: [ASSET_1]});
  assert.equal(h2.ipcCalls.filter(([ch]) => ch === 'library:list').length, 1);
  assert.match(h2.$('dialogAlert').textContent, /已刷新/);
});

test('v14-watch: settings fetches library:watchStatus only on open and after watchFolders toggle update', async t => {
  let watchEnabled = false;
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'library:watchStatus': p => ({
        enabled: watchEnabled, revision: 1, sequence: watchEnabled ? 2 : 1,
        items: p.cursor
          ? [{rootRef: 'root1_2', label: 'Archive', generation: 1, state: 'unavailable'}]
          : [{rootRef: 'root1_1', label: 'Studio', generation: 1, state: watchEnabled ? 'scanning' : 'disabled'}],
        nextCursor: p.cursor ? null : 'w-cur-2'
      }),
      'settings:update': p => {
        if (p.patch?.library?.watchFolders !== undefined) watchEnabled = p.patch.library.watchFolders;
        return {appearance: {theme: 'obsidian', accentMode: 'none', localView: 'albums'}, lyrics: {}, library: {watchFolders: watchEnabled}};
      }
    }
  });
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:watchStatus').length, 0);

  await h.runtime.features.showAudioSettings('general');
  await flush(12);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:watchStatus').length, 1);
  assert.match(h.$('dialogBody').textContent, /Studio.*已关闭/);

  // Toggle watchFolders on -> settings:update then refresh watchStatus
  const watchToggle = h.$('dialogBody').querySelector('.watch-settings input');
  watchToggle.checked = true;
  watchToggle.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  await flush(14);
  assert.equal(h.ipcCalls.filter(([ch, p]) => ch === 'settings:update' && p.patch?.library?.watchFolders === true).length, 1);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:watchStatus').length, 2);
  assert.match(h.$('dialogBody').textContent, /Studio.*扫描中/);

  // Load next page
  findButton(h.$('dialogBody').querySelector('.watch-list'), '加载更多').click();
  await flush(12);
  assert.match(h.$('dialogBody').textContent, /Archive.*不可用/);
});

test('v14-relocate: manual defaults unchecked, cancel sends requestId, apply never feeds applyLibrary and tracks moved assetId', async t => {
  const movedTrackOld = makeTrack('old-t1', {assetId: ASSET_1});
  const movedTrackNew = makeTrack('new-t1', {assetId: ASSET_1, path: 'E:\\Moved\\old-t1.flac'});
  let relocated = false;
  let cancelMode = false;
  const h = await bootRenderer(t, {
    tracks: [movedTrackOld],
    roots: [{rootRef: 'root1_src', label: 'Primary Library'}],
    ipcOverrides: {
      'library:list': () => makeSnap(relocated ? 2 : 1, relocated ? 2 : 1, 1, [relocated ? movedTrackNew : movedTrackOld], {roots: [{rootRef: 'root1_src', label: 'Primary Library'}]}),
      'library:relocatePreview': p => {
        if (p.action === 'cancel') return {cancelled: true};
        if (cancelMode) return {cancelled: true};
        if (p.action === 'start') return {
          token: 'tok-rel-1', expiresAt: '2026-12-22T02:00:00Z', revision: 1,
          items: [
            {candidateId: 'cand-v1', oldLabel: 'a.flac', newLabel: 'a.flac', proofLevel: 'verified', assetId: ASSET_1, trackId: 'old-t1'},
            {candidateId: 'cand-m1', oldLabel: 'b.flac', newLabel: 'b.flac', proofLevel: 'manual', assetId: ASSET_2, trackId: 'old-t2'}
          ],
          nextCursor: null
        };
        return null;
      },
      'library:relocateApply': () => {
        relocated = true;
        return {revision: 2, moved: 1, unresolved: 1, bookmarkPending: true};
      }
    }
  });

  // 1) Cancelled OS dialog silently resets without error alert
  cancelMode = true;
  h.runtime.features.openRelocateDialog();
  await flush(8);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(12);
  assert.equal(h.$('dialogAlert').hidden, true);
  assert.ok(findButton(h.$('dialogBody'), '选择新目录并扫描'));

  // 2) Start preview -> verified checked, manual unchecked with explicit warning
  cancelMode = false;
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(12);
  const startCall = h.ipcCalls.filter(([ch, p]) => ch === 'library:relocatePreview' && p.action === 'start').at(-1);
  assert.equal(startCall[1].rootRef, 'root1_src');
  assert.equal(Object.hasOwn(startCall[1], 'path'), false);

  const checks = h.$('dialogBody').querySelectorAll('input');
  assert.equal(checks.length, 2);
  assert.equal(checks[0].checked, true);
  assert.equal(checks[1].checked, false);
  assert.match(h.$('dialogBody').textContent, /人工匹配缺少完整内容证明，不继承续听书签与响度历史/);

  // 3) Submit without checking manual -> only verified candidate submitted; receipt NOT fed to applyLibrary
  const prevListCount = h.ipcCalls.filter(([ch]) => ch === 'library:list').length;
  findButton(h.$('dialogBody'), '确认迁移').click();
  await flush(16);
  const submitCall = h.ipcCalls.find(([ch]) => ch === 'library:relocateApply');
  assert.deepEqual(submitCall[1], {token: 'tok-rel-1', expectedRevision: 1, choices: [{candidateId: 'cand-v1'}]});
  // Store refreshed via library:list, NOT corrupted by {moved, unresolved, bookmarkPending}
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:list').length, prevListCount + 1);
  assert.equal(h.runtime.app.state.library.moved, undefined);
  assert.equal(h.runtime.app.state.library.bookmarkPending, undefined);
  assert.equal(h.runtime.app.tracks()[0].id, 'new-t1');
  assert.equal(h.runtime.app.tracks()[0].assetId, ASSET_1);
  assert.match(h.$('dialogBody').textContent, /已迁移 1 首，未解决 1 首/);
  assert.match(h.$('dialogBody').textContent, /书签迁移/);

  // 4) Closing dialog while preview active triggers action:'cancel' with requestId
  h.runtime.features.openRelocateDialog();
  await flush(6);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(10);
  h.runtime.app.closeDialog();
  await flush(8);
  assert.equal(h.ipcCalls.some(([ch, p]) => ch === 'library:relocatePreview' && p.action === 'cancel' && typeof p.requestId === 'string'), true);
});

test('v14-work: Work headers group contiguous edition+work+composer runs with presentation role and zero row/index/queue pollution', async t => {
  const ed = 'ed1_' + 'c'.repeat(64);
  const tracks = [
    makeTrack('w1', {assetId: ASSET_1, trackNumber: 1, editionKey: ed, work: 'Sonata No. 1', workComposer: 'Beethoven', movementTotal: 2}),
    makeTrack('w2', {assetId: ASSET_2, trackNumber: 2, editionKey: ed, work: 'Sonata No. 1', workComposer: 'Beethoven', movementTotal: 2}),
    makeTrack('w3', {assetId: ASSET_3, trackNumber: 3, editionKey: ed, work: 'Sonata No. 1', workComposer: null}),
    makeTrack('w4', {assetId: ASSET_4, trackNumber: 4, editionKey: ed, work: null, workComposer: null}),
    makeTrack('w5', {assetId: 'ast1_55555555-5555-4555-8555-555555555555', trackNumber: 5, editionKey: ed, work: 'Sonata No. 1', workComposer: 'Beethoven'})
  ];
  const h = await bootRenderer(t, {tracks});
  h.runtime.app.openDetail({type: 'album', key: ed, title: 'Beethoven', subtitle: 'Pianist'});
  await flush(10);

  const detailTracks = h.$('viewContent').querySelector('.detail-tracks');
  const headers = detailTracks.querySelectorAll('.work-divider');
  assert.equal(headers.length, 3, 'Expected 3 segmented Work headers (composer mismatch & missing work split runs)');
  assert.match(headers[0].textContent, /Sonata No\. 1.*Beethoven.*2 乐章/);
  assert.doesNotMatch(headers[1].textContent, /Beethoven/);
  assert.equal(headers[2].textContent.includes('Sonata No. 1'), true);

  for (const hdr of headers) {
    assert.equal(hdr.getAttribute('role'), 'presentation');
    assert.equal(hdr.classList.contains('track-row'), false);
    assert.equal(hdr.hasAttribute('data-track-index'), false);
    assert.equal(hdr.hasAttribute('draggable'), false);
    assert.equal(hdr.querySelectorAll('button, a, input, [tabindex]').length, 0);
  }

  // Track rows keep exact indices 0..4 and playing track 5 (index 4) sends only trackIds [w1..w5]
  const rows = detailTracks.querySelectorAll('.track-row');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map(r => r.dataset.trackIndex), ['0', '1', '2', '3', '4']);
  h.ipcCalls.length = 0;
  rows[4].querySelector('.track-play').click();
  await flush(10);
  const playCall = h.ipcCalls.find(([ch]) => ch === 'player:play');
  assert.deepEqual(playCall[1].trackIds, ['w1', 'w2', 'w3', 'w4', 'w5']);
  assert.equal(playCall[1].startIndex, 4);
});

test('v14-palette: album results exclude orphans and use the grid title and edition hint for live members', async t => {
  const ghost = makeTrack('ghost', {album: 'Ghost Record', artist: 'Ghost Artist', editionKey: EDM_1, editionOrphan: true});
  const mixed = makeTrack('live', {album: 'Mixed Record', albumArtist: 'Quartet', editionShortLabel: 'Original'});
  const manual = makeTrack('manual', {album: '', editionKey: EDM_2, editionShortLabel: '手动命名版', artist: 'Soloist',
    editionDisplay: {label: 'ECM', country: 'DE', catalogNumber: 'ECM 1064'}});
  const h = await bootRenderer(t, {tracks: [
    ghost, {...ghost, id: 'ghost2'}, {...mixed, id: 'lost', editionOrphan: true, albumArtist: 'Lost Artist'}, mixed, manual
  ]});
  const {app, commandPalette} = h.runtime;
  const gridTitles = h.$('viewContent').querySelectorAll('.tile-title').map(el => el.textContent);
  assert.ok(gridTitles.includes(manual.editionShortLabel));
  function search(query) {
    commandPalette.open();
    const input = h.$('commandPaletteInput');
    input.value = query;
    input.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
    return h.$('commandPaletteList').querySelectorAll('.cmd-item');
  }
  const title = item => item.querySelector('.cmd-item-title').textContent;
  const ghosts = search('Ghost');
  assert.ok(ghosts.some(item => title(item) === ghost.title));
  assert.ok(ghosts.some(item => title(item) === ghost.artist));
  assert.ok(!ghosts.some(item => title(item) === ghost.album));

  const live = search(mixed.album).filter(item => title(item) === mixed.album);
  assert.equal(live.length, 1);
  assert.equal(live[0].querySelector('.cmd-item-sub').textContent, 'Quartet · Original');
  live[0].click();
  assert.equal(app.state.view, 'albums');
  assert.deepEqual({...app.state.detail}, {type: 'album', key: mixed.editionKey, title: mixed.album, subtitle: 'Quartet'});
  assert.equal(h.$('viewContent').querySelectorAll('.track-row').length, 1);
  assert.match(h.$('viewContent').textContent, /Title live/);
  assert.doesNotMatch(h.$('viewContent').textContent, /Title lost/);

  const named = search(manual.editionShortLabel).filter(item => title(item) === manual.editionShortLabel);
  assert.equal(named.length, 1);
  assert.equal(named[0].querySelector('.cmd-item-sub').textContent, 'Soloist · ECM · DE · ECM 1064');
  named[0].click();
  assert.equal(app.state.view, 'albums');
  assert.deepEqual({...app.state.detail}, {type: 'album', key: EDM_2, title: manual.editionShortLabel, subtitle: 'Soloist'});
  assert.equal(h.$('viewContent').querySelectorAll('.track-row').length, 1);
  assert.match(h.$('viewContent').textContent, /Title manual/);
});

test('v14-css-palette: CSS budget <= 45% reduction target, PR1/touch target styles, and command palette entries', async t => {
  const totalCssBytes = Buffer.byteLength(TOKENS_CSS + STYLES_CSS + ROOM_CSS + DESKTOP_CSS + MEDIA_CSS, 'utf8');
  const reduction = 1 - totalCssBytes / (165 * 1024);
  assert.ok(reduction >= 0.45, `Expected >=45% CSS reduction, got ${(reduction * 100).toFixed(2)}%`);
  for (const cls of ['.work-divider', '.lab-history-slot', '.edition-list', '.relocate-warn', '.relocate-pager', '.relocate-summary', '.watch-state']) {
    assert.equal(ROOM_CSS.includes(cls), true, `Missing CSS rule ${cls}`);
  }
  const idx540 = ROOM_CSS.indexOf('@media(max-width:540px)');
  const idx981 = ROOM_CSS.indexOf('@media(min-width:981px)', idx540);
  assert.ok(idx540 >= 0 && idx981 > idx540);
  assert.equal(ROOM_CSS.slice(idx540, idx981).includes('min-height:44px;min-width:44px'), true);

  // Command palette shows edition manager and relocate (only when writable + roots exist)
  const h = await bootRenderer(t, {roots: [{rootRef: 'root1_a', label: 'Music'}]});
  h.runtime.commandPalette.open();
  h.$('commandPaletteInput').value = '版本';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush(4);
  assert.match(h.$('commandPaletteList').textContent, /管理版本分组/);
  h.$('commandPaletteInput').value = '迁移';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush(4);
  assert.match(h.$('commandPaletteList').textContent, /迁移曲库目录/);
});

test('v14-relocate-pagination: blocks submit until all >=51 candidates load, keeps manual unchecked, supports paging & cancel, submits full choices', async t => {
  const mkItem = (i, proofLevel) => ({
    candidateId: `cand-${String(i).padStart(3, '0')}`,
    oldLabel: `old-${i}.flac`,
    newLabel: `new-${i}.flac`,
    proofLevel,
    assetId: `ast1_${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`,
    trackId: `tr-${i}`
  });
  const page1Items = Array.from({length: 50}, (_, i) => mkItem(i + 1, i < 46 ? 'verified' : 'manual'));
  const page2Items = Array.from({length: 5}, (_, i) => mkItem(i + 51, i < 3 ? 'verified' : 'manual'));
  const allTracksBefore = Array.from({length: 55}, (_, i) => makeTrack(`tr-${i + 1}`, {assetId: `ast1_${String(i + 1).padStart(8, '0')}-0000-4000-8000-000000000000`}));
  const allTracksAfter = allTracksBefore.map((tr, i) => ({...tr, id: `new-tr-${i + 1}`, path: `E:\\Moved\\${i + 1}.flac`}));
  let relocated = false;
  let mode = 'two-page';
  let deferredPage2 = null;

  const h = await bootRenderer(t, {
    tracks: allTracksBefore,
    roots: [{rootRef: 'root1_big', label: 'Large Library'}],
    ipcOverrides: {
      'library:list': () => makeSnap(relocated ? 2 : 1, relocated ? 2 : 1, 1, relocated ? allTracksAfter : allTracksBefore, {roots: [{rootRef: 'root1_big', label: 'Large Library'}]}),
      'library:relocatePreview': p => {
        if (p.action === 'cancel') return {cancelled: true};
        if (p.action === 'start') {
          return {token: 'tok-big', expiresAt: '2026-12-22T02:00:00Z', revision: 1, items: page1Items, nextCursor: 'cur-rel-p2'};
        }
        if (p.action === 'page') {
          assert.equal(p.token, 'tok-big');
          assert.equal(p.limit, 100);
          if (mode === 'cancel-mid-load' && p.cursor === 'cur-rel-p2') {
            return new Promise(resolve => { deferredPage2 = resolve; });
          }
          if (mode === 'three-page') {
            if (p.cursor === 'cur-rel-p2') return {token: 'tok-big', revision: 1, items: page2Items, nextCursor: 'cur-rel-p3'};
            if (p.cursor === 'cur-rel-p3') return {token: 'tok-big', revision: 1, items: [mkItem(56, 'verified'), mkItem(57, 'manual')], nextCursor: null};
          }
          if (p.cursor === 'cur-rel-p2') return {token: 'tok-big', revision: 1, items: page2Items, nextCursor: null};
        }
        return null;
      },
      'library:relocateApply': () => {
        relocated = true;
        return {revision: 2, moved: 51, unresolved: 4, bookmarkPending: false};
      }
    }
  });

  // Scenario A: 55 candidates split across 2 pages (50 + 5)
  h.runtime.features.openRelocateDialog();
  await flush(8);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(12);

  const confirmBtn1 = findButton(h.$('dialogBody'), '确认迁移');
  assert.equal(confirmBtn1.disabled, true, 'Submit must be disabled while nextCursor !== null');
  assert.equal(confirmBtn1.dataset.libraryBaseDisabled, 'true');
  assert.match(h.$('dialogBody').textContent, /尚有未加载候选页，需先加载全部候选后再确认迁移/);
  assert.ok(findButton(h.$('dialogBody'), '加载下一页'));
  assert.ok(findButton(h.$('dialogBody'), '加载全部候选'));
  confirmBtn1.dispatchEvent(new h.MiniEvent('click', {bubbles: true}));
  await flush(8);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:relocateApply').length, 0);

  const page1Checks = h.$('dialogBody').querySelectorAll('input');
  assert.equal(page1Checks.length, 50);
  assert.equal(page1Checks.filter(c => c.checked).length, 46);
  assert.equal(page1Checks.slice(46).every(c => !c.checked), true);

  // Load all remaining candidates
  findButton(h.$('dialogBody'), '加载全部候选').click();
  await flush(16);

  const allChecks = h.$('dialogBody').querySelectorAll('input');
  assert.equal(allChecks.length, 55);
  assert.equal(allChecks.filter(c => c.checked).length, 49, 'Manual candidates across all pages must default unchecked');
  assert.equal(h.$('dialogBody').querySelector('[data-relocate-incomplete="true"]'), null);
  const summaryEl = h.$('dialogBody').querySelector('[data-relocate-summary="true"]');
  assert.match(summaryEl.textContent, /总候选 55 项.*已验证 49 项.*人工匹配 6 项.*已勾选迁移 49 项.*未选将失联\/未迁移 6 项/);
  const confirmBtn2 = findButton(h.$('dialogBody'), '确认迁移');
  assert.equal(confirmBtn2.disabled, false);

  // Explicitly check 1 manual candidate from page 1 and 1 from page 2
  const manual1 = allChecks.find(c => c.dataset.candidateId === 'cand-047');
  const manual2 = allChecks.find(c => c.dataset.candidateId === 'cand-054');
  manual1.checked = true;
  manual1.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  manual2.checked = true;
  manual2.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  assert.match(summaryEl.textContent, /已勾选迁移 51 项.*未选将失联\/未迁移 4 项/);

  const listsBeforeApply = h.ipcCalls.filter(([ch]) => ch === 'library:list').length;
  confirmBtn2.click();
  await flush(18);
  const applyCall = h.ipcCalls.find(([ch]) => ch === 'library:relocateApply');
  assert.ok(applyCall);
  assert.equal(applyCall[1].token, 'tok-big');
  assert.equal(applyCall[1].expectedRevision, 1);
  assert.equal(applyCall[1].choices.length, 51);
  assert.deepEqual(applyCall[1].choices.find(c => c.candidateId === 'cand-047'), {candidateId: 'cand-047', confirmUnproven: true});
  assert.deepEqual(applyCall[1].choices.find(c => c.candidateId === 'cand-054'), {candidateId: 'cand-054', confirmUnproven: true});
  assert.equal(applyCall[1].choices.some(c => c.candidateId === 'cand-048'), false);
  assert.equal(applyCall[1].choices.some(c => c.candidateId === 'cand-055'), false);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:list').length, listsBeforeApply + 1);
  assert.equal(h.runtime.app.state.library.moved, undefined);
  assert.equal(h.runtime.app.state.library.unresolved, undefined);
  h.runtime.app.closeDialog();
  await flush(6);

  // Scenario B: "加载下一页" keeps submit disabled until last page, then "加载全部候选" finishes
  mode = 'three-page';
  h.runtime.features.openRelocateDialog();
  await flush(8);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(12);
  findButton(h.$('dialogBody'), '加载下一页').click();
  await flush(12);
  assert.equal(h.$('dialogBody').querySelectorAll('input').length, 55);
  assert.equal(findButton(h.$('dialogBody'), '确认迁移').disabled, true);
  findButton(h.$('dialogBody'), '加载全部候选').click();
  await flush(14);
  assert.equal(h.$('dialogBody').querySelectorAll('input').length, 57);
  assert.equal(findButton(h.$('dialogBody'), '确认迁移').disabled, false);
  h.runtime.app.closeDialog();
  await flush(6);

  // Scenario C: Cancelling/closing dialog mid "加载全部候选" sends action:'cancel' and ignores late page response
  mode = 'cancel-mid-load';
  h.ipcCalls.length = 0;
  h.runtime.features.openRelocateDialog();
  await flush(8);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(12);
  findButton(h.$('dialogBody'), '加载全部候选').click();
  await flush(6);
  const pagesBeforeCancel = h.ipcCalls.filter(([ch, p]) => ch === 'library:relocatePreview' && p.action === 'page').length;
  assert.equal(pagesBeforeCancel, 1);
  h.runtime.app.closeDialog();
  await flush(6);
  assert.equal(h.ipcCalls.some(([ch, p]) => ch === 'library:relocatePreview' && p.action === 'cancel' && typeof p.requestId === 'string'), true);
  deferredPage2({token: 'tok-big', revision: 1, items: page2Items, nextCursor: 'cur-rel-p3'});
  await flush(12);
  assert.equal(h.ipcCalls.filter(([ch, p]) => ch === 'library:relocatePreview' && p.action === 'page').length, pagesBeforeCancel);
  assert.equal(h.$('dialog').open, false);
});

test('v14-work-virtual: >120 track album renders contiguous Work headers across virtual windows with exact height and zero row/queue/roving pollution', async t => {
  const ed = 'ed1_' + 'd'.repeat(64);
  const tracks = Array.from({length: 130}, (_, i) => {
    let work = null, workComposer = null, movementTotal;
    if (i < 15) { work = 'Work Alpha'; workComposer = 'Composer A'; movementTotal = 15; }
    else if (i < 45) { work = 'Work Beta'; workComposer = 'Composer B'; movementTotal = 30; }
    else if (i < 90) { work = 'Work Gamma'; workComposer = 'Composer C'; movementTotal = 45; }
    else if (i >= 95) { work = 'Work Delta'; workComposer = 'Composer D'; movementTotal = 35; }
    return makeTrack(`vw-${i}`, {
      assetId: `ast1_${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
      trackNumber: i + 1,
      editionKey: ed,
      work,
      workComposer,
      ...(movementTotal ? {movementTotal} : {})
    });
  });

  const h = await bootRenderer(t, {tracks});
  const content = h.$('content');
  content.clientHeight = 560;
  const origRect = h.win.Element.prototype.getBoundingClientRect;
  h.win.Element.prototype.getBoundingClientRect = function () {
    if (this === content) return {left: 0, top: 0, right: 960, bottom: 560, width: 960, height: 560};
    if (this.classList?.contains('virtual-track-list')) return {left: 0, top: -content.scrollTop, right: 960, bottom: 7424 - content.scrollTop, width: 960, height: 7424};
    if (this.classList?.contains('track-row')) return {left: 0, top: 0, right: 960, bottom: 56, width: 960, height: 56};
    if (this.classList?.contains('work-divider')) return {left: 0, top: 0, right: 960, bottom: 36, width: 960, height: 36};
    return origRect.call(this);
  };
  t.after(() => { h.win.Element.prototype.getBoundingClientRect = origRect; });

  h.runtime.app.openDetail({type: 'album', key: ed, title: 'Complete Box Set', subtitle: 'Various'});
  await flush(12);

  const vList = h.$('viewContent').querySelector('.virtual-track-list');
  assert.ok(vList, 'Expected virtual list for 130 tracks');
  const topSpacer = vList.querySelector('.virtual-spacer-top');
  const bottomSpacer = vList.querySelector('.virtual-spacer-bottom');
  const windowEl = vList.querySelector('.virtual-track-window');
  const expectedTotal = 4 * 36 + 130 * 56; // 7424px

  const checkTotalHeight = label => {
    const mountedRows = windowEl.querySelectorAll('.track-row').length;
    const mountedHeaders = windowEl.querySelectorAll('.work-divider').length;
    const total = parseFloat(topSpacer.style.height) + mountedRows * 56 + mountedHeaders * 36 + parseFloat(bottomSpacer.style.height);
    assert.equal(total, expectedTotal, `Total virtual height mismatch (${label})`);
  };
  const checkHeaderSemantics = () => {
    for (const hdr of windowEl.querySelectorAll('.work-divider')) {
      assert.equal(hdr.getAttribute('role'), 'presentation');
      assert.equal(hdr.classList.contains('track-row'), false);
      assert.equal(hdr.hasAttribute('data-track-index'), false);
      assert.equal(hdr.hasAttribute('draggable'), false);
      assert.equal(hdr.querySelectorAll('button, a, input, [tabindex]').length, 0);
    }
  };
  const waitRaf = async () => { await new Promise(r => setTimeout(r, 25)); await flush(8); };

  // Initial window at scrollTop = 0 shows Work Alpha header right before track 0 and Work Beta spanning boundary
  const initialHeaders = windowEl.querySelectorAll('.work-divider');
  assert.ok(initialHeaders.length >= 1);
  assert.match(initialHeaders[0].textContent, /Work Alpha.*Composer A.*15 乐章/);
  assert.equal(windowEl.children[0], initialHeaders[0]);
  assert.equal(windowEl.children[1].dataset.trackIndex, '0');
  assert.equal(topSpacer.style.height, '0px');
  checkTotalHeight('initial');
  checkHeaderSemantics();

  // Scroll across Work Beta -> Work Gamma boundary (track 45 starts Work Gamma at 2 * 36 + 45 * 56 = 2592)
  content.scrollTop = 2600;
  content.dispatchEvent(new h.MiniEvent('scroll'));
  await waitRaf();

  const gammaHdr = windowEl.querySelectorAll('.work-divider').find(el => el.textContent.includes('Work Gamma'));
  assert.ok(gammaHdr, 'Expected Work Gamma header mounted after scrolling across boundary');
  const gammaIdx = windowEl.children.indexOf(gammaHdr);
  assert.equal(windowEl.children[gammaIdx + 1]?.dataset.trackIndex, '45');
  assert.ok(parseFloat(topSpacer.style.height) > 2 * 36, 'topSpacer must include unmounted Alpha & Beta header heights');
  checkTotalHeight('scrolled-gamma');
  checkHeaderSemantics();

  // Track 45 playback sends exact 130 trackIds with zero header pollution and startIndex: 45
  h.ipcCalls.length = 0;
  windowEl.querySelector('.track-row[data-track-index="45"] .track-play').click();
  await flush(10);
  const playCall = h.ipcCalls.find(([ch]) => ch === 'player:play');
  assert.equal(playCall[1].trackIds.length, 130);
  assert.equal(playCall[1].trackIds[45], 'vw-45');
  assert.equal(playCall[1].startIndex, 45);

  // Scroll across gap (90..94) into Work Delta (starts at 95 -> 3 * 36 + 95 * 56 = 5428)
  content.scrollTop = 5300;
  content.dispatchEvent(new h.MiniEvent('scroll'));
  await waitRaf();
  const deltaHdr = windowEl.querySelectorAll('.work-divider').find(el => el.textContent.includes('Work Delta'));
  assert.ok(deltaHdr, 'Expected Work Delta header mounted after scrolling');
  const deltaPos = windowEl.children.indexOf(deltaHdr);
  assert.equal(windowEl.children[deltaPos - 1]?.dataset.trackIndex, '94');
  assert.equal(windowEl.children[deltaPos + 1]?.dataset.trackIndex, '95');
  checkTotalHeight('scrolled-delta');
  checkHeaderSemantics();

  // Keyboard roving jumps straight between track rows (never onto .work-divider)
  const play95 = windowEl.querySelector('.track-row[data-track-index="95"] .track-play');
  play95.focus();
  play95.dispatchEvent(new h.MiniEvent('keydown', {key: 'ArrowUp', bubbles: true, cancelable: true}));
  await flush(6);
  assert.equal(h.doc.activeElement.closest('.track-row')?.dataset.trackIndex, '94');
  h.doc.activeElement.dispatchEvent(new h.MiniEvent('keydown', {key: 'Home', bubbles: true, cancelable: true}));
  await flush(6);
  assert.equal(h.doc.activeElement.closest('.track-row')?.dataset.trackIndex, '0');
  h.doc.activeElement.dispatchEvent(new h.MiniEvent('keydown', {key: 'End', bubbles: true, cancelable: true}));
  await flush(6);
  assert.equal(h.doc.activeElement.closest('.track-row')?.dataset.trackIndex, '129');
});

test('v14-fix5-bookmark: buffers bookmark before delta, refreshes footer/immersive on migration, rejects stale/suppressed events, and never auto-plays', async t => {
  const oldTrack = makeTrack('old-t1', {assetId: ASSET_1, title: 'Old Song', artist: 'Old Artist'});
  const newTrack = makeTrack('new-t1', {assetId: ASSET_1, title: 'Migrated Song', artist: 'New Artist', path: 'E:\\Moved\\song.flac'});
  const idlePlayer = {
    available: true, state: 'stopped', source: null, lastSource: null, generation: 1, revision: 1,
    position: 0, duration: 0, volume: 0.5, currentTrackId: null, currentTrack: null,
    playbackOrders: [{id: 0, name: '顺序播放'}], playbackOrder: {id: 0, name: '顺序播放'}
  };
  const emitLibrary = (h, payload) => {
    for (const cb of [...(h.listeners.get('library') || [])]) cb(payload);
  };
  const makeBoot = (rev, bm, readOnly = false) => () => ({
    library: makeSnap(rev, rev, 1, [oldTrack], {roots: [{rootRef: 'root1_src', label: 'Music'}], status: {readOnly}}),
    player: idlePlayer,
    settings: {appearance: {theme: 'obsidian', accentMode: 'none', localView: 'albums'}, lyrics: {}, library: {}},
    sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}}},
    capabilities: {persistUIState: !readOnly, spectrum: true, exportDiagnostics: !readOnly},
    resumeBookmark: bm,
    selectedSource: 'local'
  });

  // Scenario A: Delta arrives first (clears old-t1 ghost without suppressing), then bookmark event arrives
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'app:bootstrap': makeBoot(1, {revision: 5, trackId: 'old-t1', title: 'Old Song', artist: 'Old Artist', position: 42, duration: 180}),
      'player:resumeBookmark': p => ({...idlePlayer, revision: 2, state: 'playing', source: 'local', currentTrackId: 'new-t1', currentTrack: newTrack, position: 42, duration: 180, resumedRevision: p.bookmarkRevision})
    }
  });
  assert.equal(h.$('nowTitle').textContent, 'Old Song');
  assert.equal(h.$('nowSource').textContent, '上次听到这里');
  assert.equal(h.$('toggle').dataset.tooltip, '从上次位置继续播放');

  emitLibrary(h, {
    kind: 'library-delta', eventId: `library:${STREAM_LIB}:2`, baseRevision: 1, revision: 2,
    tracks: [newTrack], removedTrackIds: ['old-t1'], trackIds: ['new-t1']
  });
  await flush(8);
  assert.equal(h.runtime.app.state.resumeBookmark, null);
  assert.equal(h.$('playerFooter').classList.contains('is-idle'), true);

  h.runtime.features.enterImmersive();
  await flush(4);
  emitLibrary(h, {
    kind: 'bookmark', libraryRevision: 2,
    resumeBookmark: {revision: 6, trackId: 'new-t1', title: 'Migrated Song', artist: 'New Artist', position: 42, duration: 180}
  });
  await flush(8);
  assert.equal(h.runtime.app.state.library.kind, undefined, 'bookmark event must never enter libraryStore');
  assert.equal(h.runtime.app.state.library.revision, 2);
  assert.equal(h.runtime.app.state.resumeBookmark.revision, 6);
  assert.equal(h.$('playerFooter').classList.contains('is-idle'), false);
  assert.equal(h.$('nowTitle').textContent, 'Migrated Song');
  assert.equal(h.$('nowSource').textContent, '上次听到这里');
  assert.equal(h.$('elapsed').textContent, '0:42');
  assert.equal(h.$('toggle').disabled, false);
  assert.equal(h.$('toggle').dataset.tooltip, '从上次位置继续播放');
  assert.equal(h.$('toggle').getAttribute('aria-label'), '从上次位置继续播放');
  assert.equal(h.$('immersiveTitle').textContent, 'Migrated Song');
  assert.equal(h.ipcCalls.some(([ch]) => ch === 'player:play' || ch === 'player:resumeBookmark'), false);

  // Late lower/same revision event must be rejected
  emitLibrary(h, {kind: 'bookmark', libraryRevision: 2, resumeBookmark: {revision: 5, trackId: 'new-t1', title: 'Stale', position: 10, duration: 180}});
  emitLibrary(h, {kind: 'bookmark', libraryRevision: 2, resumeBookmark: {revision: 6, trackId: 'new-t1', title: 'Dup', position: 10, duration: 180}});
  await flush(6);
  assert.equal(h.$('nowTitle').textContent, 'Migrated Song');
  assert.equal(h.$('elapsed').textContent, '0:42');

  // Clicking play invokes player:resumeBookmark with migrated revision 6
  h.$('toggle').click();
  await flush(12);
  const resumeCalls = h.ipcCalls.filter(([ch]) => ch === 'player:resumeBookmark');
  assert.equal(resumeCalls.length, 1);
  assert.deepEqual(resumeCalls[0][1], {bookmarkRevision: 6});

  // After playback started, late higher-revision bookmark event must NOT resurrect
  emitLibrary(h, {kind: 'bookmark', libraryRevision: 2, resumeBookmark: {revision: 9, trackId: 'old-t1', title: 'Zombie', position: 5, duration: 180}});
  await flush(6);
  assert.equal(h.runtime.app.state.resumeBookmark, null);

  // Scenario B: Bookmark event arrives BEFORE library delta (buffered until delta lands), then cleared by user & null event
  const h2 = await bootRenderer(t, {
    ipcOverrides: {'app:bootstrap': makeBoot(1, null)}
  });
  assert.equal(h2.$('playerFooter').classList.contains('is-idle'), true);
  emitLibrary(h2, {
    kind: 'bookmark', libraryRevision: 2,
    resumeBookmark: {revision: 8, trackId: 'new-t1', title: 'Buffered Song', artist: 'New Artist', position: 15, duration: 180}
  });
  await flush(6);
  assert.equal(h2.runtime.app.state.resumeBookmark, null, 'must remain buffered while library revision < payload.libraryRevision');
  // Older event for same libraryRevision must not overwrite buffered revision 8
  emitLibrary(h2, {
    kind: 'bookmark', libraryRevision: 2,
    resumeBookmark: {revision: 7, trackId: 'new-t1', title: 'Older Buffered', artist: 'New Artist', position: 5, duration: 180}
  });
  await flush(6);
  emitLibrary(h2, {
    kind: 'library-delta', eventId: `library:${STREAM_LIB}:2`, baseRevision: 1, revision: 2,
    tracks: [newTrack], removedTrackIds: ['old-t1'], trackIds: ['new-t1']
  });
  await flush(8);
  assert.equal(h2.$('nowTitle').textContent, 'Buffered Song');
  assert.equal(h2.runtime.app.state.resumeBookmark.revision, 8);
  // Stale null for earlier libraryRevision is ignored; valid null clears ghost
  emitLibrary(h2, {kind: 'bookmark', libraryRevision: 1, resumeBookmark: null});
  await flush(6);
  assert.equal(h2.$('nowTitle').textContent, 'Buffered Song');
  emitLibrary(h2, {kind: 'bookmark', libraryRevision: 2, resumeBookmark: null});
  await flush(6);
  assert.equal(h2.runtime.app.state.resumeBookmark, null);
  assert.equal(h2.$('playerFooter').classList.contains('is-idle'), true);
  // Explicit user clear suppresses future late bookmark events
  emitLibrary(h2, {kind: 'bookmark', libraryRevision: 2, resumeBookmark: {revision: 10, trackId: 'new-t1', title: 'Rev10', position: 10, duration: 180}});
  await flush(6);
  assert.equal(h2.$('nowTitle').textContent, 'Rev10');
  h2.runtime.app.actions.clearResumeBookmark();
  emitLibrary(h2, {kind: 'bookmark', libraryRevision: 2, resumeBookmark: {revision: 11, trackId: 'new-t1', title: 'NoResurrect', position: 10, duration: 180}});
  await flush(6);
  assert.equal(h2.runtime.app.state.resumeBookmark, null);
  assert.equal(h2.ipcCalls.some(([ch]) => ch === 'player:play' || ch === 'player:resumeBookmark'), false);
});

test('v14-fix6-hifi-scope: isolates analyzer track/album, independent file, and compare scopes', async t => {
  const t1 = makeTrack('t1', {assetId: ASSET_1, title: 'Alpha'});
  const t2 = makeTrack('t2', {assetId: ASSET_2, title: 'Beta'});
  let resolveTrackLive, resolveAlbumLive, resolveFileLive, resolveCompare;
  let albumHistSeq = 0;
  const h = await bootRenderer(t, {
    tracks: [t1, t2],
    ipcOverrides: {
      'hifi:choose': () => ({kind: 'file', id: 'file-1', label: 'external.wav', sampleRate: 48000, duration: 60}),
      'hifi:analyze': p => {
        if (p.historyOnly) return {integratedLufs: -18, truePeakDbtp: -1, fromPersistedCache: true};
        if (p.source?.kind === 'file') return new Promise(r => { resolveFileLive = r; });
        return new Promise(r => { resolveTrackLive = r; });
      },
      'hifi:album': p => p.historyOnly
        ? {integratedLufs: -10 - ++albumHistSeq, truePeakDbtp: -0.5, fromPersistedCache: true}
        : new Promise(r => { resolveAlbumLive = r; }),
      'hifi:compare': () => new Promise(r => { resolveCompare = r; })
    }
  });
  const view = h.$('hifiLabView');
  const bar = () => view.querySelector('.lab-source-bar');
  const pushLib = async snap => {
    for (const cb of [...(h.listeners.get('library') || [])]) cb(snap);
    await flush(10);
  };
  h.runtime.app.setView('lab');
  await flush(8);

  // 1) In-flight track analysis cancelled & rejected on select change
  findButton(bar(), '分析').click();
  await flush(6);
  assert.match(view.textContent, /测量中/);
  const cancelBefore = h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length;
  const sel = bar().querySelector('select');
  sel.value = 't2';
  sel.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  await flush(8);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length, cancelBefore + 1);
  assert.doesNotMatch(view.textContent, /测量中/);
  resolveTrackLive({integratedLufs: -33.3, truePeakDbtp: -0.1});
  await flush(8);
  assert.equal(view.querySelector('[data-result-slot="active"]'), null);
  assert.doesNotMatch(view.textContent, /-33\.30/);

  // 2) In-flight album analysis cancelled on search auto-reselection back to t1
  findButton(bar(), '测专辑').click();
  await flush(6);
  const cancelBeforeSearch = h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length;
  const searchInput = bar().querySelector('input');
  searchInput.value = 'Alpha';
  searchInput.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush(8);
  assert.equal(bar().querySelector('select').value, 't1');
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length, cancelBeforeSearch + 1);
  resolveAlbumLive({integratedLufs: -29.9, truePeakDbtp: -0.2});
  await flush(8);
  assert.equal(view.querySelector('[data-result-slot="active"]'), null);

  // 3) Completed album analysis cleared & history reloaded on Edition split
  const searchReset = bar().querySelector('input');
  searchReset.value = '';
  searchReset.dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush(6);
  findButton(bar(), '测专辑').click();
  await flush(6);
  resolveAlbumLive({integratedLufs: -11.5, truePeakDbtp: -0.8});
  await flush(8);
  assert.match(view.querySelector('[data-result-slot="active"]').textContent, /-11\.50 LUFS/);
  const histBeforeSplit = albumHistSeq;
  await pushLib(makeSnap(2, 2, 1, [{...t1, editionKey: EDM_1}, t2]));
  assert.equal(view.querySelector('[data-result-slot="active"]'), null);
  assert.ok(albumHistSeq > histBeforeSplit);

  // 4) Independent local file analysis survives track switch & Edition change
  findButton(bar(), '本地文件').click();
  await flush(8);
  resolveFileLive({integratedLufs: -9.2, truePeakDbtp: -0.3});
  await flush(8);
  assert.match(view.querySelector('[data-result-slot="active"]').textContent, /-9\.20 LUFS/);
  const sel2 = bar().querySelector('select');
  sel2.value = 't2';
  sel2.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  await flush(8);
  assert.match(view.querySelector('[data-result-slot="active"]').textContent, /-9\.20 LUFS/);
  await pushLib(makeSnap(3, 3, 1, [{...t1, editionKey: EDM_2}, t2]));
  assert.match(view.querySelector('[data-result-slot="active"]').textContent, /-9\.20 LUFS/);

  // 5) Compare task is NOT cancelled by analyzer track switch
  h.runtime.hifiLab.assignTrackSample('a', t1);
  h.runtime.hifiLab.assignTrackSample('b', t2);
  await flush(6);
  findButton(view, '逐帧对比 A / B').click();
  await flush(6);
  const cancelBeforeCompareSwitch = h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length;
  view.querySelectorAll('.lab-tab')[0].click();
  await flush(4);
  const sel3 = bar().querySelector('select');
  sel3.value = 't1';
  sel3.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  await flush(6);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelAnalysis').length, cancelBeforeCompareSwitch);
  resolveCompare({status: 'equal', offsetFrames: 0, differingFrames: 0, differingFrameRate: 0, peakDifference: 0, rmsDifference: 0});
  await flush(8);
  view.querySelectorAll('.lab-tab')[1].click();
  await flush(6);
  assert.match(view.textContent, /完全相同/);
});

test('v14-fix7-work-prefix: virtual Work list measures per-header heights, conserves spacers across scroll/resize, and positions keyboard jumps accurately', async t => {
  const ed = 'ed1_' + 'e'.repeat(64);
  const headerDefs = [
    {start: 0, work: 'Short Work', composer: 'C1', h: 32, narrowH: 48},
    {start: 20, work: 'Very Long Multi-line Symphony Title That Wraps Across Lines', composer: 'Composer Two', h: 68, narrowH: 88},
    {start: 55, work: 'Medium Work', composer: 'Composer With Wrapped Line', h: 54, narrowH: 72},
    {start: 95, work: 'Final Concerto With Extended Movement Metadata', composer: 'Composer Four', h: 68, narrowH: 92}
  ];
  const tracks = Array.from({length: 130}, (_, i) => {
    const def = [...headerDefs].reverse().find(d => i >= d.start);
    return makeTrack(`vh-${i}`, {
      assetId: `ast1_${String(i + 1).padStart(8, '0')}-2222-4222-8222-222222222222`,
      trackNumber: i + 1, editionKey: ed, work: def.work, workComposer: def.composer
    });
  });
  let narrow = false;
  const h = await bootRenderer(t, {tracks});
  const content = h.$('content');
  content.clientHeight = 560;
  const heightForHeader = el => {
    const txt = el.textContent || '';
    const match = headerDefs.find(d => txt.includes(d.work));
    if (!match) return 36;
    return narrow ? match.narrowH : match.h;
  };
  const origRect = h.win.Element.prototype.getBoundingClientRect;
  h.win.Element.prototype.getBoundingClientRect = function () {
    if (this === content) return {left: 0, top: 0, right: 960, bottom: 560, width: 960, height: 560};
    if (this.classList?.contains('virtual-track-list')) {
      const est = headerDefs.reduce((s, d) => s + (narrow ? d.narrowH : d.h), 0) + 130 * 56;
      return {left: 0, top: -content.scrollTop, right: 960, bottom: est - content.scrollTop, width: 960, height: est};
    }
    if (this.classList?.contains('track-row')) return {left: 0, top: 0, right: 960, bottom: 56, width: 960, height: 56};
    if (this.classList?.contains('work-divider')) {
      const hh = heightForHeader(this);
      return {left: 0, top: 0, right: 960, bottom: hh, width: 960, height: hh};
    }
    return origRect.call(this);
  };
  t.after(() => { h.win.Element.prototype.getBoundingClientRect = origRect; });

  h.runtime.app.openDetail({type: 'album', key: ed, title: 'Mixed Heights', subtitle: 'Various'});
  await flush(12);
  const vList = h.$('viewContent').querySelector('.virtual-track-list');
  const topSpacer = vList.querySelector('.virtual-spacer-top');
  const bottomSpacer = vList.querySelector('.virtual-spacer-bottom');
  const windowEl = vList.querySelector('.virtual-track-window');
  const waitRaf = async () => { await new Promise(r => setTimeout(r, 25)); await flush(8); };

  const layout = h.runtime.features.createVirtualWorkLayout(tracks.map((tr, i) => ({track: tr, originalIndex: i})));
  const checkConservation = (label, expectedKnown) => {
    const mountedRows = windowEl.querySelectorAll('.track-row').length;
    const mountedHdrSum = windowEl.querySelectorAll('.work-divider').reduce((s, el) => s + heightForHeader(el), 0);
    const total = parseFloat(topSpacer.style.height) + mountedRows * 56 + mountedHdrSum + parseFloat(bottomSpacer.style.height);
    assert.equal(total, expectedKnown, `Height conservation mismatch (${label})`);
  };

  // Initial window mounts header 0 (32px) and header 20 (68px); headers 55 & 95 still estimated 36px
  checkConservation('initial', 32 + 68 + 36 + 36 + 130 * 56);

  // Scroll across header 55 (54px) and 95 (68px) -> all headers measured!
  content.scrollTop = 32 + 68 + 55 * 56;
  content.dispatchEvent(new h.MiniEvent('scroll'));
  await waitRaf();
  checkConservation('after-55', 32 + 68 + 54 + 36 + 130 * 56);

  content.scrollTop = 32 + 68 + 54 + 95 * 56;
  content.dispatchEvent(new h.MiniEvent('scroll'));
  await waitRaf();
  const fullExpected = headerDefs.reduce((s, d) => s + d.h, 0) + 130 * 56;
  checkConservation('all-measured', fullExpected);

  // Keyboard End -> Home jump locates exact rows cleanly
  const activePlay = windowEl.querySelector('.track-row[data-track-index="95"] .track-play');
  activePlay.focus();
  activePlay.dispatchEvent(new h.MiniEvent('keydown', {key: 'End', bubbles: true, cancelable: true}));
  await flush(8);
  assert.equal(h.doc.activeElement.closest('.track-row')?.dataset.trackIndex, '129');
  const expected129Top = headerDefs.reduce((s, d) => s + d.h, 0) + 129 * 56;
  assert.ok(content.scrollTop <= expected129Top && content.scrollTop + 560 >= expected129Top + 56);
  h.doc.activeElement.dispatchEvent(new h.MiniEvent('keydown', {key: 'Home', bubbles: true, cancelable: true}));
  await flush(8);
  assert.equal(h.doc.activeElement.closest('.track-row')?.dataset.trackIndex, '0');

  // Viewport width change triggers resetHeaderHeight and re-measures at narrow widths
  narrow = true;
  h.win.dispatchEvent(new h.MiniEvent('resize'));
  await waitRaf();
  // Mounted headers (0 and 20) re-measured to narrowH; unmounted (55, 95) reset to default 36px
  checkConservation('resized-narrow', 48 + 88 + 36 + 36 + 130 * 56);

  // Direct unit check on prefix-sum layout helper
  assert.equal(layout.rowTop(0, 56), 36);
  assert.equal(layout.totalHeight(56), 4 * 36 + 130 * 56);
  const hdrEl = h.doc.createElement('div');
  hdrEl.getBoundingClientRect = () => ({height: 68});
  assert.equal(layout.measureHeader(hdrEl, 20), true);
  assert.equal(layout.rowTop(20, 56), 36 + 68 + 20 * 56);
  assert.equal(layout.slotTop(20, 56), 36 + 20 * 56);
  layout.resetHeaderHeight();
  assert.equal(layout.rowTop(20, 56), 2 * 36 + 20 * 56);
});

test('v14-fix8-relocate-counts: shows authoritative sourceTrackCount/unmatchedSourceCount, disables zero-match confirm, and enforces mutual exclusion on manual candidates', async t => {
  let scenario = 'partial';
  const h = await bootRenderer(t, {
    tracks: [makeTrack('old-1', {assetId: ASSET_1}), makeTrack('old-2', {assetId: ASSET_2})],
    roots: [{rootRef: 'root1_src', label: 'Primary Library'}],
    ipcOverrides: {
      'library:relocatePreview': p => {
        if (p.action === 'cancel') return {cancelled: true};
        if (p.action === 'start') {
          if (scenario === 'partial') {
            return {
              token: 'tok-p', revision: 1, sourceTrackCount: 2, unmatchedSourceCount: 1,
              items: [{candidateId: 'cv1', oldLabel: 'a.flac', newLabel: 'a.flac', proofLevel: 'verified', assetId: ASSET_1, trackId: 'old-1'}],
              nextCursor: null
            };
          }
          if (scenario === 'zero') {
            return {token: 'tok-z', revision: 1, sourceTrackCount: 2, unmatchedSourceCount: 2, items: [], nextCursor: null};
          }
          return {
            token: 'tok-m', revision: 1, sourceTrackCount: 2, unmatchedSourceCount: 1,
            items: [
              {candidateId: 'cm1', oldLabel: 'a.flac', newLabel: 'alt1.flac', proofLevel: 'manual', assetId: ASSET_1, trackId: 'old-1'},
              {candidateId: 'cm2', oldLabel: 'a.flac', newLabel: 'alt2.flac', proofLevel: 'manual', assetId: ASSET_1, trackId: 'old-1'}
            ],
            nextCursor: null
          };
        }
        return null;
      },
      'library:relocateApply': () => ({revision: 2, moved: 1, unresolved: 1, bookmarkPending: false})
    }
  });

  // 1) Partial match: sourceTrackCount=2, unmatchedSourceCount=1 -> summary shows projected unresolved 1
  h.runtime.features.openRelocateDialog();
  await flush(6);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(10);
  const partialSummary = h.$('dialogBody').querySelector('[data-relocate-summary="true"]').textContent;
  assert.match(partialSummary, /原目录共 2 首（无匹配 1 首）.*已勾选迁移 1 项.*预计失联\/未迁移 1 项/);
  assert.equal(findButton(h.$('dialogBody'), '确认迁移').disabled, false);
  h.runtime.app.closeDialog();
  await flush(6);

  // 2) Zero match: shows all unmatched count and disables confirm button
  scenario = 'zero';
  h.ipcCalls.length = 0;
  h.runtime.features.openRelocateDialog();
  await flush(6);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(10);
  const zeroSummary = h.$('dialogBody').querySelector('[data-relocate-summary="true"]').textContent;
  assert.match(zeroSummary, /原目录共 2 首，其中 2 首无匹配候选将失联.*预计失联\/未迁移 2 项/);
  const zeroConfirm = findButton(h.$('dialogBody'), '确认迁移');
  assert.equal(zeroConfirm.disabled, true);
  zeroConfirm.dispatchEvent(new h.MiniEvent('click', {bubbles: true}));
  await flush(6);
  assert.equal(h.ipcCalls.some(([ch]) => ch === 'library:relocateApply'), false);
  h.runtime.app.closeDialog();
  await flush(6);

  // 3) Multiple manual candidates for same source trackId: mutually exclusive & unique source count
  scenario = 'multi-manual';
  h.ipcCalls.length = 0;
  h.runtime.features.openRelocateDialog();
  await flush(6);
  findButton(h.$('dialogBody'), '选择新目录并扫描').click();
  await flush(10);
  const checks = h.$('dialogBody').querySelectorAll('input');
  assert.equal(checks.length, 2);
  assert.equal(checks[0].checked, false);
  assert.equal(checks[1].checked, false);
  const multiSummary = h.$('dialogBody').querySelector('[data-relocate-summary="true"]');
  assert.match(multiSummary.textContent, /已勾选迁移 0 项.*预计失联\/未迁移 2 项/);

  checks[0].checked = true;
  checks[0].dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  assert.equal(checks[0].checked, true);
  assert.equal(checks[1].checked, false);
  assert.match(multiSummary.textContent, /已勾选迁移 1 项.*预计失联\/未迁移 1 项/);

  checks[1].checked = true;
  checks[1].dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  assert.equal(checks[0].checked, false, 'checking second candidate for same trackId must uncheck first');
  assert.equal(checks[1].checked, true);
  assert.match(multiSummary.textContent, /已勾选迁移 1 项.*预计失联\/未迁移 1 项/);

  findButton(h.$('dialogBody'), '确认迁移').click();
  await flush(12);
  const applyCall = h.ipcCalls.find(([ch]) => ch === 'library:relocateApply');
  assert.deepEqual(applyCall[1].choices, [{candidateId: 'cm2', confirmUnproven: true}]);
});
