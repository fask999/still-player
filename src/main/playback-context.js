'use strict';

// Read-only context composition. No process, output-device, write or engine
// initialization APIs; transport/session ownership stays with the running app.
const {createHash} = require('node:crypto');
const {fileURLToPath} = require('node:url');
const LIMITS = Object.freeze({maxItems: 500, pageSize: 100, timeoutMs: 2500});
function own(value, key) {if (!value || typeof value !== 'object') return undefined; try {return Object.getOwnPropertyDescriptor(value, key)?.value;} catch {return undefined;}}
const id = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value) ? value : null;
const text = value => typeof value === 'string' ? value.slice(0, 500).replace(/[\u0000-\u001f\u007f]/g, '') : '';
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function canonicalPlaybackContextPath(value) {
  if (typeof value !== 'string') return '';
  let resolved = value;
  if (/^file:\/\//i.test(value)) {
    try {resolved = fileURLToPath(value);} catch {return '';}
  }
  return process.platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved;
}
function locationKey(path, subsong) {
  const canonical = canonicalPlaybackContextPath(path);
  return canonical && subsong !== null ? JSON.stringify([canonical, subsong]) : null;
}
const cover = value => typeof value === 'string' && value.length <= 2048 && /^still-(?:cover|online-art):\/\/art\/[A-Za-z0-9._-]+$/.test(value) ? value : '';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const counter = callback => {try {return integer(callback?.()) ?? 0;} catch {return 0;}};
function createPlaybackContextService({local, findTrackByLocation, getTracks, decorateTrack, getGeneration, getRevision, ...options} = {}) {
  const limits = {};
  for (const [key, maximum] of Object.entries(LIMITS)) {
    const value = options[key] ?? maximum;
    if (!Number.isInteger(value) || value < 1 || value > maximum) throw new TypeError('Invalid playback context limit.');
    limits[key] = value;
  }
  const pending = new Map(); let closed = false;
  function empty(source, status, reason) {return {source, status, contextId: null, generation: counter(getGeneration), revision: counter(getRevision),
    playlist: null, currentIndex: null, items: [], capabilities: {select: false, predictNeighbors: false}, reason};}
  async function readLocal(signal) {
    if (typeof local?.playbackContext !== 'function') return empty('local', 'unavailable', 'backend-unavailable');
    const raw = await local.playbackContext({signal, maxItems: limits.maxItems, pageSize: limits.pageSize});
    if (signal.aborted) return empty('local', 'unknown', 'context-changed');
    if (own(raw, 'status') !== 'ready') return empty('local', own(raw, 'status') === 'unknown' ? 'unknown' : 'unavailable',
      new Set(['backend-unavailable', 'no-active-playlist', 'context-too-large', 'context-changed', 'context-timeout', 'context-read-failed']).has(own(raw, 'reason')) ? own(raw, 'reason') : 'context-read-failed');
    const playlist = own(raw, 'playlist'), playlistId = id(own(playlist, 'id')), items = own(raw, 'items'), currentIndex = integer(own(raw, 'currentIndex'));
    const rawOffset = own(raw, 'offset'), rawTotal = own(raw, 'total');
    const partial = rawOffset !== undefined || rawTotal !== undefined;
    const offset = partial ? integer(rawOffset) : 0, total = integer(rawTotal);
    if (!playlistId || !Array.isArray(items) || items.length > limits.maxItems || offset === null || currentIndex === null ||
        currentIndex < offset || currentIndex - offset >= items.length ||
        (partial && (total === null || total <= limits.maxItems || offset > total - items.length))) {
      return empty('local', 'unknown', 'context-invalid-response');
    }
    const locations = [];
    for (let index = 0; index < items.length; index++) {
      const item = own(items, String(index)), path = own(item, 'path'), subsong = integer(own(item, 'subsong'));
      const key = locationKey(path, subsong);
      if (own(item, 'playlistId') !== playlistId || own(item, 'itemIndex') !== offset + index || !key) return empty('local', 'unknown', 'context-invalid-response');
      locations.push({item, path, subsong, key});
    }
    const indexed = typeof findTrackByLocation === 'function';
    const byLocation = new Map();
    if (!indexed && typeof getTracks === 'function') {
      const library = await getTracks();
      if (signal.aborted) return empty('local', 'unknown', 'context-changed');
      if (Array.isArray(library)) for (const track of library) {
        const key = locationKey(own(track, 'path'), integer(own(track, 'subsong')));
        if (key) byLocation.set(key, byLocation.has(key) ? null : track);
      }
    }
    const refs = locations.map(({key}) => key);
    const contextId = `local:${digest(partial ? [playlistId, offset, total, refs] : [playlistId, refs])}`;
    const token = own(raw, 'selectionToken');
    const selectionToken = !partial && typeof token === 'string' && /^local-select:[0-9a-f]{64}$/.test(token) ? token : null;
    const occurrence = own(raw, 'playbackOccurrence');
    const playbackOccurrence = typeof occurrence === 'string' && /^[0-9a-f]{64}$/.test(occurrence) ? occurrence : null;
    const select = Boolean(selectionToken && typeof local.selectPlaybackContext === 'function' && own(own(raw, 'capabilities'), 'select') === true);
    return {source: 'local', status: 'ready', contextId, generation: counter(getGeneration), revision: counter(getRevision),
      playlist: {id: playlistId, name: text(own(playlist, 'name'))}, currentIndex,
      ...(partial && {offset, total}), ...(playbackOccurrence && {playbackOccurrence}),
      ...(selectionToken && {selectionToken}),
      items: locations.map(({item, path, subsong, key: location}, relativeIndex) => {
        const index = offset + relativeIndex;
        const track = indexed ? findTrackByLocation(path, {subsong}) : byLocation.get(location);
        const decorated = track && typeof decorateTrack === 'function' ? decorateTrack(track) : track;
        const key = partial ? `local-item:${digest([playlistId, index, location])}` : `${contextId}:${index}`;
        return {key, index, trackId: id(own(track, 'id')), title: text(own(item, 'title')), artist: text(own(item, 'artist')), album: text(own(item, 'album')),
          coverUrl: cover(own(decorated, 'coverUrl')), coverThumbnailUrl: cover(own(decorated, 'coverThumbnailUrl')), coverLargeUrl: cover(own(decorated, 'coverLargeUrl')),
          ...(own(decorated, 'cueTrack') === true ? {cueTrack: true} : {}), playable: own(item, 'supported') === true,
          reference: {source: 'local', playlistId, itemIndex: index}};
      }), capabilities: {select, predictNeighbors: !partial && own(raw, 'predictNeighbors') === true}};
  }
  return {
    async read(source) {
      if (source !== 'local') throw new TypeError('Invalid playback context source.');
      if (closed) return empty(source, 'unavailable', 'context-closed');
      for (const [pendingSource, entry] of pending) if (entry.generation !== counter(getGeneration)) {entry.controller.abort(); entry.invalidate(empty(pendingSource, 'unknown', 'context-changed'));}
      if (pending.has(source)) return empty(source, 'unknown', 'context-busy');
      const generation = counter(getGeneration), controller = new AbortController(); let timer;
      const job = Promise.resolve().then(() => controller.signal.aborted ? empty(source, closed ? 'unavailable' : 'unknown', closed ? 'context-closed' : 'context-changed') :
        readLocal(controller.signal));
      let invalidate;
      const invalidated = new Promise(resolve => {invalidate = resolve;});
      const entry = {job, generation, controller, invalidate}; pending.set(source, entry);
      job.finally(() => {if (pending.get(source) === entry) pending.delete(source);}).catch(() => {});
      try {
        const result = await Promise.race([job, invalidated, new Promise(resolve => {timer = setTimeout(() => {controller.abort(); resolve(empty(source, 'unknown', 'context-timeout'));}, limits.timeoutMs);})]);
        return generation === counter(getGeneration) ? result : empty(source, 'unknown', 'context-changed');
      } catch {return empty(source, 'unavailable', 'context-read-failed');}
      finally {clearTimeout(timer);}
    },
    invalidate() {for (const [source, entry] of pending) {entry.controller.abort(); entry.invalidate(empty(source, 'unknown', 'context-changed'));}},
    close() {closed = true; for (const [source, entry] of pending) {entry.controller.abort(); entry.invalidate(empty(source, 'unavailable', 'context-closed'));}}
  };
}
module.exports = {createPlaybackContextService, canonicalPlaybackContextPath, LIMITS};
