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

async function flush(rounds = 12) {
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
    set left(v) { this._props.set('left', String(v)); }
    set top(v) { this._props.set('top', String(v)); }
    set backgroundColor(v) { this._props.set('background-color', String(v)); }
    set opacity(v) { this._props.set('opacity', String(v)); }
    set transform(v) { this._props.set('transform', String(v)); }
    set transition(v) { this._props.set('transition', String(v)); }
    set cssText(v) { this._cssText = String(v); }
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
    [Symbol.iterator]() { return this._set[Symbol.iterator](); }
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
    rest = rest.replace(/:disabled/g, () => { if (!el.disabled) rest = '__FAIL__'; return ''; });
    if (rest === '__FAIL__') return false;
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
      this.value = '';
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
    get childElementCount() { return this.children.length; }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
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
    getBoundingClientRect() { return {left: 40, top: 40, right: 440, bottom: 200, width: 400, height: 160}; }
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

async function bootRenderer(t, {tracks, playlists = [], readOnly = false, localView = 'library', player, resumeBookmark = null, ipcOverrides = {}, onImportDroppedFiles} = {}) {
  const {MiniEvent, MiniEventTarget, MiniElement, doc} = createDomEnv(HTML_SOURCE);
  const sampleTracks = tracks || [
    {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 200, path: 'D:\\Music\\a.flac', valid: true, supported: true},
    {id: 't2', title: 'Track B', artist: 'Artist B', album: 'Album 1', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 200, path: 'D:\\Music\\b.flac', valid: true, supported: true},
    {id: 't3', title: 'Track C', artist: 'Artist C', album: 'Album 1', codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 200, path: 'D:\\Music\\c.flac', valid: true, supported: true}
  ];
  const samplePlayer = player || {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
    position: 10, duration: 200, volume: 1, currentTrackId: 't1', currentTrack: sampleTracks[0],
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
    appearance: {accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', reducedMotion: false, localView, showAudioSpecs: true},
    lyrics: {fontSize: 30, translationSize: 18, lineHeight: 1.75, showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true}
  };

  const ipcCalls = [];
  const droppedCalls = [];
  const handlers = new Map([
    ['app:bootstrap', () => ({
      library: {
        tracks: sampleTracks, playlists, folders: [], revision: 1,
        eventCursors: {
          library: {streamId: '11111111-1111-4111-8111-111111111111', sequence: 1},
          metadata: {streamId: '22222222-2222-4222-8222-222222222222', sequence: 1}
        },
        status: {readOnly}
      },
      player: samplePlayer,
      resumeBookmark,
      settings: liveSettings,
      sources: {local: {available: true, backendReachable: true, capabilities: {playback: true}, outputConnection: {status: 'connected', output: {id: 'wasapi:dac', name: 'DAC'}}}},
      capabilities: {persistUIState: !readOnly, spectrum: true, exportDiagnostics: !readOnly},
      selectedSource: 'local'
    })],
    ['queue:list', () => ({selectionToken: 'tok-q0', items: []})],
    ['player:context', () => ({status: 'ready', source: 'local', contextId: 'ctx1', generation: 1, currentIndex: 0, selectionToken: 'tok-c1', capabilities: {select: true}, items: []})],
    ['audio:outputs', () => ({outputs: [{id: 'wasapi:dac', name: 'DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}], selected: {id: 'wasapi:dac', name: 'DAC', mode: 'wasapi-exclusive'}, hifiAnalysisSupported: true, abxSupported: true, pcmProcessingSupported: true, precisionPolicySupported: true, precisionPolicy: 'preserve', pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}}})],
    ['audio:details', () => ({backendReachable: true, selection: {name: 'DAC'}})],
    ['desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}})],
    ['lyrics:resolve', p => ({trackId: p.trackId, status: 'empty', lines: []})],
    ['settings:update', p => {
      for (const [sec, vals] of Object.entries(p.patch || {})) liveSettings = {...liveSettings, [sec]: {...liveSettings[sec], ...vals}};
      return liveSettings;
    }],
    ['hifi:abxStart', p => ({status: 'active', sessionId: 'abx-1', trial: 1, plannedTrials: p.trials || 16})],
    ['hifi:abxPreview', p => ({accepted: true, choice: p.choice})],
    ['hifi:abxAnswer', p => ({status: 'active', sessionId: p.sessionId, trial: p.trial + 1, plannedTrials: 16})],
    ['hifi:abxCancel', () => ({released: true})],
    ['hifi:cancelAnalysis', () => ({canceled: true})]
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
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: (type, fn, opts) => winEvents.addEventListener(type, fn, opts),
    removeEventListener: (type, fn, opts) => winEvents.removeEventListener(type, fn, opts),
    dispatchEvent: ev => winEvents.dispatchEvent(ev),
    getComputedStyle: () => ({opacity: '1', transform: 'none', gridTemplateColumns: '180px 180px 180px'}),
    Intl, URL, console,
    still: {
      invoke: async (ch, payload = {}) => {
        ipcCalls.push([ch, payload]);
        const handler = handlers.get(ch);
        return handler ? await handler(payload) : null;
      },
      importDroppedFiles: async files => {
        droppedCalls.push(files);
        return onImportDroppedFiles ? await onImportDroppedFiles(files) : null;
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
  return {win, doc, $: id => doc.getElementById(id), runtime: win.StillRuntime, ipcCalls, droppedCalls, MiniEvent};
}

function findButtonByText(root, label) {
  return root.querySelectorAll('button').find(btn => btn.textContent.trim() === label);
}

test('#1: ABX zero-answer shows no-stats notice, early finish shows exploratory label, formal completion shows valid p-value', async t => {
  let finishPayload = {
    status: 'finished', sessionId: 'abx-1',
    result: {kind: 'exploratory', plannedTrials: 16, completedTrials: 0, correctCount: 0, pValue: null, trials: []}
  };
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:abxFinish': () => finishPayload
    }
  });
  h.runtime.app.setView('lab');
  await flush();
  h.runtime.hifiLab.assignTrackSample('a', h.runtime.app.getTrack('t1'));
  h.runtime.hifiLab.assignTrackSample('b', h.runtime.app.getTrack('t2'));
  h.$('hifiLabView').querySelectorAll('.lab-tab')[2].click();
  await flush();

  // Case A: 0 answers -> finish directly
  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush();
  findButtonByText(h.$('hifiLabView'), '结算').click();
  await flush();
  const zeroText = h.$('hifiLabView').textContent;
  assert.match(zeroText, /未作答，无统计结果/);
  assert.doesNotMatch(zeroText, /0\.000|p-value|显著|0 \/ 0/);

  // Case B: Early finish with answers (even when p < 0.05) -> exploratory label
  findButtonByText(h.$('hifiLabView'), '再来一轮').click();
  await flush();
  finishPayload = {
    status: 'finished', sessionId: 'abx-1',
    result: {
      kind: 'exploratory', plannedTrials: 16, completedTrials: 5, correctCount: 5, pValue: 0.03125,
      trials: Array.from({length: 5}, () => ({answer: 'A', x: 'A'}))
    }
  };
  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush();
  findButtonByText(h.$('hifiLabView'), '结算').click();
  await flush();
  const earlyText = h.$('hifiLabView').textContent;
  assert.match(earlyText, /探索性结果/);
  assert.match(earlyText, /5 \/ 5/);
  assert.match(earlyText, /0\.03125/);
  assert.doesNotMatch(earlyText, /结论显著/);

  // Case C: Normal completed formal session -> valid p-value and formal significance
  findButtonByText(h.$('hifiLabView'), '再来一轮').click();
  await flush();
  finishPayload = {
    status: 'finished', sessionId: 'abx-1',
    result: {
      kind: 'formal', plannedTrials: 10, completedTrials: 10, correctCount: 9, pValue: 0.0107421875,
      trials: Array.from({length: 10}, (_, i) => ({answer: 'A', x: i < 9 ? 'A' : 'B'}))
    }
  };
  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush();
  findButtonByText(h.$('hifiLabView'), '结算').click();
  await flush();
  const formalText = h.$('hifiLabView').textContent;
  assert.match(formalText, /9 \/ 10/);
  assert.match(formalText, /0\.01074/);
  assert.match(formalText, /显著/);
  assert.doesNotMatch(formalText, /探索性结果|未达显著/);
});

test('#2: stale queue delete sends rendered selectionToken, preserves C, refreshes, then removes only B', async t => {
  let queueItems = [
    {trackId: 't1', title: 'Track A', artist: 'Artist A'},
    {trackId: 't2', title: 'Track B', artist: 'Artist B'},
    {trackId: 't3', title: 'Track C', artist: 'Artist C'}
  ];
  let revision = 1;
  const tokenFor = rev => `local-queue:${String(rev).padStart(64, '0')}`;
  const snapshot = () => ({
    selectionToken: tokenFor(revision),
    items: queueItems.map((item, index) => ({...item, index}))
  });

  const h = await bootRenderer(t, {
    ipcOverrides: {
      'queue:list': () => snapshot(),
      'queue:remove': ({index, selectionToken}) => {
        if (selectionToken !== tokenFor(revision)) {
          throw Object.assign(new Error('队列已改变，请刷新后重新选择要移除的曲目。'), {code: 'STILL_QUEUE_CHANGED'});
        }
        queueItems.splice(index, 1);
        revision++;
        return snapshot();
      }
    }
  });

  // Open queue tab when backend holds [A, B, C] (revision 1)
  h.runtime.drawer.open('queue');
  await flush(16);
  const renderedRows = h.$('drawerBody').querySelectorAll('.queue-item');
  assert.equal(renderedRows.length, 3);
  const deleteBStale = renderedRows[1].querySelector('.row-action');
  assert.ok(deleteBStale);

  // Behind the scenes A starts playing -> queue becomes [B, C] (revision 2)
  queueItems.shift();
  revision++;
  const callIndexBeforeClick = h.ipcCalls.length;

  // Click delete on B in the stale UI
  deleteBStale.click();
  await flush(20);

  const callsAfterFirstClick = h.ipcCalls.slice(callIndexBeforeClick);
  const firstRemove = callsAfterFirstClick.find(([ch]) => ch === 'queue:remove');
  const firstListIdx = callsAfterFirstClick.findIndex(([ch]) => ch === 'queue:list');
  const firstRemoveIdx = callsAfterFirstClick.findIndex(([ch]) => ch === 'queue:remove');

  // Must send rendered token (rev 1) BEFORE any refresh, without retrying index 1 with rev 2
  assert.ok(firstRemove);
  assert.equal(firstRemove[0], 'queue:remove');
  assert.equal(firstRemove[1].index, 1);
  assert.equal(firstRemove[1].selectionToken, tokenFor(1));
  assert.equal(callsAfterFirstClick.filter(([ch]) => ch === 'queue:remove').length, 1);
  assert.ok(firstRemoveIdx < firstListIdx, 'queue:remove must not pre-fetch a newer queue:list token');
  // C must NOT be removed!
  assert.deepEqual(queueItems.map(i => i.title), ['Track B', 'Track C']);

  // UI has refreshed to [B, C]; now click delete on B (row 0)
  const refreshedRows = h.$('drawerBody').querySelectorAll('.queue-item');
  assert.equal(refreshedRows.length, 2);
  refreshedRows[0].querySelector('.row-action').click();
  await flush(20);

  // Only B is removed; C remains!
  assert.deepEqual(queueItems.map(i => i.title), ['Track C']);
});

test('#3: direct external 96 kHz files in ABX submit exact 480000..960000 frames for 5s..10s without compare first', async t => {
  const chosenQueue = [
    {kind: 'file', id: 'f-a', label: 'a-96k.wav', sampleRate: 96000, duration: 30, totalFrames: 2880000},
    {kind: 'file', id: 'f-b', label: 'b-96k.wav', sampleRate: 96000, duration: 30, totalFrames: 2880000}
  ];
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:choose': () => chosenQueue.shift()
    }
  });
  h.runtime.app.setView('lab');
  await flush();
  h.$('hifiLabView').querySelectorAll('.lab-tab')[2].click();
  await flush();

  // Directly pick external files for A and B inside ABX tab (no compare!)
  const fileBtns = h.$('hifiLabView').querySelectorAll('button').filter(b => b.textContent.trim() === '文件');
  assert.equal(fileBtns.length, 2);
  fileBtns[0].click();
  await flush();
  const fileBtnsAfterA = h.$('hifiLabView').querySelectorAll('button').filter(b => b.textContent.trim() === '文件');
  fileBtnsAfterA[1].click();
  await flush();

  assert.match(h.$('hifiLabView').textContent, /96 kHz/);
  assert.doesNotMatch(h.$('hifiLabView').textContent, /44\.1 kHz/);

  const numberInputs = h.$('hifiLabView').querySelectorAll('input').filter(el => el.type === 'number');
  numberInputs[0].value = '5';
  numberInputs[0].dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  numberInputs[1].value = '10';
  numberInputs[1].dispatchEvent(new h.MiniEvent('input', {bubbles: true}));

  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush(16);

  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:compare').length, 0, 'must not require running compare first');
  const startCall = h.ipcCalls.find(([ch]) => ch === 'hifi:abxStart');
  assert.ok(startCall);
  assert.equal(startCall[1].startFrame, 480000);
  assert.equal(startCall[1].endFrame, 960000);
});

test('#3 fallback: if hifi:choose omits sampleRate, ABX resolves actual decoded rate instead of guessing 44100', async t => {
  const chosenQueue = [
    {kind: 'file', id: 'f-a', label: 'a-96k.flac'},
    {kind: 'file', id: 'f-b', label: 'b-96k.flac'}
  ];
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:choose': () => chosenQueue.shift(),
      'hifi:analyze': () => ({source: {rate: 96000, channels: 2}, range: {frames: 2880000}})
    }
  });
  h.runtime.app.setView('lab');
  await flush();
  h.$('hifiLabView').querySelectorAll('.lab-tab')[2].click();
  await flush();

  const fileBtns = h.$('hifiLabView').querySelectorAll('button').filter(b => b.textContent.trim() === '文件');
  fileBtns[0].click();
  await flush();
  h.$('hifiLabView').querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[1].click();
  await flush();

  // Before starting, must NOT pretend sample rate is 44.1 kHz
  assert.doesNotMatch(h.$('hifiLabView').textContent, /44\.1 kHz/);

  const numberInputs = h.$('hifiLabView').querySelectorAll('input').filter(el => el.type === 'number');
  numberInputs[0].value = '5';
  numberInputs[0].dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  numberInputs[1].value = '10';
  numberInputs[1].dispatchEvent(new h.MiniEvent('input', {bubbles: true}));

  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush(20);

  const startCall = h.ipcCalls.find(([ch]) => ch === 'hifi:abxStart');
  assert.ok(startCall);
  assert.equal(startCall[1].startFrame, 480000);
  assert.equal(startCall[1].endFrame, 960000);
});

test('#3 guard: unknown sample rate refuses ABX start instead of guessing 44100', async t => {
  const chosenQueue = [
    {kind: 'file', id: 'f-a', label: 'unknown-a.wav'},
    {kind: 'file', id: 'f-b', label: 'unknown-b.wav'}
  ];
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:choose': () => chosenQueue.shift(),
      'hifi:analyze': () => null
    }
  });
  h.runtime.app.setView('lab');
  await flush();
  h.$('hifiLabView').querySelectorAll('.lab-tab')[2].click();
  await flush();

  h.$('hifiLabView').querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[0].click();
  await flush();
  h.$('hifiLabView').querySelectorAll('button').filter(b => b.textContent.trim() === '文件')[1].click();
  await flush();

  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush(20);

  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:abxStart').length, 0);
  assert.match(h.$('hifiLabView').textContent, /无法获取样本实际采样率/);
});

