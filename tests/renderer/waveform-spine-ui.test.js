'use strict';

const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(SCRIPT_FILES.map(f => [f, fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8')]));
const glassHelpers = require(path.join(RENDERER_DIR, 'glass.js'));

const STREAM_LIB = '11111111-1111-4111-8111-111111111111';
const STREAM_META = '22222222-2222-4222-8222-222222222222';
const OCC_1 = 'a'.repeat(64);

function encodeBins(triples) {
  const buf = Buffer.alloc(triples.length * 12);
  for (let i = 0; i < triples.length; i++) {
    const [min, max, rms] = triples[i];
    buf.writeFloatLE(min, i * 12);
    buf.writeFloatLE(max, i * 12 + 4);
    buf.writeFloatLE(rms, i * 12 + 8);
  }
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return {bins: triples.length, dataBase64: buf.toString('base64'), byteLength: buf.length, sha256};
}

function makeReady(triples, extra = {}) {
  const encoded = encodeBins(triples);
  return {status: 'ready', ...encoded, ...extra};
}

async function flush(rounds = 18) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function createFakeTimers() {
  let nextId = 1, now = 0;
  const tasks = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, {fn, at: now + Math.max(0, Number(delay) || 0)});
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    fireAtLeast(ms) {
      now += Math.max(0, Number(ms) || 0);
      for (const [id, task] of [...tasks.entries()].sort((a, b) => a[1].at - b[1].at)) {
        if (task.at <= now && tasks.has(id)) {
          tasks.delete(id);
          task.fn();
        }
      }
    },
    pendingCount: () => tasks.size
  };
}

function createMockCtx() {
  const ops = [];
  const stateStack = [];
  let fillStyle = '#000000';
  let strokeStyle = '#000000';
  let clipRect = null;
  const ctx = {
    get ops() { return ops; },
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = String(v); },
    get strokeStyle() { return strokeStyle; },
    set strokeStyle(v) { strokeStyle = String(v); },
    clearRect(x, y, w, h) { ops.push({op: 'clearRect', x, y, w, h}); },
    save() { stateStack.push({fillStyle, clipRect}); ops.push({op: 'save'}); },
    restore() {
      const prev = stateStack.pop();
      if (prev) { fillStyle = prev.fillStyle; clipRect = prev.clipRect; }
      ops.push({op: 'restore'});
    },
    scale(x, y) { ops.push({op: 'scale', x, y}); },
    beginPath() { ops.push({op: 'beginPath'}); },
    closePath() {},
    rect(x, y, w, h) { clipRect = {x, y, w, h}; ops.push({op: 'rect', x, y, w, h}); },
    roundRect() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    clip() { ops.push({op: 'clip', clipRect: clipRect ? {...clipRect} : null}); },
    fill() { ops.push({op: 'fill', fillStyle, clipRect: clipRect ? {...clipRect} : null}); },
    fillRect(x, y, w, h) { ops.push({op: 'fillRect', x, y, w, h, fillStyle, clipRect: clipRect ? {...clipRect} : null}); },
    createLinearGradient() { return {addColorStop() {}}; }
  };
  return ctx;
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
    set opacity(v) { this._props.set('opacity', String(v)); }
    get opacity() { return this._props.get('opacity') || ''; }
    set width(v) { this._props.set('width', String(v)); }
    get width() { return this._props.get('width') || ''; }
    set height(v) { this._props.set('height', String(v)); }
    get height() { return this._props.get('height') || ''; }
    set display(v) { this._props.set('display', String(v)); }
    get display() { return this._props.get('display') || ''; }
    set left(v) { this._props.set('left', String(v)); }
    get left() { return this._props.get('left') || ''; }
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
      this.nodeType = 1;
      this.tagName = String(tagName).toUpperCase();
      this._attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.style = new MiniStyle();
      this.classList = new MiniClassList(this);
      this._text = '';
      this._mockRect = null;
      this._mockCtx = this.tagName === 'CANVAS' ? createMockCtx() : null;
      this.width = 0;
      this.height = 0;
      this.value = '';
      this.min = '0';
      this.max = '0';
      this.disabled = false;
      this.checked = false;
      this.type = '';
      this.open = false;
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 600;
      this.clientWidth = 960;
      this.tabIndex = 0;
      this.dataset = new Proxy({}, {
        get: (_, prop) => this._attrs.get(`data-${String(prop).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`),
        set: (_, prop, val) => { this._attrs.set(`data-${String(prop).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`, String(val)); return true; },
        deleteProperty: (_, prop) => { this._attrs.delete(`data-${String(prop).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`); return true; }
      });
    }
    get id() { return this._attrs.get('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return this._attrs.get('class') || ''; }
    set className(v) { this.setAttribute('class', v); }
    get hidden() { return this._attrs.has('hidden'); }
    set hidden(v) { if (v) this._attrs.set('hidden', ''); else this._attrs.delete('hidden'); }
    get isConnected() { let cur = this; while (cur) { if (cur === doc.body || cur === doc.documentElement) return true; cur = cur.parentElement; } return false; }
    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(v) { this.children = []; this._text = v == null ? '' : String(v); }
    setAttribute(k, v) {
      const key = String(k).toLowerCase();
      if (key === 'class') this.classList._load(v);
      else if (key === 'value') this.value = String(v);
      else if (key === 'min') this.min = String(v);
      else if (key === 'max') this.max = String(v);
      else if (key === 'disabled') this.disabled = true;
      this._attrs.set(key, String(v));
    }
    getAttribute(k) { const key = String(k).toLowerCase(); return this._attrs.has(key) ? this._attrs.get(key) : null; }
    hasAttribute(k) { return this._attrs.has(String(k).toLowerCase()); }
    removeAttribute(k) { const key = String(k).toLowerCase(); if (key === 'disabled') this.disabled = false; this._attrs.delete(key); }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null || n === false) continue;
        if (typeof n === 'string' || typeof n === 'number') { this._text += String(n); continue; }
        if (n._isFragment) { this.append(...n.children); n.children = []; continue; }
        if (n.parentElement) n.remove();
        n.parentElement = this;
        this.children.push(n);
      }
    }
    prepend(...nodes) {
      const items = [];
      for (const n of nodes) {
        if (n == null || n === false) continue;
        if (typeof n === 'string' || typeof n === 'number') { this._text = String(n) + this._text; continue; }
        if (n._isFragment) { items.push(...n.children); n.children = []; continue; }
        if (n.parentElement) n.remove();
        n.parentElement = this;
        items.push(n);
      }
      this.children.unshift(...items);
    }
    appendChild(n) { this.append(n); return n; }
    removeChild(n) {
      const idx = this.children.indexOf(n);
      if (idx >= 0) { this.children.splice(idx, 1); n.parentElement = null; }
      return n;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) { this.append(newNode); return newNode; }
      if (newNode.parentElement) newNode.remove();
      const idx = this.children.indexOf(refNode);
      if (idx < 0) { this.append(newNode); return newNode; }
      newNode.parentElement = this;
      this.children.splice(idx, 0, newNode);
      return newNode;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    replaceChildren(...nodes) { for (const c of this.children) c.parentElement = null; this.children = []; this._text = ''; this.append(...nodes); }
    contains(other) { let cur = other; while (cur) { if (cur === this) return true; cur = cur.parentElement; } return false; }
    closest(selector) { let cur = this; while (cur) { if (matchesSelector(cur, selector)) return cur; cur = cur.parentElement; } return null; }
    matches(selector) { return matchesSelector(this, selector); }
    showModal() { this.open = true; }
    close() { if (this.open) { this.open = false; this.dispatchEvent(new MiniEvent('close')); } }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => { for (const c of node.children) { if (matchesSelector(c, selector)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    getBoundingClientRect() { return this._mockRect || {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0}; }
    getContext(kind) { return kind === '2d' ? this._mockCtx : null; }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
    click() { if (!this.disabled) this.dispatchEvent(new MiniEvent('click', {bubbles: true, cancelable: true})); }
    scrollIntoView() {}
    hasPointerCapture() { return false; }
    setPointerCapture() {}
    releasePointerCapture() {}
    animate() { return {cancel() {}, finished: Promise.resolve()}; }
  }
  const doc = new MiniEventTarget();
  doc.hidden = false;
  doc.visibilityState = 'visible';
  doc.documentElement = new MiniElement('html');
  doc.head = new MiniElement('head');
  doc.body = new MiniElement('body');
  doc.documentElement.append(doc.head, doc.body);
  doc.activeElement = doc.body;
  doc.createElement = tag => new MiniElement(tag);
  doc.createElementNS = (_ns, tag) => new MiniElement(tag);
  doc.createDocumentFragment = () => ({_isFragment: true, children: [], append(...n) { this.children.push(...n); }});
  doc.createTextNode = text => ({nodeType: 3, textContent: String(text), remove() {}});
  doc.getElementById = id => {
    const walk = n => { if (n.id === id) return n; for (const c of n.children) { const f = walk(c); if (f) return f; } return null; };
    return walk(doc.body);
  };
  doc.querySelectorAll = sel => doc.body.querySelectorAll(sel);
  doc.querySelector = sel => doc.body.querySelector(sel);
  const bodyMatch = htmlSource.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const inner = (bodyMatch ? bodyMatch[1] : htmlSource).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const stack = [doc.body];
  for (const m of inner.matchAll(/<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g)) {
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) { if (stack[i].tagName === closeTag) { stack.length = i; break; } }
    } else if (m[2]) {
      const tag = m[2].toLowerCase(), rawAttrs = m[3] || '', selfClose = /\/\s*$/.test(rawAttrs) || VOID.has(tag);
      const el = new MiniElement(tag);
      for (const a of rawAttrs.replace(/\/\s*$/, '').matchAll(/([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
        el.setAttribute(a[1], a[2] ?? a[3] ?? a[4] ?? '');
      }
      stack[stack.length - 1].append(el);
      if (!selfClose) stack.push(el);
    } else if (m[4]) {
      const txt = m[4].replace(/\s+/g, ' ').trim();
      if (txt) stack[stack.length - 1]._text += txt;
    }
  }
  return {doc, MiniEvent, MiniEventTarget, MiniElement};
}

function makeBasePlayer(overrides = {}) {
  return {
    available: true,
    state: 'playing',
    source: 'local',
    lastSource: 'local',
    generation: 3,
    revision: 1,
    playbackOccurrence: OCC_1,
    position: 20,
    duration: 100,
    volume: 1,
    volumeLimit: 1,
    currentTrackId: 't1',
    currentTrack: {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac', valid: true, supported: true},
    output: {mode: 'wasapi-exclusive', id: 'wasapi:dac'},
    signalPath: {mode: 'wasapi-exclusive', source: {format: 'S24LE', sampleRate: 48000, bitsPerSample: 24, containerBits: 32, channels: 2}},
    playbackOrders: [{id: 0, name: '顺序播放'}],
    playbackOrder: {id: 0, name: '顺序播放'},
    endLatch: {mode: 'off', state: 'idle', canArmTrack: true, canArmAlbum: true, error: null},
    abLoop: {phase: 'off', paused: false, loopRevision: 0, aFrame: null, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null},
    ...overrides
  };
}

async function bootRenderer(t, {tracks, player, settings = {}, capabilities = {}, libraryStatus = {readOnly: false}, ipcOverrides = {}, timers = null} = {}) {
  const {doc, MiniEvent, MiniEventTarget, MiniElement} = createDomEnv(HTML_SOURCE);
  const sampleTracks = tracks || [
    {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac', valid: true, supported: true},
    {id: 't2', title: 'Track B', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\b.flac', valid: true, supported: true},
    {id: 'dsd1', title: 'DSD Track', artist: 'Artist D', album: 'SACD', codec: 'DSD64', sampleRate: 2822400, bitsPerSample: 1, channels: 2, duration: 180, path: 'D:\\Music\\d.dsf', valid: true, supported: true}
  ];
  const samplePlayer = player || makeBasePlayer();
  let curSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView: 'albums', showAudioSpecs: true, showWaveformSpine: false, ...(settings.appearance || {})},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true}
  };
  const listeners = new Map();
  const ipcCalls = [];
  const observers = [];
  class MockResizeObserver {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this); }
    observe(target) { this.targets.push(target); }
    disconnect() { this.disconnected = true; }
  }
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: {
        tracks: sampleTracks, playlists: [], folders: ['D:\\Music'], revision: 1,
        eventCursors: {library: {streamId: STREAM_LIB, sequence: 1}, metadata: {streamId: STREAM_META, sequence: 1}},
        status: libraryStatus
      },
      player: samplePlayer,
      settings: curSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dac', name: 'USB DAC'}}}},
      capabilities: {persistUIState: true, spectrum: true, abLoopEnabled: true, abLoop: 1, ...capabilities},
      selectedSource: 'local'
    })],
    ['queue:list', () => ({selectionToken: 'tok-q0', items: []})],
    ['player:context', () => ({status: 'ready', source: 'local', contextId: 'ctx1', generation: samplePlayer.generation, currentIndex: 0, selectionToken: 'tok-c1', capabilities: {select: true}, items: []})],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dac', name: 'USB DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dac', name: 'USB DAC', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, pcmProcessingSupported: true, precisionPolicySupported: true, precisionPolicy: 'preserve', pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}}})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'USB DAC'}})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'not-found', lines: []})],
    ['player:spectrum', () => ({available: false, status: 'idle'})],
    ['hifi:getWaveform', () => ({status: 'unavailable', reason: 'cache-miss'})],
    ['hifi:cancelWaveform', () => ({cancelled: true})],
    ['settings:update', p => {
      if (p?.patch?.appearance) curSettings = {...curSettings, appearance: {...curSettings.appearance, ...p.patch.appearance}};
      return curSettings;
    }]
  ]);
  for (const [k, v] of Object.entries(ipcOverrides)) handlers.set(k, v);

  const waveSeek = doc.getElementById('waveSeek');
  if (waveSeek) waveSeek._mockRect = {left: 100, top: 700, right: 500, bottom: 736, width: 400, height: 36};

  const winEvents = new MiniEventTarget();
  const win = {
    document: doc, innerWidth: 1440, innerHeight: 900, devicePixelRatio: 2,
    Event: MiniEvent, CustomEvent: MiniEvent, Element: MiniElement, HTMLElement: MiniElement,
    AbortController,
    ResizeObserver: MockResizeObserver,
    MutationObserver: class { observe() {} disconnect() {} },
    CSS: {escape: s => String(s)},
    matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
    performance: {now: () => timers ? timers.now() : Date.now()},
    getComputedStyle: el => ({getPropertyValue: name => el?.style?.getPropertyValue?.(name) || '', gridTemplateColumns: ''}),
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
    doc, win, MiniEvent, ipcCalls, observers,
    runtime: win.StillRuntime,
    emit: (channel, payload) => { for (const fn of listeners.get(channel) || []) fn(payload); }
  };
}

