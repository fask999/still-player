'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const MAIN_DIR = path.resolve(__dirname, '..', '..', 'src', 'main');
const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const TOKENS_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'tokens.css'), 'utf8');
const STYLES_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'styles.css'), 'utf8');
const ROOM_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
const DESKTOP_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'desktop-controls.css'), 'utf8');
const MEDIA_CSS = fs.readFileSync(path.join(RENDERER_DIR, 'media-enhancements.css'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(SCRIPT_FILES.map(f => [f, fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8')]));
const drawerHelpers = require(path.join(RENDERER_DIR, 'drawer.js'));
const settingsMod = require(path.join(MAIN_DIR, 'settings.js'));

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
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

  class MiniElement extends MiniEventTarget {
    constructor(tag) {
      super();
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.parentElement = null;
      this.children = [];
      this.attributes = new Map();
      const rawDataset = {};
      this.dataset = new Proxy(rawDataset, {
        get: (t, p) => t[p],
        set: (t, p, v) => {
          t[p] = String(v);
          if (typeof p === 'string') {
            const attr = 'data-' + p.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
            this.attributes.set(attr, String(v));
          }
          return true;
        },
        deleteProperty: (t, p) => {
          delete t[p];
          if (typeof p === 'string') {
            const attr = 'data-' + p.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
            this.attributes.delete(attr);
          }
          return true;
        }
      });
      this._classes = new Set();
      this._text = '';
      this._value = '';
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.tabIndex = 0;
      this.scrollTop = 0;
      this.clientHeight = 720;
      this.clientWidth = 1280;
      this.offsetWidth = 120;
      this.offsetHeight = 36;
      this.offsetLeft = 0;
      const styleMap = new Map();
      this.style = new Proxy({}, {
        get: (_t, p) => {
          if (p === 'setProperty') return (k, v) => styleMap.set(k, String(v));
          if (p === 'getPropertyValue') return k => styleMap.get(k) || '';
          if (p === 'removeProperty') return k => styleMap.delete(k);
          return styleMap.get(p) || '';
        },
        set: (_t, p, v) => { styleMap.set(p, String(v)); return true; }
      });
      this.classList = {
        add: (...cls) => cls.forEach(c => c && this._classes.add(c)),
        remove: (...cls) => cls.forEach(c => this._classes.delete(c)),
        contains: c => this._classes.has(c),
        toggle: (c, force) => {
          const next = force === undefined ? !this._classes.has(c) : Boolean(force);
          if (next) this._classes.add(c); else this._classes.delete(c);
          return next;
        }
      };
    }
    get isConnected() { let cur = this; while (cur) { if (cur === doc.body || cur === doc.documentElement) return true; cur = cur.parentElement; } return false; }
    get parentNode() { return this.parentElement; }
    get childNodes() { return this.children; }
    get firstElementChild() { return this.children[0] || null; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() { if (!this.parentElement) return null; const i = this.parentElement.children.indexOf(this); return this.parentElement.children[i + 1] || null; }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return [...this._classes].join(' '); }
    set className(v) { this._classes = new Set(String(v || '').trim().split(/\s+/).filter(Boolean)); }
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(v) { this.children.forEach(c => { c.parentElement = null; }); this.children = []; this._text = String(v ?? ''); }
    get value() {
      if (this.tagName === 'SELECT' && !this._value) {
        const opt = this.options.find(o => o.selected) || this.options[0];
        return opt ? opt.value : '';
      }
      return this._value;
    }
    set value(v) { this._value = String(v ?? ''); }
    get valueAsNumber() { return Number(this._value); }
    get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === 'class') this.className = val;
      if (k === 'hidden') this.hidden = true;
      if (k === 'disabled') this.disabled = true;
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = val;
      }
    }
    getAttribute(k) {
      if (k === 'class') return this.className;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) { this.attributes.delete(k); if (k === 'hidden') this.hidden = false; if (k === 'disabled') this.disabled = false; }
    append(...items) {
      for (const item of items) {
        if (!item) continue;
        if (item._isFragment) { this.append(...item.children); continue; }
        if (typeof item === 'string') { this._text += item; continue; }
        if (item.parentElement) item.remove();
        item.parentElement = this;
        this.children.push(item);
      }
    }
    prepend(...items) {
      for (const item of items.reverse()) {
        if (!item || typeof item === 'string') continue;
        if (item.parentElement) item.remove();
        item.parentElement = this;
        this.children.unshift(item);
      }
    }
    insertBefore(node, ref) {
      if (node._isFragment) { for (const c of [...node.children]) this.insertBefore(c, ref); return node; }
      if (node.parentElement) node.remove();
      const idx = ref ? this.children.indexOf(ref) : -1;
      node.parentElement = this;
      if (idx < 0) this.children.push(node); else this.children.splice(idx, 0, node);
      return node;
    }
    replaceChildren(...items) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this._text = '';
      this.append(...items);
    }
    remove() {
      if (!this.parentElement) return;
      const i = this.parentElement.children.indexOf(this);
      if (i >= 0) this.parentElement.children.splice(i, 1);
      this.parentElement = null;
    }
    contains(target) {
      let cur = target;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    _matchSimple(s) {
      if (!s) return false;
      if (s === '*') return true;
      const parts = s.match(/(?:^[a-z0-9-]+|#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g);
      if (!parts) return false;
      for (const p of parts) {
        if (p.startsWith('#')) { if (this.id !== p.slice(1)) return false; }
        else if (p.startsWith('.')) { if (!this._classes.has(p.slice(1))) return false; }
        else if (p.startsWith('[')) {
          const m = p.match(/^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/);
          if (!m) return false;
          const val = this.getAttribute(m[1]);
          if (m[2] !== undefined) { if (val !== m[2]) return false; }
          else if (val === null && !(m[1] === 'hidden' && this.hidden) && !(m[1] === 'disabled' && this.disabled)) return false;
        } else if (this.tagName !== p.toUpperCase()) return false;
      }
      return true;
    }
    matches(selector) {
      for (const raw of String(selector).split(',')) {
        const s = raw.trim().replace(/^:scope\s*>\s*/, '');
        if (!s) continue;
        const segments = s.split(/\s+/).filter(t => t && t !== '>');
        if (!segments.length) continue;
        if (!this._matchSimple(segments[segments.length - 1])) continue;
        let idx = segments.length - 2;
        let cur = this.parentElement;
        while (idx >= 0 && cur) {
          if (cur._matchSimple(segments[idx])) idx--;
          cur = cur.parentElement;
        }
        if (idx < 0) return true;
      }
      return false;
    }
    closest(selector) { let cur = this; while (cur) { if (cur.matches(selector)) return cur; cur = cur.parentElement; } return null; }
    querySelectorAll(selector) {
      const out = [];
      const walk = el => {
        for (const c of el.children) {
          if (c.matches(selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
    click() { this.dispatchEvent(new MiniEvent('click', {bubbles: true, cancelable: true, detail: 1})); }
    showModal() { this.open = true; }
    close() { if (this.open) { this.open = false; this.dispatchEvent(new MiniEvent('close', {bubbles: false})); } }
    getBoundingClientRect() { return {left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight}; }
    scrollTo({top = 0} = {}) { this.scrollTop = top; }
    scrollIntoView() {}
    reportValidity() { return true; }
    getContext(kind) {
      if (kind !== '2d') return null;
      return {
        save() {}, restore() {}, setTransform() {}, scale() {}, clearRect() {}, fillRect() {},
        beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, fill() {}, rect() {}, clip() {},
        fillText() {}, drawImage() {},
        createLinearGradient: () => ({addColorStop() {}})
      };
    }
  }

  const doc = new MiniEventTarget();
  doc.documentElement = new MiniElement('html');
  doc.body = new MiniElement('body');
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  doc.hidden = false;
  doc.createElement = tag => new MiniElement(tag);
  doc.createElementNS = (_ns, tag) => new MiniElement(tag);
  doc.createDocumentFragment = () => ({_isFragment: true, children: [], append(...items) { this.children.push(...items); }});
  doc.getElementById = id => {
    const stack = [doc.body];
    while (stack.length) {
      const cur = stack.shift();
      if (cur.id === id) return cur;
      stack.push(...cur.children);
    }
    return null;
  };
  doc.querySelectorAll = sel => doc.body.querySelectorAll(sel);
  doc.querySelector = sel => doc.body.querySelector(sel);

  // Parse body elements from index.html
  const bodyMatch = htmlSource.match(/<body([^>]*)>([\s\S]*)<\/body>/i);
  if (bodyMatch) {
    const voidTags = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'use', 'path', 'circle', 'rect', 'ellipse']);
    const stack = [doc.body];
    const tokenRe = /<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(bodyMatch[2]))) {
      if (m[1]) {
        if (stack.length > 1) stack.pop();
      } else if (m[2]) {
        const tag = m[2].toLowerCase();
        const el = new MiniElement(tag);
        const attrStr = m[3] || '';
        const selfClosing = attrStr.trim().endsWith('/') || voidTags.has(tag);
        const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(attrStr))) {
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
  return {MiniEvent, MiniElement, doc};
}

async function bootRenderer(t, {tracks, player, settings, ipcOverrides = {}} = {}) {
  const {MiniEvent, MiniElement, doc} = createDomEnv(HTML_SOURCE);
  const sampleTracks = tracks || [
    {id: 't1', title: 'Moonlight Sonata', artist: 'Beethoven', album: 'Masterpiece', albumArtist: 'Beethoven', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 312, discNumber: 1, trackNumber: 1, year: 2024, genre: 'Classical', path: 'D:\\Music\\01.flac', valid: true, supported: true},
    {id: 't2', title: 'DSD Nocturne', artist: 'Chopin', album: 'DSD Collection', albumArtist: 'Chopin', codec: 'dsd', sampleRate: 5644800, bitsPerSample: 1, channels: 2, duration: 240, discNumber: 1, trackNumber: 1, year: 2023, genre: 'Classical', path: 'D:\\Music\\02.dsf', valid: true, supported: true},
    {id: 't3', title: 'Disc Two Prelude', artist: 'Beethoven', album: 'Masterpiece', albumArtist: 'Beethoven', codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 198, discNumber: 2, trackNumber: 1, year: 2024, genre: 'Classical', source: 'cue', subsong: 1, path: 'D:\\Music\\disc2.cue', valid: true, supported: true}
  ];
  const samplePlayer = player || {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
    position: 30, duration: 312, volume: 1, currentTrackId: 't1', currentTrack: sampleTracks[0],
    output: {mode: 'wasapi-exclusive', name: 'Topping DX5 II'},
    signalPath: {mode: 'wasapi-exclusive', source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2}},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none',
      source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      output: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 32, containerBits: 32, channels: 2},
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
    },
    pcmProcessing: {srcApplied: false, outputOverFullScaleSamples: '0', processedFrames: '0'},
    playbackOrders: [{id: 0, name: '默认'}, {id: 1, name: '随机播放'}],
    playbackOrder: {id: 0, name: '默认'}
  };
  let liveSettings = settings || {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView: 'library', showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true}
  };

  const ipcCalls = [];
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: {
        tracks: sampleTracks,
        playlists: [{id: 'pl1', name: 'Favorites', trackIds: ['t1', 't2']}],
        folders: [],
        revision: 1,
        eventCursors: {
          library: {streamId: '11111111-1111-4111-8111-111111111111', sequence: 1},
          metadata: {streamId: '22222222-2222-4222-8222-222222222222', sequence: 1}
        },
        status: {readOnly: false}
      },
      player: samplePlayer,
      settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dx5', name: 'Topping DX5 II'}}}},
      capabilities: {persistUIState: true, spectrum: true, exportDiagnostics: true},
      selectedSource: 'local'
    })],
    ['queue:list', () => ({selectionToken: 'tok-q1', items: [{index: 0, trackId: 't2', title: 'DSD Nocturne', artist: 'Chopin'}]})],
    ['player:context', () => ({status: 'ready', source: 'local', contextId: 'ctx1', generation: 1, currentIndex: 0, selectionToken: 'tok-c1', capabilities: {select: true, predictNeighbors: true}, items: [{index: 0, key: 'k0', trackId: 't1', title: 'Moonlight Sonata', artist: 'Beethoven', playable: true}, {index: 1, key: 'k1', trackId: 't2', title: 'DSD Nocturne', artist: 'Chopin', playable: true}]})],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dx5', name: 'Topping DX5 II', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dx5', name: 'Topping DX5 II', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, abxSupported: true, pcmProcessingSupported: true, precisionPolicySupported: true, precisionPolicy: 'preserve', pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}}})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'Topping DX5 II'}})],
    ['app:restoreInfo', () => ({dataDir: 'D:\\STILL\\data'})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'ready', kind: 'line', offsetMs: 0, lines: [{startMs: 0, endMs: 5000, text: 'Hello', translation: '你好'}]})],
    ['lyrics:offset', p => ({trackId: p.trackId, offsetMs: p.offsetMs, offsetCommitted: true})],
    ['settings:update', p => {
      for (const [sec, vals] of Object.entries(p.patch || {})) liveSettings = {...liveSettings, [sec]: {...liveSettings[sec], ...vals}};
      return liveSettings;
    }],
    ['hifi:analyze', () => ({
      source: {container: 'FLAC', format: 'S24LE', rate: 96000, validBits: 24, channels: 2},
      measurement: {frames: 960000}, integratedLufs: -14.2, samplePeakDbfs: -1.1, truePeakDbtp: -0.9, crestFactorDb: 13.1,
      fullScaleSamples: 0, clippedSamples: 0,
      spectrum: {bands: [{minHz: 20, maxHz: 250, fraction: 0.32}, {minHz: 250, maxHz: 2000, fraction: 0.45}, {minHz: 2000, maxHz: 20000, fraction: 0.23}]}
    })],
    ['hifi:compare', () => ({
      status: 'different', offsetFrames: 0, overlapFrames: 441000, differingFrames: 120, differingFrameRate: 0.00027,
      peakDifference: 1e-4, rmsDifference: 2e-5, a: {source: {rate: 44100}}, b: {source: {rate: 44100}}
    })],
    ['hifi:abxStart', () => ({status: 'active', sessionId: 'abx-1', trial: 1, plannedTrials: 4})],
    ['hifi:abxPreview', p => ({accepted: true, choice: p.choice})],
    ['hifi:abxAnswer', p => p.trial >= 4 ? ({status: 'closing', sessionId: p.sessionId}) : ({status: 'active', sessionId: p.sessionId, trial: p.trial + 1, plannedTrials: 4})],
    ['hifi:abxFinish', () => ({status: 'finished', sessionId: 'abx-1', result: {plannedTrials: 4, completedTrials: 4, correctCount: 4, pValue: 0.0625, trials: [{answer: 'A', x: 'A'}]}})],
    ['hifi:abxCancel', () => ({released: true})],
    ['hifi:cancelAnalysis', () => ({canceled: true})]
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
    getComputedStyle: () => ({opacity: '1', transform: 'none', gridTemplateColumns: '180px 180px 180px'}),
    Intl, URL, console,
    still: {
      invoke: async (ch, payload = {}) => { ipcCalls.push([ch, payload]); return handlers.get(ch)?.(payload) ?? null; },
      on: () => () => {}
    }
  };
  win.window = win;
  const ctx = vm.createContext(win);
  for (const file of SCRIPT_FILES) {
    vm.runInContext(SCRIPTS[file], ctx, {filename: path.join(RENDERER_DIR, file)});
  }
  doc.dispatchEvent(new MiniEvent('DOMContentLoaded'));
  await flush(12);
  t.after(() => { try { win.StillRuntime?.dispose?.(); } catch {} });
  return {win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime, ipcCalls, MiniEvent};
}

