'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const TESTS_DIR = __dirname;

const timeline = require(path.join(RENDERER_DIR, 'timeline.js'));
const libraryState = require(path.join(RENDERER_DIR, 'library-state.js'));
const glass = require(path.join(RENDERER_DIR, 'glass.js'));
const bootstrap = require(path.join(RENDERER_DIR, 'bootstrap.js'));
const popover = require(path.join(RENDERER_DIR, 'popover.js'));
const coverPool = require(path.join(RENDERER_DIR, 'cover-pool.js'));

const HTML_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'room.css'), 'utf8');
const MEDIA_CSS_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'media-enhancements.css'), 'utf8');
const APP_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'app.js'), 'utf8');
const GLASS_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'glass.js'), 'utf8');
const FEATURES_SOURCE = fs.readFileSync(path.join(RENDERER_DIR, 'features.js'), 'utf8');
const SCRIPT_FILES = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
const SCRIPTS = Object.fromEntries(
  SCRIPT_FILES.map(name => [name, fs.readFileSync(path.join(RENDERER_DIR, name), 'utf8')])
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function createMockEventEnv() {
  class MiniEvent {
    constructor(type, init = {}) {
      this.type = String(type);
      this.defaultPrevented = false;
      this.cancelBubble = false;
      this.stopPropagationCalls = 0;
      this.target = init.target ?? null;
      this.currentTarget = null;
      for (const [k, v] of Object.entries(init)) {
        if (!(k in this)) this[k] = v;
      }
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.cancelBubble = true;
      this.stopPropagationCalls++;
    }
  }

  class MiniEventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, listener, options) {
      if (typeof listener !== 'function') return;
      const opts = typeof options === 'boolean' ? {capture: options} : (options || {});
      const capture = Boolean(opts.capture);
      const signal = opts.signal || null;
      if (signal?.aborted) return;
      let list = this._listeners.get(type);
      if (!list) {
        list = [];
        this._listeners.set(type, list);
      }
      if (list.some(entry => entry.listener === listener && entry.capture === capture)) return;
      const record = {listener, capture, once: Boolean(opts.once), signal, abortHandler: null};
      if (signal && typeof signal.addEventListener === 'function') {
        record.abortHandler = () => this.removeEventListener(type, listener, {capture});
        signal.addEventListener('abort', record.abortHandler, {once: true});
      }
      list.push(record);
    }
    removeEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.findIndex(entry => entry.listener === listener && entry.capture === capture);
      if (idx < 0) return;
      const [removed] = list.splice(idx, 1);
      if (removed.signal && removed.abortHandler) {
        removed.signal.removeEventListener('abort', removed.abortHandler);
      }
      if (!list.length) this._listeners.delete(type);
    }
    listenerCount(type, capture) {
      const list = this._listeners.get(type) || [];
      if (capture === undefined) return list.length;
      return list.filter(entry => entry.capture === Boolean(capture)).length;
    }
    dispatchEvent(rawEvent) {
      const event = rawEvent instanceof MiniEvent ? rawEvent : new MiniEvent(rawEvent?.type || 'event', rawEvent);
      if (!event.target) event.target = this;
      event.currentTarget = this;
      const list = this._listeners.get(event.type);
      if (list) {
        for (const entry of [...list]) {
          if (entry.once) this.removeEventListener(event.type, entry.listener, {capture: entry.capture});
          entry.listener.call(this, event);
        }
      }
      event.currentTarget = null;
      return !event.defaultPrevented;
    }
  }

  class MiniClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    add(...names) {
      for (const name of names) {
        if (name) this._set.add(name);
      }
    }
    remove(...names) {
      for (const name of names) this._set.delete(name);
    }
    contains(name) {
      return this._set.has(name);
    }
    toggle(name, force) {
      const want = force === undefined ? !this._set.has(name) : Boolean(force);
      if (want) this._set.add(name);
      else this._set.delete(name);
      return want;
    }
  }

  class MiniStyle {
    constructor() {
      this._props = new Map();
    }
    setProperty(name, value) {
      if (value == null || value === '') this._props.delete(name);
      else this._props.set(name, String(value));
    }
    getPropertyValue(name) {
      return this._props.get(name) || '';
    }
  }

  function camelToKebab(name) {
    return name.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
  }

  class MiniElement extends MiniEventTarget {
    constructor(tagName, ownerDocument = null) {
      super();
      this.tagName = String(tagName).toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDocument;
      this.parentElement = null;
      this.children = [];
      this.childNodes = this.children;
      this._attrs = new Map();
      this.classList = new MiniClassList(this);
      this.style = new MiniStyle();
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.textContent = '';
      this.offsetWidth = 0;
      this.offsetHeight = 0;
      this.focusCalls = [];
      this._rect = {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0};
      this._closestMap = new Map();
      this._src = '';
      this.complete = false;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.dataset = new Proxy({}, {
        get: (_, prop) => {
          if (typeof prop === 'symbol') return undefined;
          const attr = `data-${camelToKebab(prop)}`;
          return this._attrs.has(attr) ? this._attrs.get(attr) : undefined;
        },
        set: (_, prop, val) => {
          this._attrs.set(`data-${camelToKebab(String(prop))}`, String(val));
          return true;
        },
        deleteProperty: (_, prop) => {
          this._attrs.delete(`data-${camelToKebab(String(prop))}`);
          return true;
        },
        has: (_, prop) => this._attrs.has(`data-${camelToKebab(String(prop))}`)
      });
    }
    get src() {
      return this._src;
    }
    set src(value) {
      this._src = String(value);
      this._attrs.set('src', this._src);
      this.ownerDocument?._onImageSrcSet?.(this, this._src);
    }
    setAttribute(name, value) {
      this._attrs.set(name, String(value));
    }
    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    removeAttribute(name) {
      this._attrs.delete(name);
      if (name === 'src') this._src = '';
    }
    focus(opts) {
      this.focusCalls.push(opts || null);
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    getBoundingClientRect() {
      return this._rect;
    }
    closest(selector) {
      if (this._closestMap.has(selector)) return this._closestMap.get(selector);
      let cur = this;
      while (cur) {
        if (selector === 'dialog' && cur.tagName === 'DIALOG') return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n || typeof n === 'string') continue;
        if (n.parentElement && n.parentElement !== this) n.remove();
        if (!this.children.includes(n)) this.children.push(n);
        n.parentElement = this;
      }
    }
    replaceChildren(...nodes) {
      for (const old of this.children) old.parentElement = null;
      this.children.length = 0;
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    querySelectorAll(selector) {
      const out = [];
      const attrMatch = /^\[([a-z0-9-]+)\]$/.exec(selector);
      const clsMatch = /^\.([a-z0-9_-]+)$/i.exec(selector);
      const walk = node => {
        for (const child of node.children) {
          if (attrMatch && child.hasAttribute(attrMatch[1])) out.push(child);
          else if (clsMatch && child.classList.contains(clsMatch[1])) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  class MiniDocument extends MiniEventTarget {
    constructor() {
      super();
      this.activeElement = null;
      this.body = new MiniElement('body', this);
      this.createdImages = [];
      this._onImageSrcSet = null;
    }
    createElement(tag) {
      const el = new MiniElement(tag, this);
      if (String(tag).toLowerCase() === 'img') this.createdImages.push(el);
      return el;
    }
    createElementNS(_ns, tag) {
      return new MiniElement(tag, this);
    }
    querySelectorAll(selector) {
      return this.body.querySelectorAll(selector);
    }
  }

  class MiniWindow extends MiniEventTarget {
    constructor(innerWidth = 1280, innerHeight = 800) {
      super();
      this.innerWidth = innerWidth;
      this.innerHeight = innerHeight;
      this._computedStyles = new WeakMap();
    }
    setComputedStyle(el, styleObj) {
      this._computedStyles.set(el, styleObj);
    }
    getComputedStyle(el) {
      return this._computedStyles.get(el) || {transform: 'none'};
    }
  }

  return {MiniEvent, MiniEventTarget, MiniElement, MiniDocument, MiniWindow};
}

// ============================================================================
// 1. timeline.js unit tests
// ============================================================================

test('1.1: timeline.effectiveTime handles positive/negative/zero/NaN offsets and preserves delay window', () => {
  const {effectiveTime, lineIndex} = timeline;

  assert.equal(effectiveTime(10, 0), 10000);
  assert.equal(effectiveTime(10, 500), 9500);
  assert.equal(effectiveTime(10, -500), 10500);
  assert.equal(effectiveTime(0, 0), 0);

  // Non-finite inputs fall back safely to 0 for the invalid operand
  assert.equal(effectiveTime(10, NaN), 10000);
  assert.equal(effectiveTime(10, undefined), 10000);
  assert.equal(effectiveTime(10, Infinity), 10000);
  assert.equal(effectiveTime(10, 'bad'), 10000);
  assert.equal(effectiveTime(NaN, 0), 0);
  assert.equal(effectiveTime(undefined, -250), 250);
  assert.equal(effectiveTime('invalid', 500), -500);

  // Positive delay offset exceeding positionSeconds yields negative effective time so startMs:0 lines wait
  assert.equal(effectiveTime(1, 2000), -1000);
  assert.equal(lineIndex([{startMs: 0, endMs: 5000, text: 'Intro'}], 1, 2000), -1);
  assert.equal(lineIndex([{startMs: 0, endMs: 5000, text: 'Intro'}], 2, 2000), 0);
});

test('1.2: timeline.lineIndex covers empty, boundaries, <=16 linear, >16 binary search, unsorted fallback, overlapping, open-ended, ties, and gaps', () => {
  const {lineIndex} = timeline;

  assert.equal(lineIndex([], 5, 0), -1);
  assert.equal(lineIndex(null, 5, 0), -1);
  assert.equal(lineIndex(undefined, 5, 0), -1);

  // Exact start inclusive, end exclusive [startMs, endMs)
  const exact = [
    {startMs: 1000, endMs: 2000, text: 'A'},
    {startMs: 2000, endMs: 3000, text: 'B'}
  ];
  assert.equal(lineIndex(exact, 0.999, 0), -1);
  assert.equal(lineIndex(exact, 1.0, 0), 0);
  assert.equal(lineIndex(exact, 1.999, 0), 0);
  assert.equal(lineIndex(exact, 2.0, 0), 1);
  assert.equal(lineIndex(exact, 3.0, 0), -1);

  function verifyComplexSuite(padCount) {
    const pad = Array.from({length: padCount}, (_, idx) => ({
      startMs: idx * 200,
      endMs: idx * 200 + 100,
      text: `Pad ${idx}`
    }));
    const base = padCount * 200 + 1000;
    const lines = [
      ...pad,
      {startMs: base + 1000, endMs: base + 9000, text: 'Outer'},         // i + 0
      {startMs: base + 3000, endMs: base + 5000, text: 'Nested'},        // i + 1
      {startMs: base + 11000, endMs: null, text: 'Open-ended'},          // i + 2
      {startMs: base + 13000, endMs: base + 15000, text: 'Tie first'},   // i + 3
      {startMs: base + 13000, endMs: base + 14000, text: 'Tie second'},  // i + 4
      {startMs: base + 17000, endMs: base + 18000, text: 'Finite late'}  // i + 5
    ];
    const i = pad.length;

    assert.equal(lineIndex(lines, (base + 500) / 1000, 0), -1);
    assert.equal(lineIndex(lines, (base + 1000) / 1000, 0), i + 0);
    assert.equal(lineIndex(lines, (base + 3000) / 1000, 0), i + 1);
    assert.equal(lineIndex(lines, (base + 5000) / 1000, 0), i + 0);
    assert.equal(lineIndex(lines, (base + 9000) / 1000, 0), -1);
    assert.equal(lineIndex(lines, (base + 11000) / 1000, 0), i + 2);
    assert.equal(lineIndex(lines, (base + 13500) / 1000, 0), i + 4);
    assert.equal(lineIndex(lines, (base + 14500) / 1000, 0), i + 3);
    assert.equal(lineIndex(lines, (base + 15000) / 1000, 0), i + 2);
    assert.equal(lineIndex(lines, (base + 17500) / 1000, 0), i + 5);
    assert.equal(lineIndex(lines, (base + 20000) / 1000, 0), i + 2);
    assert.equal(lineIndex(lines, (base + 17500) / 1000, 1500), i + 2);
  }

  // <= 16 linear path vs > 16 binary search + prefixMaxEnd path
  verifyComplexSuite(0);
  verifyComplexSuite(16);

  // Finite gaps in > 16 binary path return -1
  const finiteLarge = Array.from({length: 20}, (_, idx) => ({
    startMs: idx * 2000 + 500,
    endMs: idx * 2000 + 1500,
    text: `L${idx}`
  }));
  assert.equal(lineIndex(finiteLarge, 0.2, 0), -1);
  assert.equal(lineIndex(finiteLarge, 1.7, 0), -1);
  assert.equal(lineIndex(finiteLarge, 50, 0), -1);

  // Unsorted > 16 lines trigger unsorted fallback cleanly
  const unsortedLarge = [
    ...Array.from({length: 16}, (_, idx) => ({startMs: (idx + 5) * 1000, endMs: (idx + 5) * 1000 + 500})),
    {startMs: 1000, endMs: 3000, text: 'Out-of-order early'},
    {startMs: 1000, endMs: 2500, text: 'Out-of-order tie'}
  ];
  assert.equal(unsortedLarge.length, 18);
  assert.equal(lineIndex(unsortedLarge, 1.5, 0), 17);
  assert.equal(lineIndex(unsortedLarge, 2.7, 0), 16);
  assert.equal(lineIndex(unsortedLarge, 3.2, 0), -1);
});

test('1.3: timeline.wordProgress and timeline.seekPosition handle boundaries, invalid spans, offset inversion, and clamping', () => {
  const {wordProgress, seekPosition, effectiveTime} = timeline;

  const word = {startMs: 2000, endMs: 4000, text: 'hello'};
  assert.equal(wordProgress(word, 1.5, 0), 0);
  assert.equal(wordProgress(word, 2.0, 0), 0);
  assert.equal(wordProgress(word, 2.5, 0), 0.25);
  assert.equal(wordProgress(word, 3.0, 0), 0.5);
  assert.equal(wordProgress(word, 3.5, 500), 0.5);
  assert.equal(wordProgress(word, 4.0, 0), 1);
  assert.equal(wordProgress(word, 8.0, 0), 1);

  assert.equal(wordProgress({startMs: 2000, endMs: 2000}, 2, 0), null);
  assert.equal(wordProgress({startMs: 3000, endMs: 2000}, 2.5, 0), null);
  assert.equal(wordProgress({startMs: 2000}, 2.5, 0), null);
  assert.equal(wordProgress({startMs: 2000, endMs: null}, 2.5, 0), null);
  assert.equal(wordProgress({startMs: 2000, endMs: ''}, 2.5, 0), null);
  assert.equal(wordProgress({startMs: NaN, endMs: 4000}, 2.5, 0), null);

  // seekPosition inverts effectiveTime offset and clamps >= 0
  const seekPos = seekPosition({startMs: 5000}, 500);
  assert.equal(seekPos, 5.5);
  assert.equal(effectiveTime(seekPos, 500), 5000);
  assert.equal(seekPosition({startMs: 5000}, -500), 4.5);
  assert.equal(seekPosition({startMs: 1000}, -2500), 0);
  assert.equal(seekPosition({startMs: -300}, 0), 0);

  // Non-finite safety
  assert.equal(seekPosition(null, 0), null);
  assert.equal(seekPosition({}, 0), null);
  assert.equal(seekPosition({startMs: ''}, 0), null);
  assert.equal(seekPosition({startMs: NaN}, 0), null);
  assert.equal(seekPosition({startMs: Infinity}, 0), null);
  assert.equal(seekPosition({startMs: 2500}, NaN), 2.5);
  assert.equal(seekPosition({startMs: 2500}, Infinity), 2.5);
});

// ============================================================================
// 2. library-state.js unit tests
// ============================================================================

function makeTrack(id, overrides = {}) {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    album: `Album ${id}`,
    duration: 180,
    valid: true,
    supported: true,
    coverUrl: `still-cover://art/${id.repeat(64).slice(0, 64)}.jpg`,
    coverThumbnailUrl: `still-cover://art/${id.repeat(64).slice(0, 64)}.jpg`,
    ...overrides
  };
}

function makeSnapshot(revision, libSeq, metaSeq, tracks, playlists = []) {
  return {
    revision,
    tracks,
    playlists,
    folders: ['/music'],
    status: {status: 'ready', readOnly: false},
    eventCursors: {
      library: {streamId: 'lib-stream', sequence: libSeq},
      metadata: {streamId: 'meta-stream', sequence: metaSeq}
    }
  };
}

test('2.1: library-state installs snapshots and rejects stale revisions and duplicate/stale eventIds', () => {
  const changes = [];
  const errors = [];
  const store = libraryState.createLibraryState({
    fetchSnapshot: async () => null,
    onChange: (val, change) => changes.push({val, change}),
    onError: msg => errors.push(msg)
  });

  const snap1 = makeSnapshot(
    1,
    10,
    5,
    [makeTrack('a'), makeTrack('b')],
    [{id: 'pl1', name: 'Favorites', trackIds: ['a', 'b']}]
  );
  assert.equal(store.receive(snap1), true);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].change.full, true);
  assert.equal(changes[0].change.structural, true);
  assert.deepEqual(changes[0].change.changedTrackIds, ['a', 'b']);
  assert.equal(store.snapshot().revision, 1);
  assert.equal(store.snapshot().playlists.length, 1);
  assert.equal(store.getTrack('a').title, 'Title a');

  // Stale revision snapshot rejected
  assert.equal(store.receive(makeSnapshot(0, 11, 5, [makeTrack('a')])), false);
  // Same revision with regressed cursor rejected
  assert.equal(store.receive(makeSnapshot(1, 9, 5, [makeTrack('a')])), false);
  assert.equal(changes.length, 1);
  assert.equal(store.snapshot().revision, 1);

  // Duplicate and stale eventIds rejected
  assert.equal(store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:10',
    baseRevision: 1,
    revision: 2,
    tracks: [makeTrack('a', {title: 'Dup'})],
    removedTrackIds: []
  }), false);
  assert.equal(store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:9',
    baseRevision: 1,
    revision: 2,
    tracks: [makeTrack('a', {title: 'Stale'})],
    removedTrackIds: []
  }), false);
  assert.equal(store.receive({
    kind: 'library-delta',
    eventId: 'metadata:meta-stream:5',
    baseRevision: 1,
    revision: 1,
    tracks: [makeTrack('a', {coverUrl: 'still-cover://art/' + 'c'.repeat(64) + '.png'})],
    removedTrackIds: []
  }), false);
  assert.equal(changes.length, 1);
  assert.equal(store.getTrack('a').title, 'Title a');
  assert.equal(errors.length, 0);
});

