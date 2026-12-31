'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { createLibraryStorage, restoreImportSources } = require('./library-storage');
const {releaseTags, editionAssignments, workTags} = require('./edition');
const {changeOverride, createPager, fields, isAssetId, newAssetId, overrideSummary, restoreOverrides, revisionError} = require('./edition-overrides');
const {createContentReader, conflictError, label, proofError, sameProvenSelection, scopeError} = require('./library-relocate');
const {bookmarkStart} = require('./resume-bookmark');
const {readM3U8, writeM3U8, missingEntry} = require('./playlist-m3u8');
const pre = require('./pre-emphasis');
const {extractReplayGainTags, filterAlbumOnlyReplayGain, sanitizeStoredReplayGain} = require('./replaygain-tags');
const METADATA_VERSION = 4;
const LIBRARY_VERSION = 3;
const BOOKMARK_MIGRATION_LIMIT = 16;
const { imageExtension, stripCoverPictures } = require('./library-metadata');
const { createLocalCoverService, coverUrls, COVER_URL } = require('./local-covers');
const { createCueReader, validateCueItems } = require('./cue-import');
const { createMediaFileReader, isWithin } = require('./media-file-safety');
const { createGStreamerCueResolver, matchCueTrack, cueMetadata: nativeCueMetadata, validateCueAuthorization,
  describeEmbeddedFlac, embeddedFlacTrackNumber } = require('./gstreamer-cue');

const AUDIO_EXTENSIONS = new Set([
  '.flac', '.mp3', '.m4a', '.m4b', '.mp4', '.aac', '.wav', '.wave', '.aif',
  '.aiff', '.aifc', '.ogg', '.oga', '.opus', '.wv', '.dsf', '.dff', '.ape',
  '.mpc', '.mpp', '.mp+', '.wma', '.tak', '.tta', '.ac3', '.dts', '.caf',
  '.alac', '.cue', '.iso',
]);
const EXISTING_CONTEXT_AUDIO_EXTENSIONS = new Set([...AUDIO_EXTENSIONS].filter(extension => !['.cue', '.iso'].includes(extension)));
const EXISTING_CONTEXT_CONTAINERS = new Set(['.cue', '.iso', '.zip', '.7z', '.rar', '.tar', '.gz', '.gzip', '.bz2', '.xz', '.cab',
  '.m3u', '.m3u8', '.pls', '.xspf', '.asx', '.fpl', '.wpl']);
const TEXT_FIELDS = ['title', 'artist', 'album', 'albumArtist', 'genre', 'codec'];
const NUMBER_FIELDS = ['duration', 'trackNumber', 'discNumber', 'year', 'sampleRate', 'bitsPerSample', 'channels'];
const CUE_TAG_FIELDS = ['title', 'artist', 'album', 'albumArtist', 'duration', 'trackNumber', 'discNumber', 'year', 'genre'];
const CUE_RECORD_FIELDS = ['_cueVerified', '_cuePath', '_cueAuthorizationRoot', '_cueContentHash', '_cueSafetyHash',
  '_cueTrackCount', '_cueTrackNumber', '_cueOrder', '_cueValidationError', '_embeddedCueWitness', '_sampleRange', '_sourceTotalFrames'];
const CUE_PLAYBACK_FIELDS = ['path', 'subsong', 'source', 'sourceScope', 'valid', 'supported', 'assetId',
  '_fileValid', '_foobarSupported', '_sourceIdentity', '_physicalPath', ...CUE_RECORD_FIELDS];
const CUE_SNAPSHOT_FIELDS = ['_cueVerified', '_cuePath', '_cueAuthorizationRoot', '_cueContentHash', '_cueSafetyHash',
  '_cueTrackCount', '_cueTrackNumber', '_cueMetadata', '_embeddedCueWitness'];
let metadataModule;

function absolutePlaybackPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 32768 && !/[\u0000-\u001f\u007f]/u.test(value) && path.isAbsolute(value);
}

function localAbsolutePath(value) {
  return absolutePlaybackPath(value) &&
    (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/u.test(value));
}

function cuePlaybackPath(value) {
  return path.normalize(path.resolve(value));
}

