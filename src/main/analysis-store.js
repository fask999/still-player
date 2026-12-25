'use strict';

const path = require('node:path');
const {Worker} = require('node:worker_threads');
const {createHash} = require('node:crypto');
const {qualityInput, emptyQuality} = require('./quality-query');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rangeHash = ({startNs = 0, stopNs = -1, rangeWitness = null}) => hash([startNs, stopNs, rangeWitness]);
function projection(track, position) {
  const {id, title, artist, album, editionKey, coverUrl, coverThumbnailUrl, coverWidth, coverHeight, year} = track;
  return {id, position, title, artist, album, editionKey, coverUrl, coverThumbnailUrl, coverWidth: coverWidth ?? null, coverHeight: coverHeight ?? null,
    year: Number.isSafeInteger(year) && year > 0 ? year : null, isDsd: Number(/\.(dsf|dff)$/iu.test(track.path) || /dsd|dst/iu.test(track.codec)),
    disc: Number.isSafeInteger(track.discNumber) && track.discNumber > 0 ? track.discNumber : 1,
    number: Number.isSafeInteger(track.trackNumber) ? track.trackNumber : 0, playable: Number(Boolean(track.valid && track.supported)),
    identityHash: track._sourceIdentity ? hash(track._sourceIdentity) : '', rangeHash: rangeHash(track._analysisRange || {})};
}

function createAnalysisStore({dataDir, persistUIState = true, record = () => {}}) {
  let worker, sequence = 0, closed = false, done = Promise.resolve();
  let disabled = !persistUIState || process.env.STILL_SMOKE_TEST === '1';
  const pending = new Map();
  function disable(code) {
    if (!disabled) {
      disabled = true;
      try {record('analysis-store-disabled', {level: 'warning', code});} catch {}
    }
    for (const {resolve} of pending.values()) resolve(null);
    pending.clear();
  }
  function start() {
    worker = new Worker(require.resolve('./analysis-store-worker'), {workerData: {file: path.join(dataDir, 'analysis.sqlite')}});
    worker.on('message', ({id, result, error, fatal}) => {
      if (error && fatal !== false && error !== 'ERR_ANALYSIS_WORKER_OP') return disable(error);
      if (error) pending.get(id)?.reject(Object.assign(new Error(error), {code: error}));
      else pending.get(id)?.resolve(result);
      pending.delete(id);
    });
    worker.once('error', error => disable(error.code || 'ERR_ANALYSIS_WORKER'));
    done = new Promise(resolve => worker.once('exit', () => {
      if (!closed || pending.size) disable('ERR_ANALYSIS_EXIT');
      resolve();
    }));
  }
  // One ordered port; requests never wait on playback and a failed projection
  // cannot leave a partially updated index available for subsequent queries.
  async function send(op, value) {
    if (disabled || closed || (!worker && op !== 'project')) return null;
    if (pending.size >= 64 && (op === 'quality' || op === 'history')) return null;
    try {
      if (pending.size >= 72) throw Object.assign(new Error(), {code: 'ERR_ANALYSIS_QUEUE_FULL'});
      if (!worker) start();
      const id = ++sequence;
      const {promise, resolve, reject} = Promise.withResolvers();
      pending.set(id, {resolve, reject});
      worker.postMessage({id, op, value});
      return promise;
    } catch (error) {
      disable(error.code || 'ERR_ANALYSIS_WRITE');
      try {worker?.postMessage({op: 'close'});} catch {void worker?.terminate();}
      return null;
    }
  }
  return {
    project(records, changes) {
      if (disabled || closed) return;
      const tracks = [], removed = [];
      let position = 0;
      for (const [id, track] of records) {
        if (!changes || changes.orderChanged || changes.recordUndo.has(id)) {
          if (track.editionOrphan) removed.push(id);
          else tracks.push(projection(track, position));
        }
        position++;
      }
      if (changes) for (const id of changes.recordUndo.keys()) if (!records.has(id)) removed.push(id);
      return send('project', {tracks, removed, replace: !changes});
    },
    save({request, key, version, helperIdentity, trackIds, value, measuredAt}) {
      if (disabled || closed) return;
      const {job: kind, segments, targetRates} = request;
      const members = segments.map((segment, i) => ({id: trackIds[i] || null, identityHash: hash(segment.witness),
        rangeHash: rangeHash(segment), targetRate: targetRates[i]}));
      return send('save', {kind, key, version, helperIdentity, profileHash: hash([targetRates, request.maxOffsetFrames]), value, members, measuredAt});
    },
    async quality(input) {return await send('quality', qualityInput(input)) || emptyQuality();},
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