test('#4: compare default ABX range caps at 10s (and overlap) so 30s overlap starts directly; >10s manual input is blocked before submit', async t => {
  let comparePayload = {
    status: 'different', offsetFrames: 0, overlapFrames: 2880000, // 30s at 96 kHz
    differingFrames: 10, differingFrameRate: 10 / 2880000,
    peakDifference: 1e-4, rmsDifference: 2e-5,
    a: {source: {rate: 96000, channels: 2, layout: ['FL', 'FR']}},
    b: {source: {rate: 96000, channels: 2, layout: ['FL', 'FR']}}
  };
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:compare': () => comparePayload
    }
  });
  h.runtime.app.setView('lab');
  await flush();
  h.runtime.hifiLab.assignTrackSample('a', h.runtime.app.getTrack('t1'));
  h.runtime.hifiLab.assignTrackSample('b', h.runtime.app.getTrack('t2'));

  // Run compare with 30s overlap
  findButtonByText(h.$('hifiLabView'), '逐帧对比 A / B').click();
  await flush(16);

  // Switch to ABX and check defaults
  findButtonByText(h.$('hifiLabView'), 'ABX').click();
  await flush();
  let numberInputs = h.$('hifiLabView').querySelectorAll('input').filter(el => el.type === 'number');
  assert.equal(numberInputs[0].value, '0');
  assert.equal(numberInputs[1].value, '10');

  // Manual >10s input must show limit message BEFORE calling hifi:abxStart
  numberInputs[0].value = '0';
  numberInputs[1].value = '15';
  numberInputs[1].dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush();
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'hifi:abxStart').length, 0);
  assert.match(h.$('hifiLabView').textContent, /最长\s*10\s*秒.*请缩短所选区间/);

  // Restore default 0..10s and start cleanly
  numberInputs[0].value = '0';
  numberInputs[1].value = '10';
  numberInputs[1].dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  findButtonByText(h.$('hifiLabView'), '开始 ABX').click();
  await flush(16);
  const startCall = h.ipcCalls.find(([ch]) => ch === 'hifi:abxStart');
  assert.ok(startCall);
  assert.equal(startCall[1].startFrame, 0);
  assert.equal(startCall[1].endFrame, 960000);

  // Also check short overlap (0.6s at 48 kHz = 28800 frames) does not overshoot overlap
  findButtonByText(h.$('hifiLabView'), '取消').click();
  await flush();
  comparePayload = {
    status: 'equal', offsetFrames: 0, overlapFrames: 28800,
    differingFrames: 0, differingFrameRate: 0, peakDifference: 0, rmsDifference: 0,
    a: {source: {rate: 48000, channels: 2, layout: ['FL', 'FR']}},
    b: {source: {rate: 48000, channels: 2, layout: ['FL', 'FR']}}
  };
  h.$('hifiLabView').querySelectorAll('.lab-tab')[1].click();
  await flush();
  findButtonByText(h.$('hifiLabView'), '逐帧对比 A / B').click();
  await flush(16);
  findButtonByText(h.$('hifiLabView'), 'ABX').click();
  await flush();
  numberInputs = h.$('hifiLabView').querySelectorAll('input').filter(el => el.type === 'number');
  assert.equal(numberInputs[0].value, '0');
  assert.equal(numberInputs[1].value, '0.6');
});