test('waveform-spine-decode-fixtures: single impulse, anti-phase stereo, silence, over-full-scale (>1.0), short clip (<1024), and CUE ranges', () => {
  // Single impulse at bin 7
  const impulse = Array.from({length: 16}, (_, i) => i === 7 ? [0, 0.95, 0.24] : [0, 0, 0]);
  const dImpulse = glassHelpers.decodeWaveformSpine(makeReady(impulse));
  assert.ok(dImpulse);
  assert.equal(dImpulse.bins, 16);
  assert.equal(dImpulse.hasSignal, true);
  assert.ok(Math.abs(dImpulse.samples[7 * 3 + 1] - 0.95) < 1e-6);
  assert.equal(dImpulse.samples[6 * 3 + 1], 0);

  // Anti-phase stereo (must NOT cancel to zero)
  const antiPhase = Array.from({length: 8}, () => [-0.9, 0.9, 0.9]);
  const dAnti = glassHelpers.decodeWaveformSpine(makeReady(antiPhase));
  assert.ok(dAnti);
  assert.equal(dAnti.hasSignal, true);
  assert.ok(Math.abs(dAnti.samples[0] + 0.9) < 1e-6);
  assert.ok(Math.abs(dAnti.samples[1] - 0.9) < 1e-6);
  assert.ok(Math.abs(dAnti.samples[2] - 0.9) < 1e-6);

  // Silence
  const silence = Array.from({length: 32}, () => [0, 0, 0]);
  const dSilence = glassHelpers.decodeWaveformSpine(makeReady(silence));
  assert.ok(dSilence);
  assert.equal(dSilence.hasSignal, false);
  assert.equal(dSilence.maxAbs, 0);

  // Over-full-scale float (> 1.0 preserved without clamping)
  const overFs = [[-1.35, 1.48, 0.92], [-0.5, 0.6, 0.4]];
  const dOver = glassHelpers.decodeWaveformSpine(makeReady(overFs));
  assert.ok(dOver);
  assert.ok(dOver.maxAbs > 1.47);
  assert.ok(Math.abs(dOver.samples[1] - 1.48) < 1e-5);

  // Short clip (< 1024 frames) and distinct adjacent CUE subtrack bin counts
  const cue1 = glassHelpers.decodeWaveformSpine(makeReady(Array.from({length: 128}, () => [-0.4, 0.4, 0.25])));
  const cue2 = glassHelpers.decodeWaveformSpine(makeReady(Array.from({length: 64}, () => [-0.7, 0.7, 0.5])));
  assert.equal(cue1.bins, 128);
  assert.equal(cue1.byteLength, 1536);
  assert.equal(cue2.bins, 64);
  assert.equal(cue2.byteLength, 768);
});

