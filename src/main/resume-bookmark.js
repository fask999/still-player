'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {createMediaFileReader} = require('./media-file-safety');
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

function createResumeBookmark({dataDir, persistUIState, now = Date.now, onError = () => {}}) {
  const file = path.join(dataDir, 'resume-bookmark.json');
  let disabled = persistUIState !== true || process.env.STILL_SMOKE_TEST === '1';
  let loaded = false, saved = null, revision = 0, nextProgress = null;
  let pending = Promise.resolve();
  async function load() {
    if (loaded || disabled) return;
    loaded = true;
    try {
      const {bytes} = await createMediaFileReader().read(file, {maxBytes: 128 * 1024});
      const row = JSON.parse(bytes.toString('utf8'));
      if (!valid(row)) throw changed();
      saved = row; revision = row.revision;
    } catch (error) {
      if (error.code !== 'ENOENT') {disabled = true; onError('STILL_BOOKMARK_INVALID');}
    }
  }
  // Storage failures never interrupt a transport command or prevent release.
  function enqueue(task) {
    if (disabled) return Promise.resolve();
    pending = pending.then(load).then(() => disabled ? undefined : task()).catch(() => onError('STILL_BOOKMARK_WRITE_FAILED'));
    return pending;
  }
  async function commit(row) {
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fs.open(temp, 'wx');
      await handle.writeFile(JSON.stringify(row) + '\n');
      await handle.sync(); await handle.close(); handle = null;
      await fs.rename(temp, file);
      saved = row; revision = row.revision;
    } finally {await handle?.close().catch(() => {}); await fs.unlink(temp).catch(() => {});}
  }
  function clear(matches = () => true) {
    return enqueue(async () => {
      if (!saved || !matches(saved.trackId)) return;
      saved = null;
      await fs.rm(file, {force: true});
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
    if (!row || disabled || (expectedRevision !== undefined && expectedRevision !== row.revision)) throw changed();
    const track = await library.getTrack(row.trackId);
    if (!track || track.valid === false || track.supported === false) throw changed();
    const segment = await library.resolveGStreamerLocation({path: track.path, subsong: track.subsong ?? 0});
    if (saved !== row) throw changed();
    bookmarkStart(row, track, segment);
    return {track, row};
  }
  return {
    observe, clear, resolve, drain: () => pending,
    deferProgress() {nextProgress = now() + 30000;},
    check(row) {if (row !== saved || disabled) throw changed();},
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