test('#5: dropping audio files calls restricted importDroppedFiles without opening file dialog, while file-picker button remains intact', async t => {
  const droppedFileA = {name: 'drop1.flac'};
  const droppedFileB = {name: 'drop2.wav'};
  const h = await bootRenderer(t, {
    onImportDroppedFiles: files => ({
      tracks: [
        {id: 'd1', title: 'Drop 1', artist: 'Artist', album: 'Drops', codec: 'flac', sampleRate: 96000, valid: true, supported: true},
        {id: 'd2', title: 'Drop 2', artist: 'Artist', album: 'Drops', codec: 'wav', sampleRate: 44100, valid: true, supported: true}
      ],
      playlists: [],
      folders: [],
      revision: 2,
      eventCursors: {
        library: {streamId: '11111111-1111-4111-8111-111111111111', sequence: 2},
        metadata: {streamId: '22222222-2222-4222-8222-222222222222', sequence: 1}
      },
      status: {readOnly: false},
      importReport: {indexedCount: files.length, playlist: null, backendPrepared: true, warnings: []}
    }),
    ipcOverrides: {
      'library:import': ({kind}) => ({
        tracks: [], playlists: [], folders: [], revision: 3,
        eventCursors: {
          library: {streamId: '11111111-1111-4111-8111-111111111111', sequence: 3},
          metadata: {streamId: '22222222-2222-4222-8222-222222222222', sequence: 1}
        },
        status: {readOnly: false},
        importReport: {indexedCount: kind === 'files' ? 1 : 0, playlist: null, backendPrepared: true, warnings: []}
      })
    }
  });

  // Drop 2 files onto window
  const dropEvent = new h.MiniEvent('drop', {
    bubbles: true, cancelable: true,
    dataTransfer: {types: ['Files'], files: [droppedFileA, droppedFileB]}
  });
  h.win.dispatchEvent(dropEvent);
  await flush(16);

  assert.equal(h.droppedCalls.length, 1);
  assert.deepEqual([...h.droppedCalls[0]], [droppedFileA, droppedFileB]);
  assert.equal(h.ipcCalls.filter(([ch]) => ch === 'library:import').length, 0, 'drop must NOT open file picker dialog');
  assert.ok(h.runtime.app.getTrack('d1'));
  assert.ok(h.runtime.app.getTrack('d2'));

  // Original "选择文件导入" menu button must still invoke library:import {kind: 'files'}
  h.$('topImportButton').click();
  await flush();
  const pickFilesItem = h.$('stillContextMenu').querySelectorAll('button').find(b => b.textContent.includes('文件') && !b.textContent.includes('文件夹'));
  assert.ok(pickFilesItem);
  pickFilesItem.click();
  await flush(16);
  const dialogCall = h.ipcCalls.find(([ch]) => ch === 'library:import');
  assert.ok(dialogCall);
  assert.equal(dialogCall[0], 'library:import');
  assert.equal(dialogCall[1].kind, 'files');
});

