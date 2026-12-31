'use strict';

const path = require('node:path');
const {Worker} = require('node:worker_threads');
const {digest, canonicalRangeHash, canonicalProfileHash} = require('./hifi-analysis');
const {validateWaveformPayload} = require('./waveform-spine');
const {qualityInput, emptyQuality} = require('./quality-query');
const pre = require('./pre-emphasis');

const DEFAULT_TRUSTED_READ_TIMEOUT_MS = 500;
const hash = digest;
const rangeHash = canonicalRangeHash;
function projection(track, position, preOverrides = null) {
  const {id, title, artist, album, editionKey, coverUrl, coverThumbnailUrl, coverWidth, coverHeight, year} = track;
  const projectedPre = track.preEmphasis || (pre.enabled() && (track._preEvidence !== undefined || preOverrides?.has(track.assetId))
    ? pre.projectPreEmphasis(track, preOverrides?.get(track.assetId))
    : null);
  const prePending = Number(Boolean(projectedPre && (projectedPre.status === 'conflict' || projectedPre.overrideStale === true ||
    ((projectedPre.status === 'detected' || projectedPre.status === 'tag-hint') && !projectedPre.override))));
  return {id, position, title, artist, album, editionKey, coverUrl, coverThumbnailUrl, coverWidth: coverWidth ?? null, coverHeight: coverHeight ?? null,
    year: Number.isSafeInteger(year) && year > 0 ? year : null, isDsd: Number(/\.(dsf|dff)$/iu.test(track.path) || /dsd|dst/iu.test(track.codec)),
    disc: Number.isSafeInteger(track.discNumber) && track.discNumber > 0 ? track.discNumber : 1,
    number: Number.isSafeInteger(track.trackNumber) ? track.trackNumber : 0, playable: Number(Boolean(track.valid && track.supported)),
    prePending,
    identityHash: track._sourceIdentity ? hash(track._sourceIdentity) : '', rangeHash: rangeHash(track._analysisRange || {})};
}