test('KPI-1: Design System 2.0 tokens, 3 themes, true-color defaults, and >= 45% CSS weight reduction', () => {
  for (const token of ['--surface-canvas', '--surface-elevated', '--ink-primary', '--hifi-bitperfect', '--hifi-dsd', '--hifi-src', '--hifi-warn', '--hifi-clip']) {
    assert.ok(TOKENS_CSS.includes(token), `Missing token ${token}`);
  }
  assert.match(TOKENS_CSS, /body\[data-theme="warm-studio"\]/);
  assert.match(TOKENS_CSS, /body\[data-theme="paper-light"\]/);

  const totalCssBytes = Buffer.byteLength(TOKENS_CSS + STYLES_CSS + ROOM_CSS + DESKTOP_CSS + MEDIA_CSS, 'utf8');
  const legacyBytes = 165 * 1024;
  const reduction = 1 - totalCssBytes / legacyBytes;
  assert.ok(reduction >= 0.45, `Expected >=45% CSS reduction, got ${(reduction * 100).toFixed(1)}% (${totalCssBytes} bytes)`);

  assert.equal(settingsMod.DEFAULTS.appearance.accentMode, 'none');
  assert.equal(settingsMod.DEFAULTS.appearance.theme, 'obsidian');
  assert.equal(settingsMod.DEFAULTS.appearance.showAudioSpecs, true);
});