test('2.2: library-state applies sequential structural library-delta and metadata-only delta', () => {
  const changes = [];
  const store = libraryState.createLibraryState({
    fetchSnapshot: async () => null,
    onChange: (val, change) => changes.push({val, change})
  });

  store.receive(makeSnapshot(
    1,
    1,
    1,
    [makeTrack('a'), makeTrack('b')],
    [{id: 'p1', name: 'List 1', trackIds: ['a', 'b']}]
  ));

  // Sequential structural delta: add c, update a.title, remove b, update playlists
  const okStruct = store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:2',
    baseRevision: 1,
    revision: 2,
    tracks: [makeTrack('a', {title: 'Updated A'}), makeTrack('c')],
    removedTrackIds: ['b'],
    trackIds: ['c', 'a'],
    playlists: [{id: 'p1', name: 'List 1 Renamed', trackIds: ['c', 'a']}],
    folders: ['/music', '/lossless']
  });
  assert.equal(okStruct, true);
  assert.equal(changes.length, 2);
  assert.equal(changes[1].change.full, false);
  assert.equal(changes[1].change.structural, true);
  assert.equal(changes[1].change.playlistsChanged, true);
  assert.equal(changes[1].change.foldersChanged, true);
  assert.equal(store.snapshot().revision, 2);
  assert.deepEqual(store.snapshot().tracks.map(t => t.id), ['c', 'a']);
  assert.equal(store.getTrack('b'), undefined);
  assert.equal(store.getTrack('a').title, 'Updated A');
  assert.equal(store.snapshot().playlists[0].name, 'List 1 Renamed');

  // Metadata-only delta (cover URLs updated, same revision, fresh track object in getTrack())
  const beforeTrackA = store.getTrack('a');
  const nextCover = 'still-cover://art/' + 'f'.repeat(64) + '.webp';
  const okMeta = store.receive({
    kind: 'library-delta',
    eventId: 'metadata:meta-stream:2',
    baseRevision: 2,
    revision: 2,
    tracks: [{...beforeTrackA, coverUrl: nextCover, coverThumbnailUrl: nextCover}],
    removedTrackIds: []
  });
  assert.equal(okMeta, true);
  assert.equal(changes.length, 3);
  assert.equal(changes[2].change.full, false);
  assert.equal(changes[2].change.structural, false);
  assert.deepEqual(changes[2].change.coverTrackIds, ['a']);
  assert.deepEqual(changes[2].change.changedTrackIds, ['a']);
  assert.equal(store.snapshot().revision, 2);
  const afterTrackA = store.getTrack('a');
  assert.notEqual(afterTrackA, beforeTrackA);
  assert.equal(afterTrackA.coverUrl, nextCover);
  assert.equal(store.snapshot().tracks[1], afterTrackA);
});

test('2.3: library-state gap-triggered fetchSnapshot resync buffers deltas while in-flight and replays in order', async () => {
  const fetchDeferred = deferred();
  let fetchCalls = 0;
  const changes = [];
  const store = libraryState.createLibraryState({
    fetchSnapshot: () => {
      fetchCalls++;
      return fetchDeferred.promise;
    },
    onChange: (val, change) => changes.push({revision: val.revision, change})
  });

  store.receive(makeSnapshot(1, 1, 1, [makeTrack('a')]));

  // Gap delta: baseRevision 2 > revision 1 and seq 3 != 1 + 1
  const res3 = store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:3',
    baseRevision: 2,
    revision: 3,
    tracks: [makeTrack('c')],
    removedTrackIds: [],
    trackIds: ['a', 'b', 'c']
  });
  assert.equal(res3, false);

  // Additional delta arrives while snapshot fetch is in-flight
  const res4 = store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:4',
    baseRevision: 3,
    revision: 4,
    tracks: [makeTrack('d')],
    removedTrackIds: [],
    trackIds: ['a', 'b', 'c', 'd']
  });
  assert.equal(res4, false);

  await flushMicrotasks(2);
  assert.equal(fetchCalls, 1);

  fetchDeferred.resolve(makeSnapshot(2, 2, 1, [makeTrack('a'), makeTrack('b')]));
  await store.whenSettled();

  assert.equal(fetchCalls, 1);
  assert.equal(store.snapshot().revision, 4);
  assert.deepEqual(store.snapshot().tracks.map(t => t.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(changes.map(c => c.revision), [1, 2, 3, 4]);
});

test('2.4: library-state recovers from maxBuffered overflow and ignores late events/snapshots after dispose()', async () => {
  // Part A: maxBuffered overflow recovery
  const fetch1 = deferred();
  const fetch2 = deferred();
  const fetches = [fetch1.promise, fetch2.promise];
  let fetchIndex = 0;
  const errors = [];

  const store = libraryState.createLibraryState({
    fetchSnapshot: () => fetches[fetchIndex++],
    onError: msg => errors.push(msg),
    maxBuffered: 2
  });

  store.receive(makeSnapshot(1, 1, 1, [makeTrack('a')]));

  // Trigger sync with seq 3 (buffered #1), then send seq 4 (#2), then seq 5 (overflows maxBuffered=2!)
  store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:3',
    baseRevision: 2,
    revision: 3,
    tracks: [makeTrack('c')],
    removedTrackIds: [],
    trackIds: ['a', 'b', 'c']
  });
  store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:4',
    baseRevision: 3,
    revision: 4,
    tracks: [makeTrack('d')],
    removedTrackIds: [],
    trackIds: ['a', 'b', 'c', 'd']
  });
  store.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:5',
    baseRevision: 4,
    revision: 5,
    tracks: [makeTrack('e')],
    removedTrackIds: [],
    trackIds: ['a', 'b', 'c', 'd', 'e']
  });

  await flushMicrotasks(2);
  assert.equal(fetchIndex, 1);

  // First snapshot is at rev 2; overflow discarded seq 3 & 4 so replaying seq 5 sees gap and triggers attempt #2
  fetch1.resolve(makeSnapshot(2, 2, 1, [makeTrack('a'), makeTrack('b')]));
  await flushMicrotasks(4);
  assert.equal(fetchIndex, 2);

  fetch2.resolve(makeSnapshot(4, 4, 1, [makeTrack('a'), makeTrack('b'), makeTrack('c'), makeTrack('d')]));
  await store.whenSettled();

  assert.equal(store.snapshot().revision, 5);
  assert.deepEqual(store.snapshot().tracks.map(t => t.id), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(errors.length, 0);

  // Part B: dispose() stops processing and ignores late resolved snapshot
  const lateFetch = deferred();
  const disposedChanges = [];
  const disposedErrors = [];
  const disposable = libraryState.createLibraryState({
    fetchSnapshot: () => lateFetch.promise,
    onChange: (_val, change) => disposedChanges.push(change),
    onError: msg => disposedErrors.push(msg)
  });

  disposable.receive(makeSnapshot(1, 1, 1, [makeTrack('a')]));
  assert.equal(disposedChanges.length, 1);

  disposable.resync();
  await flushMicrotasks(2);
  disposable.dispose();

  lateFetch.resolve(makeSnapshot(2, 2, 1, [makeTrack('a'), makeTrack('b')]));
  await disposable.whenSettled();

  assert.equal(disposable.receive(makeSnapshot(3, 3, 1, [makeTrack('a')])), false);
  assert.equal(disposable.receive({
    kind: 'library-delta',
    eventId: 'library:lib-stream:2',
    baseRevision: 1,
    revision: 2,
    tracks: [makeTrack('b')],
    removedTrackIds: [],
    trackIds: ['a', 'b']
  }), false);
  assert.equal(disposedChanges.length, 1);
  assert.equal(disposedErrors.length, 0);
  assert.equal(disposable.snapshot().revision, 1);
});

// ============================================================================
// 3. glass.js pure controller unit tests
// ============================================================================

test('3.1: glass.deriveAccent satisfies WCAG >= 4.5 contrast across dark/mid/bright/saturated/invalid colors', () => {
  const {deriveAccent, contrast, DEFAULT_ACCENT} = glass;
  const inputs = ['#000000', '#ffffff', '#ff0000', '#0000ff', '#ffd700', '#1a1d24'];

  for (const hex of inputs) {
    const derived = deriveAccent(hex);
    assert.equal(derived.raw, hex.toUpperCase());
    assert.ok(contrast(derived.readable, '#465161') >= 4.5, `Expected readable contrast >= 4.5 for ${hex}, got ${contrast(derived.readable, '#465161')}`);
    assert.ok(contrast(derived.readable, '#14161B') >= 4.5, `Expected dark-surface contrast >= 4.5 for ${hex}`);
    assert.ok(contrast(derived.raw, derived.ink) >= 4.5, `Expected ink contrast >= 4.5 for ${hex}`);
    assert.match(derived.rgb, /^\d+, \d+, \d+$/);
    assert.match(derived.readableRgb, /^\d+, \d+, \d+$/);
  }

  for (const invalid of ['', 'red', '#123', '#GGGGGG', null, undefined, 42]) {
    const derived = deriveAccent(invalid);
    assert.equal(derived.raw, DEFAULT_ACCENT);
    assert.ok(contrast(derived.readable, '#465161') >= 4.5);
  }
});

