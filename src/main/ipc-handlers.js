'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const {randomUUID} = require('node:crypto');
const {createMediaFileReader} = require('./media-file-safety');
const {createReportService} = require('./hifi-report');
const {emptySpectrum} = require('./empty-spectrum');
const {qualityInput, emptyQuality} = require('./quality-query');
const {validateEditionComparisonInput, buildEditionComparison} = require('./edition-comparison');
const {createPlaybackCoordinator} = require('./playback-coordinator');
const {createPlaybackContextService, canonicalPlaybackContextPath} = require('./playback-context');
const {fields, isAssetId, isManualEditionId} = require('./edition-overrides');
const {sanitizeAbLoopPayload, publicAbLoopResult} = require('./ab-loop');
const pre = require('./pre-emphasis');
const {createWaveformService} = require('./waveform-spine');
const journalStoreApi = require('./journal-store');
const {createPeqPresets} = require('./peq-presets');
const {createPeqImport} = require('./peq-import');
const {validateRecoverPausedPayload, sanitizeRecoveryOptions} = require('./resume-recovery');
const {buildContinuityPreview, continuousSrcCueEnabled} = require('./continuity-planner');
const {captureEvidenceRevision, verifyEvidenceRevision} = require('./evidence-revision');
const {createHifiBatchService} = require('./hifi-batch');
const {resolveEditionWorkUnit, compareAuthoritativeTrackOrder} = require('./listening-unit');
const {validateMarkPayload, validateReplayPayload, computeReplayTargetSec, isMarkRef} = require('./journal-anchor');
const {createJournalAnchorRegistry} = require('./journal-anchor-registry');
const {digest: hifiDigest, canonicalRangeHash} = require('./hifi-analysis');
const {FILTER_CURVE_ID, interpretFilters} = require('./hifi-pcm-policy');
const {CURRENT_ALGORITHM_VERSION} = require('./measurement-validity');
const RECOVERY_READ_CHANNELS = new Set(['journal:list', 'journal:export', 'hifi:getWaveform', 'hifi:batchState', 'library:continuityPreview', 'app:bootstrap', 'app:window', 'app:openDataFolder', 'app:restoreInfo', 'app:exportDiagnostics',
  'app:safeOwnedExitStatus', 'source:status', 'library:list', 'library:quality', 'settings:get', 'player:state', 'player:context', 'player:spectrum',
  'queue:list', 'audio:outputs', 'audio:details', 'audio:peqList', 'desktop:status', 'library:watchStatus', 'edition:listOverrides']);
const READ_ONLY_MESSAGE = '安全退出尚未完成；当前仅保留只读状态与诊断，播放和更改操作已关闭。请查看诊断后再次退出。';
function commandAvailability(channel, {fatal = false, shuttingDown = false, readOnly = false} = {}, {payload, canRequestSafeOwnedExit} = {}) {
  if (fatal || shuttingDown) return {ok: false, error: '应用正在安全退出，命令已关闭。'};
  if (!readOnly || RECOVERY_READ_CHANNELS.has(channel)) return {ok: true};
  if (channel === 'app:safeOwnedExit' && typeof canRequestSafeOwnedExit === 'function') {
    try {
      if (canRequestSafeOwnedExit(validateSafeOwnedExitPayload(payload, true).selectionToken) === true) return {ok: true};
    } catch { /* An invalid or stale selection cannot leave the read-only gate. */ }
  }
  return {ok: false, error: READ_ONLY_MESSAGE};
}
function validateSafeOwnedExitPayload(payload, requireSelection = false) {
  const value = payload === undefined ? {} : record(payload);
  const keys = Reflect.ownKeys(value);
  if (!requireSelection) {
    if (keys.length) throw new Error('安全退出状态查询不接受参数。');
    return {};
  }
  const token = Object.getOwnPropertyDescriptor(value, 'selectionToken')?.value;
  if (keys.length !== 1 || keys[0] !== 'selectionToken' || typeof token !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) throw new Error('请重新查询并选择可安全退出的遗留后台。');
  return {selectionToken: token};
}
function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Command payload must be an object'), {code: 'ERR_STILL_BAD_INPUT'});
  }
  return value;
}
function string(value, label = 'ID') {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error(`Invalid ${label}`);
  return value;
}
function ids(value) {
  if (!Array.isArray(value)) throw new Error('Track IDs must be an array');
  if (value.length > 50000) throw new Error('单次最多可提交 50000 个曲目 ID。');
  return value.map(id => string(id));
}
function numeric(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`Invalid ${label}`);
  return value;
}
function validateDiagnosticLayout(value) {
  const input = record(value), names = ['width', 'height', 'devicePixelRatio', 'horizontalOverflow',
    'appReducedMotion', 'systemReducedMotion', 'effectiveReducedMotion', 'accentColor'];
  if (Object.keys(input).some(key => !names.includes(key))) throw new Error('诊断布局不接受额外字段。');
  const ownValue = key => Object.getOwnPropertyDescriptor(input, key)?.value;
  const result = Object.fromEntries(names.map(key => [key, ownValue(key)]));
  if (!['width', 'height'].every(key => Number.isInteger(result[key]) && result[key] >= 1 && result[key] <= 32768) ||
      typeof result.devicePixelRatio !== 'number' || !Number.isFinite(result.devicePixelRatio) || result.devicePixelRatio < 0.25 || result.devicePixelRatio > 16 ||
      !['horizontalOverflow', 'appReducedMotion', 'systemReducedMotion', 'effectiveReducedMotion'].every(key => typeof result[key] === 'boolean') ||
      typeof result.accentColor !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(result.accentColor) ||
      result.effectiveReducedMotion !== (result.appReducedMotion || result.systemReducedMotion)) throw new Error('诊断布局字段无效。');
  result.accentColor = result.accentColor.toUpperCase();
  return result;
}
function registerApplicationSchemes(protocol) {
  protocol.registerSchemesAsPrivileged(['still-cover', 'still-online-art'].map(scheme => ({scheme,
    privileges: {standard: true, secure: true, supportFetchAPI: true, corsEnabled: true}})));
}
function isTrustedApplicationSender(event, mainWindow, expectedUrl) {
  const contents = mainWindow?.webContents;
  return Boolean(contents && event.sender === contents && event.senderFrame === contents.mainFrame && event.senderFrame.url === expectedUrl);
}
function createLyricsTrackResolver({library}) {
  return async trackId => typeof trackId === 'string' ? library.getTrack(trackId) : null;
}
function canonical(file) {
  const canonicalFile = canonicalPlaybackContextPath(file);
  return canonicalFile ? path.resolve(canonicalFile) : '';
}
function identity(track) { return `${canonical(track.path)}|${Number.isInteger(track.subsong) && track.subsong >= 0 ? track.subsong : 'unknown'}`; }
function createLibraryView() {
  const records = new Map(), locations = new Map();
  let order = [], playlists = [], folders = [], roots = [], status = {}, revision = 0, initialized = false, cachedTracks, eventCursors = {}, viewVersion = 0;
  const validCursor = value => value && typeof value.streamId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.streamId) &&
    Number.isSafeInteger(value.sequence) && value.sequence >= 0;
  const location = track => typeof track?.path === 'string' ? identity(track) : null;
  function remove(id) {
    const previous = records.get(id), key = location(previous);
    if (key) {const ids = locations.get(key); ids?.delete(id); if (!ids?.size) locations.delete(key);}
    records.delete(id);
  }
  function put(track) {
    remove(track.id); records.set(track.id, track);
    const key = location(track);
    if (key) {if (!locations.has(key)) locations.set(key, new Set()); locations.get(key).add(track.id);}
  }
  function tracks() {return cachedTracks ||= order.map(id => records.get(id)).filter(Boolean);}
  function playbackOrder(reference) {
    if (reference.kind === 'library') return {length: order.length, at: index => records.get(order[index])};
    if (reference.kind === 'playlist') {
      const id = string(reference.playlistId), playlist = playlists.find(item => item.id === id);
      if (!playlist) throw new Error('播放列表已改变，请刷新后重试。');
      return {length: playlist.trackIds.length, name: playlist.name, at: index => records.get(playlist.trackIds[index])};
    }
    const {positions} = reference;
    if (reference.kind !== 'positions' || !(positions instanceof Uint32Array) || !(positions.buffer instanceof ArrayBuffer)) throw new Error('播放顺序无效。');
    return {length: positions.length, at(index) {
      const position = positions[index];
      if (position === 0xffffffff) return null;
      if (position >= order.length) throw new Error('曲目位置超出音乐库范围。');
      return records.get(order[position]);
    }};
  }
  function findTrackByLocation(file, {subsong} = {}) {
    const requestedPath = canonicalPlaybackContextPath(file);
    if (!requestedPath || !Number.isSafeInteger(subsong) || subsong < 0) return null;
    const ids = locations.get(identity({path: file, subsong}));
    let match = null;
    for (const id of ids || []) {
      const track = records.get(id);
      if (canonicalPlaybackContextPath(track.path) !== requestedPath) continue;
      if (match) return null;
      match = track;
    }
    return match;
  }
  function match(items) {
    const selected = new Map();
    for (const item of items) {
      const id = item?.id ?? item?.currentTrackId;
      if (records.has(id)) selected.set(id, records.get(id));
      const ids = locations.get(location(item));
      for (const found of ids || []) selected.set(found, records.get(found));
    }
    return [...selected.values()];
  }
  return {
    replace(value, {expectedVersion} = {}) {
      const nextRevision = value.revision ?? 0, currentCursor = eventCursors.library, nextCursor = value.eventCursors?.library;
      if (!Number.isSafeInteger(nextRevision) || nextRevision < 0 || (nextCursor !== undefined && !validCursor(nextCursor))) return false;
      if (initialized) {
        if (nextRevision < revision) return false;
        if (validCursor(currentCursor)) {
          // The source stream is fixed for this library lifetime. A delayed
          // snapshot cannot remove its cursor or undo even same-revision status.
          if (!validCursor(nextCursor) || nextCursor.streamId !== currentCursor.streamId || nextCursor.sequence < currentCursor.sequence) return false;
        } else if (expectedVersion !== undefined && expectedVersion !== viewVersion) {
          // Legacy DI has no event cursor. Its snapshot may replace the view
          // only if no accepted update occurred while list() was pending.
          return false;
        }
      }
      records.clear(); locations.clear();
      for (const track of value.tracks || []) put(track);
      order = (value.tracks || []).map(track => track.id); playlists = value.playlists || []; folders = value.folders || [];
      roots = value.roots || [];
      revision = nextRevision; status = value.status || {}; eventCursors = structuredClone(value.eventCursors || {});
      initialized = true; cachedTracks = undefined; viewVersion++;
      return true;
    },
    apply(delta) {
      if (!initialized || delta?.kind !== 'library-delta' || delta.baseRevision !== revision || delta.revision < revision) return false;
      const parsed = /^library:([a-f0-9-]{36}):([1-9][0-9]*)$/i.exec(delta.eventId || '');
      if (parsed) {
        const cursor = eventCursors.library, sequence = Number(parsed[2]);
        if (!Number.isSafeInteger(sequence) || (cursor && (cursor.streamId !== parsed[1] || sequence !== cursor.sequence + 1))) return false;
        eventCursors = {...eventCursors, library: {streamId: parsed[1], sequence}};
      }
      for (const id of delta.removedTrackIds || []) remove(id);
      const newIds = [];
      for (const track of delta.tracks || []) {if (!records.has(track.id)) newIds.push(track.id); put(track);}
      if (delta.trackIds) order = [...delta.trackIds];
      else if (newIds.length || delta.removedTrackIds?.length) order = [...order, ...newIds].filter(id => records.has(id));
      if (delta.playlists) playlists = delta.playlists;
      if (delta.folders) folders = delta.folders;
      if (delta.roots) roots = delta.roots;
      if (delta.status) status = delta.status;
      revision = delta.revision;
      viewVersion++;
      if (delta.tracks?.length || delta.removedTrackIds?.length || delta.trackIds) cachedTracks = undefined;
      return true;
    },
    matchesSnapshotState(value) {
      const current = eventCursors.library, source = value?.eventCursors?.library;
      return initialized && revision === value?.revision && validCursor(source) &&
        current?.streamId === source.streamId && current.sequence === source.sequence;
    },
    snapshot: () => ({tracks: tracks(), playlists, folders, roots, revision, status, eventCursors: structuredClone(eventCursors)}),
    tracks, playbackOrder, findTrackByLocation, getTracks: ids => ids.map(id => records.get(id)).filter(Boolean), getPlaylist: id => playlists.find(item => item.id === id),
    playerTracks: state => match([state.currentTrack || {}, {id: state.currentTrackId, path: state.currentTrack?.path || state.path,
      subsong: state.currentTrack?.subsong ?? state.subsong}]),
    queueTracks: queue => match(queue.items || []),
    summary: () => ({revision, status}), isInitialized: () => initialized, version: () => viewVersion
  };
}
function mapPlayer(state, tracks, decorateTrack) {
  const byPath = new Map(tracks.map(track => [identity(track), track]));
  const current = state.currentTrack;
  const currentPath = current?.path || state.path;
  const match = currentPath ? byPath.get(identity({...current, path: currentPath, subsong: current?.subsong ?? state.subsong})) : tracks.find(track => track.id === state.currentTrackId);
  const sameAsset = match && (!current?.assetId || match.assetId === current.assetId);
  const result = {...state, ...(sameAsset ? {currentTrackId: match.id, currentTrack: {...current, ...match}} : {})};
  // The coordinator clears source on stop. Per-open totals remain bound to
  // their own occurrence and device, unlike an active signal path.
  result.outputHealth = state.source == null || state.source === 'local' ? state.outputHealth ?? null : null;
  if (state.source !== 'local' || state.available !== true || !['playing', 'paused'].includes(state.state) ||
      state.controlUncertain || state.stale || state.error || state.conflictingSources) {
    result.signalPath = null;
    result.submittedSignalPath = null;
    result.pcmProcessing = null;
    result.pcmPolicy = null;
    result.abLoop = null;
    if (state.source !== 'local' || state.controlUncertain || state.stale || state.error || state.conflictingSources)
      result.dsdTransport = null;
  }
  // Artwork may arrive between otherwise identical real player readbacks.
  // Enrich only the current identity, leaving transport timing/revisions intact.
  const currentId = result.currentTrackId || result.currentTrack?.id;
  const latest = currentId && tracks.find(track => track.id === currentId);
  if (result.currentTrack && !result.currentTrack.coverUrl && latest?.coverUrl) {
    result.currentTrack = {...result.currentTrack, coverUrl: latest.coverUrl,
      ...(latest.coverMetadataStatus ? {coverMetadataStatus: latest.coverMetadataStatus} : {}),
      ...(latest.coverMetadataSource ? {coverMetadataSource: latest.coverMetadataSource} : {})};
  }
  if (result.currentTrack && typeof decorateTrack === 'function') result.currentTrack = decorateTrack(result.currentTrack);
  return result;
}
function mapQueue(queue, tracks) {
  const byPath = new Map(tracks.map(track => [identity(track), track]));
  return {...queue, items: (queue.items || []).map((item, index) => {
    const track = item.path ? byPath.get(identity(item)) : null;
    const sameAsset = track && (!item.assetId || item.assetId === track.assetId);
    return {...item, index: item.index ?? index, ...(sameAsset ? {trackId: track.id, title: track.title, artist: track.artist} : {})};
  })};
}
async function safeCoverPath(urlText, coverDir) {
  const url = new URL(urlText);
  if (url.protocol !== 'still-cover:' || url.hostname !== 'art' || url.username || url.password || url.port || url.search || url.hash) throw new Error('Invalid cover URL');
  const relative = decodeURIComponent(url.pathname).replace(/^\//, '');
  if (!/^[a-f0-9]{64}\.(?:jpg|jpeg|png|webp|gif|avif)$/i.test(relative)) throw new Error('Invalid cover path');
  const base = await fs.realpath(coverDir);
  const candidate = path.join(base, relative);
  const lstat = await fs.lstat(candidate, {bigint: true});
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1n) throw new Error('Cover access denied');
  const file = await fs.realpath(candidate);
  const resolved = path.relative(base, file);
  if (resolved.startsWith('..') || path.isAbsolute(resolved) || resolved !== relative) throw new Error('Cover access denied');
  return file;
}
function windowSize(workArea) {
  const width = Math.max(1, Math.floor(workArea.width));
  const height = Math.max(1, Math.floor(workArea.height));
  // Permit a real narrow/portrait window on a secondary display. Native Windows
  // frame/DPI handling stays enabled; renderer breakpoints use its client size.
  return {width: Math.min(1440, width), height: Math.min(940, height), minWidth: Math.min(480, width), minHeight: Math.min(680, height)};
}
function playbackLocation(track, withMetadata = false) {
  // Legacy regular files may omit subsong. An explicitly unresolved identifier must never become zero.
  const subsong = track.subsong === undefined ? 0 : track.subsong;
  if (!Number.isSafeInteger(subsong) || subsong < 0) throw new Error(`Exact subsong is unavailable: ${track.title || track.path}`);
  const location = {path: track.path, subsong};
  if (withMetadata) {
    for (const field of ['id', 'assetId', 'title', 'artist', 'album', 'albumArtist', 'editionKey', 'codec', 'work', 'workComposer', 'movementName']) {
      if (typeof track[field] === 'string') location[field] = track[field];
    }
    for (const field of ['sampleRate', 'bitsPerSample', 'channels', 'movementNumber', 'movementTotal']) {
      if (Number.isInteger(track[field]) && track[field] > 0) location[field] = track[field];
    }
    if (Number.isFinite(track.duration) && track.duration > 0) location.duration = track.duration;
    if (track.preEmphasis && typeof track.preEmphasis === 'object') location.preEmphasis = track.preEmphasis;
  }
  return location;
}
function hifiInput(value, fields, optional = []) {
  if (!value || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError('音频工具请求格式无效。');
  }
  const allowed = new Set([...fields, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => !allowed.has(key) || !('value' in Object.getOwnPropertyDescriptor(value, key))) ||
      fields.some(key => !Object.hasOwn(value, key))) throw new TypeError('音频工具请求字段无效。');
  return value;
}