test('#6: incompatible compare results show clear reason without 0.000% or NaN; only identical compatible samples show zero diff', async t => {
  let compareResponse;
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'hifi:compare': () => compareResponse
    }
  });
  h.runtime.app.setView('lab');
  await flush();
  h.runtime.hifiLab.assignTrackSample('a', h.runtime.app.getTrack('t1'));
  h.runtime.hifiLab.assignTrackSample('b', h.runtime.app.getTrack('t2'));

  // Case A: sample-rate mismatch
  compareResponse = {
    status: 'unsupported', reason: 'sample-rate', offsetFrames: null,
    a: {source: {rate: 44100, channels: 2, layout: ['FL', 'FR']}},
    b: {source: {rate: 96000, channels: 2, layout: ['FL', 'FR']}}
  };
  findButtonByText(h.$('hifiLabView'), '逐帧对比 A / B').click();
  await flush(16);
  const rateText = h.$('hifiLabView').textContent;
  assert.match(rateText, /无法对比/);
  assert.match(rateText, /采样率不匹配/);
  assert.match(rateText, /44100 Hz/);
  assert.match(rateText, /96000 Hz/);
  assert.doesNotMatch(rateText, /0\.000%|差异比例|Peak \/ RMS|NaN/);

  // Case B: channel-layout mismatch
  compareResponse = {
    status: 'unsupported', reason: 'channel-layout', offsetFrames: null,
    a: {source: {rate: 48000, channels: 1, layout: ['MONO']}},
    b: {source: {rate: 48000, channels: 2, layout: ['FL', 'FR']}}
  };
  findButtonByText(h.$('hifiLabView'), '逐帧对比 A / B').click();
  await flush(16);
  const layoutText = h.$('hifiLabView').textContent;
  assert.match(layoutText, /无法对比/);
  assert.match(layoutText, /声道布局不匹配/);
  assert.match(layoutText, /MONO/);
  assert.doesNotMatch(layoutText, /0\.000%|差异比例|Peak \/ RMS|NaN/);

  // Case C: identical compatible samples -> shows zero difference
  compareResponse = {
    status: 'equal', offsetFrames: 0, overlapFrames: 960000,
    differingFrames: 0, differingFrameRate: 0, peakDifference: 0, rmsDifference: 0,
    a: {source: {rate: 96000, channels: 2, layout: ['FL', 'FR']}},
    b: {source: {rate: 96000, channels: 2, layout: ['FL', 'FR']}}
  };
  findButtonByText(h.$('hifiLabView'), '逐帧对比 A / B').click();
  await flush(16);
  const equalText = h.$('hifiLabView').textContent;
  assert.match(equalText, /完全相同/);
  assert.match(equalText, /0\.000%/);
  assert.match(equalText, /0\.00e\+0 \/ 0\.00e\+0/);
  assert.doesNotMatch(equalText, /NaN|无法对比/);
});

test('#7: WASAPI Exclusive separates exclusive mode from unmodified Bit-Perfect samples across 50%, mute, gainRamp, dither, and 100%', async t => {
  const track = {codec: 'flac', sampleRate: 96000, bitsPerSample: 24};
  const makePlayer = submissionPatch => ({
    source: 'local', available: true, state: 'playing',
    output: {mode: 'wasapi-exclusive'},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none',
      source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 32, containerBits: 32, channels: 2},
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0', ...submissionPatch}
    },
    pcmProcessing: {srcApplied: false, outputOverFullScaleSamples: '0', processedFrames: '0'}
  });

  // 50% digital volume -> WASAPI 独占, NOT bitperfect LED
  const vol50 = drawerHelpers.classifySignalPath(makePlayer({gainFirst: 0.5, gainLast: 0.5}), track);
  assert.equal(vol50.headline, 'WASAPI 独占');
  assert.match(vol50.subtitle, /50%/);
  assert.notEqual(vol50.quality, 'bitperfect');
  assert.equal(vol50.bitPerfectVolume, false);

  // Muted -> NOT bitperfect
  const muted = drawerHelpers.classifySignalPath(makePlayer({silent: true, gainFirst: 0, gainLast: 0}), track);
  assert.equal(muted.headline, 'WASAPI 独占');
  assert.notEqual(muted.quality, 'bitperfect');
  assert.equal(muted.bitPerfectVolume, false);

  // Gain ramp -> NOT bitperfect
  const ramp = drawerHelpers.classifySignalPath(makePlayer({gainRamp: true, gainFirst: 0.5, gainLast: 1}), track);
  assert.equal(ramp.headline, 'WASAPI 独占');
  assert.notEqual(ramp.quality, 'bitperfect');
  assert.equal(ramp.bitPerfectVolume, false);

  // TPDF dither applied -> NOT bitperfect
  const dithered = drawerHelpers.classifySignalPath(makePlayer({tpdfSamples: '2048'}), track);
  assert.equal(dithered.headline, 'WASAPI 独占');
  assert.notEqual(dithered.quality, 'bitperfect');
  assert.equal(dithered.bitPerfectVolume, false);

  // 100% unity gain, no DSP, no dither -> Bit-Perfect LED lit!
  const unity = drawerHelpers.classifySignalPath(makePlayer({}), track);
  assert.equal(unity.quality, 'bitperfect');
  assert.equal(unity.headline, 'Bit-Perfect');
  assert.equal(unity.bitPerfectVolume, true);

  // Verify live DOM indicators (#signalPathPill + #volumeBitPerfectDot) at 50% vs 100%
  const h50 = await bootRenderer(t, {player: {...makePlayer({gainFirst: 0.5, gainLast: 0.5}), currentTrackId: 't1', position: 10, duration: 200, volume: 0.5, generation: 1, revision: 1, playbackOrders: [{id: 0, name: '默认'}], playbackOrder: {id: 0, name: '默认'}}});
  assert.notEqual(h50.$('signalPathPill').dataset.quality, 'bitperfect');
  assert.match(h50.$('signalPathLabel').textContent, /WASAPI 独占.*50%/);
  assert.equal(h50.$('volumeBitPerfectDot').hidden, true);

  const h100 = await bootRenderer(t, {player: {...makePlayer({}), currentTrackId: 't1', position: 10, duration: 200, volume: 1, generation: 1, revision: 1, playbackOrders: [{id: 0, name: '默认'}], playbackOrder: {id: 0, name: '默认'}}});
  assert.equal(h100.$('signalPathPill').dataset.quality, 'bitperfect');
  assert.equal(h100.$('volumeBitPerfectDot').hidden, false);
});