test('waveform-spine-malformed-payloads: rejects malformed base64, length mismatch, NaN/Inf, min>max, rms<0, bad sha256 without drawing', async t => {
  const valid = makeReady([[-0.5, 0.5, 0.3]]);
  assert.equal(glassHelpers.decodeWaveformSpine(null), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, status: 'pending'}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, bins: 0}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, bins: 1025}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, bins: 1.5}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, bins: 2}), null); // byte length mismatch
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, dataBase64: ''}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, dataBase64: '!!!invalid!!!'}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, dataBase64: valid.dataBase64 + '\n'}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, dataBase64: 'AA=A'}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, dataBase64: 'A==='}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, dataBase64: 'AB=='}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, sha256: 'not-a-sha'}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, sha256: undefined}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, sha256: null}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, sha256: '0'.repeat(64)}), null);
  assert.equal(glassHelpers.decodeWaveformSpine({...valid, sha256: valid.sha256.toUpperCase()}), null);
  const tampered = makeReady([[-0.5, 0.5, 0.25]]);
  assert.equal(glassHelpers.decodeWaveformSpine({...tampered, sha256: valid.sha256}), null);
  assert.equal(glassHelpers.decodeWaveformSpine(makeReady([[NaN, 0.5, 0.2]])), null);
  assert.equal(glassHelpers.decodeWaveformSpine(makeReady([[-0.5, Infinity, 0.2]])), null);
  assert.equal(glassHelpers.decodeWaveformSpine(makeReady([[-Infinity, 0.5, 0.2]])), null);
  assert.equal(glassHelpers.decodeWaveformSpine(makeReady([[0.6, 0.4, 0.2]])), null); // min > max
  assert.equal(glassHelpers.decodeWaveformSpine(makeReady([[-0.5, 0.5, -0.01]])), null); // rms < 0

  const h = await bootRenderer(t, {
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {'hifi:getWaveform': () => makeReady([[-0.5, 0.5, -0.2]])}
  });
  const state = h.runtime.glass.getWaveformSpineState();
  assert.equal(state.status, 'invalid');
  assert.equal(state.reason, 'malformed');
  assert.equal(state.active, false);
  const canvas = h.$('waveSeek').querySelector('.waveform-spine-canvas');
  assert.equal(canvas, null);
  assert.equal(h.$('footerWave').style.opacity, '');
});

test('waveform-spine-dsd-unsupported: dsd tracks never request compute or draw fake waveform', async t => {
  const h = await bootRenderer(t, {
    settings: {appearance: {showWaveformSpine: true}},
    player: makeBasePlayer({
      currentTrackId: 'dsd1',
      currentTrack: {id: 'dsd1', title: 'DSD Track', codec: 'DSD64', path: 'D:\\Music\\d.dsf', sampleRate: 2822400, bitsPerSample: 1, channels: 2, duration: 180},
      dsdTransport: {mode: 'dop', rate: 2822400}
    })
  });
  const waveCalls = h.ipcCalls.filter(([ch]) => ch === 'hifi:getWaveform');
  assert.equal(waveCalls.length, 0);
  const st = h.runtime.glass.getWaveformSpineState();
  assert.equal(st.status, 'unsupported');
  assert.equal(st.reason, 'dsd');
  assert.equal(st.active, false);
  assert.equal(h.$('waveSeek').querySelector('.waveform-spine-canvas'), null);
  assert.equal(h.$('footerWave').style.opacity, '');

  // Command palette hides generate command for DSD
  h.runtime.commandPalette.open();
  h.$('commandPaletteInput').value = '波形';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  assert.equal(h.$('commandPaletteList').textContent.includes('生成当前曲目波形书脊'), false);
  h.runtime.commandPalette.close(false);

  // Context menu inside listening room indicates DSD unsupported and hides generate
  h.runtime.features.enterImmersive();
  await flush(8);
  h.$('waveSeek').dispatchEvent(new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 200, clientY: 718}));
  assert.equal(h.$('stillContextMenu').textContent.includes('DSD 不支持波形书脊'), true);
  assert.equal(h.$('stillContextMenu').textContent.includes('按需生成波形书脊'), false);

  // Backend returning unsupported for a PCM-looking track is handled identically
  const h2 = await bootRenderer(t, {
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {'hifi:getWaveform': () => ({status: 'unsupported', reason: 'dsd'})}
  });
  assert.equal(h2.runtime.glass.getWaveformSpineState().status, 'unsupported');
  assert.equal(h2.runtime.glass.getWaveformSpineState().active, false);
  assert.equal(h2.$('waveSeek').querySelector('.waveform-spine-canvas'), null);
});

