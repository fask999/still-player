'use strict';

const {randomUUID} = require('node:crypto');
const {classifyAudioFormatCapability} = require('./pcm-route-capability');

const MAX_BATCH_TRACKS = 2000;
const MAX_ERROR_SUMMARIES = 20;

function createHifiBatchService({
  library,
  analysis,
  isExclusiveActive = () => false,
  isAbxActive = () => false,
  hasFreshMeasurement = null,
  getRuntimeState = () => ({}),
  onUpdate = () => {}
} = {}) {
  let active = null;
  let yieldedResume = null;
  let closed = false;
  let tailWork = Promise.resolve();
  const pendingWorks = new Set();
  let snapshot = Object.freeze({
    jobId: null,
    status: 'idle',
    total: 0,
    completed: 0,
    skipped: 0,
    failed: 0,
    remaining: 0,
    currentTrackId: null,
    yieldReason: null,
    errors: Object.freeze([])
  });

  function publish(next) {
    snapshot = Object.freeze({
      ...next,
      errors: Object.freeze([...(next.errors || [])])
    });
    try { onUpdate(snapshot); } catch {}
    return snapshot;
  }

  function yieldReasonNow() {
    const rt = getRuntimeState() || {};
    if (closed || rt.fatal || rt.shuttingDown || rt.shutdown) return 'shutdown';
    if (rt.readOnly || rt.smoke || rt.smokeMode || rt.recovery || rt.recovered) return 'restricted-mode';
    if (isAbxActive()) return 'abx-active';
    if (isExclusiveActive()) return 'exclusive-playback';
    return null;
  }

  function state() {
    return snapshot;
  }

  function cancel(jobId = null) {
    if (yieldedResume && (!jobId || yieldedResume.jobId === jobId)) {
      const saved = yieldedResume;
      yieldedResume = null;
      if (!active) {
        publish({
          jobId: saved.jobId,
          status: 'cancelled',
          total: saved.total,
          completed: saved.completed,
          skipped: saved.skipped,
          failed: saved.failed,
          remaining: saved.remainingIds.length,
          currentTrackId: null,
          yieldReason: null,
          errors: saved.errors
        });
        return {cancelled: true, state: snapshot};
      }
    }
    if (!active) return {cancelled: false, state: snapshot};
    if (jobId && active.jobId !== jobId) return {cancelled: false, state: snapshot};
    active.cancelled = true;
    active.controller.abort();
    return {cancelled: true, state: snapshot};
  }

  function yieldForExclusive(reason = 'exclusive-playback') {
    if (!active || active.cancelled || active.yielded) return false;
    active.yielded = true;
    active.yieldReason = reason;
    active.controller.abort();
    return true;
  }

  function launchTargets(targets, {carry = null} = {}) {
    const jobId = carry?.jobId || randomUUID();
    const job = {
      jobId,
      controller: new AbortController(),
      cancelled: false,
      yielded: false,
      yieldReason: null,
      total: carry ? carry.total : targets.length,
      completed: carry ? carry.completed : 0,
      skipped: carry ? carry.skipped : 0,
      failed: carry ? carry.failed : 0,
      currentTrackId: null,
      errors: carry ? [...carry.errors] : [],
      nextIndex: 0,
      targets
    };
    active = job;
    publish({
      jobId,
      status: targets.length ? 'running' : 'completed',
      total: job.total,
      completed: job.completed,
      skipped: job.skipped,
      failed: job.failed,
      remaining: targets.length,
      currentTrackId: null,
      yieldReason: null,
      errors: job.errors
    });
    if (!targets.length) {
      if (active === job) active = null;
      return snapshot;
    }

    const prevTail = tailWork;
    const work = (async () => {
      await prevTail.catch(() => {});
      for (let i = 0; i < targets.length; i++) {
        job.nextIndex = i;
        const track = targets[i];
        if (job.cancelled || active !== job) break;
        const reason = job.yielded ? job.yieldReason : yieldReasonNow();
        if (reason) {
          job.yielded = true;
          job.yieldReason = reason;
          break;
        }
        if (track.valid === false || track.supported === false) {
          job.skipped += 1;
          job.nextIndex = i + 1;
          if (active === job) {
            publish({
              jobId, status: 'running', total: job.total, completed: job.completed,
              skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
              currentTrackId: track.id, yieldReason: null, errors: job.errors
            });
          }
          continue;
        }
        const isCueLike = /\.cue$/iu.test(track.path || '') || (Number.isInteger(track.subsong) && track.subsong > 0);
        if (!isCueLike) {
          const directCap = classifyAudioFormatCapability(track.path || '', {codec: track.codec});
          if (!directCap.analyzablePcm) {
            job.skipped += 1;
            job.nextIndex = i + 1;
            if (active === job) {
              publish({
                jobId, status: 'running', total: job.total, completed: job.completed,
                skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
                currentTrackId: track.id, yieldReason: null, errors: job.errors
              });
            }
            continue;
          }
        }
        let alreadyMeasured = false;
        if (typeof hasFreshMeasurement === 'function') {
          try { alreadyMeasured = Boolean(await hasFreshMeasurement(track)); } catch { alreadyMeasured = false; }
        }
        if (job.cancelled || job.yielded || active !== job) break;
        if (alreadyMeasured) {
          job.skipped += 1;
          job.nextIndex = i + 1;
          if (active === job) {
            publish({
              jobId, status: 'running', total: job.total, completed: job.completed,
              skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
              currentTrackId: track.id, yieldReason: null, errors: job.errors
            });
          }
          continue;
        }
        job.currentTrackId = track.id;
        if (active === job) {
          publish({
            jobId, status: 'running', total: job.total, completed: job.completed,
            skipped: job.skipped, failed: job.failed, remaining: targets.length - i,
            currentTrackId: track.id, yieldReason: null, errors: job.errors
          });
        }
        try {
          const segment = await library.resolveGStreamerLocation({path: track.path, subsong: track.subsong ?? 0});
          if (job.cancelled || job.yielded || active !== job || yieldReasonNow()) {
            const yr = job.yieldReason || yieldReasonNow();
            if (!job.cancelled && active === job && yr) { job.yielded = true; job.yieldReason = yr; }
            break;
          }
          const resolvedCap = classifyAudioFormatCapability(segment?.path || track.path || '', {codec: track.codec});
          if (!resolvedCap.analyzablePcm) {
            job.skipped += 1;
            job.nextIndex = i + 1;
            if (active === job) {
              publish({
                jobId, status: 'running', total: job.total, completed: job.completed,
                skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
                currentTrackId: track.id, yieldReason: null, errors: job.errors
              });
            }
            continue;
          }
          await analysis.analyze({...segment, trackId: track.id}, {
            signal: job.controller.signal,
            persistTrackIds: [track.id],
            awaitPersistence: true
          });
          if (job.cancelled || job.yielded || active !== job) break;
          job.completed += 1;
          job.nextIndex = i + 1;
        } catch (error) {
          const isIntentionalCancel = job.cancelled || active !== job;
          const isIntentionalYield = job.yielded || Boolean(yieldReasonNow());
          if (isIntentionalCancel) break;
          if (isIntentionalYield && (error?.code === 'ERR_HIFI_CANCELLED' || error?.name === 'AbortError' || job.yielded)) {
            if (!job.yielded) {
              job.yielded = true;
              job.yieldReason = yieldReasonNow();
            }
            break;
          }
          // Unexpected AbortError or analysis/persistence error counts as a track failure
          // so count conservation (total === completed + skipped + failed + remaining) always holds.
          job.failed += 1;
          job.nextIndex = i + 1;
          if (job.errors.length < MAX_ERROR_SUMMARIES) {
            job.errors.push(Object.freeze({
              trackId: track.id,
              code: typeof error?.code === 'string' ? error.code : (error?.name === 'AbortError' ? 'ERR_HIFI_ABORTED' : 'ERR_BATCH_ANALYZE')
            }));
          }
        }
      }
      const remainingTargets = targets.slice(job.nextIndex);
      if (active === job) {
        active = null;
        const finalStatus = job.cancelled ? 'cancelled'
          : (job.yielded ? 'yielded'
            : (remainingTargets.length === 0 ? 'completed' : 'failed'));
        if (finalStatus === 'yielded' && remainingTargets.length > 0 && job.yieldReason !== 'shutdown' && job.yieldReason !== 'restricted-mode') {
          yieldedResume = {
            jobId,
            remainingIds: remainingTargets.map(t => t.id),
            total: job.total,
            completed: job.completed,
            skipped: job.skipped,
            failed: job.failed,
            errors: [...job.errors]
          };
        } else {
          yieldedResume = null;
        }
        publish({
          jobId,
          status: finalStatus,
          total: job.total,
          completed: job.completed,
          skipped: job.skipped,
          failed: job.failed,
          remaining: remainingTargets.length,
          currentTrackId: null,
          yieldReason: job.yielded ? job.yieldReason : null,
          errors: job.errors
        });
        if (finalStatus === 'yielded' && yieldedResume && !closed && !yieldReasonNow()) {
          queueMicrotask(() => resumeIfIdle());
        }
      }
    })();
    job.work = work;
    tailWork = work.catch(() => {});
    pendingWorks.add(work);
    work.finally(() => pendingWorks.delete(work)).catch(() => {});
    return snapshot;
  }

  function start({trackIds = null, maxItems = 500} = {}) {
    if (closed) throw Object.assign(new Error('应用正在退出，无法启动批量分析。'), {code: 'ERR_BATCH_UNAVAILABLE'});
    if (!library || !analysis || typeof analysis.analyze !== 'function') {
      throw Object.assign(new Error('离线分析服务当前不可用。'), {code: 'ERR_BATCH_UNAVAILABLE'});
    }
    if (Array.isArray(trackIds) && trackIds.length === 0) {
      throw Object.assign(new Error('批量分析曲目列表不能为空。'), {code: 'ERR_STILL_BAD_INPUT'});
    }
    const blocked = yieldReasonNow();
    if (blocked === 'shutdown' || blocked === 'restricted-mode') {
      return publish({
        jobId: null,
        status: 'yielded',
        total: 0,
        completed: 0,
        skipped: 0,
        failed: 0,
        remaining: 0,
        currentTrackId: null,
        yieldReason: blocked,
        errors: []
      });
    }
    if (active) {
      const old = active;
      old.cancelled = true;
      old.controller.abort();
      // Immediately detach old job's commit authority so its drain/finally cannot clobber the new job.
      active = null;
    }
    yieldedResume = null;
    const cap = Number.isInteger(maxItems) && maxItems >= 1 ? Math.min(maxItems, MAX_BATCH_TRACKS) : 500;
    const allTracks = Array.isArray(library.list?.()?.tracks) ? library.list().tracks : [];
    let targets;
    if (Array.isArray(trackIds)) {
      const byId = new Map(allTracks.map(t => [t.id, t]));
      targets = trackIds.slice(0, cap).map(id => byId.get(id)).filter(Boolean);
    } else {
      targets = allTracks.slice(0, cap);
    }
    if (blocked) {
      const jobId = targets.length ? randomUUID() : null;
      if (targets.length) {
        yieldedResume = {
          jobId,
          remainingIds: targets.map(t => t.id),
          total: targets.length,
          completed: 0,
          skipped: 0,
          failed: 0,
          errors: []
        };
      }
      return publish({
        jobId,
        status: targets.length ? 'yielded' : 'completed',
        total: targets.length,
        completed: 0,
        skipped: 0,
        failed: 0,
        remaining: targets.length,
        currentTrackId: null,
        yieldReason: targets.length ? blocked : null,
        errors: []
      });
    }
    return launchTargets(targets);
  }

  function resumeIfIdle() {
    if (closed || active || !yieldedResume) return false;
    if (yieldReasonNow()) return false;
    const saved = yieldedResume;
    yieldedResume = null;
    const allTracks = Array.isArray(library.list?.()?.tracks) ? library.list().tracks : [];
    const byId = new Map(allTracks.map(t => [t.id, t]));
    const remainingTargets = [];
    let vanished = 0;
    for (const id of saved.remainingIds) {
      const tr = byId.get(id);
      if (tr) remainingTargets.push(tr);
      else vanished += 1;
    }
    const carried = {...saved, skipped: saved.skipped + vanished};
    if (!remainingTargets.length) {
      publish({
        jobId: carried.jobId,
        status: 'completed',
        total: carried.total,
        completed: carried.completed,
        skipped: carried.skipped,
        failed: carried.failed,
        remaining: 0,
        currentTrackId: null,
        yieldReason: null,
        errors: carried.errors
      });
      return true;
    }
    launchTargets(remainingTargets, {carry: carried});
    return true;
  }

  function syncExclusiveState() {
    if (closed) return false;
    if (isAbxActive()) return yieldForExclusive('abx-active');
    if (isExclusiveActive()) return yieldForExclusive('exclusive-playback');
    return resumeIfIdle();
  }

  async function close() {
    closed = true;
    yieldedResume = null;
    cancel();
    while (pendingWorks.size > 0) {
      await Promise.allSettled([...pendingWorks]);
    }
  }

  return {
    start,
    state,
    cancel,
    yieldForExclusive,
    resumeIfIdle,
    syncExclusiveState,
    close,
    waitForIdle: async () => {
      while (pendingWorks.size > 0) {
        await Promise.allSettled([...pendingWorks]);
      }
    }
  };
}

module.exports = {createHifiBatchService, MAX_BATCH_TRACKS};
