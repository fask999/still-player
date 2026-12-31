'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {normalizeDesktopShortcut} = require('../src/main/desktop-preferences');
const {createDesktopIntegration} = require('../src/main/desktop-integration');

const RENDERER_DIR = path.resolve(__dirname, '..', 'src', 'renderer');
const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(SCRIPT_FILES.map(f => [f, fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8')]));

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

async function bootRenderer(t, {theme = 'obsidian'} = {}) {
  const {MiniEvent, MiniElement, doc} = createDomEnv(HTML_SOURCE);
  const sampleTracks = [
    {id: 't1', title: 'Moonlight Sonata', artist: 'Beethoven', album: 'Masterpiece', albumArtist: 'Beethoven', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 312, discNumber: 1, trackNumber: 1, year: 2024, genre: 'Classical', path: 'D:\\Music\\01.flac', valid: true, supported: true},
    {id: 't2', title: 'DSD Nocturne', artist: 'Chopin', album: 'DSD Collection', albumArtist: 'Chopin', codec: 'dsd', sampleRate: 5644800, bitsPerSample: 1, channels: 2, duration: 240, discNumber: 1, trackNumber: 1, year: 2023, genre: 'Classical', path: 'D:\\Music\\02.dsf', valid: true, supported: true}
  ];
  const samplePlayer = {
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
    playbackOrders: [{id: 0, name: '默认'}], playbackOrder: {id: 0, name: '默认'}
  };
  let liveSettings = {
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme, reducedMotion: false, localView: 'albums', showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true}
  };
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: {
        tracks: sampleTracks, playlists: [], folders: [], revision: 1,
        eventCursors: {library: {streamId: '11111111-1111-4111-8111-111111111111', sequence: 1}, metadata: {streamId: '22222222-2222-4222-8222-222222222222', sequence: 1}},
        status: {readOnly: false}
      },
      player: samplePlayer, settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dx5', name: 'Topping DX5 II'}}}},
      capabilities: {persistUIState: true, spectrum: true, exportDiagnostics: true, hifiAnalysis: true},
      selectedSource: 'local'
    })],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dx5', name: 'Topping DX5 II', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dx5', name: 'Topping DX5 II', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, abxSupported: true})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'Topping DX5 II'}})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['hifi:quality', () => ({items: [], total: 0, storageStatus: 'ready', summary: {total: 0, analyzed: 0, issues: 0}})],
    ['hifi:batchState', () => ({status: 'idle', total: 0, completed: 0, remaining: 0, revision: 1})],
    ['hifi:abxState', () => ({status: 'idle'})],
    ['settings:update', p => {
      for (const [sec, vals] of Object.entries(p.patch || {})) liveSettings = {...liveSettings, [sec]: {...liveSettings[sec], ...vals}};
      return liveSettings;
    }]
  ]);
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
    getComputedStyle: () => ({opacity: '1', transform: 'none', gridTemplateColumns: '180px 180px', getPropertyValue: () => ''}),
    Intl, URL, console,
    still: {
      invoke: async (ch, payload = {}) => handlers.get(ch)?.(payload) ?? null,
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
  return {win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime, MiniEvent};
}

test('v17-batch5: desktop shortcut whitelist aligns 11 punctuation keys, F13-F24, and Windows-reserved rejections', async t => {
  const validCases = [
    'Control+Shift+-', 'Control+Shift+=', 'Control+Shift+[', 'Control+Shift+]',
    'Control+Shift+\\', 'Control+Shift+;', "Control+Shift+'", 'Control+Shift+,',
    'Control+Shift+.', 'Control+Shift+/', 'Control+Shift+`',
    'Control+F13', 'Alt+F24', 'Control+Delete'
  ];
  for (const shortcut of validCases) {
    assert.equal(normalizeDesktopShortcut(shortcut), shortcut, `Backend should accept ${shortcut}`);
  }
  for (const reserved of ['Alt+F4', 'Alt+Space', 'Control+Alt+Delete']) {
    assert.throws(() => normalizeDesktopShortcut(reserved), /Windows/, `Backend should reject ${reserved}`);
  }

  const h = await bootRenderer(t);
  const controller = h.win.STILLDesktopControls.create({app: h.runtime.app, bridge: h.win.still});
  const container = h.doc.createElement('div');
  h.doc.body.append(container);
  controller.mount(container);
  await flush(4);
  const input = container.querySelector('.desktop-controls__shortcut-row input');
  assert.ok(input);
  input.value = '';
  input.dispatchEvent(new h.MiniEvent('keydown', {key: 'F13', code: 'F13', ctrlKey: true, bubbles: true, cancelable: true}));
  assert.equal(input.value, 'Control+F13');
  assert.equal(normalizeDesktopShortcut(input.value), 'Control+F13');
  input.value = '';
  input.dispatchEvent(new h.MiniEvent('keydown', {key: 'F4', code: 'F4', altKey: true, bubbles: true, cancelable: true}));
  assert.equal(input.value, '');
  controller.dispose();
});

