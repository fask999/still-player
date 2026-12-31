'use strict';

const {randomInt, randomUUID} = require('node:crypto');

const MAX_TRIALS = 100;
const DEFAULT_TRIALS = 16;
const DEFAULT_PEAK_LIMIT_DBFS = -12;
const errors = {
  ABX_INVALID_INPUT: '请选择 A、B、共同帧区间和有效的盲听设置。',
  ABX_BUSY: '已有盲听会话，请先结束或取消。',
  ABX_STALE: '该盲听会话或试次已失效，请刷新后重试。',
  ABX_ALIGNMENT: '无法确认两段公平对齐。请重新选择同采样率、同声道布局且对齐的区间。',
  ABX_LEVEL_MATCH: '该区间缺少有效的响度测量。请重新选段或保留原电平。',
  ABX_PREFLIGHT_FAILED: '无法核实两段的预览路线和安全电平，请检查输出设置或重新选段。',
  ABX_PREVIEW_REQUIRED: '请先请求播放本试次的 X。',
  ABX_PREVIEW_FAILED: '预览未能按已验证的路线完成，本次会话没有可报告的结果。',
  ABX_RELEASE_UNVERIFIED: '盲听预览的释放尚未确认，请重试结束或取消。',
  ABX_REQUIRES_EXCLUSIVE: '盲听预览仅支持受控 WASAPI 独占输出设备。',
  ABX_VOLUME_ZERO: '当前输出音量为 0 或已静音，请先恢复音量后再开始盲听。',
  ABX_CHANNEL_LIMIT: '盲听预览仅支持 1–2 声道样本。',
  ABX_RANGE_TOO_SHORT_FOR_LOUDNESS: '开启等响度匹配时，有效重叠选段至少需要 0.4 秒。',
  ABX_DURATION_OUT_OF_RANGE: '盲听选段长度必须在 0.2 至 10 秒之间。'
};

function problem(code) {
  return Object.assign(new Error(errors[code]), {code});
}

function binomialTail(correct, trials) {
  if (!Number.isSafeInteger(trials) || trials < 0 || trials > MAX_TRIALS ||
      !Number.isSafeInteger(correct) || correct < 0 || correct > trials) {
    throw new RangeError('Invalid ABX binomial counts');
  }
  let term = 1n;
  let sum = 0n;
  for (let k = 0; k <= trials; k++) {
    if (k >= correct) sum += term;
    term = term * BigInt(trials - k) / BigInt(k + 1);
  }
  return Number(sum) / (2 ** trials);
}