test('3.2: glass.createAccentController handles preview, cancelPreview, commit, save-error rollback, and stale async guard', async () => {
  const painted = [];
  const committed = [];
  let errorCount = 0;
  let saveImpl = async color => ({appearance: {accentColor: color, accentMode: 'color'}});

  const ctrl = glass.createAccentController({
    initial: '#A8B9FF',
    initialMode: 'color',
    paint: (color, mode) => painted.push({color, mode}),
    save: (color, mode) => saveImpl(color, mode),
    onCommit: (color, _res, mode) => committed.push({color, mode}),
    onError: () => errorCount++
  });

  // Invalid preview ignored
  assert.equal(ctrl.preview('not-a-hex'), false);
  assert.equal(ctrl.preview('#112233', 'invalid'), false);

  // Preview & cancelPreview
  assert.equal(ctrl.preview('#FF0000'), true);
  assert.equal(ctrl.snapshot().draft, '#FF0000');
  assert.equal(ctrl.snapshot().committed, '#A8B9FF');
  ctrl.cancelPreview();
  assert.equal(ctrl.snapshot().draft, '#A8B9FF');
  assert.deepEqual(painted.at(-1), {color: '#A8B9FF', mode: 'color'});

  // Successful commit
  assert.equal(ctrl.commit('#83D7E8'), true);
  await flushMicrotasks();
  assert.equal(ctrl.snapshot().committed, '#83D7E8');
  assert.equal(ctrl.snapshot().draft, '#83D7E8');
  assert.equal(ctrl.snapshot().busy, false);
  assert.deepEqual(committed.at(-1), {color: '#83D7E8', mode: 'color'});

  // Save-error rollback to confirmed accent
  saveImpl = async () => { throw new Error('disk write failed'); };
  assert.equal(ctrl.commit('#FF0000'), true);
  await flushMicrotasks();
  assert.equal(errorCount, 1);
  assert.equal(ctrl.snapshot().committed, '#83D7E8');
  assert.equal(ctrl.snapshot().draft, '#83D7E8');
  assert.deepEqual(painted.at(-1), {color: '#83D7E8', mode: 'color'});

  // Stale async commit guard: first save rejects after newer preview/commit supersedes it
  const save1 = deferred();
  const save2 = deferred();
  let callIdx = 0;
  saveImpl = () => (callIdx++ === 0 ? save1.promise : save2.promise);

  assert.equal(ctrl.commit('#111111'), true);
  assert.equal(ctrl.snapshot().busy, true);
  assert.equal(ctrl.commit('#222222'), true);

  // Reject stale commit #1 — must NOT roll back '#222222' or increment errorCount
  save1.reject(new Error('stale failure'));
  await flushMicrotasks();
  assert.equal(errorCount, 1);
  assert.equal(ctrl.snapshot().draft, '#222222');

  // Resolve latest commit #2
  save2.resolve({appearance: {accentColor: '#222222', accentMode: 'none'}});
  await flushMicrotasks();
  assert.equal(ctrl.snapshot().committed, '#222222');
  assert.equal(ctrl.snapshot().busy, false);
  assert.deepEqual(ctrl.snapshotTheme().committed, {accentColor: '#222222', accentMode: 'none'});
});

test('3.3: glass.createBackdropController handles initial load, switch, same-URL idempotency, superseding, and clear', async () => {
  const loads = new Map();
  const loadCalls = [];
  const commits = [];
  const clears = [];
  let settles = 0;

  const ctrl = glass.createBackdropController({
    load: url => {
      loadCalls.push(url);
      const d = deferred();
      loads.set(url, d);
      return d.promise;
    },
    commit: (image, meta) => commits.push({image, meta}),
    clear: opts => clears.push(opts),
    settle: () => settles++
  });

  // Initial load
  ctrl.update({key: 'k1', url: 'still-cover://1'});
  await flushMicrotasks();
  assert.deepEqual(loadCalls, ['still-cover://1']);
  loads.get('still-cover://1').resolve({id: 'img1'});
  await flushMicrotasks();
  assert.equal(commits.length, 1);
  assert.equal(ctrl.snapshot().activeUrl, 'still-cover://1');

  // Same key + same URL is idempotent
  ctrl.update({key: 'k1', url: 'still-cover://1'});
  await flushMicrotasks();
  assert.equal(loadCalls.length, 1);
  assert.equal(commits.length, 1);

  // Different key + same active URL does not reload
  ctrl.update({key: 'k2', url: 'still-cover://1'});
  await flushMicrotasks();
  assert.equal(loadCalls.length, 1);
  assert.equal(ctrl.snapshot().key, 'k2');

  // Rapid switch supersedes in-flight load
  ctrl.update({key: 'k3', url: 'still-cover://3'});
  await flushMicrotasks();
  ctrl.update({key: 'k4', url: 'still-cover://4'});
  await flushMicrotasks();
  assert.deepEqual(loadCalls, ['still-cover://1', 'still-cover://3', 'still-cover://4']);

  // Stale load resolves/rejects late -> ignored
  loads.get('still-cover://3').resolve({id: 'stale3'});
  await flushMicrotasks();
  assert.equal(commits.length, 1);

  loads.get('still-cover://4').resolve({id: 'img4'});
  await flushMicrotasks();
  assert.equal(commits.length, 2);
  assert.deepEqual(commits[1], {image: {id: 'img4'}, meta: {url: 'still-cover://4', immediate: false}});

  // Clear when inactive (with reducedMotion settling)
  ctrl.update({key: '', url: '', reducedMotion: true});
  assert.equal(settles, 1);
  assert.deepEqual(clears, [{immediate: true}]);
  assert.equal(ctrl.snapshot().activeUrl, '');
});

test('3.4: glass.createSleeveGesture handles vertical/horizontal axis lock, threshold commit, snap-back, click suppression, and cancel', () => {
  let nowMs = 1000;
  const previews = [];
  const commits = [];
  const gesture = glass.createSleeveGesture({
    now: () => nowMs,
    preview: (offset, active) => previews.push({offset, active}),
    commit: (dir, key) => commits.push({dir, key})
  });

  // Non-primary / secondary button ignored
  assert.equal(gesture.start({pointerId: 1, x: 100, y: 100, width: 300, key: 'k1', primary: false}), false);
  assert.equal(gesture.start({pointerId: 1, x: 100, y: 100, width: 300, key: 'k1', button: 2}), false);

  // Vertical lock blocks subsequent horizontal swipe
  assert.equal(gesture.start({pointerId: 1, x: 100, y: 100, width: 300, key: 'k1'}), true);
  assert.equal(gesture.move({pointerId: 1, x: 102, y: 115}), false);
  assert.equal(gesture.snapshot().axis, 'vertical');
  assert.equal(gesture.move({pointerId: 1, x: 20, y: 115}), false);
  assert.equal(gesture.end({pointerId: 1, key: 'k1'}), false);
  assert.equal(commits.length, 0);
  assert.equal(gesture.consumeClick(1), true);
  assert.equal(gesture.consumeClick(1), false);

  // Horizontal drag left past threshold (>= max(48, 300*0.13) = 48) triggers 'next' and suppresses click
  assert.equal(gesture.start({pointerId: 2, x: 200, y: 100, width: 300, key: 'k1'}), true);
  assert.equal(gesture.move({pointerId: 2, x: 140, y: 105}), true);
  assert.equal(gesture.snapshot().axis, 'horizontal');
  assert.ok(previews.at(-1).active === true && previews.at(-1).offset < 0);
  assert.equal(gesture.end({pointerId: 2, key: 'k1'}), true);
  assert.deepEqual(commits, [{dir: 'next', key: 'k1'}]);
  assert.deepEqual(previews.at(-1), {offset: 0, active: false});
  assert.equal(gesture.consumeClick(1), true);

  // Horizontal drag right past threshold triggers 'previous'
  assert.equal(gesture.start({pointerId: 3, x: 100, y: 100, width: 300, key: 'k1'}), true);
  assert.equal(gesture.move({pointerId: 3, x: 165, y: 102}), true);
  assert.equal(gesture.end({pointerId: 3, key: 'k1'}), true);
  assert.deepEqual(commits[1], {dir: 'previous', key: 'k1'});
  nowMs += 500; // Suppression window expires after 400ms
  assert.equal(gesture.consumeClick(1), false);

  // Sub-threshold horizontal drag snaps back without committing
  assert.equal(gesture.start({pointerId: 4, x: 100, y: 100, width: 300, key: 'k1'}), true);
  assert.equal(gesture.move({pointerId: 4, x: 120, y: 101}), true);
  assert.equal(gesture.end({pointerId: 4, key: 'k1'}), false);
  assert.equal(commits.length, 2);
  assert.deepEqual(previews.at(-1), {offset: 0, active: false});
  assert.equal(gesture.consumeClick(1), true);

  // cancelIfChanged cancels when key changes
  assert.equal(gesture.start({pointerId: 5, x: 100, y: 100, width: 300, key: 'k1'}), true);
  gesture.move({pointerId: 5, x: 125, y: 100});
  gesture.cancelIfChanged('k2');
  assert.equal(gesture.snapshot(), null);
  assert.equal(gesture.consumeClick(1), true);
});

function makeSpectrumFrame(overrides = {}) {
  const levelDb = overrides.dbfs ?? -20;
  return {
    available: true,
    status: 'running',
    source: 'local',
    trackId: 't1',
    generation: 1,
    schemaVersion: 1,
    units: 'dBFS',
    floorDbfs: -100,
    ceilingDbfs: 0,
    calibration: 'rms-full-scale-1',
    fftSize: 4096,
    window: 'hann-periodic',
    analyzedSampleRate: 48000,
    channels: 2,
    streamId: 'a'.repeat(64),
    sequence: 1,
    ageMs: 0,
    bands: Array.from({length: 48}, (_, idx) => ({
      lowHz: idx * 100 + 20,
      highHz: idx * 100 + 110,
      dbfs: levelDb,
      hasBins: true
    })),
    ...overrides
  };
}

test('3.5: glass.createSpectrumController handles attack/release smoothing, pause fade, expiry, and stream retirement', () => {
  let timeMs = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  const rafs = new Map();
  const painted = [];

  const ctrl = glass.createSpectrumController({
    paint: levels => painted.push(levels ? [...levels] : null),
    now: () => timeMs,
    schedule: (fn, delay) => {
      const id = nextTimerId++;
      timers.set(id, {fn, at: timeMs + Math.max(0, delay)});
      return id;
    },
    cancel: id => timers.delete(id),
    requestFrame: fn => {
      const id = nextTimerId++;
      rafs.set(id, fn);
      return id;
    },
    cancelFrame: id => rafs.delete(id)
  });

  function stepRaf(dtMs) {
    timeMs += dtMs;
    const due = [...rafs.entries()];
    rafs.clear();
    for (const [, fn] of due) fn();
    for (const [id, t] of [...timers.entries()]) {
      if (t.at <= timeMs) {
        timers.delete(id);
        t.fn();
      }
    }
  }

  const playingPlayer = {
    source: 'local',
    available: true,
    state: 'playing',
    volume: 1,
    currentTrackId: 't1',
    generation: 1
  };
  ctrl.updatePlayer(playingPlayer);
  assert.equal(ctrl.eligible(), true);
  const owner = ctrl.owner();

  // Attack smoothing toward 0.8 (-20 dBFS) over 16ms
  assert.equal(ctrl.receive(makeSpectrumFrame({sequence: 1, dbfs: -20}), {owner, rttMs: 0}), true);
  stepRaf(16);
  const afterAttack = painted.at(-1)[0];
  const expectedAttack = 0.8 * (1 - Math.exp(-16 / 48));
  assert.ok(Math.abs(afterAttack - expectedAttack) < 1e-6);

  // Release smoothing toward 0.0 (-100 dBFS) is slower than attack
  assert.equal(ctrl.receive(makeSpectrumFrame({sequence: 2, dbfs: -100}), {owner, rttMs: 0}), true);
  stepRaf(16);
  const afterRelease = painted.at(-1)[0];
  const expectedRelease = afterAttack * Math.exp(-16 / 180);
  assert.ok(Math.abs(afterRelease - expectedRelease) < 1e-6);
  assert.ok((afterAttack - 0) / 0.8 > (afterAttack - afterRelease) / afterAttack);

  // Fade on paused frame status (releaseTarget caps deadline to <= now + 100ms)
  assert.equal(ctrl.receive(makeSpectrumFrame({sequence: 3, dbfs: -10}), {owner, rttMs: 0}), true);
  stepRaf(16);
  const beforeFade = painted.at(-1)[0];
  assert.equal(ctrl.receive({available: false, status: 'paused'}, {owner}), false);
  stepRaf(50);
  const midFade = painted.at(-1)[0];
  assert.ok(midFade > 0 && midFade < beforeFade);
  stepRaf(60);
  assert.equal(painted.at(-1), null);

  // Expiry on stale timestamp (ageMs >= 250 rejected; active frame expires after remaining ms)
  assert.equal(ctrl.receive(makeSpectrumFrame({sequence: 4, ageMs: 250}), {owner, rttMs: 0}), false);
  assert.equal(ctrl.receive(makeSpectrumFrame({sequence: 5, ageMs: 150, dbfs: 0}), {owner, rttMs: 0}), true);
  stepRaf(16);
  assert.ok(painted.at(-1)[0] > 0);
  stepRaf(90); // past 100ms remaining deadline
  assert.equal(painted.at(-1), null);
  assert.equal(ctrl.snapshot().fresh, false);

  // Stream retirement when streamId switches on same owner
  const streamA = 'a'.repeat(64);
  const streamB = 'b'.repeat(64);
  assert.equal(ctrl.receive(makeSpectrumFrame({streamId: streamA, sequence: 6}), {owner}), true);
  assert.equal(ctrl.receive(makeSpectrumFrame({streamId: streamB, sequence: 1}), {owner}), true);
  assert.equal(ctrl.receive(makeSpectrumFrame({streamId: streamA, sequence: 7}), {owner}), false);

  // Track/generation change bumps owner and immediately clears display on pause/stop
  ctrl.updatePlayer({...playingPlayer, generation: 2});
  assert.notEqual(ctrl.owner(), owner);
  assert.equal(ctrl.receive(makeSpectrumFrame({streamId: streamB, sequence: 2, generation: 2}), {owner}), false);
  assert.equal(ctrl.receive(makeSpectrumFrame({streamId: streamB, sequence: 3, generation: 2}), {owner: ctrl.owner()}), true);
  stepRaf(16);
  assert.ok(painted.at(-1)[0] > 0);
  ctrl.updatePlayer({...playingPlayer, state: 'stopped'});
  assert.equal(painted.at(-1), null);
  assert.equal(ctrl.eligible(), false);

  ctrl.dispose();
});