test('waveform-spine-pending-unavailable-and-mutual-exclusion: pending poll, disabled env, Peak+RMS geometry, negative peak, silence, and spectrum pause', async t => {
  // Environment disabled (STILL_WAVEFORM_SPINE=0)
  let specCalls = 0;
  const hDisabled = await bootRenderer(t, {
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': () => ({status: 'unavailable', reason: 'disabled'}),
      'player:spectrum': () => { specCalls++; return {available: false, status: 'idle'}; }
    }
  });
  assert.equal(hDisabled.runtime.glass.getWaveformSpineState().status, 'unavailable');
  assert.equal(hDisabled.runtime.glass.getWaveformSpineState().reason, 'disabled');
  assert.equal(hDisabled.$('waveSeek').querySelector('.waveform-spine-canvas'), null);
  assert.equal(hDisabled.$('footerWave').style.opacity, '');

  // Pending -> poll -> ready with mutual exclusion against live spectrum
  const timers = createFakeTimers();
  let polls = 0;
  const payloadBins = Array.from({length: 10}, (_, i) => i === 2 ? [-1.5, 1.5, 0.9] : i === 5 ? [-0.8, -0.6, 0.0] : [0, 0, 0]);
  const h = await bootRenderer(t, {
    timers,
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': p => {
        polls++;
        if (polls === 1) return {status: 'pending', requestId: 'req-p1'};
        assert.equal(p.requestCompute, false);
        return makeReady(payloadBins);
      },
      'player:spectrum': () => ({available: false, status: 'idle'})
    }
  });
  assert.equal(h.runtime.glass.getWaveformSpineState().status, 'pending');
  timers.fireAtLeast(220);
  await flush(20);
  const st = h.runtime.glass.getWaveformSpineState();
  assert.equal(st.status, 'ready');
  assert.equal(st.active, true);
  assert.equal(st.bins, 10);
  const canvas = h.$('waveSeek').querySelector('.waveform-spine-canvas');
  assert.ok(canvas);
  assert.equal(canvas.dataset.source, 'pcm-source');
  assert.equal(canvas.dataset.active, 'true');
  assert.equal(canvas.classList.contains('spectrum-empty'), false);
  assert.equal(h.$('footerWave').style.opacity, '0');
  assert.equal(h.$('footerWavePlayed').style.opacity, '0');

  // Verify over-full-scale peak stays within canvas bounds and negative-only peak draws below centerY (height 36 -> center 18)
  const drawRects = canvas._mockCtx.ops.filter(o => o.op === 'fillRect');
  assert.ok(drawRects.length >= 2);
  for (const r of drawRects) {
    assert.ok(r.y >= 0 && r.y + r.h <= 36 + 0.01, `Bar out of bounds: y=${r.y} h=${r.h}`);
  }
  const negBars = drawRects.filter(r => r.x >= 190 && r.x <= 215 && r.h > 1);
  assert.ok(negBars.length >= 1 && negBars.every(r => r.y > 18), `Expected negative-only peak below centerY=18, got ${JSON.stringify(negBars)}`);

  // Progress split draws both played and unplayed clipped segments
  canvas._mockCtx.ops.length = 0;
  h.runtime.glass.seekProgressChanged(0.5);
  const clips = canvas._mockCtx.ops.filter(o => o.op === 'clip');
  assert.equal(clips.length, 2);
  assert.equal(clips[0].clipRect.x, 0);
  assert.equal(clips[0].clipRect.w, 200);
  assert.equal(clips[1].clipRect.x, 200);
  assert.equal(clips[1].clipRect.w, 200);

  // Silence draws only the baseline hairline
  const hSil = await bootRenderer(t, {
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {'hifi:getWaveform': () => makeReady(Array.from({length: 16}, () => [0, 0, 0]))}
  });
  const silCanvas = hSil.$('waveSeek').querySelector('.waveform-spine-canvas');
  const silRects = silCanvas._mockCtx.ops.filter(o => o.op === 'fillRect');
  assert.equal(silRects.length, 1, 'Silence should draw only baseline hairline');
  assert.equal(silRects[0].h, 1);

  // Turning showWaveformSpine off hides canvas and restores baseline
  const specBeforeOff = specCalls;
  await h.runtime.glass.toggleWaveformSpine(false);
  await flush(10);
  assert.equal(h.runtime.glass.getWaveformSpineState().active, false);
  assert.equal(canvas.classList.contains('spectrum-empty'), true);
  assert.equal(h.$('footerWave').style.opacity, '');
  assert.ok(specCalls >= specBeforeOff);
});