test('KPI-2: Signal Path classification accurately distinguishes Bit-Perfect, DSD, SRC, Warn, Shared & Idle', () => {
  const track = {codec: 'flac', sampleRate: 96000, bitsPerSample: 24};
  const basePlayer = {
    source: 'local', available: true, state: 'playing',
    output: {mode: 'wasapi-exclusive'},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none',
      source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 32, containerBits: 32, channels: 2},
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
    },
    pcmProcessing: {srcApplied: false, outputOverFullScaleSamples: '0', processedFrames: '0'}
  };
  const bp = drawerHelpers.classifySignalPath(basePlayer, track);
  assert.equal(bp.quality, 'bitperfect');
  assert.equal(bp.bitPerfectVolume, true);

  const dsd = drawerHelpers.classifySignalPath({...basePlayer, dsdTransport: {route: 'asio', bitRate: 5644800, callbackBufferFrames: 512}}, track);
  assert.equal(dsd.quality, 'dsd');
  assert.match(dsd.pill, /DSD128.*ASIO/);

  const src = drawerHelpers.classifySignalPath({...basePlayer, pcmProcessing: {srcApplied: true, sourceRate: 44100, outputRate: 96000, outputOverFullScaleSamples: '0'}}, track);
  assert.equal(src.quality, 'src');

  const warn = drawerHelpers.classifySignalPath({...basePlayer, submittedSignalPath: {...basePlayer.submittedSignalPath, precisionLoss: 'integer-narrowing'}}, track);
  assert.equal(warn.quality, 'warn');

  const shared = drawerHelpers.classifySignalPath({source: 'local', available: true, state: 'playing', output: {mode: 'default'}}, track);
  assert.equal(shared.quality, 'shared');
  assert.equal(shared.bitPerfectVolume, false);

  const idle = drawerHelpers.classifySignalPath({source: 'local', available: true, state: 'stopped'}, track);
  assert.equal(idle.quality, 'idle');
});