function hifiInteger(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new TypeError('音频工具帧数、采样率或试次数无效。');
  return value;
}

function hifiUuid(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value))
    throw new TypeError('音频工具会话标识无效。');
  return value;
}

function publicAbx(value) {
  const pick = (row, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(row, key) &&
    (row[key] === null || ['string', 'number', 'boolean'].includes(typeof row[key]))).map(key => [key, row[key]]));
  const out = pick(value, ['status', 'sessionId', 'plannedTrials', 'answered', 'levelMatch', 'trial', 'accepted', 'released']);
  if (value.result && value.status === 'finished') {
    out.result = pick(value.result, ['kind', 'plannedTrials', 'completedTrials', 'correctCount', 'pValue']);
    out.result.trials = (value.result.trials ?? []).map(t => pick(t, ['trial', 'answer', 'x', 'correct']));
    if (value.result.levels && typeof value.result.levels === 'object') {
      const lv = value.result.levels;
      out.result.levels = {
        mode: typeof lv.mode === 'string' ? lv.mode : null,
        commonTrimDb: Number.isFinite(lv.commonTrimDb) ? lv.commonTrimDb : null,
        trimDb: lv.gainDb && typeof lv.gainDb === 'object' ? {
          a: Number.isFinite(lv.gainDb.a) ? lv.gainDb.a : (Number.isFinite(lv.gainDb.A) ? lv.gainDb.A : null),
          b: Number.isFinite(lv.gainDb.b) ? lv.gainDb.b : (Number.isFinite(lv.gainDb.B) ? lv.gainDb.B : null)
        } : null
      };
    }
  }
  return out;
}

function publicAnalysis(value) {
  const {identity, fileWitness, key, tracks, ...row} = value;
  return tracks ? {...row, tracks: tracks.map(publicAnalysis)} : row;
}

async function refreshLibraryView(library, libraryView) {
  const expectedVersion = libraryView.version();
  const snapshot = await library.list();
  return {
    snapshot,
    replaced: libraryView.replace(snapshot, {expectedVersion}),
    versionChanged: libraryView.version() !== expectedVersion,
  };
}

async function resolveHifiAlbum(library, track, {libraryView} = {}) {
  const ambiguous = () => Object.assign(new Error('本地发行标记冲突，无法确定此曲的专辑响度归属。'), {code: 'ERR_HIFI_EDITION_AMBIGUOUS'});
  if (track?.editionAmbiguous) throw ambiguous();
  const manual = isManualEditionId(track?.editionKey);
  if (track?.editionOrphan || !track?.editionKey || (!manual && !track.album?.trim())) throw Object.assign(new Error('此曲缺少专辑信息。'), {code: 'ERR_HIFI_ALBUM'});
  let tracks;
  if (libraryView) {
    if (libraryView.matchesSnapshotState(library.getSnapshotState?.())) {
      tracks = libraryView.tracks();
    } else {
      const {snapshot, replaced, versionChanged} = await refreshLibraryView(library, libraryView);
      tracks = replaced || versionChanged ? libraryView.tracks() : (snapshot?.tracks || []);
    }
  } else tracks = (await library.list()).tracks;
  if (tracks.some(item => item.id === track.id && item.editionAmbiguous)) throw ambiguous();
  const members = tracks.filter(item => item.editionKey === track.editionKey && !item.editionAmbiguous && !item.editionOrphan);
  if (!members.length || members.length > 100 || members.some(item => item.supported !== true || item.valid === false))
    throw Object.assign(new Error('专辑包含不可播放曲目，或超出 100 曲的分析上限。'), {code: 'ERR_HIFI_ALBUM'});
  members.sort((a, b) => (a.discNumber || 1) - (b.discNumber || 1) ||
    (a.trackNumber || 0) - (b.trackNumber || 0) || a.id.localeCompare(b.id));
  const memberIndex = members.findIndex(item => item.id === track.id);
  if (memberIndex < 0) throw Object.assign(new Error('无法确认当前曲目的专辑归属。'), {code: 'ERR_HIFI_ALBUM'});
  return {members, memberIndex};
}