test('waveform-spine-restricted-modes: readOnly, recovered, persistUIState=false, player.readOnly never send write/compute/cancel IPC', async t => {
  const cases = [
    {name: 'library-readOnly', libraryStatus: {readOnly: true}},
    {name: 'library-recovered', libraryStatus: {readOnly: false, recovered: true}},
    {name: 'persistUIState-false', capabilities: {persistUIState: false}},
    {name: 'player-readOnly', player: makeBasePlayer({readOnly: true})}
  ];
  for (const tc of cases) {
    const h = await bootRenderer(t, {
      settings: {appearance: {showWaveformSpine: true}},
      libraryStatus: tc.libraryStatus || {readOnly: false},
      capabilities: tc.capabilities || {},
      player: tc.player,
      ipcOverrides: {'hifi:getWaveform': () => makeReady([[-0.4, 0.4, 0.25]])}
    });
    assert.equal(h.runtime.glass.getWaveformSpineState().restricted, true, tc.name);
    // Read-only memory cache hit still renders cleanly
    assert.equal(h.runtime.glass.getWaveformSpineState().active, true, tc.name);

    // Try toggle / generate / direct tryInvoke guard
    assert.equal(await h.runtime.glass.toggleWaveformSpine(false), false, tc.name);
    assert.equal(h.runtime.glass.requestCurrentWaveformSpine(), false, tc.name);
    const guardCancel = await h.runtime.app.tryInvoke('hifi:cancelWaveform', {requestId: 'x'}, {quiet: true});
    assert.equal(guardCancel.ok, false, tc.name);
    assert.equal(guardCancel.code, 'WAVEFORM_RESTRICTED', tc.name);
    const guardCompute = await h.runtime.app.tryInvoke('hifi:getWaveform', {trackId: 't1', requestCompute: true}, {quiet: true});
    assert.equal(guardCompute.ok, false, tc.name);
    const guardSetting = await h.runtime.app.tryInvoke('settings:update', {patch: {appearance: {showWaveformSpine: false}}}, {quiet: true});
    assert.equal(guardSetting.ok, false, tc.name);

    // Command palette hides waveform write/compute commands
    h.runtime.commandPalette.open();
    h.$('commandPaletteInput').value = '波形';
    h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
    assert.equal(h.$('commandPaletteList').textContent.includes('波形书脊'), false, tc.name);
    h.runtime.commandPalette.close(false);

    // Context menu disables toggle and hides generate
    h.runtime.features.enterImmersive();
    await flush(6);
    h.$('waveSeek').dispatchEvent(new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 200, clientY: 718}));
    assert.equal(h.$('stillContextMenu').textContent.includes('受限只读模式'), true, tc.name);
    assert.equal(h.$('stillContextMenu').textContent.includes('按需生成波形书脊'), false, tc.name);
    const toggleBtn = h.$('stillContextMenu').querySelectorAll('.ctx-item').find(b => b.textContent.includes('波形书脊') && b.textContent.includes('关闭'));
    assert.equal(toggleBtn.disabled, true, tc.name);

    // Switch track and dispose: zero cancelWaveform, zero requestCompute:true, zero settings:update
    h.emit('player', makeBasePlayer({revision: 5, readOnly: tc.name === 'player-readOnly', currentTrackId: 't2', currentTrack: {id: 't2', title: 'Track B', codec: 'flac', path: 'D:\\Music\\b.flac', duration: 100}}));
    await flush(10);
    h.runtime.dispose();

    const waveGets = h.ipcCalls.filter(([ch]) => ch === 'hifi:getWaveform');
    assert.ok(waveGets.every(([, p]) => p.requestCompute === false), `${tc.name}: forbidden requestCompute:true`);
    assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelWaveform').length, 0, `${tc.name}: forbidden hifi:cancelWaveform`);
    assert.equal(h.ipcCalls.filter(([ch, p]) => ch === 'settings:update' && p?.patch?.appearance && Object.hasOwn(p.patch.appearance, 'showWaveformSpine')).length, 0, `${tc.name}: forbidden settings:update`);
  }

  // Dynamic transition from normal in-flight request into restricted mode MUST NOT call hifi:cancelWaveform
  let resolvePre;
  const hDyn = await bootRenderer(t, {
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {'hifi:getWaveform': () => new Promise(resolve => { resolvePre = resolve; })}
  });
  hDyn.emit('library', {
    tracks: [{id: 't1', title: 'Track A', codec: 'flac', path: 'D:\\Music\\a.flac', duration: 100}],
    playlists: [], folders: ['D:\\Music'], revision: 2,
    eventCursors: {library: {streamId: STREAM_LIB, sequence: 2}, metadata: {streamId: STREAM_META, sequence: 1}},
    status: {readOnly: true}
  });
  await flush(8);
  assert.equal(hDyn.runtime.glass.getWaveformSpineState().restricted, true);
  resolvePre({status: 'pending', requestId: 'pre-restrict-1'});
  await flush(8);
  assert.equal(hDyn.ipcCalls.filter(([ch]) => ch === 'hifi:cancelWaveform').length, 0);
});

test('waveform-spine-lru-stale-and-1000-switches: LRU <=3/48KiB, stale callbacks dropped, 1000 switches leak nothing', async t => {
  const fullBins = Array.from({length: 1024}, () => [-0.5, 0.5, 0.3]);
  const fullPayload = makeReady(fullBins); // 12288 B
  const fetched = [];
  const cancelled = [];
  const timers = createFakeTimers();
  const ctrl = glassHelpers.createWaveformSpineController({
    fetchWaveform: p => { fetched.push(p); return Promise.resolve(fullPayload); },
    cancelWaveform: p => { cancelled.push(p); },
    schedule: timers.setTimeout,
    cancel: timers.clearTimeout
  });
  for (const id of ['t1', 't2', 't3']) {
    ctrl.update({enabled: true, restricted: false, trackId: id, isDsd: false});
    await flush(4);
  }
  assert.equal(ctrl.snapshot().cacheSize, 3);
  assert.equal(ctrl.snapshot().cacheBytes, 3 * 12288);
  // Hit t1 without re-fetching
  const beforeHit = fetched.length;
  ctrl.update({enabled: true, restricted: false, trackId: 't1', isDsd: false});
  assert.equal(fetched.length, beforeHit);
  // Add t4 -> evicts t2 (LRU)
  ctrl.update({enabled: true, restricted: false, trackId: 't4', isDsd: false});
  await flush(4);
  assert.equal(ctrl.snapshot().cacheSize, 3);
  assert.ok(ctrl.snapshot().cacheBytes <= 49152);
  const beforeT2 = fetched.length;
  ctrl.update({enabled: true, restricted: false, trackId: 't2', isDsd: false});
  await flush(4);
  assert.equal(fetched.length, beforeT2 + 1, 't2 should have been evicted');
  assert.equal(cancelled.length, 0);
  ctrl.dispose();

  // 1000 rapid track switches with unresolved async promises in full renderer
  const deferreds = [];
  const h = await bootRenderer(t, {
    timers,
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': p => new Promise(resolve => { deferreds.push({trackId: p.trackId, resolve}); })
    }
  });
  for (let i = 0; i < 1000; i++) {
    const id = `rapid-${i}`;
    h.emit('player', makeBasePlayer({revision: 10 + i, currentTrackId: id, currentTrack: {id, title: id, codec: 'flac', path: `D:\\Music\\${id}.flac`, duration: 60}}));
  }
  await flush(6);
  // Resolve stale first request as pending -> triggers cancelWaveform with stale requestId, does NOT overwrite active
  deferreds[0].resolve({status: 'pending', requestId: 'stale-0'});
  // Resolve latest request as ready
  deferreds[deferreds.length - 1].resolve(makeReady([[-0.6, 0.6, 0.4]]));
  await flush(10);
  // Resolve a few stale ready payloads afterwards -> discarded
  deferreds[1].resolve(makeReady([[-0.9, 0.9, 0.8]]));
  await flush(10);

  const st = h.runtime.glass.getWaveformSpineState();
  assert.equal(st.trackId, 'rapid-999');
  assert.equal(st.status, 'ready');
  assert.equal(st.cacheSize, 1);
  assert.ok(st.cacheBytes <= 49152);
  assert.equal(h.$('waveSeek').querySelectorAll('.waveform-spine-canvas').length, 1);
  assert.equal(h.observers.filter(o => !o.disconnected && o.targets.includes(h.$('waveSeek'))).length, 1);
  assert.ok(h.ipcCalls.some(([ch, p]) => ch === 'hifi:cancelWaveform' && p?.requestId === 'stale-0'));

  h.runtime.dispose();
  assert.equal(h.$('waveSeek').querySelectorAll('.waveform-spine-canvas').length, 0);
  assert.equal(h.observers.filter(o => !o.disconnected && o.targets.includes(h.$('waveSeek'))).length, 0);
  assert.equal(timers.pendingCount(), 0);
});