test('v17-batch5: desktop-integration skips shortcut reconfigure when non-shortcut settings change', () => {
  const registered = new Map();
  let registerCalls = 0;
  let unregisterCalls = 0;
  const globalShortcut = {
    isRegistered: acc => registered.has(acc),
    register: (acc, fn) => { registerCalls++; registered.set(acc, fn); return true; },
    unregister: acc => { unregisterCalls++; registered.delete(acc); }
  };
  let currentSettings = {
    appearance: {theme: 'obsidian'},
    desktop: {
      preventSleep: true,
      systemMediaControls: false,
      closeToTray: false,
      globalShortcutsEnabled: true,
      hotkeyToggle: 'Control+Alt+P',
      hotkeyPrevious: '',
      hotkeyNext: '',
      hotkeyShowWindow: ''
    }
  };
  const integration = createDesktopIntegration({
    enabled: true,
    readOnly: false,
    settings: {get: () => currentSettings, update: async () => currentSettings},
    globalShortcut,
    powerSaveBlocker: {start: () => 1, stop: () => {}, isStarted: () => false},
    readCurrent: async () => ({player: {state: 'stopped'}, sources: {}}),
    publish: () => {}
  });
  assert.equal(registerCalls, 1);
  assert.equal(unregisterCalls, 0);

  currentSettings = {...currentSettings, appearance: {theme: 'paper-light'}, desktop: {...currentSettings.desktop, preventSleep: false}};
  integration.observeSettings(currentSettings);
  assert.equal(registerCalls, 1);
  assert.equal(unregisterCalls, 0);

  currentSettings = {...currentSettings, desktop: {...currentSettings.desktop, hotkeyToggle: 'Control+Alt+['}};
  integration.observeSettings(currentSettings);
  assert.equal(unregisterCalls, 1);
  assert.equal(registerCalls, 2);
  assert.equal(registered.has('Control+Alt+['), true);
  integration.dispose();
});

test('v17-batch5: cover purity moves format badge below cover into .tile-caption, preserves #queueButton, and exposes all empty-query commands', async t => {
  const h = await bootRenderer(t);
  h.runtime.app.setView('albums');
  await flush(4);
  const badges = h.$('viewContent').querySelectorAll('.tile-format-badge');
  assert.ok(badges.length >= 2);
  for (const badge of badges) {
    assert.ok(badge.closest('.tile-caption'), 'Badge must live inside .tile-caption below cover, never overlaid on .tile-cover');
    assert.equal(badge.closest('.tile-cover'), null);
  }
  const roomCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'room.css'), 'utf8');
  assert.equal(/\.tile-format-badge\{[^}]*position:absolute/i.test(roomCss), false);
  assert.ok(h.$('queueButton'), '#queueButton must remain present');

  h.runtime.commandPalette.open();
  const cmdCount = h.$('commandPaletteList').querySelectorAll('.cmd-item').length;
  assert.ok(cmdCount > 10, `Expected > 10 commands on empty query, got ${cmdCount}`);
  h.runtime.commandPalette.close(false);
});