test('3.6: glass.contextNeighbors and glass.layoutMode classify slices and viewport aspect ratios', () => {
  const {contextNeighbors, layoutMode} = glass;
  const player = {source: 'local', generation: 3};
  const items = [0, 1, 2, 3, 4].map(index => ({index, key: `k${index}`, title: `Track ${index}`}));
  const mkCtx = currentIndex => ({
    status: 'ready',
    source: 'local',
    contextId: 'ctx-1',
    generation: 3,
    currentIndex,
    capabilities: {predictNeighbors: true},
    items
  });

  const atStart = contextNeighbors(player, mkCtx(0));
  assert.equal(atStart.previous, null);
  assert.equal(atStart.previousOuter, null);
  assert.equal(atStart.next.key, 'k1');
  assert.equal(atStart.nextOuter.key, 'k2');
  assert.equal(atStart.canNavigate, true);

  const atMid = contextNeighbors(player, mkCtx(2));
  assert.equal(atMid.previousOuter.key, 'k0');
  assert.equal(atMid.previous.key, 'k1');
  assert.equal(atMid.next.key, 'k3');
  assert.equal(atMid.nextOuter.key, 'k4');

  const atEnd = contextNeighbors(player, mkCtx(4));
  assert.equal(atEnd.previousOuter.key, 'k2');
  assert.equal(atEnd.previous.key, 'k3');
  assert.equal(atEnd.next, null);
  assert.equal(atEnd.nextOuter, null);

  assert.equal(contextNeighbors(player, null), null);
  assert.equal(contextNeighbors(player, {...mkCtx(0), items: []}), null);
  assert.equal(contextNeighbors(player, {...mkCtx(0), status: 'loading'}), null);
  assert.equal(contextNeighbors(player, {...mkCtx(0), generation: 9}), null);

  assert.equal(layoutMode(1280, 800), 'wide');
  assert.equal(layoutMode(721, 600), 'wide');
  assert.equal(layoutMode(720, 600), 'compact');
  assert.equal(layoutMode(600, 900), 'portrait');
  assert.equal(layoutMode(800, 800), 'portrait');
  assert.equal(layoutMode(0, 800), 'wide');
  assert.equal(layoutMode(NaN, 800), 'wide');
});

// ============================================================================
// 4. bootstrap.js unit tests
// ============================================================================

test('4.1: bootstrap.createReadonlyView enforces deep Proxy immutability, frozen DTO compatibility, and WeakMap caching', () => {
  const ro = bootstrap.createReadonlyView();

  const source = {
    nested: {count: 1, deep: {flag: true}},
    list: [{id: 't1'}, {id: 't2'}]
  };
  const view = ro(source);

  assert.equal(ro(source), view);
  assert.equal(ro(source.nested), view.nested);
  assert.equal(ro(42), 42);
  assert.equal(ro(null), null);

  // Mutating root, nested object, or nested array throws TypeError
  assert.throws(() => { view.nested = {}; }, TypeError);
  assert.throws(() => { delete view.nested; }, TypeError);
  assert.throws(() => { Object.defineProperty(view, 'extra', {value: 1}); }, TypeError);
  assert.throws(() => { Object.setPrototypeOf(view, null); }, TypeError);
  assert.throws(() => { Object.preventExtensions(view); }, TypeError);
  assert.throws(() => { view.nested.deep.flag = false; }, TypeError);
  assert.throws(() => { delete view.nested.deep.flag; }, TypeError);
  assert.throws(() => { view.list.push({id: 't3'}); }, TypeError);
  assert.throws(() => { view.list[0].id = 'mutated'; }, TypeError);

  // Deeply Object.freeze'd DTO compatibility (contextBridge simulation)
  const frozenDto = Object.freeze({
    id: 'dto-1',
    meta: Object.freeze({title: 'Frozen', tags: Object.freeze(['a', 'b'])})
  });
  const roDto = ro(frozenDto);
  assert.equal(roDto.id, 'dto-1');
  assert.equal(roDto.meta.title, 'Frozen');
  assert.equal(Array.isArray(roDto.meta.tags), true);
  assert.deepEqual(Object.keys(roDto.meta), ['title', 'tags']);
  assert.deepEqual(Reflect.ownKeys(roDto.meta.tags), ['0', '1', 'length']);
  assert.equal(Object.getOwnPropertyDescriptor(roDto.meta, 'title').value, 'Frozen');
  assert.equal(Object.getOwnPropertyDescriptor(roDto.meta.tags, 'length').value, 2);
  assert.equal('tags' in roDto.meta, true);
  assert.throws(() => { roDto.meta.title = 'Changed'; }, TypeError);
});

test('4.2: bootstrap.createRuntime handles DI, module validation, start() idempotency, and exact dispose() order', () => {
  function baseModules(log, opts = {}) {
    const appInstance = {
      state: {
        capabilities: opts.capabilities || {dacAuthorization: true, persistUIState: true},
        player: opts.player || {readOnly: false}
      },
      start: () => { log.push('app.start'); return 'started'; },
      dispose: () => log.push('app.dispose')
    };
    const glassInstance = {
      init: () => log.push('glass.init'),
      dispose: () => log.push('glass.dispose')
    };
    const registeredSections = new Map();
    const featuresInstance = {
      registerSettingsSection: (id, fn) => registeredSections.set(id, fn),
      dispose: () => log.push('features.dispose'),
      registeredSections
    };
    return [
      {name: 'timeline', create: () => ({ok: true})},
      {name: 'libraryState', create: () => ({ok: true})},
      {name: 'app', create: deps => { log.push({appDeps: deps}); return appInstance; }},
      {name: 'glass', create: () => glassInstance},
      {name: 'features', create: () => featuresInstance}
    ];
  }

  // Missing required module throws
  for (const required of ['timeline', 'libraryState', 'app', 'glass', 'features']) {
    const filtered = baseModules([]).filter(m => m.name !== required);
    assert.throws(() => bootstrap.createRuntime(filtered), new RegExp(`Missing renderer module: ${required}`));
  }

  // Duplicate or invalid entry throws
  assert.throws(
    () => bootstrap.createRuntime([...baseModules([]), {name: 'timeline', create: () => ({})}]),
    /Invalid or duplicate renderer module/
  );
  assert.throws(
    () => bootstrap.createRuntime([{name: 'timeline', create: null}]),
    /Invalid or duplicate renderer module/
  );

  // Optional helper modules absent -> passed as null
  const logNoOpt = [];
  const runtimeNoOpt = bootstrap.createRuntime(baseModules(logNoOpt));
  assert.equal(logNoOpt[0].appDeps.coverPool, null);
  assert.equal(logNoOpt[0].appDeps.popover, null);

  // Full DI with optional helper modules + desktopControls + dacAuthorization
  const logFull = [];
  const runtimeFull = bootstrap.createRuntime(
    [
      ...baseModules(logFull),
      {name: 'coverPool', create: () => ({id: 'cp'})},
      {name: 'popover', create: () => ({id: 'pop'})}
    ],
    {
      desktopControls: {
        createModule: () => ({
          render: () => 'desktop-el',
          dispose: () => logFull.push('desktopModule.dispose')
        })
      },
      dacAuthorization: {
        createModule: () => ({render: () => 'dac-el'})
      }
    }
  );
  assert.deepEqual(logFull[0].appDeps.coverPool, {id: 'cp'});
  assert.deepEqual(logFull[0].appDeps.popover, {id: 'pop'});
  assert.equal(runtimeFull.features.registeredSections.get('desktop')({}), 'desktop-el');
  assert.equal(runtimeFull.features.registeredSections.get('dac-authorization')({}), 'dac-el');

  // start() idempotency
  assert.equal(runtimeFull.start(), 'started');
  assert.equal(runtimeFull.start(), undefined);
  assert.deepEqual(logFull.slice(1), ['glass.init', 'app.start']);

  // dispose() exact order: desktopModule -> features -> glass -> app, and idempotency
  runtimeFull.dispose();
  runtimeFull.dispose();
  assert.deepEqual(logFull.slice(3), [
    'desktopModule.dispose',
    'features.dispose',
    'glass.dispose',
    'app.dispose'
  ]);
});

// ============================================================================
// 5. popover.js & cover-pool.js unit tests
// ============================================================================

test('5.1: popover.createPopoverManager enforces mutual exclusion, escape priority, global dismiss, and dispose()', () => {
  const {MiniEvent, MiniDocument, MiniWindow} = createMockEventEnv();
  const doc = new MiniDocument();
  const win = new MiniWindow(1280, 800);
  const mgr = popover.createPopoverManager({doc, win});
  mgr.bindGlobalDismiss();

  const state = {
    sort: {open: false, closes: []},
    order: {open: false, closes: []},
    glassSelect: {open: false, closes: []},
    contextMenu: {open: false, closes: []}
  };
  const insideNode = doc.createElement('div');
  const outsideNode = doc.createElement('div');

  mgr.register('sort', {
    contains: target => target === insideNode,
    isOpen: () => state.sort.open,
    close: rf => { state.sort.open = false; state.sort.closes.push(rf); },
    closeOnScroll: false,
    closeOnResize: false
  });
  mgr.register('order', {
    contains: () => false,
    isOpen: () => state.order.open,
    close: rf => { state.order.open = false; state.order.closes.push(rf); }
  });
  mgr.register('glassSelect', {
    contains: () => false,
    isOpen: () => state.glassSelect.open,
    close: rf => { state.glassSelect.open = false; state.glassSelect.closes.push(rf); },
    closeOnScroll: () => true
  });
  mgr.register('contextMenu', {
    contains: () => false,
    isOpen: () => state.contextMenu.open,
    close: rf => { state.contextMenu.open = false; state.contextMenu.closes.push(rf); },
    closeOnScroll: true,
    closeOnResize: true
  });

  // Mutual exclusion via notifyOpened
  state.sort.open = true;
  assert.equal(mgr.hasOpen(), true);
  state.order.open = true;
  mgr.notifyOpened('order');
  assert.equal(state.sort.open, false);
  assert.deepEqual(state.sort.closes, [false]);
  assert.equal(state.order.open, true);

  // closeAll with except
  state.glassSelect.open = true;
  mgr.closeAll(false, {except: 'glassSelect'});
  assert.equal(state.order.open, false);
  assert.equal(state.glassSelect.open, true);

  // Escape priority: contextMenu > glassSelect > sort/order
  state.sort.open = true;
  state.glassSelect.open = true;
  state.contextMenu.open = true;
  assert.equal(mgr.handleEscape(), true);
  assert.equal(state.contextMenu.open, false);
  assert.deepEqual(state.contextMenu.closes.at(-1), true);
  assert.equal(state.glassSelect.open, true);

  assert.equal(mgr.handleEscape(), true);
  assert.equal(state.glassSelect.open, false);
  assert.deepEqual(state.glassSelect.closes.at(-1), true);

  assert.equal(mgr.handleEscape(), true);
  assert.equal(state.sort.open, false);
  assert.equal(mgr.handleEscape(), false);
  assert.equal(mgr.hasOpen(), false);

  // Global outside pointerdown vs inside pointerdown
  state.sort.open = true;
  doc.dispatchEvent(new MiniEvent('pointerdown', {target: insideNode}));
  assert.equal(state.sort.open, true);
  doc.dispatchEvent(new MiniEvent('pointerdown', {target: outsideNode}));
  assert.equal(state.sort.open, false);

  // Capture scroll closes only closeOnScroll entries
  state.sort.open = true;
  state.glassSelect.open = true;
  state.contextMenu.open = true;
  doc.dispatchEvent(new MiniEvent('scroll', {target: outsideNode}));
  assert.equal(state.sort.open, true);
  assert.equal(state.glassSelect.open, false);
  assert.equal(state.contextMenu.open, false);

  // Window resize closes only closeOnResize entries
  state.sort.open = true;
  state.contextMenu.open = true;
  win.dispatchEvent(new MiniEvent('resize'));
  assert.equal(state.sort.open, true);
  assert.equal(state.contextMenu.open, false);

  // Window blur closes all
  state.glassSelect.open = true;
  win.dispatchEvent(new MiniEvent('blur'));
  assert.equal(mgr.hasOpen(), false);

  // dispose() unbinds global listeners and closes open entries
  assert.ok(doc.listenerCount('pointerdown') > 0);
  assert.ok(win.listenerCount('blur') > 0);
  state.sort.open = true;
  mgr.dispose();
  assert.equal(state.sort.open, false);
  assert.equal(doc.listenerCount('pointerdown'), 0);
  assert.equal(doc.listenerCount('scroll', true), 0);
  assert.equal(win.listenerCount('blur'), 0);
  assert.equal(win.listenerCount('resize'), 0);
});