test('waveform-spine-ab-menu-themes-360x640-budgets: A-B coexistence, 3 themes, 360x640 portrait, zero bloat, and hard budgets', async t => {
  const h = await bootRenderer(t, {
    settings: {appearance: {showWaveformSpine: true, theme: 'obsidian'}},
    ipcOverrides: {'hifi:getWaveform': () => makeReady([[-0.6, 0.6, 0.35], [-0.3, 0.3, 0.2]])}
  });
  const waveSeek = h.$('waveSeek');
  const canvas = waveSeek.querySelector('.waveform-spine-canvas');
  assert.ok(canvas);

  // Outside listening room, right-click does NOT hijack context menu (preserves v14-pr3 contract)
  const evOutside = new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 200, clientY: 718});
  waveSeek.dispatchEvent(evOutside);
  assert.equal(evOutside.defaultPrevented, false);
  assert.equal(h.$('stillContextMenu').hidden, true);

  // Enter listening room, trigger A-B overlay, verify .waveform-spine-canvas stays BEFORE #abLoopOverlay
  h.runtime.features.enterImmersive();
  h.emit('player', makeBasePlayer({
    revision: 2,
    abLoop: {phase: 'marked', paused: false, loopRevision: 1, aFrame: 48000, bFrame: null, crossfadeFrames: 0, effectivePeriodFrames: 0, sampleRate: 48000, processing: false, bitPerfect: null}
  }));
  await flush(8);
  const abOverlay = h.$('abLoopOverlay');
  assert.ok(abOverlay);
  assert.ok(waveSeek.children.indexOf(canvas) < waveSeek.children.indexOf(abOverlay), 'waveform canvas must sit before #abLoopOverlay');

  // Inside listening room, context menu coexists with A-B items
  waveSeek.dispatchEvent(new h.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 200, clientY: 718}));
  const menuText = h.$('stillContextMenu').textContent;
  assert.equal(menuText.includes('标记 A 点'), true);
  assert.equal(menuText.includes('清除 A-B 循环'), true);
  assert.equal(menuText.includes('关闭波形书脊'), true);
  assert.equal(menuText.includes('按需生成波形书脊'), true);

  // Command palette toggle command works in normal mode
  h.runtime.commandPalette.open();
  h.$('commandPaletteInput').value = '波形';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  assert.equal(h.$('commandPaletteList').textContent.includes('波形书脊：关闭'), true);
  assert.equal(h.$('commandPaletteList').textContent.includes('生成当前曲目波形书脊'), true);
  h.runtime.commandPalette.close(false);

  // Switch across 3 themes and verify palette updates on canvas
  h.runtime.features.leaveImmersive();
  canvas._mockCtx.ops.length = 0;
  h.runtime.app.applySettings({appearance: {theme: 'paper-light', accentColor: '#A8B9FF', accentMode: 'none', showWaveformSpine: true}});
  await flush(6);
  assert.ok(canvas._mockCtx.ops.some(o => o.op === 'fillRect' && o.fillStyle === 'rgba(23, 25, 31, 0.48)'));

  canvas._mockCtx.ops.length = 0;
  h.runtime.app.applySettings({appearance: {theme: 'warm-studio', accentColor: '#A8B9FF', accentMode: 'none', showWaveformSpine: true}});
  await flush(6);
  assert.ok(canvas._mockCtx.ops.some(o => o.op === 'fillRect' && o.fillStyle === 'rgba(246, 242, 234, 0.56)'));

  canvas._mockCtx.ops.length = 0;
  h.runtime.app.applySettings({appearance: {theme: 'obsidian', accentColor: '#A8B9FF', accentMode: 'none', showWaveformSpine: true}});
  await flush(6);
  assert.ok(canvas._mockCtx.ops.some(o => o.op === 'fillRect' && o.fillStyle === 'rgba(214, 219, 229, 0.54)'));

  // 360x640 portrait viewport
  h.win.innerWidth = 360;
  h.win.innerHeight = 640;
  waveSeek._mockRect = {left: 16, top: 580, right: 344, bottom: 616, width: 328, height: 36};
  canvas._mockCtx.ops.length = 0;
  h.runtime.glass.updateLayout();
  assert.equal(h.doc.body.dataset.layout, 'portrait');
  assert.equal(canvas.width, 656); // 328 * dpr 2
  assert.equal(canvas.height, 72); // 36 * dpr 2
  for (const r of canvas._mockCtx.ops.filter(o => o.op === 'fillRect')) {
    assert.ok(r.x >= 0 && r.x + r.w <= 328.01, `Portrait bar overflowed: x=${r.x} w=${r.w}`);
  }

  // Zero bloat checks
  assert.equal(h.$('localNavigation').querySelectorAll('.nav-item').length, 4);
  const extraButtons = h.doc.querySelector('.player-extras').querySelectorAll('button').filter(b => !h.$('orderMenu').contains(b)).map(b => b.id);
  assert.deepEqual(extraButtons, ['signalPathPill', 'orderTrigger', 'footerQueueButton', 'volumeMute']);

  // Hard budgets & CSS locks
  const appSource = fs.readFileSync(path.join(RENDERER_DIR, 'app.js'), 'utf8');
  assert.ok(appSource.split('\n').length < 3400, `app.js lines=${appSource.split('\n').length}`);
  const cssFiles = fs.readdirSync(RENDERER_DIR).filter(f => f.endsWith('.css')).sort();
  const totalCssBytes = cssFiles.reduce((sum, name) => sum + fs.statSync(path.join(RENDERER_DIR, name)).size, 0);
  assert.ok(totalCssBytes <= 92928, `CSS bytes=${totalCssBytes}`);
  const roomCss = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
  assert.equal(roomCss.split(/\r?\n/)[817], '.lab-history-note.is-stale{color:var(--hifi-warn,var(--ar))}');
  assert.match(roomCss, /\.spectrum-canvas,\.waveform-spine-canvas\{[^}]*pointer-events:none[^}]*z-index:1/);
});

