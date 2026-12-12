'use strict';

const {boundedMilliseconds, errorWith} = require('./foobar-transport');

const cancelled = () => Object.assign(new Error('播放请求已被较新的播放或控制操作取消。'), {code: 'STILL_CANCELLED'});
const active = value => value?.available !== false && ['playing', 'paused'].includes(value?.state);
const explicitAppleHandoffContexts = new WeakSet();
function isExplicitAppleHandoffContext(value) {
  if (!value || !explicitAppleHandoffContexts.has(value)) return false;
  try {value.check(); return true;} catch {return false;}
}

// Adapters own their cancellable materialization/verification work. cancelPending()
// must invalidate all future commits synchronously and return a barrier for already
// dispatched transport writes only. A play promise must never occupy this lane.
function createPlaybackCoordinator({engines, defaultSource = 'local', prepareAppleHandoff, preemptPreview, fenceTimeoutMs, clock = {}} = {}) {
  if (!engines || !engines[defaultSource]) throw new Error('A default playback engine is required');
  const adapters = new Map(Object.entries(engines));
  const setTimer = clock.setTimeout || setTimeout, clearTimer = clock.clearTimeout || clearTimeout;
  function waitBarrier(promise) {
    let timer;
    return Promise.race([Promise.resolve(promise), new Promise((_resolve, reject) => {
      timer = setTimer(() => reject(errorWith('STILL_TRANSPORT_UNCERTAIN',
        '旧播放写入在时限内未完成；未派发新的引擎交接或控制。')), boundedMilliseconds(fenceTimeoutMs, 25000));
    })]).finally(() => clearTimer(timer));
  }
  const states = new Map(), reads = new Map(), publishedReads = new Map();
  const outputOwners = new Set([defaultSource]);
  const operations = new Set();
  let generation = 0, epoch = 0, revision = 0, intent = null, volumeIntent = null, closed = false, shutdown = null;
  let transition = Promise.resolve(), ownerSource = defaultSource, lastSource = null;
  let navigation = null, normalOperations = 0, previewLease = null;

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
      const context = beginIntent({intent: 'preview', source: 'local'});
      for (const source of outputOwners) {
        await waitBarrier(context.barriers.get(source));
        check();
        const proof = await adapter(source).releaseOutput?.(context);
        if (proof?.released !== true || !proof.evidence)
          throw errorWith('ABX_RELEASE_UNVERIFIED', '常规播放的设备释放尚未确认。');
        states.delete(source);
        outputOwners.delete(source);
        if (ownerSource === source) ownerSource = null;
        epoch++;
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

  function adapter(source) {
    const value = adapters.get(source);
    if (!value) throw new Error(`此来源尚未提供可用的播放引擎：${source}`);
    return value;
  }
  function makeContext(volumeOnly = false) {
    const controller = new AbortController(), id = generation;
    const interrupted = new Promise((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(cancelled()), {once: true});
    });
    interrupted.catch(() => {});
    return {generation: id, controller, signal: controller.signal, barriers: new Map(), interrupted,
      check() {if (closed || controller.signal.aborted || (!volumeOnly && id !== generation)) throw cancelled();}};
  }
  function beginIntent(hint = {intent: 'cancel'}) {
    if (closed) throw new Error('Playback coordinator has been closed');
    intent?.controller.abort();
    const preserveVolume = hint.source === 'local' && (ownerSource || lastSource || defaultSource) === 'local' &&
      (hint.intent === 'play' || (hint.intent === 'command' && ['next', 'previous'].includes(hint.method)));
    if (!preserveVolume) {volumeIntent?.controller.abort(); volumeIntent = null;}
    navigation = null;
    generation++;
    const context = makeContext(), {barriers} = context;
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
    for (const [source, engine] of adapters) {
      // Invoke synchronously: a newer play/stop must cancel old pending commits
      // before any asynchronous library lookup, release probe or transport wait.
      const request = preserveVolume && source === 'local' ? {...hint, preserveVolume} : hint;
      try { barriers.set(source, Promise.resolve(engine.cancelPending?.(request))); }
      catch (error) { barriers.set(source, Promise.reject(error)); }
      barriers.get(source).catch(() => {});
    }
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
  async function read(source, {isCurrent, onCommit} = {}) {
    const sequence = (reads.get(source) || 0) + 1, readEpoch = epoch;
    reads.set(source, sequence);
    let value;
    try {
      value = await adapter(source).getState();
      if (!value || typeof value !== 'object') throw new Error('Playback engine returned no state');
    } catch (error) {
      value = {available: false, state: 'unavailable', position: 0, duration: 0, volume: null, error: error.message};
    }
    if ((isCurrent && !isCurrent()) || readEpoch !== epoch) return null;
    const sample = {...value};
    if (sequence >= (publishedReads.get(source) || 0)) {
      states.set(source, sample);
      publishedReads.set(source, sequence);
      revision++;
      if (onCommit) return onCommit();
    }
    return onCommit ? null : sample;
  }
  function snapshot() {
    const playing = [...states].filter(([, value]) => active(value));
    const source = playing.find(([id]) => id === ownerSource)?.[0] || playing[0]?.[0] || null;
    for (const [id] of playing) outputOwners.add(id);
    if (source) lastSource = source;
    const value = states.get(source || ownerSource || defaultSource) || {
      available: false, state: 'unavailable', position: 0, duration: 0, volume: null,
      error: '尚未读取到播放引擎状态。'
    };
    return {...value, source, lastSource, generation, revision,
      ...(playing.length > 1 ? {conflictingSources: playing.map(([id]) => id), error: '检测到多个引擎同时活动，播放互斥状态未确认。'} : {})};
  }
  function snapshotWithEngine(source) {return {state: snapshot(), engineState: {...states.get(source)}};}
  function refreshStates(sources = adapters.keys()) {return Promise.all(Array.from(sources, source => read(source)));}
  async function getState() {
    await refreshStates();
    return snapshot();
  }
  async function getStateWithEngine(source) {
    adapter(source);
    await refreshStates();
    return snapshotWithEngine(source);
  }
  async function readBackgroundState(source, {isCurrent} = {}) {
    adapter(source);
    if (isCurrent && !isCurrent()) return null;
    // Capture the aggregate and local source card in the same commit, even
    // when the source that completed was Apple.
    return read(source, {isCurrent, onCommit: () => snapshotWithEngine('local')});
  }
  function checkCurrentSource(source, expectedGeneration) {
    if (closed || !adapters.has(source) || expectedGeneration !== generation || source !== (ownerSource || lastSource || defaultSource) ||
        [...outputOwners].some(owner => owner !== source)) throw errorWith('STILL_CONTEXT_CHANGED', '当前播放来源或播放列表已改变，请刷新后重试。');
  }
  function confirmsReadback(value, stopped) {
    return value?.available === true && value.stale !== true && value.controlUncertain !== true &&
      (stopped ? value.state === 'stopped' : ['playing', 'paused', 'stopped'].includes(value.state));
  }
  async function verifyFreshState(source, context, stopped = false) {
    const sources = [...adapters.keys()];
    const observed = await refreshStates(sources);
    context.check();
    const state = snapshot();
    // The background cache can add conflict evidence. Timed stop also needs
    // this operation's own readback, even when a later probe won the cache.
    if (state.conflictingSources || (state.source && state.source !== source) ||
        observed.some((value, index) => sources[index] !== source && active(value)) ||
        !confirmsReadback(observed[sources.indexOf(source)], stopped) || !confirmsReadback(states.get(source), stopped)) {
      throw errorWith('STILL_TRANSPORT_UNCERTAIN', '当前播放或停止读回尚未确认；未继续释放输出。');
    }
  }
  function checkOtherOutputOwners(source) {
    if ([...outputOwners].some(id => id !== source)) {
      throw errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '检测到另一播放引擎仍可能持有音频输出；未启动请求的播放引擎。');
    }
  }

  const service = {
    getState, getStateWithEngine, readBackgroundState, withNormalOutput, acquirePreview,
    cachedHandoffStatus() {return adapters.get('local')?.getHandoffStatus?.() || {current: null, history: [], pendingRestore: false, exitUnverified: false};},
    async getEngineState(source) {adapter(source); await read(source); return {...states.get(source)};},
    currentGeneration: () => generation,
    currentRevision: () => revision,
    // Explicit backend reconnect invalidates in-flight intents synchronously.
    // Its owner may then retire an owned process independently of a hung HTTP
    // barrier; merely invalidating here is never proof that audio has stopped.
    cancelPending() {
      const context = beginIntent();
      return Promise.allSettled([...context.barriers.values()].map(waitBarrier));
    },
    // prepare runs outside the short transition lane, so a slow track lookup or
    // playlist expansion cannot delay a newer play/pause/stop.
    play({source = defaultSource, input, prepare, beforeStart} = {}) {
      let engine, context;
      try {engine = adapter(source); context = beginIntent({intent: 'play', source});}
      catch (error) {return Promise.reject(error);}
      return run(context, () => withNormalOutput(async () => {
        context.check();
        const prepared = prepare ? await prepare(context) : input;
        context.check();
        if (source === 'apple' && adapters.get('local')?.needsColdHandoffRestore?.() === true) {
          if ([...outputOwners].some(id => id !== 'local')) throw Object.assign(new Error('冷恢复前仍有其他来源的输出归属；未启动本地内核。'), {code: 'STILL_HANDOFF_RESTORE_CONFLICT'});
          if (typeof prepareAppleHandoff !== 'function') throw Object.assign(new Error('待机元数据需要受控的显式 Apple 恢复准备；未启动或跳过输出门。'), {code: 'STILL_HANDOFF_RESTORE_REQUIRED'});
          explicitAppleHandoffContexts.add(context);
          try {await prepareAppleHandoff(context); context.check();}
          finally {explicitAppleHandoffContexts.delete(context);}
        }
        // Any owner discovered later must go through preparation on retry.
        const previousSources = [...outputOwners].filter(id => id !== source);
        const preparedHandoffs = [], sourceAlreadyExited = new Set();
        try {
        // Read and preserve local context before stop, outside the short
        // transition lane. Each adapter owns its write/resource barrier.
        for (const previousSource of previousSources) {
          const previous = adapter(previousSource);
          if (typeof previous.prepareOutputHandoff !== 'function') continue;
          await waitBarrier(context.barriers.get(previousSource)); context.check();
          preparedHandoffs.push(previous);
          const preparation = await previous.prepareOutputHandoff(context); context.check();
          if (preparation?.sourceAlreadyExited === true) sourceAlreadyExited.add(previousSource);
        }
        let playback;
        try {await shortTransition(async () => {
          context.check();
          for (const previousSource of previousSources) {
            const previous = adapter(previousSource);
            await waitBarrier(context.barriers.get(previousSource));
            context.check();
            // A stopped readback is not proof that an exclusive device was
            // released. The adapter must provide independent release evidence.
            if (!sourceAlreadyExited.has(previousSource)) await previous.stop();
            context.check();
            if (typeof previous.releaseOutput !== 'function') throw new Error(`无法确认 ${previousSource} 已释放音频输出；未启动另一播放引擎。`);
            const release = await previous.releaseOutput({signal: context.signal, check: context.check});
            context.check();
            if (release?.released !== true) throw new Error(`未确认 ${previousSource} 已释放音频输出；未启动另一播放引擎。`);
            states.delete(previousSource);
            outputOwners.delete(previousSource);
            if (ownerSource === previousSource) ownerSource = null;
            epoch++;
          }
          context.check();
          checkOtherOutputOwners(source);
          // Only an actual lifecycle resource barrier belongs here (for example
          // applying an imported directory to an owned, stopped backend). It
          // must honor context cancellation at every destructive boundary.
          if (beforeStart) {await beforeStart(prepared, context); context.check(); checkOtherOutputOwners(source);}
          ownerSource = source;
          outputOwners.add(source);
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
        } finally {
          for (const previous of preparedHandoffs) await previous.finishOutputHandoff?.(context);
        }
      }, context));
    },
    commandForCurrentSource(source, expectedGeneration, method, ...args) {
      try {checkCurrentSource(source, expectedGeneration);} catch (error) {return Promise.reject(error);}
      return service.command(method, ...args);
    },
    stopAndReleaseForCurrentSource({source, generation: expectedGeneration, signal, isCurrent = () => true, origin} = {}) {
      let context, engine;
      try {
        if (origin !== 'sleep-timer' || typeof isCurrent !== 'function') throw errorWith('STILL_CONTEXT_CHANGED', '定时停止上下文无效。');
        if (signal?.aborted || !isCurrent()) throw cancelled();
        checkCurrentSource(source, expectedGeneration);
        engine = adapter(source);
        if (typeof engine.stop !== 'function' || typeof engine.releaseOutput !== 'function') throw errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '当前播放来源没有可核验的停止释放能力。');
        // Claim the generation and invalidate every older commit synchronously,
        // before entering an async read, snapshot, transport or release boundary.
        context = beginIntent({intent: 'command', source, method: 'stop', origin});
      } catch (error) {return Promise.reject(error);}
      const cancel = () => {
        if (intent !== context || generation !== context.generation || context.signal.aborted) return;
        context.controller.abort(); epoch++;
        for (const value of adapters.values()) {
          try {Promise.resolve(value.cancelPending?.({intent: 'cancel', origin})).catch(() => {});} catch {}
        }
      };
      const coordinatorCheck = context.check;
      context.check = () => {
        coordinatorCheck();
        if (signal?.aborted || !isCurrent()) {cancel(); throw cancelled();}
      };
      signal?.addEventListener('abort', cancel, {once: true});
      if (signal?.aborted) cancel();
      return run(context, () => withNormalOutput(async () => {
        let prepared = false;
        try {
          await Promise.all([...context.barriers.values()].map(waitBarrier)); context.check();
          await verifyFreshState(source, context); context.check();
          let alreadyExited = false;
          if (typeof engine.prepareOutputHandoff === 'function') {
            prepared = true;
            const preparation = await engine.prepareOutputHandoff(context); context.check();
            alreadyExited = preparation?.sourceAlreadyExited === true;
          }
          return await shortTransition(async () => {
            context.check();
            if (!alreadyExited) {
              await engine.stop(context); context.check(); epoch++;
              await verifyFreshState(source, context, true); context.check();
            }
            context.check();
            const release = await engine.releaseOutput(context); context.check();
            if (release?.released !== true || !release.evidence || typeof release.evidence !== 'object' || Array.isArray(release.evidence) || !Object.keys(release.evidence).length) {
              throw errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '停止读回不能证明音频输出已释放。');
            }
            states.delete(source);
            outputOwners.delete(source);
            if (ownerSource === source) ownerSource = null;
            epoch++;
            const state = await getState(); context.check();
            return {released: true, evidence: release.evidence, state};
          });
        } finally {if (prepared) await engine.finishOutputHandoff?.(context);}
      }, context)).finally(() => signal?.removeEventListener('abort', cancel));
    },
    command(method, ...args) {
      const adjustsVolume = method === 'setVolume';
      let context, engine, lane, source;
      try {
        source = ownerSource || lastSource || defaultSource;
        const movesCursor = source === 'local' && (method === 'next' || method === 'previous');
        engine = adapter(source);
        if (typeof engine[method] !== 'function') throw new Error(`当前播放引擎不支持此操作：${method}`);
        context = adjustsVolume ? beginVolume() : (movesCursor && navigation?.context) || beginIntent({intent: 'command', source, method});
        if (movesCursor) lane = navigation ||= {context, tail: null, pending: 0};
      } catch (error) {return Promise.reject(error);}
      // Each navigation applies to the occurrence committed by its predecessor.
      // State reads can finish separately, including a slow Apple readback.
      const previous = lane?.tail, committed = lane && Promise.withResolvers();
      if (lane) {lane.tail = committed.promise; lane.pending++;}
      const begin = preemptPreview ? action => withNormalOutput(action, context) : action => action();
      const task = run(context, () => begin(async () => {
        let reading;
        try {
          if (previous) {await previous; context.check();}
          await engine[method](...args, context);
          context.check();
          if (adjustsVolume) context.applied.resolve();
          if (!adjustsVolume) {
            if (method !== 'stop') {ownerSource = source; lastSource = source;}
            epoch++;
          }
          reading = getState();
        } finally {committed?.resolve();}
        const value = await reading; context.check(); return value;
      }));
      if (adjustsVolume) {
        task.catch(context.applied.reject).finally(() => {if (volumeIntent === context) volumeIntent = null;});
      }
      return lane ? task.finally(() => {
        // An aborted operation may have left run before dispatching its work.
        committed.resolve();
        if (--lane.pending === 0 && navigation === lane) navigation = null;
      }) : task;
    },
    beginShutdown() {
      if (shutdown) return shutdown;
      closed = true; intent?.controller.abort(); volumeIntent?.controller.abort(); navigation = null; generation++; epoch++;
      const barriers = [...adapters.values()].map(engine => {
        try {return engine.cancelPending?.({intent: 'quit'});} catch (error) {return Promise.reject(error);}
      });
      const previewClosed = Promise.resolve().then(() => preemptPreview?.()).then(result => {
        if (preemptPreview && (result?.released !== true || previewLease))
          throw errorWith('ABX_RELEASE_UNVERIFIED', '盲听音频输出尚未释放。');
      });
      const drained = Promise.allSettled([...barriers, transition, ...operations]);
      shutdown = {settled: Promise.all([drained, previewClosed]).then(([settled]) => settled)};
      const attempt = shutdown;
      attempt.settled.catch(() => {if (shutdown === attempt) shutdown = null;});
      return shutdown;
    },
    close() {return service.beginShutdown().settled;}
  };
  return service;
}

module.exports = {createPlaybackCoordinator, isExplicitAppleHandoffContext};