test('KPI-3: Footer live lyric (right of title, opens Lyrics) + Signal Path LED + Non-Blocking Right Drawer + Escape close', async t => {
  const h = await bootRenderer(t);
  const pill = h.$('signalPathPill');
  const lyricBtn = h.$('footerLyric');
  const lyricText = h.$('footerLyricText');
  assert.equal(pill.hidden, false);
  assert.equal(pill.dataset.quality, 'bitperfect');
  assert.equal(h.$('volumeBitPerfectDot').hidden, false);
  assert.equal(lyricBtn.hidden, true);
  assert.equal(lyricBtn.parentElement, h.$('nowTitle').parentElement);

  // Live lyric line populates #footerLyric next to #nowTitle and opens Listening Room Lyrics on click
  h.runtime.drawer.setLiveLyric('Notes unfold like ripples');
  assert.equal(lyricBtn.hidden, false);
  assert.equal(lyricText.textContent, 'Notes unfold like ripples');
  lyricBtn.click();
  await flush(12);
  assert.equal(h.$('immersive').hidden, false);
  assert.equal(h.$('lyricsColumn').hidden, false);
  assert.equal(h.$('stillDrawer').hidden, true);
  h.runtime.features.leaveImmersive();
  await flush();

  // 1-click Signal Path Drawer via Signal LED button in .player-extras
  pill.click();
  await flush();
  assert.equal(h.$('stillDrawer').hidden, false);
  assert.equal(h.$('dialog').open, false);
  assert.equal(h.$('drawerTabSignal').getAttribute('aria-selected'), 'true');
  assert.ok(h.$('drawerBody').querySelectorAll('.signal-node').length === 5);

  // Switch to Unified Queue tab (renders both temporary queue and playback context)
  h.$('drawerTabQueue').click();
  await flush(12);
  assert.ok(h.$('drawerBody').querySelectorAll('.queue-item').length === 1);
  assert.ok(h.$('drawerBody').querySelectorAll('.context-row').length === 2);

  // Switch to Inspector tab
  h.$('drawerTabInspector').click();
  await flush();
  assert.ok(h.$('drawerBody').textContent.includes('Moonlight Sonata'));
  assert.ok(h.$('drawerBody').textContent.includes('96 kHz'));

  // Escape closes drawer without closing app or triggering modal
  const esc = new h.MiniEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});
  h.doc.dispatchEvent(esc);
  assert.equal(h.$('stillDrawer').hidden, true);
});