test('v17-batch5: unified back/Escape stack, Hi-Fi Lab Space/Arrow isolation, and Drawer signal tab preserves DOM on position-only ticks', async t => {
  const h = await bootRenderer(t);

  h.runtime.drawer.open('signal');
  await flush(4);
  const currentPlayer = {...h.runtime.app.state.player, state: 'playing', position: 12.5};
  h.runtime.app.updatePlayer(currentPlayer);
  const childAfterInitial = h.$('drawerBody').firstChild;
  assert.ok(childAfterInitial);
  h.runtime.app.updatePlayer({...currentPlayer, position: 13.0});
  h.runtime.app.updatePlayer({...currentPlayer, position: 13.5});
  assert.equal(h.$('drawerBody').firstChild, childAfterInitial, 'Position-only ticks must not destroy signal drawer DOM');

  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
  assert.equal(h.runtime.drawer.isOpen(), false);

  h.runtime.app.setView('lab');
  await flush(4);
  assert.equal(h.runtime.app.state.view, 'lab');
  let toggleClicks = 0;
  h.$('toggle').disabled = false;
  h.$('toggle').addEventListener('click', () => { toggleClicks++; });
  h.$('seek').disabled = false;
  h.$('seek').max = '200';
  h.$('seek').value = '50';

  h.doc.dispatchEvent(new h.MiniEvent('keydown', {code: 'Space', key: ' ', bubbles: true, cancelable: true}));
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true}));
  assert.equal(toggleClicks, 0, 'Space in Hi-Fi Lab must not toggle main player');
  assert.equal(h.$('seek').value, '50', 'ArrowRight in Hi-Fi Lab must not seek main player');

  h.doc.dispatchEvent(new h.MiniEvent('mouseup', {button: 3, bubbles: true, cancelable: true}));
  await flush(2);
  assert.notEqual(h.runtime.app.state.view, 'lab');

  h.runtime.app.openQualityView('issues');
  await flush(4);
  assert.ok(h.runtime.app.state.qualityView);
  h.doc.dispatchEvent(new h.MiniEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
  assert.equal(h.runtime.app.state.qualityView, null);
});

test('v17-batch5: acoustic-stage adapts to paper-light theme and respects reduced motion without spinning rAF loop', async t => {
  const h = await bootRenderer(t, {theme: 'paper-light'});
  let rafCalls = 0;
  h.win.requestAnimationFrame = () => { rafCalls++; return rafCalls; };
  const strokeStyles = [];
  const fillStyles = [];
  const fakeCtx = {
    save() {}, restore() {}, setTransform() {}, clearRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
    stroke() { strokeStyles.push(this.strokeStyle); },
    fill() { fillStyles.push(this.fillStyle); },
    fillText() { fillStyles.push(this.fillStyle); },
    rect() {}, roundRect() {},
    createLinearGradient() { return {addColorStop() {}}; },
    strokeStyle: '', fillStyle: '', lineWidth: 1, font: ''
  };
  const origGetContext = h.win.HTMLElement.prototype.getContext;
  h.win.HTMLElement.prototype.getContext = function (kind) {
    if (kind === '2d' && this.classList.contains('acoustic-stage-canvas')) return fakeCtx;
    return origGetContext.call(this, kind);
  };
  h.runtime.app.applySettings({appearance: {theme: 'paper-light', reducedMotion: true, accentMode: 'none', accentColor: '#A8B9FF'}});
  h.runtime.features.enterImmersive();
  await flush(4);
  h.doc.body.classList.remove('listening');
  h.doc.body.dataset.theme = 'paper-light';
  h.runtime.acousticStage.mount();
  const canvas = h.$('cabinAcousticBody').querySelector('.acoustic-stage-canvas');
  assert.ok(canvas);
  canvas.getBoundingClientRect = () => ({width: 320, height: 120});

  rafCalls = 0;
  strokeStyles.length = 0;
  fillStyles.length = 0;
  const levels = Array.from({length: 48}, (_, i) => (i % 4 === 0 ? 0.6 : 0.2));
  h.runtime.acousticStage.onSpectrumLevels(levels);
  h.win.HTMLElement.prototype.getContext = origGetContext;
  assert.equal(rafCalls, 0, 'Reduced motion must paint directly without spinning a rAF loop');
  assert.ok(strokeStyles.some(s => String(s).includes('20, 24, 34')), 'paper-light should use dark ink grid lines');
  assert.ok(fillStyles.some(s => String(s).includes('28, 32, 42')), 'paper-light should use dark ink frequency tick labels');
});
