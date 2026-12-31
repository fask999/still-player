'use strict';

const fs = require('node:fs/promises');
const {createHash} = require('node:crypto');
const {createLibraryStorage} = require('./library-storage');
const {errorWith} = require('./transport-primitives');
const {workGroupKey, resolveEditionWorkUnit} = require('./listening-unit');

const NS_PER_SECOND_BIG = 1_000_000_000n;
const HALF_SECOND_NS_BIG = 500_000_000n;
function roundedFrameFromNs(ns, sampleRate) {
  return Number((BigInt(ns) * BigInt(sampleRate) + HALF_SECOND_NS_BIG) / NS_PER_SECOND_BIG);
}

const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const natural = value => Number.isSafeInteger(value) && value >= 0;
const changed = () => errorWith('STILL_BOOKMARK_CHANGED', '续听位置或曲目已改变，请重新选择曲目。');
const reasons = new Set(['progress', 'pause', 'stop', 'sleep-timer', 'quit', 'end-latch']);
const MAX_CONTEXT_MEMBERS = 100;
const MAX_CONTEXT_BYTES = 96 * 1024;
const MAX_BOOKMARK_BYTES = 128 * 1024;

function validListeningContext(ctx) {
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) return false;
  if (ctx.kind !== 'work') return false;
  if (typeof ctx.work !== 'string' || !ctx.work.trim() || ctx.work.length > 512) return false;
  if (ctx.editionKey !== null && ctx.editionKey !== undefined && (typeof ctx.editionKey !== 'string' || ctx.editionKey.length > 512)) return false;
  if (ctx.workComposer !== null && ctx.workComposer !== undefined && (typeof ctx.workComposer !== 'string' || ctx.workComposer.length > 512)) return false;
  if (ctx.unitDigest !== null && ctx.unitDigest !== undefined && (typeof ctx.unitDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(ctx.unitDigest))) return false;
  if (!['off', 'work'].includes(ctx.endMode)) return false;
  if (!Array.isArray(ctx.members) || ctx.members.length < 1 || ctx.members.length > MAX_CONTEXT_MEMBERS) return false;
  if (!Number.isInteger(ctx.currentIndex) || ctx.currentIndex < 0 || ctx.currentIndex >= ctx.members.length) return false;
  for (const member of ctx.members) {
    if (!member || typeof member !== 'object' || Array.isArray(member)) return false;
    if (typeof member.trackId !== 'string' || !member.trackId || member.trackId.length > 4096) return false;
    if (member.assetId !== undefined && member.assetId !== null && (typeof member.assetId !== 'string' || member.assetId.length > 256)) return false;
    if (!natural(member.subsong)) return false;
  }
  return Buffer.byteLength(JSON.stringify(ctx), 'utf8') <= MAX_CONTEXT_BYTES;
}

function valid(row) {
  const versionOk = row?.version === 1 || row?.version === 2;
  if (!versionOk) return false;
  const baseOk = natural(row.revision) && row.revision > 0 && natural(row.savedAt) &&
    natural(row.subsong) && natural(row.positionMs) && natural(row.durationMs) && row.positionMs < row.durationMs &&
    ['trackId', 'title', 'artist', 'album'].every(key => typeof row[key] === 'string' && row[key].length <= 4096) &&
    !!row.trackId && reasons.has(row.reason) && ['identityHash', 'rangeHash'].every(key => /^[a-f0-9]{64}$/.test(row[key]));
  if (!baseOk) return false;
  if (row.version === 1 && row.listeningContext !== undefined) return false;
  if (row.version === 2 && row.listeningContext !== undefined && row.listeningContext !== null) {
    if (!validListeningContext(row.listeningContext)) return false;
    const currentMember = row.listeningContext.members[row.listeningContext.currentIndex];
    if (currentMember.trackId !== row.trackId || currentMember.subsong !== row.subsong) return false;
  }
  return Buffer.byteLength(JSON.stringify(row), 'utf8') <= MAX_BOOKMARK_BYTES;
}

function hashes(track, segment) {
  if (!segment?.witness || !track?.id) throw changed();
  return {identityHash: hash([track.id, track.subsong ?? 0, segment.path, segment.witness]),
    rangeHash: hash([segment.startNs, segment.stopNs, segment.sampleRange ?? null, segment.rangeWitness ?? null])};
}

function legacyRangeHash(segment) {
  return hash([segment.startNs, segment.stopNs, null, segment.rangeWitness ?? null]);
}

function rangeMatches(row, segment, expectedRangeHash) {
  if (row.rangeHash === expectedRangeHash) return true;
  // Strictly allow v1 bookmarks for external/embedded text CUEs that gained
  // derived sampleRange when identity, timestamps, parity and rangeWitness match.
  if (row.version === 1 && segment?.sampleRange && segment.sampleRangeOrigin === 'text-cue') {
    const {startSample, stopSample, sampleRate} = segment.sampleRange;
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
        !Number.isSafeInteger(startSample) || !Number.isSafeInteger(stopSample) || stopSample <= startSample) {
      return false;
    }
    if (roundedFrameFromNs(segment.startNs, sampleRate) !== startSample) return false;
    if (segment.stopNs >= 0 && roundedFrameFromNs(segment.stopNs, sampleRate) !== stopSample) return false;
    return row.rangeHash === legacyRangeHash(segment);
  }
  return false;
}