test('waveform-spine-same-path-replace-and-manual-bypass: assetId change and manual compute bypass stale renderer cache', async t => {
  let peak = 0.25;
  let fetchCount = 0;
  const h = await bootRenderer(t, {
    tracks: [
      {id: 't1', assetId: 'ast1_old', title: 'Track A', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac', valid: true, supported: true},
      {id: 't2', assetId: 'ast1_t2', title: 'Track B', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\b.flac', valid: true, supported: true}
    ],
    player: makeBasePlayer({
      currentTrackId: 't1',
      currentTrack: {id: 't1', assetId: 'ast1_old', title: 'Track A', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac', valid: true, supported: true}
    }),
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': p => {
        fetchCount++;
        if (p.trackId === 't2') return makeReady([[-0.4, 0.4, 0.2]]);
        return makeReady([[-peak, peak, peak * 0.6]]);
      }
    }
  });
  const canvas = h.$('waveSeek').querySelector('.waveform-spine-canvas');
  assert.ok(Math.abs(Number(canvas.dataset.maxAbs) - 0.25) < 1e-4);

  // Switch away to t2
  h.emit('player', makeBasePlayer({revision: 2, currentTrackId: 't2', currentTrack: {id: 't2', assetId: 'ast1_t2', title: 'Track B', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\b.flac'}}));
  await flush(10);

  // Same-path replace: trackId unchanged, assetId changed, peak 0.25 -> 0.875
  peak = 0.875;
  h.emit('library', {
    tracks: [
      {id: 't1', assetId: 'ast1_new', title: 'Track A', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac', valid: true, supported: true},
      {id: 't2', assetId: 'ast1_t2', title: 'Track B', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\b.flac', valid: true, supported: true}
    ],
    playlists: [], folders: ['D:\\Music'], revision: 2,
    eventCursors: {library: {streamId: STREAM_LIB, sequence: 2}, metadata: {streamId: STREAM_META, sequence: 1}},
    status: {readOnly: false}
  });
  await flush(10);
  const beforeSwitchBack = fetchCount;
  h.emit('player', makeBasePlayer({revision: 3, currentTrackId: 't1', currentTrack: {id: 't1', assetId: 'ast1_old', title: 'Track A', codec: 'flac', sampleRate: 48000, bitsPerSample: 24, channels: 2, duration: 100, path: 'D:\\Music\\a.flac'}}));
  await flush(10);
  assert.ok(fetchCount > beforeSwitchBack, 'same-path replace must bypass stale cache');
  assert.ok(Math.abs(Number(canvas.dataset.maxAbs) - 0.875) < 1e-4);

  // Explicit manual compute bypasses frontend cache even without metadata change
  peak = 0.625;
  const callsBeforeManual = h.ipcCalls.filter(([ch]) => ch === 'hifi:getWaveform').length;
  assert.equal(h.runtime.glass.requestCurrentWaveformSpine(), true);
  await flush(10);
  const waveCalls = h.ipcCalls.filter(([ch]) => ch === 'hifi:getWaveform');
  assert.equal(waveCalls.length, callsBeforeManual + 1);
  assert.equal(waveCalls[waveCalls.length - 1][1].requestCompute, true);
  assert.ok(Math.abs(Number(canvas.dataset.maxAbs) - 0.625) < 1e-4);
});

test('waveform-spine-cue-recut-eviction: same trackId CUE recut changing duration or assetId evicts cached waveform', async t => {
  let peak = 0.3;
  let calls = 0;
  const h = await bootRenderer(t, {
    tracks: [
      {id: 'cue-1', assetId: 'ast1_cue_v1', subsong: 1, title: 'CUE 1', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 180, path: 'D:\\Music\\disc.cue', valid: true, supported: true},
      {id: 'cue-2', assetId: 'ast1_cue_2', subsong: 2, title: 'CUE 2', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 120, path: 'D:\\Music\\disc.cue', valid: true, supported: true}
    ],
    player: makeBasePlayer({
      currentTrackId: 'cue-1',
      currentTrack: {id: 'cue-1', assetId: 'ast1_cue_v1', subsong: 1, title: 'CUE 1', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 180, path: 'D:\\Music\\disc.cue'}
    }),
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': p => {
        calls++;
        if (p.trackId === 'cue-2') return makeReady([[-0.2, 0.2, 0.1]]);
        return makeReady([[-peak, peak, peak * 0.5]]);
      }
    }
  });
  const canvas = h.$('waveSeek').querySelector('.waveform-spine-canvas');
  assert.ok(Math.abs(Number(canvas.dataset.maxAbs) - 0.3) < 1e-4);

  // Switch to cue-2, then incremental delta recuts cue-1 duration 180 -> 142.5
  h.emit('player', makeBasePlayer({revision: 2, currentTrackId: 'cue-2', currentTrack: {id: 'cue-2', assetId: 'ast1_cue_2', subsong: 2, title: 'CUE 2', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 120, path: 'D:\\Music\\disc.cue'}}));
  await flush(10);
  peak = 0.75;
  h.emit('library', {
    kind: 'library-delta',
    eventId: `library:${STREAM_LIB}:2`,
    baseRevision: 1,
    revision: 2,
    tracks: [{id: 'cue-1', assetId: 'ast1_cue_v1', subsong: 1, title: 'CUE 1', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 142.5, path: 'D:\\Music\\disc.cue', valid: true, supported: true}],
    removedTrackIds: []
  });
  await flush(10);
  const beforeBack = calls;
  h.emit('player', makeBasePlayer({revision: 3, currentTrackId: 'cue-1', currentTrack: {id: 'cue-1', assetId: 'ast1_cue_v1', subsong: 1, title: 'CUE 1', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 180, path: 'D:\\Music\\disc.cue'}}));
  await flush(10);
  assert.equal(calls, beforeBack + 1, 'CUE duration recut must evict stale cache');
  assert.ok(Math.abs(Number(canvas.dataset.maxAbs) - 0.75) < 1e-4);

  // Full snapshot changing assetId also evicts immediately while active
  peak = 0.9;
  const beforeAsset = calls;
  h.emit('library', {
    tracks: [
      {id: 'cue-1', assetId: 'ast1_cue_v2', subsong: 1, title: 'CUE 1', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 142.5, path: 'D:\\Music\\disc.cue', valid: true, supported: true},
      {id: 'cue-2', assetId: 'ast1_cue_2', subsong: 2, title: 'CUE 2', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 120, path: 'D:\\Music\\disc.cue', valid: true, supported: true}
    ],
    playlists: [], folders: ['D:\\Music'], revision: 3,
    eventCursors: {library: {streamId: STREAM_LIB, sequence: 3}, metadata: {streamId: STREAM_META, sequence: 1}},
    status: {readOnly: false}
  });
  await flush(10);
  assert.ok(calls > beforeAsset, 'CUE assetId change must re-fetch');
  assert.ok(Math.abs(Number(canvas.dataset.maxAbs) - 0.9) < 1e-4);
});

test('waveform-spine-slow-scan-backoff-and-timeout: 8s scan completes via backoff, >120s exits pending to retryable timeout', async t => {
  // 8-second scan completes smoothly with backoff
  const timers = createFakeTimers();
  const hSlow = await bootRenderer(t, {
    timers,
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': () => timers.now() >= 8000 ? makeReady([[-0.5, 0.5, 0.3]]) : {status: 'pending', requestId: 'slow-8s'}
    }
  });
  assert.equal(hSlow.runtime.glass.getWaveformSpineState().status, 'pending');
  for (let i = 0; i < 20 && hSlow.runtime.glass.getWaveformSpineState().status === 'pending'; i++) {
    timers.fireAtLeast(1000);
    await flush(10);
  }
  assert.equal(hSlow.runtime.glass.getWaveformSpineState().status, 'ready');
  assert.equal(hSlow.runtime.glass.getWaveformSpineState().active, true);

  // Exceeding 120s timeout exits pending cleanly into unavailable/timeout and allows retry
  const t2 = createFakeTimers();
  let timedOut = false;
  const hTimeout = await bootRenderer(t, {
    timers: t2,
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': () => timedOut ? makeReady([[-0.7, 0.7, 0.4]]) : {status: 'pending', requestId: 'stuck-1'}
    }
  });
  for (let i = 0; i < 130 && hTimeout.runtime.glass.getWaveformSpineState().status === 'pending'; i++) {
    t2.fireAtLeast(1000);
    await flush(8);
  }
  const st = hTimeout.runtime.glass.getWaveformSpineState();
  assert.equal(st.status, 'unavailable');
  assert.equal(st.reason, 'timeout');
  assert.equal(st.inFlight, false);
  assert.equal(st.pollScheduled, false);
  assert.ok(hTimeout.ipcCalls.some(([ch, p]) => ch === 'hifi:cancelWaveform' && p?.requestId === 'stuck-1'));

  // Context menu re-enables manual retry after timeout
  hTimeout.runtime.features.enterImmersive();
  await flush(6);
  hTimeout.$('waveSeek').dispatchEvent(new hTimeout.MiniEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 200, clientY: 718}));
  assert.equal(hTimeout.$('stillContextMenu').textContent.includes('波形书脊生成超时，可重试'), true);
  const retryBtn = hTimeout.$('stillContextMenu').querySelectorAll('.ctx-item').find(b => b.textContent.includes('按需生成波形书脊'));
  assert.equal(retryBtn.disabled, false);

  // Retrying succeeds
  timedOut = true;
  retryBtn.click();
  await flush(12);
  assert.equal(hTimeout.runtime.glass.getWaveformSpineState().status, 'ready');
  assert.equal(hTimeout.runtime.glass.getWaveformSpineState().active, true);

  // Hung in-flight poll >120s: independent deadline timer exits pending, cancels, enables retry, and drops late ready
  const t3 = createFakeTimers();
  let hungCalls = 0, releaseHung = null;
  const hHung = await bootRenderer(t, {
    timers: t3,
    settings: {appearance: {showWaveformSpine: true}},
    ipcOverrides: {
      'hifi:getWaveform': () => {
        hungCalls++;
        if (hungCalls === 1) return {status: 'pending', requestId: 'hung-1'};
        if (hungCalls === 2) return new Promise(resolve => { releaseHung = resolve; });
        return makeReady([[-0.8, 0.8, 0.45]]);
      }
    }
  });
  assert.equal(hHung.runtime.glass.getWaveformSpineState().status, 'pending');
  t3.fireAtLeast(180);
  await flush(6);
  assert.equal(hungCalls, 2);
  assert.equal(hHung.runtime.glass.getWaveformSpineState().inFlight, true);
  assert.equal(hHung.runtime.glass.getWaveformSpineState().pollScheduled, false);

  t3.fireAtLeast(125000);
  await flush(8);
  const hungSt = hHung.runtime.glass.getWaveformSpineState();
  assert.equal(hungSt.status, 'unavailable');
  assert.equal(hungSt.reason, 'timeout');
  assert.equal(hungSt.inFlight, false);
  assert.equal(hungSt.pollScheduled, false);
  assert.ok(hHung.ipcCalls.some(([ch, p]) => ch === 'hifi:cancelWaveform' && p?.requestId === 'hung-1'));

  // Late ready resolution after deadline MUST be discarded
  releaseHung(makeReady([[-0.5, 0.5, 0.25]]));
  await flush(10);
  assert.equal(hHung.runtime.glass.getWaveformSpineState().status, 'unavailable');
  assert.equal(hHung.runtime.glass.getWaveformSpineState().active, false);
  assert.equal(hHung.$('waveSeek').querySelector('.waveform-spine-canvas'), null);

  // Manual retry succeeds cleanly
  assert.equal(hHung.runtime.glass.requestCurrentWaveformSpine(), true);
  await flush(10);
  assert.equal(hHung.runtime.glass.getWaveformSpineState().status, 'ready');
  assert.equal(hHung.runtime.glass.getWaveformSpineState().active, true);
});

test('waveform-spine-manual-precompute-off-and-pause: manual generate keeps polling when display off & paused, then renders instantly on enable', async t => {
  const timers = createFakeTimers();
  let polls = 0;
  const h = await bootRenderer(t, {
    timers,
    settings: {appearance: {showWaveformSpine: false}},
    ipcOverrides: {
      'hifi:getWaveform': p => {
        polls++;
        if (polls === 1) { assert.equal(p.requestCompute, true); return {status: 'pending', requestId: 'manual-1'}; }
        assert.equal(p.requestCompute, false);
        if (polls === 2) return {status: 'pending', requestId: 'manual-1'};
        return makeReady([[-0.65, 0.65, 0.35]]);
      }
    }
  });
  assert.equal(h.runtime.glass.requestCurrentWaveformSpine(), true);
  await flush(10);
  assert.equal(h.runtime.glass.getWaveformSpineState().status, 'pending');
  assert.equal(h.runtime.glass.getWaveformSpineState().manualPending, true);

  // Pause the SAME track -> MUST NOT cancel manual precompute
  h.emit('player', makeBasePlayer({revision: 2, state: 'paused'}));
  await flush(10);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:cancelWaveform').length, 0);
  assert.equal(h.runtime.glass.getWaveformSpineState().pollScheduled, true);

  // Advance timers through backoff polls until ready (cached while display remains off)
  timers.fireAtLeast(180);
  await flush(10);
  assert.equal(h.runtime.glass.getWaveformSpineState().status, 'pending');
  timers.fireAtLeast(300);
  await flush(10);
  assert.equal(h.runtime.glass.getWaveformSpineState().hasCached, true);
  assert.equal(h.runtime.glass.getWaveformSpineState().active, false);
  assert.equal(h.$('waveSeek').querySelector('.waveform-spine-canvas'), null);

  // Turning display on renders immediately from cache with ZERO extra getWaveform calls
  const callsBeforeEnable = h.ipcCalls.filter(([ch]) => ch === 'hifi:getWaveform').length;
  await h.runtime.glass.toggleWaveformSpine(true);
  await flush(10);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:getWaveform').length, callsBeforeEnable);
  assert.equal(h.runtime.glass.getWaveformSpineState().active, true);
  assert.ok(h.$('waveSeek').querySelector('.waveform-spine-canvas'));

  // Switching to another track while manualPending cancels the pending manual request
  const t2 = createFakeTimers();
  const hCancel = await bootRenderer(t, {
    timers: t2,
    settings: {appearance: {showWaveformSpine: false}},
    ipcOverrides: {'hifi:getWaveform': () => ({status: 'pending', requestId: 'manual-cancel-1'})}
  });
  hCancel.runtime.glass.requestCurrentWaveformSpine();
  await flush(8);
  hCancel.emit('player', makeBasePlayer({revision: 3, currentTrackId: 't2', currentTrack: {id: 't2', title: 'Track B', codec: 'flac', path: 'D:\\Music\\b.flac', duration: 100}}));
  await flush(8);
  assert.ok(hCancel.ipcCalls.some(([ch, p]) => ch === 'hifi:cancelWaveform' && p?.requestId === 'manual-cancel-1'));
});