test('KPI-4: Format Facet Filters, Sortable Track Header, Album Badges, Multi-Disc Detail (no spec clutter) & Topbar Import', async t => {
  const h = await bootRenderer(t);
  assert.ok(h.$('viewContent').querySelector('.track-table-header'));
  assert.equal(h.$('viewContent').querySelectorAll('.track-row').length, 3);
  assert.equal(h.$('viewContent').querySelectorAll('.track-spec-cell').length, 0);

  // Filter by DSD facet -> only 1 DSD track
  h.$('facetBar').querySelector('[data-facet="dsd"]').click();
  await flush();
  assert.equal(h.$('viewContent').querySelectorAll('.track-row').length, 1);
  assert.equal(h.$('content').classList.contains('is-filtered'), true);

  // Filter back to All & switch to Albums -> verify badges & multi-disc detail
  h.$('facetBar').querySelector('[data-facet="all"]').click();
  h.runtime.app.setView('albums');
  await flush();
  const badges = h.$('viewContent').querySelectorAll('.tile-format-badge');
  assert.ok(badges.length >= 2, 'Expected Hi-Res and DSD badges on album cards');

  // Open multi-disc album detail -> verify Disc 1 & Disc 2 dividers and no noisy tech pills
  h.runtime.app.openDetail({type: 'album', key: 'Masterpiece\u0000Beethoven', title: 'Masterpiece', subtitle: 'Beethoven'});
  await flush();
  assert.equal(h.$('viewContent').querySelectorAll('.disc-divider').length, 2);
  assert.equal(h.$('viewContent').querySelectorAll('.detail-tech-pills').length, 0);

  // Topbar import button is always available even when library is non-empty
  h.$('topImportButton').click();
  await flush();
  assert.equal(h.$('stillContextMenu').hidden, false);
});