test('PR1-UI: minimalist reductions remove #footerAudioOutput, #refreshButton, and topbar lab tab while keeping lab & refresh reachable', async t => {
  const h = await bootRenderer(t, {localView: 'albums'});
  const navViews = h.$('localNavigation').querySelectorAll('.nav-item[data-view]').map(el => el.dataset.view);
  assert.deepEqual(navViews, ['albums', 'library', 'artists', 'playlists']);
  assert.equal(h.$('refreshButton'), null);
  assert.equal(h.$('footerAudioOutput'), null);

  // Top + menu consolidates import folder/files, M3U8 import, and refresh
  h.$('topImportButton').click();
  const labels = h.$('stillContextMenu').querySelectorAll('.ctx-label').map(el => el.textContent);
  assert.deepEqual(labels, ['导入文件夹…', '导入音频文件…', '导入 M3U8 播单…', '刷新音乐库']);

  // Enter Hi-Fi Lab programmatically / via palette and return via back button
  h.runtime.app.setView('lab');
  assert.equal(h.$('hifiLabView').hidden, false);
  const backBtn = findButtonByText(h.$('hifiLabView'), '返回音乐库');
  assert.ok(backBtn, 'Lab must render 返回音乐库 button');
  backBtn.click();
  assert.equal(h.$('hifiLabView').hidden, true);
  assert.equal(h.$('content').hidden, false);
  assert.equal(h.runtime.app.state.view, 'albums');
});

test('PR1-F5: editionKey splits same-title editions cleanly, keeps album grid clean, and renders detail edition line only when present', async t => {
  const tracks = [
    {
      id: 'e1-t1', title: 'Part I', artist: 'Keith Jarrett', album: 'The Köln Concert', albumArtist: 'Keith Jarrett',
      codec: 'flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 300, year: 1975,
      path: 'D:\\Music\\Koln-DE\\01.flac', valid: true, supported: true,
      editionKey: 'ed1_' + 'a'.repeat(64),
      editionDisplay: {label: 'ECM', country: 'DE', catalogNumber: 'ECM 1064/65'},
      coverUrl: 'still-cover://art/' + '1'.repeat(64) + '.jpg', coverWidth: 1000, coverHeight: 1000
    },
    {
      id: 'e2-t1', title: 'Part I', artist: 'Keith Jarrett', album: 'The Köln Concert', albumArtist: 'Keith Jarrett',
      codec: 'flac', sampleRate: 96000, bitsPerSample: 24, channels: 2, duration: 300, year: null,
      path: 'D:\\Music\\Koln-JP\\01.flac', valid: true, supported: true,
      editionKey: 'ed1_' + 'b'.repeat(64),
      editionDisplay: null,
      coverUrl: '', coverWidth: null, coverHeight: null
    }
  ];
  const h = await bootRenderer(t, {tracks, localView: 'albums'});
  const tiles = h.$('viewContent').querySelectorAll('.tile-card');
  assert.equal(tiles.length, 2, 'Two distinct editionKeys must split into two album cards');
  // Main gallery must NOT print edition catalog or LUFS/quality clutter on cover tiles
  assert.equal(h.$('viewContent').textContent.includes('ECM 1064/65'), false);
  assert.equal(h.$('viewContent').textContent.includes('缺封面'), false);

  // Open first edition -> edition display line appears, no quality note
  h.runtime.app.openDetail({type: 'album', key: tracks[0].editionKey, title: 'The Köln Concert', subtitle: 'Keith Jarrett'});
  const edLine1 = h.$('viewContent').querySelector('.detail-edition');
  assert.ok(edLine1);
  assert.equal(edLine1.textContent, 'ECM · DE · ECM 1064/65');
  assert.equal(h.$('viewContent').querySelector('.detail-quality-note'), null);

  // Open second edition -> no edition display line, subtle quality note appears
  h.runtime.app.openDetail({type: 'album', key: tracks[1].editionKey, title: 'The Köln Concert', subtitle: 'Keith Jarrett'});
  assert.equal(h.$('viewContent').querySelector('.detail-edition'), null);
  const qNote = h.$('viewContent').querySelector('.detail-quality-note');
  assert.ok(qNote);
  assert.match(qNote.textContent, /缺封面.*缺年份/);
});

test('PR1-F4: quality screening view queries library:quality read-only and hifi-lab loads persisted historyOnly without triggering scan', async t => {
  const h = await bootRenderer(t, {
    localView: 'albums',
    ipcOverrides: {
      'library:quality': p => ({
        items: p.filter === 'missing-cover' ? [] : [{
          editionKey: 'ed1_' + 'c'.repeat(64),
          sampleTrackId: 't1',
          album: 'Album 1',
          artist: 'Artist A',
          issues: ['small-cover', 'missing-year'],
          coverWidth: 300,
          coverHeight: 300,
          lufs: -14.2,
          truePeak: -1.1,
          stale: true,
          isDsd: false
        }],
        total: p.filter === 'missing-cover' ? 0 : 1,
        nextCursor: null,
        summary: {missingCover: 0, smallCover: 1, missingYear: 1, measured: 1}
      }),
      'hifi:analyze': p => (p.historyOnly ? {
        integratedLufs: -15.4,
        truePeakDbtp: -0.8,
        samplePeakDbfs: -1.0,
        crestFactorDb: 12.1,
        fullScaleSamples: 0,
        clippedSamples: 0,
        measuredAt: '2026-12-16T10:00:00.000Z',
        stale: true,
        fromPersistedCache: true
      } : null)
    }
  });

  h.runtime.app.openQualityView('issues');
  await flush(12);
  assert.equal(h.$('sectionTitle').textContent, '成色筛查');
  assert.match(h.$('viewContent').textContent, /封面偏小 \(300×300\).*缺年份/);
  assert.match(h.$('viewContent').textContent, /-14\.2 LUFS/);

  // Empty filter state
  findButtonByText(h.$('viewContent'), '缺封面').click();
  await flush(12);
  assert.match(h.$('viewContent').textContent, /还没有可筛的问题/);

  // Leaving quality view restores clean gallery
  findButtonByText(h.$('viewContent'), '返回').click();
  assert.equal(h.runtime.app.state.qualityView, null);
  assert.equal(h.$('sectionTitle').textContent, '唱片收藏');

  // Hi-Fi Lab loads persisted historyOnly on mount
  h.ipcCalls.length = 0;
  h.runtime.app.setView('lab');
  await flush(16);
  const histCall = h.ipcCalls.find(([ch]) => ch === 'hifi:analyze');
  assert.deepEqual(JSON.parse(JSON.stringify(histCall?.[1] || null)), {source: {kind: 'track', id: 't1'}, historyOnly: true});
  assert.match(h.$('hifiLabView').textContent, /历史测量.*文件已变更，建议重测/);
  assert.match(h.$('hifiLabView').textContent, /-15\.40 LUFS/);
});