const isPeak = value => value === -Infinity || Number.isFinite(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const hasKey = value => typeof value === 'string' && value.length > 0;

function coversClip(clip, range) {
  return clip?.source != null && positiveInteger(clip.sampleRate) && positiveInteger(clip.channels) &&
    hasKey(clip.channelLayout) && clip.range?.startFrame === range.startFrame &&
    clip.range?.endFrame === range.endFrame && clip.frameCount === range.endFrame - range.startFrame;
}

function hasMeasurement(clip) {
  const measured = clip.measurement;
  return positiveInteger(measured?.rate) && measured.profile === `gst-pcm-v1:f64:q10:${measured.rate}` &&
    measured.resampled === (clip.sampleRate !== measured.rate) && hasKey(measured.gstreamer) &&
    positiveInteger(measured.truePeakOversample) && isPeak(clip.truePeakDbtp);
}

function planLevels(analysis, range, levelMatch, peakLimitDbfs) {
  const {a, b} = analysis || {};
  if (analysis?.alignment !== 'aligned' || analysis.offsetFrames !== 0 || !coversClip(a, range) || !coversClip(b, range) ||
      a.sampleRate !== b.sampleRate || a.channels !== b.channels || a.channelLayout !== b.channelLayout) {
    throw problem('ABX_ALIGNMENT');
  }
  if (!hasMeasurement(a) || !hasMeasurement(b) || a.measurement.profile !== b.measurement.profile ||
      a.measurement.gstreamer !== b.measurement.gstreamer || a.measurement.truePeakOversample !== b.measurement.truePeakOversample ||
      !hasKey(analysis.routeKey) || !positiveInteger(analysis.previewFrameCount) ||
      (!a.measurement.resampled && analysis.previewFrameCount !== a.frameCount)) {
    throw problem('ABX_PREFLIGHT_FAILED');
  }

  let aMatch = 0;
  let bMatch = 0;
  if (levelMatch === 'equal-loudness') {
    if (!Number.isFinite(a.integratedLufs) || !Number.isFinite(b.integratedLufs)) throw problem('ABX_LEVEL_MATCH');
    const quietest = Math.min(a.integratedLufs, b.integratedLufs);
    aMatch = quietest - a.integratedLufs;
    bMatch = quietest - b.integratedLufs;
  }
  // Compare peaks at the input of the preview gain stage, with the chosen SRC
  // already applied. preparePair still verifies the complete output after gain.
  const peak = Math.max(a.truePeakDbtp + aMatch, b.truePeakDbtp + bMatch);
  const commonTrimDb = peak > peakLimitDbfs ? peakLimitDbfs - peak : 0;
  const gainDb = {a: aMatch + commonTrimDb, b: bMatch + commonTrimDb};
  if (!Number.isFinite(gainDb.a) || !Number.isFinite(gainDb.b)) throw problem('ABX_PREFLIGHT_FAILED');
  return {mode: levelMatch, commonTrimDb, gainDb};
}

// Main-process-only contract. analyzePair consumes authorized, pinned media,
// verifies zero alignment offset and measures at the configured target rate.
// Per-clip range is relative to the selected media/track. Native media, cue
// offsets and witnesses stay in source. routeKey is the same frozen route for
// both clips (configuration, never source identity or gain). previewFrameCount
// is the verified frame count after the selected conversion.
//
// preparePair returns immutable opaque assets and per-asset full-chain output
// peakDbfs/frameCount/routeKey evidence with the requested gain. Both use one
// discrete PCM path, exact bounds and a private dispose() for the pair.
//
// acquireOutput fences normal playback and affirms its release before granting
// a private lease. play validates the actual route before audible submission
// and binds its start receipt to operationId. stop and release prove native
// stop or owned process exit with matching operationId / leaseId; release also
// drops coordinator ownership. Either proof can affirm release and report a
// late native error with previewFailed:true. Acquisition must either return
// its lease or reject with no outstanding ownership. A rejected/aborted play
// may still need release. Adapters bound pending work. Private playback state,
// identifiers, spectrum, media session, and diagnostics stay inside the lease.
function createAbxService({analyzePair, preparePair, acquireOutput, onPreviewFailure,
  peakLimitDbfs = DEFAULT_PEAK_LIMIT_DBFS, chooseX = () => randomInt(2)} = {}) {
  if ([analyzePair, preparePair, acquireOutput, chooseX].some(fn => typeof fn !== 'function') ||
      !Number.isFinite(peakLimitDbfs) || peakLimitDbfs > 0) {
    throw new TypeError('Invalid ABX adapters or peak limit');
  }
  let current = null;

  function schedule(session, action) {
    const work = session.tail.then(action);
    session.tail = work.catch(() => {});
    return work;
  }

  function state() {
    const session = current;
    if (!session) return {status: 'idle'};
    const {id, status, plannedTrials, answered, levelMatch} = session;
    const snapshot = {status, sessionId: id, plannedTrials, answered, levelMatch,
      trial: status === 'active' ? answered + 1 : null};
    if (status === 'finished') snapshot.result = structuredClone(session.result);
    return snapshot;
  }

  async function prepare(session, a, b, range, maxOffsetFrames) {
    const signal = session.controller.signal;
    let analysis;
    try {analysis = await analyzePair({a, b, range, maxOffsetFrames, signal});}
    catch (error) {
      if (Object.hasOwn(errors, error?.code)) throw problem(error.code);
      throw problem('ABX_ALIGNMENT');
    }
    if (signal.aborted) throw problem('ABX_STALE');
    const effectiveRange = analysis.effectiveRange ?? range;
    session.levels = planLevels(analysis, effectiveRange, session.levelMatch, peakLimitDbfs);
    const {routeKey, previewFrameCount} = analysis;
    let checkedPair;
    try {
      checkedPair = await preparePair({a: analysis.a, b: analysis.b, range: effectiveRange, routeKey, previewFrameCount,
        gainDb: {...session.levels.gainDb}, peakLimitDbfs, signal,
        onPreviewDirCreated(dispose) {session.pair = {dispose};}});
    } catch {throw problem('ABX_PREFLIGHT_FAILED');}
    // Retain cleanup before validating so rejected pairs are disposed as well.
    if (typeof checkedPair?.dispose === 'function') session.pair = checkedPair;
    if (signal.aborted) throw problem('ABX_STALE');
    if (typeof checkedPair?.dispose !== 'function' || [checkedPair.a, checkedPair.b].some(clip =>
      clip?.asset == null || clip.routeKey !== routeKey || clip.frameCount !== previewFrameCount ||
      !isPeak(clip.peakDbfs) || clip.peakDbfs > peakLimitDbfs)) {
      throw problem('ABX_PREFLIGHT_FAILED');
    }
    session.routeKey = routeKey;
    session.trials = Array.from({length: session.plannedTrials}, () => {
      const bit = chooseX();
      if (bit !== 0 && bit !== 1) throw problem('ABX_PREFLIGHT_FAILED');
      return {x: bit === 0 ? 'A' : 'B', requestedX: false, startedX: false, answer: null};
    });
  }

  async function start(input) {
    if (current && !['finished', 'failed'].includes(current.status)) throw problem('ABX_BUSY');
    const {a, b, range, maxOffsetFrames = 16384, trials = DEFAULT_TRIALS, levelMatch = 'original'} = input || {};
    if (a == null || b == null || !Number.isSafeInteger(range?.startFrame) || range.startFrame < 0 ||
        !positiveInteger(range.endFrame) || range.endFrame <= range.startFrame ||
        !Number.isSafeInteger(maxOffsetFrames) || maxOffsetFrames < 0 || maxOffsetFrames > 16384 ||
        !positiveInteger(trials) || trials > MAX_TRIALS || !['original', 'equal-loudness'].includes(levelMatch)) {
      throw problem('ABX_INVALID_INPUT');
    }
    const bounds = Object.freeze({startFrame: range.startFrame, endFrame: range.endFrame});
    const session = {id: randomUUID(), status: 'preparing', plannedTrials: trials, levelMatch, answered: 0,
      controller: new AbortController(), tail: Promise.resolve()};
    current = session;
    try {
      await schedule(session, () => prepare(session, a, b, bounds, maxOffsetFrames));
    } catch (error) {
      const wasCancelled = session.discard;
      await end(session, true);
      if (wasCancelled) throw problem('ABX_STALE');
      throw problem(Object.hasOwn(errors, error?.code) ? error.code : 'ABX_PREFLIGHT_FAILED');
    }
    if (session.discard || current !== session) throw problem('ABX_STALE');
    session.status = 'active';
    return state();
  }

  function requireSession(sessionId) {
    if (!current || current.id !== sessionId) throw problem('ABX_STALE');
    return current;
  }

  function requireTrial(sessionId, trial) {
    const session = requireSession(sessionId);
    if (session.status !== 'active' || trial !== session.answered + 1) throw problem('ABX_STALE');
    return session;
  }

  async function getLease(session) {
    if (!session.lease) {
      const leaseId = randomUUID();
      const lease = await acquireOutput({leaseId, signal: session.controller.signal,
        onFailure: () => failPreview(session)});
      session.lease = {id: leaseId, transport: lease};
      if (lease?.leaseId !== leaseId || lease.normalReleased !== true ||
          [lease.play, lease.stop, lease.release].some(fn => typeof fn !== 'function')) {
        throw problem('ABX_RELEASE_UNVERIFIED');
      }
    }
    return session.lease.transport;
  }

  async function stopClip(session) {
    if (!session.operationId) return;
    const operationId = session.operationId;
    const proof = await session.lease.transport.stop({operationId});
    if (proof?.operationId !== operationId || proof.released !== true) throw problem('ABX_RELEASE_UNVERIFIED');
    session.operationId = null;
    if (proof.previewFailed === true) throw problem('ABX_PREVIEW_FAILED');
  }

  async function releaseLease(session) {
    if (!session.lease) return;
    const {id: leaseId, transport} = session.lease;
    const proof = await transport.release({leaseId});
    if (proof?.leaseId !== leaseId || proof.released !== true) throw problem('ABX_RELEASE_UNVERIFIED');
    session.lease = null;
    session.operationId = null;
    if (proof.previewFailed === true) failPreview(session);
  }

  function failPreview(session) {
    if (current !== session || session.discard || session.previewFailed || session.status === 'finished') return;
    session.previewFailed = true;
    // Never await our own tail: fence synchronously and queue cleanup behind
    // the outstanding operation. Failed release remains retryable in closing.
    void end(session).catch(() => {});
    session.controller.abort();
    try {onPreviewFailure?.(state());} catch {}
  }

  function preview(input) {
    const {sessionId, trial, choice} = input || {};
    const session = requireTrial(sessionId, trial);
    if (!['A', 'B', 'X'].includes(choice)) throw problem('ABX_INVALID_INPUT');
    const record = session.trials[trial - 1];
    if (choice === 'X') record.requestedX = true;
    schedule(session, async () => {
      if (session.discard || session.previewFailed || (session.ending && !record.answer)) return;
      // Give the IPC response a turn before any private transport work.
      await new Promise(resolve => setImmediate(resolve));
      if (session.discard || session.previewFailed || (session.ending && !record.answer)) return;
      try {
        const lease = await getLease(session);
        if (session.discard || session.previewFailed) return;
        await stopClip(session);
        if (session.discard || session.previewFailed) return;
        const label = choice === 'X' ? record.x : choice;
        const asset = session.pair[label === 'A' ? 'a' : 'b'].asset;
        const operationId = randomUUID();
        session.operationId = operationId;
        const proof = await lease.play({operationId, asset, routeKey: session.routeKey, signal: session.controller.signal});
        if (proof?.operationId !== operationId || proof.routeKey !== session.routeKey || proof.started !== true) {
          throw problem('ABX_PREVIEW_FAILED');
        }
        if (choice === 'X' && !session.discard) record.startedX = true;
      } catch {
        failPreview(session);
      }
    });
    // Acknowledges the input only. Neither transport timing nor error, nor an
    // A/B-resolved identifier, participates in this response or public state.
    return {sessionId, trial, accepted: true};
  }

  function answer(input) {
    const {sessionId, trial, choice} = input || {};
    const session = requireTrial(sessionId, trial);
    if (!['A', 'B'].includes(choice)) throw problem('ABX_INVALID_INPUT');
    const record = session.trials[trial - 1];
    if (!record.requestedX) throw problem('ABX_PREVIEW_REQUIRED');
    record.answer = choice;
    session.answered++;
    if (session.answered === session.plannedTrials) end(session);
    else schedule(session, async () => {
      if (session.discard || session.previewFailed) return;
      try {await stopClip(session);}
      catch {failPreview(session);}
    });
    return state();
  }

  function makeResult(session) {
    const completed = session.trials.slice(0, session.answered);
    if (session.previewFailed || completed.some(trial => !trial.startedX)) return null;
    const trials = completed.map(({answer, x}, index) => ({trial: index + 1, answer, x, correct: answer === x}));
    const correctCount = trials.filter(trial => trial.correct).length;
    return {kind: trials.length === session.plannedTrials ? 'formal' : 'exploratory',
      plannedTrials: session.plannedTrials, completedTrials: trials.length, correctCount,
      pValue: trials.length ? binomialTail(correctCount, trials.length) : null,
      levels: session.levels, trials};
  }

  function end(session, discard = false) {
    if (discard) {
      session.discard = true;
      session.controller.abort();
    }
    if (session.ending) return session.ending;
    session.status = 'closing';
    const ending = schedule(session, async () => {
      try {
        await releaseLease(session);
        if (typeof session.pair?.dispose === 'function') await session.pair.dispose();
      } catch {
        throw problem('ABX_RELEASE_UNVERIFIED');
      }
      session.pair = null;
      if (session.discard) {
        if (current === session) current = null;
        return;
      }
      session.result = makeResult(session);
      session.status = session.result ? 'finished' : 'failed';
      if (!session.result) session.answered = 0;
      session.trials = null;
    });
    session.ending = ending;
    ending.finally(() => {session.ending = null;}).catch(() => {});
    return ending;
  }

  async function finish(sessionId) {
    const session = requireSession(sessionId);
    if (session.status === 'preparing' || session.discard) throw problem('ABX_STALE');
    if (!['finished', 'failed'].includes(session.status)) await end(session);
    if (current !== session || session.discard) throw problem('ABX_STALE');
    if (session.status === 'failed') throw problem('ABX_PREVIEW_FAILED');
    return state();
  }

  async function cancel(sessionId) {
    await end(requireSession(sessionId), true);
    return {released: true};
  }

  async function preempt() {
    if (current && !['finished', 'failed'].includes(current.status)) await end(current, true);
    return {released: true};
  }

  return {start, state, preview, answer, finish, cancel, preempt};
}

module.exports = {createAbxService, binomialTail};