test('KPI-5: Global Command Palette (Ctrl+K) searches commands + library and executes cleanly', async t => {
  const h = await bootRenderer(t);
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: 'k', ctrlKey: true, bubbles: true, cancelable: true}));
  await flush();
  assert.equal(h.$('commandPaletteBackdrop').hidden, false);

  h.$('commandPaletteInput').value = 'DSD Nocturne';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush();
  assert.ok(h.$('commandPaletteList').textContent.includes('DSD Nocturne'));

  // Escape closes palette
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
  assert.equal(h.$('commandPaletteBackdrop').hidden, true);
});

test('KPI-6: Listening Room 2.0 (Clean Lyrics without Floating Dock + High-Density Acoustic Stage + Footer Lyric Switch)', async t => {
  const h = await bootRenderer(t);
  h.runtime.features.enterImmersive();
  await flush(12);

  // Floating lyric ambient dock is removed
  assert.equal(h.$('lyricAmbientDock'), null);

  // 3rd Cabin Tab: Ultra-smooth High-Density Acoustic Stage mounts canvas
  h.$('cabinAcoustic').click();
  await flush();
  assert.equal(h.$('cabinAcousticBody').hidden, false);
  assert.ok(h.$('cabinAcousticBody').querySelector('.acoustic-stage-canvas'));
  h.runtime.acousticStage.onSpectrumLevels(Array(48).fill(0.5));

  // Clicking #footerLyric while in Acoustic Stage switches straight back to Lyrics tab
  h.runtime.drawer.setLiveLyric('Moonlight glides across the keys');
  h.$('footerLyric').click();
  await flush();
  assert.equal(h.$('lyricsColumn').hidden, false);
  assert.equal(h.$('cabinAcousticBody').hidden, true);
});