test('5.2: popover.wireMenuKeyboard, positionFloatingMenu, and positionContextMenu', () => {
  const {MiniEvent, MiniDocument, MiniWindow} = createMockEventEnv();
  const doc = new MiniDocument();
  const win = new MiniWindow(800, 600);

  // wireMenuKeyboard: ArrowDown/Up skipping disabled, Home/End, Escape, Tab
  const menu = doc.createElement('div');
  const item0 = doc.createElement('button');
  const item1 = doc.createElement('button');
  item1.disabled = true;
  const item2 = doc.createElement('button');
  menu.append(item0, item1, item2);

  let closedWithFocus = [];
  let tabEvents = [];
  const unbind = popover.wireMenuKeyboard(menu, {
    onClose: rf => closedWithFocus.push(rf),
    onTab: ev => tabEvents.push(ev.key)
  });

  item0.focus();
  menu.dispatchEvent(new MiniEvent('keydown', {key: 'ArrowDown', target: item0}));
  assert.equal(doc.activeElement, item2);
  assert.deepEqual(item2.focusCalls.at(-1), {preventScroll: true});

  menu.dispatchEvent(new MiniEvent('keydown', {key: 'ArrowDown', target: item2}));
  assert.equal(doc.activeElement, item0);

  menu.dispatchEvent(new MiniEvent('keydown', {key: 'ArrowUp', target: item0}));
  assert.equal(doc.activeElement, item2);

  menu.dispatchEvent(new MiniEvent('keydown', {key: 'Home', target: item2}));
  assert.equal(doc.activeElement, item0);

  menu.dispatchEvent(new MiniEvent('keydown', {key: 'End', target: item0}));
  assert.equal(doc.activeElement, item2);

  menu.dispatchEvent(new MiniEvent('keydown', {key: 'Tab', target: item2}));
  assert.deepEqual(tabEvents, ['Tab']);

  const esc = new MiniEvent('keydown', {key: 'Escape', target: item2});
  menu.dispatchEvent(esc);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(esc.cancelBubble, true);
  assert.equal(esc.stopPropagationCalls, 1);
  assert.deepEqual(closedWithFocus, [true]);

  unbind();
  menu.dispatchEvent(new MiniEvent('keydown', {key: 'Escape', target: item2}));
  assert.equal(closedWithFocus.length, 1);

  // wireMenuKeyboard without onTab falls back to onClose(true) on Tab
  const menuNoTab = doc.createElement('div');
  const btn = doc.createElement('button');
  menuNoTab.append(btn);
  const noTabCloses = [];
  popover.wireMenuKeyboard(menuNoTab, {onClose: rf => noTabCloses.push(rf)});
  menuNoTab.dispatchEvent(new MiniEvent('keydown', {key: 'Tab', target: btn}));
  assert.deepEqual(noTabCloses, [true]);

  // positionFloatingMenu inside transformed dialog + is-above flip + align-right
  const dialog = doc.createElement('dialog');
  dialog._rect = {left: 100, top: 50, right: 700, bottom: 550, width: 600, height: 500};
  win.setComputedStyle(dialog, {transform: 'translateY(0px)'});
  const wrap = doc.createElement('div');
  wrap.classList.add('align-right');
  const trigger = doc.createElement('button');
  trigger._rect = {left: 500, top: 460, right: 660, bottom: 495, width: 160, height: 35};
  const floatMenu = doc.createElement('div');
  floatMenu.offsetWidth = 200;
  wrap.append(trigger, floatMenu);
  dialog.append(wrap);

  const floatPos = popover.positionFloatingMenu({wrap, trigger, menu: floatMenu, win});
  assert.equal(floatPos.openAbove, true);
  assert.equal(floatMenu.classList.contains('is-floating'), true);
  assert.equal(floatMenu.classList.contains('is-above'), true);
  assert.equal(floatPos.left, 360); // (660 - 200) - 100 dialog.left
  assert.equal(floatPos.top, 402);  // (460 - 8) - 50 dialog.top
  assert.equal(floatMenu.style.getPropertyValue('--pop-left'), '360px');
  assert.equal(floatMenu.style.getPropertyValue('--pop-top'), '402px');
  assert.equal(floatMenu.style.getPropertyValue('--pop-width'), '160px');

  // positionContextMenu: pointer coords near bottom-right corner flip origin-right + origin-up
  const ctxMenu = doc.createElement('div');
  ctxMenu.offsetWidth = 220;
  ctxMenu.offsetHeight = 180;
  const ctxPtr = popover.positionContextMenu({
    menu: ctxMenu,
    anchor: {clientX: 760, clientY: 560, preventDefault: () => {}},
    win
  });
  assert.equal(ctxPtr.fromRight, true);
  assert.equal(ctxPtr.fromUp, true);
  assert.equal(ctxMenu.classList.contains('origin-right'), true);
  assert.equal(ctxMenu.classList.contains('origin-up'), true);
  assert.equal(ctxPtr.left, 538); // 760 - 220 - 2
  assert.equal(ctxPtr.top, 378);  // 560 - 180 - 2
  assert.equal(ctxMenu.style.getPropertyValue('--ctx-left'), '538px');
  assert.equal(ctxMenu.style.getPropertyValue('--ctx-top'), '378px');

  // positionContextMenu: anchor element fallback
  const anchorBtn = doc.createElement('button');
  anchorBtn._rect = {left: 40, top: 80, right: 120, bottom: 112, width: 80, height: 32};
  const ctxEl = popover.positionContextMenu({menu: ctxMenu, anchor: anchorBtn, win});
  assert.equal(ctxEl.fromRight, false);
  assert.equal(ctxEl.fromUp, false);
  assert.equal(ctxEl.left, 40);
  assert.equal(ctxEl.top, 118); // 112 + 6
});

test('visible cover requests are deduplicated, bounded and detached on release', () => {
  const {MiniDocument} = createMockEventEnv();
  const doc = new MiniDocument(), observed = new Set(), requests = [];
  let intersect;
  class Observer {
    constructor(callback) {intersect = callback;}
    observe(target) {observed.add(target);}
    unobserve(target) {observed.delete(target);}
    disconnect() {observed.clear();}
  }
  const pool = coverPool.createCoverPool({doc, VisibilityObserver: Observer, requestCovers: ids => requests.push(ids),
    getTrack: id => ({id, coverMetadataStatus: id === 'disabled' ? 'source-unavailable' : 'idle'})});
  const nodes = Array.from({length: 132}, (_, index) => {
    const node = doc.createElement('div');
    pool.cover(node, '', 'music', pool.coverReference([String(index % 131)]));
    return node;
  });
  pool.cover(doc.createElement('div'), '', 'music', pool.coverReference(['disabled']));
  pool.releaseCover(nodes[1]);
  assert.equal(observed.size, 131);
  assert.deepEqual(requests, []);
  intersect(nodes.map(target => ({target, isIntersecting: target !== nodes[2]})));
  assert.deepEqual(requests.map(ids => ids.length), [128, 1]);
  assert.deepEqual([...observed], [nodes[2]]);
  assert.ok(!requests.flat().includes('1'));
  pool.dispose();
  assert.equal(observed.size, 0);
});

test('5.3: cover-pool.js validates URLs, flash-free swaps, pools with maxPerUrl/count/byte LRU, restores live refs, retries, and disposes', () => {
  const {MiniEvent, MiniDocument} = createMockEventEnv();

  // isSafeCoverUrl
  const h64 = 'a'.repeat(64);
  for (const ok of [
    `still-cover://art/${h64}.jpg`,
    `still-cover://art/${h64}.JPEG`,
    `still-cover://art/${h64}.png`,
    `still-cover://art/${h64}.gif`,
    `still-cover://art/${h64}.webp`,
    `still-cover://art/${h64}.avif`,
    `still-online-art://art/${h64}`,
    'data:image/png;base64,iVBORw0KGgo=',
    'data:image/webp;base64,UklGRg=='
  ]) {
    assert.equal(coverPool.isSafeCoverUrl(ok), true, `Expected safe URL: ${ok}`);
  }
  for (const bad of [
    '',
    null,
    'http://example.com/cover.jpg',
    'https://example.com/cover.jpg',
    'javascript:alert(1)',
    'file:///C:/cover.jpg',
    'data:text/html;base64,PGh0bWw+',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'still-cover://art/short.jpg',
    `still-online-art://art/${'A'.repeat(64)}`,
    'data:image/png;base64,' + 'A'.repeat(2 * 1024 * 1024)
  ]) {
    assert.equal(coverPool.isSafeCoverUrl(bad), false, `Expected unsafe URL: ${String(bad).slice(0, 64)}`);
  }

  // coverUrl
  const trackWithTiers = {
    coverUrl: 'still-cover://art/' + '1'.repeat(64) + '.jpg',
    coverThumbnailUrl: 'still-cover://art/' + '2'.repeat(64) + '.jpg',
    coverLargeUrl: 'still-cover://art/' + '3'.repeat(64) + '.jpg'
  };
  assert.equal(coverPool.coverUrl(trackWithTiers, 'thumbnail'), trackWithTiers.coverThumbnailUrl);
  assert.equal(coverPool.coverUrl(trackWithTiers, 'large'), trackWithTiers.coverLargeUrl);
  assert.equal(coverPool.coverUrl({coverUrl: trackWithTiers.coverUrl}, 'large'), trackWithTiers.coverUrl);
  assert.equal(coverPool.coverUrl(null), '');

  // createCoverPool behaviors
  const doc = new MiniDocument();
  const trackStore = new Map([
    ['t1', {id: 't1', coverThumbnailUrl: `still-cover://art/${'1'.repeat(64)}.png`}]
  ]);
  const pool = coverPool.createCoverPool({
    doc,
    getTrack: id => trackStore.get(id),
    maxPooledImages: 3,
    maxPooledBytes: 1000, // 10x10x4 = 400 bytes -> max 2 images by bytes!
    maxPerUrl: 2
  });

  const url1 = `still-cover://art/${'1'.repeat(64)}.png`;
  const url2 = `still-cover://art/${'2'.repeat(64)}.png`;
  const url3 = `still-cover://art/${'3'.repeat(64)}.png`;

  // Flash-free SVG until load, no loading="lazy"
  const c1 = doc.createElement('div');
  doc.body.append(c1);
  pool.cover(c1, url1);
  assert.equal(c1.children[0].tagName, 'SVG');
  const img1 = doc.createdImages.at(-1);
  assert.equal(img1.getAttribute('loading'), null);
  img1.naturalWidth = 10;
  img1.naturalHeight = 10;
  img1.complete = true;
  img1.dispatchEvent(new MiniEvent('load'));
  assert.equal(c1.children[0], img1);

  // releaseCover pools loaded image -> next cover() swaps synchronously from pool
  pool.releaseCover(c1);
  assert.equal(c1.children[0].tagName, 'SVG');
  assert.deepEqual(pool.stats(), {
    activeCount: 0,
    pooledImages: 1,
    pooledBytes: 400,
    dependencyCount: 0,
    releasedCount: 0
  });

  const c2 = doc.createElement('div');
  doc.body.append(c2);
  const createdBeforePoolHit = doc.createdImages.length;
  pool.cover(c2, url1);
  assert.equal(doc.createdImages.length, createdBeforePoolHit);
  assert.equal(c2.children[0], img1);
  assert.equal(pool.stats().pooledImages, 0);

  // Sync swap when doc creates synchronously-complete <img>
  doc._onImageSrcSet = el => {
    if (el.src === url2) {
      el.complete = true;
      el.naturalWidth = 10;
      el.naturalHeight = 10;
    }
  };
  const cSync = doc.createElement('div');
  doc.body.append(cSync);
  pool.cover(cSync, url2);
  assert.equal(cSync.children[0].tagName, 'IMG');
  doc._onImageSrcSet = null;

  // releaseCover aborts unloaded detached <img> via removeAttribute('src')
  const cAbort = doc.createElement('div');
  pool.cover(cAbort, url3);
  const unloadedImg = doc.createdImages.at(-1);
  assert.equal(unloadedImg.src, url3);
  pool.releaseCover(cAbort);
  assert.equal(unloadedImg.hasAttribute('src'), false);
  assert.equal(pool.stats().pooledImages, 0);

  // maxPerUrl cap (2)
  const makeLoaded = (container, url) => {
    pool.cover(container, url);
    const img = doc.createdImages.at(-1);
    img.naturalWidth = 10;
    img.naturalHeight = 10;
    img.complete = true;
    img.dispatchEvent(new MiniEvent('load'));
  };
  const u1a = doc.createElement('div');
  const u1b = doc.createElement('div');
  const u1c = doc.createElement('div');
  makeLoaded(u1a, url1);
  makeLoaded(u1b, url1);
  makeLoaded(u1c, url1);
  pool.releaseCover(u1a);
  pool.releaseCover(u1b);
  pool.releaseCover(u1c);
  assert.equal(pool.stats().pooledImages, 2);
  assert.equal(pool.stats().pooledBytes, 800);

  // Byte-cap LRU eviction (400 + 400 + 400 > 1000 -> evicts down to 800)
  const u2 = doc.createElement('div');
  makeLoaded(u2, url2);
  pool.releaseCover(u2);
  assert.equal(pool.stats().pooledImages, 2);
  assert.equal(pool.stats().pooledBytes, 800);

  // Count-cap LRU eviction (url1 should be evicted when url3 arrives; url2 & url3 remain pooled)
  const countPool = coverPool.createCoverPool({doc, maxPooledImages: 2, maxPooledBytes: 1_000_000, maxPerUrl: 2});
  for (const url of [url1, url2, url3]) {
    const box = doc.createElement('div');
    countPool.cover(box, url);
    const img = doc.createdImages.at(-1);
    img.naturalWidth = 10;
    img.naturalHeight = 10;
    img.complete = true;
    img.dispatchEvent(new MiniEvent('load'));
    countPool.releaseCover(box);
  }
  assert.equal(countPool.stats().pooledImages, 2);
  const createdBeforeLruCheck = doc.createdImages.length;
  countPool.cover(doc.createElement('div'), url2);
  countPool.cover(doc.createElement('div'), url3);
  assert.equal(doc.createdImages.length, createdBeforeLruCheck);
  countPool.cover(doc.createElement('div'), url1);
  assert.equal(doc.createdImages.length, createdBeforeLruCheck + 1);
  countPool.dispose();

  // releaseCovers(root, true) + restoreCovers(root) live resolve() + refreshTrackCovers(ids) + >64 path
  const root = doc.createElement('div');
  doc.body.append(root);
  const liveBox = doc.createElement('div');
  root.append(liveBox);
  const ref = pool.coverReference(['t1'], 'thumbnail');
  pool.cover(liveBox, ref.resolve(), 'album', ref);
  assert.equal(liveBox.dataset.coverUrl, url1);

  // Mount 65 extra covers in root to exercise > 64 querySelectorAll fast path too
  for (let i = 0; i < 65; i++) {
    const extra = doc.createElement('div');
    root.append(extra);
    pool.cover(extra, url2);
  }
  assert.ok(pool.stats().activeCount > 64);

  pool.releaseCovers(root, true);
  assert.ok(pool.stats().releasedCount >= 66);

  // Track t1 changes cover while released -> restoreCovers resolves updated URL
  trackStore.set('t1', {id: 't1', coverThumbnailUrl: url3});
  pool.restoreCovers(root);
  assert.equal(liveBox.dataset.coverUrl, url3);

  // refreshTrackCovers picks up another live track cover update
  trackStore.set('t1', {id: 't1', coverThumbnailUrl: url2});
  pool.refreshTrackCovers(['t1']);
  assert.equal(liveBox.dataset.coverUrl, url2);

  // retryVisibleArtwork retries failed covers with retry:true
  const url4 = `still-cover://art/${'4'.repeat(64)}.png`;
  const failBox = doc.createElement('div');
  doc.body.append(failBox);
  pool.cover(failBox, url4);
  const failedImg = doc.createdImages.at(-1);
  failedImg.dispatchEvent(new MiniEvent('error'));
  assert.equal(failBox.dataset.coverFailed, url4);
  const beforeRetry = doc.createdImages.length;
  pool.retryVisibleArtwork();
  assert.equal(doc.createdImages.length, beforeRetry + 1);
  assert.equal(failBox.dataset.coverFailed, undefined);

  // dispose clears all active, pooled, released, and dependency tracking
  pool.dispose(doc.body);
  assert.deepEqual(pool.stats(), {
    activeCount: 0,
    pooledImages: 0,
    pooledBytes: 0,
    dependencyCount: 0,
    releasedCount: 0
  });
});