function bookmarkStart(row, track, segment) {
  const {identityHash, rangeHash} = hashes(track, segment);
  const start = segment.startNs + row.positionMs * 1e6;
  if (!valid(row) || row.trackId !== track.id || row.subsong !== (track.subsong ?? 0) || row.identityHash !== identityHash ||
      !rangeMatches(row, segment, rangeHash) || !natural(start) || (segment.stopNs >= 0 && start >= segment.stopNs) ||
      (Number.isFinite(track.duration) && track.duration > 0 && row.positionMs >= track.duration * 1000)) throw changed();
  if (segment.sampleRange) {
    const {startSample, stopSample, sampleRate} = segment.sampleRange;
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
        !Number.isSafeInteger(startSample) || !Number.isSafeInteger(stopSample) || stopSample <= startSample) {
      throw changed();
    }
    const frame = (BigInt(start) * BigInt(sampleRate) + (NS_PER_SECOND_BIG - 1n)) / NS_PER_SECOND_BIG;
    if (frame < BigInt(startSample) || frame >= BigInt(stopSample)) throw changed();
  }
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
  function observe({source, state, track, segment, position, duration, listeningContext = null}, reason = 'progress') {
    if (disabled || source !== 'local' || !['playing', 'paused'].includes(state) || !track?.id || !segment?.witness) return;
    const savedAt = now(), positionMs = Math.floor(position * 1000), durationMs = Math.round(duration * 1000);
    if (!natural(positionMs) || !natural(durationMs) || positionMs >= durationMs) return;
    if (reason === 'progress') {
      nextProgress ??= savedAt + 30000;
      if (state !== 'playing' || savedAt < nextProgress) return;
    }
    nextProgress = savedAt + 30000;
    const metadata = key => typeof track[key] === 'string' ? track[key].slice(0, 4096) : '';
    const baseEntry = {version: 1, trackId: track.id, subsong: track.subsong ?? 0, title: metadata('title'), artist: metadata('artist'),
      album: metadata('album'), positionMs, durationMs, ...hashes(track, segment), savedAt, reason};
    let entry = baseEntry;
    if (listeningContext && validListeningContext(listeningContext)) {
      const candidate = {...baseEntry, version: 2, listeningContext};
      if (Buffer.byteLength(JSON.stringify({...candidate, revision: revision + 1}), 'utf8') <= MAX_BOOKMARK_BYTES) {
        entry = candidate;
      }
    }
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
    let resolvedContext = null;
    let contextDegraded = false;
    if (row.version === 2 && row.listeningContext) {
      const ctx = row.listeningContext;
      const expectedWorkKey = workGroupKey({
        editionKey: ctx.editionKey ?? '',
        workComposer: ctx.workComposer ?? '',
        work: ctx.work
      });
      const resolvedTracks = [];
      let allOk = Boolean(expectedWorkKey);
      for (const member of ctx.members) {
        if (!allOk) break;
        const candidate = await library.getTrack(member.trackId);
        const assetMatch = (member.assetId ?? null) === (candidate?.assetId ?? null);
        const editionMatch = (ctx.editionKey ?? null) === (candidate?.editionKey ?? null);
        const workMatch = workGroupKey(candidate) === expectedWorkKey;
        if (!candidate || candidate.valid === false || candidate.supported === false ||
            (candidate.subsong ?? 0) !== member.subsong ||
            !assetMatch || !editionMatch || !workMatch) {
          allOk = false;
          break;
        }
        resolvedTracks.push(candidate);
      }
      // If library exposes the track list, also verify authoritative edition work unit order & optional unitDigest.
      if (allOk && typeof library.list === 'function') {
        const allLibraryTracks = library.list()?.tracks;
        if (Array.isArray(allLibraryTracks) && allLibraryTracks.length) {
          const authoritative = resolveEditionWorkUnit(allLibraryTracks, track.id);
          const digestOk = !ctx.unitDigest || authoritative?.unitDigest === ctx.unitDigest;
          if (!authoritative || !digestOk || authoritative.members.length !== resolvedTracks.length ||
              authoritative.members.some((m, i) => m.trackId !== resolvedTracks[i].id || (m.subsong ?? 0) !== (resolvedTracks[i].subsong ?? 0))) {
            allOk = false;
          }
        }
      }
      if (allOk && resolvedTracks[ctx.currentIndex]?.id === track.id) {
        resolvedContext = {...ctx, tracks: resolvedTracks};
      } else {
        contextDegraded = true;
      }
    }
    return {track, row, listeningContext: resolvedContext, contextDegraded};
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
        // Relocation verifies the target track's identity/content proof; drop any
        // unverified v2 work context and preserve the verified resume position as v1.
        const {listeningContext: _droppedCtx, ...savedBase} = saved;
        const row = {...savedBase, version: 1, ...hashes(track, segment), revision: revision + 1, trackId: track.id,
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
        const {track, row, listeningContext} = await resolve(library);
        const {revision, trackId, subsong, savedAt, reason} = row;
        return {revision, trackId, subsong, savedAt, reason, title: track.title || row.title, artist: track.artist || row.artist,
          album: track.album || row.album, coverUrl: track.coverUrl || null, coverThumbnailUrl: track.coverThumbnailUrl || null,
          position: row.positionMs / 1000, duration: row.durationMs / 1000,
          ...(listeningContext ? {
            listeningContext: {
              kind: listeningContext.kind,
              work: listeningContext.work,
              workComposer: listeningContext.workComposer ?? null,
              currentIndex: listeningContext.currentIndex,
              memberCount: listeningContext.members.length,
              remainingCount: Math.max(0, listeningContext.members.length - 1 - listeningContext.currentIndex),
              endMode: listeningContext.endMode
            }
          } : {})};
      } catch {return null;}
    }
  };
}

module.exports = {createResumeBookmark, bookmarkStart, validListeningContext, legacyRangeHash, MAX_CONTEXT_MEMBERS, MAX_CONTEXT_BYTES, MAX_BOOKMARK_BYTES};
