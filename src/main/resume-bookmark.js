'use strict';

const fs = require('node:fs/promises');
const {createHash} = require('node:crypto');
const {createLibraryStorage} = require('./library-storage');
const {errorWith} = require('./transport-primitives');

const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const natural = value => Number.isSafeInteger(value) && value >= 0;
const changed = () => errorWith('STILL_BOOKMARK_CHANGED', '续听位置或曲目已改变，请重新选择曲目。');
const reasons = new Set(['progress', 'pause', 'stop', 'sleep-timer', 'quit', 'end-latch']);
function valid(row) {
  return row?.version === 1 && natural(row.revision) && row.revision > 0 && natural(row.savedAt) &&
    natural(row.subsong) && natural(row.positionMs) && natural(row.durationMs) && row.positionMs < row.durationMs &&
    ['trackId', 'title', 'artist', 'album'].every(key => typeof row[key] === 'string' && row[key].length <= 4096) &&
    !!row.trackId && reasons.has(row.reason) && ['identityHash', 'rangeHash'].every(key => /^[a-f0-9]{64}$/.test(row[key]));
}
function hashes(track, segment) {
  if (!segment?.witness || !track?.id) throw changed();
  return {identityHash: hash([track.id, track.subsong ?? 0, segment.path, segment.witness]),
    rangeHash: hash([segment.startNs, segment.stopNs, segment.sampleRange ?? null, segment.rangeWitness ?? null])};
}
function bookmarkStart(row, track, segment) {
  const {identityHash, rangeHash} = hashes(track, segment);
  const start = segment.startNs + row.positionMs * 1e6;
  if (!valid(row) || row.trackId !== track.id || row.subsong !== (track.subsong ?? 0) || row.identityHash !== identityHash ||
      row.rangeHash !== rangeHash || !natural(start) || (segment.stopNs >= 0 && start >= segment.stopNs) ||
      (Number.isFinite(track.duration) && track.duration > 0 && row.positionMs >= track.duration * 1000)) throw changed();
  return start;
}