test('PR1-F6: M3U8 import/export, missing playlist items stay unplayable yet removable, and playback maps valid trackIds cleanly', async t => {
  const playlists = [{
    id: 'pl-m3u',
    name: 'Mixed List',
    trackIds: ['t1', 't2'],
    items: [
      {kind: 'track', trackId: 't1'},
      {kind: 'missing', original: 'D:\\Lost\\gone.flac'},
      {kind: 'track', trackId: 't2'}
    ]
  }];
  const h = await bootRenderer(t, {
    playlists,
    localView: 'playlists',
    ipcOverrides: {
      'player:play': p => ({
        available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 2, revision: 1,
        position: 0, duration: 200, volume: 1, currentTrackId: p.trackId, playbackList: {id: 'deck-2', index: p.startIndex},
        playbackOrders: [{id: 0, name: '默认'}], playbackOrder: {id: 0, name: '默认'}
      }),
      'playlist:exportM3U8': () => ({saved: true, filePath: 'D:\\out.m3u8', exportedCount: 3, missingCount: 1}),
      'playlist:removeItem': () => ({
        tracks: h.runtime.app.tracks(), playlists: [{id: 'pl-m3u', name: 'Mixed List', trackIds: ['t1', 't2'], items: [{kind: 'track', trackId: 't1'}, {kind: 'track', trackId: 't2'}]}],
        folders: [], revision: 2,
        eventCursors: {library: {streamId: '11111111-1111-4111-8111-111111111111', sequence: 2}, metadata: {streamId: '22222222-2222-4222-8222-222222222222', sequence: 1}},
        status: {readOnly: false}
      })
    }
  });
  const bubbleClick = el => el.dispatchEvent(new h.MiniEvent('click', {bubbles: true}));

  assert.match(h.$('viewContent').textContent, /3 首曲目 · 含 1 首失联/);

  // Export M3U8 from playlist menu
  bubbleClick(h.$('viewContent').querySelector('.row-action'));
  const exportBtn = findButtonByText(h.$('stillContextMenu'), '导出 M3U8…');
  assert.ok(exportBtn && !exportBtn.disabled);
  bubbleClick(exportBtn);
  await flush(12);
  assert.deepEqual(JSON.parse(JSON.stringify(h.ipcCalls.find(([ch]) => ch === 'playlist:exportM3U8')?.[1] || null)), {playlistId: 'pl-m3u'});

  // Open playlist detail: 3 rows rendered, row 1 is missing & disabled, clicking row 2 sends trackIds:['t1','t2'], startIndex:1
  h.runtime.app.openDetail({type: 'playlist', id: 'pl-m3u', title: 'Mixed List', subtitle: ''});
  const rows = h.$('viewContent').querySelectorAll('.track-row');
  assert.equal(rows.length, 3);
  assert.equal(rows[1].querySelector('.track-play').disabled, true);
  assert.match(rows[1].textContent, /曲目不可用/);
  assert.match(rows[1].textContent, /gone\.flac/);

  // Click third row (t2) -> startIndex maps to 1 (excluding missing item)
  h.ipcCalls.length = 0;
  bubbleClick(rows[2].querySelector('.track-play'));
  await flush(12);
  const playCall = h.ipcCalls.find(([ch]) => ch === 'player:play');
  assert.deepEqual(JSON.parse(JSON.stringify(playCall?.[1] || null)), {source: 'local', trackId: 't2', trackIds: ['t1', 't2'], startIndex: 1});

  // Missing row context menu disables playback/queue but allows removing at true items index 1
  bubbleClick(rows[1].querySelector('.row-action'));
  const removeBtn = findButtonByText(h.$('stillContextMenu'), '从此列表移除这一项');
  assert.ok(removeBtn && !removeBtn.disabled);
  const queueBtn = findButtonByText(h.$('stillContextMenu'), '加入本地临时队列');
  assert.equal(queueBtn.disabled, true);
  bubbleClick(removeBtn);
  await flush(12);
  assert.deepEqual(JSON.parse(JSON.stringify(h.ipcCalls.find(([ch]) => ch === 'playlist:removeItem')?.[1] || null)), {id: 'pl-m3u', index: 1});
});

test('PR1-ReadOnly: M3U8 import/export and write actions are disabled in read-only / smoke mode', async t => {
  const h = await bootRenderer(t, {
    playlists: [{id: 'pl-ro', name: 'RO List', trackIds: ['t1'], items: [{kind: 'track', trackId: 't1'}]}],
    readOnly: true,
    localView: 'playlists'
  });
  h.$('viewContent').querySelector('.row-action').dispatchEvent(new h.MiniEvent('click', {bubbles: true}));
  const exportBtn = findButtonByText(h.$('stillContextMenu'), '导出 M3U8…');
  assert.equal(exportBtn.disabled, true);
});

test('Immersive topbar tooltips sit above .listening-cabin stacking context and adjacent hover controls', () => {
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
  assert.match(css, /\.topbar,\.immersive-top\{[^}]*position:relative;z-index:12\}/);
  assert.match(css, /\[data-tooltip\]\[data-tooltip-pos\]:is\(:hover,:focus-visible\)\{z-index:2\}/);
});