function cuePlaybackWithin(root, target) {
  const base = cuePlaybackPath(root), absolute = cuePlaybackPath(target);
  // win32.relative() folds case internally. A CUE guard keeps exact normalized
  // names, including on case-sensitive NTFS directories and Unicode filenames.
  return absolute === base || absolute.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

function cuePlaybackFailure(reason, cause) {
  return Object.assign(new Error('CUE 播放信息需要重新核验，请刷新或重新导入所选曲目后重试。', cause ? {cause} : undefined),
    {code: 'STILL_CUE_PLAYBACK_REVALIDATION_REQUIRED', reason});
}

function cuePlaybackLocations(locations) {
  try {
    if (!Array.isArray(locations)) throw new TypeError();
    const length = Object.getOwnPropertyDescriptor(locations, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > 50000) throw new TypeError();
    const result = [];
    for (let index = 0; index < length; index++) {
      const entry = Object.getOwnPropertyDescriptor(locations, String(index));
      const item = entry && Object.hasOwn(entry, 'value') ? entry.value : null;
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError();
      const file = Object.getOwnPropertyDescriptor(item, 'path'), subsong = Object.getOwnPropertyDescriptor(item, 'subsong');
      if (!file || !Object.hasOwn(file, 'value') || !absolutePlaybackPath(file.value) || !subsong || !Object.hasOwn(subsong, 'value') ||
          !Number.isSafeInteger(subsong.value) || subsong.value < 0) throw new TypeError();
      result.push({path: file.value, subsong: subsong.value});
    }
    return result;
  } catch (cause) {
    throw Object.assign(new TypeError('Playback locations must be an array of at most 50000 absolute file paths with explicit non-negative safe-integer subsongs.', {cause}),
      {code: 'STILL_CUE_PLAYBACK_INVALID_LOCATIONS', reason: 'invalid-locations'});
  }
}

function sameCuePlaybackAssociation(before, after) {
  return Boolean(before && after && CUE_PLAYBACK_FIELDS.every(key => Object.hasOwn(before, key) === Object.hasOwn(after, key) && Object.is(before[key], after[key])) &&
    Object.hasOwn(before, '_cueMetadata') === Object.hasOwn(after, '_cueMetadata') && before._cueMetadata?.trackNumber === after._cueMetadata?.trackNumber &&
    before._foobarMetadata?.trackNumber === after._foobarMetadata?.trackNumber);
}

function cueAssociated(record) {
  // Ordinary foobar imports also carry a cleared _cueValidationError. That
  // empty marker alone is not evidence that their physical audio is a CUE.
  return record.source === 'cue' || path.extname(record.path).toLowerCase() === '.cue' ||
    (Object.hasOwn(record, '_cueValidationError') && record._cueValidationError !== '') ||
    CUE_SNAPSHOT_FIELDS.some(key => Object.hasOwn(record, key));
}

function existingContextScopeOption(options) {
  try {
    if (!options || typeof options !== 'object' || Array.isArray(options)) return {kind: 'invalid'};
    const field = Object.getOwnPropertyDescriptor(options, 'existingContextScope');
    if (!field) return {kind: 'absent'};
    return Object.hasOwn(field, 'value') ? {kind: 'value', scope: field.value} : {kind: 'invalid'};
  } catch {return {kind: 'invalid'};}
}

function ordinaryExistingContext(location) {
  const file = location.path;
  if (!EXISTING_CONTEXT_AUDIO_EXTENSIONS.has(path.extname(file).toLowerCase()) || /[|<>?*]/u.test(file) || /[a-z][a-z0-9+.-]*:\/\//iu.test(file) ||
      file.replace(/^[A-Za-z]:/u, '').includes(':')) return false;
  return !file.split(/[\\/]/u).some(segment => EXISTING_CONTEXT_CONTAINERS.has(path.extname(segment).toLowerCase()));
}

function canonicalPath(filePath) {
  const absolute = path.normalize(path.resolve(filePath));
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function audioFileIdentity(stat) {
  const fields = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
  if (!fields.every(value => typeof value === 'bigint') || stat.ino === 0n) return '';
  return fields.join(':');
}

function normalizeSubsong(value) {
  if (value === undefined) return 0;
  return value !== null && value !== '' && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}

function trackId(filePath, subsong = 0) {
  return `track_${crypto.createHash('sha256').update(`${canonicalPath(filePath)}\0${normalizeSubsong(subsong)}`).digest('hex').slice(0, 32)}`;
}

function embeddedFlacExclusion(file, number) {
  return `embedded_cue_${trackId(file, number)}`;
}

function emptyTrack(filePath, subsong = 0) {
  const resolved = path.resolve(filePath);
  return {
    id: trackId(resolved, subsong), path: resolved, subsong: normalizeSubsong(subsong),
    musicbrainzReleaseId: '', recordLabel: '', catalogNumber: '', releaseCountry: '', coverWidth: null, coverHeight: null,
    title: path.basename(resolved, path.extname(resolved)), artist: '', album: '', albumArtist: '',
    duration: null, trackNumber: null, discNumber: null, year: null, genre: '', codec: '',
    sampleRate: null, bitsPerSample: null, channels: null, coverUrl: '', coverThumbnailUrl: '', coverLargeUrl: '', coverSource: '', valid: false,
    supported: true, playbackUnsupportedReason: '', error: '', metadataError: '', metadataSource: 'filename', ...workTags(),
  };
}

function cleanMetadata(value = {}) {
  const result = {};
  for (const key of TEXT_FIELDS) {
    if (Array.isArray(value[key])) result[key] = value[key].map(String).join(', ');
    else if (typeof value[key] === 'string' && value[key].trim()) result[key] = value[key].trim();
  }
  for (const key of NUMBER_FIELDS) {
    if (value[key] !== null && value[key] !== undefined && value[key] !== '' && Number.isFinite(Number(value[key])) && Number(value[key]) >= 0) result[key] = Number(value[key]);
  }
  return result;
}

function projectTrack(record, overrides) {
  const result = { ...record, editionDisplay: record.editionDisplay ? {...record.editionDisplay} : null };
  for (const key of Object.keys(result)) if (key.startsWith('_')) delete result[key];
  if ((typeof record._cuePath === 'string' && record._cuePath) || record._embeddedCueWitness) result.cueTrack = true;
  if (pre.enabled()) result.preEmphasis = pre.projectPreEmphasis(record, overrides.get(record.assetId));
  return result;
}

function trackItem(trackId) {return {kind: 'track', trackId};}

function publicPlaylist({ _importedTrackIds, _items, _m3u8, ...playlist }) {
  const items = _items.map(item => item.kind === 'track' ? trackItem(item.trackId) : {kind: 'missing', original: item.original});
  return { ...playlist, items, trackIds: [...playlist.trackIds] };
}

function playableIds(items, records) {
  return items.filter(item => {
    const record = item.kind === 'track' && records.get(item.trackId);
    return record?.valid && record.supported;
  }).map(item => item.trackId);
}

function reconnect(item, records) {
  if (item.kind !== 'missing') return item;
  const id = trackId(item._file, item._subsong), record = records.get(id);
  return record?.valid && record.supported && (!item._assetId || item._assetId === record.assetId) &&
    record.subsong === item._subsong && canonicalPath(record.path) === canonicalPath(item._file) ? trackItem(id) : item;
}

function selectedAudioPaths(filePaths) {
  const paths = new Map();
  for (const file of filePaths) {
    if (typeof file !== 'string' || !file.trim()) continue;
    const resolved = path.resolve(file), key = canonicalPath(resolved);
    if (AUDIO_EXTENSIONS.has(path.extname(resolved).toLowerCase()) && !paths.has(key)) paths.set(key, resolved);
  }
  return [...paths.values()];
}

function uniqueIds(ids, records) {
  return [...new Set(orderedIds(ids, records))];
}

function orderedIds(ids, records) {
  if (!Array.isArray(ids)) throw new TypeError('trackIds must be an array.');
  return ids.filter(id => typeof id === 'string' && records.has(id));
}

function createLibraryService({ dataDir, analysisStore, persistUIState = true, onUpdate, onDelta, returnDeltas = false, shell, supportsSubsongs = true, fileSystem = fs, metadataParser, backupLimit = 5, coverTransform, cueInspector, verifyExistingContextScope, gstreamerCue = false,
  resumeBookmark, onBookmarkMigrated, onAvailability, beforePublish, backgroundProofs = false } = {}) {
  if (!dataDir) throw new TypeError('A library dataDir is required.');
  const storage = createLibraryStorage({ dataDir, fileSystem, backupLimit });
  const { coversDir } = storage;
  const localCovers = createLocalCoverService({storage, fileSystem, coverTransform});
  const inspectCue = createCueReader({fileSystem});
  const mediaReader = createMediaFileReader({fileSystem});
  const contentReader = createContentReader(fileSystem);
  const editionPage = createPager();
  const nativeCue = gstreamerCue && createGStreamerCueResolver({fileSystem, inspectCue, audioExtensions: EXISTING_CONTEXT_AUDIO_EXTENSIONS});
  const cueOperations = new Map();
  let records = new Map();
  let playlists = [];
  let folders = [];
  let excludedTrackIds = new Set();
  let importedPlaylistIds = new Set(), importSources = new Map();
  let editionOverrides = [], bookmarkMigrations = [], publishedOverrideSummary = [];
  let publishedMigrations = [];
  let preEmphasisOverrides = new Map(), publishedPreOverrides = preEmphasisOverrides;
  const publicTrack = row => projectTrack(row, publishedPreOverrides);
  let initialization;
  let initializationAvailable = false;
  let futureVersionDetected = false;
  let pending = Promise.resolve();
  let closed = false;
  let revision = 0;
  const eventStream = crypto.randomUUID();
  let eventSequence = 0;
  let status = { status: 'ready', readOnly: false, recovered: false, backupPath: '', message: '' };
  let publishedRecords = new Map();
  let publishedPlaylists = [];
  let publishedFolders = [];
  let publishedRoots = [];
  const rootRefs = new Map();
  const attemptedProofs = new WeakSet();
  const proofQueue = new Map(), cueProofQueue = new Map();
  const lifetime = new AbortController();
  let proofTask, proofController, bookmarkTask;
  let publishedSnapshot, snapshotPreEnabled;
  let cuePlaybackRecordTokens = new Map();
  let cuePlaybackPublication = {};
  let transaction;
  const parseCache = new Map();
  const coverWitnesses = new WeakMap();
  const publishedCoverUrls = new Set();
  let coverReferences = new Map();

  function list() {
    if (snapshotPreEnabled !== pre.enabled()) {
      snapshotPreEnabled = pre.enabled();
      publishedSnapshot = undefined;
    }
    publishedSnapshot ||= { tracks: [...publishedRecords.values()].map(publicTrack), playlists: publishedPlaylists.map(publicPlaylist), folders: [...publishedFolders], roots: publishedRoots.map(({rootRef, label}) => ({rootRef, label})) };
    return { ...structuredClone(publishedSnapshot), ...getSnapshotState() };
  }

  function getStatus() { return structuredClone(status); }

  function getSnapshotState() {
    return { revision, status: getStatus(), eventCursors: { library: { streamId: eventStream, sequence: eventSequence } } };
  }

  async function notifyAvailability() {
    // A shutdown failure must not hide the storage error that made us read-only.
    try {await onAvailability?.(getStatus());}
    catch (error) {status.suspensionError = error?.code || 'ERR_LIBRARY_SUSPENSION';}
  }

  function readOnly(error, backupPath = '') {
    status = { status: 'read-only', readOnly: true, recovered: false, backupPath, message: `The music library is read-only: ${error.message}`, error: { code: error.code || 'ERR_LIBRARY_STORAGE', message: error.message } };
    proofController?.abort();
    cueProofQueue.clear();
    proofQueue.clear();
    return notifyAvailability();
  }

  function publish(changes) {
    let playbackChanged = folders !== publishedFolders;
    if (changes) {
      for (const id of changes.recordUndo.keys()) {
        const before = publishedRecords.get(id), after = records.get(id);
        if (!after) {if (cuePlaybackRecordTokens.delete(id)) playbackChanged = true;}
        else if (!cuePlaybackRecordTokens.has(id) || !sameCuePlaybackAssociation(before, after)) {cuePlaybackRecordTokens.set(id, {}); playbackChanged = true;}
      }
    } else {
      const tokens = new Map();
      for (const [id, record] of records) {
        const previous = cuePlaybackRecordTokens.get(id);
        const token = previous && sameCuePlaybackAssociation(publishedRecords.get(id), record) ? previous : {};
        if (token !== previous) playbackChanged = true;
        tokens.set(id, token);
      }
      if (tokens.size !== cuePlaybackRecordTokens.size) playbackChanged = true;
      cuePlaybackRecordTokens = tokens;
    }
    if (playbackChanged) cuePlaybackPublication = {};
    if (changes) {
      for (const id of changes.recordUndo.keys()) {
        const beforeCovers = new Set(coverUrls(publishedRecords.get(id))), afterCovers = new Set(coverUrls(records.get(id)));
        for (const url of beforeCovers) if (!afterCovers.has(url)) changeCoverReference(url, -1);
        for (const url of afterCovers) if (!beforeCovers.has(url)) changeCoverReference(url, 1);
        if (records.has(id)) { publishedRecords.set(id, records.get(id)); for (const url of afterCovers) publishedCoverUrls.add(url); }
        else publishedRecords.delete(id);
      }
    } else {
      publishedRecords = new Map(records);
      coverReferences = new Map();
      for (const record of records.values()) for (const url of coverUrls(record)) { publishedCoverUrls.add(url); changeCoverReference(url, 1); }
    }
    publishedPlaylists = playlists;
    publishedFolders = folders;
    publishedRoots = folders.map(folder => {
      if (!rootRefs.has(folder)) rootRefs.set(folder, `root1_${crypto.randomUUID()}`);
      return {path: folder, rootRef: rootRefs.get(folder), label: label(folder)};
    });
    for (const folder of rootRefs.keys()) if (!folders.includes(folder)) rootRefs.delete(folder);
    publishedOverrideSummary = overrideSummary(editionOverrides, publishedRecords.values());
    publishedPreOverrides = preEmphasisOverrides;
    publishedMigrations = bookmarkMigrations;
    publishedSnapshot = undefined;
    if (persistUIState && !status.readOnly && (!changes || changes.recordUndo.size || editionOverrides !== changes.editionOverrides)) {
      analysisStore?.project(publishedRecords, changes, revision, publishedPreOverrides);
    }
    queueProofs(changes);
  }

  function changeCoverReference(url, amount) {
    if (!url) return;
    const count = (coverReferences.get(url) || 0) + amount;
    if (count > 0) coverReferences.set(url, count); else coverReferences.delete(url);
  }

  function setRecord(record) {
    const previous = records.get(record.id);
    if (!isAssetId(record.assetId)) {
      const same = previous?._sourceIdentity && previous._sourceIdentity === record._sourceIdentity &&
        previous._cueContentHash === record._cueContentHash && isDeepStrictEqual(previous._analysisRange, record._analysisRange) &&
        (!record._cuePath || !record._analysisRange || sameCueSelection(previous, record));
      record = {...record, assetId: same ? previous.assetId : newAssetId()};
      if (same && previous._contentProof) record._contentProof = previous._contentProof;
      if (same && previous._legacyAsset) record._legacyAsset = true;
    }
    // Skipped and interrupted cross-checks use the existing backfill queue.
    if (record._preEvidence?.unverified && record._metadataVersion !== 3) {
      record = {...record, _metadataVersion: 3};
    }
    if (previous?._preStale && record._preStale === undefined) record = {...record, _preStale: true};
    if (previous && previous.assetId !== record.assetId) {
      if (preEmphasisOverrides.has(previous.assetId)) record = {...record, _preStale: true};
      transaction.replacedAssets ||= new Map();
      transaction.replacedAssets.set(record.id, previous);
    }
    if (!transaction.recordUndo.has(record.id)) transaction.recordUndo.set(record.id, records.get(record.id));
    if (!records.has(record.id)) transaction.orderChanged = true;
    records.set(record.id, record);
  }

  function deleteRecord(id) {
    if (!records.has(id)) return;
    if (!transaction.recordUndo.has(id)) transaction.recordUndo.set(id, records.get(id));
    transaction.orderChanged = true;
    records.delete(id);
  }

  function setMembership(set, id, present) {
    if (set.has(id) === present) return;
    transaction.setUndo.push({ set, id, present: !present });
    if (present) set.add(id); else set.delete(id);
  }

  function writablePlaylists() {
    if (playlists === transaction.playlists) playlists = [...playlists];
    return playlists;
  }

  function makeDelta(changes, baseRevision) {
    const delta = { kind: 'library-delta', baseRevision, revision, tracks: [], removedTrackIds: [], status: getStatus() };
    for (const id of changes.recordUndo.keys()) {
      const record = records.get(id);
      if (record) delta.tracks.push(publicTrack(record)); else delta.removedTrackIds.push(id);
    }
    if (changes.orderChanged) delta.trackIds = [...records.keys()];
    if (playlists !== changes.playlists) delta.playlists = playlists.map(publicPlaylist);
    if (folders !== changes.folders) {
      delta.folders = [...folders];
      delta.roots = publishedRoots.map(({rootRef, label}) => ({rootRef, label}));
    }
    return delta;
  }

  function notify(delta, { result = true } = {}) {
    delta.eventId = `library:${eventStream}:${++eventSequence}`;
    // A delta-only runtime never allocates or clones a complete track snapshot.
    if (typeof onDelta === 'function') { try { Promise.resolve(onDelta(structuredClone(delta))).catch(() => {}); } catch (_) { /* Notifications cannot undo saved edits. */ } }
    let snapshot;
    if ((result && !returnDeltas) || typeof onUpdate === 'function') snapshot = list();
    if (typeof onUpdate === 'function') { try { Promise.resolve(onUpdate(structuredClone(snapshot))).catch(() => {}); } catch (_) { /* Notifications cannot undo saved edits. */ } }
    return returnDeltas ? delta : snapshot;
  }

  function notifyStatus() {
    notify({ kind: 'library-delta', baseRevision: revision, revision, tracks: [], removedTrackIds: [], status: getStatus() }, { result: false });
  }

  function futureVersionError() {
    return Object.assign(new Error('This library was written by a newer version.'), {code: 'ERR_LIBRARY_VERSION'});
  }

  function parseDatabase(bytes, allowCorrupt) {
    let stored;
    try {stored = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));}
    catch {
      if (allowCorrupt) return null;
      throw Object.assign(new Error('曲库文件无法解析，请检查原文件或从备份恢复。'), {code: 'ERR_LIBRARY_PARSE'});
    }
    // Lock before interpreting any fields whose shape may have changed.
    if ((Number.isInteger(stored?.version) && stored.version > LIBRARY_VERSION) ||
        (Number.isInteger(stored?.metadataVersion) && stored.metadataVersion > METADATA_VERSION)) futureVersionDetected = true;
    return stored;
  }

  function restoreStored(stored) {
    if (!stored || !Array.isArray(stored.tracks) || !Array.isArray(stored.playlists) || (stored.folders !== undefined && !Array.isArray(stored.folders))) throw new Error('The saved music library has an invalid structure.');
    if (stored.version !== undefined && (!Number.isSafeInteger(stored.version) || stored.version < 1)) {
      throw Object.assign(new Error('Invalid library version.'), {code: 'ERR_LIBRARY_VERSION'});
    }
    const legacy = (stored.version || 1) < LIBRARY_VERSION;
    const future = futureVersionDetected;
    const restoredOverrides = legacy || future ? [] : restoreOverrides(stored.editionOverrides || []);
    const restoredMigrations = legacy || future ? [] : (stored.bookmarkMigrations || []);
    if (!Array.isArray(restoredMigrations) || restoredMigrations.length > BOOKMARK_MIGRATION_LIMIT ||
        restoredMigrations.some(record => !record?.old || !record?.target || typeof record.id !== 'string')) throw proofError();
    for (const key of ['excludedTrackIds', 'importedPlaylistIds']) if (stored[key] !== undefined && (!Array.isArray(stored[key]) || stored[key].some(id => typeof id !== 'string'))) throw new Error(`The saved music library ${key} has an invalid structure.`);
    if (stored.revision !== undefined && (!Number.isSafeInteger(stored.revision) || stored.revision < 0)) throw new Error('The saved music library revision is invalid.');
    const restoredRecords = new Map();
    const aliases = new Map(), assets = new Set();
    let skipped = 0;
    for (const item of stored.tracks) {
      if (typeof item?.path !== 'string' || !path.isAbsolute(item.path) || item.path.includes('\0')) {skipped++; continue;}
      let base, restored;
      try {
        base = emptyTrack(item.path, item.subsong);
        restored = { ...base, ...cleanMetadata(item), valid: item.valid === true, _fileValid: item.valid === true };
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        skipped++; continue;
      }
      Object.assign(restored, releaseTags({common: item}));
      if (!legacy && !future && (!isAssetId(item.assetId) || assets.has(item.assetId))) {skipped++; continue;}
      restored.assetId = !legacy && isAssetId(item.assetId) && !assets.has(item.assetId) ? item.assetId : newAssetId();
      assets.add(restored.assetId);
      if (legacy || item._legacyAsset === true) restored._legacyAsset = true;
      if (!legacy && !future) {
        const associated = cueAssociated(item);
        const work = workTags(undefined, associated ? item._cueWork : item);
        Object.assign(restored, work);
        if (associated && work.work) restored._cueWork = work;
      }
      if (!legacy && !future && typeof item._physicalPath === 'string' && localAbsolutePath(item._physicalPath)) restored._physicalPath = item._physicalPath;
      const proof = item._contentProof;
      if (!legacy && !future && proof && /^[a-f0-9]{64}$/u.test(proof.sha256) && /^[a-f0-9]{64}$/u.test(proof.sample) &&
          Number.isSafeInteger(proof.size) && proof.size >= 0 && proof.witness === item._sourceIdentity) {
        restored._contentProof = {sha256: proof.sha256, sample: proof.sample, size: proof.size, witness: proof.witness};
      }
      if ([3, METADATA_VERSION].includes(item._metadataVersion)) restored._metadataVersion = item._metadataVersion;
      if (item._preEvidence) restored._preEvidence = pre.evidence(item._preEvidence);
      if (restored._preEvidence?.unverified) restored._metadataVersion = 3;
      if (item._preStale === true) restored._preStale = true;
      const storedRg = sanitizeStoredReplayGain(item.replayGain);
      if (storedRg) restored.replayGain = storedRg;
      if (item._rgSourceChecked === true) restored._rgSourceChecked = true;
      if (Number.isSafeInteger(item.pregapFrames) && item.pregapFrames > 0 && item.pregapFrames <= 450000) {
        restored.pregapFrames = item.pregapFrames;
      }
      if (restoredRecords.has(base.id) || (typeof item.id === 'string' && aliases.has(item.id))) {skipped++; continue;}
      if (typeof item.id === 'string') aliases.set(item.id, base.id);
      for (const key of ['error', 'metadataError', 'metadataSource', 'source', 'sourceScope', '_sourceSize', '_sourceMtime',
        '_foobarMetadata', '_foobarSupported', '_fileValid', '_cueMetadata', '_relocationUnresolved', ...CUE_RECORD_FIELDS]) if (item[key] !== undefined) restored[key] = item[key];
      if (typeof item._sourceIdentity === 'string' && /^-?\d{1,20}(?::-?\d{1,20}){4}$/u.test(item._sourceIdentity)) restored._sourceIdentity = item._sourceIdentity;
      for (const key of ['coverUrl', 'coverThumbnailUrl', 'coverLargeUrl', '_embeddedCoverUrl']) if (typeof item[key] === 'string' && COVER_URL.test(item[key])) restored[key] = item[key];
      if (restored.coverUrl && [item.coverWidth, item.coverHeight].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) {
        restored.coverWidth = item.coverWidth; restored.coverHeight = item.coverHeight;
      }
      const {startNs, stopNs} = item._analysisRange || {};
      if (Number.isSafeInteger(startNs) && startNs >= 0 && Number.isSafeInteger(stopNs) && (stopNs === -1 || stopNs > startNs)) restored._analysisRange = {startNs, stopNs};
      if (item._embeddedCoverUrl === '') restored._embeddedCoverUrl = '';
      if (['embedded', 'sidecar'].includes(item.coverSource)) restored.coverSource = item.coverSource;
      if (item._coverVariants && typeof item._coverVariants === 'object') {
        restored._coverVariants = {};
        for (const size of ['thumbnail', 'large']) {
          const value = item._coverVariants[size];
          if (typeof value?.url !== 'string' || !COVER_URL.test(value.url)) continue;
          if (value.key === undefined) restored._coverVariants[size] = {url: value.url};
          else if (typeof value.key === 'string' && /^[a-f0-9]{64}:\d+:\d+:\d+$/.test(value.key)) restored._coverVariants[size] = {key: value.key, url: value.url};
        }
      }
      applySupport(restored);
      restoredRecords.set(base.id, restored);
    }
    const restoredPre = pre.restoreOverrides(legacy || future ? [] : stored.preEmphasisOverrides);
    // A background proof obtained later cannot retroactively authenticate an
    // unproved confirmation. Retain only a prompt to reconfirm in that case.
    if (pre.enabled() && restoredPre.size) for (const row of restoredRecords.values()) {
      const saved = restoredPre.get(row.assetId);
      if (saved && pre.projectPreEmphasis(row, saved).overrideStale) {
        restoredPre.delete(row.assetId);
        row._preStale = true;
      }
    }
    for (const [id, fields] of editionAssignments(restoredRecords.values(), restoredOverrides)) Object.assign(restoredRecords.get(id), fields);
    const restoredPlaylists = [], playlistIds = new Set();
    for (const item of stored.playlists) {
      if (typeof item?.id !== 'string' || playlistIds.has(item.id) || typeof item.name !== 'string' || !Array.isArray(item.trackIds) || item.trackIds.some(id => typeof id !== 'string')) {skipped++; continue;}
      playlistIds.add(item.id);
      const items = [];
      if (item._items !== undefined && !Array.isArray(item._items)) {skipped++; continue;}
      for (const entry of item._items || item.trackIds.map(trackItem)) {
        if (entry?.kind === 'track' && typeof entry.trackId === 'string') {
          const id = aliases.get(entry.trackId) || entry.trackId;
          // Dangling legacy IDs have no trustworthy path. Keep the exact
          // occurrence, but never guess a replacement by filename or title.
          items.push(trackItem(id));
        } else if (entry?.kind === 'missing') {
          try {
            const missing = missingEntry(entry.original, entry._base, entry._subsong);
            if (isAssetId(entry._assetId)) missing._assetId = entry._assetId;
            items.push(reconnect(missing, restoredRecords));
          }
          catch {skipped++;}
        } else skipped++;
      }
      restoredPlaylists.push({
        id: item.id, name: item.name, _items: items, trackIds: playableIds(items, restoredRecords),
        ...(item._m3u8 === true ? {_m3u8: true} : {}),
        createdAt: item.createdAt || new Date().toISOString(), updatedAt: item.updatedAt || new Date().toISOString(),
        ...(Array.isArray(item._importedTrackIds) ? { _importedTrackIds: item._importedTrackIds.filter(id => typeof id === 'string').map(id => aliases.get(id) || id) } : {}),
        ...(item.source ? { source: item.source, sourcePlaylistId: item.sourcePlaylistId, sourceScope: item.sourceScope || 'existing-playlists' } : {}),
      });
    }
    const restoredFolders = (stored.folders || []).filter(item => typeof item === 'string' && path.isAbsolute(item) && !item.includes('\0'));
    skipped += (stored.folders?.length || 0) - restoredFolders.length;
    const sources = restoreImportSources(legacy || future ? undefined : stored.importSources, restoredPlaylists, canonicalPath);
    const mapped = new Set(sources.values());
    for (const folder of restoredFolders) {
      const key = canonicalPath(folder), id = importPlaylistId(['folder', key]);
      if (!sources.has(key) && !mapped.has(id) && restoredPlaylists.some(row => row.id === id && row._importedTrackIds)) sources.set(key, id);
    }
    return {
      records: restoredRecords, playlists: restoredPlaylists, skipped, importSources: sources,
      folders: [...new Map(restoredFolders.map(item => [canonicalPath(item), path.resolve(item)])).values()],
      excludedTrackIds: new Set(stored.excludedTrackIds || []),
      importedPlaylistIds: new Set(stored.importedPlaylistIds || restoredPlaylists.filter(item => item.source === 'foobar2000').map(item => item.id)),
      editionOverrides: restoredOverrides, bookmarkMigrations: restoredMigrations,
      preEmphasisOverrides: restoredPre,
    };
  }

  function startInitialization(options = {}) {
    if (initialization) return initialization;
    initialization = (async () => {
      let bytes, stored, restored, backupPath = '', maintenanceError = '';
      try {
        if (!persistUIState && options.reset === true) throw new Error('只读模式不能重置曲库。');
        bytes = persistUIState ? await storage.readDatabase() : await storage.readRegular(storage.databasePath, {missing: true});
        if (bytes !== null) {
          stored = parseDatabase(bytes, options.reset === true);
          if (options.reset !== true || futureVersionDetected) restored = restoreStored(stored);
        }
        if (options.reset === true && !futureVersionDetected) {
          if (bytes !== null) {
            backupPath = await storage.backup(bytes, 'reset');
            // A verified independent backup is enough to retire older copies;
            // repeated replacement failures must not accumulate unbounded files.
            await storage.pruneBackups(backupPath, bytes).catch(error => { maintenanceError = error.message; });
            await storage.verifyBackup(backupPath, bytes);
          }
          const recoveredRevision = Number.isSafeInteger(stored?.revision) && stored.revision >= 0 ? nextRevision(stored.revision) : 1;
          await storage.writeDatabase(emptyDatabase(recoveredRevision));
          revision = recoveredRevision;
          status = { status: 'recovered', readOnly: false, recovered: true, backupPath, message: 'The library was backed up and reset.' };
          await notifyAvailability();
          if (maintenanceError) status.maintenanceError = maintenanceError;
          stored = null;
        }
        if (persistUIState && !futureVersionDetected) await storage.assertDirectories(coversDir, { create: true });
      } catch (error) {
        records.clear(); playlists = []; folders = [];
        await readOnly(futureVersionDetected ? futureVersionError() : error, backupPath);
        if (maintenanceError) status.maintenanceError = maintenanceError;
        publish();
        return;
      }
      if (!stored) { publish(); initializationAvailable = true; return; }
      revision = Number.isSafeInteger(stored.revision) && stored.revision >= 0 ? stored.revision : 0;
      ({ records, playlists, folders, excludedTrackIds, importedPlaylistIds, importSources, editionOverrides, preEmphasisOverrides, bookmarkMigrations } = restored);
      if (futureVersionDetected) {
        await readOnly(futureVersionError());
      } else if (restored.skipped) {
        await readOnly(Object.assign(new Error('已跳过 ' + restored.skipped + ' 条异常记录，仅显示可读取的内容，未修改原文件。'), {code: 'ERR_LIBRARY_PARTIAL'}));
      } else if (persistUIState && stored.version !== LIBRARY_VERSION) {
        try {
          if (stored.version === 2) {
            await storage.assertDatabaseUnchanged();
            backupPath = await storage.backup(bytes, 'v2-backup');
            await storage.verifyBackup(backupPath, bytes);
          }
          await storage.writeDatabase(database(revision), {verify: true});
        } catch (error) {
          if (error.replacement) await storage.restoreReplacement(error.replacement, bytes).catch(() => {});
          await readOnly(error, backupPath);
        }
      }
      publish();
      initializationAvailable = true;
    })();
    return initialization;
  }

  async function initialize(options = {}) {
    if (initialization && options.reset === true) return reset();
    await startInitialization(options);
    return list();
  }

  async function ensureInitialized() {
    // Internal transactions await readiness without materializing a bootstrap
    // snapshot. Public initialize()/list() always return the current cursor.
    await startInitialization();
  }

  async function getCuePlaybackRequests(input, options = {}) {
    const locations = cuePlaybackLocations(input);
    const scopeOption = existingContextScopeOption(options);
    const open = () => {if (closed) throw cuePlaybackFailure('closed');};
    open();
    // Reading a playback guard never starts initialization/recovery or queues
    // behind a mutable import. Only an already-started initialization is awaited.
    if (!initialization) throw cuePlaybackFailure('not-initialized');
    try {await initialization;} catch (cause) {throw cuePlaybackFailure('not-initialized', cause);}
    open();
    if (!initializationAvailable) throw cuePlaybackFailure('not-initialized');
    const selected = new Map(), groups = new Map(), requiredRoots = new Set(), scopedLocations = new Map();
    const folderRoots = new Set(publishedFolders.map(cuePlaybackPath));
    const publishedCuePaths = () => {
      const paths = new Set();
      for (const record of publishedRecords.values()) if (cueAssociated(record)) paths.add(canonicalPath(record.path));
      return paths;
    };
    let associatedPaths, associatedPublication;
    const cuePaths = () => {
      if (!associatedPaths || associatedPublication !== cuePlaybackPublication) {associatedPaths = publishedCuePaths(); associatedPublication = cuePlaybackPublication;}
      return associatedPaths;
    };
    const verifyScopedLocation = location => {
      if (!ordinaryExistingContext(location) || cuePaths().has(canonicalPath(location.path))) throw cuePlaybackFailure('unknown-location');
      if (scopeOption.kind === 'absent') throw cuePlaybackFailure('unknown-location');
      if (scopeOption.kind !== 'value' || typeof verifyExistingContextScope !== 'function') throw cuePlaybackFailure('existing-context-scope-invalid');
      let verified;
      try {verified = verifyExistingContextScope(scopeOption.scope, location);} catch {throw cuePlaybackFailure('existing-context-scope-invalid');}
      if (verified !== true) {
        // Consume rejection only for a real Promise; do not assimilate/call an
        // arbitrary thenable. Async verifiers never grant a synchronous scope.
        if (verified && (typeof verified === 'object' || typeof verified === 'function')) {
          try {void Promise.prototype.then.call(verified, () => {}, () => {});} catch {}
        }
        throw cuePlaybackFailure('existing-context-scope-invalid');
      }
    };
    for (const location of locations) {
      const id = trackId(location.path, location.subsong), record = publishedRecords.get(id);
      if (!record || canonicalPath(record.path) !== canonicalPath(location.path) || record.subsong !== location.subsong) {
        const key = `${location.path}\0${location.subsong}`;
        if (!scopedLocations.has(key)) {
          const receipt = Object.freeze({...location});
          verifyScopedLocation(receipt); scopedLocations.set(key, receipt);
        }
        continue;
      }
      selected.set(id, cuePlaybackRecordTokens.get(id));
      if (!cueAssociated(record)) continue;
      if (location.path !== record.path || record.path !== cuePlaybackPath(record.path)) throw cuePlaybackFailure('unknown-location');
      if (record._cueVerified !== true || record.supported !== true || record._fileValid !== true ||
          (Object.hasOwn(record, '_cueValidationError') && record._cueValidationError !== '')) throw cuePlaybackFailure('unverified-cue');
      if (!localAbsolutePath(record.path) || !localAbsolutePath(record._cuePath) || record._cuePath !== cuePlaybackPath(record._cuePath) || path.extname(record._cuePath).toLowerCase() !== '.cue' ||
          (path.extname(record.path).toLowerCase() === '.cue' && record.path !== record._cuePath) ||
          typeof record._cueContentHash !== 'string' || !/^[a-f0-9]{64}$/u.test(record._cueContentHash) ||
          typeof record._cueSafetyHash !== 'string' || !/^[a-f0-9]{64}$/u.test(record._cueSafetyHash) ||
          !Number.isSafeInteger(record._cueTrackCount) || record._cueTrackCount < 1 || record._cueTrackCount > 99 ||
          !Object.hasOwn(record, '_cueAuthorizationRoot') || (record._cueAuthorizationRoot !== '' &&
            (!localAbsolutePath(record._cueAuthorizationRoot) || record._cueAuthorizationRoot !== cuePlaybackPath(record._cueAuthorizationRoot)))) throw cuePlaybackFailure('invalid-cue-snapshot');
      const cuePath = path.resolve(record._cuePath), root = record._cueAuthorizationRoot;
      if (root && (!folderRoots.has(cuePlaybackPath(root)) || !cuePlaybackWithin(root, cuePath))) throw cuePlaybackFailure('authorization-mismatch');
      if (root) requiredRoots.add(cuePlaybackPath(root));
      const key = cuePlaybackPath(cuePath), previous = groups.get(key);
      const snapshot = {path: cuePath, authorizationRoot: root, contentHash: record._cueContentHash, safetyHash: record._cueSafetyHash, trackCount: record._cueTrackCount};
      if (previous && (previous.snapshot.authorizationRoot !== root ||
          previous.snapshot.contentHash !== snapshot.contentHash || previous.snapshot.safetyHash !== snapshot.safetyHash || previous.snapshot.trackCount !== snapshot.trackCount)) throw cuePlaybackFailure('invalid-cue-snapshot');
      if (!previous) groups.set(key, {snapshot, selectedPaths: new Set([cuePlaybackPath(location.path)])});
      else previous.selectedPaths.add(cuePlaybackPath(location.path));
    }
    let checkedPublication = cuePlaybackPublication;
    const check = () => {
      open();
      for (const location of scopedLocations.values()) verifyScopedLocation(location);
      if (checkedPublication === cuePlaybackPublication) return;
      for (const [id, token] of selected) if (!token || cuePlaybackRecordTokens.get(id) !== token) throw cuePlaybackFailure('record-changed');
      const currentRoots = new Set(publishedFolders.map(cuePlaybackPath));
      for (const root of requiredRoots) if (!currentRoots.has(root)) throw cuePlaybackFailure('authorization-mismatch');
      checkedPublication = cuePlaybackPublication;
    };
    const inspectPlaybackCue = createCueReader({fileSystem});
    for (const group of groups.values()) {
      let prepared;
      try {prepared = await inspectPlaybackCue(group.snapshot.path, {authorizationRoot: group.snapshot.authorizationRoot || undefined});}
      catch (cause) {check(); throw cuePlaybackFailure('cue-files-unavailable', cause);}
      check();
      const request = prepared.request, snapshot = group.snapshot;
      const effectiveRoot = snapshot.authorizationRoot || path.dirname(snapshot.path);
      if (cuePlaybackPath(request.path) !== cuePlaybackPath(snapshot.path) || cuePlaybackPath(request.authorizationRoot) !== cuePlaybackPath(effectiveRoot) ||
          !cuePlaybackWithin(effectiveRoot, request.path) || request.references.some(file => !cuePlaybackWithin(effectiveRoot, file) ||
            (!snapshot.authorizationRoot && cuePlaybackPath(path.dirname(file)) !== cuePlaybackPath(path.dirname(snapshot.path))))) throw cuePlaybackFailure('authorization-mismatch');
      if (request.contentHash !== snapshot.contentHash) throw cuePlaybackFailure('cue-content-changed');
      if (prepared.safetyHash !== snapshot.safetyHash) throw cuePlaybackFailure('cue-references-changed');
      if (request.trackCount !== snapshot.trackCount) throw cuePlaybackFailure('cue-track-count-changed');
      const allowed = new Set([request.path, ...request.references].map(cuePlaybackPath));
      for (const file of group.selectedPaths) if (!allowed.has(file)) throw cuePlaybackFailure('selection-not-in-cue');
      group.prepared = prepared;
    }
    for (const group of groups.values()) {
      try {await group.prepared.recheck();}
      catch (cause) {check(); throw cuePlaybackFailure('cue-files-unavailable', cause);}
      check();
    }
    check();
    return [...groups.values()].map(group => structuredClone(group.prepared.request));
  }

  async function resolveGStreamerLocation(input) {
    if (!nativeCue) throw cuePlaybackFailure('native-cue-disabled');
    const [location] = cuePlaybackLocations([input]);
    if (closed || !initialization) throw cuePlaybackFailure(closed ? 'closed' : 'not-initialized');
    try {await initialization;} catch (cause) {throw cuePlaybackFailure('not-initialized', cause);}
    if (closed || !initializationAvailable) throw cuePlaybackFailure(closed ? 'closed' : 'not-initialized');
    const id = trackId(location.path, location.subsong);
    const record = publishedRecords.get(id), token = cuePlaybackRecordTokens.get(id);
    if (!record || !token || record.subsong !== location.subsong || canonicalPath(record.path) !== canonicalPath(location.path)) {
      throw cuePlaybackFailure('unknown-location');
    }
    if (input.assetId !== undefined && record.assetId !== input.assetId) throw cuePlaybackFailure('source-changed');
    const result = await nativeCue.resolve(location, {record, folders: publishedFolders});
    if (closed) throw cuePlaybackFailure('closed');
    if (cuePlaybackRecordTokens.get(id) !== token) throw cuePlaybackFailure('record-changed');
    if (record._sourceIdentity && (record._physicalPath === result.path || !cueAssociated(record)) &&
        result.witness !== record._sourceIdentity) throw cuePlaybackFailure('source-changed');
    if (record?._cueAuthorizationRoot && !publishedFolders.some(folder => canonicalPath(folder) === canonicalPath(record._cueAuthorizationRoot))) {
      throw cuePlaybackFailure('authorization-mismatch');
    }
    return result;
  }

  async function resolveGStreamerCueBatch(input) {
    if (!nativeCue || closed || !initialization) return [];
    const locations = cuePlaybackLocations(input);
    const cuePath = locations[0]?.path;
    if (!cuePath || path.extname(cuePath).toLowerCase() !== '.cue' || locations.length > 98) return [];
    await initialization;
    if (closed || !initializationAvailable) return [];

    const candidates = [];
    for (const location of locations) {
      const id = trackId(location.path, location.subsong);
      const record = publishedRecords.get(id), token = cuePlaybackRecordTokens.get(id);
      if (location.path !== cuePath || record?.path !== cuePath || record.subsong !== location.subsong ||
          record._cuePath !== cuePath || !token || record._cueVerified !== true || record._embeddedCueWitness ||
          record._fileValid !== true || record.supported !== true || record._cueValidationError) break;
      candidates.push({id, record, token});
    }
    if (!candidates.length) return [];
    const segments = await nativeCue.resolveExternalBatch(cuePath, candidates.map(({record}) => record), publishedFolders);
    if (closed) return [];
    const stale = candidates.findIndex(({id, token, record}) => cuePlaybackRecordTokens.get(id) !== token ||
      (record._cueAuthorizationRoot && !publishedFolders.some(folder => canonicalPath(folder) === canonicalPath(record._cueAuthorizationRoot))));
    return stale < 0 ? segments : segments.slice(0, stale);
  }

  function applySupport(record) {
    const extension = path.extname(record.path).toLowerCase();
    const container = extension === '.iso' || extension === '.cue';
    const ordinary = !container && record.subsong === 0 && (!nativeCue || !cueAssociated(record));
    const availableSubsong = supportsSubsongs && (nativeCue ? extension !== '.iso' &&
      (record._cueVerified === true || (extension === '.flac' && record._embeddedCueWitness && record.subsong > 0) ||
        (record.source === 'foobar2000' && (record.subsong > 0 || Boolean(record._cuePath))) ||
        (extension !== '.cue' && record.source === 'cue' && Boolean(record._cuePath))) :
      record.source === 'foobar2000' || record._cueVerified === true);
    const supportedIdentity = record._foobarSupported !== false || Boolean(nativeCue && record._cueVerified === true);
    record.supported = !record._cueValidationError && record.subsong !== null && supportedIdentity && (ordinary || availableSubsong);
    record.playbackUnsupportedReason = record.supported ? '' : record._foobarSupported === false || record.subsong === null
      ? 'foobar2000 did not expose a valid exact subsong identifier for this entry.'
      : record._cueValidationError || (nativeCue ? 'This track has no exact CUE selection supported by GStreamer.' :
        'Import this container or subsong from an existing foobar2000 playlist so its exact track selection can be verified.');
    record.valid = record._fileValid === true;
    return record;
  }

  function emptyDatabase(revision) {
    return {version: LIBRARY_VERSION, metadataVersion: METADATA_VERSION, preEmphasisOverrides: [], tracks: [], playlists: [], folders: [], excludedTrackIds: [], importedPlaylistIds: [],
      importSources: {}, editionOverrides: [], bookmarkMigrations: [], revision};
  }

  function database(revision) {
    return {version: LIBRARY_VERSION, metadataVersion: METADATA_VERSION, preEmphasisOverrides: [...preEmphasisOverrides.values()],
      tracks: [...records.values()], playlists, folders, excludedTrackIds: [...excludedTrackIds],
      importedPlaylistIds: [...importedPlaylistIds], importSources: Object.fromEntries(importSources), editionOverrides, bookmarkMigrations, revision};
  }

  function nextRevision(value) {
    if (!Number.isSafeInteger(value + 1)) throw new Error('The music library revision has reached its supported limit.');
    return value + 1;
  }

  function reset() {
    if (!persistUIState) return Promise.reject(new Error('只读模式不能重置曲库。'));
    if (closed) return Promise.reject(new Error('The music library has been closed.'));
    const task = pending.then(async () => {
      await ensureInitialized();
      if (futureVersionDetected) throw futureVersionError();
      if (status.error?.code === 'ERR_LIBRARY_VERSION') throw Object.assign(new Error(status.message), {code: 'ERR_LIBRARY_VERSION'});
      const baseRevision = revision;
      const removedTrackIds = [...records.keys()];
      let backupPath = '', maintenanceError = '';
      try {
        const bytes = await storage.readDatabase();
        if (bytes !== null) {
          parseDatabase(bytes, true);
          if (futureVersionDetected) throw futureVersionError();
          backupPath = await storage.backup(bytes, 'reset');
          await storage.pruneBackups(backupPath, bytes).catch(error => { maintenanceError = error.message; });
          await storage.verifyBackup(backupPath, bytes);
        }
        await storage.writeDatabase(emptyDatabase(nextRevision(revision)));
        records = new Map(); playlists = []; folders = []; excludedTrackIds = new Set(); importedPlaylistIds = new Set();
        editionOverrides = []; preEmphasisOverrides = new Map(); bookmarkMigrations = []; importSources = new Map();
        revision++;
        status = { status: 'recovered', readOnly: false, recovered: true, backupPath, message: 'The library was backed up and reset.' };
        await notifyAvailability();
        initializationAvailable = true;
        if (maintenanceError) status.maintenanceError = maintenanceError;
        publish();
        return notify({ kind: 'library-delta', baseRevision, revision, tracks: [], removedTrackIds, trackIds: [], playlists: [], folders: [], roots: [], status: getStatus() });
      } catch (error) {
        await readOnly(error, backupPath);
        if (maintenanceError) status.maintenanceError = maintenanceError;
        publish();
        notifyStatus();
        throw error;
      }
    });
    pending = task.catch(() => {});
    return task;
  }

  function retirePreOverride(row) {
    if (!preEmphasisOverrides.has(row.assetId)) return row;
    if (preEmphasisOverrides === transaction.preEmphasisOverrides) preEmphasisOverrides = new Map(preEmphasisOverrides);
    preEmphasisOverrides.delete(row.assetId);
    return {...row, _preStale: true};
  }

  // Retire invalid bindings in the same commit as the scan. A later scan must
  // not silently resurrect a confirmation after a transient conflict.
  function reconcilePreOverrides(changes) {
    if (!pre.enabled() || !preEmphasisOverrides.size) return;
    const removed = new Set();
    for (const [id, before] of changes.recordUndo) {
      const row = records.get(id);
      if (before && before.assetId !== row?.assetId) removed.add(before.assetId);
      if (!row) continue;
      const saved = preEmphasisOverrides.get(row.assetId);
      if (saved && pre.projectPreEmphasis(row, saved).overrideStale) setRecord(retirePreOverride(row));
    }
    if (removed.size) {
      for (const row of records.values()) removed.delete(row.assetId);
      for (const assetId of removed) {
        if (preEmphasisOverrides === changes.preEmphasisOverrides) preEmphasisOverrides = new Map(preEmphasisOverrides);
        preEmphasisOverrides.delete(assetId);
      }
    }
  }

  function mutate(operation, {skipUnchanged = false, alwaysDelta = false, privateUpdate = false, beforeReplace, check} = {}) {
    if (!persistUIState) return Promise.reject(new Error('只读模式不能修改曲库。'));
    if (closed) return Promise.reject(new Error('The music library has been closed.'));
    const task = pending.then(async () => {
      await ensureInitialized();
      if (closed || status.readOnly) throw new Error(status.message || 'The library is closed.');
      // Records and playlists are copied only when affected; published references
      // remain immutable until the atomic file replacement succeeds.
      const changes = { recordUndo: new Map(), playlists, folders, importSources, editionOverrides, preEmphasisOverrides, bookmarkMigrations,
        setUndo: [], writablePlaylistIds: new Set(), orderChanged: false };
      transaction = changes;
      let saving = false, importSelection;
      try {
        importSelection = await operation();
        reconcilePreOverrides(changes);
        const overridesChanged = editionOverrides !== changes.editionOverrides;
        if (skipUnchanged && !changes.recordUndo.size && playlists === changes.playlists && folders === changes.folders &&
            !changes.setUndo.length && !overridesChanged && importSources === changes.importSources && bookmarkMigrations === changes.bookmarkMigrations) {
          return alwaysDelta || returnDeltas ? {...makeDelta(changes, revision), unchanged: true} : list();
        }
        // A new conflicting tag can also change previously published peers.
        if (!privateUpdate && (changes.recordUndo.size || overridesChanged)) {
          if (changes.recordUndo.size) reconcilePlaylists(changes);
          for (const [id, fields] of editionAssignments(records.values(), editionOverrides)) {
            const record = records.get(id);
            if (Object.keys(fields).some(key => !isDeepStrictEqual(record[key], fields[key]))) setRecord({...record, ...fields});
          }
          if (overridesChanged) {
            const affected = new Set([...changes.editionOverrides, ...editionOverrides].flatMap(group => group.assetIds));
            for (const record of records.values()) if (affected.has(record.assetId)) setRecord(record);
          }
        }
        saving = true;
        await storage.writeDatabase(database(privateUpdate ? revision : nextRevision(revision)), {beforeReplace, check});
      } catch (error) {
        for (const [id, previous] of changes.recordUndo) { if (previous === undefined) records.delete(id); else records.set(id, previous); }
        // Restoring deleted entries also restores their exact original order.
        if (changes.orderChanged) records = new Map(publishedRecords);
        playlists = changes.playlists;
        importSources = changes.importSources;
        folders = changes.folders;
        editionOverrides = changes.editionOverrides;
        preEmphasisOverrides = changes.preEmphasisOverrides;
        bookmarkMigrations = changes.bookmarkMigrations;
        for (const item of changes.setUndo.reverse()) { if (item.present) item.set.add(item.id); else item.set.delete(item.id); }
        if (saving && !['ERR_STILL_REVISION', 'ERR_RELOCATE_BUSY', 'ERR_RELOCATE_PROOF', 'ERR_PRE_CONFLICT'].includes(error.code)) {
          await readOnly(error, status.backupPath); notifyStatus();
        }
        throw error;
      } finally {
        transaction = undefined;
        parseCache.clear();
        cueOperations.clear();
        localCovers.clearScan();
      }
      if (privateUpdate) {
        for (const [id, before] of changes.recordUndo) {
          const after = records.get(id);
          if (!sameCuePlaybackAssociation(before, after)) {
            cuePlaybackRecordTokens.set(id, {});
            cuePlaybackPublication = {};
          }
          publishedRecords.set(id, after);
        }
        publishedMigrations = bookmarkMigrations;
        publishedPreOverrides = preEmphasisOverrides;
        scheduleProofs();
        return;
      }
      const baseRevision = revision;
      revision++;
      if (editionOverrides !== changes.editionOverrides) {
        try {
          beforePublish?.([...changes.recordUndo.keys()].map(id => records.get(id)).filter(Boolean).map(publicTrack));
        } catch { /* A publication observer cannot undo the commit. */ }
      }
      publish(changes);
      const delta = makeDelta(changes, baseRevision);
      const update = notify(delta);
      // Import selection details are for the caller only, after the same commit.
      return importSelection ? { ...(alwaysDelta ? delta : update), importSelection } : alwaysDelta ? delta : update;
    });
    pending = task.catch(() => {});
    return task;
  }

  async function saveCover(picture) {
    if (!picture || !picture.data || !picture.data.length) return '';
    return localCovers.save(picture.data);
  }

  function incompleteContainer(metadata) {
    // WaveParser can return normally at EOF, with only a quality warning or
    // the PCM header and no samples. Tag encoding warnings are not evidence.
    const {format, quality} = metadata;
    if (format?.container === 'WAVE' && format.codec === 'PCM' && !format.numberOfSamples) return true;
    return quality?.warnings?.some(({message}) =>
      /\b(?:size|length|offset) exceed(?:s|ing)? (?:the )?(?:file|stream|remaining)\b/iu.test(message) ||
      /\bunexpected end of (?:file|stream|data)\b/iu.test(message) ||
      /\b(?:truncated|incomplete)\b/iu.test(message) && /\b(?:chunk|audio|data|container|stream|file|frame|packet|header)\b/iu.test(message));
  }

  function parseTrackFile(file, identity, authenticated, staging) {
    const cacheKey = identity && `${authenticated ? 'cue' : 'file'}\0${file}\0${identity}`;
    const cache = staging || parseCache;
    let parsing = cacheKey && cache.get(cacheKey);
    if (parsing) return parsing;
    parsing = (async () => {
      const options = { duration: true, skipCovers: false, maxMemoryAllocation: 16 * 1024 * 1024 };
      let metadata, selectCover;
      if (authenticated && !metadataParser) ({metadata, selectCover} = await nativeCue.readAudioMetadata(file, options));
      else if (!metadataParser && nativeCue) {
        ({metadata, selectCover} = await nativeCue.readAudioMetadata(file, options));
      } else {
        if (!metadataParser) metadataModule ||= import('music-metadata').catch(error => {metadataModule = undefined; throw error;});
        const parser = metadataParser || await metadataModule;
        const parseFile = typeof parser === 'function' ? parser : parser.parseFile;
        selectCover = parser.selectCover;
        metadata = await parseFile(file, options);
      }
      if (staging && incompleteContainer(metadata)) throw new Error('Incomplete audio container.');
      const cover = typeof selectCover === 'function' ? selectCover(metadata.common?.picture) : metadata.common?.picture?.[0];
      try {
        if (identity && audioFileIdentity(await fileSystem.stat(file, {bigint: true})) !== identity) throw new Error('The audio file changed while its metadata was being read.');
        if (!staging) metadata.coverUrl = await saveCover(cover);
      } finally {stripCoverPictures(metadata);}
      return metadata;
    })();
    // A bounded cache shares container reads without retaining an entire large library's cover bytes.
    if (cacheKey) cache.set(cacheKey, parsing);
    if (cache.size > 16) cache.delete(cache.keys().next().value);
    return parsing;
  }

  async function readTrack(filePath, subsong = 0, foobarMetadata, force = false, cueMetadata, backingFile, staging) {
    const base = emptyTrack(filePath, subsong);
    const previous = staging ? undefined : records.get(base.id);
    const savedFoobarMetadata = previous?._foobarMetadata || (previous?.source === 'foobar2000' ? cleanMetadata(previous) : undefined);
    const sourceMetadata = foobarMetadata ? cleanMetadata(foobarMetadata) : savedFoobarMetadata || (cueMetadata ? cleanMetadata(cueMetadata) : previous?._cueMetadata);
    const sourceSupported = foobarMetadata ? foobarMetadata.supported !== false && normalizeSubsong(foobarMetadata.subsong) !== null : previous?._foobarSupported;
    const foobarSource = Boolean(foobarMetadata || savedFoobarMetadata);
    const sourceFields = sourceMetadata ? foobarSource
      ? {source: 'foobar2000', sourceScope: 'existing-playlists', metadataSource: 'foobar2000', _foobarMetadata: sourceMetadata, _foobarSupported: sourceSupported, ...(foobarMetadata ? {_cueValidationError: ''} : {})}
      : {source: 'cue', sourceScope: 'explicit-import', metadataSource: 'cue', _cueMetadata: sourceMetadata} : {};
    const localCueWork = cueMetadata ? workTags(undefined, cueMetadata) : previous?._cueWork;
    const cueFields = {};
    for (const key of CUE_RECORD_FIELDS) if (previous?.[key] !== undefined) cueFields[key] = previous[key];
    const metadataPath = backingFile || base.path;
    const unavailable = error => applySupport({ ...(previous || base), ...(sourceMetadata || {}), ...sourceFields,
      _fileValid: false, error: `File unavailable: ${error.message}` });
    let stat;
    // A link can still resolve to the exact file whose metadata was cached.
    try { ({stat} = await mediaReader.inspect(metadataPath)); }
    catch (error) { return unavailable(error); }
    if (!staging) transaction.refreshReads?.set(base.id, base.path);
    const identity = audioFileIdentity(stat);
    if (!force && identity && previous?._fileValid && previous._metadataVersion === METADATA_VERSION &&
        previous._sourceIdentity === identity && previous._rgSourceChecked === true) {
      const reused = {...previous};
      if (cueMetadata) {
        Object.assign(reused, localCueWork);
        if (localCueWork.work) reused._cueWork = localCueWork;
        else delete reused._cueWork;
      }
      if (foobarMetadata || cueMetadata) {
        Object.assign(reused, sourceFields);
        if (foobarMetadata && previous.source === 'foobar2000') {
          // Only source tags that actually changed may replace resolved tags.
          reused.metadataSource = previous.metadataSource;
          for (const [key, value] of Object.entries(sourceMetadata)) {
            if (Object.is(value, previous._foobarMetadata?.[key])) continue;
            reused[key] = value;
            reused.metadataSource = sourceFields.metadataSource;
          }
        } else {
          if (backingFile && !foobarSource) for (const key of CUE_TAG_FIELDS) reused[key] = base[key];
          Object.assign(reused, sourceMetadata);
        }
      }
      const embedded = previous._embeddedCoverUrl || (previous.coverSource !== 'sidecar' ? previous.coverUrl : '');
      return localCovers.decorate(applySupport(reused), embedded);
    }
    if (!identity || previous?._sourceIdentity !== identity) {
      delete cueFields._sourceTotalFrames;
    }
    let record = { ...base, ...cueFields, ...(sourceMetadata || {}), ...sourceFields, _metadataVersion: METADATA_VERSION };
    if (localCueWork?.work) Object.assign(record, localCueWork, {_cueWork: localCueWork});
    let embeddedUrl = '';
    try {
      const metadata = await parseTrackFile(metadataPath, identity, Boolean(backingFile), staging);
      const { common = {}, format = {} } = metadata;
      const extracted = cleanMetadata({
        title: common.title, artist: common.artist || common.artists, album: common.album,
        albumArtist: common.albumartist, duration: format.duration, trackNumber: common.track?.no,
        discNumber: common.disk?.no, year: common.year, genre: common.genre, codec: format.codec,
        sampleRate: format.sampleRate, bitsPerSample: format.bitsPerSample, channels: format.numberOfChannels,
      });
      // File/container metadata is not an individual subsong's title or duration.
      const extLower = path.extname(base.path).toLowerCase();
      const container = base.subsong > 0 || cueMetadata || previous?._cueVerified || ['.cue', '.iso'].includes(extLower);
      if (container) {
        for (const key of CUE_TAG_FIELDS) delete extracted[key];
      }
      const rawRg = extractReplayGainTags(metadata);
      const cueBacked = container && extLower !== '.iso' && !foobarSource && Boolean(backingFile || cueMetadata || previous?._cueVerified || extLower === '.cue');
      const replayGain = !container ? rawRg : (cueBacked ? filterAlbumOnlyReplayGain(rawRg) : null);
      const sourceTotalFrames = Number.isSafeInteger(format.numberOfSamples) && format.numberOfSamples > 0
        ? format.numberOfSamples : null;
      record = { ...record, ...extracted, ...releaseTags(metadata), ...(!container ? workTags(metadata.native) : {}),
        ...(replayGain ? {replayGain} : {}),
        ...(sourceTotalFrames ? {_sourceTotalFrames: sourceTotalFrames} : {}),
        _rgSourceChecked: true,
        _preEvidence: {tag: pre.extractPreEmphasisTag(metadata.native)},
        metadataSource: sourceMetadata && (base.subsong > 0 || cueMetadata) ? foobarSource ? 'foobar2000' : 'cue' : 'file',
        _fileValid: true, valid: true, error: '', metadataError: '' };
      if (!replayGain) delete record.replayGain;
      if (!sourceTotalFrames && (!identity || previous?._sourceIdentity !== identity)) delete record._sourceTotalFrames;
      if (identity) record._sourceIdentity = identity;
      embeddedUrl = metadata.coverUrl;
    } catch (error) {
      if (error.code === 'ERR_MEDIA_UNSAFE_PATH') return unavailable(error);
      let current;
      try { ({stat: current} = await mediaReader.inspect(metadataPath)); }
      catch (failure) { return unavailable(failure); }
      record._fileValid = true;
      record.error = `Metadata could not be read: ${error.message}`;
      record.metadataError = record.error;
      record.valid = true;
      // Cache parsing failures only for the same safe file.
      if (identity && audioFileIdentity(current) === identity) record._sourceIdentity = identity;
    }
    record._physicalPath = metadataPath;
    return applySupport(staging ? record : await localCovers.decorate(record, embeddedUrl));
  }

  async function discover(folderPath, { strict = true } = {}) {
    const root = path.resolve(folderPath);
    const found = [];
    const visited = new Set();
    async function walk(directory) {
      let real;
      try { real = await fileSystem.realpath(directory); } catch (error) { if (strict && directory === root) throw error; return; }
      const key = canonicalPath(real);
      if (visited.has(key)) return;
      visited.add(key);
      let entries;
      try { entries = await fileSystem.readdir(directory, { withFileTypes: true }); }
      catch (error) { if (strict && directory === root) throw error; return; }
      entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await walk(fullPath);
        else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) found.push(fullPath);
      }
    }
    await walk(root);
    return found;
  }

  function enqueueProof(row, file, witness, needsWork, patch, recheck) {
    if (!file || !witness) return;
    const key = `${file}\0${witness}`;
    if (!proofQueue.has(key)) proofQueue.set(key, {file, witness, rows: new Map(), needsWork: false});
    const group = proofQueue.get(key);
    group.rows.set(row.id, {row, patch, recheck});
    group.needsWork ||= needsWork;
  }

  async function externalEvidence(sheet, track, previous) {
    if (!track) return {};
    const cueFlags = track.flagsWarning ? null : track.preEmphasis;
    let binary;
    if (nativeCue && path.extname(track.path).toLowerCase() === '.flac') {
      const witness = sheet.referenceIdentity(track.path);
      let embedded, unverified = !pre.enabled();
      if (!unverified) {
        try {
          embedded = await nativeCue.inspectEmbeddedFlac(track.path);
          unverified = Boolean(embedded && embedded.witness !== witness);
        } catch (error) {
          // Only an explicit parser rejection proves there is no usable
          // binary structure. I/O failures and witness races are retryable.
          unverified = error.code !== 'ERR_FLAC_CUESHEET' && error.cause?.code !== 'ERR_FLAC_CUESHEET' &&
            error.reason !== 'embedded-cue-invalid';
        }
      }
      if (unverified) {
        const same = witness && previous?._sourceIdentity === witness && previous._physicalPath === track.path &&
          previous._analysisRange?.startNs === track.startNs && previous._analysisRange.stopNs === track.stopNs;
        const old = pre.evidence(same ? previous._preEvidence : undefined);
        return {cueFlags, unverified: true, flacCuesheet: old.flacCuesheet, nonStandardCd: old.nonStandardCd,
          boundaryAmbiguous: Boolean(track.preEmphasisBoundaryAmbiguous || old.boundaryAmbiguous)};
      }
      // FLAC timestamps round up, while text CUE frames round down.
      if (embedded) {
        binary = embedded.tracks.find(item => Math.abs(item.startNs - track.startNs) <= 1 &&
          (track.stopNs === -1 ? item.reachesEnd === true : Math.abs(item.stopNs - track.stopNs) <= 1));
      }
    }
    return {cueFlags, flacCuesheet: binary?.preEmphasis ?? null,
      boundaryAmbiguous: Boolean(track.preEmphasisBoundaryAmbiguous || binary?.preEmphasisBoundaryAmbiguous), nonStandardCd: Boolean(binary?.nonStandardCd)};
  }

  function embeddedEvidence(track, tag) {
    return {flacCuesheet: track.preEmphasis, nonStandardCd: track.nonStandardCd, boundaryAmbiguous: track.preEmphasisBoundaryAmbiguous, tag};
  }

  // Resolve old selections before grouping the physical reads. A sheet path
  // is never evidence for an audio file, even for a legacy opaque subsong.
  async function prepareCueProofs(rows, signal) {
    const [first] = rows;
    const embedded = Boolean(first._embeddedCueWitness);
    const root = first._cueAuthorizationRoot || '';
    if (!embedded && (!localAbsolutePath(first._cuePath) || path.extname(first._cuePath).toLowerCase() !== '.cue' ||
        path.resolve(first._cuePath) !== first._cuePath || (root && (!publishedFolders.includes(root) || !cuePlaybackWithin(root, first._cuePath))))) return;
    const sheet = embedded ? await nativeCue.inspectEmbeddedFlac(first.path) :
      await inspectCue(first._cuePath, {authorizationRoot: root || undefined});
    if (!sheet) return;
    if (!embedded) validateCueAuthorization(sheet, root);
    const cache = new Map();
    const sheetWitness = !embedded && rows.some(row => row._legacyAsset && !row._physicalPath && row.path === row._cuePath && !row._analysisRange) ?
      (await mediaReader.inspect(first._cuePath)).identity : null;
    for (const row of rows) {
      signal.throwIfAborted();
      if (publishedRecords.get(row.id) !== row) continue;
      const track = embedded ? sheet.tracks.find(item => item.number === row._cueTrackNumber) : matchCueTrack(sheet, row);
      if (!track) continue;
      const file = embedded ? row.path : track.path;
      const witness = embedded ? sheet.witness : sheet.referenceIdentity(file);
      const range = {startNs: track.startNs, stopNs: track.stopNs};
      const legacySheet = sheetWitness && row._legacyAsset && row.path === row._cuePath && !row._physicalPath && !row._analysisRange &&
        row._sourceIdentity === sheetWitness && row._cueContentHash === sheet.request.contentHash && row._cueSafetyHash === sheet.safetyHash;
      if (!witness || (row._sourceIdentity && row._sourceIdentity !== witness && !legacySheet) ||
          (row._physicalPath && row._physicalPath !== file) || (row._analysisRange && !isDeepStrictEqual(row._analysisRange, range)) ||
          (row._cueTrackNumber !== undefined && row._cueTrackNumber !== track.number)) continue;
      const patch = {_physicalPath: file, _sourceIdentity: witness, _analysisRange: range, _cueTrackNumber: track.number};
      if (embedded) {
        if (row._embeddedCueWitness !== witness) continue;
        patch._sampleRange = {startSample: track.startSample, stopSample: track.stopSample, sampleRate: track.sampleRate};
        if (row._sampleRange && !isDeepStrictEqual(row._sampleRange, patch._sampleRange)) continue;
      } else {
        if ((row._cueContentHash && row._cueContentHash !== sheet.request.contentHash) ||
            (row._cueSafetyHash && row._cueSafetyHash !== sheet.safetyHash) ||
            (row._cueTrackCount !== undefined && row._cueTrackCount !== sheet.request.trackCount)) continue;
        Object.assign(patch, {_cueContentHash: sheet.request.contentHash, _cueSafetyHash: sheet.safetyHash,
          _cueTrackCount: sheet.request.trackCount, _cueOrder: sheet.tracks.indexOf(track), _cueAuthorizationRoot: root});
        if (!row.sampleRate) {
          const rate = (await parseTrackFile(file, witness, true, cache)).format?.sampleRate;
          if (!Number.isSafeInteger(rate) || rate <= 0) continue;
          patch.sampleRate = rate;
        }
      }
      if (pre.enabled() && row._metadataVersion !== METADATA_VERSION) {
        const metadata = embedded && await parseTrackFile(file, witness, true, cache).catch(() => null);
        patch._preEvidence = embedded ? embeddedEvidence(track, pre.extractPreEmphasisTag(metadata?.native)) : await externalEvidence(sheet, track, row);
        patch._metadataVersion = patch._preEvidence.unverified ? 3 : METADATA_VERSION;
      }
      enqueueProof(row, file, witness, false, patch, sheet.recheck);
    }
  }

  function queueProofs(changes) {
    if (!backgroundProofs || !persistUIState || closed || status.readOnly || status.recovered) return;
    if (!changes) {proofQueue.clear(); cueProofQueue.clear();}
    for (const id of changes?.recordUndo.keys() || publishedRecords.keys()) {
      const row = publishedRecords.get(id);
      if (!row?.valid || !row.supported || attemptedProofs.has(row)) continue;
      const cue = cueAssociated(row);
      if (cue && nativeCue && (row._embeddedCueWitness || row._cueVerified && row._cuePath) &&
          ((pre.enabled() && row._metadataVersion !== METADATA_VERSION) || !row._contentProof || !row._physicalPath || !row._analysisRange || (row._embeddedCueWitness ? !row._sampleRange : !row._cueContentHash || !row.sampleRate))) {
        const key = JSON.stringify([row._embeddedCueWitness ? row.path : row._cuePath, row._cueAuthorizationRoot, Boolean(row._embeddedCueWitness)]);
        if (!cueProofQueue.has(key)) cueProofQueue.set(key, new Map());
        cueProofQueue.get(key).set(id, row);
        continue;
      }
      if (cue) continue;
      const needsWork = row._metadataVersion !== METADATA_VERSION && row.subsong === 0 && (pre.enabled() || row._metadataVersion !== 3);
      if (!row._contentProof || needsWork) enqueueProof(row, row.path, row._sourceIdentity, needsWork);
    }
    scheduleProofs();
  }

  function scheduleProofs() {
    if (proofTask || (!proofQueue.size && !cueProofQueue.size) || closed || status.readOnly || status.recovered) return;
    const controller = proofController = new AbortController();
    proofTask = new Promise(resolve => setImmediate(resolve)).then(async () => {
      const completed = [];
      const signal = AbortSignal.any([controller.signal, lifetime.signal]);
      let scanned = 0;
      for (const [key, group] of cueProofQueue) {
        signal.throwIfAborted();
        if (scanned++ === 8) return;
        cueProofQueue.delete(key);
        const rows = [...group.values()].filter(row => publishedRecords.get(row.id) === row);
        if (rows.length) try {await prepareCueProofs(rows, signal);} catch { /* Leave unverifiable selections untouched. */ }
      }
      for (const [key, group] of proofQueue) {
        if (controller.signal.aborted) return;
        if (scanned++ === 8) break;
        proofQueue.delete(key);
        const {file, witness, needsWork} = group;
        const rows = [...group.rows.values()].filter(({row}) => publishedRecords.get(row.id) === row && !attemptedProofs.has(row));
        if (!rows.length) continue;
        for (const {row} of rows) attemptedProofs.add(row);
        try {
          const proof = rows.find(({row}) => row._contentProof?.witness === witness)?.row._contentProof ||
            await contentReader.read(file, witness, {signal});
          let work;
          if (needsWork) {
            try {
              const metadata = await parseTrackFile(file, witness, false, new Map());
              work = {...workTags(metadata.native), _preEvidence: {tag: pre.extractPreEmphasisTag(metadata.native)}, _metadataVersion: METADATA_VERSION};
            } catch { /* Explicit refresh can retry inaccessible metadata. */ }
          }
          completed.push({rows, proof, work});
        } catch { /* An unreadable source remains eligible for a later refresh. */ }
      }
      if (!completed.length || controller.signal.aborted) return;
      const check = () => {if (signal.aborted) throw revisionError();};
      const install = async visible => {
        const checks = new Set();
        await mutate(() => {
          check();
          for (const {rows, proof, work} of completed) for (const {row, patch, recheck} of rows) {
            if (patch?._cueAuthorizationRoot && !folders.includes(patch._cueAuthorizationRoot)) continue;
            const tags = !cueAssociated(row) && work;
            if (Boolean(tags || patch?.sampleRate || patch?._preEvidence) !== visible || records.get(row.id) !== row) continue;
            const next = {...row, ...tags, ...patch, _contentProof: proof};
            if (!isDeepStrictEqual(row, next)) {
              if (recheck) checks.add(recheck);
              // Do not immediately requeue an interrupted background attempt.
              if (patch?._preEvidence?.unverified) attemptedProofs.add(next);
              setRecord(next);
            }
          }
        }, {skipUnchanged: true, privateUpdate: !visible, check, async beforeReplace() {
          for (const recheck of checks) {
            check();
            try {await recheck();} catch {throw proofError();}
          }
        }});
      };
      await install(false);
      if (completed.some(result => result.work || result.rows.some(item => item.patch?.sampleRate || item.patch?._preEvidence))) await install(true);
    }).catch(() => {}).finally(() => {
      proofTask = null;
      proofController = null;
      scheduleProofs();
    });
  }

  function cueGroup(row) {
    if (row._cuePath) return `external:${canonicalPath(row._cuePath)}`;
    if (row._embeddedCueWitness) return `embedded:${canonicalPath(row._physicalPath || row.path)}`;
  }

  async function scanFolder(folder, {signal, maxEntries = 5000, budget = {bytes: 0}, source} = {}) {
    if (!localAbsolutePath(folder)) throw proofError();
    const root = await mediaReader.assertDirectory(folder);
    const rootIdentity = await verifyWatchRoot(root);
    const files = [], dependencies = [], witnesses = new Map(), directories = new Map(), cache = new Map(), tracks = [], proofByFile = new Map();
    async function directoryWitness(directory) {
      const stat = await fileSystem.lstat(directory, {bigint: true});
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw proofError();
      return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
    }
    let entries = 0;
    async function walk(directory, depth) {
      signal?.throwIfAborted();
      if (depth > 48) throw scopeError();
      await mediaReader.assertDirectory(directory);
      directories.set(directory, await directoryWitness(directory));
      const children = await fileSystem.readdir(directory, {withFileTypes: true});
      children.sort((a, b) => a.name.localeCompare(b.name, 'en'));
      for (const child of children) {
        signal?.throwIfAborted();
        if (++entries > maxEntries) throw scopeError();
        const file = path.join(directory, child.name);
        if (child.isSymbolicLink()) continue;
        if (child.isDirectory()) await walk(file, depth + 1);
        else if (child.isFile() && AUDIO_EXTENSIONS.has(path.extname(file).toLowerCase()) &&
            !/^(?:\.|~)|(?:\.partial|\.tmp|\.part)\.[^.]+$/iu.test(child.name)) files.push(file);
      }
    }
    await walk(root, 0);
    files.sort();
    const sourcePath = file => source ? path.join(root, path.relative(source.path, file)) : file;
    const known = source?.tracks || [...publishedRecords.values()];
    const offline = new Set();
    if (source && known.length > maxEntries) throw scopeError();
    if (source) for (const row of known) {
      signal?.throwIfAborted();
      if (!row._legacyAsset || row._contentProof) continue;
      try {await mediaReader.inspect(row._physicalPath || row.path);}
      catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code)) offline.add(row.id);
      }
    }
    const samples = source && !offline.size ? new Set(known.flatMap(row => row._contentProof?.sample || [])) : undefined;
    const unstable = new Set(), verifiedCues = new Map(), groups = [];
    let stagedCount = 0;
    async function stage(group, row) {
      signal?.throwIfAborted();
      if (!row.valid || row.metadataError || !row.supported) throw proofError();
      const file = row._physicalPath;
      if (!isWithin(root, file)) throw proofError();
      const current = await mediaReader.inspect(file);
      if (row._sourceIdentity !== current.identity) throw proofError();
      if (!proofByFile.has(file)) {
        const previous = !source && publishedRecords.get(row.id)?._contentProof;
        proofByFile.set(file, previous?.witness === current.identity ? previous :
          await contentReader.read(file, current.identity, {signal, budget, samples}));
      }
      const proof = proofByFile.get(file);
      if (proof.witness !== current.identity) throw proofError();
      group.rows.push({...row, _contentProof: proof});
      if (++stagedCount > maxEntries) throw scopeError();
    }
    async function scanFile(file, group) {
      const add = row => stage(group, row);
      const extension = path.extname(file).toLowerCase();
      if (extension === '.iso') return;
      if (extension === '.cue') {
        if (!nativeCue) return;
        const prepared = await inspectCue(file, {authorizationRoot: root});
        validateCueAuthorization(prepared, root);
        group.check = prepared.recheck;
        group.key = `external:${group.paths[0]}`;
        group.paths.push(...prepared.request.references.map(canonicalPath));
        const aliases = known.filter(row => row._cuePath && canonicalPath(sourcePath(row._cuePath)) === group.paths[0]).map(row => ({
          ...row, path: sourcePath(row.path),
        }));
        const cueItems = await discoverNativeCue(prepared, aliases, cache);
        for (const item of cueItems) {
          const row = await readTrack(item.path, item.subsong, undefined, true, item, item.backingFile, cache);
          await add(applySupport({...row, _cueVerified: true, _cuePath: file, _cueAuthorizationRoot: root,
            _cueContentHash: prepared.request.contentHash, _cueSafetyHash: prepared.safetyHash, _cueTrackCount: prepared.request.trackCount,
            _cueTrackNumber: item.cueTrackNumber, _cueOrder: item.cueOrder, _cueValidationError: '', _preEvidence: item._preEvidence,
            ...(Number.isSafeInteger(item.pregapFrames) && item.pregapFrames > 0 ? {pregapFrames: item.pregapFrames} : {}),
            _analysisRange: {startNs: item.startNs, stopNs: item.stopNs}}));
        }
        return;
      }
      const inspectEmbedded = extension === '.flac' && supportsSubsongs && nativeCue;
      const sheet = inspectEmbedded ? await nativeCue.inspectEmbeddedFlac(file) : null;
      if (inspectEmbedded) group.key = `embedded:${group.paths[0]}`;
      if (sheet?.tracks.length) {
        group.check = sheet.recheck;
        const before = known.filter(row => row._embeddedCueWitness && canonicalPath(sourcePath(row.path)) === group.paths[0]);
        const tags = await parseTrackFile(file, sheet.witness, true, cache);
        const descriptions = describeEmbeddedFlac(sheet.tracks, tags);
        for (const [order, track] of sheet.tracks.entries()) {
          const aliases = before.filter(row => row._cueTrackNumber === track.number);
          for (const {subsong} of aliases.length ? aliases : [{subsong: track.number}]) {
            const row = await readTrack(file, subsong, undefined, true, descriptions[order], file, cache);
            await add(applySupport({...row, trackNumber: track.number, duration: track.duration, _embeddedCueWitness: sheet.witness,
              _cueTrackNumber: track.number, _cueValidationError: '', _preEvidence: embeddedEvidence(track, row._preEvidence?.tag), _analysisRange: {startNs: track.startNs, stopNs: track.stopNs},
              _sampleRange: {startSample: track.startSample, stopSample: track.stopSample, sampleRate: track.sampleRate}}));
          }
        }
        return;
      }
      await add(await readTrack(file, 0, undefined, true, undefined, undefined, cache));
    }
    // Publish a sheet and all its dependencies together, never a prefix of
    // its tracks. Relocation still requires a fully proved directory.
    for (const file of files) {
      signal?.throwIfAborted();
      const group = {paths: [canonicalPath(file)], rows: []};
      try {
        await scanFile(file, group);
        groups.push(group);
      } catch (error) {
        signal?.throwIfAborted();
        if (source || error.code === 'ERR_RELOCATE_SCOPE') throw error;
        for (const dependency of group.paths) unstable.add(dependency);
        // A half-written sheet may fail before inspectCue can return its
        // references. Keep its previously verified backing files intact too.
        if (path.extname(file).toLowerCase() === '.cue') {
          for (const row of known) {
            if (row._cuePath && canonicalPath(row._cuePath) === group.paths[0] && row._physicalPath) {
              unstable.add(canonicalPath(row._physicalPath));
            }
          }
        }
      }
    }
    for (const group of groups) {
      if (group.paths.some(file => unstable.has(file))) continue;
      if (group.check) dependencies.push(group.check);
      if (group.key) verifiedCues.set(group.key, new Set(group.rows.filter(row => cueGroup(row) === group.key).map(row => row.id)));
      for (const row of group.rows) {
        witnesses.set(row._physicalPath, row._sourceIdentity);
        tracks.push(row);
      }
    }
    async function recheck() {
      if (await verifyWatchRoot(root) !== rootIdentity) throw proofError();
      for (const [directory, witness] of directories) if (await directoryWitness(directory) !== witness) throw proofError();
      for (const check of dependencies) await check();
      for (const [file, identity] of witnesses) await mediaReader.verify(file, identity);
    }
    await recheck();
    return {tracks, offline, recheck, unstable, verifiedCues,
      signature: JSON.stringify([rootIdentity, [...directories], [...witnesses], tracks, [...unstable]])};
  }

  async function verifyWatchRoot(folder) {
    if (!localAbsolutePath(folder)) throw proofError();
    await mediaReader.assertDirectory(folder);
    const stat = await fileSystem.lstat(folder, {bigint: true});
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) throw proofError();
    return `${stat.dev}:${stat.ino}`;
  }

  function rootSource(rootRef) {
    const root = publishedRoots.find(item => item.rootRef === rootRef);
    if (!root) return null;
    return {...root, tracks: [...publishedRecords.values()].filter(row =>
      isWithin(root.path, row.path) && (!row._cuePath || isWithin(root.path, row._cuePath)) &&
      (!row._physicalPath || isWithin(root.path, row._physicalPath)))};
  }

  function proofSegment(row) {
    const segment = {path: row._physicalPath || row.path, witness: row._contentProof?.witness,
      ...(row._analysisRange || {startNs: 0, stopNs: -1})};
    if (row._sampleRange) segment.sampleRange = row._sampleRange;
    return segment;
  }

  function prepareBookmarkMigration(saved, before, after) {
    if (!saved || saved.trackId !== before.id || !before._contentProof || before._contentProof.sha256 !== after._contentProof?.sha256) return null;
    try {bookmarkStart(saved, before, proofSegment(before));} catch {return null;}
    const {revision, trackId, subsong, identityHash, rangeHash, positionMs} = saved;
    return {id: crypto.randomUUID(), digest: before._contentProof.sha256,
      old: {revision, trackId, subsong, identityHash, rangeHash, positionMs, path: before.path},
      target: {trackId: after.id, assetId: before.assetId, segment: proofSegment(after)}};
  }

  async function verifyBookmarkMigration(migration) {
    const {target, digest} = migration;
    const record = publishedRecords.get(target.trackId);
    if (!record?.valid || !record.supported || record.assetId !== target.assetId || !digest || record._contentProof?.sha256 !== digest ||
        record._sourceIdentity !== target.segment?.witness || !isDeepStrictEqual(proofSegment(record), target.segment)) throw proofError();
    const segment = await resolveGStreamerLocation({path: record.path, subsong: record.subsong});
    if (segment.path !== target.segment.path || segment.witness !== target.segment.witness ||
        segment.startNs !== target.segment.startNs || segment.stopNs !== target.segment.stopNs ||
        !isDeepStrictEqual(segment.sampleRange, target.segment.sampleRange)) throw proofError();
    const proof = await contentReader.read(segment.path, segment.witness, {signal: lifetime.signal});
    if (proof.sha256 !== digest || publishedRecords.get(record.id) !== record) throw proofError();
    return {track: record, segment};
  }

  function recoverBookmarks() {
    if (bookmarkTask) return bookmarkTask;
    if (!persistUIState || closed || status.readOnly || !resumeBookmark || !publishedMigrations.length) return Promise.resolve();
    const outstanding = [...publishedMigrations];
    bookmarkTask = (async () => {
      for (const record of outstanding) {
        if (closed || status.readOnly) return;
        const {done, migrated} = await resumeBookmark.migrate(record, {verifyBookmarkMigration});
        if (!done) continue;
        await mutate(() => {
          bookmarkMigrations = bookmarkMigrations.filter(row => row.id !== record.id);
        }, {skipUnchanged: true, privateUpdate: true});
        if (migrated && onBookmarkMigrated) {
          const libraryRevision = revision;
          void Promise.resolve().then(() => onBookmarkMigrated({libraryRevision})).catch(() => {});
        }
      }
    })().catch(() => {}).finally(() => {bookmarkTask = null;});
    return bookmarkTask;
  }

  async function applyRelocation(entry, selected, allowed, guard = () => true) {
    if (publishedMigrations.length) await recoverBookmarks();
    let saved;
    if (persistUIState && resumeBookmark) {
      // Never wait on the bookmark queue from inside the library write queue.
      let snapshot = await resumeBookmark.migrationSnapshot();
      if (snapshot.state === 'unknown') snapshot = await resumeBookmark.migrationSnapshot();
      if (snapshot.state !== 'none' && snapshot.state !== 'ready') {
        throw Object.assign(new Error('Bookmark storage is unavailable.'), {code: 'ERR_RELOCATE_BUSY'});
      }
      saved = snapshot.bookmark;
    }
    let result;
    const check = () => {
      if (!allowed() || !guard()) throw Object.assign(new Error('Relocation is temporarily blocked by playback.'), {code: 'ERR_RELOCATE_BUSY'});
    };
    await mutate(async () => {
      check();
      if (entry.revision !== revision) throw revisionError();
      if (!folders.includes(entry.root) || folders.some(folder => folder !== entry.root &&
          (isWithin(folder, entry.target) || isWithin(entry.target, folder))) ||
          isWithin(entry.root, entry.target) || isWithin(entry.target, entry.root)) throw conflictError();
      const beforeIds = new Set(), afterIds = new Set();
      for (const {before, after} of selected) {
        const current = records.get(before.id);
        if (beforeIds.has(before.id) || afterIds.has(after.id) || records.has(after.id) ||
            !current || current.assetId !== before.assetId || current._sourceIdentity !== before._sourceIdentity ||
            !isWithin(entry.target, after.path) || !isWithin(entry.target, after._physicalPath) ||
            (after._cuePath && !isWithin(entry.target, after._cuePath))) throw conflictError();
        beforeIds.add(before.id);
        afterIds.add(after.id);
      }
      const mapping = new Map();
      const proven = selected.filter(({item}) => item.proofLevel === 'verified');
      for (const {item, before, after} of selected) {
        const verified = item.proofLevel === 'verified';
        const pending = bookmarkMigrations.filter(({target}) => target.trackId === before.id || target.assetId === before.assetId);
        if (pending.length) {
          const [chain] = pending;
          if (!verified || pending.length !== 1 || !sameProvenSelection(before, after) ||
              chain.target.trackId !== before.id || chain.target.assetId !== before.assetId ||
              chain.digest !== before._contentProof.sha256 || !isDeepStrictEqual(chain.target.segment, proofSegment(before)) ||
              !saved || !['trackId', 'revision', 'subsong', 'identityHash', 'rangeHash', 'positionMs'].every(key => saved[key] === chain.old[key])) throw conflictError();
          const target = {trackId: after.id, assetId: before.assetId, segment: proofSegment(after)};
          bookmarkMigrations = bookmarkMigrations.map(row => row === chain ? {...row, id: crypto.randomUUID(), target} : row);
        }
        let moved = {...after, assetId: before.assetId, _preStale: before._preStale};
        if (!verified) moved = retirePreOverride(moved);
        if (verified) {
          const {coverUrl, coverThumbnailUrl, coverLargeUrl, coverWidth, coverHeight, coverSource, _coverVariants, _embeddedCoverUrl} = before;
          moved = {...moved, coverUrl, coverThumbnailUrl, coverLargeUrl, coverWidth, coverHeight, coverSource, _coverVariants, _embeddedCoverUrl};
          const migration = !pending.length && prepareBookmarkMigration(saved, before, after);
          if (migration) {
            if (bookmarkMigrations.length >= BOOKMARK_MIGRATION_LIMIT) throw conflictError();
            bookmarkMigrations = [...bookmarkMigrations, migration];
          }
        }
        deleteRecord(before.id);
        setRecord(moved);
        mapping.set(before.id, after.id);
      }
      const provenEmbedded = new Map(proven.filter(({before}) => before._embeddedCueWitness).map(({before, after}) => [after.path, before]));
      for (const target of entry.scanned || []) {
        const original = provenEmbedded.get(target.path);
        if (!target._embeddedCueWitness || !original || original._contentProof.sha256 !== target._contentProof?.sha256) continue;
        const oldKey = embeddedFlacExclusion(original.path, target._cueTrackNumber);
        if (!excludedTrackIds.has(oldKey)) continue;
        setMembership(excludedTrackIds, oldKey, false);
        setMembership(excludedTrackIds, embeddedFlacExclusion(target.path, target._cueTrackNumber), true);
      }
      for (const id of [...excludedTrackIds]) {
        const matched = proven.find(({before}) => before.id === id ||
          (before._embeddedCueWitness && embeddedFlacExclusion(before.path, before._cueTrackNumber) === id));
        if (!matched) continue;
        const {before, after} = matched;
        setMembership(excludedTrackIds, id, false);
        setMembership(excludedTrackIds, id === before.id ? after.id : embeddedFlacExclusion(after.path, after._cueTrackNumber), true);
      }
      const replaceId = id => mapping.get(id) || id;
      for (const playlist of playlists) {
        const items = playlist._items.map(item => {
          if (item.kind === 'track') return trackItem(replaceId(item.trackId));
          const match = proven.find(({before}) => item._file === before.path && item._subsong === before.subsong &&
            (!item._assetId || item._assetId === before.assetId));
          return match ? trackItem(match.after.id) : item;
        });
        const imported = playlist._importedTrackIds?.map(replaceId);
        Object.assign(requirePlaylist(playlist.id), {_items: items, trackIds: playableIds(items, records),
          ...(imported ? {_importedTrackIds: imported} : {})});
      }
      for (const row of [...records.values()]) {
        if (!afterIds.has(row.id) && isWithin(entry.root, row.path)) {
          setRecord({...row, valid: false, _fileValid: false, _relocationUnresolved: true, error: 'The original library location is unavailable.'});
        }
      }
      const relocated = new Map();
      for (const [source, id] of importSources) {
        const destination = isWithin(entry.root, source) ? canonicalPath(path.join(entry.target, path.relative(entry.root, source))) : source;
        if (relocated.has(destination)) throw conflictError();
        relocated.set(destination, id);
      }
      importSources = relocated;
      folders = folders.map(folder => isWithin(entry.root, folder) ? path.join(entry.target, path.relative(entry.root, folder)) : folder);
      result = {revision: nextRevision(revision), moved: mapping.size, unresolved: entry.unresolved - mapping.size,
        bookmarkPending: bookmarkMigrations.length > 0};
      Object.defineProperty(result, 'movedPairs', {
        value: [...mapping.entries()].map(([fromId, toId]) => ({fromId, toId})),
        enumerable: false
      });
    }, {alwaysDelta: true, check, async beforeReplace() {
      try {await entry.recheck();} catch {throw proofError();}
    }});
    if (result.bookmarkPending) void recoverBookmarks();
    return result;
  }

  function applyWatchedScan(root, scan, expectedRevision, current) {
    return mutate(async () => {
      if (!current() || !folders.includes(root)) return;
      if (expectedRevision !== revision) throw revisionError();
      const found = new Set();
      for (const row of scan.tracks) {
        const previous = records.get(row.id);
        found.add(row.id);
        if (excludedTrackIds.has(row.id) || (row._embeddedCueWitness &&
            excludedTrackIds.has(embeddedFlacExclusion(row.path, row._cueTrackNumber)))) continue;
        if (previous?._contentProof && previous._sourceIdentity === row._sourceIdentity && previous._cueSafetyHash === row._cueSafetyHash &&
            sameCueSelection(previous, row) &&
            ((previous._metadataVersion === METADATA_VERSION && !row._preEvidence?.unverified) || (!pre.enabled() && previous._metadataVersion === 3)) &&
            previous.valid && previous.supported && !previous._cueValidationError) continue;
        if (previous && !sameCueSelection(previous, row)) {
          setRecord({...row, assetId: newAssetId()});
          continue;
        }
        const sameContent = previous?._contentProof?.sha256 && previous._contentProof.witness === previous._sourceIdentity &&
          previous._contentProof.sha256 === row._contentProof.sha256;
        setRecord(sameContent ? {...row, assetId: previous.assetId} : row);
      }
      // Only complete sheets can disprove a selection. For skipped containers
      // require a confirmed deletion of a physical dependency.
      const missing = new Map();
      for (const previous of records.values()) {
        if (found.has(previous.id) || !isWithin(root, previous._cuePath || previous.path)) continue;
        const paths = [previous._cuePath, previous._physicalPath || previous.path];
        if (paths.some(file => file && scan.unstable?.has(canonicalPath(file)))) continue;
        const confirmed = scan.verifiedCues?.get(cueGroup(previous));
        if (confirmed && !confirmed.has(previous.id)) {
          const reason = 'The watched CUE sheet no longer contains this track.';
          if (previous._cueValidationError !== reason || previous.valid || previous.supported) {
            setRecord(applySupport({...previous, _fileValid: false, _cueValidationError: reason, error: reason}));
          }
          continue;
        }
        if (!previous.valid) continue;
        for (const file of new Set(paths)) {
          if (!file || !isWithin(root, file)) continue;
          if (!missing.has(file)) {
            if (!current()) throw revisionError();
            try {await mediaReader.inspect(file); missing.set(file, false);}
            catch (error) {missing.set(file, error.code === 'ENOENT' || error.code === 'ENOTDIR');}
          }
          if (missing.get(file)) {
            setRecord({...previous, valid: false, _fileValid: false, error: 'File unavailable in the watched folder.'});
            break;
          }
        }
      }
    }, {skipUnchanged: true, check: () => {if (!current()) throw revisionError();}, async beforeReplace() {
      try {await scan.recheck();} catch {throw proofError();}
    }});
  }

  async function discoverNativeCue(prepared, existing, staging) {
    const byTrack = new Map(), items = [];
    const identities = new Set(existing.map(record => record.id));
    for (const record of existing) {
      const track = matchCueTrack(prepared, record);
      if (!track) continue;
      if (!byTrack.has(track.number)) byTrack.set(track.number, []);
      byTrack.get(track.number).push(record);
    }
    for (const [order, track] of prepared.tracks.entries()) {
      const matched = byTrack.get(track.number) || [];
      const primary = matched.find(record => record.path === prepared.request.path) || matched[0];
      const fallback = {path: prepared.request.path, subsong: track.number};
      if (!primary && identities.has(trackId(fallback.path, fallback.subsong))) throw new Error('An older CUE identity conflicts with this track number.');
      const entries = (primary ? [primary, ...matched.filter(item => item !== primary)] : [fallback]).map(record => {
        const saved = record._cueVerified && record._cueContentHash === prepared.request.contentHash ? cleanMetadata(record) : {};
        if (record._cueSafetyHash !== prepared.safetyHash) delete saved.duration;
        return {record, saved};
      });
      let sourceDuration;
      // The last track in each file needs its source duration only when a
      // matching saved sheet and backing snapshot do not already provide one.
      if (track.stopNs === -1 && entries.some(({saved}) => saved.duration === undefined)) {
        try {
          const stat = await fileSystem.stat(track.path, {bigint: true});
          sourceDuration = (await parseTrackFile(track.path, audioFileIdentity(stat), true, staging)).format?.duration;
        } catch { /* Playback will determine the final source duration. */ }
      }
      const metadata = nativeCueMetadata(prepared, track, sourceDuration);
      const _preEvidence = await externalEvidence(prepared, track, primary);
      for (const {record, saved} of entries) {
        items.push({...metadata, ...saved, _preEvidence, path: record.path, subsong: record.subsong, supported: true,
          backingFile: track.path, startNs: track.startNs, stopNs: track.stopNs,
          ...(Number.isSafeInteger(track.pregapFrames) && track.pregapFrames > 0 ? {pregapFrames: track.pregapFrames} : {}),
          cueOrder: order, cueTrackNumber: track.number, cueAlias: Boolean(primary && record !== primary)});
      }
    }
    return items;
  }

  function sameCueSelection(previous, record) {
    return previous._cuePath === record._cuePath && (!record._cuePath || previous._physicalPath === record._physicalPath) &&
      previous.subsong === record.subsong && previous._cueTrackNumber === record._cueTrackNumber &&
      previous._cueContentHash === record._cueContentHash && isDeepStrictEqual(previous._analysisRange, record._analysisRange) &&
      Boolean(previous._embeddedCueWitness) === Boolean(record._embeddedCueWitness) && isDeepStrictEqual(previous._sampleRange, record._sampleRange);
  }

  async function identifyAsset(previous, record) {
    if (!previous || !record._fileValid || !record._sourceIdentity) return;
    // A metadata cache hit is not an identity decision. Start detached and
    // only carry a proof across a witness change after reading all bytes.
    record.assetId = newAssetId();
    delete record._contentProof;
    delete record._legacyAsset;
    if (!sameCueSelection(previous, record)) return;
    if (previous._sourceIdentity === record._sourceIdentity) {
      if (previous._contentProof) record._contentProof = previous._contentProof;
    } else {
      if (!previous._sourceIdentity || !previous._contentProof?.sha256 || previous._contentProof.witness !== previous._sourceIdentity) return;
      const proofs = transaction.contentProofs ||= new Map();
      const key = `${record._physicalPath}\0${record._sourceIdentity}`;
      if (!proofs.has(key)) proofs.set(key, await contentReader.read(record._physicalPath, record._sourceIdentity, {signal: lifetime.signal}).catch(() => null));
      const proof = proofs.get(key);
      if (!proof) return;
      record._contentProof = proof;
      if (previous._contentProof.sha256 !== proof.sha256) return;
    }
    record.assetId = previous.assetId;
    if (previous._legacyAsset) record._legacyAsset = true;
  }

  function temporarilyOffline(error) {
    return ['ENOENT', 'ENOTDIR', 'ENODEV', 'ENXIO', 'EBUSY', 'EACCES', 'EPERM', 'EIO'].includes(error?.code);
  }

  async function indexCue(cuePath, {explicit = true, authorizationRoot} = {}) {
    const resolved = path.resolve(cuePath), key = canonicalPath(resolved);
    if (cueOperations.has(key)) return cueOperations.get(key);
    const operation = (async () => {
      const existing = [...records.values()].filter(record => (typeof record._cuePath === 'string' && record._cuePath && canonicalPath(record._cuePath) === key) || canonicalPath(record.path) === key);
      const verified = existing.filter(record => record._cueVerified === true);
      const rememberedRoot = (nativeCue ? existing : verified).find(record => record._cueAuthorizationRoot)?._cueAuthorizationRoot;
      const authorized = authorizationRoot || rememberedRoot || undefined;
      let prepared, items, failure;
      try {
        prepared = await inspectCue(resolved, {authorizationRoot: authorized});
        const unchanged = verified.length > 0 && (!explicit || verified.length === prepared.request.trackCount) && verified.every(record => record._cueTrackCount === prepared.request.trackCount && record._cueContentHash === prepared.request.contentHash && record._cueSafetyHash === prepared.safetyHash);
        if (nativeCue) {
          validateCueAuthorization(prepared, authorized);
          items = await discoverNativeCue(prepared, existing);
        } else if (unchanged) {
          // Index order can differ from CUE order when a track already existed.
          // Pre-existing libraries without an ordinal keep their saved order.
          items = verified.sort((left, right) => (left._cueOrder ?? Number.MAX_SAFE_INTEGER) - (right._cueOrder ?? Number.MAX_SAFE_INTEGER))
            .map(record => ({...record, supported: true}));
        }
        else {
          if (typeof cueInspector !== 'function') throw new Error('CUE discovery is unavailable; import an existing foobar2000 playlist for verified exact subsongs.');
          items = validateCueItems(await cueInspector(structuredClone(prepared.request)), prepared.request);
        }
        await prepared.recheck();
      } catch (error) { failure = error; }
      if (failure) {
        const reason = nativeCue ? `CUE could not be verified for playback: ${failure.message}` :
          `CUE requires verified discovery or an existing foobar2000 playlist: ${failure.message}`;
        const ids = [];
        if (existing.length) {
          for (const record of existing) {
            if (record._cueVerified && temporarilyOffline(failure)) {
              setRecord(applySupport({...record, _fileValid: false, error: reason}));
              ids.push(record.id);
              continue;
            }
            let valid = false, error = '';
            try {const stat = await fileSystem.lstat(record.path); valid = stat.isFile() && !stat.isSymbolicLink(); if (!valid) error = 'File unavailable: this path is not a regular file.';}
            catch (failure) {error = `File unavailable: ${failure.message}`;}
            const cueState = nativeCue ? {_cueValidationError: reason} : record.source === 'foobar2000' ? {} : {_cueVerified: false, _cueValidationError: reason};
            setRecord(applySupport({...record, _fileValid: valid, error, ...cueState}));
            ids.push(record.id);
          }
        } else if (explicit || !excludedTrackIds.has(trackId(resolved))) {
          const base = emptyTrack(resolved);
          let valid = false;
          try {const stat = await fileSystem.lstat(resolved); valid = stat.isFile() && !stat.isSymbolicLink();} catch {}
          if (explicit) setMembership(excludedTrackIds, base.id, false);
          setRecord(applySupport({...base, source: 'cue', sourceScope: 'explicit-import', _cuePath: resolved,
            _cueAuthorizationRoot: authorized || '', _cueVerified: false, _cueValidationError: reason, _fileValid: valid}));
          ids.push(base.id);
        }
        return {ids, verified: false};
      }
      const accepted = new Set(), matched = new Set();
      for (const [order, item] of items.entries()) {
        const id = trackId(item.path, item.subsong);
        matched.add(id);
        if (!nativeCue || !item.cueAlias) accepted.add(id);
        if (explicit) setMembership(excludedTrackIds, id, false);
        else if (excludedTrackIds.has(id)) continue;
        const record = await readTrack(item.path, item.subsong, undefined, false, item, nativeCue ? item.backingFile : undefined);
        const final = applySupport({...record, _cueVerified: true, _cuePath: resolved, _cueAuthorizationRoot: authorized || '',
          _cueContentHash: prepared.request.contentHash, _cueSafetyHash: prepared.safetyHash, _cueTrackCount: prepared.request.trackCount,
          ...(nativeCue ? {_physicalPath: item.backingFile, _cueTrackNumber: item.cueTrackNumber,
            _analysisRange: {startNs: item.startNs, stopNs: item.stopNs}} : {}),
          _preEvidence: nativeCue ? item._preEvidence : await externalEvidence(prepared, prepared.tracks[item._cueOrder ?? order], records.get(id)),
          _cueOrder: nativeCue ? item.cueOrder : order, _cueValidationError: ''});
        if (nativeCue) {
          if (Number.isSafeInteger(item.pregapFrames) && item.pregapFrames > 0) final.pregapFrames = item.pregapFrames;
          else delete final.pregapFrames;
        }
        if (nativeCue) {
          if (!final._fileValid || !final._sourceIdentity || prepared.referenceIdentity(final._physicalPath) !== final._sourceIdentity) throw proofError();
          await identifyAsset(records.get(id), final);
        }
        setRecord(final);
      }
      await prepared.recheck();
      for (const record of existing) {
        if (matched.has(record.id) || (!nativeCue && record.source === 'foobar2000')) continue;
        if (!record._cueVerified && record.path === resolved && record.subsong === 0 && !record._cueContentHash) deleteRecord(record.id);
        else setRecord(applySupport({...retirePreOverride(record), _cueVerified: nativeCue ? record._cueVerified : false,
          _cueValidationError: nativeCue ? 'The current CUE sheet no longer verifies this exact track.' : 'The backend no longer verifies this exact CUE track.'}));
      }
      return {ids: accepted, verified: true};
    })();
    cueOperations.set(key, operation);
    return operation;
  }

  function savedFlacCueRecords(file) {
    if (!transaction.flacCueRecords) {
      const groups = new Map();
      for (const record of records.values()) {
        if (path.extname(record.path).toLowerCase() !== '.flac' || !record.subsong || record._cuePath || record._cueVerified ||
            (!record._embeddedCueWitness && record.source !== 'foobar2000')) continue;
        if (!groups.has(record.path)) groups.set(record.path, []);
        groups.get(record.path).push(record);
      }
      transaction.flacCueRecords = groups;
    }
    return transaction.flacCueRecords.get(file) || [];
  }

  async function invalidateEmbeddedFlac(existing, reason, offline = false) {
    let known = false;
    for (const record of existing) {
      if (!record._embeddedCueWitness) continue;
      known = true;
      if (offline) {
        setRecord(applySupport({...record, _fileValid: false, error: reason}));
        continue;
      }
      const updated = await readTrack(record.path, record.subsong, undefined, false, undefined, record.path);
      // A failed verification cannot establish a replacement. Keep the last
      // verified selection and its witness, but exclude it from playback.
      setRecord(applySupport({...retirePreOverride(record), _fileValid: updated._fileValid, error: updated.error, _cueValidationError: reason}));
    }
    return known ? new Set() : undefined;
  }

  async function discoverEmbeddedFlac(file, explicit) {
    const existing = savedFlacCueRecords(file);
    let sheet;
    try {sheet = await nativeCue.inspectEmbeddedFlac(file);}
    catch (error) {
      return invalidateEmbeddedFlac(existing, `Embedded FLAC cuesheet could not be verified: ${error.reason || error.message}`, temporarilyOffline(error));
    }
    if (!sheet?.tracks.length) {
      const previous = await invalidateEmbeddedFlac(existing, 'The file no longer contains a playable FLAC cuesheet.');
      return explicit && !sheet ? undefined : previous;
    }

    let fileMetadata = {};
    try { fileMetadata = await parseTrackFile(file, sheet.witness, true); } catch { /* Timing is verified independently of names and artwork. */ }
    const descriptions = describeEmbeddedFlac(sheet.tracks, fileMetadata);
    const textNumbers = existing.some(record => !record._embeddedCueWitness) ? await sheet.legacyTextTrackNumbers() : new Set();
    const saved = new Map();
    for (const record of existing) {
      if (!record._embeddedCueWitness && (record._foobarSupported === false || textNumbers.has(record.subsong))) continue;
      const number = embeddedFlacTrackNumber(record);
      if (!saved.has(number)) saved.set(number, []);
      saved.get(number).push(record);
    }

    const staged = [], accepted = new Set(), reserved = new Set(), matched = new Set(), exclusions = [];
    for (const [order, track] of sheet.tracks.entries()) {
      const aliases = saved.get(track.number) || [];
      let subsong = track.number;
      // A saved opaque subsong can occupy another track's natural ID. Allocate
      // a separate ID and persist its track number so later scans keep it.
      if (!aliases.length) {
        while (records.has(trackId(file, subsong)) || reserved.has(subsong)) subsong += 256;
        reserved.add(subsong);
      }
      const entries = aliases.length ? aliases : [emptyTrack(file, subsong)];
      const trackExclusion = embeddedFlacExclusion(file, track.number);
      if (explicit) exclusions.push(trackExclusion);
      const candidates = [];
      for (const entry of entries) {
        matched.add(entry.id);
        if (explicit) exclusions.push(entry.id);
        else if (excludedTrackIds.has(trackExclusion) || excludedTrackIds.has(entry.id)) continue;
        const metadata = descriptions[order];
        const record = await readTrack(file, entry.subsong, undefined, false, metadata, file);
        const updated = applySupport({...record, trackNumber: track.number, duration: track.duration,
          _embeddedCueWitness: sheet.witness, _cueTrackNumber: track.number, _cueValidationError: '',
          _preEvidence: embeddedEvidence(track, record._preEvidence?.tag),
          _sampleRange: {startSample: track.startSample, stopSample: track.stopSample, sampleRate: track.sampleRate},
          _analysisRange: {startNs: track.startNs, stopNs: track.stopNs}});
        if (!updated._fileValid || updated._sourceIdentity !== sheet.witness) throw proofError();
        // First discovery of an opaque foobar subsong still uses its saved location.
        if (entry._embeddedCueWitness) await identifyAsset(entry, updated);
        staged.push(updated);
        candidates.push(updated);
      }
      const primary = candidates.find(record => record.subsong === track.number) || candidates[0];
      if (primary) accepted.add(primary.id);
    }
    await sheet.recheck();
    for (const id of exclusions) setMembership(excludedTrackIds, id, false);
    for (const record of staged) setRecord(record);
    await invalidateEmbeddedFlac(existing.filter(record => !matched.has(record.id)), 'The current FLAC cuesheet no longer verifies this track number.');
    return accepted;
  }

  function indexEmbeddedFlac(file, explicit) {
    if (!nativeCue || !supportsSubsongs || path.extname(file).toLowerCase() !== '.flac') return;
    transaction.flacCueOperations ||= new Map();
    const scans = transaction.flacCueOperations;
    if (!scans.has(file)) scans.set(file, discoverEmbeddedFlac(file, explicit));
    return scans.get(file);
  }

  async function indexPaths(filePaths, explicit = true, authorizationRoot, selection) {
    for (const resolved of filePaths) {
      if (path.extname(resolved).toLowerCase() === '.cue') {
        const {ids, verified} = await indexCue(resolved, {explicit, authorizationRoot});
        if (selection) for (const id of ids) {
          selection.indexed.add(id);
          if (verified && !selection.candidates.has(id)) selection.candidates.set(id, resolved);
        }
        continue;
      }
      const embedded = await indexEmbeddedFlac(resolved, explicit);
      if (embedded) {
        if (selection) for (const id of embedded) {
          selection.indexed.add(id);
          if (!selection.candidates.has(id)) selection.candidates.set(id, resolved);
        }
        continue;
      }
      const id = trackId(resolved);
      if (explicit) setMembership(excludedTrackIds, id, false);
      else {
        if (excludedTrackIds.has(id)) continue;
        // IDs fold Windows case. A newly discovered spelling can repair a
        // missing saved path or denote a distinct file on a case-sensitive FS.
        const existing = records.get(id);
        if (existing?.path === resolved && existing._fileValid && transaction.refreshReads?.get(id) === resolved) continue;
      }
      const record = await readTrack(resolved);
      const previous = records.get(record.id);
      if (previous && !cueAssociated(previous) && !cueAssociated(record) && record.subsong === 0 &&
          previous._sourceIdentity !== record._sourceIdentity) await identifyAsset(previous, record);
      setRecord(record);
      if (selection) {
        selection.indexed.add(id);
        if (!selection.candidates.has(id)) selection.candidates.set(id, resolved);
      }
    }
  }

  function requirePlaylist(id, writable = true) {
    const index = playlists.findIndex(item => item.id === id);
    let playlist = playlists[index];
    if (!playlist) throw new Error('The saved playlist was not found.');
    if (writable && transaction && !transaction.writablePlaylistIds.has(id)) {
      playlist = { ...playlist, trackIds: [...playlist.trackIds] };
      writablePlaylists()[index] = playlist;
      transaction.writablePlaylistIds.add(id);
    }
    return playlist;
  }

  function reconcilePlaylists(changes) {
    const pinned = changes.replacedAssets && new Set(editionOverrides.flatMap(group => group.assetIds));
    const priorLists = pinned && new Map(changes.playlists.map(row => [row.id, row]));
    for (const current of playlists) {
      const items = [];
      // A playlist created by this import already references the new assets.
      const prior = priorLists?.get(current.id);
      const priorItems = prior && prior !== current ? new Set(prior._items) : null;
      const pristineImport = prior && current._importedTrackIds && current.createdAt === current.updatedAt &&
        isDeepStrictEqual(current.trackIds, current._importedTrackIds) &&
        !current.trackIds.some(id => pinned.has(changes.replacedAssets.get(id)?.assetId));
      for (const entry of current._items) {
        const replacement = prior && (!priorItems || priorItems.has(entry)) && entry.kind === 'track' && changes.replacedAssets.get(entry.trackId);
        // Legacy foobar locations have no native ranges until first discovery.
        // Untouched, unproved sheet imports are location selections too; user
        // edits, proofs and manual editions always pin the original asset.
        const next = replacement && records.get(entry.trackId);
        const locationSelection = next?._cueVerified && !replacement._contentProof && !pinned.has(replacement.assetId) &&
          ((!replacement._analysisRange && replacement.source === 'foobar2000' && current.source === 'foobar2000') ||
            (pristineImport && replacement._cuePath && current.id === importPlaylistId(['files', canonicalPath(replacement._cuePath)]) &&
             sameCueSelection(replacement, next)));
        if (replacement && !locationSelection) {
          items.push({...missingEntry(replacement.path, '', replacement.subsong), _assetId: replacement.assetId});
        } else if (entry.kind === 'track' && changes.recordUndo.has(entry.trackId) && !records.has(entry.trackId)) {
          const removed = changes.recordUndo.get(entry.trackId);
          if (current._m3u8 && removed) {
            try { items.push(missingEntry(removed.path, '', removed.subsong)); } catch {}
          }
        } else items.push(reconnect(entry, records));
      }
      const trackIds = playableIds(items, records);
      if (!isDeepStrictEqual(items, current._items) || !isDeepStrictEqual(trackIds, current.trackIds)) {
        Object.assign(requirePlaylist(current.id), {_items: items, trackIds, updatedAt: new Date().toISOString()});
      }
    }
  }

  function playlistName(name) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('A playlist name is required.');
    return name.trim().slice(0, 240);
  }

  function editPlaylist(id, change) {
    return mutate(() => {
      const current = requirePlaylist(id, false);
      const {name = current.name, items = current._items} = change(current);
      if (name === current.name && isDeepStrictEqual(items, current._items)) return;
      const index = playlists.indexOf(current);
      writablePlaylists()[index] = {...current, name, _items: items, trackIds: playableIds(items, records), updatedAt: new Date().toISOString()};
    }, {skipUnchanged: true});
  }

  function addPlaylist(name, trackIds = [], id = `playlist_${crypto.randomUUID()}`) {
    const timestamp = new Date().toISOString();
    const playlist = {id, name: playlistName(name), trackIds, _items: trackIds.map(trackItem), createdAt: timestamp, updatedAt: timestamp};
    writablePlaylists().push(playlist);
    return playlist;
  }

  function importPlaylistId(key) {
    return `playlist_import_${crypto.createHash('sha256').update(JSON.stringify(key)).digest('hex')}`;
  }

  function completeImport(selected, {indexed, candidates}, folder) {
    const indexedCount = [...indexed].filter(id => records.has(id)).length;
    const playable = [...candidates].filter(([id]) => {
      const record = records.get(id);
      return record?.valid && record.supported;
    });
    const locations = playable.map(([id]) => {
      const { path, subsong } = records.get(id);
      return { path, subsong };
    });
    if (!playable.length) return { playlist: null, locations, indexedCount };

    // Reordering a file selection keeps its identity without changing the
    // original playlist order. Folders retain their identity as contents change.
    const key = folder ? ['folder', canonicalPath(folder)] : ['files', ...selected.map(canonicalPath).sort()];
    let id = (folder && importSources.get(key[1])) || importPlaylistId(key);
    if (folder && !importSources.has(key[1])) {
      // A moved playlist may still own the hash of its original directory.
      if ([...importSources.values()].includes(id)) id = importPlaylistId([...key, crypto.randomUUID()]);
      importSources = new Map(importSources).set(key[1], id);
    }
    const ids = playable.map(([id]) => id);
    let playlist = playlists.find(item => item.id === id);
    const created = !playlist;
    let addedTrackCount = 0;
    if (!playlist) {
      const firstFile = playable[0][1];
      const fileName = path.basename(firstFile, path.extname(firstFile)).trim() || '导入的音乐';
      const name = folder ? path.basename(folder).trim() || path.parse(folder).root :
        playable.some(([, file]) => file !== firstFile) ? `${fileName} 等 ${ids.length} 首` : fileName;
      playlist = addPlaylist(name, ids, id);
      playlist._importedTrackIds = ids;
      addedTrackCount = ids.length;
    } else {
      // Remember imported IDs even after manual removal so only newly
      // encountered tracks are appended, in this import's order.
      const seen = new Set(playlist._importedTrackIds || playlist.trackIds);
      const newIds = ids.filter(id => !seen.has(id));
      if (newIds.length) {
        playlist = requirePlaylist(id);
        const listed = new Set(playlist.trackIds);
        const additions = newIds.filter(id => !listed.has(id));
        playlist._importedTrackIds = [...seen, ...newIds];
        if (additions.length) {
          playlist.trackIds = [...playlist.trackIds, ...additions];
          playlist._items = playlist._items.concat(additions.map(trackItem));
          playlist.updatedAt = new Date().toISOString();
          addedTrackCount = additions.length;
        }
      }
    }

    return { locations, indexedCount, playlist: { id, name: playlist.name, trackCount: playlist.trackIds.length, created, addedTrackCount } };
  }

  async function indexImport(paths, folder, createPlaylist) {
    const selection = createPlaylist ? {indexed: new Set(), candidates: new Map()} : undefined;
    await indexPaths(paths, true, folder, selection);
    const result = selection ? completeImport(paths, selection, folder) : undefined;
    if (folder && !folders.some(item => canonicalPath(item) === canonicalPath(folder))) folders = [...folders, folder];
    return result;
  }

  function coverMaintenance(operation) {
    if (!persistUIState) return Promise.reject(new Error('只读模式不能清理封面。'));
    const task = pending.then(async () => {
      if (closed && !initialization) throw new Error('The music library was closed before initialization.');
      await ensureInitialized();
      if (status.readOnly) throw new Error(status.message);
      // Queue behind commits and retain every cover ever published this session:
      // a player or UI can still hold an older DTO after its index entry is removed.
      return operation();
    });
    pending = task.catch(() => {});
    return task;
  }

  function emptyCoverPlan() {
    return {kind: 'library-cover-collection', revision, candidates: [], skipped: [], retainedCount: 0, referenceCounts: Object.fromEntries(coverReferences)};
  }

  function exactCoverIdentity(stat) {
    const {dev, ino, size} = stat;
    if ([dev, ino, size].some(value => typeof value !== 'bigint' || value < 0n)) {
      throw new Error('An exact managed cover identity is unavailable.');
    }
    return Object.freeze({dev, ino, size});
  }

  function matchesCoverIdentity(stat, expected) {
    const actual = exactCoverIdentity(stat);
    return Boolean(expected && actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size);
  }

  async function retainRecoveryCovers(plan, check = () => {}) {
    check();
    // Recovery copies can be the only remaining owner of an older cover URL,
    // even after a later startup publishes a healthy empty database. Names are
    // persistent conservative markers, not deletion-authorized backup records.
    try {await storage.assertDirectories(storage.root);}
    catch {plan.recoveryRetention = 'recovery-status-unavailable'; check(); return true;}
    check();
    let entries;
    try {entries = await fileSystem.readdir(storage.root, {withFileTypes: true});}
    catch {plan.recoveryRetention = 'recovery-status-unavailable'; check(); return true;}
    // Do not follow links, inspect entry types or open any backup contents.
    try {
      if (!Array.isArray(entries) || entries.some(entry => typeof entry?.name !== 'string')) plan.recoveryRetention = 'recovery-status-unavailable';
      else if (entries.some(entry => /^library-(?:corrupt|reset)-/i.test(entry.name))) plan.recoveryRetention = 'recovery-backup-present';
    } catch {plan.recoveryRetention = 'recovery-status-unavailable';}
    check();
    return Boolean(plan.recoveryRetention);
  }

  async function* coverCandidates({ retainUrls = [] } = {}, check = () => {}, plan, {sorted = true} = {}) {
    check();
    if (!Array.isArray(retainUrls) || retainUrls.some(url => typeof url !== 'string')) throw new TypeError('Retained cover URLs must be an array of strings.');
    if (await retainRecoveryCovers(plan, check)) return;
    check();
    await storage.assertDirectories(coversDir);
    check();
    await storage.assertDatabaseUnchanged();
    check();
    const retained = new Set([...(closed ? [] : publishedCoverUrls), ...coverReferences.keys(), ...retainUrls]);
    plan.retainedCount = retained.size;
    const entries = await fileSystem.readdir(coversDir, { withFileTypes: true });
    check();
    // Legacy explicit plans keep their deterministic order. A bounded shutdown
    // does not sort a potentially huge directory before checking its budget.
    if (sorted) entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      check();
      if (!/^[a-f0-9]{64}\.(?:jpg|png|gif|webp)$/.test(entry.name)) continue;
      if (retained.has(`still-cover://art/${entry.name}`)) continue;
      const target = path.join(coversDir, entry.name);
      if (!entry.isFile() || entry.isSymbolicLink()) { plan.skipped.push({ filename: entry.name, reason: 'not-independent-file' }); continue; }
      let candidate;
      try {
        const {bytes, stat} = await storage.readRegular(target, {withIdentity: true});
        check();
        storage.assertRegular(stat, target);
        const witness = exactCoverIdentity(stat);
        if (witness.size !== BigInt(bytes.length)) throw new Error('The managed cover changed while being planned.');
        if (crypto.createHash('sha256').update(bytes).digest('hex') !== entry.name.slice(0, 64) || imageExtension(bytes) !== path.extname(entry.name).slice(1)) { plan.skipped.push({ filename: entry.name, reason: 'content-does-not-match-managed-name' }); continue; }
        // Exact identity authorizes deletion only through this private witness.
        // Public dev/ino are decimal strings so plans/results remain JSON-safe.
        candidate = { filename: entry.name, path: target, bytes: bytes.length, dev: witness.dev.toString(), ino: witness.ino.toString() };
        coverWitnesses.set(candidate, witness);
      } catch (error) {
        check();
        plan.skipped.push({ filename: entry.name, reason: error.code || error.message });
      }
      if (candidate) yield candidate;
    }
  }

  async function planCoverCollection(options = {}, check = () => {}) {
    const plan = emptyCoverPlan();
    for await (const candidate of coverCandidates(options, check, plan)) plan.candidates.push(candidate);
    return plan;
  }

  async function collectCovers(options = {}, state, budget) {
    // Always re-plan under the same transaction queue; an earlier reviewed plan
    // cannot authorize deletion of a cover that a later commit started using.
    const stopped = Symbol('cover-collection-stopped'), retained = Symbol('cover-recovery-retained');
    let plan = emptyCoverPlan(), admitted = 0, interrupted = false;
    const check = () => {
      const allowed = budget.allowed();
      if (plan.recoveryRetention) throw retained;
      if (!allowed) throw stopped;
    };
    const removed = [], errors = [];
    try {
      state.phase = 'planning';
      // Unbounded explicit collection preserves its complete deterministic plan.
      // A shutdown budget instead consumes one validated candidate at a time:
      // planning later candidates must not starve every physical deletion.
      if (budget.unbounded) plan = await planCoverCollection(options, check);
      check();
      const candidates = budget.unbounded ? plan.candidates : coverCandidates(options, check, plan, {sorted: false});
      for await (const item of candidates) {
        if (!budget.unbounded) plan.candidates.push(item);
        state.phase = 'collecting';
        try {
          check();
          if (admitted >= budget.maxDeletes) {interrupted = true; break;}
          await storage.assertDirectories(coversDir);
          check();
          const stat = await fileSystem.lstat(item.path, {bigint: true});
          check();
          storage.assertRegular(stat, item.path);
          const witness = coverWitnesses.get(item);
          if (!matchesCoverIdentity(stat, witness)) throw new Error('The managed cover changed after collection planning.');
          const {bytes, stat: readStat} = await storage.readRegular(item.path, {withIdentity: true});
          check();
          if (!matchesCoverIdentity(readStat, witness)) throw new Error('The managed cover changed before collection.');
          if (crypto.createHash('sha256').update(bytes).digest('hex') !== item.filename.slice(0, 64)) throw new Error('The managed cover changed before collection.');
          if (await retainRecoveryCovers(plan, check)) break;
          check();
          // Recovery scanning can yield to another service's commit. Keep the
          // database witness as the final await before synchronous admission.
          try { await storage.assertDatabaseUnchanged(); }
          catch (error) {
            check();
            errors.push({ filename: item.filename, message: error.message });
            break;
          }
          check();
          // This counter represents actual submitted IO. Aborting never clears it:
          // only the physical unlink promise settling can revoke this authority.
          admitted++; state.pendingDeletes++;
          try {await fileSystem.unlink(item.path);}
          finally {state.pendingDeletes--;}
          removed.push(item.filename);
        } catch (error) {
          if (error === retained) break;
          if (error === stopped) {interrupted = true; break;}
          errors.push({ filename: item.filename, message: error.message });
        }
        if (admitted >= budget.maxDeletes) {interrupted = true; break;}
        if (!budget.unbounded) state.phase = 'planning';
      }
    } catch (error) {
      if (error !== stopped && error !== retained) throw error;
      interrupted = error === stopped;
    }
    return { ...plan, removed, errors, ...(interrupted ? {interrupted: true} : {}) };
  }

  function startCoverCollection(options = {}) {
    const state = {phase: 'queued', pendingDeletes: 0, settled: false};
    // Capture remaining wall-clock time once. Clock rollback cannot extend this
    // operation's deadline; the shutdown caller also owns an independent timer.
    const startedAt = performance.now(), wallStartedAt = Date.now();
    let captured, budget, validationError, sealed = false;
    try {
      const {retainUrls = [], signal, deadlineAt = Infinity, maxDeletes = Infinity} = options;
      if (!Array.isArray(retainUrls) || retainUrls.some(url => typeof url !== 'string')) throw new TypeError('Retained cover URLs must be an array of strings.');
      if (deadlineAt !== Infinity && (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt))) throw new TypeError('The cover collection deadline must be a finite timestamp or Infinity.');
      if (maxDeletes !== Infinity && (!Number.isSafeInteger(maxDeletes) || maxDeletes < 0)) throw new TypeError('The cover deletion limit must be a non-negative integer or Infinity.');
      if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean')) throw new TypeError('The cover collection signal must be an AbortSignal.');
      const monotonicDeadline = deadlineAt === Infinity ? Infinity : startedAt + Math.max(0, deadlineAt - wallStartedAt);
      captured = {retainUrls: [...retainUrls]};
      budget = {maxDeletes, unbounded: signal === undefined && deadlineAt === Infinity && maxDeletes === Infinity,
        allowed: () => {
          if (sealed || maxDeletes === 0 || signal?.aborted || Date.now() >= deadlineAt || performance.now() >= monotonicDeadline) {sealed = true; return false;}
          return true;
        }};
    } catch (error) {validationError = error;}
    const task = coverMaintenance(() => {
      if (validationError) throw validationError;
      return collectCovers(captured, state, budget);
    });
    const settled = () => {state.phase = 'settled'; state.settled = true;};
    const operation = task.then(value => {settled(); return value;}, error => {settled(); throw error;});
    Object.defineProperty(operation, 'getState', {value: () => Object.freeze({...state})});
    return operation;
  }

  return {
    initialize(options) {
      if (closed && !initialization) return Promise.reject(new Error('The music library has been closed.'));
      return initialize(options);
    },
    reset, list, getStatus, getSnapshotState, getCuePlaybackRequests, resolveGStreamerLocation, resolveGStreamerCueBatch,
    watchRoots: () => publishedRoots.map(root => ({...root})),
    rootSource, scanFolder, verifyWatchRoot, applyWatchedScan, applyRelocation, recoverBookmarks,
    isBookmarkMigrationSource: id => publishedMigrations.some(row => row.old.trackId === id),
    listOverrides(input = {}, owner) {
      return {revision, ...editionPage(publishedOverrideSummary.map(item => ({...item})), fields(input, [], ['cursor', 'limit']), revision, owner)};
    },
    async setPreEmphasisOverride(input, guard = () => true) {
      const check = () => {
        if (!pre.enabled() || !guard() || closed || status.readOnly || status.recovered || !persistUIState) throw pre.conflict();
      };
      check();
      const {items, expectedRevision} = pre.validateInput(input);
      const proofs = new Map(), sheets = new Map();
      let updated = 0;
      const library = await mutate(async () => {
        check();
        if (expectedRevision !== revision) throw revisionError();
        const selected = new Set(items.map(item => item.assetId)), assets = new Map();
        for (const row of records.values()) if (selected.has(row.assetId)) assets.set(row.assetId, row);
        preEmphasisOverrides = new Map(preEmphasisOverrides);
        for (const {assetId, mode} of items) {
          check();
          const row = assets.get(assetId);
          if (!row) throw pre.conflict();
          if (mode === 'unset') {
            if (!preEmphasisOverrides.delete(assetId) && !row._preStale) continue;
            setRecord({...row, _preStale: false});
          } else {
            if (!row.valid || !row.supported || !row._sourceIdentity || (cueAssociated(row) && !row._analysisRange)) throw pre.conflict();
            const file = row._physicalPath || row.path;
            if (row._cuePath && !sheets.has(row._cuePath)) {
              const sheet = await inspectCue(row._cuePath, {authorizationRoot: row._cueAuthorizationRoot || undefined}).catch(() => null);
              if (!sheet) throw pre.conflict();
              sheets.set(row._cuePath, sheet);
            }
            if (row._cuePath && sheets.get(row._cuePath).request.contentHash !== row._cueContentHash) throw pre.conflict();
            if (!proofs.has(file)) {
              const proof = await contentReader.read(file, row._sourceIdentity, {signal: lifetime.signal}).catch(() => null);
              if (!proof) throw pre.conflict();
              proofs.set(file, proof);
            }
            const next = {...row, _contentProof: proofs.get(file), _preStale: false};
            if (row._contentProof?.sha256 && row._contentProof.sha256 !== next._contentProof.sha256) throw pre.conflict();
            preEmphasisOverrides.set(assetId, pre.confirm(next, mode));
            setRecord(next);
          }
          updated++;
        }
      }, {alwaysDelta: true, skipUnchanged: true, check, async beforeReplace() {
        try {
          for (const sheet of sheets.values()) await sheet.recheck();
          for (const [file, proof] of proofs) await mediaReader.verify(file, proof.witness);
        } catch {throw pre.conflict();}
        check();
      }});
      return {revision: library.revision, updated, skipped: items.length - updated, library};
    },
    async updateOverride(input, guard = () => true) {
      const check = () => {
        if (!guard()) throw Object.assign(new Error('Edition changes are unavailable.'), {code: 'ERR_RELOCATE_BUSY'});
      };
      let editionId;
      const update = await mutate(() => {
        check();
        const result = changeOverride(editionOverrides, records.values(), input, revision);
        editionOverrides = result.groups;
        editionId = result.editionId;
      }, {alwaysDelta: true, check});
      return editionId ? {...update, editionId} : update;
    },
    planCoverCollection(options) { return coverMaintenance(() => planCoverCollection(options)); },
    collectCovers: startCoverCollection,
    getTrack(id) { const record = publishedRecords.get(id); return record ? publicTrack(record) : null; },
    getTracks(ids) { return (Array.isArray(ids) ? ids : []).map(id => publishedRecords.get(id)).filter(Boolean).map(publicTrack); },
    importFiles(filePaths, {createPlaylist = false} = {}) {
      if (!Array.isArray(filePaths)) return Promise.reject(new TypeError('File paths must be an array.'));
      return mutate(() => indexImport(selectedAudioPaths(filePaths), undefined, createPlaylist));
    },
    importFolder(folderPath, {createPlaylist = false} = {}) {
      return mutate(async () => {
        if (typeof folderPath !== 'string' || !folderPath.trim()) throw new Error('A folder path is required.');
        const resolved = path.resolve(folderPath);
        return indexImport(await discover(resolved), resolved, createPlaylist);
      });
    },
    importDropped({files = [], folders: droppedFolders = []} = {}, {createPlaylist = false} = {}) {
      if (!Array.isArray(files) || !Array.isArray(droppedFolders)) return Promise.reject(new TypeError('Dropped paths must be arrays.'));
      return mutate(async () => {
        const allLocations = [];
        let totalIndexed = 0;
        let lastPlaylist = null;
        for (const folderPath of droppedFolders) {
          if (typeof folderPath !== 'string' || !folderPath.trim()) continue;
          const resolved = path.resolve(folderPath);
          const outcome = await indexImport(await discover(resolved), resolved, createPlaylist);
          if (outcome) {
            allLocations.push(...(outcome.locations || []));
            totalIndexed += outcome.indexedCount || 0;
            if (outcome.playlist) lastPlaylist = outcome.playlist;
          }
        }
        const selected = selectedAudioPaths(files);
        if (selected.length) {
          const outcome = await indexImport(selected, undefined, createPlaylist);
          if (outcome) {
            allLocations.push(...(outcome.locations || []));
            totalIndexed += outcome.indexedCount || 0;
            if (outcome.playlist) lastPlaylist = outcome.playlist;
          }
        }
        return {locations: allLocations, indexedCount: totalIndexed, playlist: lastPlaylist};
      });
    },
    importFoobar(snapshot) {
      return mutate(async () => {
        if (!snapshot || typeof snapshot !== 'object') throw new TypeError('A foobar2000 library snapshot is required.');
        const indexed = new Map();
        async function importItems(items) {
          const ids = [];
          for (const item of Array.isArray(items) ? items : []) {
            if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path)) continue;
            const id = trackId(item.path, item.subsong);
            if (excludedTrackIds.has(id)) continue;
            let record = indexed.get(id);
            if (!record) {
              record = await readTrack(item.path, item.subsong, item);
              record.source = 'foobar2000';
              indexed.set(id, record);
              if (!isDeepStrictEqual(record, records.get(id))) setRecord(record);
            }
            ids.push(record.id);
          }
          return ids;
        }
        await importItems(snapshot.tracks);
        for (const [index, source] of (Array.isArray(snapshot.playlists) ? snapshot.playlists : []).entries()) {
          if (!source || source.ownedByStill === true) continue;
          const ids = await importItems(source.items || source.tracks);
          const sourcePlaylistId = String(source.id ?? source.index ?? index);
          const id = `foobar_${crypto.createHash('sha256').update(sourcePlaylistId).digest('hex').slice(0, 24)}`;
          // Imported lists are editable saved copies. A later startup never overwrites user edits.
          if (!importedPlaylistIds.has(id)) {
            const timestamp = new Date().toISOString();
            writablePlaylists().push({ id, name: typeof source.name === 'string' && source.name.trim() ? source.name.trim() : `foobar2000 playlist ${index + 1}`, trackIds: ids, _items: ids.map(trackItem), createdAt: timestamp, updatedAt: timestamp, source: 'foobar2000', sourceScope: 'existing-playlists', sourcePlaylistId });
            setMembership(importedPlaylistIds, id, true);
          }
        }
      }, {skipUnchanged: true});
    },
    refresh() {
      return mutate(async () => {
        transaction.refreshReads = new Map();
        const previous = [...records.values()].filter(record => !record._relocationUnresolved);
        const cueRecords = previous.filter(record => record._cuePath);
        for (const record of cueRecords) await indexCue(record._cuePath, {explicit: false, authorizationRoot: record._cueAuthorizationRoot || undefined});
        for (const record of previous) {
          if (record._cuePath) continue;
          await indexEmbeddedFlac(record.path, false);
          if (!records.get(record.id)?._embeddedCueWitness) {
            const updated = await readTrack(record.path, record.subsong);
            if (record._sourceIdentity !== updated._sourceIdentity) await identifyAsset(record, updated);
            setRecord(updated);
          }
        }
        for (const folder of folders) await indexPaths(await discover(folder, { strict: false }), false, folder);
      });
    },
    remove(ids) {
      return mutate(() => {
        const removals = new Set(uniqueIds(ids, records));
        for (const id of removals) {
          const record = records.get(id);
          if (record._embeddedCueWitness && !savedFlacCueRecords(record.path).some(alias =>
            alias._embeddedCueWitness && alias._cueTrackNumber === record._cueTrackNumber && !removals.has(alias.id))) {
            setMembership(excludedTrackIds, embeddedFlacExclusion(record.path, record._cueTrackNumber), true);
          }
          setMembership(excludedTrackIds, id, true);
          deleteRecord(id);
        }
      }, {skipUnchanged: true});
    },
    async importM3U8(filename, check = () => {}) {
      let playlist, summary;
      const library = await mutate(async () => {
        const {name, entries} = await readM3U8(filename, {fileSystem});
        check();
        playlist = addPlaylist(name);
        playlist._m3u8 = true;
        playlist._items = entries.map(entry => reconnect(entry, records));
        playlist.trackIds = playableIds(playlist._items, records);
        const matched = playlist.trackIds.length;
        summary = {matched, missing: entries.length - matched, skipped: 0, total: entries.length};
      });
      return {playlist: publicPlaylist(playlist), library, summary};
    },
    async exportM3U8(id, filename, check = () => {}) {
      await ensureInitialized();
      const playlist = publishedPlaylists.find(item => item.id === id);
      if (!playlist) throw new Error('The saved playlist was not found.');
      function writable() {
        check();
        if (!persistUIState || status.readOnly || closed) throw new Error('当前曲库只读，不能导出播放列表。');
      }
      writable();
      return writeM3U8(filename, playlist._items, publishedRecords, {fileSystem, check: writable});
    },
    createPlaylist(name) {
      return mutate(() => { addPlaylist(name); });
    },
    renamePlaylist(id, name) {
      return editPlaylist(id, () => ({name: playlistName(name)}));
    },
    deletePlaylist(id) {
      return mutate(() => {
        requirePlaylist(id, false);
        playlists = playlists.filter(item => item.id !== id);
        importSources = new Map([...importSources].filter(([, owner]) => owner !== id));
      });
    },
    setPlaylistTracks(id, ids) {
      return editPlaylist(id, playlist => {
        const replacements = orderedIds(ids, records).map(trackItem);
        let index = 0;
        const items = playlist._items.map(item => item.kind === 'missing' ? item : replacements[index++]).filter(Boolean);
        return {items: items.concat(replacements.slice(index))};
      });
    },
    addPlaylistTracks(id, ids) {
      return editPlaylist(id, playlist => {
        const existing = new Set(playlist._items.map(item => item.trackId));
        const additions = uniqueIds(ids, records).filter(track => !existing.has(track));
        return additions.length ? {items: playlist._items.concat(additions.map(trackItem))} : {};
      });
    },
    removePlaylistTracks(id, ids) {
      return editPlaylist(id, playlist => {
        const removals = new Set(uniqueIds(ids, records));
        return {items: playlist._items.filter(item => !removals.has(item.trackId))};
      });
    },
    removePlaylistItem(id, index) {
      return editPlaylist(id, playlist => {
        if (!Number.isInteger(index) || index < 0 || index >= playlist._items.length) throw new Error('The playlist item index is out of range.');
        return {items: playlist._items.toSpliced(index, 1)};
      });
    },
    movePlaylistItem(id, fromIndex, toIndex) {
      return editPlaylist(id, playlist => {
        if (![fromIndex, toIndex].every(index => Number.isInteger(index) && index >= 0 && index < playlist._items.length)) throw new Error('The playlist item index is out of range.');
        if (fromIndex === toIndex) return {};
        const items = [...playlist._items];
        const [item] = items.splice(fromIndex, 1);
        items.splice(toIndex, 0, item);
        return {items};
      });
    },
    async reveal(id) {
      await ensureInitialized();
      const record = publishedRecords.get(id);
      if (!record) throw new Error('The track was not found in the music library.');
      if (!shell || typeof shell.showItemInFolder !== 'function') throw new Error('Opening the audio folder is unavailable.');
      if (typeof record.path !== 'string' || !path.isAbsolute(record.path) || (process.platform === 'win32' && /^[\\/]{2}/u.test(record.path))) {
        throw new Error('This track path cannot be opened locally.');
      }
      const stat = await fileSystem.lstat(record.path);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('The track file is not an independent regular file.');
      shell.showItemInFolder(record.path);
      return publicTrack(record);
    },
    async close() {
      closed = true;
      lifetime.abort();
      proofController?.abort();
      cueProofQueue.clear();
      proofQueue.clear();
      await pending;
      if (initialization) await initialization;
      await Promise.allSettled([proofTask, bookmarkTask]);
      parseCache.clear(); cueOperations.clear(); localCovers.clear(); publishedCoverUrls.clear();
    },
  };
}

module.exports = { createLibraryService, AUDIO_EXTENSIONS, canonicalPath, trackId };