test('KPI-7: Dedicated Hi-Fi Audio Lab (Analyzer + A/B Compare + Time-based ABX Bench with keyboard)', async t => {
  const h = await bootRenderer(t, {
    tracks: [
      {id: 't1', title: 'Moonlight Sonata', artist: 'Beethoven', album: 'Masterpiece', albumArtist: 'Beethoven', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 312, discNumber: 1, trackNumber: 1, year: 2024, genre: 'Classical', path: 'D:\\Music\\01.flac', valid: true, supported: true},
      {id: 't2', title: 'Moonlight Master B', artist: 'Beethoven', album: 'Masterpiece', albumArtist: 'Beethoven', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 312, discNumber: 1, trackNumber: 2, year: 2024, genre: 'Classical', path: 'D:\\Music\\02.flac', valid: true, supported: true}
    ]
  });
  h.runtime.app.setView('lab');
  await flush(10);
  assert.equal(h.$('hifiLabView').hidden, false);
  assert.equal(h.$('content').hidden, true);

  // Run analyzer via analyzeTrack API
  h.runtime.hifiLab.analyzeTrack(h.runtime.app.getTrack('t1'));
  await flush(12);
  assert.ok(h.$('hifiLabView').textContent.includes('-14.20 LUFS'));
  assert.ok(h.$('hifiLabView').querySelector('.lab-chart-canvas'));

  // Assign A & B samples and switch to ABX bench
  h.runtime.hifiLab.assignTrackSample('a', h.runtime.app.getTrack('t1'));
  h.runtime.hifiLab.assignTrackSample('b', h.runtime.app.getTrack('t2'));
  const abxTab = h.$('hifiLabView').querySelectorAll('.lab-tab')[2];
  abxTab.click();
  await flush();
  const beginBtn = h.$('hifiLabView').querySelector('.button.primary');
  beginBtn.click();
  await flush(10);
  assert.ok(h.$('hifiLabView').textContent.includes('第 1 / 4 轮'));

  // Keyboard shortcut '3' previews X, 'a' submits answer A
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: '3', bubbles: true, cancelable: true}));
  await flush(6);
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: 'a', bubbles: true, cancelable: true}));
  await flush(6);
  assert.ok(h.$('hifiLabView').textContent.includes('第 2 / 4 轮'));
});

test('KPI-8: Settings Center 2.0 renders two-column layout and inline 1-click theme switcher', async t => {
  const h = await bootRenderer(t);
  await h.runtime.features.showAudioSettings('general');
  await flush(10);
  assert.ok(h.$('dialogBody').querySelector('.settings-layout'));
  const warmCard = h.$('dialogBody').querySelector('[data-theme-choice="warm-studio"]');
  assert.ok(warmCard);
  warmCard.click();
  await flush(6);
  assert.equal(h.doc.body.dataset.theme, 'warm-studio');
  h.runtime.app.closeDialog();
});
