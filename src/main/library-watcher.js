'use strict';

const {watch} = require('node:fs');
const {setTimeout: wait} = require('node:timers/promises');
const {createPager, fields} = require('./edition-overrides');

function createLibraryWatcher({library, watchDirectory = watch, schedule = setTimeout, cancel = clearTimeout,
  settle = wait, mergeMs = 2000, stableMs = 1500, retryMs = 30000}) {
  const paginate = createPager();
  const roots = new Map();
  let enabled = false, closed = false, sequence = 0, generation = 0, activeScan = null;
  let published = {enabled: false, revision: 0, sequence: 0, items: []};

  function publish() {
    published = {enabled, revision: library.getSnapshotState().revision, sequence: ++sequence,
      items: [...roots.values()].map(({rootRef, label, generation, state}) => ({rootRef, label, generation, state}))};
  }

  function detach(root) {
    root.generation = ++generation;
    root.controller?.abort();
    root.controller = null;
    if (root.timer !== undefined) cancel(root.timer);
    root.timer = undefined;
    root.handle?.close();
    root.handle = null;
  }

  function later(root, ms) {
    if (!enabled || closed || roots.get(root.rootRef) !== root || root.timer !== undefined) return;
    const ticket = root.generation;
    root.timer = schedule(() => {
      root.timer = undefined;
      if (enabled && ticket === root.generation && roots.get(root.rootRef) === root) void scan(root);
    }, ms);
    root.timer?.unref?.();
  }

  function unavailable(root) {
    detach(root);
    root.state = 'unavailable';
    publish();
    later(root, retryMs);
  }

  async function attach(root, current) {
    const ticket = root.generation;
    const before = await library.verifyWatchRoot?.(root.path);
    if (!current()) return;
    const handle = watchDirectory(root.path, {recursive: true, persistent: false}, (_event, filename) => {
      if (ticket !== root.generation || !enabled || closed) return;
      if (!filename) {unavailable(root); return;}
      root.dirty = true;
      later(root, mergeMs);
    });
    root.handle = handle;
    handle.on('error', () => {if (ticket === root.generation && !closed) unavailable(root);});
    if (before !== await library.verifyWatchRoot?.(root.path)) throw new Error('The watched directory changed while being opened.');
  }

  async function scan(root) {
    if (activeScan) {later(root, mergeMs); return;}
    const controller = new AbortController(), {signal} = controller;
    activeScan = controller;
    root.controller = controller;
    const ticket = root.generation;
    const current = () => !closed && enabled && !signal.aborted && roots.get(root.rootRef) === root && root.generation === ticket;
    root.dirty = false;
    root.state = 'scanning';
    publish();
    try {
      if (!root.handle) await attach(root, current);
      let stable = false, partial = false;
      for (let attempt = 0; attempt < 3 && current() && !stable; attempt++) {
        const {revision} = library.getSnapshotState();
        try {
          const first = await library.scanFolder(root.path, {signal});
          if (!current()) return;
          await settle(stableMs * (attempt + 1), undefined, {signal});
          if (!current()) return;
          const second = await library.scanFolder(root.path, {signal});
          if (!current()) return;
          partial = Boolean(first.unstable?.size || second.unstable?.size);
          if (first.signature !== second.signature) continue;
          await library.applyWatchedScan(root.path, second, revision, current);
          // Commit healthy siblings immediately. A partial container gets only
          // this event's retry budget; keep watching rather than polling it.
          stable = !second.unstable?.size;
        } catch (error) {
          if (!current()) return;
          partial = false;
          if (['ENOENT', 'EACCES', 'ENOTDIR', 'ERR_RELOCATE_SCOPE'].includes(error.code)) throw error;
          if (attempt < 2) await settle(stableMs * (attempt + 1), undefined, {signal});
        }
      }
      if (!current()) return;
      if (!stable && !partial) {unavailable(root); return;}
      root.state = 'idle';
      publish();
      if (root.dirty) later(root, mergeMs);
    } catch {
      if (current()) unavailable(root);
    } finally {
      if (root.controller === controller) root.controller = null;
      if (activeScan === controller) activeScan = null;
    }
  }

  function update(setting, eligible) {
    const requested = Boolean(!closed && setting && eligible);
    const sources = requested ? library.watchRoots() : [];
    const changed = requested !== enabled || published.revision !== library.getSnapshotState().revision;
    enabled = requested;
    for (const root of roots.values()) if (!sources.some(item => item.rootRef === root.rootRef && item.path === root.path)) {
      detach(root);
      roots.delete(root.rootRef);
    }
    let added = false;
    for (const source of sources) {
      if (roots.has(source.rootRef)) continue;
      added = true;
      const root = {...source, generation: ++generation, state: 'idle'};
      roots.set(root.rootRef, root);
      later(root, mergeMs);
    }
    if (changed || added || roots.size !== published.items.length) publish();
  }

  return {
    update,
    status(input = {}, owner) {
      const {items, ...state} = published;
      return {...state, ...paginate(items.map(item => ({...item})), fields(input, [], ['cursor', 'limit']), state.sequence, owner)};
    },
    close() {closed = true; update(false, false);},
  };
}

module.exports = {createLibraryWatcher};