function createAnalysisStore({dataDir, persistUIState = true, sealEnabled = true, maxBudgetBytes,
  trustedReadTimeoutMs = DEFAULT_TRUSTED_READ_TIMEOUT_MS, record = () => {}} = {}) {
  let worker, sequence = 0, closed = false, done = Promise.resolve(), latestConfirmedRevision = null;
  const readOnlyInit = !persistUIState || process.env.STILL_SMOKE_TEST === '1';
  let disabled = readOnlyInit;
  let lastDisableCode = readOnlyInit ? 'ERR_ANALYSIS_READ_ONLY' : null;
  const sealing = Boolean(sealEnabled);
  let waveformReady = false;
  const pending = new Map();
  function clearPendingTimer(entry) {
    if (entry?.timer) {clearTimeout(entry.timer); entry.timer = null;}
  }
  function storageStatus() {
    if (readOnlyInit) return 'read-only';
    if (disabled || closed) return 'unavailable';
    return 'ready';
  }
  function disable(code) {
    if (!disabled) {
      disabled = true;
      lastDisableCode = typeof code === 'string' && code ? code : 'ERR_ANALYSIS_UNAVAILABLE';
      try {record('analysis-store-disabled', {level: 'warning', code: lastDisableCode});} catch {}
    } else if (!lastDisableCode && typeof code === 'string' && code) {
      lastDisableCode = code;
    }
    latestConfirmedRevision = null;
    for (const entry of pending.values()) {clearPendingTimer(entry); entry.resolve(null);}
    pending.clear();
  }
  function start() {
    worker = new Worker(require.resolve('./analysis-store-worker'), {
      workerData: {file: path.join(dataDir, 'analysis.sqlite'), dataDir, sealEnabled: sealing}
    });
    worker.on('message', ({id, result, error, fatal, waveformValid}) => {
      if (typeof waveformValid === 'boolean') waveformReady = waveformValid;
      if (error && fatal !== false && error !== 'ERR_ANALYSIS_WORKER_OP') return disable(error);
      const entry = pending.get(id);
      if (!entry) return;
      clearPendingTimer(entry);
      pending.delete(id);
      if (error) entry.reject(Object.assign(new Error(error), {code: error}));
      else {
        if (entry.op === 'project' && result && Object.hasOwn(result, 'confirmedRevision')) {
          latestConfirmedRevision = result.confirmedRevision;
        }
        entry.resolve(result);
      }
    });
    worker.once('error', error => disable(error.code || 'ERR_ANALYSIS_WORKER'));
    done = new Promise(resolve => worker.once('exit', () => {
      if (!closed || pending.size) disable('ERR_ANALYSIS_EXIT');
      resolve();
    }));
  }
  // One ordered port; requests never wait on playback and a failed projection
  // cannot leave a partially updated index available for subsequent queries.
  async function send(op, value, {timeoutMs} = {}) {
    if (disabled || closed || (!worker && op !== 'project')) return null;
    if (pending.size >= 64 && (op === 'quality' || op === 'history' || op === 'trustedRead' || op === 'editionMetrics')) return null;
    try {
      if (pending.size >= 72) throw Object.assign(new Error(), {code: 'ERR_ANALYSIS_QUEUE_FULL'});
      if (!worker) start();
      const id = ++sequence;
      const {promise, resolve, reject} = Promise.withResolvers();
      const entry = {op, resolve, reject, timer: null};
      if (op === 'trustedRead' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (pending.delete(id)) resolve(null);
        }, timeoutMs);
        entry.timer.unref?.();
      }
      pending.set(id, entry);
      worker.postMessage({id, op, value});
      return promise;
    } catch (error) {
      disable(error.code || 'ERR_ANALYSIS_WRITE');
      try {worker?.postMessage({op: 'close'});} catch {void worker?.terminate();}
      return null;
    }
  }
  return {
    project(records, changes, revision, preOverrides = null) {
      if (disabled || closed) return;
      const tracks = [], removed = [];
      let position = 0;
      for (const [id, track] of records) {
        if (!changes || changes.orderChanged || changes.recordUndo.has(id)) {
          if (track.editionOrphan) removed.push(id);
          else tracks.push(projection(track, position, preOverrides));
        }
        position++;
      }
      if (changes) for (const id of changes.recordUndo.keys()) if (!records.has(id)) removed.push(id);
      const validRevision = Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
      return send('project', {tracks, removed, replace: !changes, revision: validRevision});
    },
    save({request, key, version, helperIdentity, trackIds, value, measuredAt}) {
      if (disabled || closed) return;
      const {job: kind, segments, targetRates} = request;
      const members = segments.map((segment, i) => ({id: trackIds[i] || null, identityHash: hash(segment.witness),
        rangeHash: rangeHash(segment), targetRate: targetRates[i]}));
      const canonicalRequest = {job: kind, segments: segments.map(segment => ({
        uri: segment.uri, witness: segment.witness, startNs: segment.startNs ?? 0,
        stopNs: segment.stopNs ?? -1, rangeWitness: segment.rangeWitness ?? null
      })), targetRates: targetRates.map(rate => rate ?? null), maxOffsetFrames: request.maxOffsetFrames};
      return send('save', {kind, key, version, helperIdentity, profileHash: canonicalProfileHash(request),
        request: canonicalRequest, value, members, measuredAt});
    },
    getStatus() {
      return Object.freeze({storageStatus: storageStatus(), unavailableReason: storageStatus() === 'ready' ? null : lastDisableCode});
    },
    async quality(input) {
      const validated = qualityInput(input);
      const currentStatus = storageStatus();
      if (currentStatus !== 'ready') {
        return {...emptyQuality(), storageStatus: currentStatus, unavailableReason: lastDisableCode};
      }
      if (!worker) {
        return {...emptyQuality(), storageStatus: 'ready', unavailableReason: null};
      }
      const busy = pending.size >= 64;
      const result = await send('quality', validated);
      if (result) return {...result, storageStatus: 'ready', unavailableReason: null};
      const postStatus = storageStatus();
      return {
        ...emptyQuality(),
        storageStatus: postStatus === 'ready' ? 'unavailable' : postStatus,
        unavailableReason: lastDisableCode || (busy ? 'ERR_ANALYSIS_QUEUE_FULL' : 'ERR_ANALYSIS_UNAVAILABLE')
      };
    },
    async editionMetrics(editionKeys) {
      if (!Array.isArray(editionKeys) || !editionKeys.length) return {tracks: {}, albums: {}, storageStatus: storageStatus()};
      const currentStatus = storageStatus();
      if (currentStatus !== 'ready') {
        return {tracks: {}, albums: {}, storageStatus: currentStatus, unavailableReason: lastDisableCode};
      }
      if (!worker) return {tracks: {}, albums: {}, storageStatus: 'ready', unavailableReason: null};
      const busy = pending.size >= 64;
      const result = await send('editionMetrics', {editionKeys});
      if (result) return {...result, storageStatus: 'ready', unavailableReason: null};
      const postStatus = storageStatus();
      return {
        tracks: {},
        albums: {},
        storageStatus: postStatus === 'ready' ? 'unavailable' : postStatus,
        unavailableReason: lastDisableCode || (busy ? 'ERR_ANALYSIS_QUEUE_FULL' : 'ERR_ANALYSIS_UNAVAILABLE')
      };
    },
    async trustedRead({kind, requestKey, trackId, expectedRevision, timeoutMs} = {}) {
      if (!sealing || disabled || closed || !worker) return null;
      try {
        return await send('trustedRead', {kind, requestKey, trackId, expectedRevision},
          {timeoutMs: timeoutMs ?? trustedReadTimeoutMs});
      } catch {
        return null;
      }
    },
    waveformAvailable: () => waveformReady && !disabled && !closed && pending.size < 64,
    async waveformGet(query) {
      if (pending.size >= 64 || process.env.STILL_WAVEFORM_SPINE === '0') return null;
      const row = await send('waveformGet', typeof query === 'string' ? {cacheKey: query} : query);
      if (!row) return null;
      row.data = Buffer.from(row.data);
      return validateWaveformPayload(row) ? row : null;
    },
    async waveformPut(row, {signal, maxBudgetBytes: budget = maxBudgetBytes} = {}) {
      if (pending.size >= 64 || signal?.aborted || process.env.STILL_WAVEFORM_SPINE === '0' || !validateWaveformPayload(row)) return null;
      const cancelled = new Int32Array(new SharedArrayBuffer(4));
      const abort = () => Atomics.store(cancelled, 0, 1);
      signal?.addEventListener('abort', abort, {once: true});
      try {return await send('waveformPut', {row, maxBudgetBytes: budget, cancelled});}
      finally {signal?.removeEventListener('abort', abort);}
    },
    confirmedRevision: () => latestConfirmedRevision,
    async history(kind, id, resolveCurrent) {
      const saved = await send('history', {kind, id});
      if (!saved) return null;
      const {members, ...row} = saved;
      // Only an explicit history request revalidates live authorized segments.
      // No paths or arbitrary JSON from SQLite are used to select media.
      if (!row.stale && resolveCurrent) {
        try {
          const current = await resolveCurrent();
          row.stale = current.length !== members.length || current.some(({id, segment}, i) => id !== members[i].id ||
            hash(segment.witness) !== members[i].identityHash || rangeHash(segment) !== members[i].rangeHash);
        } catch {row.stale = true;}
      }
      row.historical ||= row.stale;
      return row;
    },
    close() {
      if (!closed && worker && !disabled) {
        try {worker.postMessage({op: 'close'});} catch {void worker.terminate();}
      }
      closed = true;
      return done;
    }
  };
}

module.exports = {createAnalysisStore};