// ============================================================================
// 6. Architecture & Hygiene Verification
// ============================================================================

test('6.1: Legacy orphan files are removed from src/renderer', () => {
  for (const removed of ['backend-setup.js', 'dac-authorization.js', 'dac-authorization.css']) {
    assert.equal(
      fs.existsSync(path.join(RENDERER_DIR, removed)),
      false,
      `${removed} must not exist on disk`
    );
  }
});

test('6.2: Dead symbols are absent while active lyric-timing-quick/step classes remain', () => {
  assert.equal(/\brenderRail\b/.test(GLASS_SOURCE), false, 'renderRail should be removed from glass.js');

  assert.equal(/lyric-timing-controls/.test(FEATURES_SOURCE), false, 'lyric-timing-controls should be removed from features.js');
  assert.equal(/lyric-timing-controls/.test(MEDIA_CSS_SOURCE), false, 'lyric-timing-controls should be removed from media-enhancements.css');
  assert.match(FEATURES_SOURCE, /lyric-timing-quick/);
  assert.match(FEATURES_SOURCE, /lyric-timing-step/);
  assert.match(MEDIA_CSS_SOURCE, /\.lyric-timing-quick\b/);
  assert.match(MEDIA_CSS_SOURCE, /\.lyric-timing-step\b/);

  for (const deadSymbol of ['appleConfigure', 'appleDeveloperNote', 'ciderPrerequisite', 'canConfigure']) {
    const re = new RegExp(`\\b${deadSymbol}\\b`);
    assert.equal(re.test(HTML_SOURCE), false, `${deadSymbol} must not appear in index.html`);
    assert.equal(re.test(APP_SOURCE), false, `${deadSymbol} must not appear in app.js`);
  }

  for (const deadCss of ['#backendSetupControls', '.dac-authorization-choice', 'album-enter', '-webkit-box-reflect']) {
    assert.equal(CSS_SOURCE.includes(deadCss), false, `${deadCss} must not appear in room.css`);
  }
});

test('6.3: room.css :root defines z-index scale and smoked-glass design tokens', () => {
  const rootMatch = CSS_SOURCE.match(/\/\* Obsidian Gallery x Smoked Architectural Glass \*\/\s*:root\s*\{([^}]+)\}/);
  assert.ok(rootMatch, 'Expected tokenized :root block in room.css');
  const rootBody = rootMatch[1];

  for (const token of [
    '--z-player',
    '--z-toast',
    '--z-batch-bar',
    '--z-popover',
    '--z-select-popover',
    '--z-tooltip',
    '--z-floating-select',
    '--z-context-menu',
    '--glass-border',
    '--glass-border-strong',
    '--glass-menu-bg',
    '--glass-tooltip-bg',
    '--glass-shadow-menu',
    '--glass-shadow-tooltip'
  ]) {
    assert.ok(rootBody.includes(`${token}:`), `Expected :root token ${token} in room.css`);
  }
});