test('PR2-F1: endLatch integrates into #orderMenu and Ctrl+K, updates #nowSource/#listeningState, toasts release error, and hides in read-only mode', async t => {
  const occ = 'a'.repeat(64);
  const basePlayer = {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 2, revision: 1,
    position: 12, duration: 200, volume: 1, outputId: 'wasapi:dac', outputRevision: 1, volumeLimit: 1,
    currentTrackId: 't1', currentTrack: {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1'},
    playbackOccurrence: occ,
    playbackOrders: [{id: 0, name: '顺序播放'}, {id: 2, name: '单曲循环'}],
    playbackOrder: {id: 0, name: '顺序播放'},
    endLatch: {mode: 'off', state: 'idle', playbackOccurrence: null, editionKey: null, terminalTrackId: null, canArmTrack: true, canArmAlbum: false, error: null}
  };
  let rev = 1;
  const h = await bootRenderer(t, {
    player: basePlayer,
    ipcOverrides: {
      'player:endLatch': p => ({
        ...basePlayer,
        revision: ++rev,
        endLatch: {
          mode: p.mode,
          state: p.mode === 'off' ? 'idle' : 'armed',
          playbackOccurrence: p.mode === 'off' ? null : occ,
          editionKey: null,
          terminalTrackId: p.mode === 'off' ? null : 't1',
          canArmTrack: true,
          canArmAlbum: false,
          error: null
        }
      })
    }
  });
  const trackBtn = h.$('orderMenu').querySelectorAll('button').find(b => b.dataset.latchMode === 'track');
  const albumBtn = h.$('orderMenu').querySelectorAll('button').find(b => b.dataset.latchMode === 'album');
  assert.ok(trackBtn && !trackBtn.disabled);
  assert.ok(albumBtn && albumBtn.disabled);

  trackBtn.dispatchEvent(new h.MiniEvent('click', {bubbles: true}));
  await flush(12);
  const call = h.ipcCalls.find(([ch]) => ch === 'player:endLatch');
  assert.deepEqual(JSON.parse(JSON.stringify(call?.[1] || null)), {mode: 'track', generation: 2, playbackOccurrence: occ});
  assert.equal(h.$('nowSource').textContent, '播完这首');
  assert.equal(h.$('listeningState').textContent, '播完这首');
  assert.equal(h.$('listeningState').hidden, false);
  assert.equal(h.$('orderTrigger').classList.contains('is-active'), true);

  // Ctrl+K exposes latch + cancel commands when queried
  h.runtime.commandPalette.open();
  h.$('commandPaletteInput').value = '播完';
  h.$('commandPaletteInput').dispatchEvent(new h.MiniEvent('input', {bubbles: true}));
  await flush(6);
  const cmdLabels = h.$('commandPaletteList').querySelectorAll('.cmd-item-title').map(el => el.textContent);
  assert.ok(cmdLabels.includes('播完这首后停止'));
  assert.ok(cmdLabels.includes('取消播完即停'));
  h.runtime.commandPalette.close(false);

  // Release error triggers toast
  h.runtime.app.updatePlayer({
    ...basePlayer, revision: ++rev, state: 'stopped', source: null,
    endLatch: {mode: 'off', state: 'error', playbackOccurrence: occ, editionKey: null, terminalTrackId: 't1', canArmTrack: false, canArmAlbum: false, error: '已停播，独占释放未确认'}
  });
  assert.equal(h.$('toast').hidden, false);
  assert.match(h.$('toast').textContent, /独占释放未确认/);

  // Read-only mode omits latch menu items
  const ro = await bootRenderer(t, {player: basePlayer, readOnly: true});
  const roLatch = ro.$('orderMenu').querySelectorAll('button').filter(b => b.dataset.latchNode === 'true');
  assert.equal(roLatch.length, 0);
});

test('PR2-F2: volume sends outputRevision, flashes clamp limit, hides Bit-Perfect dot under limit, saves device limit and confirms full-scale DSD', async t => {
  const basePlayer = {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
    position: 10, duration: 200, volume: 0.4, outputId: 'wasapi:dac', outputRevision: 3, volumeLimit: 0.4, volumeClamped: false,
    currentTrackId: 't1', currentTrack: {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1'},
    output: {mode: 'wasapi-exclusive', name: 'DAC'},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none',
      source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      output: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 32, containerBits: 32, channels: 2},
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
    },
    pcmProcessing: {srcApplied: false, outputOverFullScaleSamples: '0', processedFrames: '0'},
    playbackOrders: [{id: 0, name: '顺序播放'}], playbackOrder: {id: 0, name: '顺序播放'}
  };
  let rev = 1;
  let dsdConfirmed = false;
  const h = await bootRenderer(t, {
    player: basePlayer,
    ipcOverrides: {
      'player:volume': p => ({...basePlayer, revision: ++rev, volume: Math.min(p.volume, 0.4), volumeClamped: p.volume > 0.4}),
      'audio:outputs': () => ({
        outputs: [{id: 'wasapi:dac', name: 'DAC', typeName: 'WASAPI 独占', mode: 'wasapi-exclusive'}],
        selected: {id: 'wasapi:dac', name: 'DAC', mode: 'wasapi-exclusive'},
        outputId: 'wasapi:dac', outputRevision: 3, volume: 0.4, volumeLimit: 0.4, limit: 0.4,
        dsdTransportSupported: true, verifiedDsdModes: ['dop'], dsdMode: 'off',
        hifiAnalysisSupported: true, pcmProcessingSupported: true, precisionPolicySupported: true, precisionPolicy: 'preserve',
        pcmPreferences: {rateRules: [], loudness: {mode: 'off', targetLufs: -14, truePeakDbtp: -1}}
      }),
      'audio:preferences': p => {
        if (p.dsdMode === 'dop' && p.confirmFullScaleDsd !== true) {
          throw Object.assign(new Error('DSD 将绕过 PCM 音量和上限，以满幅直通。请先确认。'), {code: 'DSD_FULL_SCALE_CONFIRMATION_REQUIRED'});
        }
        if (p.dsdMode === 'dop' && p.confirmFullScaleDsd === true) dsdConfirmed = true;
        return {ok: true};
      }
    }
  });
  // Under volumeLimit < 1, Bit-Perfect dot stays hidden
  assert.equal(h.$('volumeBitPerfectDot').hidden, true);

  // Dragging volume above limit sends outputRevision and flashes clamp readout + toast
  h.$('volume').value = '0.8';
  h.$('volume').dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  await flush(12);
  const volCall = h.ipcCalls.find(([ch]) => ch === 'player:volume');
  assert.deepEqual(JSON.parse(JSON.stringify(volCall?.[1] || null)), {volume: 0.8, outputRevision: 3});
  assert.match(h.$('volumeReadout').textContent, /40%/);
  assert.match(h.$('toast').textContent, /40%/);

  // Settings -> Audio: per-device limit + DSD full-scale confirmation dialog
  await h.runtime.features.showAudioSettings('audio');
  await flush(12);
  const limitInput = h.$('outputVolumeLimit');
  assert.ok(limitInput);
  assert.equal(limitInput.value, '40');
  limitInput.value = '60';
  findButtonByText(h.$('dialogBody'), '保存上限').click();
  await flush(12);
  const limitCall = h.ipcCalls.find(([ch, p]) => ch === 'audio:preferences' && p.volumeLimit);
  assert.deepEqual(JSON.parse(JSON.stringify(limitCall?.[1] || null)), {volumeLimit: {deviceId: 'wasapi:dac', limit: 0.6, outputRevision: 3}});

  // Trigger DSD confirmation dialog and confirm full-scale
  const selects = h.$('dialogBody').querySelectorAll('select');
  const dsdSelect = selects.find(s => s.querySelectorAll('option').some(o => o.value === 'dop'));
  assert.ok(dsdSelect);
  dsdSelect.value = 'dop';
  findButtonByText(h.$('dialogBody'), '保存 DSD 路线').click();
  await flush(12);
  assert.equal(h.$('dialogTitle').textContent, '确认满幅 DSD 直通');
  findButtonByText(h.$('dialogBody'), '确认满幅直通').click();
  await flush(12);
  assert.equal(dsdConfirmed, true);
});

test('PR2-F2-Tray: Windows tray switch mounts only when traySupported is true and sends desktop.closeToTray', async t => {
  const h = await bootRenderer(t, {
    ipcOverrides: {
      'desktop:status': () => ({
        available: true, readOnly: false, traySupported: true,
        tray: {supported: true, enabled: false, active: false},
        preferences: {preventSleep: true, systemMediaControls: true, closeToTray: false, globalShortcutsEnabled: false},
        sleepTimer: {status: 'idle', remainingSeconds: 0}
      })
    }
  });
  const container = h.doc.createElement('div');
  h.doc.body.append(container);
  const ctrl = h.win.STILLDesktopControls.create({app: h.runtime.app, bridge: h.win.still, isCurrent: () => true});
  t.after(() => ctrl.dispose());
  ctrl.mount(container);
  await flush(12);
  const switches = container.querySelectorAll('.desktop-controls__switch input');
  assert.equal(switches.length, 4);
  const trayInput = switches[2];
  trayInput.checked = true;
  trayInput.dispatchEvent(new h.MiniEvent('change', {bubbles: true}));
  await flush(12);
  const patch = h.ipcCalls.find(([ch, p]) => ch === 'settings:update' && p.patch?.desktop?.closeToTray === true);
  assert.ok(patch);
});

