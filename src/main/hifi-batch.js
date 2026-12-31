'use strict';

const {randomUUID} = require('node:crypto');
const {classifyAudioFormatCapability} = require('./pcm-route-capability');
const {compareAuthoritativeTrackOrder} = require('./listening-unit');
const {createHifiBatchReceiptStore} = require('./hifi-batch-receipt');

const MAX_BATCH_TRACKS = 2000;
const MAX_ERROR_SUMMARIES = 20;

function createHifiBatchService({
  library,
  analysis,
  dataDir = null,
  persistReceipt = false,
  rejectIfBusy = false,
  isExclusiveActive = () => false,
  isAbxActive = () => false,
  hasFreshMeasurement = null,
  hasFreshAlbumMeasurement = null,
  isTrackMeasuredSync = null,
  getRuntimeState = () => ({}),
  onUpdate = () => {}
} = {}) {
  let active = null;
  let yieldedResume = null;
  let closed = false;
  let jobRevision = 0;
  let tailWork = Promise.resolve();
  const pendingWorks = new Set();
  const receiptStore = createHifiBatchReceiptStore({dataDir, persist: persistReceipt});

  const loadedReceipt = receiptStore.loadSync();
  let interruptedReceipt = loadedReceipt.status === 'ok' ? loadedReceipt.receipt : null;

  function interruptedSummary() {
    if (!interruptedReceipt) return null;
    return Object.freeze({
      jobId: interruptedReceipt.jobId,
      revision: interruptedReceipt.revision,
      granularity: interruptedReceipt.granularity,
      targetCount: interruptedReceipt.targets.length,
      createdAt: interruptedReceipt.createdAt,
      updatedAt: interruptedReceipt.updatedAt,
      resumable: true
    });
  }

  let snapshot = Object.freeze({
    jobId: null,
    revision: 0,
    granularity: 'tracks',
    status: interruptedReceipt ? 'interrupted' : 'idle',
    total: 0,
    completed: 0,
    skipped: 0,
    failed: 0,
    remaining: 0,
    membersTotal: 0,
    membersCompleted: 0,
    requestedCount: 0,
    acceptedCount: 0,
    duplicateCount: 0,
    deferredCount: 0,
    currentTrackId: null,
    currentEditionKey: null,
    yieldReason: null,
    interruptedJob: interruptedSummary(),
    receiptCorrupt: receiptStore.isCorrupt(),
    errors: Object.freeze([])
  });

  function publish(next) {
    jobRevision += 1;
    snapshot = Object.freeze({
      revision: jobRevision,
      granularity: next.granularity || 'tracks',
      membersTotal: next.membersTotal ?? 0,
      membersCompleted: next.membersCompleted ?? 0,
      requestedCount: next.requestedCount ?? next.total ?? 0,
      acceptedCount: next.acceptedCount ?? next.total ?? 0,
      duplicateCount: next.duplicateCount ?? 0,
      deferredCount: next.deferredCount ?? 0,
      currentEditionKey: next.currentEditionKey ?? null,
      interruptedJob: interruptedSummary(),
      receiptCorrupt: receiptStore.isCorrupt(),
      ...next,
      errors: Object.freeze([...(next.errors || [])])
    });
    try { onUpdate(snapshot); } catch {}
    return snapshot;
  }

  function persistPlan({jobId, granularity, status, tracks, createdAt}) {
    if (!receiptStore.enabled) return;
    if (status === 'completed' || status === 'cancelled' || !tracks?.length) {
      void receiptStore.clear();
      return;
    }
    const now = Date.now();
    void receiptStore.save({
      version: 1,
      jobId,
      revision: jobRevision,
      granularity,
      status,
      createdAt: createdAt || now,
      updatedAt: now,
      targets: tracks.slice(0, MAX_BATCH_TRACKS).map(t => ({
        trackId: t.id,
        ...(typeof t.assetId === 'string' && t.assetId ? {assetId: t.assetId} : {}),
        ...(typeof t.editionKey === 'string' && t.editionKey ? {editionKey: t.editionKey} : {}),
        ...(Number.isInteger(t.subsong) && t.subsong >= 0 ? {subsong: t.subsong} : {})
      }))
    });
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
    if (interruptedReceipt && (!jobId || interruptedReceipt.jobId === jobId) && !active && !yieldedResume) {
      const oldId = interruptedReceipt.jobId;
      interruptedReceipt = null;
      void receiptStore.clear();
      publish({
        jobId: oldId,
        granularity: snapshot.granularity,
        status: 'cancelled',
        total: 0,
        completed: 0,
        skipped: 0,
        failed: 0,
        remaining: 0,
        currentTrackId: null,
        currentEditionKey: null,
        yieldReason: null,
        errors: []
      });
      return {cancelled: true, state: snapshot};
    }
    if (yieldedResume && (!jobId || yieldedResume.jobId === jobId)) {
      const saved = yieldedResume;
      yieldedResume = null;
      void receiptStore.clear();
      if (!active) {
        publish({
          jobId: saved.jobId,
          granularity: saved.granularity || 'tracks',
          status: 'cancelled',
          total: saved.total,
          completed: saved.completed,
          skipped: saved.skipped,
          failed: saved.failed,
          remaining: saved.granularity === 'editions'
            ? (saved.remainingEditions?.length ?? 0)
            : (saved.remainingIds?.length ?? 0),
          membersTotal: saved.membersTotal ?? 0,
          membersCompleted: saved.membersCompleted ?? 0,
          requestedCount: saved.requestedCount ?? saved.total,
          acceptedCount: saved.acceptedCount ?? saved.total,
          duplicateCount: saved.duplicateCount ?? 0,
          deferredCount: saved.deferredCount ?? 0,
          currentTrackId: null,
          currentEditionKey: null,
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
    void receiptStore.clear();
    return {cancelled: true, state: snapshot};
  }

  function yieldForExclusive(reason = 'exclusive-playback') {
    if (!active || active.cancelled || active.yielded) return false;
    active.yielded = true;
    active.yieldReason = reason;
    active.controller.abort();
    return true;
  }

  function buildEditionUnits(tracks) {
    const groups = new Map();
    for (const track of tracks) {
      if (!track || typeof track.editionKey !== 'string' || !track.editionKey.trim()) continue;
      const key = track.editionKey.trim();
      let list = groups.get(key);
      if (!list) { list = []; groups.set(key, list); }
      list.push(track);
    }
    const units = [];
    for (const [editionKey, list] of groups.entries()) {
      const members = list.slice().sort(compareAuthoritativeTrackOrder);
      units.push({editionKey, members});
    }
    return units;
  }

  function launchEditionUnits(units, {carry = null, meta = {}} = {}) {
    const jobId = carry?.jobId || randomUUID();
    const createdAt = carry?.createdAt || Date.now();
    const totalMembers = carry ? carry.membersTotal : units.reduce((acc, u) => acc + u.members.length, 0);
    const job = {
      jobId,
      granularity: 'editions',
      createdAt,
      controller: new AbortController(),
      cancelled: false,
      yielded: false,
      yieldReason: null,
      total: carry ? carry.total : units.length,
      completed: carry ? carry.completed : 0,
      skipped: carry ? carry.skipped : 0,
      failed: carry ? carry.failed : 0,
      membersTotal: totalMembers,
      membersCompleted: carry ? carry.membersCompleted : 0,
      requestedCount: carry?.requestedCount ?? meta.requestedCount ?? units.length,
      acceptedCount: carry?.acceptedCount ?? meta.acceptedCount ?? units.length,
      duplicateCount: carry?.duplicateCount ?? meta.duplicateCount ?? 0,
      deferredCount: carry?.deferredCount ?? meta.deferredCount ?? 0,
      currentTrackId: null,
      currentEditionKey: null,
      errors: carry ? [...carry.errors] : [],
      nextIndex: 0,
      units
    };
    active = job;
    interruptedReceipt = null;
    const flatTracks = units.flatMap(u => u.members);
    persistPlan({jobId, granularity: 'editions', status: units.length ? 'running' : 'completed', tracks: flatTracks, createdAt});
    publish({
      jobId,
      granularity: 'editions',
      status: units.length ? 'running' : 'completed',
      total: job.total,
      completed: job.completed,
      skipped: job.skipped,
      failed: job.failed,
      remaining: units.length,
      membersTotal: job.membersTotal,
      membersCompleted: job.membersCompleted,
      requestedCount: job.requestedCount,
      acceptedCount: job.acceptedCount,
      duplicateCount: job.duplicateCount,
      deferredCount: job.deferredCount,
      currentTrackId: null,
      currentEditionKey: null,
      yieldReason: null,
      errors: job.errors
    });
    if (!units.length) {
      if (active === job) active = null;
      return snapshot;
    }

    const prevTail = tailWork;
    const work = (async () => {
      await prevTail.catch(() => {});
      for (let i = 0; i < units.length; i++) {
        job.nextIndex = i;
        const unit = units[i];
        if (job.cancelled || active !== job) break;
        const reason = job.yielded ? job.yieldReason : yieldReasonNow();
        if (reason) {
          job.yielded = true;
          job.yieldReason = reason;
          break;
        }
        const playableMembers = unit.members.filter(m => m && m.valid !== false && m.supported !== false);
        if (!playableMembers.length || playableMembers.length !== unit.members.length) {
          job.skipped += 1;
          job.nextIndex = i + 1;
          if (active === job) {
            publish({
              jobId, granularity: 'editions', status: 'running', total: job.total, completed: job.completed,
              skipped: job.skipped, failed: job.failed, remaining: units.length - job.nextIndex,
              membersTotal: job.membersTotal, membersCompleted: job.membersCompleted,
              requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
              duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
              currentTrackId: null, currentEditionKey: unit.editionKey, yieldReason: null, errors: job.errors
            });
          }
          continue;
        }
        let alreadyFresh = false;
        if (typeof hasFreshAlbumMeasurement === 'function') {
          try { alreadyFresh = Boolean(await hasFreshAlbumMeasurement(unit.editionKey, unit.members)); } catch { alreadyFresh = false; }
        }
        if (job.cancelled || job.yielded || active !== job) break;
        if (alreadyFresh) {
          job.skipped += 1;
          job.nextIndex = i + 1;
          if (active === job) {
            publish({
              jobId, granularity: 'editions', status: 'running', total: job.total, completed: job.completed,
              skipped: job.skipped, failed: job.failed, remaining: units.length - job.nextIndex,
              membersTotal: job.membersTotal, membersCompleted: job.membersCompleted,
              requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
              duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
              currentTrackId: null, currentEditionKey: unit.editionKey, yieldReason: null, errors: job.errors
            });
          }
          continue;
        }
        job.currentEditionKey = unit.editionKey;
        if (active === job) {
          publish({
            jobId, granularity: 'editions', status: 'running', total: job.total, completed: job.completed,
            skipped: job.skipped, failed: job.failed, remaining: units.length - i,
            membersTotal: job.membersTotal, membersCompleted: job.membersCompleted,
            requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
            duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
            currentTrackId: null, currentEditionKey: unit.editionKey, yieldReason: null, errors: job.errors
          });
        }
        try {
          const segments = [];
          let nonAnalyzable = false;
          for (const member of unit.members) {
            const seg = await library.resolveGStreamerLocation({path: member.path, subsong: member.subsong ?? 0});
            if (job.cancelled || job.yielded || active !== job || yieldReasonNow()) break;
            const cap = classifyAudioFormatCapability(seg?.path || member.path || '', {codec: member.codec});
            if (!cap.analyzablePcm) { nonAnalyzable = true; break; }
            segments.push({...seg, trackId: member.id});
          }
          if (job.cancelled || job.yielded || active !== job || yieldReasonNow()) {
            const yr = job.yieldReason || yieldReasonNow();
            if (!job.cancelled && active === job && yr) { job.yielded = true; job.yieldReason = yr; }
            break;
          }
          if (nonAnalyzable || !segments.length) {
            job.skipped += 1;
            job.nextIndex = i + 1;
            continue;
          }
          if (typeof analysis.analyzeAlbum === 'function') {
            await analysis.analyzeAlbum(segments, {
              signal: job.controller.signal,
              persistTrackIds: unit.members.map(m => m.id),
              awaitPersistence: true
            });
          } else {
            for (const seg of segments) {
              await analysis.analyze(seg, {
                signal: job.controller.signal,
                persistTrackIds: [seg.trackId],
                awaitPersistence: true
              });
            }
          }
          if (job.cancelled || job.yielded || active !== job) break;
          job.completed += 1;
          job.membersCompleted += unit.members.length;
          job.nextIndex = i + 1;
          persistPlan({
            jobId, granularity: 'editions', status: 'running',
            tracks: units.slice(job.nextIndex).flatMap(u => u.members), createdAt
          });
        } catch (error) {
          const isIntentionalCancel = job.cancelled || active !== job;
          const isIntentionalYield = job.yielded || Boolean(yieldReasonNow());
          if (isIntentionalCancel) break;
          if (isIntentionalYield && (error?.code === 'ERR_HIFI_CANCELLED' || error?.name === 'AbortError' || job.yielded)) {
            if (!job.yielded) { job.yielded = true; job.yieldReason = yieldReasonNow(); }
            break;
          }
          job.failed += 1;
          job.nextIndex = i + 1;
          if (job.errors.length < MAX_ERROR_SUMMARIES) {
            job.errors.push(Object.freeze({
              editionKey: unit.editionKey,
              code: typeof error?.code === 'string' ? error.code : (error?.name === 'AbortError' ? 'ERR_HIFI_ABORTED' : 'ERR_BATCH_ANALYZE')
            }));
          }
        }
      }
      const remainingUnits = units.slice(job.nextIndex);
      if (active === job) {
        active = null;
        const finalStatus = job.cancelled ? 'cancelled'
          : (job.yielded ? 'yielded'
            : (remainingUnits.length === 0 ? 'completed' : 'failed'));
        if (finalStatus === 'yielded' && remainingUnits.length > 0 && job.yieldReason !== 'shutdown' && job.yieldReason !== 'restricted-mode') {
          yieldedResume = {
            jobId,
            granularity: 'editions',
            createdAt,
            remainingEditions: remainingUnits.map(u => ({editionKey: u.editionKey, trackIds: u.members.map(m => m.id)})),
            total: job.total,
            completed: job.completed,
            skipped: job.skipped,
            failed: job.failed,
            membersTotal: job.membersTotal,
            membersCompleted: job.membersCompleted,
            requestedCount: job.requestedCount,
            acceptedCount: job.acceptedCount,
            duplicateCount: job.duplicateCount,
            deferredCount: job.deferredCount,
            errors: [...job.errors]
          };
          persistPlan({jobId, granularity: 'editions', status: 'yielded', tracks: remainingUnits.flatMap(u => u.members), createdAt});
        } else {
          yieldedResume = null;
          if (finalStatus === 'completed' || finalStatus === 'cancelled') {
            void receiptStore.clear();
          } else if (remainingUnits.length > 0) {
            persistPlan({jobId, granularity: 'editions', status: 'interrupted', tracks: remainingUnits.flatMap(u => u.members), createdAt});
          }
        }
        publish({
          jobId,
          granularity: 'editions',
          status: finalStatus,
          total: job.total,
          completed: job.completed,
          skipped: job.skipped,
          failed: job.failed,
          remaining: remainingUnits.length,
          membersTotal: job.membersTotal,
          membersCompleted: job.membersCompleted,
          requestedCount: job.requestedCount,
          acceptedCount: job.acceptedCount,
          duplicateCount: job.duplicateCount,
          deferredCount: job.deferredCount,
          currentTrackId: null,
          currentEditionKey: null,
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

  function launchTargets(targets, {carry = null, meta = {}} = {}) {
    const jobId = carry?.jobId || randomUUID();
    const createdAt = carry?.createdAt || Date.now();
    const job = {
      jobId,
      granularity: 'tracks',
      createdAt,
      controller: new AbortController(),
      cancelled: false,
      yielded: false,
      yieldReason: null,
      total: carry ? carry.total : targets.length,
      completed: carry ? carry.completed : 0,
      skipped: carry ? carry.skipped : 0,
      failed: carry ? carry.failed : 0,
      requestedCount: carry?.requestedCount ?? meta.requestedCount ?? targets.length,
      acceptedCount: carry?.acceptedCount ?? meta.acceptedCount ?? targets.length,
      duplicateCount: carry?.duplicateCount ?? meta.duplicateCount ?? 0,
      deferredCount: carry?.deferredCount ?? meta.deferredCount ?? 0,
      currentTrackId: null,
      errors: carry ? [...carry.errors] : [],
      nextIndex: 0,
      targets
    };
    active = job;
    interruptedReceipt = null;
    persistPlan({jobId, granularity: 'tracks', status: targets.length ? 'running' : 'completed', tracks: targets, createdAt});
    publish({
      jobId,
      granularity: 'tracks',
      status: targets.length ? 'running' : 'completed',
      total: job.total,
      completed: job.completed,
      skipped: job.skipped,
      failed: job.failed,
      remaining: targets.length,
      requestedCount: job.requestedCount,
      acceptedCount: job.acceptedCount,
      duplicateCount: job.duplicateCount,
      deferredCount: job.deferredCount,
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
              jobId, granularity: 'tracks', status: 'running', total: job.total, completed: job.completed,
              skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
              requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
              duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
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
                jobId, granularity: 'tracks', status: 'running', total: job.total, completed: job.completed,
                skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
                requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
                duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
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
              jobId, granularity: 'tracks', status: 'running', total: job.total, completed: job.completed,
              skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
              requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
              duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
              currentTrackId: track.id, yieldReason: null, errors: job.errors
            });
          }
          continue;
        }
        job.currentTrackId = track.id;
        if (active === job) {
          publish({
            jobId, granularity: 'tracks', status: 'running', total: job.total, completed: job.completed,
            skipped: job.skipped, failed: job.failed, remaining: targets.length - i,
            requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
            duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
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
                jobId, granularity: 'tracks', status: 'running', total: job.total, completed: job.completed,
                skipped: job.skipped, failed: job.failed, remaining: targets.length - job.nextIndex,
                requestedCount: job.requestedCount, acceptedCount: job.acceptedCount,
                duplicateCount: job.duplicateCount, deferredCount: job.deferredCount,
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
          persistPlan({jobId, granularity: 'tracks', status: 'running', tracks: targets.slice(job.nextIndex), createdAt});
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
            granularity: 'tracks',
            createdAt,
            remainingIds: remainingTargets.map(t => t.id),
            total: job.total,
            completed: job.completed,
            skipped: job.skipped,
            failed: job.failed,
            requestedCount: job.requestedCount,
            acceptedCount: job.acceptedCount,
            duplicateCount: job.duplicateCount,
            deferredCount: job.deferredCount,
            errors: [...job.errors]
          };
          persistPlan({jobId, granularity: 'tracks', status: 'yielded', tracks: remainingTargets, createdAt});
        } else {
          yieldedResume = null;
          if (finalStatus === 'completed' || finalStatus === 'cancelled') {
            void receiptStore.clear();
          } else if (remainingTargets.length > 0) {
            persistPlan({jobId, granularity: 'tracks', status: 'interrupted', tracks: remainingTargets, createdAt});
          }
        }
        publish({
          jobId,
          granularity: 'tracks',
          status: finalStatus,
          total: job.total,
          completed: job.completed,
          skipped: job.skipped,
          failed: job.failed,
          remaining: remainingTargets.length,
          requestedCount: job.requestedCount,
          acceptedCount: job.acceptedCount,
          duplicateCount: job.duplicateCount,
          deferredCount: job.deferredCount,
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

  function start({
    trackIds = null,
    maxItems = 500,
    granularity = 'tracks',
    resumeJobId = null,
    replaceJobId = null,
    replaceRevision = null,
    measuredTrackIds = null
  } = {}) {
    if (closed) throw Object.assign(new Error('应用正在退出，无法启动批量分析。'), {code: 'ERR_BATCH_UNAVAILABLE'});
    if (!library || !analysis || typeof analysis.analyze !== 'function') {
      throw Object.assign(new Error('离线分析服务当前不可用。'), {code: 'ERR_BATCH_UNAVAILABLE'});
    }
    if (!['tracks', 'editions'].includes(granularity)) {
      throw Object.assign(new Error('批量分析粒度无效。'), {code: 'ERR_STILL_BAD_INPUT'});
    }
    if (resumeJobId !== null && (trackIds !== null || replaceJobId !== null)) {
      throw Object.assign(new Error('恢复任务参数与新任务参数互斥。'), {code: 'ERR_STILL_BAD_INPUT'});
    }
    if (Array.isArray(trackIds) && trackIds.length === 0) {
      throw Object.assign(new Error('批量分析曲目列表不能为空。'), {code: 'ERR_STILL_BAD_INPUT'});
    }
    const blocked = yieldReasonNow();
    if (blocked === 'shutdown' || blocked === 'restricted-mode') {
      return publish({
        jobId: null,
        granularity,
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

    const busyJobId = active?.jobId || yieldedResume?.jobId || null;
    if (busyJobId && rejectIfBusy) {
      const wantsReplace = typeof replaceJobId === 'string' && replaceJobId === busyJobId &&
        Number.isSafeInteger(replaceRevision) && replaceRevision === snapshot.revision;
      if (!wantsReplace) {
        throw Object.assign(new Error('已有正在进行或等待让路的批量分析任务，请先取消或确认替换。'), {
          code: 'ERR_BATCH_BUSY',
          existingJobId: busyJobId,
          existingRevision: snapshot.revision
        });
      }
    }

    if (resumeJobId !== null) {
      if (!interruptedReceipt || interruptedReceipt.jobId !== resumeJobId) {
        throw Object.assign(new Error('未找到可恢复的中断批量分析计划。'), {code: 'ERR_BATCH_NOT_FOUND'});
      }
      const saved = interruptedReceipt;
      interruptedReceipt = null;
      const allTracks = Array.isArray(library.list?.()?.tracks) ? library.list().tracks : [];
      const byId = new Map(allTracks.map(t => [t.id, t]));
      const resumedTracks = saved.targets.map(item => byId.get(item.trackId)).filter(Boolean);
      if (saved.granularity === 'editions') {
        const units = buildEditionUnits(resumedTracks);
        return launchEditionUnits(units, {meta: {requestedCount: units.length, acceptedCount: units.length}});
      }
      return launchTargets(resumedTracks, {meta: {requestedCount: saved.targets.length, acceptedCount: resumedTracks.length}});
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
    const byId = new Map(allTracks.map(t => [t.id, t]));
    let candidates;
    let requestedCount = 0;
    let duplicateCount = 0;
    if (Array.isArray(trackIds)) {
      requestedCount = trackIds.length;
      const seen = new Set();
      candidates = [];
      for (const id of trackIds) {
        if (seen.has(id)) { duplicateCount += 1; continue; }
        seen.add(id);
        const tr = byId.get(id);
        if (tr) candidates.push(tr);
      }
    } else {
      requestedCount = allTracks.length;
      // Prioritize unmeasured/stale tracks before capping large libraries.
      const checkMeasured = measuredTrackIds instanceof Set
        ? tr => measuredTrackIds.has(tr.id)
        : (typeof isTrackMeasuredSync === 'function' ? isTrackMeasuredSync : null);
      if (checkMeasured) {
        const unmeasured = [];
        const measured = [];
        for (const tr of allTracks) {
          if (checkMeasured(tr)) measured.push(tr);
          else unmeasured.push(tr);
        }
        candidates = [...unmeasured, ...measured];
      } else {
        candidates = allTracks;
      }
    }

    if (granularity === 'editions') {
      const allUnits = buildEditionUnits(candidates);
      const units = [];
      let memberBudgetUsed = 0;
      for (const unit of allUnits) {
        if (units.length >= cap) break;
        if (memberBudgetUsed + unit.members.length > MAX_BATCH_TRACKS) continue;
        units.push(unit);
        memberBudgetUsed += unit.members.length;
      }
      const deferredCount = Math.max(0, allUnits.length - units.length);
      const meta = {requestedCount: allUnits.length, acceptedCount: units.length, duplicateCount, deferredCount};
      if (blocked) {
        const jobId = units.length ? randomUUID() : null;
        const membersTotal = units.reduce((acc, u) => acc + u.members.length, 0);
        if (units.length) {
          const createdAt = Date.now();
          yieldedResume = {
            jobId,
            granularity: 'editions',
            createdAt,
            remainingEditions: units.map(u => ({editionKey: u.editionKey, trackIds: u.members.map(m => m.id)})),
            total: units.length,
            completed: 0,
            skipped: 0,
            failed: 0,
            membersTotal,
            membersCompleted: 0,
            ...meta,
            errors: []
          };
          persistPlan({jobId, granularity: 'editions', status: 'yielded', tracks: units.flatMap(u => u.members), createdAt});
        }
        return publish({
          jobId,
          granularity: 'editions',
          status: units.length ? 'yielded' : 'completed',
          total: units.length,
          completed: 0,
          skipped: 0,
          failed: 0,
          remaining: units.length,
          membersTotal,
          membersCompleted: 0,
          ...meta,
          currentTrackId: null,
          currentEditionKey: null,
          yieldReason: units.length ? blocked : null,
          errors: []
        });
      }
      return launchEditionUnits(units, {meta});
    }

    const targets = candidates.slice(0, cap);
    const deferredCount = Math.max(0, candidates.length - targets.length);
    const meta = {requestedCount, acceptedCount: targets.length, duplicateCount, deferredCount};
    if (blocked) {
      const jobId = targets.length ? randomUUID() : null;
      if (targets.length) {
        const createdAt = Date.now();
        yieldedResume = {
          jobId,
          granularity: 'tracks',
          createdAt,
          remainingIds: targets.map(t => t.id),
          total: targets.length,
          completed: 0,
          skipped: 0,
          failed: 0,
          ...meta,
          errors: []
        };
        persistPlan({jobId, granularity: 'tracks', status: 'yielded', tracks: targets, createdAt});
      }
      return publish({
        jobId,
        granularity: 'tracks',
        status: targets.length ? 'yielded' : 'completed',
        total: targets.length,
        completed: 0,
        skipped: 0,
        failed: 0,
        remaining: targets.length,
        ...meta,
        currentTrackId: null,
        yieldReason: targets.length ? blocked : null,
        errors: []
      });
    }
    return launchTargets(targets, {meta});
  }

  function resumeIfIdle() {
    if (closed || active || !yieldedResume) return false;
    if (yieldReasonNow()) return false;
    const saved = yieldedResume;
    yieldedResume = null;
    const allTracks = Array.isArray(library.list?.()?.tracks) ? library.list().tracks : [];
    const byId = new Map(allTracks.map(t => [t.id, t]));
    if (saved.granularity === 'editions') {
      const remainingUnits = [];
      let vanished = 0;
      for (const entry of saved.remainingEditions || []) {
        const members = entry.trackIds.map(id => byId.get(id)).filter(Boolean);
        if (members.length) remainingUnits.push({editionKey: entry.editionKey, members});
        else vanished += 1;
      }
      const carried = {...saved, skipped: saved.skipped + vanished};
      if (!remainingUnits.length) {
        void receiptStore.clear();
        publish({
          jobId: carried.jobId,
          granularity: 'editions',
          status: 'completed',
          total: carried.total,
          completed: carried.completed,
          skipped: carried.skipped,
          failed: carried.failed,
          remaining: 0,
          membersTotal: carried.membersTotal ?? 0,
          membersCompleted: carried.membersCompleted ?? 0,
          requestedCount: carried.requestedCount ?? carried.total,
          acceptedCount: carried.acceptedCount ?? carried.total,
          duplicateCount: carried.duplicateCount ?? 0,
          deferredCount: carried.deferredCount ?? 0,
          currentTrackId: null,
          currentEditionKey: null,
          yieldReason: null,
          errors: carried.errors
        });
        return true;
      }
      launchEditionUnits(remainingUnits, {carry: carried});
      return true;
    }
    const remainingTargets = [];
    let vanished = 0;
    for (const id of saved.remainingIds) {
      const tr = byId.get(id);
      if (tr) remainingTargets.push(tr);
      else vanished += 1;
    }
    const carried = {...saved, skipped: saved.skipped + vanished};
    if (!remainingTargets.length) {
      void receiptStore.clear();
      publish({
        jobId: carried.jobId,
        granularity: 'tracks',
        status: 'completed',
        total: carried.total,
        completed: carried.completed,
        skipped: carried.skipped,
        failed: carried.failed,
        remaining: 0,
        requestedCount: carried.requestedCount ?? carried.total,
        acceptedCount: carried.acceptedCount ?? carried.total,
        duplicateCount: carried.duplicateCount ?? 0,
        deferredCount: carried.deferredCount ?? 0,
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
    // Preserve receipt as interrupted on clean shutdown when work remains (never wipe plan).
    if (active && !active.cancelled) {
      active.yielded = true;
      active.yieldReason = 'shutdown';
      active.controller.abort();
    } else if (yieldedResume) {
      const rem = yieldedResume.granularity === 'editions'
        ? (yieldedResume.remainingEditions || []).flatMap(e => e.trackIds.map(id => ({id, editionKey: e.editionKey})))
        : (yieldedResume.remainingIds || []).map(id => ({id}));
      persistPlan({
        jobId: yieldedResume.jobId,
        granularity: yieldedResume.granularity || 'tracks',
        status: 'interrupted',
        tracks: rem,
        createdAt: yieldedResume.createdAt
      });
    }
    yieldedResume = null;
    while (pendingWorks.size > 0) {
      await Promise.allSettled([...pendingWorks]);
    }
    await receiptStore.drain();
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
      await receiptStore.drain();
    }
  };
}

module.exports = {createHifiBatchService, MAX_BATCH_TRACKS};