test('6.4: index.html script load order, app.js size budget, and batch1-3 dynamic SCRIPT_FILES', () => {
  const scriptFiles = [...HTML_SOURCE.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1]);
  assert.ok(scriptFiles.length >= 9);

  for (const file of scriptFiles) {
    assert.equal(fs.existsSync(path.join(RENDERER_DIR, file)), true, `Missing script referenced in index.html: ${file}`);
  }

  const idx = name => scriptFiles.indexOf(name);
  assert.ok(idx('cover-pool.js') > idx('library-state.js'));
  assert.ok(idx('popover.js') > idx('library-state.js'));
  assert.ok(idx('cover-pool.js') < idx('app.js'));
  assert.ok(idx('popover.js') < idx('app.js'));
  assert.equal(scriptFiles.at(-1), 'bootstrap.js');

  const appLines = APP_SOURCE.split(/\r?\n/).length;
  assert.ok(appLines < 3400, `Expected app.js < 3400 lines, got ${appLines}`);

  for (const suiteFile of ['batch1-fixes.test.js', 'batch2-perf.test.js', 'batch3-ux.test.js']) {
    const src = fs.readFileSync(path.join(TESTS_DIR, suiteFile), 'utf8');
    assert.match(
      src,
      /const\s+SCRIPT_FILES\s*=\s*\[\.\.\.HTML_SOURCE\.matchAll\(/,
      `${suiteFile} must parse SCRIPT_FILES dynamically from HTML_SOURCE`
    );
  }
});

test('5.5: cover-pool.js retryVisibleArtwork() strips retry from restoreOptions so releaseCovers->restoreCovers hits coverPool synchronously', () => {
  const {MiniEvent, MiniDocument} = createMockEventEnv();
  const doc = new MiniDocument();
  const url = `still-cover://art/${'5'.repeat(64)}.png`;
  const trackStore = new Map([['t1', {id: 't1', coverThumbnailUrl: url}]]);
  const pool = coverPool.createCoverPool({
    doc,
    getTrack: id => trackStore.get(id)
  });

  const root = doc.createElement('div');
  doc.body.append(root);
  const box = doc.createElement('div');
  root.append(box);
  const ref = pool.coverReference(['t1'], 'thumbnail');

  pool.cover(box, ref.resolve(), 'music', ref);
  const initialImg = doc.createdImages.at(-1);
  initialImg.dispatchEvent(new MiniEvent('error'));
  assert.equal(box.dataset.coverFailed, url);

  // Retry succeeds and loads image
  const beforeRetry = doc.createdImages.length;
  pool.retryVisibleArtwork();
  assert.equal(doc.createdImages.length, beforeRetry + 1);
  assert.equal(box.dataset.coverFailed, undefined);
  const retriedImg = doc.createdImages.at(-1);
  retriedImg.naturalWidth = 20;
  retriedImg.naturalHeight = 20;
  retriedImg.complete = true;
  retriedImg.dispatchEvent(new MiniEvent('load'));
  assert.equal(box.children[0], retriedImg);

  // Release with retain=true puts retriedImg into coverPool, then restoreCovers must reuse it synchronously
  pool.releaseCovers(root, true);
  assert.equal(pool.stats().pooledImages, 1);
  assert.equal(pool.stats().releasedCount, 1);

  const beforeRestore = doc.createdImages.length;
  pool.restoreCovers(root);
  assert.equal(doc.createdImages.length, beforeRestore);
  assert.equal(box.children[0], retriedImg);
  assert.equal(pool.stats().pooledImages, 0);
  assert.equal(pool.stats().releasedCount, 0);

  // Subsequent refreshTrackCovers with same URL stays on the fast path without bypassing pool/binding
  pool.refreshTrackCovers(['t1']);
  assert.equal(doc.createdImages.length, beforeRestore);

  pool.dispose(doc.body);
});

// ============================================================================
// 7. Renderer Integration Regression Tests (Batch 4 Review Fixes)
// ============================================================================

function createClock(initialMs = 1_700_000_000_000) {
  let nowMs = initialMs;
  let nextId = 1;
  const timers = new Map();

  function schedule(type, fn, delay = 0) {
    if (typeof fn !== 'function') return 0;
    const ms = Math.max(0, Number(delay) || 0);
    const id = nextId++;
    timers.set(id, {id, type, fn, delay: ms, intervalMs: type === 'interval' ? Math.max(1, ms) : 0, nextAt: nowMs + ms});
    return id;
  }

  return {
    now: () => nowMs,
    setTimeout: (fn, delay) => schedule('timeout', fn, delay),
    clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => schedule('interval', fn, delay),
    clearInterval: id => timers.delete(id),
    requestAnimationFrame: fn => schedule('raf', fn, 16),
    cancelAnimationFrame: id => timers.delete(id),
    dispose: () => timers.clear()
  };
}

function createDomEnvironment(clock) {
  function camelToKebab(str) {
    return str.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
  }

  function matchSimpleSelector(el, sel, scopeNode) {
    if (!el || el.nodeType !== 1) return false;
    let rest = sel.trim();
    if (!rest) return false;
    if (rest.startsWith(':scope')) {
      if (el !== scopeNode) return false;
      rest = rest.slice(6);
      if (!rest) return true;
    }
    const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest[0] === '#') {
        const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
        if (!m || el.id !== m[0]) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
        if (!m || !el.classList.contains(m[0])) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest[0] === '[') {
        const end = rest.indexOf(']');
        if (end < 0) return false;
        const inner = rest.slice(1, end);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (!el.hasAttribute(inner.trim())) return false;
        } else {
          const name = inner.slice(0, eq).trim();
          let val = inner.slice(eq + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
          if (el.getAttribute(name) !== val) return false;
        }
        rest = rest.slice(end + 1);
      } else if (rest.startsWith(':disabled')) {
        if (!el.disabled) return false;
        rest = rest.slice(9);
      } else {
        return false;
      }
    }
    return true;
  }

  function splitSelectorTokens(selector) {
    const tokens = [];
    let buf = '';
    let bracket = 0;
    let quote = null;
    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      if (quote) {
        buf += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
      } else if (ch === '[') {
        bracket++;
        buf += ch;
      } else if (ch === ']') {
        bracket--;
        buf += ch;
      } else if (!bracket && ch === '>') {
        if (buf.trim()) tokens.push(buf.trim());
        tokens.push('>');
        buf = '';
      } else if (!bracket && /\s/.test(ch)) {
        if (buf.trim()) {
          tokens.push(buf.trim());
          tokens.push(' ');
          buf = '';
        }
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) tokens.push(buf.trim());
    const cleaned = [];
    for (const tok of tokens) {
      if (tok === ' ' && (cleaned.at(-1) === '>' || cleaned.at(-1) === ' ')) continue;
      if (tok === '>' && cleaned.at(-1) === ' ') cleaned.pop();
      cleaned.push(tok);
    }
    return cleaned;
  }

  function matchesSelector(el, selector, scopeNode = null) {
    return String(selector).split(',').some(part => {
      const chain = part.trim();
      if (!chain) return false;
      const tokens = splitSelectorTokens(chain);
      if (!tokens.length) return false;
      const matchAt = (node, idx) => {
        if (!node || node.nodeType !== 1 || !matchSimpleSelector(node, tokens[idx], scopeNode)) return false;
        if (idx === 0) return true;
        if (tokens[idx - 1] === '>') return matchAt(node.parentElement, idx - 2);
        let ancestor = node.parentElement;
        while (ancestor) {
          if (matchAt(ancestor, idx - 2)) return true;
          ancestor = ancestor.parentElement;
        }
        return false;
      };
      return matchAt(el, tokens.length - 1);
    });
  }

  const mutationObservers = new Set();
  const resizeObservers = new Set();

  function notifyMutations(target, type, detail = {}) {
    for (const obs of mutationObservers) {
      if (obs._disconnected) continue;
      for (const watch of obs._watches) {
        let cur = target;
        let matchesTarget = watch.target === target;
        if (!matchesTarget && watch.options.subtree) {
          while (cur) {
            if (cur === watch.target) { matchesTarget = true; break; }
            cur = cur.parentNode || null;
          }
        }
        if (!matchesTarget) continue;
        if (type === 'attributes' && watch.options.attributes) {
          const filter = watch.options.attributeFilter;
          if (!Array.isArray(filter) || filter.includes(detail.attributeName)) {
            queueMicrotask(() => !obs._disconnected && obs._callback([{type: 'attributes', target, attributeName: detail.attributeName}], obs));
          }
          break;
        }
        if (type === 'childList' && watch.options.childList) {
          queueMicrotask(() => !obs._disconnected && obs._callback([{type: 'childList', target}], obs));
          break;
        }
      }
    }
  }

  class MockMutationObserver {
    constructor(cb) { this._callback = cb; this._watches = []; this._disconnected = false; mutationObservers.add(this); }
    observe(target, options = {}) { this._disconnected = false; this._watches.push({target, options}); }
    disconnect() { this._disconnected = true; this._watches.length = 0; }
  }

  class MockResizeObserver {
    constructor(cb) { this._callback = cb; this._targets = new Set(); this._disconnected = false; resizeObservers.add(this); }
    observe(target) { this._disconnected = false; this._targets.add(target); }
    unobserve(target) { this._targets.delete(target); }
    disconnect() { this._disconnected = true; this._targets.clear(); }
  }

  class MockEvent {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.detail = init.detail ?? 0;
      this.defaultPrevented = false;
      this.target = null;
      this.currentTarget = null;
      this._stopped = false;
      this._immediateStopped = false;
      for (const [key, value] of Object.entries(init)) {
        if (!(key in this)) this[key] = value;
      }
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this._stopped = true; }
    stopImmediatePropagation() { this._stopped = true; this._immediateStopped = true; }
  }

  class MockEventTarget {
    constructor() { this._listeners = new Map(); }
    addEventListener(type, listener, options) {
      if (typeof listener !== 'function') return;
      const opts = typeof options === 'boolean' ? {capture: options} : (options || {});
      const capture = Boolean(opts.capture);
      const signal = opts.signal || null;
      if (signal?.aborted) return;
      let list = this._listeners.get(type);
      if (!list) { list = []; this._listeners.set(type, list); }
      if (list.some(entry => entry.listener === listener && entry.capture === capture)) return;
      const record = {listener, capture, once: Boolean(opts.once), signal, abortHandler: null};
      if (signal && typeof signal.addEventListener === 'function') {
        record.abortHandler = () => this.removeEventListener(type, listener, {capture});
        signal.addEventListener('abort', record.abortHandler, {once: true});
      }
      list.push(record);
    }
    removeEventListener(type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.findIndex(entry => entry.listener === listener && entry.capture === capture);
      if (idx < 0) return;
      const [removed] = list.splice(idx, 1);
      if (removed.signal && removed.abortHandler) removed.signal.removeEventListener('abort', removed.abortHandler);
      if (!list.length) this._listeners.delete(type);
    }
    _invokePhase(event, capturePhase) {
      const list = this._listeners.get(event.type);
      if (!list || !list.length) return;
      event.currentTarget = this;
      for (const entry of [...list]) {
        if (entry.capture !== capturePhase) continue;
        if (entry.once) this.removeEventListener(event.type, entry.listener, {capture: entry.capture});
        entry.listener.call(this, event);
        if (event._immediateStopped) break;
      }
    }
    dispatchEvent(rawEvent) {
      const event = rawEvent instanceof MockEvent ? rawEvent : new MockEvent(rawEvent?.type || 'event', rawEvent);
      event.target = this;
      const path = [];
      let cur = this.parentNode || null;
      while (cur) { path.push(cur); cur = cur.parentNode || null; }
      if (this === doc || path[path.length - 1] === doc) path.push(win);
      for (const node of path.slice().reverse()) {
        if (event._stopped) break;
        node._invokePhase(event, true);
      }
      if (!event._stopped) {
        event.currentTarget = this;
        const list = this._listeners.get(event.type);
        if (list) {
          for (const entry of [...list]) {
            if (entry.once) this.removeEventListener(event.type, entry.listener, {capture: entry.capture});
            entry.listener.call(this, event);
            if (event._immediateStopped) break;
          }
        }
      }
      if (event.bubbles) {
        for (const node of path) {
          if (event._stopped) break;
          node._invokePhase(event, false);
        }
      }
      event.currentTarget = null;
      return !event.defaultPrevented;
    }
  }

  class MockAbortSignal extends MockEventTarget {
    constructor() { super(); this.aborted = false; }
  }
  class MockAbortController {
    constructor() { this.signal = new MockAbortSignal(); }
    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.dispatchEvent(new MockEvent('abort'));
    }
  }

  class MockNode extends MockEventTarget {
    constructor(nodeType) { super(); this.nodeType = nodeType; this.parentNode = null; this.childNodes = []; }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === doc || cur === doc.documentElement) return true; cur = cur.parentNode; }
      return false;
    }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    _insertSingle(child, refNode) {
      if (child == null) return;
      if (typeof child === 'string' || typeof child === 'number') child = new MockTextNode(String(child));
      if (child.nodeType === 11) {
        for (const item of [...child.childNodes]) this._insertSingle(item, refNode);
        return;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (refNode) {
        const idx = this.childNodes.indexOf(refNode);
        if (idx >= 0) this.childNodes.splice(idx, 0, child);
        else this.childNodes.push(child);
      } else this.childNodes.push(child);
    }
    insertBefore(newNode, refNode) { this._insertSingle(newNode, refNode); notifyMutations(this, 'childList'); return newNode; }
    appendChild(child) { this._insertSingle(child, null); notifyMutations(this, 'childList'); return child; }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx < 0) return child;
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      notifyMutations(this, 'childList');
      return child;
    }
    append(...nodes) { for (const n of nodes) this._insertSingle(n, null); notifyMutations(this, 'childList'); }
    prepend(...nodes) { const first = this.childNodes[0] || null; for (const n of nodes) this._insertSingle(n, first); notifyMutations(this, 'childList'); }
    replaceChildren(...nodes) {
      for (const old of [...this.childNodes]) old.parentNode = null;
      this.childNodes.length = 0;
      for (const n of nodes) this._insertSingle(n, null);
      notifyMutations(this, 'childList');
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  }

  class MockTextNode extends MockNode {
    constructor(data) { super(3); this.textContent = data; }
  }
  class MockDocumentFragment extends MockNode {
    constructor() { super(11); }
    get children() { return this.childNodes.filter(child => child.nodeType === 1); }
  }

  class MockClassList {
    constructor(el) { this._el = el; }
    _tokens() { const raw = this._el.getAttribute('class') || ''; return raw ? raw.trim().split(/\s+/).filter(Boolean) : []; }
    _save(tokens) { if (tokens.length) this._el.setAttribute('class', tokens.join(' ')); else this._el.removeAttribute('class'); }
    contains(cls) { return this._tokens().includes(cls); }
    add(...names) {
      const tokens = this._tokens();
      let changed = false;
      for (const name of names) { if (name && !tokens.includes(name)) { tokens.push(name); changed = true; } }
      if (changed) this._save(tokens);
    }
    remove(...names) { this._save(this._tokens().filter(t => !names.includes(t))); }
    toggle(name, force) {
      const has = this.contains(name);
      const want = force === undefined ? !has : Boolean(force);
      if (want && !has) this.add(name);
      else if (!want && has) this.remove(name);
      return want;
    }
  }

  class MockStyle {
    constructor() { this._props = new Map(); }
    setProperty(name, value) { if (value == null || value === '') this._props.delete(name); else this._props.set(name, String(value)); }
    getPropertyValue(name) { return this._props.get(name) || ''; }
    removeProperty(name) { const prev = this._props.get(name) || ''; this._props.delete(name); return prev; }
  }

  function createStyleProxy(styleObj) {
    return new Proxy(styleObj, {
      get(target, prop) {
        if (prop in target) { const val = target[prop]; return typeof val === 'function' ? val.bind(target) : val; }
        return target.getPropertyValue(camelToKebab(String(prop)));
      },
      set(target, prop, value) { target.setProperty(camelToKebab(String(prop)), value); return true; }
    });
  }

  class MockElement extends MockNode {
    constructor(tagName) {
      super(1);
      this.tagName = String(tagName).toUpperCase();
      this._attrs = new Map();
      this.classList = new MockClassList(this);
      this.style = createStyleProxy(new MockStyle());
      this.scrollTop = 0;
      this.clientTop = 0;
      this.scrollWidth = 0;
      this.dataset = new Proxy({}, {
        get: (_, prop) => typeof prop === 'symbol' ? undefined : (this.hasAttribute(`data-${camelToKebab(prop)}`) ? this.getAttribute(`data-${camelToKebab(prop)}`) : undefined),
        set: (_, prop, value) => { this.setAttribute(`data-${camelToKebab(String(prop))}`, String(value)); return true; },
        deleteProperty: (_, prop) => { this.removeAttribute(`data-${camelToKebab(String(prop))}`); return true; },
        has: (_, prop) => this.hasAttribute(`data-${camelToKebab(String(prop))}`)
      });
    }
    get children() { return this.childNodes.filter(child => child.nodeType === 1); }
    getAttribute(name) { return this._attrs.has(name) ? this._attrs.get(name) : null; }
    hasAttribute(name) { return this._attrs.has(name); }
    setAttribute(name, value) {
      const str = String(value);
      const prev = this._attrs.get(name);
      this._attrs.set(name, str);
      if (prev !== str) notifyMutations(this, 'attributes', {attributeName: name});
    }
    removeAttribute(name) {
      if (!this._attrs.has(name)) return;
      this._attrs.delete(name);
      notifyMutations(this, 'attributes', {attributeName: name});
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(val) { this.setAttribute('id', val); }
    get className() { return this.getAttribute('class') || ''; }
    set className(val) { if (val) this.setAttribute('class', val); else this.removeAttribute('class'); }
    get title() { return this.getAttribute('title') || ''; }
    set title(val) { if (val === '' || val == null) this.removeAttribute('title'); else this.setAttribute('title', val); }
    get hidden() { return this.hasAttribute('hidden'); }
    set hidden(val) { if (val) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
    get htmlFor() { return this.getAttribute('for') || ''; }
    set htmlFor(val) { this.setAttribute('for', val); }
    get tabIndex() {
      if (this.hasAttribute('tabindex')) { const p = Number.parseInt(this.getAttribute('tabindex'), 10); return Number.isNaN(p) ? -1 : p; }
      return ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(this.tagName) ? 0 : -1;
    }
    set tabIndex(val) { this.setAttribute('tabindex', String(val)); }
    get textContent() { return this.childNodes.map(c => c.textContent || '').join(''); }
    set textContent(val) {
      for (const old of [...this.childNodes]) old.parentNode = null;
      this.childNodes.length = 0;
      const str = val == null ? '' : String(val);
      if (str !== '') this.childNodes.push(new MockTextNode(str));
      notifyMutations(this, 'childList');
    }
    _isEffectivelyHidden() {
      let cur = this;
      while (cur && cur.nodeType === 1) { if (cur.hidden) return true; cur = cur.parentElement; }
      return false;
    }
    get offsetWidth() { return (!this.isConnected || this._isEffectivelyHidden()) ? 0 : 120; }
    get offsetHeight() { return (!this.isConnected || this._isEffectivelyHidden()) ? 0 : 40; }
    get offsetLeft() { return this.parentElement ? Math.max(0, this.parentElement.children.indexOf(this)) * 80 : 0; }
    get clientHeight() { return (!this.isConnected || this._isEffectivelyHidden()) ? 0 : 400; }
    getBoundingClientRect() {
      return (!this.isConnected || this._isEffectivelyHidden())
        ? {top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0}
        : {top: 0, left: 0, width: 320, height: 400, right: 320, bottom: 400};
    }
    scrollTo(opts) { const top = typeof opts === 'object' ? Number(opts?.top) : Number(opts); if (Number.isFinite(top)) this.scrollTop = top; }
    animate() { return {cancel() {}, finished: Promise.resolve()}; }
    matches(selector) { return matchesSelector(this, selector, this); }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) { if (matchesSelector(cur, selector, cur)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const child of node.children) {
          if (matchesSelector(child, selector, this)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  class MockHTMLElement extends MockElement {
    get disabled() {
      if (this.hasAttribute('disabled')) return true;
      const fs = this.closest('fieldset');
      return Boolean(fs && fs.hasAttribute('disabled'));
    }
    set disabled(val) { if (val) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
    get type() { return this.getAttribute('type') || (this.tagName === 'BUTTON' ? 'submit' : 'text'); }
    set type(val) { this.setAttribute('type', val); }
    _canFocus() {
      if (!this.isConnected || this.disabled || this._isEffectivelyHidden()) return false;
      if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'DIALOG'].includes(this.tagName)) return true;
      return this.hasAttribute('tabindex');
    }
    focus() {
      if (!this._canFocus()) return;
      const prev = doc.activeElement;
      if (prev === this) return;
      if (prev && prev !== doc.body) {
        prev.dispatchEvent(new MockEvent('blur', {bubbles: false}));
        prev.dispatchEvent(new MockEvent('focusout', {bubbles: true}));
      }
      doc.activeElement = this;
      this.dispatchEvent(new MockEvent('focus', {bubbles: false}));
      this.dispatchEvent(new MockEvent('focusin', {bubbles: true}));
    }
    blur() {
      if (doc.activeElement !== this) return;
      doc.activeElement = doc.body;
      this.dispatchEvent(new MockEvent('blur', {bubbles: false}));
      this.dispatchEvent(new MockEvent('focusout', {bubbles: true}));
    }
    click() { if (!this.disabled) this.dispatchEvent(new MockEvent('click', {bubbles: true, cancelable: true, detail: 0})); }
  }

  class MockInputElement extends MockHTMLElement {
    constructor() { super('INPUT'); this._value = undefined; this._checked = undefined; }
    get value() { return this._value !== undefined ? this._value : (this.getAttribute('value') ?? ''); }
    set value(v) { this._value = String(v ?? ''); }
    get checked() { return this._checked !== undefined ? this._checked : this.hasAttribute('checked'); }
    set checked(v) { this._checked = Boolean(v); }
    select() {}
  }
  class MockOptionElement extends MockHTMLElement {
    constructor() { super('OPTION'); this._selected = undefined; }
    get value() { return this.hasAttribute('value') ? this.getAttribute('value') : this.textContent; }
    set value(v) { this.setAttribute('value', v); }
    get selected() { return this._selected !== undefined ? this._selected : this.hasAttribute('selected'); }
    set selected(v) { this._selected = Boolean(v); }
  }
  class MockSelectElement extends MockHTMLElement {
    constructor() { super('SELECT'); }
    get options() { return this.querySelectorAll('option'); }
    get value() {
      const opts = this.options;
      if (!opts.length) return '';
      const explicit = opts.find(opt => opt.selected);
      if (explicit) return explicit.value;
      return (opts.find(opt => !opt.disabled) || opts[0])?.value || '';
    }
    set value(v) {
      const target = String(v);
      let matched = false;
      for (const opt of this.options) {
        if (!matched && opt.value === target) { opt.selected = true; matched = true; }
        else opt.selected = false;
      }
    }
  }
  class MockDialogElement extends MockHTMLElement {
    constructor() { super('DIALOG'); this.open = false; }
    showModal() { this.open = true; }
    close() { if (!this.open) return; this.open = false; this.dispatchEvent(new MockEvent('close', {bubbles: false})); }
  }
  class MockImgElement extends MockHTMLElement {
    constructor() { super('IMG'); this._src = ''; this.naturalWidth = 0; this.naturalHeight = 0; this.alt = ''; this.decoding = ''; }
    get src() { return this._src; }
    set src(url) { this._src = String(url || ''); }
    decode() { return Promise.resolve(); }
  }
  class MockSVGElement extends MockElement {}

  function createElementByTag(tagName) {
    const upper = String(tagName).toUpperCase();
    if (upper === 'INPUT') return new MockInputElement();
    if (upper === 'SELECT') return new MockSelectElement();
    if (upper === 'OPTION') return new MockOptionElement();
    if (upper === 'DIALOG') return new MockDialogElement();
    if (upper === 'IMG') return new MockImgElement();
    return new MockHTMLElement(upper);
  }

  class MockDocument extends MockNode {
    constructor() {
      super(9);
      this.hidden = false;
      this.documentElement = new MockElement('HTML');
      this.documentElement.parentNode = this;
      this.head = new MockElement('HEAD');
      this.body = new MockElement('BODY');
      this.documentElement.append(this.head, this.body);
      this.childNodes.push(this.documentElement);
      this.activeElement = this.body;
    }
    createElement(tag) { return createElementByTag(tag); }
    createElementNS(ns, tag) { return String(ns).includes('svg') ? new MockSVGElement(tag) : createElementByTag(tag); }
    createDocumentFragment() { return new MockDocumentFragment(); }
    getElementById(id) {
      if (!id) return null;
      const target = String(id);
      const walk = node => {
        for (const child of node.children) {
          if (child.id === target) return child;
          const nested = walk(child);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this.documentElement);
    }
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
    querySelector(sel) { return this.documentElement.querySelector(sel); }
  }

  const doc = new MockDocument();
  const VOID_TAGS = new Set(['meta', 'link', 'input', 'img', 'br', 'hr']);
  const bodyInner = HTML_SOURCE.slice(HTML_SOURCE.indexOf('<body>') + 6, HTML_SOURCE.lastIndexOf('</body>'));
  const stack = [doc.body];
  let cursor = 0;
  while (cursor < bodyInner.length) {
    const lt = bodyInner.indexOf('<', cursor);
    if (lt < 0) break;
    if (lt > cursor) {
      const txt = bodyInner.slice(cursor, lt);
      if (txt.trim()) stack[stack.length - 1].append(new MockTextNode(txt));
    }
    const gt = bodyInner.indexOf('>', lt);
    if (gt < 0) break;
    const rawTag = bodyInner.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (!rawTag || rawTag.startsWith('!')) continue;
    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().toUpperCase();
      while (stack.length > 1) { if (stack.pop().tagName === closeName) break; }
      continue;
    }
    const selfClosing = rawTag.endsWith('/');
    const tagContent = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = tagContent.search(/\s/);
    const tagName = (spaceIdx < 0 ? tagContent : tagContent.slice(0, spaceIdx)).toLowerCase();
    const attrStr = spaceIdx < 0 ? '' : tagContent.slice(spaceIdx + 1);
    const inSvg = stack.some(el => el.tagName === 'SVG') || tagName === 'svg';
    const el = inSvg ? doc.createElementNS('http://www.w3.org/2000/svg', tagName) : doc.createElement(tagName);
    const attrRegex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = attrRegex.exec(attrStr)) !== null) {
      el.setAttribute(m[1], m[2] ?? m[3] ?? m[4] ?? '');
    }
    stack[stack.length - 1].appendChild(el);
    if (!selfClosing && !VOID_TAGS.has(tagName)) stack.push(el);
  }
  doc.body.scrollWidth = 1280;
  doc.documentElement.scrollWidth = 1280;

  const reducedMotionMedia = {matches: false, media: '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {}};
  class MockWindow extends MockEventTarget {
    constructor() {
      super();
      this.document = doc;
      this.innerWidth = 1280;
      this.innerHeight = 800;
      this.devicePixelRatio = 1;
      this.matchMedia = query => query.includes('prefers-reduced-motion') ? reducedMotionMedia : {matches: false, addEventListener() {}, removeEventListener() {}};
      this.getComputedStyle = el => ({opacity: el?.style?.opacity || '', transform: 'none', display: el?.hidden ? 'none' : 'block', gridTemplateColumns: ''});
      this.requestAnimationFrame = clock.requestAnimationFrame;
      this.cancelAnimationFrame = clock.cancelAnimationFrame;
      this.performance = {now: () => clock.now()};
    }
  }
  const win = new MockWindow();
  win.window = win;
  win.self = win;
  win.globalThis = win;

  return {win, doc, Event: MockEvent, Element: MockElement, HTMLElement: MockHTMLElement, AbortController: MockAbortController, MutationObserver: MockMutationObserver, ResizeObserver: MockResizeObserver};
}

async function createRendererHarness(t, options = {}) {
  const clock = createClock();
  const dom = createDomEnvironment(clock);
  const {win, doc} = dom;
  const storage = new Map();
  const ipcHandlers = new Map();
  const mockTracks = options.tracks || [
    {id: 't1', title: 'Track One', artist: 'Artist One', album: 'Album One', duration: 180, valid: true, supported: true},
    {id: 't2', title: 'Track Two', artist: 'Artist Two', album: 'Album Two', duration: 200, valid: true, supported: true}
  ];
  const mockPlayer = {
    available: true,
    source: 'local',
    state: 'playing',
    position: 30,
    duration: 180,
    volume: 0.7,
    currentTrackId: mockTracks[0]?.id || 't1',
    currentTrack: mockTracks[0] || null,
    playbackOccurrence: 'a'.repeat(64),
    generation: 1,
    revision: 1,
    playbackOrders: [{id: 0, name: '顺序播放'}, {id: 2, name: '随机播放'}],
    playbackOrder: {id: 0, name: '顺序播放'}
  };
  const mockSources = {
    local: {available: true, backendReachable: true, capabilities: {playback: true}}
  };

  ipcHandlers.set('app:bootstrap', () => ({
    library: {tracks: mockTracks, playlists: [], folders: [], revision: 1, eventCursors: {library: {streamId: 'lib-1', sequence: 1}, metadata: {streamId: 'meta-1', sequence: 1}}},
    sources: mockSources,
    capabilities: {externalLyrics: true, persistUIState: true, exportDiagnostics: true, spectrum: false},
    settings: {appearance: {accentColor: '#A8B9FF', accentMode: 'color', reducedMotion: false, localView: 'library'}, lyrics: {showOriginal: true, showTranslation: true}},
    player: {...mockPlayer},
    selectedSource: 'local'
  }));
  ipcHandlers.set('library:list', () => ipcHandlers.get('app:bootstrap')().library);
  ipcHandlers.set('player:context', () => ({status: 'unknown', source: mockPlayer.source}));
  ipcHandlers.set('lyrics:resolve', payload => ({trackId: payload.trackId, status: 'ready', kind: 'line', offsetMs: 0, lines: [{startMs: 0, endMs: 5000, text: 'Line 0'}]}));
  ipcHandlers.set('audio:outputs', () => ({outputs: [], selected: null}));
  ipcHandlers.set('audio:details', () => ({backendReachable: true}));
  ipcHandlers.set('app:restoreInfo', () => ({}));
  ipcHandlers.set('desktop:status', () => ({available: true, readOnly: false, preferences: {}, sleepTimer: {status: 'idle', remainingSeconds: 0}}));
  ipcHandlers.set('settings:update', payload => payload?.patch || {});
  if (options.ipcOverrides) {
    for (const [channel, handler] of Object.entries(options.ipcOverrides)) ipcHandlers.set(channel, handler);
  }

  Object.assign(win, {
    Event: dom.Event,
    CustomEvent: dom.Event,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    AbortController: dom.AbortController,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    CSS: {escape: s => String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&')},
    navigator: {clipboard: {writeText: async () => {}}},
    localStorage: {getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k), clear: () => storage.clear()},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Intl,
    URL,
    console,
    still: {
      invoke: async (channel, payload = {}) => ipcHandlers.get(channel)?.(payload) ?? null,
      on: () => () => {}
    },
    __clockNow: () => clock.now()
  });

  const context = vm.createContext(win);
  vm.runInContext('Date.now = () => __clockNow(); window.Date = Date;', context);
  for (const file of SCRIPT_FILES) {
    vm.runInContext(SCRIPTS[file], context, {filename: path.join(RENDERER_DIR, file)});
  }
  doc.dispatchEvent(new dom.Event('DOMContentLoaded'));
  await flushMicrotasks();

  t.after(() => {
    try { win.StillRuntime?.dispose?.(); } catch {}
    clock.dispose();
  });

  return {
    dom,
    win,
    doc,
    $: id => doc.getElementById(id),
    app: () => win.StillApp,
    features: () => win.StillFeatures,
    dispatchKey: (target, init) => {
      const ev = new dom.Event('keydown', {bubbles: true, cancelable: true, ...init});
      target.dispatchEvent(ev);
      return ev;
    },
    pointerClick: el => {
      el.dispatchEvent(new dom.Event('pointerdown', {bubbles: true, cancelable: true}));
      el.focus();
      const ev = new dom.Event('click', {bubbles: true, cancelable: true, detail: 1});
      el.dispatchEvent(ev);
      return ev;
    }
  };
}

test('7.1: Single Escape inside #stillContextMenu or #sortMenu closes only the menu and preserves multi-selection', async t => {
  const h = await createRendererHarness(t);
  const rows = h.$('viewContent').querySelectorAll('.track-row');
  assert.equal(rows.length, 2);

  rows[0].dispatchEvent(new h.dom.Event('click', {bubbles: true, cancelable: true, ctrlKey: true}));
  rows[1].dispatchEvent(new h.dom.Event('click', {bubbles: true, cancelable: true, ctrlKey: true}));
  assert.equal(h.$('batchActionBar').hidden, false);

  // 1) Context menu item Escape closes only #stillContextMenu
  h.pointerClick(rows[0].querySelector('.row-action'));
  assert.equal(h.$('stillContextMenu').hidden, false);
  assert.equal(h.doc.activeElement.classList.contains('ctx-item'), true);

  const escCtx = h.dispatchKey(h.doc.activeElement, {key: 'Escape', code: 'Escape'});
  assert.equal(escCtx.defaultPrevented, true);
  assert.equal(escCtx._stopped, true);
  assert.equal(h.$('stillContextMenu').hidden, true);
  assert.equal(h.$('batchActionBar').hidden, false);

  // 2) Sort menu option Escape closes only #sortMenu
  h.pointerClick(h.$('sortTrigger'));
  assert.equal(h.$('sortMenu').hidden, false);
  assert.equal(h.doc.activeElement.classList.contains('sort-option'), true);

  const escSort = h.dispatchKey(h.doc.activeElement, {key: 'Escape', code: 'Escape'});
  assert.equal(escSort.defaultPrevented, true);
  assert.equal(escSort._stopped, true);
  assert.equal(h.$('sortMenu').hidden, true);
  assert.equal(h.doc.activeElement, h.$('sortTrigger'));
  assert.equal(h.$('batchActionBar').hidden, false);

  // 3) Sort trigger Escape while open also isolates from document Escape
  h.pointerClick(h.$('sortTrigger'));
  assert.equal(h.$('sortMenu').hidden, false);
  h.$('sortTrigger').focus();
  const escSortTrigger = h.dispatchKey(h.$('sortTrigger'), {key: 'Escape', code: 'Escape'});
  assert.equal(escSortTrigger.defaultPrevented, true);
  assert.equal(escSortTrigger._stopped, true);
  assert.equal(h.$('sortMenu').hidden, true);
  assert.equal(h.$('batchActionBar').hidden, false);

  // 4) Subsequent Escape with no menu open still clears multi-selection
  h.dispatchKey(h.doc.body, {key: 'Escape', code: 'Escape'});
  assert.equal(h.$('batchActionBar').hidden, true);
});

test('7.2: Single Escape inside #orderMenu while immersive closes only #orderMenu without exiting immersive mode', async t => {
  const h = await createRendererHarness(t);
  h.features().enterImmersive();
  await flushMicrotasks();
  assert.equal(h.app().state.immersive, true);

  h.pointerClick(h.$('orderTrigger'));
  assert.equal(h.$('orderMenu').hidden, false);
  assert.equal(h.doc.activeElement.classList.contains('order-option'), true);

  const escOrder = h.dispatchKey(h.doc.activeElement, {key: 'Escape', code: 'Escape'});
  assert.equal(escOrder.defaultPrevented, true);
  assert.equal(escOrder._stopped, true);
  assert.equal(h.$('orderMenu').hidden, true);
  assert.equal(h.app().state.immersive, true);
  assert.equal(h.doc.activeElement, h.$('orderTrigger'));

  // Escape on #orderTrigger while open also stays in immersive mode
  h.pointerClick(h.$('orderTrigger'));
  assert.equal(h.$('orderMenu').hidden, false);
  h.$('orderTrigger').focus();
  const escOrderTrigger = h.dispatchKey(h.$('orderTrigger'), {key: 'Escape', code: 'Escape'});
  assert.equal(escOrderTrigger.defaultPrevented, true);
  assert.equal(escOrderTrigger._stopped, true);
  assert.equal(h.$('orderMenu').hidden, true);
  assert.equal(h.app().state.immersive, true);

  // Subsequent Escape with no menu open still exits immersive mode
  h.dispatchKey(h.doc.body, {key: 'Escape', code: 'Escape'});
  assert.equal(h.app().state.immersive, false);
});

test('7.3: Floating glassSelect/createGlassSelect closes on window resize and skips disabled .selected option for initial focus', async t => {
  const h = await createRendererHarness(t, {
    ipcOverrides: {
      'audio:outputs': () => ({
        outputs: [
          {id: 'out-1', name: 'Speaker', typeName: 'WASAPI'},
          {id: 'out-2', name: 'DAC', typeName: 'WASAPI'}
        ],
        selected: null
      })
    }
  });

  await h.features().showAudioSettings('audio');
  await flushMicrotasks();

  const select = h.$('outputSelect');
  assert.ok(select);
  const trigger = select._stillTriggerGlass;
  assert.ok(trigger);
  const wrap = trigger.parentElement;
  const menu = wrap.querySelector('.still-select-menu');
  assert.ok(menu);

  // Open floating select menu when selected option is disabled placeholder
  h.pointerClick(trigger);
  assert.equal(menu.hidden, false);
  assert.equal(menu.classList.contains('is-floating'), true);
  const disabledSelected = Array.from(menu.children).find(item => item.classList.contains('selected'));
  assert.ok(disabledSelected);
  assert.equal(disabledSelected.disabled, true);
  assert.equal(h.doc.activeElement, menu.children[0]);
  assert.equal(h.doc.activeElement.disabled, false);
  assert.equal(h.doc.activeElement.dataset.value, 'out-1');

  // Escape on trigger closes floating glassSelect cleanly without bubbling
  trigger.focus();
  const escTrigger = h.dispatchKey(trigger, {key: 'Escape', code: 'Escape'});
  assert.equal(escTrigger.defaultPrevented, true);
  assert.equal(escTrigger._stopped, true);
  assert.equal(menu.hidden, true);
  assert.equal(h.$('dialog').open, true);

  // Reopen and resize window -> floating glassSelect closes
  h.pointerClick(trigger);
  assert.equal(menu.hidden, false);
  assert.equal(wrap.classList.contains('open'), true);
  h.win.dispatchEvent(new h.dom.Event('resize'));
  assert.equal(menu.hidden, true);
  assert.equal(wrap.classList.contains('open'), false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});