test('PR2-F3: cold start resumeBookmark renders ghost state without local source, disables seek, resumes via player:resumeBookmark, and clears on stale revision', async t => {
  const idlePlayer = {
    available: true, state: 'stopped', source: null, lastSource: null, generation: 1, revision: 1,
    position: 0, duration: 0, volume: 0.2, currentTrackId: null, currentTrack: null,
    playbackOrders: [{id: 0, name: '顺序播放'}], playbackOrder: {id: 0, name: '顺序播放'}
  };
  let failStale = false;
  const h = await bootRenderer(t, {
    player: idlePlayer,
    resumeBookmark: {
      revision: 7, trackId: 't1', subsong: 0, title: 'Track A', artist: 'Artist A', album: 'Album 1',
      coverUrl: '', coverThumbnailUrl: '', position: 65, duration: 200, savedAt: Date.now(), reason: 'pause'
    },
    ipcOverrides: {
      'player:resumeBookmark': p => {
        if (failStale) throw Object.assign(new Error('书签已失效'), {code: 'STILL_BOOKMARK_CHANGED'});
        return {...idlePlayer, revision: 2, state: 'playing', source: 'local', currentTrackId: 't1', currentTrack: {id: 't1', title: 'Track A', artist: 'Artist A'}, position: 65, duration: 200, resumedRevision: p.bookmarkRevision};
      }
    }
  });
  assert.equal(h.runtime.app.state.player.source, null);
  assert.equal(h.$('playerFooter').classList.contains('is-idle'), false);
  assert.equal(h.$('nowTitle').textContent, 'Track A');
  assert.equal(h.$('nowSource').textContent, '上次听到这里');
  assert.equal(h.$('elapsed').textContent, '1:05');
  assert.equal(h.$('seek').disabled, true);
  assert.equal(h.$('toggle').disabled, false);

  // Clicking play invokes player:resumeBookmark (never player:toggle)
  h.$('toggle').click();
  await flush(12);
  const resumeCall = h.ipcCalls.find(([ch]) => ch === 'player:resumeBookmark');
  assert.deepEqual(JSON.parse(JSON.stringify(resumeCall?.[1] || null)), {bookmarkRevision: 7});
  assert.equal(h.ipcCalls.some(([ch]) => ch === 'player:toggle'), false);
  assert.equal(h.runtime.app.state.player.source, 'local');

  // Stale bookmark error clears ghost state back to idle
  failStale = true;
  const h2 = await bootRenderer(t, {
    player: idlePlayer,
    resumeBookmark: {revision: 9, trackId: 't1', subsong: 0, title: 'Track A', artist: 'Artist A', album: 'Album 1', position: 30, duration: 200},
    ipcOverrides: {
      'player:resumeBookmark': () => { throw Object.assign(new Error('书签已失效'), {code: 'STILL_BOOKMARK_CHANGED'}); }
    }
  });
  h2.$('toggle').click();
  await flush(12);
  assert.equal(h2.$('playerFooter').classList.contains('is-idle'), true);
  assert.equal(h2.$('nowTitle').textContent, 'STILL');
});

test('PR3-F7: Output Health panel is absent when null, collapsed by default, distinguishes 0 from null, retains after stop/stale, and never changes footer LED', async t => {
  const occ = 'b'.repeat(64);
  const basePlayer = {
    available: true, state: 'playing', source: 'local', lastSource: 'local', generation: 1, revision: 1,
    position: 10, duration: 200, volume: 1, outputId: 'wasapi:dac', outputRevision: 1, volumeLimit: 1,
    currentTrackId: 't1', currentTrack: {id: 't1', title: 'Track A', artist: 'Artist A', album: 'Album 1'},
    output: {mode: 'wasapi-exclusive', name: 'DAC'},
    submittedSignalPath: {
      mode: 'wasapi-exclusive', precisionLoss: 'none',
      source: {format: 'S24LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      output: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 24, containerBits: 32, channels: 2},
      hardware: {format: 'S32LE', sampleRate: 96000, bitsPerSample: 32, containerBits: 32, channels: 2},
      submission: {silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
    },
    pcmProcessing: {srcApplied: false, outputOverFullScaleSamples: '0', processedFrames: '0'},
    playbackOrders: [{id: 0, name: '顺序播放'}], playbackOrder: {id: 0, name: '顺序播放'},
    outputHealth: null
  };
  const h = await bootRenderer(t, {player: basePlayer});
  h.runtime.drawer.open('signal');
  await flush(12);

  // 1) Null outputHealth -> no panel rendered
  assert.equal(h.$('drawerBody').querySelector('[data-output-health="true"]'), null);

  // 2) Push mode measured zeros vs null driverTimeouts
  h.runtime.app.updatePlayer({
    ...basePlayer, revision: 2,
    outputHealth: {
      playbackOccurrence: occ, openedOccurrence: occ, outputId: 'wasapi:dac',
      mode: 'wasapi-exclusive', status: 'playing', stale: false,
      wasapiMode: 'push', state: 'running',
      submittedFrames: '96000', unexpectedZeroFillFrames: '0', xrunCount: '0', driverTimeouts: null
    }
  });
  let panel = h.$('drawerBody').querySelector('[data-output-health="true"]');
  assert.ok(panel);
  assert.equal(panel.open, false);
  assert.equal(panel.querySelector('summary').textContent, '输出健康');
  let dds = panel.querySelectorAll('dd').map(el => el.textContent);
  assert.equal(dds[1], 'WASAPI 独占 · Push');
  assert.equal(dds[3], '96000');
  assert.equal(dds[4], '0');
  assert.equal(dds[5], '0');
  assert.equal(dds[6], '未报告');

  // 3) Non-zero xruns updates summary without auto-opening fold or altering footer LED color
  h.runtime.app.updatePlayer({
    ...basePlayer, revision: 3,
    outputHealth: {
      playbackOccurrence: occ, openedOccurrence: occ, outputId: 'wasapi:dac',
      mode: 'wasapi-exclusive', status: 'playing', stale: false,
      wasapiMode: 'event', state: 'running',
      submittedFrames: '192000', unexpectedZeroFillFrames: '480', xrunCount: '2', driverTimeouts: '1'
    }
  });
  panel = h.$('drawerBody').querySelector('[data-output-health="true"]');
  assert.equal(panel.open, false);
  assert.equal(panel.querySelector('summary').textContent, '输出健康 · 欠载 2');
  assert.equal(h.$('signalPathPill').dataset.quality, 'bitperfect');

  // 4) Retained after stop + stale after device switch
  h.runtime.app.updatePlayer({
    ...basePlayer, revision: 4, state: 'stopped', source: null, submittedSignalPath: null,
    outputHealth: {
      playbackOccurrence: occ, openedOccurrence: occ, outputId: 'wasapi:dac',
      mode: 'wasapi-exclusive', status: 'stopped', stale: true,
      wasapiMode: 'event', state: 'stopped',
      submittedFrames: '192000', unexpectedZeroFillFrames: '0', xrunCount: '0', driverTimeouts: '0'
    }
  });
  panel = h.$('drawerBody').querySelector('[data-output-health="true"]');
  assert.ok(panel);
  assert.equal(panel.querySelector('summary').textContent, '输出健康 · 已切换设备');
  dds = panel.querySelectorAll('dd').map(el => el.textContent);
  assert.match(dds[0], /上次播放（已停播）.*设备已切换/);
  assert.equal(dds[6], '0');
});
