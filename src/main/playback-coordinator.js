'use strict';

const {boundedMilliseconds, errorWith} = require('./transport-primitives');

const LOCAL = 'local';
const cancelled = () => Object.assign(new Error('播放请求已被较新的播放或控制操作取消。'), {code: 'STILL_CANCELLED'});
const active = value => value?.available !== false && ['playing', 'paused'].includes(value?.state);

// The local engine owns cancellable preparation and verification. cancelPending()
// must invalidate all future commits synchronously and return a barrier for already
// dispatched transport writes only. A play promise must never occupy this lane.
function createPlaybackCoordinator({engines, defaultSource = LOCAL, preemptPreview, fenceTimeoutMs, clock = {}} = {}) {
  if (defaultSource !== LOCAL) throw new Error('仅支持本地播放引擎。');
  const engine = engines?.local;
  if (!engine) throw new Error('A default playback engine is required');
  if (Object.keys(engines).some(source => source !== LOCAL)) throw new Error('仅支持本地播放引擎。');
  const setTimer = clock.setTimeout || setTimeout, clearTimer = clock.clearTimeout || clearTimeout;
  function waitBarrier(promise) {
    let timer;
    return Promise.race([Promise.resolve(promise), new Promise((_resolve, reject) => {
      timer = setTimer(() => reject(errorWith('STILL_TRANSPORT_UNCERTAIN',
        '旧播放写入在时限内未完成；未派发新的设备释放或控制。')), boundedMilliseconds(fenceTimeoutMs, 25000));
    })]).finally(() => clearTimer(timer));
  }
  let engineState, reads = 0, publishedRead = 0;
  // A stopped observation alone cannot clear possible device ownership.
  let mayOwnOutput = true;
  const operations = new Set();
  let generation = 0, epoch = 0, revision = 0, intent = null, volumeIntent = null, closed = false, shutdown = null;
  let transition = Promise.resolve(), lastSource = null;
  let navigation = null, normalOperations = 0, previewLease = null, timedStop = null, pendingPlayCount = 0, pendingCommandAcquireCount = 0;
  const exclusiveListeners = new Set();
  const EXCLUSIVE_ACQUIRE_METHODS = new Set(['resume', 'toggle', 'next', 'previous', 'recoverPaused', 'selectPlaybackContext']);
  function notifyExclusive(phase) {
    for (const listener of exclusiveListeners) {
      try { listener(phase); } catch {}
    }
  }

  function withNormalOutput(action, context) {
    if (closed) return Promise.reject(cancelled());
    const proceed = () => {
      if (closed) throw cancelled();
      context?.check();
      return action();
    };
    if (!preemptPreview) return Promise.resolve().then(proceed);
    normalOperations++;
    const work = Promise.resolve().then(async () => {
      if (closed) throw cancelled();
      const release = await preemptPreview();
      if (release?.released !== true || previewLease)
        throw errorWith('ABX_RELEASE_UNVERIFIED', '盲听音频输出尚未释放。');
      return proceed();
    });
    return work.finally(() => {normalOperations--;});
  }

  function acquirePreview({leaseId, signal}) {
    const check = () => {
      if (closed || signal?.aborted || normalOperations || previewLease) throw cancelled();
    };
    return shortTransition(async () => {
      check();
      const context = beginIntent({intent: 'preview', source: LOCAL});
      if (mayOwnOutput) {
        await waitBarrier(context.barrier);
        context.check(); check();
        if (typeof engine.exitAbLoopForPreview === 'function') {
          await engine.exitAbLoopForPreview(context);
          context.check(); check();
        }
        const proof = await engine.releaseOutput?.(context);
        context.check();
        if (!confirmsRelease(proof)) throw errorWith('ABX_RELEASE_UNVERIFIED', '常规播放的设备释放尚未确认。');
        markReleased();
        check();
      }
      previewLease = leaseId;
      return () => {
        if (previewLease !== leaseId) throw cancelled();
        previewLease = null;
        epoch++;
      };
    });
  }

  function confirmsRelease(proof) {
    const evidence = proof?.evidence;
    return proof?.released === true && evidence && typeof evidence === 'object' && !Array.isArray(evidence) && Object.keys(evidence).length > 0;
  }
  function markReleased() {
    engineState = undefined;
    mayOwnOutput = false;
    epoch++;
  }
  function requireLocal(source) {
    if (source !== LOCAL) throw errorWith('STILL_SOURCE_UNSUPPORTED', '仅支持本地播放引擎。');
  }
  function cancelWrites(request) {
    try {return Promise.resolve(engine.cancelPending?.(request));}
    catch (error) {return Promise.reject(error);}
  }
  function makeContext(volumeOnly = false) {
    const controller = new AbortController(), id = generation;
    const interrupted = new Promise((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(cancelled()), {once: true});
    });
    interrupted.catch(() => {});
    return {generation: id, controller, signal: controller.signal, interrupted,
      check() {if (closed || controller.signal.aborted || (!volumeOnly && id !== generation)) throw cancelled();}};
  }
  function beginIntent(hint = {intent: 'cancel'}) {
    if (closed) throw new Error('Playback coordinator has been closed');
    intent?.controller.abort();
    const preserveVolume = hint.source === LOCAL &&
      (hint.intent === 'play' || (hint.intent === 'command' && ['next', 'previous'].includes(hint.method)));
    if (!preserveVolume) {volumeIntent?.controller.abort(); volumeIntent = null;}
    navigation = null;
    generation++;
    const context = makeContext();
    if (preserveVolume) {
      const initial = volumeIntent;
      context.waitForVolume = async () => {
        let gain = volumeIntent || initial;
        while (gain) {
          try {await gain.applied.promise;}
          catch (error) {if (!gain.signal.aborted) throw error;}
          context.check();
          if (gain === volumeIntent) return;
          gain = volumeIntent;
        }
      };
    }
    // Invoke synchronously: a newer play/stop must cancel old pending commits
    // before any asynchronous library lookup, release probe or transport wait.
    const request = preserveVolume ? {...hint, preserveVolume} : hint;
    if (hint.intent === 'play' ||
        (hint.intent === 'command' && (EXCLUSIVE_ACQUIRE_METHODS.has(hint.method) || hint.method === 'peqSave'))) {
      mayOwnOutput = true;
    }
    context.barrier = cancelWrites(request);
    context.barrier.catch(() => {});
    intent = context;
    epoch++;
    return context;
  }
  function beginVolume() {
    if (closed) throw cancelled();
    // Supersede only volume requests; a selected track may still be opening.
    volumeIntent?.controller.abort();
    const context = makeContext(true);
    context.applied = Promise.withResolvers();
    context.applied.promise.catch(() => {});
    return volumeIntent = context;
  }
  function run(context, action) {
    const work = Promise.resolve().then(() => {context.check(); return action();});
    operations.add(work);
    work.finally(() => operations.delete(work)).catch(() => {});
    return Promise.race([work, context.interrupted]);
  }
  function shortTransition(action) {
    const task = transition.then(action);
    transition = task.catch(() => {});
    return task;
  }
  async function read({isCurrent, onCommit} = {}) {
    const sequence = ++reads, readEpoch = epoch;
    let value;
    try {
      value = await engine.getState();
      if (!value || typeof value !== 'object') throw new Error('Playback engine returned no state');
    } catch (error) {
      value = {available: false, state: 'unavailable', position: 0, duration: 0, volume: null, error: error.message};
    }
    if ((isCurrent && !isCurrent()) || readEpoch !== epoch) return null;
    const sample = {...value};
    if (sequence > publishedRead) {
      engineState = sample;
      if (active(sample)) mayOwnOutput = true;
      publishedRead = sequence;
      revision++;
      if (onCommit) return onCommit();
    }
    return onCommit ? null : sample;
  }
  function snapshot() {
    const value = engineState || {
      available: false, state: 'unavailable', position: 0, duration: 0, volume: null,
      error: '尚未读取到播放引擎状态。'
    };
    const source = active(value) ? LOCAL : null;
    if (source) lastSource = source;
    return {...value, source, lastSource, generation, revision};
  }
  function snapshotWithEngine() {return {state: snapshot(), engineState: {...engineState}};}
  async function getState() {
    await read();
    return snapshot();
  }
  async function getStateWithEngine(source) {
    requireLocal(source);
    await read();
    return snapshotWithEngine();
  }
  async function readBackgroundState(source, {isCurrent} = {}) {
    requireLocal(source);
    if (isCurrent && !isCurrent()) return null;
    // Capture the aggregate and local source card in the same commit.
    return read({isCurrent, onCommit: snapshotWithEngine});
  }
  function checkCurrentSource(source, expectedGeneration) {
    if (closed || source !== LOCAL || expectedGeneration !== generation)
      throw errorWith('STILL_CONTEXT_CHANGED', '当前播放来源或播放列表已改变，请刷新后重试。');
  }
  function confirmsReadback(value, stopped) {
    return value?.available === true && value.stale !== true && value.controlUncertain !== true &&
      (stopped ? value.state === 'stopped' : ['playing', 'paused', 'stopped'].includes(value.state));
  }
  function verifyFreshState(observed, stopped = false) {
    // Both this operation's read and the most recently published read must
    // agree. Check synchronously at the release boundary, with no await gap.
    const state = snapshot();
    if (!confirmsReadback(observed, stopped) || !confirmsReadback(state, stopped)) {
      throw errorWith('STILL_TRANSPORT_UNCERTAIN', '当前播放或停止读回尚未确认；未继续释放输出。');
    }
  }

  const service = {
    getState, getStateWithEngine, readBackgroundState, withNormalOutput, acquirePreview,
    // Preserve the diagnostic schema without invoking a retired handoff adapter.
    cachedHandoffStatus() {return {current: null, history: [], pendingRestore: false, exitUnverified: false};},
    async getEngineState(source) {requireLocal(source); await read(); return {...engineState};},
    currentGeneration: () => generation,
    currentRevision: () => revision,
    isAcquiringOutput: () => pendingPlayCount > 0 || pendingCommandAcquireCount > 0,
    // Explicit backend reconnect invalidates in-flight intents synchronously.
    // Invalidating an intent is never proof that audio has stopped.
    cancelPending() {
      const context = beginIntent();
      return Promise.allSettled([waitBarrier(context.barrier)]);
    },
    // prepare runs outside the short transition lane, so a slow track lookup or
    // playlist expansion cannot delay a newer play/pause/stop.
    play({source = defaultSource, input, prepare} = {}) {
      let context;
      try {requireLocal(source); context = beginIntent({intent: 'play', source});}
      catch (error) {return Promise.reject(error);}
      pendingPlayCount++;
      notifyExclusive('before-acquire');
      return run(context, () => withNormalOutput(async () => {
        context.check();
        const prepared = prepare ? await prepare(context) : input;
        context.check();
        let playback;
        try {await shortTransition(async () => {
          context.check();
          mayOwnOutput = true;
          epoch++;
          // Calling play dispatches cancellable adapter work. Deliberately do
          // not return/await its long materialization or verification promise.
          playback = Promise.resolve(engine.play(prepared, context));
          playback.catch(() => {});
        });} catch (error) {
          if (context.generation === generation) {epoch++; await getState();}
          context.check(); throw error;
        }
        let result;
        try {result = await playback;}
        catch (error) {
          if (context.generation === generation) {epoch++; await getState();}
          context.check();
          throw error;
        }
        context.check();
        epoch++;
        const state = await getState();
        context.check();
        return {...state, ...(Number.isInteger(result?.skippedCount) ? {skippedCount: result.skippedCount} : {})};
      }, context)).finally(() => {
        pendingPlayCount = Math.max(0, pendingPlayCount - 1);
        notifyExclusive('settled');
      });
    },
    commandForCurrentSource(source, expectedGeneration, method, ...args) {
      try {checkCurrentSource(source, expectedGeneration);} catch (error) {return Promise.reject(error);}
      return service.command(method, ...args);
    },
    async setEndLatch({generation: expectedGeneration = generation, ...request}) {
      const check = () => checkCurrentSource(LOCAL, expectedGeneration);
      check();
      if (previewLease) throw cancelled();
      normalOperations++;
      const work = (async () => {
        await engine.setEndLatch(request, {check});
        check();
        epoch++;
        const state = await getState(); check(); return state;
      })();
      operations.add(work);
      try {return await work;}
      finally {
        operations.delete(work);
        normalOperations = Math.max(0, normalOperations - 1);
      }
    },
    canRecoverPaused({generation: expectedGeneration, holdGeneration, action} = {}) {
      if (pendingPlayCount > 0) {
        throw errorWith('STILL_CONTEXT_CHANGED', '已有新的播放请求正在准备，已取消旧的暂停恢复。');
      }
      if (expectedGeneration !== undefined) checkCurrentSource(LOCAL, expectedGeneration);
      if (typeof engine?.canRecoverPaused === 'function') {
        engine.canRecoverPaused(holdGeneration !== undefined ? {action, holdGeneration} : {action});
      }
      return true;
    },
    recoverPaused({generation: expectedGeneration, holdGeneration, action} = {}) {
      try {service.canRecoverPaused({generation: expectedGeneration, holdGeneration, action});}
      catch (error) {return Promise.reject(error);}
      return service.command('recoverPaused', holdGeneration !== undefined ? {action, holdGeneration} : {action});
    },
    peqSave(payload = {}) {
      if (typeof engine?.peqSave !== 'function') {
        return Promise.reject(Object.assign(new Error('当前播放引擎不支持 PEQ 保存。'), {code: 'ERR_PEQ_INVALID'}));
      }
      const wantsApplyNow = payload?.action === 'bind-device' && payload?.applyNow === true;
      if (!wantsApplyNow) return Promise.resolve(engine.peqSave(payload));
      if (previewLease) return Promise.resolve(engine.peqSave(payload, {abxBlocked: true}));
      let context;
      try {
        context = beginIntent({intent: 'command', source: LOCAL, method: 'peqSave'});
      } catch (error) {
        return Promise.reject(error);
      }
      pendingCommandAcquireCount++;
      notifyExclusive('before-acquire');
      const begin = preemptPreview ? action => withNormalOutput(action, context) : action => action();
      return run(context, () => begin(async () => {
        mayOwnOutput = true;
        const result = await engine.peqSave(payload, context);
        context.check();
        lastSource = LOCAL;
        epoch++;
        await getState();
        context.check();
        return result;
      })).finally(() => {
        pendingCommandAcquireCount = Math.max(0, pendingCommandAcquireCount - 1);
        notifyExclusive('settled');
      });
    },
    addExclusiveListener(listener) {
      if (typeof listener !== 'function') return () => {};
      exclusiveListeners.add(listener);
      return () => exclusiveListeners.delete(listener);
    },
    async abLoop(request = {}) {
      if (closed) throw cancelled();
      if (previewLease) throw errorWith('ERR_AB_LOOP_BUSY', '盲听正在占用输出设备。');
      const expectedGeneration = request.generation;
      const check = () => checkCurrentSource(LOCAL, expectedGeneration);
      check();
      if (typeof engine.abLoop !== 'function') throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '当前播放来源不支持 A-B 循环。');
      normalOperations++;
      const work = (async () => {
        const result = await engine.abLoop(request, {check});
        check();
        epoch++;
        return result;
      })();
      operations.add(work);
      try {return await work;}
      finally {
        operations.delete(work);
        normalOperations = Math.max(0, normalOperations - 1);
      }
    },
    stopAndReleaseForCurrentSource({source, generation: expectedGeneration, signal, isCurrent, origin} = {}) {
      const defaultIsCurrent = () => true;
      const hasCustomIsCurrent = isCurrent !== undefined;
      const currentCheck = hasCustomIsCurrent ? isCurrent : defaultIsCurrent;
      const wrapClaimant = (shared, claimantSignal, claimantIsCurrent, customCheck) => {
        const entry = {signal: claimantSignal, isCurrent: claimantIsCurrent, active: true};
        shared.claimants.add(entry);
        if (!claimantSignal && !customCheck) return shared.work;
        return new Promise((resolve, reject) => {
          const onClaimantAbort = () => {
            entry.active = false;
            shared.checkClaimants();
            reject(cancelled());
          };
          if (claimantSignal?.aborted || !claimantIsCurrent()) {
            onClaimantAbort();
            return;
          }
          claimantSignal?.addEventListener('abort', onClaimantAbort, {once: true});
          shared.work.then(value => {
            claimantSignal?.removeEventListener('abort', onClaimantAbort);
            if (!entry.active || claimantSignal?.aborted || !claimantIsCurrent()) reject(cancelled());
            else resolve(value);
          }, err => {
            claimantSignal?.removeEventListener('abort', onClaimantAbort);
            reject(err);
          });
        });
      };
      let context;
      try {
        if (!['sleep-timer', 'end-latch'].includes(origin) || typeof currentCheck !== 'function') throw errorWith('STILL_CONTEXT_CHANGED', '定时停止上下文无效。');
        if (signal?.aborted || !currentCheck()) throw cancelled();
        // A timer and EOS racing in the same generation must share the release proof
        // while keeping their cancellation signals independent: cancelling a sleep timer
        // must never abort an independently required EOS end-latch release.
        if (!closed && source === LOCAL && timedStop && timedStop.origin !== origin &&
            (timedStop.sourceGeneration === expectedGeneration || timedStop.generation === expectedGeneration)) {
          return wrapClaimant(timedStop, signal, currentCheck, hasCustomIsCurrent);
        }
        checkCurrentSource(source, expectedGeneration);
        if (typeof engine.stop !== 'function' || typeof engine.releaseOutput !== 'function') throw errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '当前播放来源没有可核验的停止释放能力。');
        // Claim the generation and invalidate every older commit synchronously,
        // before entering an async read, snapshot, transport or release boundary.
        context = beginIntent({intent: 'command', source, method: 'stop', origin});
        context.origin = origin;
      } catch (error) {return Promise.reject(error);}
      const claimants = new Set();
      const anyClaimantLive = () => {
        for (const c of claimants) {
          if (c.active && !c.signal?.aborted && c.isCurrent()) return true;
        }
        return false;
      };
      const cancelShared = () => {
        if (intent !== context || generation !== context.generation || context.signal.aborted) return;
        context.controller.abort(); epoch++;
        cancelWrites({intent: 'cancel', origin}).catch(() => {});
      };
      const checkClaimants = () => {
        if (!anyClaimantLive()) cancelShared();
      };
      const coordinatorCheck = context.check;
      context.check = () => {
        coordinatorCheck();
        if (!anyClaimantLive()) {cancelShared(); throw cancelled();}
      };
      const work = run(context, () => withNormalOutput(async () => {
        await waitBarrier(context.barrier); context.check();
        const before = await read(); context.check();
        verifyFreshState(before);
        return shortTransition(async () => {
          context.check();
          await engine.stop(context); context.check(); epoch++;
          const stopped = await read(); context.check();
          verifyFreshState(stopped, true);
          const release = await engine.releaseOutput(context); context.check();
          if (!confirmsRelease(release)) {
            throw errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '停止读回不能证明音频输出已释放。');
          }
          markReleased();
          if (origin === 'sleep-timer') engine.completeSleep?.();
          const state = await getState(); context.check();
          return {released: true, evidence: release.evidence, state};
        });
      }, context)).finally(() => {
        if (timedStop?.work === work) timedStop = null;
        notifyExclusive('settled');
      });
      const shared = {generation: context.generation, sourceGeneration: expectedGeneration, origin, work, claimants, checkClaimants};
      timedStop = shared;
      return wrapClaimant(shared, signal, currentCheck, hasCustomIsCurrent);
    },
    command(method, ...args) {
      const adjustsVolume = method === 'setVolume';
      let context, lane;
      try {
        const movesCursor = method === 'next' || method === 'previous';
        if (typeof engine[method] !== 'function') throw new Error(`当前播放引擎不支持此操作：${method}`);
        context = adjustsVolume ? beginVolume() : (movesCursor && navigation?.context) || beginIntent({intent: 'command', source: LOCAL, method});
        if (movesCursor) lane = navigation ||= {context, tail: null, pending: 0};
      } catch (error) {return Promise.reject(error);}
      // Each navigation applies to the occurrence committed by its predecessor.
      // State reads can finish independently.
      const previous = lane?.tail, committed = lane && Promise.withResolvers();
      if (lane) {lane.tail = committed.promise; lane.pending++;}
      const beginsAcquire = EXCLUSIVE_ACQUIRE_METHODS.has(method);
      if (beginsAcquire) {
        pendingCommandAcquireCount++;
        notifyExclusive('before-acquire');
      }
      const begin = preemptPreview ? action => withNormalOutput(action, context) : action => action();
      const task = run(context, () => begin(async () => {
        let reading;
        try {
          if (previous) {await previous; context.check();}
          if (beginsAcquire) mayOwnOutput = true;
          try {
            await engine[method](...args, context);
          } catch (error) {
            if (error && error.code === 'PCM_SEEK_REOPEN_REQUIRED' && !Number.isSafeInteger(error.generation)) {
              error.generation = context.generation;
            }
            throw error;
          }
          context.check();
          if (adjustsVolume) context.applied.resolve();
          if (!adjustsVolume) {
            if (method !== 'stop') lastSource = LOCAL;
            epoch++;
          }
          reading = getState();
        } finally {committed?.resolve();}
        const value = await reading; context.check(); return value;
      }));
      if (adjustsVolume) {
        task.catch(context.applied.reject).finally(() => {if (volumeIntent === context) volumeIntent = null;});
      }
      const wrapped = lane ? task.finally(() => {
        // An aborted operation may have left run before dispatching its work.
        committed.resolve();
        if (--lane.pending === 0 && navigation === lane) navigation = null;
      }) : task;
      return adjustsVolume ? wrapped : wrapped.finally(() => {
        if (beginsAcquire) pendingCommandAcquireCount = Math.max(0, pendingCommandAcquireCount - 1);
        notifyExclusive('settled');
      });
    },
    beginShutdown() {
      if (shutdown) return shutdown;
      closed = true; intent?.controller.abort(); volumeIntent?.controller.abort(); navigation = null; generation++; epoch++;
      const barrier = cancelWrites({intent: 'quit'});
      const previewClosed = Promise.resolve().then(() => preemptPreview?.()).then(result => {
        if (preemptPreview && (result?.released !== true || previewLease))
          throw errorWith('ABX_RELEASE_UNVERIFIED', '盲听音频输出尚未释放。');
      });
      const drained = Promise.allSettled([barrier, transition, ...operations]);
      shutdown = {settled: Promise.all([drained, previewClosed]).then(([settled]) => settled)};
      const attempt = shutdown;
      attempt.settled.catch(() => {if (shutdown === attempt) shutdown = null;});
      return shutdown;
    },
    close() {return service.beginShutdown().settled;}
  };
  engine.setBoundaryReleaseHandler?.(isCurrent => service.stopAndReleaseForCurrentSource({
    source: LOCAL, generation, origin: 'end-latch', isCurrent
  }));
  return service;
}

module.exports = {createPlaybackCoordinator};