function createResumeBookmark({dataDir, persistUIState, fileSystem = fs, now = Date.now, onError = () => {}}) {
  const storage = createLibraryStorage({dataDir, fileSystem, filename: 'resume-bookmark.json', maxBytes: 128 * 1024});
  let disabled = persistUIState !== true || process.env.STILL_SMOKE_TEST === '1';
  let loaded = false, saved = null, revision = 0, nextProgress = null;
  let uncertainReplacement = null, confirmedMigration = null;
  let pending = Promise.resolve();
  async function load() {
    if (loaded || disabled) return;
    // Only a completed read can establish absence. A failed open (even ENOENT)
    // aborts this queue item and the next item must retry the read.
    const bytes = await storage.readDatabase();
    loaded = true;
    if (bytes === null) return;
    try {
      const row = JSON.parse(bytes.toString('utf8'));
      if (!valid(row)) throw changed();
      saved = row; revision = row.revision;
    } catch {
      disabled = true;
      onError('STILL_BOOKMARK_INVALID');
    }
  }
  // Storage failures never interrupt a transport command or prevent release.
  function enqueue(task) {
    if (disabled) return Promise.resolve();
    pending = pending.then(load).then(async () => {
      if (uncertainReplacement) {
        const {replacement, row} = uncertainReplacement;
        await storage.verifyReplacement(replacement, {durable: true});
        saved = row; revision = row.revision;
        confirmedMigration = row._libraryMigration;
        uncertainReplacement = null;
      }
      if (!disabled) return task();
    }).catch(() => {onError('STILL_BOOKMARK_WRITE_FAILED');});
    return pending;
  }
  async function commit(row) {
    try {
      await storage.writeDatabase(row, {verify: true});
    } catch (error) {
      if (error.replacement) uncertainReplacement = {row, replacement: error.replacement};
      throw error;
    }
    saved = row; revision = row.revision;
  }
  function clear(matches = () => true) {
    return enqueue(async () => {
      if (!saved || !matches(saved.trackId)) return;
      await storage.deleteDatabase();
      saved = null;
    });
  }
  function observe({source, state, track, segment, position, duration}, reason = 'progress') {
    if (disabled || source !== 'local' || !['playing', 'paused'].includes(state) || !track?.id || !segment?.witness) return;
    const savedAt = now(), positionMs = Math.floor(position * 1000), durationMs = Math.round(duration * 1000);
    if (!natural(positionMs) || !natural(durationMs) || positionMs >= durationMs) return;
    if (reason === 'progress') {
      nextProgress ??= savedAt + 30000;
      if (state !== 'playing' || savedAt < nextProgress) return;
    }
    nextProgress = savedAt + 30000;
    const metadata = key => typeof track[key] === 'string' ? track[key].slice(0, 4096) : '';
    const entry = {version: 1, trackId: track.id, subsong: track.subsong ?? 0, title: metadata('title'), artist: metadata('artist'),
      album: metadata('album'), positionMs, durationMs, ...hashes(track, segment), savedAt, reason};
    return enqueue(async () => {
      if (reason === 'progress' && Math.abs(positionMs - (saved?.identityHash === entry.identityHash ? saved.positionMs : 0)) < 1000) return;
      const row = {...entry, revision: revision + 1};
      if (valid(row)) await commit(row);
    });
  }
  async function resolve(library, expectedRevision) {
    await enqueue(() => {});
    const row = saved;
    if (!row || disabled || uncertainReplacement || (expectedRevision !== undefined && expectedRevision !== row.revision)) throw changed();
    const track = await library.getTrack(row.trackId);
    if (!track || track.valid === false || track.supported === false) throw changed();
    const segment = await library.resolveGStreamerLocation({path: track.path, subsong: track.subsong ?? 0});
    if (saved !== row || uncertainReplacement) throw changed();
    bookmarkStart(row, track, segment);
    return {track, row};
  }
  return {
    observe, clear, resolve, drain: () => pending,
    async migrationSnapshot() {
      const result = await enqueue(() => saved ? {state: 'ready', bookmark: {...saved}} : {state: 'none', bookmark: null});
      return result ?? {state: disabled ? 'disabled' : 'unknown', bookmark: null};
    },
    async migrate(record, library) {
      const result = await enqueue(async () => {
        if (saved?._libraryMigration === record.id) {
          const migrated = confirmedMigration === record.id;
          if (migrated) confirmedMigration = null;
          return {done: true, migrated};
        }
        if (!saved || saved.revision !== record.old.revision ||
            ['trackId', 'subsong', 'identityHash', 'rangeHash', 'positionMs'].some(key => saved[key] !== record.old[key])) return {done: true, migrated: false};
        const target = await library.verifyBookmarkMigration(record);
        const {track, segment} = target;
        const row = {...saved, ...hashes(track, segment), revision: revision + 1, trackId: track.id,
          subsong: track.subsong, _libraryMigration: record.id};
        bookmarkStart(row, track, segment);
        await commit(row);
        return {done: true, migrated: true};
      });
      return result ?? {done: false, migrated: false};
    },
    deferProgress() {nextProgress = now() + 30000;},
    check(row) {if (row !== saved || disabled || uncertainReplacement) throw changed();},
    async view(library) {
      try {
        const {track, row} = await resolve(library);
        const {revision, trackId, subsong, savedAt, reason} = row;
        return {revision, trackId, subsong, savedAt, reason, title: track.title || row.title, artist: track.artist || row.artist,
          album: track.album || row.album, coverUrl: track.coverUrl || null, coverThumbnailUrl: track.coverThumbnailUrl || null,
          position: row.positionMs / 1000, duration: row.durationMs / 1000};
      } catch {return null;}
    }
  };
}

module.exports = {createResumeBookmark, bookmarkStart};