function createHandlers({library, localEngine, lyrics, settings, dialog, shell, dataDir, emit = () => {}, window, version, getRestoreInfo, getLibrarySnapshot, getLibraryTracks, findLibraryTrackByLocation, getPlayerTracks, getQueueTracks, getLibraryPlaylist, libraryReturnsDeltas = false, onSettingsChanged, coordinator, getBackendInfo, retryBackend, prepareLibraryPaths, persistUIState = true, getRuntimeState = () => ({}), getSafeOwnedExitTarget, canRequestSafeOwnedExit, requestSafeOwnedExit,
  libraryView, resumeBookmark, libraryWatcher, libraryRelocate, runEditionEdit = action => action(), exportDiagnostics, observeDiagnosticPlayer, observeDiagnosticSources, getLyricsTrack, decorateLibrarySnapshot = value => value, decorateTrack, decorateLibraryTrack = decorateTrack, readSpectrum, spectrumSupported = false, hifiAnalysis, analysisStore, abxPreview,
  waveformService, waveformRuntime, smokeMode = false,
  abxAlignmentEnabled = true, stftEnabled = true, reportExportEnabled = true,
  trustedLoudnessCacheEnabled = true, dspGaplessEnabled = true, abLoopEnabled = true, showSaveDialog, journalStore,
  deemphasisEnabled = process.env.STILL_DEEMPHASIS !== '0', peqEnabled = process.env.STILL_PEQ !== '0'}) {
  const localPlayback = localEngine || {};
  const playback = coordinator || createPlaybackCoordinator({engines: {local: localPlayback}});
  const withNormalOutput = action => playback.withNormalOutput ? playback.withNormalOutput(action) : action();
  const chosenMedia = new Map();
  const mediaReader = createMediaFileReader();
  const peqPresets = localPlayback.peqStore || createPeqPresets({dataDir: dataDir || require('node:os').tmpdir(), persist: Boolean(persistUIState && dataDir)});
  const peqImport = createPeqImport({dialog, window, peqPresets});
  const hifiReads = new Map();
  const revision = () => library?.getSnapshotState?.()?.revision;
  let hifiSuspended = false;
  function unrestricted(state = getRuntimeState()) {
    const status = library?.getStatus?.();
    return !state.shuttingDown && !state.shutdown && !state.fatal && !state.readOnly &&
      !state.smoke && !state.smokeMode && !state.recovery && !state.recovered && !status?.readOnly && !status?.recovered;
  }
  const hifiAllowed = () => !hifiSuspended && unrestricted();
  let startingAbx = 0;
  function waveformAllowed() {
    const state = getRuntimeState();
    return !smokeMode && persistUIState && !hifiSuspended && unrestricted(state) && !state.restricted && !state.closing &&
      !state.closed && !startingAbx && ['idle', 'finished', 'failed'].includes(abxPreview?.state?.()?.status ?? 'idle');
  }
  const waveform = waveformService || createWaveformService({...waveformRuntime, analysisStore, allowed: waveformAllowed,
    async resolveTrack(id) {
      const track = await library.getTrack(id);
      if (!track || track.editionOrphan) throw new Error('Track unavailable');
      return {...track, resolveSegment: () => library.resolveGStreamerLocation(checkedLocation(track, id))};
    }});
  function waveformRestricted() {
    return Object.assign(new Error('当前模式不允许生成或取消波形。'), {code: 'ERR_WAVEFORM_RESTRICTED'});
  }
  const reportAllowed = () => reportExportEnabled && persistUIState && hifiAllowed();
  function journalWriteAllowed() {
    const state = getRuntimeState();
    return journalStoreApi.journalEnabled() && persistUIState && unrestricted(state) && !state.restricted && !state.closing && !state.closed;
  }
  const journal = journalStore || (typeof dataDir === 'string' && dataDir ? journalStoreApi.createJournalStore({
    dataDir, persistUIState, getRestricted: () => !journalWriteAllowed(),
    showSaveDialog: showSaveDialog ?? (options => dialog?.showSaveDialog?.(window?.(), options))
  }) : null);
  const anchorRegistry = createJournalAnchorRegistry();
  function requireHifi() {
    if (!hifiAllowed()) throw Object.assign(new Error('当前模式已停用音频分析与盲听。'), {code: 'ERR_HIFI_UNAVAILABLE'});
  }
  const reports = createReportService({dataDir, allowed: reportAllowed, revision,
    showSaveDialog: showSaveDialog ?? (options => dialog.showSaveDialog(window?.(), options))});
  const mayAcquireExclusive = () => Boolean(localPlayback?.isExclusiveActive?.() || localPlayback?.isExclusiveSelected?.());
  const hifiBatch = createHifiBatchService({
    library,
    analysis: hifiAnalysis,
    dataDir,
    persistReceipt: Boolean(persistUIState && dataDir && !smokeMode),
    rejectIfBusy: true,
    isExclusiveActive: () => Boolean(
      localPlayback?.isExclusiveActive?.() ||
      (typeof playback.isAcquiringOutput === 'function' && playback.isAcquiringOutput() && mayAcquireExclusive())
    ),
    isAbxActive: () => Boolean(startingAbx > 0 || !['idle', 'finished', 'failed'].includes(abxPreview?.state?.()?.status ?? 'idle')),
    hasFreshMeasurement: async track => {
      if (!analysisStore || typeof analysisStore.history !== 'function' || !track?.id) return false;
      try {
        const hit = await analysisStore.history('track', track.id, async () => [{id: track.id, segment: await librarySegment(track.id)}]);
        return Boolean(hit && hit.stale === false && hit.historical === false);
      } catch {
        return false;
      }
    },
    hasFreshAlbumMeasurement: async editionKey => {
      if (!analysisStore || typeof analysisStore.editionMetrics !== 'function' || !editionKey) return false;
      try {
        const res = await analysisStore.editionMetrics([editionKey]);
        const albumRow = res?.albums?.[editionKey];
        return Boolean(albumRow && albumRow.complete === true && albumRow.stale === false && albumRow.historical === false);
      } catch {
        return false;
      }
    },
    getRuntimeState
  });
  const syncBatchExclusive = () => {
    if (localPlayback?.isExclusiveActive?.() || (typeof playback.isAcquiringOutput === 'function' && playback.isAcquiringOutput() && mayAcquireExclusive())) {
      hifiBatch.yieldForExclusive('exclusive-playback');
    } else {
      hifiBatch.resumeIfIdle();
    }
  };
  const unsubscribeExclusive = typeof playback.addExclusiveListener === 'function'
    ? playback.addExclusiveListener(phase => {
      if (phase === 'before-acquire') {
        if (mayAcquireExclusive()) hifiBatch.yieldForExclusive('exclusive-playback');
      } else {
        syncBatchExclusive();
      }
    })
    : () => {};
  const attachRecoveryGen = error => {
    if (error?.code === 'PCM_SEEK_REOPEN_REQUIRED' && !Number.isSafeInteger(error.generation)) {
      const latest = typeof playback.currentGeneration === 'function' ? playback.currentGeneration() : null;
      if (Number.isSafeInteger(latest) && latest >= 0) error.generation = latest;
    }
    throw error;
  };
  function reportJob(caller, kind, dependent, read, slot = 'live') {
    const before = dependent ? revision() : null;
    return hifiJob(dependent, async signal => {
      const {value, name, titles, meta} = await read(signal);
      if (signal.aborted || (dependent && revision() !== before)) {
        if (value?.stft) throw Object.assign(new Error('已取消分析。'), {code: 'ERR_HIFI_CANCELLED'});
        return value;
      }
      return reports.issue(caller, kind, value, dependent, name, titles, meta);
    }, slot);
  }
  function needAnalysis() {
    if (!hifiAnalysis || localPlayback.capabilities?.()?.hifiAnalysis !== 1)
      throw Object.assign(new Error('当前内核没有音频分析能力。'), {code: 'ERR_HIFI_UNAVAILABLE'});
    return hifiAnalysis;
  }
  function needAbx() {
    needAnalysis();
    if (!abxPreview) throw new Error('当前模式未启用盲听预览。');
    return abxPreview;
  }
  function cancelHifi({libraryOnly = false, suspend = false} = {}) {
    if (suspend) hifiSuspended = true;
    if (libraryOnly && waveform.invalidate) waveform.invalidate();
    else waveform.cancel();
    hifiBatch.cancel();
    reports.revoke(libraryOnly);
    for (const job of hifiReads.values()) if (!libraryOnly || job.libraryDependent) {
      job.controller.abort();
      if (suspend) job.stopHistory?.resolve();
    }
  }
  function hifiJob(libraryDependent, run, slot = 'live') {
    hifiReads.get(slot)?.controller.abort();
    // SQLite reads already posted to the worker cannot be recalled. Stop
    // waiting immediately on suspension and fence any later file validation.
    const job = {controller: new AbortController(), libraryDependent,
      stopHistory: ['track', 'album'].includes(slot) ? Promise.withResolvers() : null};
    hifiReads.set(slot, job);
    return Promise.resolve().then(async () => {
      requireHifi();
      const work = run(job.controller.signal);
      const value = await (job.stopHistory ? Promise.race([work, job.stopHistory.promise]) : work);
      requireHifi();
      return value;
    }).finally(() => {
      if (hifiReads.get(slot) === job) hifiReads.delete(slot);
    });
  }
  async function librarySegment(id) {
    const track = await library.getTrack(string(id, 'track ID'));
    if (track?.editionOrphan) throw Object.assign(new Error('This edition member is unavailable.'), {code: 'ERR_HIFI_ALBUM'});
    return library.resolveGStreamerLocation(checkedLocation(track, id));
  }
  function historyOnly(p) {
    if (Object.hasOwn(p, 'historyOnly') && typeof p.historyOnly !== 'boolean') throw new TypeError('历史测量参数无效。');
    return p.historyOnly === true;
  }
  async function readHistory(kind, id, signal) {
    const track = await library.getTrack(string(id, 'track ID'));
    if (!track || !persistUIState || !analysisStore || hifiSuspended) return null;
    return analysisStore.history(kind, id, async () => {
      signal.throwIfAborted();
      const members = kind === 'track' ? [track] : (await resolveHifiAlbum(library, track, {libraryView})).members;
      const current = [];
      for (const member of members) {
        signal.throwIfAborted();
        current.push({id: member.id, segment: await librarySegment(member.id)});
      }
      return current;
    });
  }
  async function toolSegment(input) {
    const {kind, id} = hifiInput(input, ['kind', 'id']);
    if (kind === 'track') return librarySegment(id);
    if (kind === 'file') {
      const segment = chosenMedia.get(hifiUuid(id));
      if (segment) return segment;
    }
    throw Object.assign(new Error('请选择已授权的本地文件或曲库曲目。'), {code: 'ERR_HIFI_UNAUTHORIZED'});
  }
  function abxTrial(input, action) {
    const option = action === 'paused' ? 'paused' : 'choice';
    const {sessionId, trial, ...rest} = hifiInput(input, ['sessionId', 'trial', option]);
    const value = rest[option];
    if (option === 'paused' ? typeof value !== 'boolean' : !(action === 'preview' ? ['A', 'B', 'X'] : ['A', 'B']).includes(value))
      throw new TypeError('盲听操作无效。');
    return {sessionId: hifiUuid(sessionId), trial: hifiInteger(trial, 1, 100), [option]: value};
  }
  const checkWritable = () => {
    const allowed = commandAvailability('settings:update', getRuntimeState());
    if (!allowed.ok) throw new Error(allowed.error);
  };
  const checkPlaylistWrite = () => {
    checkWritable();
    if (!persistUIState || library.getStatus?.().readOnly) throw new Error('只读模式不允许导入或导出播放列表。');
  };
  const snapshot = async () => decorateLibrarySnapshot(await (getLibrarySnapshot ? getLibrarySnapshot() : library.list()));
  const tracks = async () => getLibraryTracks ? getLibraryTracks() : (await snapshot()).tracks;
  const mapQueueResult = async queue => mapQueue(queue, getQueueTracks ? await getQueueTracks(queue) : await tracks());
  const playbackContext = createPlaybackContextService({local: localPlayback, findTrackByLocation: findLibraryTrackByLocation, getTracks: tracks, decorateTrack: decorateLibraryTrack,
    getGeneration: () => playback.currentGeneration?.(), getRevision: () => playback.currentRevision?.()});
  async function mapPlayerState(state) {
    const mapped = mapPlayer(state, getPlayerTracks ? await getPlayerTracks(state) : await tracks(), decorateTrack);
    if (getRuntimeState().readOnly) Object.assign(mapped, {controlsReady: false, readOnly: true, error: READ_ONLY_MESSAGE, errorCode: 'STILL_SHUTDOWN_FAILED'});
    return mapped;
  }
  async function observePlayerState(state) {
    const mapped = await mapPlayerState(state);
    observeDiagnosticPlayer?.(mapped);
    return mapped;
  }
  const player = async () => {
    let state;
    try { state = await playback.getState(); }
    catch (error) { state = {available: false, state: 'unavailable', source: null, position: 0, duration: 0, volume: null,
      generation: playback.currentGeneration(), revision: playback.currentRevision(), error: error.message}; }
    return observePlayerState(state);
  };
  const localInStandby = backend => backend.status === 'standby' && backend.pendingHandoff === true;
  function mapSourceStatus(local, fallbackBackend) {
    // A successful read can recover the bound bridge. A handoff can also
    // retire it while a read was in flight. Use the current backend status.
    const backend = getBackendInfo?.() || fallbackBackend;
    const standby = localInStandby(backend);
    const startupRecoveryPending = backend.startupRecoveryPending === true;
    const canStartOnDemand = standby && backend.canStartOnDemand === true;
    if (standby) local = {};
    const reachable = !standby && (local.backendReachable ?? local.available === true);
    const output = local.outputConnection || null;
    const outputUnavailable = output && (!output.output || (output.endpointId && output.status !== 'connected'));
    const outputUnknown = output?.status === 'unknown';
    const outputChanged = output?.selectionMatches === false;
    const retryRequired = output?.retryRequired === true;
    const localStatus = standby ? 'standby' : local.controlUncertain ? 'control-unconfirmed' : local.connectionStatus === 'degraded' ? 'degraded' : !reachable ? 'offline' : outputChanged ? 'output-changed' :
      outputUnavailable ? (output.status === 'disconnected' ? 'device-disconnected' : 'device-unknown') : outputUnknown ? 'device-unknown' :
      retryRequired ? 'device-reconnected' : 'ready';
    const localMessage = startupRecoveryPending ? '请处理本地内核的启动确认弹窗，或关闭 STILL 取消启动。' :
      standby ? (canStartOnDemand ? '本地内核正在安全待命；明确选择本地曲目播放时会重新连接。' : '本地资源交接仍待核验，播放内核不会自动重启。') : local.controlUncertain ?
      '旧播放控制尚未证实结束。请重连专属内核；重连不会自动开始播放。' : local.connectionStatus === 'degraded' ? '状态读取暂时中断；保留上次确认的进度，正在重试。' : !reachable ? (['starting', 'restarting', 'checking'].includes(backend.status) ? '专属本地内核正在启动或检查。' :
      '专属本地内核未连接；可查看诊断并重试，已保存的音乐库仍可浏览。') : outputChanged ?
      '播放器当前输出与已确认设备不一致。请在音频设置中明确选择设备；未自动切换输出。' : outputUnavailable || outputUnknown ? output.message : retryRequired ?
      '原音频设备已重新连接，请重试或选择播放。' : localEngine ? 'GStreamer 本地播放已就绪。' : '本地播放已就绪。';
    const value = {selectedSource: 'local', sources: {
      local: {id: 'local', name: '本地音乐', status: localStatus, available: reachable,
        backendReachable: reachable, connected: reachable, startupRecoveryPending, outputConnection: output, controlUncertain: local.controlUncertain === true,
        connectionStatus: local.connectionStatus, stale: local.stale, consecutiveReadFailures: local.consecutiveReadFailures, lastGoodAt: local.lastGoodAt,
        backendStatus: standby ? 'standby' : reachable ? 'ready' : ['starting', 'restarting', 'checking'].includes(backend.status) ? 'starting' : 'offline',
        backendDiagnostic: backend.error || local.error || null, message: localMessage,
        capabilities: {library: true, playback: reachable && !local.controlUncertain && !outputUnavailable && !outputChanged,
          nativeImport: true, canStartOnDemand, retryBackend: !standby && typeof retryBackend === 'function'}}
    }};
    if (getRuntimeState().readOnly) {
      for (const source of Object.values(value.sources)) {
        if (source.id !== 'local' || !startupRecoveryPending) source.message = READ_ONLY_MESSAGE;
        source.controlsReady = false;
        source.capabilities = {...source.capabilities, playback: false, albumPlayback: false, canSubmitPlayIntent: false, canStartOnDemand: false,
          authorize: false, pairing: false, retryBackend: false, queue: false, toggle: false, next: false, previous: false,
          seek: false, volume: false, order: false, outputSelection: false};
      }
    }
    return value;
  }
  const sourceStatus = async () => {
    const backend = getBackendInfo?.() || {};
    const local = localInStandby(backend) ? {} : await playback.getEngineState('local');
    const value = mapSourceStatus(local, backend);
    observeDiagnosticSources?.(value);
    return value;
  };
  async function readRuntimeStatus(isCurrent, source) {
    const backend = getBackendInfo?.() || {};
    const value = await playback.readBackgroundState(source, {isCurrent});
    if (!value || !isCurrent()) return null;
    const {state, engineState} = value;
    const mapped = await mapPlayerState(state);
    return {sources: mapSourceStatus(engineState, backend), state: mapped};
  }
  function checkedLocation(track, id) {
    if (!track) throw new Error(`Track not found: ${id}`);
    if (track.supported === false) throw new Error(track.playbackUnsupportedReason || `This audio format is unsupported: ${track.title || track.path}`);
    if (track.valid === false) throw new Error(`Audio file is unavailable: ${track.title || track.path}`);
    return playbackLocation(track, Boolean(localEngine));
  }
  async function prepareIndexedPlayback(payload, context, selected) {
    const reference = record(payload.libraryOrder), selectedIndex = payload.startIndex;
    if (!localEngine || !libraryView || Object.hasOwn(payload, 'trackIds') || Object.hasOwn(payload, 'playlistId')) throw new Error('播放顺序参数冲突。');
    function check() {
      context.check();
      if (!libraryView.matchesSnapshotState(reference) || (library.getSnapshotState && !libraryView.matchesSnapshotState(library.getSnapshotState()))) {
        throw new Error('音乐库已改变，请刷新后重新播放。');
      }
    }
    check();
    const order = libraryView.playbackOrder(reference);
    if (order.length > 1000000) throw new Error('播放序列超过 100 万项。');
    if (!Number.isSafeInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= order.length || order.at(selectedIndex)?.id !== selected) {
      throw new Error('所选曲目与播放位置不一致，请刷新后重试。');
    }
    checkedLocation(order.at(selectedIndex), selected);
    const locations = [];
    let startIndex = 0;
    for (let index = 0; index < order.length; index++) {
      if (index && index % 4096 === 0) {await new Promise(setImmediate); check();}
      const track = order.at(index);
      if (!track || track.valid === false || track.supported === false ||
          (track.subsong !== undefined && (!Number.isSafeInteger(track.subsong) || track.subsong < 0))) continue;
      if (index === selectedIndex) startIndex = locations.length;
      locations.push(track);
    }
    return {locations, startIndex, skippedCount: order.length - locations.length, ...(order.name ? {playlistName: order.name} : {})};
  }
  async function locations(trackIds) {
    const requested = ids(trackIds);
    const result = [];
    for (const id of requested) {
      const track = await library.getTrack(id);
      result.push(checkedLocation(track, id));
    }
    return result;
  }
  const libraryMutationResult = raw => {
    if (raw == null) return raw;
    // Runtime onDelta already applied and broadcast the committed mutation once.
    if (raw?.kind === 'library-delta') return decorateLibraryTrack ? {...raw, tracks: raw.tracks.map(decorateLibraryTrack)} : raw;
    const value = decorateLibrarySnapshot(raw); emit('library', value); return value;
  };
  const mutateLibrary = fn => async payload => libraryMutationResult(await fn(payload));
  function needLibraryWrite() {
    if (!persistUIState || library.getStatus?.().readOnly || library.getStatus?.().recovered) {
      throw Object.assign(new Error('Library changes are unavailable.'), {code: 'ERR_RELOCATE_BUSY'});
    }
  }
  const mutatePlayer = fn => async payload => {
    playbackContext.invalidate();
    const value = await observePlayerState(await fn(payload));
    emit('player', value); return value;
  };
  async function finalizeLibraryImport(kind, {importSelection, ...update}) {
    const {locations, playlist, indexedCount} = importSelection;
    const importReport = {indexedCount, playlist, backendPrepared: false, warnings: []};
    if (!locations.length) {
      importReport.warnings.push('所选位置没有可加入播放列表的曲目。');
      if (kind === 'folder') importReport.warnings.push('文件夹已登记，可以刷新曲库以扫描新增音乐。');
    } else {
      if (indexedCount > locations.length) importReport.warnings.push(`${indexedCount - locations.length} 项索引已保留在曲库，暂未加入播放列表。`);
      if (localEngine) importReport.backendPrepared = true;
      else try {
        checkWritable();
        if (prepareLibraryPaths) {
          const prepared = await prepareLibraryPaths(locations);
          importReport.pending = prepared.pending === true;
          importReport.restartRequired = prepared.restartRequired === true;
        }
        if (importReport.pending) importReport.warnings.push('新目录将在下次开始本地播放时应用。');
        else if (typeof localPlayback.prepareLocations === 'function') {
          const prepared = await localPlayback.prepareLocations({locations});
          importReport.backendPrepared = true;
          if (Array.isArray(prepared?.warnings)) importReport.warnings.push(...prepared.warnings.map(String));
        } else importReport.warnings.push('当前后端未提供路径校验，能否访问音频仍需在播放时确认。');
      } catch (error) {importReport.warnings.push(`音乐索引已保存，本地播放内核尚未确认可访问音频。${error.message}`);}
    }
    return {...libraryMutationResult(update), importReport};
  }
  async function importLibraryPaths(rawPaths, {strictPaths = false} = {}) {
    checkWritable();
    const seen = new Set();
    const regularFiles = [];
    const directories = [];
    for (const entry of rawPaths) {
      const value = string(entry, 'file path');
      if (/[\u0000-\u001f\u007f]/u.test(value) || !path.isAbsolute(value) || (process.platform === 'win32' && /^[\\/]{2}/u.test(value))) {
        if (strictPaths) throw new Error('拖放导入文件路径无效。');
        continue;
      }
      const resolved = path.resolve(value);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const stat = await fs.lstat(resolved);
        if (stat.isSymbolicLink()) continue;
        if (stat.isFile()) {
          await mediaReader.inspect(resolved);
          regularFiles.push(resolved);
        } else if (stat.isDirectory()) {
          await mediaReader.assertDirectory(resolved);
          directories.push(resolved);
        }
      } catch { continue; }
    }
    if (!regularFiles.length && !directories.length) throw new Error('未检测到可导入的本地音频文件或文件夹。');
    const options = {createPlaylist: true};
    if (!regularFiles.length && directories.length === 1) {
      return finalizeLibraryImport('folder', await library.importFolder(directories[0], options));
    }
    if (directories.length && typeof library.importDropped === 'function') {
      return finalizeLibraryImport(regularFiles.length ? 'files' : 'folder',
        await library.importDropped({files: regularFiles, folders: directories}, options));
    }
    if (directories.length) {
      let lastUpdate = null;
      for (const folder of directories) lastUpdate = await library.importFolder(folder, options);
      if (regularFiles.length) lastUpdate = await library.importFiles(regularFiles, options);
      return finalizeLibraryImport(regularFiles.length ? 'files' : 'folder', lastUpdate);
    }
    return finalizeLibraryImport('files', await library.importFiles(regularFiles, options));
  }
  async function journalTracks() {
    try {
      if (typeof getLibraryTracks === 'function') {
        const value = await getLibraryTracks();
        if (Array.isArray(value)) return value;
      }
      if (typeof library?.list === 'function') {
        const listed = await library.list();
        if (Array.isArray(listed?.tracks)) return listed.tracks;
      }
    } catch {return [];}
    return [];
  }
  function journalText(value) {
    return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 500) : '';
  }
  function journalHint(track) {
    const short = journalText(track?.editionShortLabel);
    if (short) return short;
    const display = track?.editionDisplay;
    if (!display || typeof display !== 'object') return null;
    const parts = ['label', 'country', 'catalogNumber'].map(key => journalText(display[key])).filter(Boolean);
    return parts.length ? parts.join(' · ').slice(0, 200) : null;
  }
  function orderedAssets(tracks) {
    const ids = [];
    const seen = new Set();
    for (const track of [...tracks].sort((a, b) => (a.discNumber || 1) - (b.discNumber || 1) || (a.trackNumber || 0) - (b.trackNumber || 0) || String(a.id || '').localeCompare(String(b.id || '')))) {
      if (!isAssetId(track?.assetId) || seen.has(track.assetId)) continue;
      seen.add(track.assetId);
      ids.push(track.assetId);
    }
    return ids;
  }
  function editionMembers(tracks, editionKey) {
    return tracks.filter(track => track?.editionKey === editionKey && !track.editionOrphan && track.editionAmbiguous !== true && track.valid !== false && track.supported !== false && isAssetId(track.assetId));
  }
  function requireJournalWrite() {
    if (!journal || !journalWriteAllowed()) throw journalStoreApi.journalFailure('ERR_JOURNAL_UNAVAILABLE');
  }
  async function journalList(p) {
    const input = journalStoreApi.acceptJournalFields(p, [], ['assetId', 'editionKey', 'orphanedOnly', 'query', 'cursor', 'limit']);
    if (input.assetId != null && !isAssetId(input.assetId)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.editionKey != null && !journalStoreApi.isEditionKey(input.editionKey)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.orphanedOnly != null && typeof input.orphanedOnly !== 'boolean') throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.query != null && (typeof input.query !== 'string' || input.query.length > 200)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.cursor != null && (typeof input.cursor !== 'string' || !input.cursor || input.cursor.length > 512)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.limit != null && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    const tracks = await journalTracks();
    const liveAssetIds = orderedAssets(tracks);
    const query = {liveAssetIds, orphanedOnly: input.orphanedOnly === true};
    if (Object.hasOwn(input, 'cursor')) query.cursor = input.cursor;
    if (Object.hasOwn(input, 'limit')) query.limit = input.limit;
    if (input.assetId) query.assetId = input.assetId;
    if (input.editionKey) query.anyAssetIds = orderedAssets(editionMembers(tracks, input.editionKey));
    if (typeof input.query === 'string' && input.query.trim()) query.query = input.query.trim();
    if (!journal) return {items: [], nextCursor: null, total: 0, available: true, readOnly: true, enabled: journalStoreApi.journalEnabled()};
    return journal.list(query);
  }
  async function journalMark(p, caller) {
    requireJournalWrite();
    if (startingAbx > 0 || !['idle', 'finished', 'failed'].includes(abxPreview?.state?.()?.status ?? 'idle')) {
      throw journalStoreApi.journalFailure('ERR_JOURNAL_UNAVAILABLE', '盲听进行中不允许记录手帐时间锚点。');
    }
    const input = validateMarkPayload(p);
    const state = await player();
    if (!state || state.available !== true || !['playing', 'paused'].includes(state.state) ||
        state.controlUncertain === true || state.stale === true || state.error || state.conflictingSources) {
      throw journalStoreApi.journalFailure('ERR_JOURNAL_ANCHOR_UNVERIFIED', '当前播放状态不稳定，无法证明时间锚点。');
    }
    if (state.generation !== input.generation || state.playbackOccurrence !== input.playbackOccurrence) {
      throw Object.assign(new Error('当前播放已切换，请重新选择时间点。'), {code: 'STILL_CONTEXT_CHANGED'});
    }
    const tracks = await journalTracks();
    const track = tracks.find(item => item.id === input.trackId);
    const activeTrack = state.currentTrack;
    if (!track || !isAssetId(track.assetId) || !activeTrack || activeTrack.assetId !== track.assetId ||
        (activeTrack.subsong ?? 0) !== (track.subsong ?? 0)) {
      throw Object.assign(new Error('目标曲目与当前播放不一致，无法证明时间锚点。'), {code: 'STILL_CONTEXT_CHANGED'});
    }
    const segment = await librarySegment(track.id);
    if (!segment || typeof segment.witness !== 'string' || !segment.witness) {
      throw journalStoreApi.journalFailure('ERR_JOURNAL_ANCHOR_UNVERIFIED', '无法核验当前文件身份，未创建时间锚点。');
    }
    const identityHash = hifiDigest(segment.witness);
    const rangeHash = canonicalRangeHash(segment);
    let positionMs;
    if (input.kind === 'playhead') {
      if (!Number.isFinite(state.position) || state.position < 0) {
        throw journalStoreApi.journalFailure('ERR_JOURNAL_ANCHOR_UNVERIFIED', '当前播放时间不可信。');
      }
      positionMs = Math.round(state.position * 1000);
    } else if (input.kind === 'lyric') {
      if (!lyrics || typeof lyrics.resolve !== 'function') {
        throw journalStoreApi.journalFailure('ERR_JOURNAL_ANCHOR_UNVERIFIED', '歌词服务当前不可用。');
      }
      const doc = await lyrics.resolve({trackId: track.id, force: false});
      if (input.lyricsRevision != null && doc?.revision != null && doc.revision !== input.lyricsRevision) {
        throw Object.assign(new Error('歌词内容已更新，请重新选择歌词行。'), {code: 'STILL_CONTEXT_CHANGED'});
      }
      const line = Array.isArray(doc?.lines) ? doc.lines[input.lineIndex] : null;
      if (!line || !Number.isFinite(line.startMs) || line.startMs < 0) {
        throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT', '未找到对应的歌词行时间。');
      }
      const offsetMs = Number.isFinite(doc.offsetMs) ? doc.offsetMs : 0;
      positionMs = Math.max(0, Math.round(line.startMs + offsetMs));
    } else {
      const evHit = reports.getEvent(caller, input.measurementRef, input.eventIndex);
      if (!evHit || (evHit.trackId && evHit.trackId !== track.id)) {
        throw journalStoreApi.journalFailure('ERR_JOURNAL_ANCHOR_UNVERIFIED', '未找到对应的 PCM 异常事件，请重新运行分析后再选点。');
      }
      const ev = evHit.event;
      const evRate = evHit.sourceRate || (Number.isInteger(track.sampleRate) && track.sampleRate > 0 ? track.sampleRate : null);
      if (Number.isFinite(ev?.timeSec) && ev.timeSec >= 0) {
        positionMs = Math.round(ev.timeSec * 1000);
      } else if (Number.isSafeInteger(ev?.peakFrame) && evRate) {
        positionMs = Math.round((ev.peakFrame / evRate) * 1000);
      } else if (Number.isSafeInteger(ev?.startFrame) && evRate) {
        positionMs = Math.round((ev.startFrame / evRate) * 1000);
      } else {
        throw journalStoreApi.journalFailure('ERR_JOURNAL_ANCHOR_UNVERIFIED', 'PCM 事件缺少有效时间坐标。');
      }
    }
    if (Number.isFinite(state.duration) && state.duration > 0 && positionMs > Math.ceil(state.duration * 1000) + 1000) {
      throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT', '时间锚点超出当前曲目长度。');
    }
    const positionNs = positionMs * 1_000_000;
    const sampleRate = Number.isInteger(state.signalPath?.source?.sampleRate) && state.signalPath.source.sampleRate > 0
      ? state.signalPath.source.sampleRate
      : (Number.isInteger(track.sampleRate) && track.sampleRate > 0 ? track.sampleRate : null);
    const sourceFrame = sampleRate ? Math.round((positionMs / 1000) * sampleRate) : null;
    const playbackSnapshot = journalStoreApi.provePlaybackSnapshot(state, {targetKind: 'track', assetIds: [track.assetId]});
    return anchorRegistry.issue({
      senderId: caller?.id ?? null,
      assetId: track.assetId,
      trackId: track.id,
      subsong: track.subsong ?? 0,
      sourceKind: input.kind,
      positionNs,
      sampleRate,
      sourceFrame,
      identityHash,
      rangeHash,
      playbackSnapshot,
      libraryRevision: revision()
    });
  }
  async function journalSave(p, caller) {
    requireJournalWrite();
    const input = journalStoreApi.acceptJournalFields(p, ['targetKind', 'body'], ['entryId', 'expectedRevision', 'assetId', 'editionKey', 'capturePlayback', 'markRef']);
    if (!['track', 'edition'].includes(input.targetKind)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.capturePlayback != null && typeof input.capturePlayback !== 'boolean') throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.assetId != null && !isAssetId(input.assetId)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.editionKey != null && !journalStoreApi.isEditionKey(input.editionKey)) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
    if (input.markRef != null) {
      if (!isMarkRef(input.markRef) || input.capturePlayback === true || input.entryId || input.targetKind !== 'track') {
        throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
      }
    }
    const body = journalStoreApi.validateJournalBody(input.body);
    const tracks = await journalTracks();
    const liveAssetIds = orderedAssets(tracks);
    if (input.entryId) {
      if (!journalStoreApi.isEntryId(input.entryId) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
      return journal.save({entryId: input.entryId, expectedRevision: input.expectedRevision, targetKind: input.targetKind, body, liveAssetIds});
    }
    let assetIds, titleSnapshot, artistSnapshot, albumSnapshot, editionHint, editionKey;
    if (input.targetKind === 'track') {
      const track = tracks.find(item => item.assetId === input.assetId);
      if (!track) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
      assetIds = [track.assetId];
      titleSnapshot = journalText(track.title);
      artistSnapshot = journalText(track.artist);
      albumSnapshot = journalText(track.album);
      editionHint = journalHint(track);
    } else {
      editionKey = input.editionKey;
      const members = editionMembers(tracks, editionKey);
      assetIds = orderedAssets(members);
      if (assetIds.length > journalStoreApi.MAX_JOURNAL_EDITION_ASSETS) throw journalStoreApi.journalFailure('ERR_JOURNAL_LIMIT');
      if (!assetIds.length) throw journalStoreApi.journalFailure('ERR_STILL_BAD_INPUT');
      titleSnapshot = journalText(members.find(item => journalText(item.album))?.album) || journalText(members[0]?.title);
      artistSnapshot = journalText(members.find(item => journalText(item.albumArtist))?.albumArtist) || journalText(members.find(item => journalText(item.artist))?.artist);
      albumSnapshot = titleSnapshot;
      editionHint = members.map(journalHint).find(Boolean) || null;
    }
    let playbackSnapshot = null;
    let anchor = null;
    let reservedMarkRef = null;
    if (input.markRef) {
      const marked = anchorRegistry.reserve(input.markRef, {senderId: caller?.id ?? null, assetId: assetIds[0]});
      if (!marked) {
        throw Object.assign(new Error('时间锚点已过期、正在使用或与当前曲目不匹配，请重新选点或保留正文后放弃时间点。'), {code: 'ERR_JOURNAL_ANCHOR_EXPIRED'});
      }
      reservedMarkRef = input.markRef;
      const currentSeg = await librarySegment(marked.trackId).catch(() => null);
      if (!currentSeg || !currentSeg.witness || hifiDigest(currentSeg.witness) !== marked.identityHash ||
          canonicalRangeHash(currentSeg) !== marked.rangeHash) {
        anchorRegistry.commit(reservedMarkRef);
        throw Object.assign(new Error('目标文件或分轨范围已改变，时间锚点已失效。'), {code: 'ERR_JOURNAL_ANCHOR_CHANGED'});
      }
      playbackSnapshot = marked.playbackSnapshot;
      anchor = {
        assetId: marked.assetId,
        subsong: marked.subsong,
        sourceKind: marked.sourceKind,
        positionNs: marked.positionNs,
        sampleRate: marked.sampleRate,
        sourceFrame: marked.sourceFrame,
        identityHash: marked.identityHash,
        rangeHash: marked.rangeHash,
        createdAt: marked.createdAt
      };
    } else if (input.capturePlayback === true) {
      let state = null;
      try {state = await player();} catch {state = null;}
      playbackSnapshot = journalStoreApi.provePlaybackSnapshot(state, {targetKind: input.targetKind, assetIds, editionKey});
    }
    try {
      const saved = await journal.save({targetKind: input.targetKind, assetIds, titleSnapshot, artistSnapshot, albumSnapshot, editionHint, body, playbackSnapshot, anchor, liveAssetIds});
      if (reservedMarkRef) anchorRegistry.commit(reservedMarkRef);
      return saved;
    } catch (error) {
      if (reservedMarkRef) anchorRegistry.release(reservedMarkRef);
      throw error;
    }
  }
  async function journalReplay(p) {
    requireJournalWrite();
    if (startingAbx > 0 || !['idle', 'finished', 'failed'].includes(abxPreview?.state?.()?.status ?? 'idle')) {
      throw journalStoreApi.journalFailure('ERR_JOURNAL_UNAVAILABLE', '盲听进行中不允许手帐复听。');
    }
    const input = validateReplayPayload(p);
    const anchor = await journal.getAnchor(input.entryId);
    if (!anchor) throw journalStoreApi.journalFailure('ERR_JOURNAL_NOT_FOUND', '未找到该手帐的时间锚点。');
    if (anchor.revision !== input.expectedRevision) throw journalStoreApi.journalFailure('ERR_JOURNAL_REVISION');
    const state = await player();
    if (!state || state.available !== true || !['playing', 'paused'].includes(state.state) ||
        state.controlUncertain === true || state.stale === true) {
      throw Object.assign(new Error('当前未在可复听的本地播放状态。'), {code: 'STILL_CONTEXT_CHANGED'});
    }
    if (state.generation !== input.generation || state.playbackOccurrence !== input.playbackOccurrence) {
      throw Object.assign(new Error('当前播放已切换，请刷新后重试复听。'), {code: 'STILL_CONTEXT_CHANGED'});
    }
    const tracks = await journalTracks();
    const activeTrack = state.currentTrack;
    const track = tracks.find(item => item.assetId === anchor.assetId && (item.subsong ?? 0) === anchor.subsong);
    if (!track || !activeTrack || activeTrack.assetId !== anchor.assetId || (activeTrack.subsong ?? 0) !== anchor.subsong) {
      throw Object.assign(new Error('当前播放曲目与该时间锚点不一致。'), {code: 'STILL_CONTEXT_CHANGED'});
    }
    const segment = await librarySegment(track.id);
    if (!segment || !segment.witness || hifiDigest(segment.witness) !== anchor.identityHash ||
        canonicalRangeHash(segment) !== anchor.rangeHash) {
      throw Object.assign(new Error('目标文件或分轨范围已改变，已保留手帐文字但拒绝复听。'), {code: 'STILL_BOOKMARK_CHANGED'});
    }
    const targetSec = computeReplayTargetSec(anchor, input.preRollMs);
    if (Number.isFinite(state.duration) && state.duration > 0 && targetSec > state.duration + 0.5) {
      throw Object.assign(new Error('锚点时间超出当前曲目长度。'), {code: 'STILL_BOOKMARK_CHANGED'});
    }
    // Re-verify write/ABX eligibility immediately before dispatching the occurrence-bound seek.
    requireJournalWrite();
    if (startingAbx > 0 || !['idle', 'finished', 'failed'].includes(abxPreview?.state?.()?.status ?? 'idle')) {
      throw journalStoreApi.journalFailure('ERR_JOURNAL_UNAVAILABLE', '盲听进行中不允许手帐复听。');
    }
    // Controlled seek on active occurrence: NEVER auto-switches DAC, PEQ, SRC, or volume.
    const nextState = await playback.commandForCurrentSource(
      'local',
      input.generation,
      'seek',
      {position: targetSec, playbackOccurrence: input.playbackOccurrence}
    ).catch(attachRecoveryGen);
    if (nextState?.playbackOccurrence && nextState.playbackOccurrence !== input.playbackOccurrence) {
      throw Object.assign(new Error('当前播放已在复听前切换到下一曲，请重新核对。'), {code: 'STILL_CONTEXT_CHANGED'});
    }
    emit('player', nextState);
    return {
      replayed: true,
      targetSec,
      preRollMs: input.preRollMs,
      recordedSnapshot: anchor.playbackSnapshot,
      state: nextState
    };
  }
  async function journalDelete(p) {
    requireJournalWrite();
    const input = journalStoreApi.acceptJournalFields(p, ['entryId', 'expectedRevision']);
    return journal.delete(input);
  }
  async function journalExport(p) {
    const rt = getRuntimeState();
    if (!journal || !journalStoreApi.journalEnabled() || smokeMode || rt.smoke || rt.smokeMode || rt.fatal || rt.shuttingDown || rt.shutdown) {
      throw journalStoreApi.journalFailure('ERR_JOURNAL_UNAVAILABLE');
    }
    const input = journalStoreApi.acceptJournalFields(p, ['format', 'scope'], ['entryId']);
    const tracks = await journalTracks();
    const choose = showSaveDialog ?? (options => dialog.showSaveDialog(window?.(), options));
    return journal.exportJournal(input, {chooser: choose, liveAssetIds: orderedAssets(tracks)});
  }
  const h = {
    'app:safeOwnedExitStatus': async p => {
      validateSafeOwnedExitPayload(p);
      return typeof getSafeOwnedExitTarget === 'function' ? getSafeOwnedExitTarget() : {available: false, refused: true,
        code: 'STILL_BACKEND_OWNERSHIP_UNVERIFIED', reason: '未找到本次应用创建记录与实时身份均可核验的后台。', selectionToken: null, target: null};
    },
    'app:safeOwnedExit': async p => {
      const selection = validateSafeOwnedExitPayload(p, true);
      if (typeof requestSafeOwnedExit !== 'function') throw new Error('无法核验遗留后台归属；安全退出操作未启用。');
      return requestSafeOwnedExit(selection);
    },
    'app:bootstrap': async () => {
      const sources = await sourceStatus();
      const lyricsState = await lyrics?.initialize?.();
      return {library: await snapshot(), player: await player(), settings: settings.get(), ...sources,
        resumeBookmark: persistUIState && resumeBookmark ? await resumeBookmark.view(library) : null,
        ...(lyricsState?.warning ? {lyricsWarning: '歌词状态只读，已保留原文件。暂时无法保存绑定和偏移。'} : {}),
        capabilities: {...(localEngine ? {engine: 'GStreamer', transport: 'owned-stdio'} : {}), nativeDialogs: true,
          ...(typeof localPlayback.capabilities === 'function' ? await localPlayback.capabilities() : {}),
          persistUIState, exportDiagnostics: persistUIState && typeof exportDiagnostics === 'function', externalLyrics: true,
          stftEnabled: Boolean(stftEnabled), reportExportEnabled: Boolean(reportExportEnabled),
          abxAlignmentEnabled: Boolean(abxAlignmentEnabled),
          trustedLoudnessCacheEnabled: Boolean(trustedLoudnessCacheEnabled),
          dspGaplessEnabled: Boolean(dspGaplessEnabled),
          abLoopEnabled: Boolean(abLoopEnabled),
          journalEnabled: journalStoreApi.journalEnabled(),
          deemphasisEnabled: Boolean(deemphasisEnabled),
          peqEnabled: Boolean(peqEnabled),
          spectrum: spectrumSupported === true},
        safeOwnedExit: {label: '安全退出遗留后台', ...await h['app:safeOwnedExitStatus']({})}, version};
    },
    'source:status': sourceStatus,
    'app:exportDiagnostics': async p => {
      if (!exportDiagnostics || !persistUIState) throw new Error('此运行模式不提供诊断保存。');
      const input = record(p ?? {});
      if (Reflect.ownKeys(input).some(key => key !== 'layout')) throw new Error('诊断保存不接受路径或额外参数。');
      const layout = Object.hasOwn(input, 'layout') ? validateDiagnosticLayout(Object.getOwnPropertyDescriptor(input, 'layout')?.value) : undefined;
      return exportDiagnostics(layout ? {layout} : {});
    },
    'backend:retry': async () => {
      if (!retryBackend) throw new Error('此运行模式不提供后端启动。');
      playbackContext.invalidate();
      const result = await retryBackend();
      const value = await sourceStatus(); emit('source', value);
      if (!result.available && result.error) throw new Error(result.error);
      return value;
    },
    'library:list': snapshot,
    'library:watchStatus': (p = {}, caller) => {
      fields(p, [], ['cursor', 'limit']);
      return libraryWatcher?.status(p, caller) || {enabled: false, revision: library.getSnapshotState?.().revision ?? 0,
        sequence: 0, items: [], nextCursor: null};
    },
    'edition:listOverrides': (p = {}, caller) => library.listOverrides(p, caller),
    'edition:updateOverride': mutateLibrary(p => {
      needLibraryWrite();
      return runEditionEdit(guard => library.updateOverride(p, guard));
    }),
    'library:setPreEmphasisOverride': async p => {
      const allowed = () => {
        const state = getRuntimeState();
        return persistUIState && pre.enabled() && unrestricted(state) && !state.restricted && !state.closing && !state.closed;
      };
      if (!allowed()) throw pre.conflict();
      const result = await library.setPreEmphasisOverride(pre.validateInput(p), allowed);
      return {...result, library: libraryMutationResult(result.library)};
    },
    'library:relocatePreview': (p, caller) => {
      needLibraryWrite();
      return libraryRelocate.preview(p, caller);
    },
    'library:relocateApply': async (p, caller) => {
      needLibraryWrite();
      const res = await libraryRelocate.submit(p, caller);
      if (Array.isArray(res?.movedPairs) && res.movedPairs.length && typeof lyrics?.migrateRelocatedTracks === 'function') {
        await lyrics.migrateRelocatedTracks(res.movedPairs).catch(err => {
          const code = typeof err?.code === 'string' ? err.code : 'ERR_LYRICS_RELOCATE_MIGRATE';
          try { runtimeLog?.record?.('lyrics-relocate-migration', {code}); } catch {}
        });
      }
      return res;
    },
    'library:quality': p => {
      if (p && typeof p === 'object' && !Array.isArray(p) && p.scope === 'edition-comparison') {
        const {leftEditionKey, rightEditionKey, cursor, limit, libraryRevision: reqRev} = validateEditionComparisonInput(p);
        return (async () => {
          const startSnap = library.getSnapshotState?.() || {};
          const listed = await library.list?.();
          const startLibRev = Number.isSafeInteger(startSnap.revision)
            ? startSnap.revision
            : (Number.isSafeInteger(listed?.revision) ? listed.revision : null);
          const startRev = captureEvidenceRevision({libraryRevision: reqRev ?? startLibRev});
          const allTracks = Array.isArray(listed?.tracks) ? listed.tracks : [];
          const leftTracks = allTracks.filter(t => t && !t.editionOrphan && t.editionKey === leftEditionKey);
          const rightTracks = allTracks.filter(t => t && !t.editionOrphan && t.editionKey === rightEditionKey);
          const canReadDb = Boolean(persistUIState && analysisStore && typeof analysisStore.editionMetrics === 'function' && !library.getStatus?.().readOnly);
          const dbData = canReadDb
            ? await analysisStore.editionMetrics([leftEditionKey, rightEditionKey])
            : {tracks: {}, albums: {}, storageStatus: persistUIState && !library.getStatus?.().readOnly ? 'unavailable' : 'read-only'};
          const endSnap = library.getSnapshotState?.() || {};
          const endLibRev = Number.isSafeInteger(endSnap.revision) ? endSnap.revision : startLibRev;
          const revCheck = verifyEvidenceRevision(startRev, {libraryRevision: endLibRev});
          return buildEditionComparison({
            leftEditionKey,
            rightEditionKey,
            leftTracks,
            rightTracks,
            leftAlbumMeasurement: dbData?.albums?.[leftEditionKey] || null,
            rightAlbumMeasurement: dbData?.albums?.[rightEditionKey] || null,
            trackMetricsById: dbData?.tracks || {},
            cursor,
            limit,
            storageStatus: dbData?.storageStatus || 'ready',
            unavailableReason: dbData?.unavailableReason ?? null,
            evidenceState: revCheck.evidenceState,
            retryRequired: revCheck.retryRequired,
            libraryRevision: endLibRev
          });
        })();
      }
      const params = qualityInput(p);
      if (!persistUIState || library.getStatus?.().readOnly) {
        return {...emptyQuality(), storageStatus: 'read-only', unavailableReason: 'ERR_ANALYSIS_READ_ONLY'};
      }
      if (!analysisStore) {
        return {...emptyQuality(), storageStatus: 'unavailable', unavailableReason: 'ERR_ANALYSIS_UNAVAILABLE'};
      }
      return analysisStore.quality(params);
    },
    'library:requestCovers': payload => {
      if (!Array.isArray(payload.trackIds) || payload.trackIds.length > 128) throw new Error('Invalid visible cover request');
      for (const track of libraryView.getTracks(ids(payload.trackIds))) decorateTrack?.(track, {priority: false});
    },
    'library:import': async p => {
      if (!['files', 'folder'].includes(p.kind)) throw new Error('Choose files or folder import');
      const extensions = [...require('./library').AUDIO_EXTENSIONS].map(extension => extension.slice(1));
      const result = await dialog.showOpenDialog(window(), p.kind === 'folder' ? {title: '导入音乐文件夹', properties: ['openDirectory']} : {title: '导入音乐', properties: ['openFile', 'multiSelections'], filters: [{name: '音乐', extensions} ]});
      if (result.canceled || !result.filePaths.length) return libraryReturnsDeltas ? null : snapshot();
      return importLibraryPaths(result.filePaths);
    },
    'library:importDropped': async p => {
      const input = record(p);
      if (Reflect.ownKeys(input).some(key => key !== 'paths')) throw new Error('拖放导入不接受额外参数。');
      const rawPaths = Object.getOwnPropertyDescriptor(input, 'paths')?.value;
      if (!Array.isArray(rawPaths) || !rawPaths.length || rawPaths.length > 5000) throw new Error('未检测到可导入的本地文件。');
      return importLibraryPaths(rawPaths, {strictPaths: true});
    },
    'library:refresh': mutateLibrary(() => library.refresh()),
    'library:remove': mutateLibrary(async p => {
      const removed = ids(p.ids), result = await library.remove(removed);
      if (persistUIState && resumeBookmark) {
        if (localPlayback.discardRemovedTracks) await localPlayback.discardRemovedTracks(removed);
        else await resumeBookmark.clear(id => removed.includes(id));
      }
      return result;
    }),
    'library:reveal': p => library.reveal(string(p.id)),
    'playlist:importM3U8': async p => {
      hifiInput(p, []);
      checkPlaylistWrite();
      const {canceled, filePaths} = await dialog.showOpenDialog(window(), {title: '导入 M3U8 播放列表', properties: ['openFile'],
        filters: [{name: 'M3U8 / M3U', extensions: ['m3u8', 'm3u']}]});
      if (canceled) return null;
      checkPlaylistWrite();
      const imported = await library.importM3U8(filePaths?.[0], checkPlaylistWrite);
      return {...imported, library: imported.library.kind === 'library-delta' ? await snapshot() : libraryMutationResult(imported.library)};
    },
    'playlist:exportM3U8': async p => {
      const playlistId = string(hifiInput(p, ['playlistId']).playlistId);
      checkPlaylistWrite();
      const playlist = getLibraryPlaylist ? await getLibraryPlaylist(playlistId) : (await library.list()).playlists.find(item => item.id === playlistId);
      if (!playlist) throw new Error('播放列表不存在。');
      const name = playlist.name.replace(/[\p{Cc}<>:"/\\|?*]/gu, '_').slice(0, 120);
      const {canceled, filePath} = await dialog.showSaveDialog(window(), {title: '导出 M3U8 播放列表', defaultPath: `${name}.m3u8`,
        filters: [{name: 'M3U8', extensions: ['m3u8']}]});
      if (canceled) return {saved: false, filePath: '', exportedCount: 0, missingCount: 0};
      checkPlaylistWrite();
      return library.exportM3U8(playlistId, filePath, checkPlaylistWrite);
    },
    'playlist:create': mutateLibrary(p => library.createPlaylist(string(p.name, 'playlist name'))),
    'playlist:rename': mutateLibrary(p => library.renamePlaylist(string(p.id), string(p.name, 'playlist name'))),
    'playlist:delete': mutateLibrary(p => library.deletePlaylist(string(p.id))),
    'playlist:setTracks': mutateLibrary(p => library.setPlaylistTracks(string(p.id), ids(p.trackIds))),
    'playlist:addTracks': mutateLibrary(p => library.addPlaylistTracks(string(p.id), ids(p.trackIds))),
    'playlist:removeTracks': mutateLibrary(p => library.removePlaylistTracks(string(p.id), ids(p.trackIds))),
    'playlist:removeItem': mutateLibrary(p => {
      const index = numeric(p.index, 0, 1000000, 'playlist index');
      if (!Number.isInteger(index)) throw new Error('Playlist index must be an integer');
      return library.removePlaylistItem(string(p.id), index);
    }),
    'playlist:moveItem': mutateLibrary(p => {
      const fromIndex = numeric(p.fromIndex, 0, 1000000, 'source playlist index');
      const toIndex = numeric(p.toIndex, 0, 1000000, 'destination playlist index');
      if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) throw new Error('Playlist indices must be integers');
      return library.movePlaylistItem(string(p.id), fromIndex, toIndex);
    }),
    'player:state': player,
    'library:continuityPreview': async p => {
      const input = hifiInput(p ?? {}, [], ['editionKey', 'trackIds']);
      const listResult = library.list?.();
      const allTracks = Array.isArray(listResult?.tracks) ? listResult.tracks : [];
      const snap = library.getSnapshotState?.() || {};
      const startLibraryRevision = Number.isSafeInteger(snap.revision)
        ? snap.revision
        : (Number.isSafeInteger(listResult?.revision) ? listResult.revision : null);
      let selected = [];
      let requestedCount = 0;
      if (Array.isArray(input.trackIds)) {
        const listIds = ids(input.trackIds);
        requestedCount = listIds.length;
        const byId = new Map(allTracks.map(t => [t.id, t]));
        selected = listIds.slice(0, 100).map(id => byId.get(id) || {id, missing: true});
      } else if (typeof input.editionKey === 'string' && input.editionKey.trim()) {
        const key = input.editionKey.trim();
        const editionTracks = allTracks.filter(t => t.editionKey === key).sort(compareAuthoritativeTrackOrder);
        requestedCount = editionTracks.length;
        selected = editionTracks.slice(0, 100);
      } else {
        throw Object.assign(new Error('请提供 editionKey 或 trackIds 以预检连续性。'), {code: 'ERR_STILL_BAD_INPUT'});
      }
      const peek = typeof localPlayback?.peekContinuityState === 'function'
        ? localPlayback.peekContinuityState()
        : null;
      const details = peek || (typeof localPlayback?.audioDetails === 'function'
        ? await localPlayback.audioDetails().catch(() => null) : null);
      const state = peek
        ? {output: peek.output, endLatch: peek.endLatch, playbackOccurrence: peek.playbackOccurrence}
        : (typeof playback?.getState === 'function' ? await playback.getState().catch(() => null) : null);
      const processingDigestOf = src => hifiDigest({
        deemphasisPolicy: src?.deemphasisPolicy ?? 'detect-only',
        peqActive: Boolean(src?.peqActive),
        peq: src?.peq ?? null,
        pcmPreferences: src?.pcmPreferences ?? null
      });
      const startProcessingDigest = processingDigestOf(details);
      const startOutputRevision = Number.isSafeInteger(details?.outputRevision)
        ? details.outputRevision
        : (typeof localPlayback?.outputRevision === 'function' ? localPlayback.outputRevision() : null);
      const startRev = captureEvidenceRevision({
        libraryRevision: startLibraryRevision,
        outputRevision: startOutputRevision,
        processingDigest: startProcessingDigest
      });
      const resolvedTracks = await Promise.all(selected.map(async track => {
        if (!track || track.missing === true) return track;
        const baseFlags = (track.valid === false || track.supported === false) ? {unplayable: true} : {};
        if (typeof library.resolveGStreamerLocation === 'function' && (/\.cue$/iu.test(track.path || '') || (Number.isInteger(track.subsong) && track.subsong > 0))) {
          try {
            const seg = await library.resolveGStreamerLocation({path: track.path, subsong: track.subsong ?? 0});
            if (seg && typeof seg.path === 'string') {
              return {
                ...track,
                ...baseFlags,
                resolvedPath: seg.path,
                resolvedUri: seg.uri ?? null,
                resolvedWitness: seg.witness ?? null,
                ...(seg.sampleRange ? {sampleRange: seg.sampleRange} : {}),
                ...(Number.isSafeInteger(seg.startNs) ? {startNs: seg.startNs} : {}),
                ...(Number.isSafeInteger(seg.stopNs) ? {stopNs: seg.stopNs} : {})
              };
            }
          } catch {
            return {...track, ...baseFlags, resolveFailed: true};
          }
        }
        return Object.keys(baseFlags).length ? {...track, ...baseFlags} : track;
      }));
      const endSnap = library.getSnapshotState?.() || {};
      const endLibraryRevision = Number.isSafeInteger(endSnap.revision) ? endSnap.revision : startLibraryRevision;
      const endOutputRevision = typeof localPlayback?.outputRevision === 'function'
        ? localPlayback.outputRevision()
        : startOutputRevision;
      const endPeek = typeof localPlayback?.peekContinuityState === 'function' ? localPlayback.peekContinuityState() : null;
      const endProcessingDigest = endPeek ? processingDigestOf(endPeek) : startProcessingDigest;
      const revCheck = verifyEvidenceRevision(startRev, {
        libraryRevision: endLibraryRevision,
        outputRevision: endOutputRevision,
        processingDigest: endProcessingDigest
      });
      const dspGaplessOn = typeof details?.dspGaplessEnabled === 'boolean'
        ? details.dspGaplessEnabled
        : (typeof details?.capabilities?.dspGaplessEnabled === 'boolean' ? details.capabilities.dspGaplessEnabled : true);
      const activeEndLatch = state?.endLatch?.mode && state.endLatch.mode !== 'off' ? state.endLatch : null;
      const endLatchTrackId = activeEndLatch?.terminalTrackId ?? null;
      let endLatchIndex = null;
      if (activeEndLatch && Number.isInteger(activeEndLatch.terminalIndex) &&
          activeEndLatch.terminalIndex >= 0 && activeEndLatch.terminalIndex < resolvedTracks.length &&
          (!endLatchTrackId || resolvedTracks[activeEndLatch.terminalIndex]?.id === endLatchTrackId)) {
        endLatchIndex = activeEndLatch.terminalIndex;
      }
      return buildContinuityPreview({
        tracks: resolvedTracks,
        requestedCount,
        output: details?.selection ?? state?.output ?? null,
        negotiated: details?.capabilities ?? null,
        pcmPreferences: details?.pcmPreferences ?? null,
        deemphasisPolicy: details?.deemphasisPolicy ?? 'detect-only',
        peqActive: Boolean(details?.peqActive),
        peqConfigured: Boolean(details?.peq),
        continuousSrcEnabled: continuousSrcCueEnabled(),
        dspGaplessEnabled: dspGaplessOn,
        endLatchTrackId,
        endLatchIndex,
        libraryRevision: startLibraryRevision,
        outputRevision: startOutputRevision,
        evidenceState: revCheck.evidenceState,
        retryRequired: revCheck.retryRequired
      });
    },
    'player:endLatch': mutatePlayer(p => {
      const {mode, generation, playbackOccurrence} = hifiInput(p, ['mode'], ['generation', 'playbackOccurrence']);
      if (!persistUIState || !['off', 'track', 'album', 'work'].includes(mode) ||
          (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 0)) ||
          (playbackOccurrence !== undefined && (typeof playbackOccurrence !== 'string' || !/^[a-f0-9]{64}$/.test(playbackOccurrence))))
        throw new TypeError('播完即停请求无效。');
      return playback.setEndLatch({mode, generation, playbackOccurrence});
    }),
    'player:recoverPaused': mutatePlayer(p => {
      const state = getRuntimeState(), libStatus = library?.getStatus?.();
      if (!persistUIState || !unrestricted(state) || state.smoke || state.smokeMode || state.recovery || state.recovered ||
          state.restricted || state.closing || state.closed || libStatus?.readOnly || libStatus?.recovered) {
        throw Object.assign(new Error('当前模式不允许执行暂停恢复操作。'), {code: 'ERR_RECOVERY_RESTRICTED'});
      }
      const request = validateRecoverPausedPayload(p);
      if (typeof playback.recoverPaused !== 'function') {
        throw Object.assign(new Error('当前播放引擎不支持暂停恢复路线选择。'), {code: 'STILL_GSTREAMER_UNAVAILABLE'});
      }
      if (typeof playback.canRecoverPaused === 'function') playback.canRecoverPaused(request);
      if (request.action !== 'keep-paused' && mayAcquireExclusive()) hifiBatch.yieldForExclusive('exclusive-playback');
      return Promise.resolve(playback.recoverPaused(request)).then(res => { syncBatchExclusive(); return res; }, err => { syncBatchExclusive(); attachRecoveryGen(err); });
    }),
    'player:abLoop': async p => {
      const state = getRuntimeState(), libStatus = library?.getStatus?.();
      if (!persistUIState || state.fatal || state.shuttingDown || state.shutdown || state.readOnly ||
          state.smoke || state.smokeMode || state.recovery || state.recovered || libStatus?.readOnly || libStatus?.recovered) {
        throw Object.assign(new Error('当前模式已禁用 A-B 循环。'), {code: 'ERR_AB_LOOP_UNSUPPORTED'});
      }
      if (!abLoopEnabled) {
        throw Object.assign(new Error('当前配置未启用 A-B 循环。'), {code: 'ERR_AB_LOOP_UNSUPPORTED'});
      }
      const request = sanitizeAbLoopPayload(p);
      if (typeof playback.abLoop !== 'function') {
        throw Object.assign(new Error('当前播放引擎不支持 A-B 循环。'), {code: 'ERR_AB_LOOP_UNSUPPORTED'});
      }
      const result = publicAbLoopResult(await playback.abLoop(request));
      emit('player', await player());
      return result;
    },
    'player:resumeBookmark': mutatePlayer(async p => {
      if (!persistUIState || !resumeBookmark) throw new Error('当前模式无法续听。');
      const {bookmarkRevision} = hifiInput(p, ['bookmarkRevision']);
      if (!Number.isSafeInteger(bookmarkRevision) || bookmarkRevision < 1) throw new TypeError('续听修订号无效。');
      if (mayAcquireExclusive()) hifiBatch.yieldForExclusive('exclusive-playback');
      let restoreEndMode = null;
      const result = await playback.play({source: 'local', prepare: async context => {
        await library.recoverBookmarks?.();
        const revision = library.getSnapshotState?.().revision;
        const {track, row, listeningContext} = await resumeBookmark.resolve(library, bookmarkRevision);
        context.check();
        const verifyResume = () => {
          if (library.getSnapshotState?.().revision !== revision || library.getStatus?.().readOnly) {
            throw Object.assign(new Error('The library changed during resume.'), {code: 'STILL_CONTEXT_CHANGED'});
          }
        };
        verifyResume();
        if (listeningContext && Array.isArray(listeningContext.tracks) && listeningContext.tracks.length > 0) {
          restoreEndMode = listeningContext.endMode === 'work' ? 'work' : null;
          const locations = listeningContext.tracks.map(member => checkedLocation(member, member.id));
          return {
            locations,
            startIndex: listeningContext.currentIndex,
            playlistName: listeningContext.work || undefined,
            resumeBookmark: row,
            verifyResume
          };
        }
        restoreEndMode = null;
        return {locations: [checkedLocation(track, row.trackId)], resumeBookmark: row, verifyResume};
      }}).finally(syncBatchExclusive);
      if (restoreEndMode === 'work' && typeof playback.setEndLatch === 'function') {
        const boundGen = Number.isSafeInteger(result?.generation) && result.generation >= 0 ? result.generation : undefined;
        if (boundGen !== undefined) {
          try {
            return await playback.setEndLatch({
              mode: 'work',
              generation: boundGen,
              ...(typeof result?.playbackOccurrence === 'string' ? {playbackOccurrence: result.playbackOccurrence} : {})
            });
          } catch {
            return result;
          }
        }
      }
      return result;
    }),
    'player:play': mutatePlayer(async p => {
      const {source = 'local'} = p;
      if (source !== 'local') throw new Error('Invalid playback source');
      if (Object.hasOwn(p, 'selectionToken')) {
        const value = key => Object.getOwnPropertyDescriptor(p, key)?.value;
        const selectionToken = value('selectionToken'), index = value('itemIndex'), generation = value('generation');
        const override = Object.hasOwn(p, 'filterPolicyOverride') ? value('filterPolicyOverride') : undefined;
        if (Reflect.ownKeys(p).some(key => !['source', 'selectionToken', 'itemIndex', 'generation', 'filterPolicyOverride'].includes(key)) ||
            typeof selectionToken !== 'string' || !/^local-select:[a-f0-9]{64}$/.test(selectionToken) ||
            !Number.isInteger(index) || index < 0 || index >= 500 || !Number.isSafeInteger(generation) || generation < 0 ||
            (override !== undefined && override !== 'bypass-once' && override !== 'same-rate-once')) {
          throw new Error('当前播放列表选择参数无效。');
        }
        try {
          if (mayAcquireExclusive()) hifiBatch.yieldForExclusive('exclusive-playback');
          return await playback.commandForCurrentSource('local', generation, 'selectPlaybackContext',
            {selectionToken, index, ...(override ? {filterPolicyOverride: override} : {})});
        } catch (error) {
          if (error?.code === 'ERR_PCM_COMBINATION_UNVERIFIED' && !Number.isSafeInteger(error.generation)) {
            const latest = typeof playback.currentGeneration === 'function' ? playback.currentGeneration() : null;
            if (Number.isSafeInteger(latest) && latest >= 0) error.generation = latest;
          }
          throw error;
        } finally {
          syncBatchExclusive();
        }
      }
      if (Object.hasOwn(p, 'album') || Object.hasOwn(p, 'collection')) throw new Error('本地播放不支持集合上下文参数。');
      if (mayAcquireExclusive()) hifiBatch.yieldForExclusive('exclusive-playback');
      const workMode = Object.hasOwn(p, 'workMode') ? p.workMode : undefined;
      if (workMode !== undefined && workMode !== 'work' && workMode !== 'from-current') {
        throw new TypeError('作品播放模式无效。');
      }
      const requestedEndLatch = Object.hasOwn(p, 'endLatch') ? p.endLatch : undefined;
      if (requestedEndLatch !== undefined && requestedEndLatch !== 'work') {
        throw new TypeError('播放终点模式无效。');
      }
      let skippedCount = 0;
      const playPromise = playback.play({source, prepare: async context => {
      const selected = string(p.trackId);
      const override = Object.hasOwn(p, 'filterPolicyOverride') ? p.filterPolicyOverride : undefined;
      if (override !== undefined && override !== 'bypass-once' && override !== 'same-rate-once')
        throw new TypeError('单次滤波策略无效。');
      if (workMode) {
        const snap = await snapshot();
        const allTracks = Array.isArray(snap?.tracks) ? snap.tracks : [];
        const byId = new Map(allTracks.map(item => [item?.id, item]));
        if (!byId.has(selected)) throw new Error('Selected track not found');
        const unit = resolveEditionWorkUnit(allTracks, selected);
        if (!unit || !unit.members.length) throw new Error('当前曲目缺少作品元数据，无法按作品单元播放。');
        const startMemberIdx = workMode === 'work' ? 0 : unit.startIndexInUnit;
        const resolvedMembers = await Promise.all(unit.members.map(async member => {
          const fromLib = typeof library.getTrack === 'function' ? await library.getTrack(member.trackId) : null;
          return fromLib || byId.get(member.trackId) || null;
        }));
        context.check();
        checkedLocation(resolvedMembers[startMemberIdx], unit.members[startMemberIdx]?.trackId);
        const playable = [];
        let startIndex = 0;
        for (let i = 0; i < resolvedMembers.length; i++) {
          const fullTrack = resolvedMembers[i];
          if (!fullTrack || fullTrack.valid === false || fullTrack.supported === false) { skippedCount++; continue; }
          if (i === startMemberIdx) startIndex = playable.length;
          try { playable.push(playbackLocation(fullTrack, Boolean(localEngine))); }
          catch { skippedCount++; }
        }
        if (!playable.length) throw new Error('当前作品下没有可播放的乐章。');
        return {locations: playable, startIndex, playlistName: unit.work, ...(override ? {filterPolicyOverride: override} : {})};
      }
      if (Object.hasOwn(p, 'libraryOrder')) {
        const prepared = await prepareIndexedPlayback(p, context, selected);
        skippedCount = prepared.skippedCount;
        return {...prepared, ...(override ? {filterPolicyOverride: override} : {})};
      }
      let order = p.trackIds;
      let playlistName;
      if (p.playlistId && (!order || localEngine)) {
        const playlist = getLibraryPlaylist ? await getLibraryPlaylist(string(p.playlistId)) : (await snapshot()).playlists.find(item => item.id === string(p.playlistId));
        if (!playlist && !order) throw new Error('Playlist not found');
        order ||= playlist.trackIds;
        playlistName = playlist?.name;
      }
      order = order ? ids(order) : [selected];
      const selectedIndex = p.startIndex == null ? order.indexOf(selected) : numeric(p.startIndex, 0, Math.max(order.length - 1, 0), 'playback start index');
      if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || order[selectedIndex] !== selected) throw new Error('Selected track is absent from playback order at the chosen index');
      // Validate the chosen occurrence strictly, retaining missing entries in the library.
      const playable = [], resolved = await Promise.all(order.map(id => library.getTrack(id)));
      context.check();
      checkedLocation(resolved[selectedIndex], selected);
      let startIndex = 0;
      for (let index = 0; index < resolved.length; index++) {
        const track = resolved[index];
        if (!track || track.valid === false || track.supported === false) {skippedCount++; continue;}
        if (index === selectedIndex) startIndex = playable.length;
        try { playable.push(playbackLocation(track, Boolean(localEngine))); }
        catch { skippedCount++; }
      }
      return {locations: playable, startIndex, ...(localEngine && playlistName ? {playlistName} : {}),
        ...(override ? {filterPolicyOverride: override} : {})};
      }});
      const played = await playPromise.finally(syncBatchExclusive);
      if (requestedEndLatch === 'work' && typeof playback.setEndLatch === 'function') {
        const boundGen = Number.isSafeInteger(played?.generation) && played.generation >= 0 ? played.generation : undefined;
        if (boundGen !== undefined) {
          try {
            const armed = await playback.setEndLatch({
              mode: 'work',
              generation: boundGen,
              ...(typeof played?.playbackOccurrence === 'string' ? {playbackOccurrence: played.playbackOccurrence} : {})
            });
            return {...armed, skippedCount};
          } catch {
            return {...played, skippedCount};
          }
        }
      }
      return {...played, skippedCount};
    }),
    'player:context': async p => {
      const input = record(p), source = Object.getOwnPropertyDescriptor(input, 'source')?.value;
      if (Reflect.ownKeys(input).some(key => key !== 'source') || source !== 'local') throw new Error('Invalid playback context source');
      const result = await playbackContext.read(source);
      if (getRuntimeState().readOnly && result.capabilities.select) {
        const {selectionToken: _selectionToken, ...context} = result;
        return {...context, capabilities: {...result.capabilities, select: false}};
      }
      return result;
    },
    'player:spectrum': p => {
      if (Reflect.ownKeys(record(p)).length) throw new Error('Spectrum command accepts no payload fields');
      return typeof readSpectrum === 'function' ? readSpectrum() : emptySpectrum({reason: 'spectrum-unavailable'});
    },
    'player:toggle': mutatePlayer(() => {
      if (mayAcquireExclusive() && !localPlayback?.isExclusiveActive?.()) hifiBatch.yieldForExclusive('exclusive-playback');
      return Promise.resolve(playback.command('toggle')).then(res => {
        syncBatchExclusive();
        return res;
      }, err => { syncBatchExclusive(); attachRecoveryGen(err); });
    }),
    'player:pause': mutatePlayer(() => Promise.resolve(playback.command('pause')).then(res => {
      syncBatchExclusive();
      return res;
    })),
    'player:stop': mutatePlayer(() => Promise.resolve(playback.command('stop')).then(res => {
      syncBatchExclusive();
      return res;
    })),
    'player:next': mutatePlayer(() => {
      if (mayAcquireExclusive()) hifiBatch.yieldForExclusive('exclusive-playback');
      return Promise.resolve(playback.command('next')).finally(syncBatchExclusive);
    }),
    'player:previous': mutatePlayer(() => {
      if (mayAcquireExclusive()) hifiBatch.yieldForExclusive('exclusive-playback');
      return Promise.resolve(playback.command('previous')).finally(syncBatchExclusive);
    }),
    'player:seek': mutatePlayer(p => {
      const {playbackOccurrence, source = playbackOccurrence === undefined ? undefined : 'local'} = p;
      const position = numeric(p.position, 0, 604800, 'playback position');
      if (source === undefined) return Promise.resolve(playback.command('seek', position)).catch(attachRecoveryGen);
      const local = source === 'local' && localEngine && typeof playbackOccurrence === 'string' && /^[a-f0-9]{64}$/u.test(playbackOccurrence);
      if (!local) throw new Error('播放定位来源或曲目无效。');
      return Promise.resolve(playback.commandForCurrentSource(source, playback.currentGeneration(), 'seek', {position, playbackOccurrence})).catch(attachRecoveryGen);
    }),
    'player:volume': mutatePlayer(p => {
      const volume = numeric(p.volume, 0, 1, 'volume');
      const revision = p.outputRevision === undefined ? localPlayback.outputRevision?.() : hifiInteger(p.outputRevision, 0, Number.MAX_SAFE_INTEGER);
      if (localPlayback.outputRevision && revision !== localPlayback.outputRevision())
        throw Object.assign(new Error('输出设备已改变，请刷新后重试。'), {code: 'STILL_OUTPUT_CHANGED'});
      return playback.command('setVolume', revision === undefined ? volume : {volume, outputRevision: revision});
    }),
    'player:order': mutatePlayer(p => {
      const id = typeof p.id === 'string' && /^\d+$/.test(p.id) ? Number(p.id) : p.id;
      numeric(id, 0, 10000, 'playback order ID');
      if (!Number.isInteger(id)) throw new Error('Playback order ID must be an integer');
      if (Object.hasOwn(p, 'source') || Object.hasOwn(p, 'generation')) {
        const source = Object.getOwnPropertyDescriptor(p, 'source')?.value;
        const generation = Object.getOwnPropertyDescriptor(p, 'generation')?.value;
        if (source !== 'local' || !Number.isSafeInteger(generation) || generation < 0 ||
            Reflect.ownKeys(p).some(key => !['source', 'generation', 'id'].includes(key))) throw new Error('播放模式来源无效。');
        return playback.commandForCurrentSource(source, generation, 'setOrder', id);
      }
      return playback.command('setOrder', id);
    }),
    'queue:list': async () => mapQueueResult(await localPlayback.queueList()),
    'queue:add': async p => mapQueueResult(await localPlayback.queueAdd(await locations(p.trackIds))),
    'queue:remove': async p => {
      const index = numeric(p.index, 0, 1000000, 'queue index');
      if (!Number.isInteger(index)) throw new Error('Queue index must be an integer');
      const token = p.selectionToken;
      if (typeof token !== 'string' || !/^local-queue:[0-9a-f]{64}$/.test(token)) {
        throw Object.assign(new Error('请刷新队列后重新选择要移除的曲目。'), {code: 'STILL_QUEUE_CHANGED'});
      }
      return mapQueueResult(await localPlayback.queueRemove(index, token));
    },
    'queue:clear': async () => mapQueueResult(await localPlayback.queueClear()),
    'audio:outputs': () => localPlayback.outputs(),
    'audio:select': p => withNormalOutput(async () => {
      const result = await localPlayback.selectOutput(string(p.id, 'output ID'));
      emit('player', await player()); return result;
    }),
    'audio:preferences': p => withNormalOutput(async () => {
      const {rateRule, loudness, dsdMode, confirmFullScaleDsd, volumeLimit, deemphasisPolicy} = hifiInput(p, [],
        ['rateRule', 'loudness', 'dsdMode', 'confirmFullScaleDsd', 'volumeLimit', 'deemphasisPolicy']);
      if ([rateRule, loudness, dsdMode, volumeLimit, deemphasisPolicy].filter(value => value !== undefined).length !== 1 ||
          (Object.hasOwn(p, 'confirmFullScaleDsd') && (typeof confirmFullScaleDsd !== 'boolean' || dsdMode === undefined)))
        throw new TypeError('每次保存一项音频设置。');
      if (deemphasisPolicy !== undefined && deemphasisPolicy !== 'detect-only' && deemphasisPolicy !== 'confirmed-apply')
        throw new TypeError('去加重策略无效。');
      if (volumeLimit !== undefined) {
        const rule = hifiInput(volumeLimit, ['deviceId', 'limit'], ['outputRevision']);
        string(rule.deviceId, 'output ID');
        numeric(rule.limit, 0.05, 1, 'volume limit');
        if (rule.outputRevision !== undefined) hifiInteger(rule.outputRevision, 0, Number.MAX_SAFE_INTEGER);
      }
      if (rateRule !== undefined) {
        const rule = hifiInput(rateRule, ['deviceId', 'sourceRate', 'mode'], ['targetRate']);
        string(rule.deviceId, 'output ID');
        hifiInteger(rule.sourceRate, 8000, 768000);
        if (!['follow', 'off', 'fixed'].includes(rule.mode) ||
            (rule.mode === 'fixed') !== Object.hasOwn(rule, 'targetRate')) throw new TypeError('采样率规则无效。');
        if (rule.mode === 'fixed') hifiInteger(rule.targetRate, 8000, 768000);
      }
      if (loudness !== undefined) {
        const value = hifiInput(loudness, ['mode', 'targetLufs', 'truePeakDbtp']);
        if (!['off', 'track', 'album'].includes(value.mode) ||
            ![value.targetLufs, value.truePeakDbtp].every(Number.isFinite)) throw new TypeError('响度设置无效。');
      }
      if (dsdMode !== undefined && !['off', 'dop', 'asio-native'].includes(dsdMode)) throw new TypeError('DSD 路线无效。');
      const result = await localPlayback.setAudioPreferences({rateRule, loudness, dsdMode, confirmFullScaleDsd, volumeLimit, deemphasisPolicy});
      emit('player', await player()); return result;
    }),
    'audio:precisionPolicy': p => withNormalOutput(async () => {
      const {precisionPolicy} = hifiInput(p, ['precisionPolicy']);
      const result = await localPlayback.setPrecisionPolicy(precisionPolicy);
      emit('player', await player());
      return result;
    }),
    'hifi:getWaveform': p => {
      hifiInput(p, ['trackId'], ['requestCompute']);
      const trackId = string(p.trackId, 'track ID');
      const requestCompute = Object.hasOwn(p, 'requestCompute') ? p.requestCompute : false;
      if (typeof requestCompute !== 'boolean') throw new TypeError('波形请求参数无效。');
      const memoryOnly = !waveformAllowed();
      if (memoryOnly) {
        waveform.cancel();
        if (requestCompute) throw waveformRestricted();
      }
      return waveform.get({trackId, requestCompute, memoryOnly});
    },
    'hifi:cancelWaveform': p => {
      hifiInput(p, [], ['requestId']);
      const requestId = Object.hasOwn(p, 'requestId') ? string(p.requestId, 'request ID') : undefined;
      if (!waveformAllowed()) throw waveformRestricted();
      return waveform.cancel(requestId);
    },
    'hifi:choose': async p => {
      hifiInput(p, []);
      const analysis = needAnalysis();
      const {canceled, filePaths} = await dialog.showOpenDialog(window(), {title: '选择音频样本',
        properties: ['openFile'], filters: [{name: 'WAV / FLAC', extensions: ['wav', 'flac']}]});
      if (canceled) return null;
      requireHifi();
      hifiReads.get('live')?.controller.abort();
      if (!filePaths?.[0] || !/^\.(?:wav|flac)$/iu.test(path.extname(filePaths[0]))) throw new Error('请选择 WAV 或 FLAC 音频文件。');
      const file = await mediaReader.inspect(filePaths[0]).catch(() => {throw new Error('无法安全打开此音频文件。');});
      const segment = {path: file.path, witness: file.identity, startNs: 0, stopNs: -1};
      const probed = await hifiJob(false, async signal => {
        if (typeof analysis.probe !== 'function') return null;
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
        try {return await analysis.probe(segment, {signal: bounded, fresh: true});}
        catch {return null;}
      }, 'choose');
      requireHifi();
      const sampleRate = Number.isInteger(probed?.source?.rate) && probed.source.rate > 0 ? probed.source.rate : null;
      const totalFrames = Number.isSafeInteger(probed?.range?.frames) && probed.range.frames > 0
        ? probed.range.frames
        : (Number.isSafeInteger(probed?.source?.totalFrames) && probed.source.totalFrames > 0 ? probed.source.totalFrames : null);
      const id = randomUUID();
      chosenMedia.set(id, segment);
      if (chosenMedia.size > 16) chosenMedia.delete(chosenMedia.keys().next().value);
      return {
        kind: 'file',
        id,
        label: path.basename(file.path),
        ...(sampleRate ? {sampleRate} : {}),
        ...(Number.isInteger(probed?.source?.channels) ? {channels: probed.source.channels} : {}),
        ...(totalFrames ? {totalFrames} : {}),
        ...(sampleRate && totalFrames ? {duration: totalFrames / sampleRate} : {})
      };
    },
    'hifi:cancelAnalysis': p => {hifiInput(p, []); cancelHifi(); return {cancelled: true};},
    'hifi:batchState': p => {
      if (Reflect.ownKeys(record(p ?? {})).length) throw new TypeError('批量分析状态查询不接受参数。');
      return hifiBatch.state();
    },
    'hifi:batchStart': async p => {
      if (!persistUIState || !unrestricted()) {
        throw Object.assign(new Error('当前模式不允许启动后台批量分析。'), {code: 'ERR_BATCH_UNAVAILABLE'});
      }
      const input = hifiInput(p ?? {}, [], ['trackIds', 'maxItems', 'granularity', 'resumeJobId', 'replaceJobId', 'replaceRevision']);
      const resumeJobId = input.resumeJobId !== undefined ? string(input.resumeJobId, 'resumeJobId') : null;
      const trackIds = input.trackIds !== undefined ? ids(input.trackIds) : null;
      if (trackIds !== null && trackIds.length === 0) {
        throw Object.assign(new Error('批量分析曲目列表不能为空。'), {code: 'ERR_STILL_BAD_INPUT'});
      }
      const maxItems = input.maxItems !== undefined ? numeric(input.maxItems, 1, 2000, 'maxItems') : 500;
      if (input.maxItems !== undefined && !Number.isInteger(maxItems)) throw new TypeError('批量上限必须为整数。');
      const granularity = input.granularity !== undefined ? string(input.granularity, 'granularity') : 'tracks';
      if (!['tracks', 'editions'].includes(granularity)) {
        throw Object.assign(new Error('批量分析粒度必须为 tracks 或 editions。'), {code: 'ERR_STILL_BAD_INPUT'});
      }
      const replaceJobId = input.replaceJobId !== undefined ? string(input.replaceJobId, 'replaceJobId') : null;
      const replaceRevision = input.replaceRevision !== undefined ? numeric(input.replaceRevision, 0, Number.MAX_SAFE_INTEGER, 'replaceRevision') : null;
      if (input.replaceRevision !== undefined && !Number.isInteger(replaceRevision)) throw new TypeError('替换修订号必须为整数。');
      let measuredTrackIds = null;
      if (trackIds === null && resumeJobId === null && analysisStore && typeof analysisStore.editionMetrics === 'function') {
        try {
          const listed = await library.list?.();
          const allTracks = Array.isArray(listed?.tracks) ? listed.tracks : [];
          const editionKeys = [...new Set(allTracks.map(t => t?.editionKey).filter(Boolean))];
          if (editionKeys.length) {
            const metrics = await analysisStore.editionMetrics(editionKeys);
            if (metrics?.tracks && typeof metrics.tracks === 'object') {
              measuredTrackIds = new Set();
              for (const [tid, row] of Object.entries(metrics.tracks)) {
                if (row && row.algorithmVersion === CURRENT_ALGORITHM_VERSION && row.stale === false && row.historical === false) {
                  measuredTrackIds.add(tid);
                }
              }
            }
          }
        } catch {
          measuredTrackIds = null;
        }
      }
      return hifiBatch.start({trackIds, maxItems, granularity, resumeJobId, replaceJobId, replaceRevision, measuredTrackIds});
    },
    'hifi:batchCancel': p => {
      if (!persistUIState || !unrestricted()) {
        throw Object.assign(new Error('当前模式不允许取消后台批量分析。'), {code: 'ERR_BATCH_UNAVAILABLE'});
      }
      const input = hifiInput(p ?? {}, [], ['jobId']);
      const jobId = input.jobId !== undefined ? string(input.jobId, 'jobId') : null;
      return hifiBatch.cancel(jobId);
    },
    'hifi:exportReport': (p, caller) => reports.save(caller, hifiInput(p, [], ['measurementRef', 'format'])),
    'hifi:analyze': (p, caller) => {
      const {source, includeStft = false, includeEvents = false, probeOnly = false, simulateDsp = null} = hifiInput(
        p, ['source'], ['historyOnly', 'includeStft', 'includeEvents', 'probeOnly', 'simulateDsp']
      );
      if ((Object.hasOwn(p, 'probeOnly') && typeof p.probeOnly !== 'boolean') || (probeOnly && (includeStft || includeEvents || p.historyOnly || simulateDsp)))
        throw new TypeError('格式探测不能与频谱图、异常定位、滤波仿真或历史测量同时请求。');
      if ((Object.hasOwn(p, 'includeStft') && typeof p.includeStft !== 'boolean') || (includeStft && (!stftEnabled || p.historyOnly)))
        throw new TypeError('频谱图仅适用于实时单曲分析。');
      if ((Object.hasOwn(p, 'includeEvents') && typeof p.includeEvents !== 'boolean') || (includeEvents && p.historyOnly))
        throw new TypeError('PCM 异常时间定位仅适用于实时单曲分析。');
      let validatedSim = null;
      if (simulateDsp != null) {
        if (p.historyOnly || includeEvents || includeStft) throw new TypeError('同率滤波仿真仅适用于实时单曲分析，且不与频谱图或源 PCM 事件定位同开。');
        const simRaw = hifiInput(simulateDsp, [], ['peqPresetId', 'deemphasis']);
        const simPeqId = simRaw.peqPresetId !== undefined && simRaw.peqPresetId !== null ? string(simRaw.peqPresetId, 'peqPresetId') : null;
        const simDeemph = simRaw.deemphasis === true;
        if (simRaw.deemphasis !== undefined && typeof simRaw.deemphasis !== 'boolean') throw new TypeError('deemphasis 必须为布尔值。');
        if (!simPeqId && !simDeemph) throw new TypeError('请至少选择一套 PEQ 预设或 CD 去加重进行同率仿真。');
        validatedSim = {peqPresetId: simPeqId, deemphasis: simDeemph};
      }
      if (historyOnly(p)) {
        if (hifiInput(source, ['kind', 'id']).kind !== 'track') throw new TypeError('仅支持曲库曲目的历史测量。');
        return reportJob(caller, 'track', true, async signal => ({value: await readHistory('track', source.id, signal)}), 'track');
      }
      const analysis = needAnalysis();
      const dependent = source.kind === 'track';
      if (probeOnly) return hifiJob(dependent, async signal => {
        const segment = await toolSegment(source);
        signal.throwIfAborted();
        const row = await analysis.probe(segment, {signal, fresh: true});
        signal.throwIfAborted();
        const {rate, channels, validBits, format, decodedFormat, sampleType, container} = row.source;
        const encoding = format ?? decodedFormat ?? sampleType;
        return {source: {rate: hifiInteger(rate, 8000, 768000),
          channels: Number.isInteger(channels) ? channels : null, validBits: Number.isInteger(validBits) ? validBits : null,
          format: typeof encoding === 'string' && /^(?:integer|float|[SUF](?:8|16|24|24_32|32|64)(?:LE|BE)?)$/u.test(encoding) ? encoding : null,
          container: ['wave', 'flac'].includes(container) ? container : null},
        range: {frames: hifiInteger(row.range.frames, 1, Number.MAX_SAFE_INTEGER)}};
      }, 'probe');
      return reportJob(caller, 'track', dependent, async signal => {
        const segment = await toolSegment(source);
        // Same-rate offline DSP simulation NEVER persists to raw track analysis_result or trusted loudness cache.
        if (validatedSim) {
          await peqPresets.load();
          let preset = null;
          if (validatedSim.peqPresetId) {
            preset = peqPresets.snapshot().presets.find(item => item.id === validatedSim.peqPresetId) || null;
            if (!preset) throw Object.assign(new Error('找不到指定的 PEQ 预设。'), {code: 'ERR_PEQ_INVALID'});
          }
          const baseline = publicAnalysis(await analysis.analyze(segment, {
            signal,
            fresh: true,
            skipFilteredCache: true,
            includeStft: false,
            includeEvents: false,
            persistTrackIds: undefined
          }));
          const sourceRate = baseline?.source?.rate;
          const channels = baseline?.source?.channels ?? 2;
          const interpreted = interpretFilters({
            deemphasis: validatedSim.deemphasis ? FILTER_CURVE_ID : 'none',
            peq: preset ? {preampDb: preset.preampDb, bands: preset.bands} : null
          }, sourceRate, sourceRate, channels);
          if (interpreted.errorCode || !interpreted.hasFilter) {
            throw Object.assign(new Error('所选滤波参数与当前源采样率或声道数不兼容，无法执行同率仿真。'), {
              code: interpreted.errorCode || 'ERR_PEQ_INVALID'
            });
          }
          const wireFilters = {
            deemphasis: interpreted.deemphasis,
            peqSpec: interpreted.peqSpec,
            preampDb: interpreted.preampDb
          };
          const simulated = publicAnalysis(await analysis.analyze(segment, {
            signal,
            fresh: true,
            skipFilteredCache: true,
            includeStft: false,
            includeEvents: false,
            persistTrackIds: undefined,
            dsp: {targetRate: null, filters: wireFilters, checkpointStrideFrames: 0}
          }));
          const delta = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) * 1000) / 1000 : null);
          const value = {
            ...baseline,
            dspSimulation: Object.freeze({
              mode: 'same-rate-offline-simulation',
              hardwareMeasured: false,
              persisted: false,
              peqPresetId: preset?.id ?? null,
              peqPresetName: preset?.name ?? null,
              deemphasisApplied: validatedSim.deemphasis,
              before: Object.freeze({
                truePeakDbtp: baseline.truePeakDbtp ?? null,
                samplePeakDbfs: baseline.samplePeakDbfs ?? null,
                integratedLufs: baseline.integratedLufs ?? null,
                drScore: baseline.drScore ?? null,
                spectrum: baseline.spectrum ?? null
              }),
              after: Object.freeze({
                truePeakDbtp: simulated.truePeakDbtp ?? null,
                samplePeakDbfs: simulated.samplePeakDbfs ?? null,
                integratedLufs: simulated.integratedLufs ?? null,
                drScore: simulated.drScore ?? null,
                spectrum: simulated.spectrum ?? null
              }),
              delta: Object.freeze({
                truePeakDbtp: delta(baseline.truePeakDbtp, simulated.truePeakDbtp),
                samplePeakDbfs: delta(baseline.samplePeakDbfs, simulated.samplePeakDbfs),
                integratedLufs: delta(baseline.integratedLufs, simulated.integratedLufs)
              })
            })
          };
          const name = caller && dependent ? (await library.getTrack(source.id))?.title : undefined;
          return {value, name};
        }
        const value = publicAnalysis(await analysis.analyze(segment, {signal, includeStft, includeEvents,
          persistTrackIds: persistUIState ? [dependent ? source.id : null] : undefined}));
        const name = caller && dependent ? (await library.getTrack(source.id))?.title : undefined;
        return {value, name, meta: {trackId: dependent ? source.id : null}};
      });
    },
    'hifi:album': (p, caller) => {
      const {trackId} = hifiInput(p, ['trackId'], ['historyOnly']);
      if (historyOnly(p)) return reportJob(caller, 'album', true, async signal => ({value: await readHistory('album', trackId, signal)}), 'album');
      const analysis = needAnalysis();
      return reportJob(caller, 'album', true, async signal => {
        const track = await library.getTrack(string(trackId, 'track ID'));
        const {members} = await resolveHifiAlbum(library, track, {libraryView});
        const segments = [];
        for (const member of members) {
          if (signal.aborted) throw Object.assign(new Error('已取消分析。'), {code: 'ERR_HIFI_CANCELLED'});
          segments.push(await librarySegment(member.id));
        }
        const value = publicAnalysis(await analysis.analyzeAlbum(segments, {signal, persistTrackIds: persistUIState ? members.map(member => member.id) : undefined}));
        return {value, name: track.album, titles: members.map(member => member.title)};
      });
    },
    'hifi:compare': (p, caller) => {
      const {a, b, maxOffsetFrames} = hifiInput(p, ['a', 'b'], ['maxOffsetFrames']);
      const analysis = needAnalysis();
      if (Object.hasOwn(p, 'maxOffsetFrames')) hifiInteger(maxOffsetFrames, 0, 16384);
      const dependent = a.kind === 'track' || b.kind === 'track';
      return reportJob(caller, 'compare', dependent, async signal => {
        const value = await analysis.compare(await toolSegment(a), await toolSegment(b), {signal, maxOffsetFrames: maxOffsetFrames ?? 4096, alignmentMode: 'exact',
          persistTrackIds: persistUIState ? [a, b].map(item => item.kind === 'track' ? item.id : null) : undefined});
        const labelOf = async item => {
          if (item.kind === 'track') return (await library.getTrack(item.id))?.title || '曲目';
          return '外部文件';
        };
        const titles = [await labelOf(a), await labelOf(b)];
        return {
          value: {...value, a: publicAnalysis(value.a), b: publicAnalysis(value.b)},
          name: `${titles[0]} vs ${titles[1]}`,
          titles
        };
      }, 'compare');
    },
    'hifi:abxState': p => {hifiInput(p, []); return needAbx().state();},
    'hifi:abxStart': async p => {
      const {a, b, startFrame, endFrame, trials, levelMatch} = hifiInput(p, ['a', 'b', 'startFrame', 'endFrame', 'trials', 'levelMatch'], ['maxOffsetFrames']);
      const limit = Object.hasOwn(p, 'maxOffsetFrames') ? hifiInteger(p.maxOffsetFrames, 0, 16384) : 16384;
      const abx = needAbx();
      hifiInteger(startFrame, 0, 2000000000); hifiInteger(endFrame, startFrame + 1, 2000000000); hifiInteger(trials, 1, 100);
      if (!['original', 'equal-loudness'].includes(levelMatch)) throw new TypeError('盲听电平选项无效。');
      const resolve = input => toolSegment(input).catch(() => {
        throw Object.assign(new Error('盲听样本不可用，请重新选择。'), {code: 'ABX_INVALID_INPUT'});
      });
      waveform.cancel();
      hifiBatch.yieldForExclusive('abx-active');
      startingAbx++;
      try {
        const left = await resolve(a), right = await resolve(b);
        requireHifi();
        return await abx.start({a: left, b: right, range: {startFrame, endFrame}, trials, levelMatch, maxOffsetFrames: abxAlignmentEnabled ? limit : 0});
      } finally {
        startingAbx--;
        if (startingAbx === 0) syncBatchExclusive();
      }
    },
    'hifi:abxPreview': p => needAbx().preview(abxTrial(p, 'preview')),
    'hifi:abxAnswer': p => needAbx().answer(abxTrial(p, 'answer')),
    'hifi:abxPause': p => needAbx().setPaused(abxTrial(p, 'paused')),
    'hifi:abxFinish': p => Promise.resolve(needAbx().finish(hifiUuid(hifiInput(p, ['sessionId']).sessionId))).finally(() => hifiBatch.resumeIfIdle()),
    'hifi:abxCancel': p => Promise.resolve(needAbx().cancel(hifiUuid(hifiInput(p, ['sessionId']).sessionId))).finally(() => hifiBatch.resumeIfIdle()),
    'audio:details': () => localPlayback.audioDetails(),
    'audio:peqList': async p => {
      if (Reflect.ownKeys(record(p ?? {})).length) throw new TypeError('PEQ 列表不接受参数。');
      if (!peqEnabled) {
        return {enabled: false, selectedDeviceId: null, selectedDeviceWasapi: false, presets: [], bindings: {}, activeBinding: null};
      }
      await peqPresets.load();
      if (typeof localPlayback.peqList === 'function') return localPlayback.peqList();
      return peqPresets.list();
    },
    'audio:peqSave': async p => {
      if (!peqEnabled || !unrestricted() || !persistUIState) throw Object.assign(new Error('当前模式不允许保存 PEQ。'), {code: 'ERR_PEQ_INVALID'});
      const action = p?.action;
      if (!['save-preset', 'delete-preset', 'bind-device', 'set-global-enabled'].includes(action))
        throw Object.assign(new Error('PEQ 保存动作无效。'), {code: 'ERR_PEQ_INVALID'});
      await peqPresets.load();
      if (action === 'set-global-enabled') {
        if (typeof p.enabled !== 'boolean') {
          throw Object.assign(new Error('enabled 参数必须为布尔值。'), {code: 'ERR_PEQ_INVALID'});
        }
        if (typeof localPlayback.peqSave === 'function') {
          const result = await localPlayback.peqSave(p);
          emit('player', await player());
          return result;
        }
        await peqPresets.setEnabled(p.enabled);
        return {enabled: peqPresets.enabled};
      }
      if (action === 'bind-device' && p.applyNow === true && typeof playback.peqSave === 'function') {
        if (mayAcquireExclusive() && !abxPreview?.isActive?.()) hifiBatch.yieldForExclusive('exclusive-playback');
        try {
          const result = await playback.peqSave(p);
          emit('player', await player());
          return result;
        } finally {
          syncBatchExclusive();
        }
      }
      if (typeof localPlayback.peqSave === 'function') {
        const result = await localPlayback.peqSave(p);
        if (action === 'bind-device' && p.applyNow === true) emit('player', await player());
        return result;
      }
      if (action === 'save-preset') return peqPresets.savePreset(p.preset || p);
      if (action === 'delete-preset') return peqPresets.deletePreset(p.presetId);
      return peqPresets.bindDevice(p);
    },
    'audio:peqImportFile': async p => {
      if (!peqEnabled || !unrestricted() || !persistUIState) throw Object.assign(new Error('当前模式不允许导入 PEQ。'), {code: 'ERR_PEQ_IMPORT'});
      const action = p?.action;
      if (action === 'preview') return peqImport.preview();
      if (action === 'confirm') {
        const result = await peqImport.confirm(p.previewToken, p.name);
        if (typeof localPlayback.peqList === 'function') result.list = await localPlayback.peqList();
        return result;
      }
      throw Object.assign(new Error('PEQ 导入动作无效。'), {code: 'ERR_PEQ_IMPORT'});
    },
    'settings:get': () => settings.get(),
    'settings:update': async p => { const value = await settings.update(record(p.patch)); onSettingsChanged?.(value); emit('settings', value); return value; },
    'lyrics:resolve': p => lyrics.resolve({trackId: string(p.trackId), force: p.force === true}),
    'lyrics:search': p => {
      const source = p.source ?? 'lrclib';
      if (!['lrclib', 'qq'].includes(source)) throw new Error('Invalid lyrics source');
      return lyrics.search({trackId: string(p.trackId), source, query: p.query == null ? undefined : string(p.query, 'query')});
    },
    'lyrics:preview': p => lyrics.preview({trackId: string(p.trackId), candidate: record(p.candidate)}),
    'lyrics:bind': p => lyrics.bind({trackId: string(p.trackId), candidate: record(p.candidate)}),
    'lyrics:offset': p => lyrics.setOffset({trackId: string(p.trackId), offsetMs: numeric(p.offsetMs, -600000, 600000, 'lyrics offset')}),
    'lyrics:unbind': p => lyrics.unbind({trackId: string(p.trackId)}),
    'journal:list': async p => journalList(p),
    'journal:mark': async (p, caller) => journalMark(p, caller),
    'journal:save': async (p, caller) => journalSave(p, caller),
    'journal:replay': async p => journalReplay(p),
    'journal:delete': async p => journalDelete(p),
    'journal:export': async p => journalExport(p),
    'lyrics:import': async p => {
      const trackId = string(p.trackId);
      if (!await (getLyricsTrack || (id => library.getTrack(id)))(trackId)) throw new Error('Track not found');
      const result = await dialog.showOpenDialog(window(), {title: '导入歌词', properties: ['openFile'], filters: [{name: '歌词', extensions: lyrics.supportedFormats || ['lrc','txt']} ]});
      if (result.canceled || !result.filePaths.length) return {canceled: true};
      checkWritable();
      return lyrics.importFile({trackId, path: result.filePaths[0]});
    },
    'app:openDataFolder': async () => { const error = await shell.openPath(dataDir); if (error) throw new Error(error); return {opened: true}; },
    'app:restoreInfo': () => getRestoreInfo(),
    'app:window': p => {
      const action = p?.action;
      if (!['minimize', 'maximize', 'close'].includes(action)) throw new Error('Invalid window action');
      const w = window?.();
      if (!w || w.isDestroyed?.()) throw new Error('应用窗口不可用。');
      if (action === 'minimize') w.minimize();
      else if (action === 'maximize') w.isMaximized() ? w.unmaximize() : w.maximize();
      else w.close();
      return {ok: true};
    }
  };
  for (const [channel, handler] of Object.entries(h)) h[channel] = (payload, caller) => {
    const allowed = commandAvailability(channel, getRuntimeState(), {payload, canRequestSafeOwnedExit});
    if (!allowed.ok) {reports.revoke(); throw new Error(allowed.error);}
    if (channel.startsWith('hifi:') && !['hifi:cancelAnalysis', 'hifi:exportReport', 'hifi:getWaveform', 'hifi:batchState', 'hifi:batchCancel'].includes(channel)) requireHifi();
    if (channel.startsWith('hifi:abx')) {
      const value = handler(payload, caller);
      return value?.then ? value.then(publicAbx) : publicAbx(value);
    }
    return handler(payload, caller);
  };
  Object.defineProperties(h, {closePlaybackContext: {value: () => {unsubscribeExclusive(); anchorRegistry.revokeAll(); cancelHifi(); return Promise.all([playbackContext.close(), journal?.close(), hifiBatch.close()]);}},
    journalStore: {value: journal},
    invalidatePlaybackContext: {value: () => playbackContext.invalidate()}, readRuntimeStatus: {value: readRuntimeStatus},
    reportService: {value: reports}, cancelHifi: {value: cancelHifi}, waveformService: {value: waveform}, hifiBatchService: {value: hifiBatch}});
  return h;
}
async function invokeSafely(handler, payload, caller) {
  try { return {ok: true, value: await handler(record(payload ?? {}), caller)}; }
  catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_:-]{1,64}$/i.test(error.code) ? error.code : '';
    const choices = Array.isArray(error?.choices) ? error.choices.filter(item => item && typeof item.id === 'string' && typeof item.label === 'string')
      .map(item => ({id: item.id, label: item.label, ...(typeof item.detail === 'string' ? {detail: item.detail} : {})})) : null;
    const recoveryOptions = sanitizeRecoveryOptions(error?.recoveryOptions);
    return {ok: false, error: error instanceof Error ? error.message : String(error), ...(code ? {code} : {}),
      ...(choices?.length ? {choices} : {}),
      ...(recoveryOptions?.length ? {recoveryOptions} : {}),
      ...(code === 'PCM_SEEK_REOPEN_REQUIRED' && Number.isSafeInteger(error?.holdGeneration) && error.holdGeneration >= 1
        ? {holdGeneration: error.holdGeneration} : {}),
      ...(code === 'ERR_BATCH_BUSY' && typeof error?.existingJobId === 'string'
        ? {existingJobId: error.existingJobId, existingRevision: error.existingRevision} : {}),
      ...((code === 'ERR_PCM_COMBINATION_UNVERIFIED' || code === 'PCM_SEEK_REOPEN_REQUIRED') &&
          Number.isSafeInteger(error?.generation) && error.generation >= 0
        ? {generation: error.generation} : {})};
  }
}

module.exports = {record, string, numeric, createHandlers, resolveHifiAlbum, createLibraryView, refreshLibraryView, invokeSafely, mapPlayer, mapQueue, safeCoverPath, windowSize, validateDiagnosticLayout, registerApplicationSchemes, createLyricsTrackResolver, isTrustedApplicationSender, commandAvailability, validateSafeOwnedExitPayload, RECOVERY_READ_CHANNELS};
