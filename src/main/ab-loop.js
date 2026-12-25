'use strict';

const {errorWith} = require('./transport-primitives');

const NS = 1_000_000_000n;
const AB_LOOP_MAX_SECONDS = 120;
const AB_LOOP_MAX_BYTES = 96 * 1024 * 1024;
const AB_LOOP_QUEUE_OVERHEAD = 256 * 1024;
const AB_LOOP_MAX_CHANNELS = 64;
const AB_LOOP_MAX_RATE = 768000;
const AB_LOOP_PHASES = new Set(['off', 'marked', 'preparing', 'active', 'clearing']);
const ENGAGED_PHASES = new Set(['marked', 'preparing', 'active', 'clearing']);
const FREEZE_PHASES = new Set(['preparing', 'active', 'clearing']);
const PROCESSING_PHASES = new Set(['active', 'clearing']);

const ERROR_CODE_MAP = Object.freeze({
  AB_LOOP_UNSUPPORTED: 'ERR_AB_LOOP_UNSUPPORTED',
  AB_LOOP_RANGE: 'ERR_AB_LOOP_RANGE',
  AB_LOOP_BUDGET: 'ERR_AB_LOOP_BUDGET',
  AB_LOOP_TOO_LATE: 'ERR_AB_LOOP_TOO_LATE',
  AB_LOOP_BUSY: 'ERR_AB_LOOP_BUSY',
  CONTINUATION_TOO_LATE: 'ERR_AB_LOOP_TOO_LATE',
  STALE_PLAYBACK: 'STILL_CONTEXT_CHANGED',
  STALE_COMMAND: 'STILL_CONTEXT_CHANGED',
  NO_PLAYBACK: 'STILL_CONTEXT_CHANGED',
  INVALID_COMMAND: 'ERR_AB_LOOP_RANGE'
});

const DEFAULT_MESSAGES = Object.freeze({
  ERR_AB_LOOP_UNSUPPORTED: '当前播放路线或音频格式不支持 A-B 循环。',
  ERR_AB_LOOP_RANGE: 'A-B 循环区间无效或超出当前曲目授权范围。',
  ERR_AB_LOOP_BUDGET: 'A-B 循环时长或内存超过 120 秒 / 96 MiB 上限。',
  ERR_AB_LOOP_TOO_LATE: '当前播放位置已超过 A-B 循环安全切换点。',
  ERR_AB_LOOP_BUSY: '当前状态暂无法设置 A-B 循环，请先清除现有循环或预排。',
  STILL_CONTEXT_CHANGED: '当前播放会话或循环状态已改变，请刷新后重试。'
});

const isSafeNonNegative = value => Number.isSafeInteger(value) && value >= 0;

function toBigIntCount(value) {
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed <= 0xffffffffffffffffn) return parsed;
  }
  return null;
}

function toSafeNumber(value) {
  const big = toBigIntCount(value);
  if (big === null || big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(big);
}

function mapAbLoopErrorCode(code) {
  if (typeof code !== 'string' || !code) return null;
  if (Object.hasOwn(ERROR_CODE_MAP, code)) return ERROR_CODE_MAP[code];
  return code;
}

function mapAbLoopError(error) {
  const mapped = mapAbLoopErrorCode(error?.code);
  if (!mapped || mapped === error?.code) return error;
  const extra = {};
  if (typeof error?.released === 'boolean') extra.released = error.released;
  return errorWith(mapped, DEFAULT_MESSAGES[mapped] || error?.message || 'A-B 循环操作失败。', extra);
}

function bytesPerFrame(pcm) {
  if (!pcm || pcm.layout !== 'interleaved') return null;
  const {format, sampleRate, channels} = pcm;
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 1 || sampleRate > AB_LOOP_MAX_RATE) return null;
  if (!Number.isSafeInteger(channels) || channels < 1 || channels > AB_LOOP_MAX_CHANNELS) return null;
  switch (format) {
    case 'S16LE': return channels * 2;
    case 'S24LE': return channels * 3;
    case 'S24_32LE':
    case 'S32LE':
    case 'F32LE': return channels * 4;
    case 'F64LE': return channels * 8;
    default: return null;
  }
}

function nsToFrame(ns, sampleRate) {
  if (!isSafeNonNegative(ns) || !Number.isSafeInteger(sampleRate) || sampleRate < 1) return null;
  const frame = (BigInt(ns) * BigInt(sampleRate) + 500_000_000n) / NS;
  if (frame > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(frame);
}

function authorizedBounds(segment, durationNs, sampleRate) {
  if (!segment || !Number.isSafeInteger(sampleRate) || sampleRate < 1) return null;
  const startFrame = segment.sampleRange?.sampleRate === sampleRate && isSafeNonNegative(segment.sampleRange.startSample)
    ? segment.sampleRange.startSample
    : nsToFrame(Math.max(0, segment.startNs ?? 0), sampleRate);
  if (startFrame === null) return null;

  let endFrame = null;
  const hasStopNs = isSafeNonNegative(segment.stopNs);
  const hasDurationNs = isSafeNonNegative(durationNs);
  if (segment.sampleRange?.sampleRate === sampleRate && isSafeNonNegative(segment.sampleRange.stopSample)) {
    endFrame = segment.sampleRange.stopSample;
    if (hasDurationNs) {
      const durationFrame = nsToFrame(durationNs, sampleRate);
      if (durationFrame !== null) endFrame = Math.min(endFrame, durationFrame);
    }
  } else {
    const stopNs = hasStopNs ? (hasDurationNs ? Math.min(segment.stopNs, durationNs) : segment.stopNs) : (hasDurationNs ? durationNs : -1);
    if (stopNs >= 0) endFrame = nsToFrame(stopNs, sampleRate);
  }
  return {startFrame, endFrame};
}

function computeLoopGeometry({aFrame, bFrame, sampleRate, bpf}) {
  if (!isSafeNonNegative(aFrame) || !isSafeNonNegative(bFrame) || bFrame <= aFrame) {
    throw errorWith('ERR_AB_LOOP_RANGE', DEFAULT_MESSAGES.ERR_AB_LOOP_RANGE);
  }
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 1 || sampleRate > AB_LOOP_MAX_RATE ||
      !Number.isSafeInteger(bpf) || bpf < 1) {
    throw errorWith('ERR_AB_LOOP_UNSUPPORTED', DEFAULT_MESSAGES.ERR_AB_LOOP_UNSUPPORTED);
  }
  const loopFrames = bFrame - aFrame;
  const fRaw = Math.round(sampleRate * 0.010);
  const crossfadeFrames = Math.min(fRaw, Math.floor(loopFrames / 4));
  if (loopFrames < 8 || crossfadeFrames < 2) {
    throw errorWith('ERR_AB_LOOP_RANGE', 'A-B 循环区间过短，无法执行最小互补升余弦淡化。');
  }
  const maxFrames = BigInt(sampleRate) * BigInt(AB_LOOP_MAX_SECONDS);
  if (BigInt(loopFrames) > maxFrames) {
    throw errorWith('ERR_AB_LOOP_BUDGET', DEFAULT_MESSAGES.ERR_AB_LOOP_BUDGET);
  }
  const loopBytes = BigInt(loopFrames) * BigInt(bpf);
  const crossfadeBytes = BigInt(crossfadeFrames) * BigInt(bpf);
  const targetChunk = BigInt(Math.max(1, Math.min(Math.floor(sampleRate / 20), 4096)));
  const chunkFrames = BigInt(loopFrames) < targetChunk ? BigInt(loopFrames) : targetChunk;
  const scratchBytes = chunkFrames * BigInt(bpf);
  const totalBytes = loopBytes + crossfadeBytes + scratchBytes + BigInt(AB_LOOP_QUEUE_OVERHEAD);
  if (totalBytes > BigInt(AB_LOOP_MAX_BYTES)) {
    throw errorWith('ERR_AB_LOOP_BUDGET', DEFAULT_MESSAGES.ERR_AB_LOOP_BUDGET);
  }
  return {
    crossfadeFrames,
    effectivePeriodFrames: loopFrames - crossfadeFrames,
    commitFrame: bFrame - crossfadeFrames
  };
}

function relativeFrame(sourceFrame, authStart) {
  if (sourceFrame === null || sourceFrame === undefined || !isSafeNonNegative(authStart)) return null;
  const src = toBigIntCount(sourceFrame);
  if (src === null) return null;
  const rel = src - BigInt(authStart);
  if (rel < 0n || rel > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(rel);
}

function sanitizeAbLoopPayload(input) {
  if (!input || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) {
    throw errorWith('ERR_STILL_BAD_INPUT', 'A-B 循环请求格式无效。');
  }
  const allowed = new Set(['action', 'generation', 'playbackOccurrence', 'expectedLoopRevision', 'aFrame', 'bFrame']);
  const required = ['action', 'generation', 'playbackOccurrence', 'expectedLoopRevision'];
  const keys = Reflect.ownKeys(input);
  if (keys.some(key => !allowed.has(key) || !('value' in Object.getOwnPropertyDescriptor(input, key))) ||
      required.some(key => !Object.hasOwn(input, key))) {
    throw errorWith('ERR_STILL_BAD_INPUT', 'A-B 循环请求字段无效。');
  }
  const {action, generation, playbackOccurrence, expectedLoopRevision} = input;
  if (!['mark-a', 'set', 'clear'].includes(action)) {
    throw errorWith('ERR_STILL_BAD_INPUT', 'A-B 循环动作无效。');
  }
  if (!isSafeNonNegative(generation) || !isSafeNonNegative(expectedLoopRevision) ||
      typeof playbackOccurrence !== 'string' || !/^[a-f0-9]{64}$/u.test(playbackOccurrence)) {
    throw errorWith('ERR_STILL_BAD_INPUT', 'A-B 循环上下文参数无效。');
  }
  const hasA = Object.hasOwn(input, 'aFrame');
  const hasB = Object.hasOwn(input, 'bFrame');
  if (action === 'clear' && (hasA || hasB)) {
    throw errorWith('ERR_STILL_BAD_INPUT', '清除 A-B 循环时不接受区间参数。');
  }
  if (action === 'mark-a' && hasB) {
    throw errorWith('ERR_STILL_BAD_INPUT', '标记 A 点时不接受 B 点参数。');
  }
  if (hasA && !isSafeNonNegative(input.aFrame)) {
    throw errorWith('ERR_STILL_BAD_INPUT', 'A 点帧号无效。');
  }
  if (hasB && !isSafeNonNegative(input.bFrame)) {
    throw errorWith('ERR_STILL_BAD_INPUT', 'B 点帧号无效。');
  }
  return {
    action,
    generation,
    playbackOccurrence,
    expectedLoopRevision,
    ...(hasA ? {aFrame: input.aFrame} : {}),
    ...(hasB ? {bFrame: input.bFrame} : {})
  };
}

function publicAbLoopResult(value) {
  const out = {
    phase: AB_LOOP_PHASES.has(value?.phase) ? value.phase : 'off',
    loopRevision: isSafeNonNegative(value?.loopRevision) ? value.loopRevision : 0,
    aFrame: isSafeNonNegative(value?.aFrame) ? value.aFrame : null,
    bFrame: isSafeNonNegative(value?.bFrame) ? value.bFrame : null,
    crossfadeFrames: isSafeNonNegative(value?.crossfadeFrames) ? value.crossfadeFrames : 0,
    effectivePeriodFrames: isSafeNonNegative(value?.effectivePeriodFrames) ? value.effectivePeriodFrames : 0
  };
  if (typeof value?.reason === 'string' && /^[A-Z0-9_:-]{1,64}$/i.test(value.reason)) {
    out.reason = value.reason;
  }
  return out;
}

function createAbLoopCoordinator({enabled = true} = {}) {
  let loopRevision = 0;
  let phase = 'off';
  let paused = false;
  let aFrame = null;
  let bFrame = null;
  let crossfadeFrames = 0;
  let effectivePeriodFrames = 0;
  let sampleRate = null;
  let lastReason = null;

  let binding = null; // {sessionId, token, epoch, playbackOccurrence, segment}
  let bindingSerial = 0;
  let commandSeq = 0;
  let lastAcceptedSeq = 0;

  let bookmarkFrozen = false;
  let bookmarkFrozenToken = null;
  let awaitingLinearPastB = null;
  let lastActiveBFrame = null;

  function bumpRevision() {
    loopRevision++;
  }

  function clearLoopFields(nextReason = null) {
    const changed = phase !== 'off' || aFrame !== null || bFrame !== null ||
      crossfadeFrames !== 0 || effectivePeriodFrames !== 0 || lastReason !== nextReason;
    phase = 'off';
    aFrame = null;
    bFrame = null;
    crossfadeFrames = 0;
    effectivePeriodFrames = 0;
    lastReason = nextReason;
    lastActiveBFrame = null;
    if (changed) bumpRevision();
  }

  function bindOccurrence({sessionId, token, epoch, playbackOccurrence, segment, sampleRate: rate = null}) {
    if (binding && binding.sessionId === sessionId && binding.token === token &&
        binding.playbackOccurrence === playbackOccurrence) {
      if (isSafeNonNegative(epoch) && epoch > binding.epoch) binding.epoch = epoch;
      if (segment) binding.segment = segment;
      if (Number.isSafeInteger(rate) && rate > 0) sampleRate = rate;
      return;
    }
    binding = {sessionId, token, epoch: isSafeNonNegative(epoch) ? epoch : 0, playbackOccurrence, segment: segment || null};
    bindingSerial++;
    commandSeq = 0;
    lastAcceptedSeq = 0;
    paused = false;
    sampleRate = Number.isSafeInteger(rate) && rate > 0 ? rate : null;
    bookmarkFrozen = false;
    bookmarkFrozenToken = null;
    awaitingLinearPastB = null;
    lastActiveBFrame = null;
    clearLoopFields(null);
  }

  function matchesBinding(sessionId, token, playbackOccurrence) {
    return Boolean(binding &&
      binding.sessionId === sessionId &&
      binding.token === token &&
      binding.playbackOccurrence === playbackOccurrence);
  }

  function invalidate({reason = null, keepBookmarkFreeze = true} = {}) {
    bindingSerial++;
    const hadEngaged = ENGAGED_PHASES.has(phase);
    if (!keepBookmarkFreeze) {
      bookmarkFrozen = false;
      bookmarkFrozenToken = null;
      awaitingLinearPastB = null;
    } else if (FREEZE_PHASES.has(phase)) {
      bookmarkFrozen = true;
      bookmarkFrozenToken = binding?.token ?? bookmarkFrozenToken;
      if (lastActiveBFrame !== null && awaitingLinearPastB === null) {
        awaitingLinearPastB = lastActiveBFrame;
      }
    }
    paused = false;
    clearLoopFields(hadEngaged ? reason : null);
    if (!keepBookmarkFreeze) binding = null;
  }

  function afterLinearSeek() {
    bookmarkFrozen = false;
    bookmarkFrozenToken = null;
    awaitingLinearPastB = null;
    lastActiveBFrame = null;
    clearLoopFields(null);
  }

  function beginCommand({sessionId, token, epoch, playbackOccurrence}) {
    if (!matchesBinding(sessionId, token, playbackOccurrence)) {
      throw errorWith('STILL_CONTEXT_CHANGED', DEFAULT_MESSAGES.STILL_CONTEXT_CHANGED);
    }
    if (isSafeNonNegative(epoch) && epoch < binding.epoch) {
      throw errorWith('STILL_CONTEXT_CHANGED', DEFAULT_MESSAGES.STILL_CONTEXT_CHANGED);
    }
    if (isSafeNonNegative(epoch)) binding.epoch = epoch;
    const seq = ++commandSeq;
    return Object.freeze({
      serial: bindingSerial,
      sessionId,
      token,
      epoch: binding.epoch,
      playbackOccurrence,
      commandSeq: seq
    });
  }

  function isCurrentAttempt(attempt) {
    return Boolean(attempt &&
      attempt.serial === bindingSerial &&
      matchesBinding(attempt.sessionId, attempt.token, attempt.playbackOccurrence));
  }

  function checkLinearPastB(row, rate) {
    if (awaitingLinearPastB === null || !bookmarkFrozen) return;
    const ab = row.abLoop;
    if (ab && ab.phase !== 'off') return;
    const targetB = toBigIntCount(awaitingLinearPastB);
    if (targetB === null) return;
    const hasLogicalAdvance = ab && ab.phase === 'off' && ab.logicalFrame !== null &&
      toBigIntCount(ab.logicalFrame) !== null && toBigIntCount(ab.logicalFrame) > targetB;
    const hasPositionAdvance = row.state === 'playing' && Number.isSafeInteger(rate) && rate > 0 &&
      isSafeNonNegative(row.positionNs) && BigInt(row.positionNs) * BigInt(rate) >= (targetB + 1n) * NS;
    if (hasLogicalAdvance || hasPositionAdvance) {
      bookmarkFrozen = false;
      bookmarkFrozenToken = null;
      awaitingLinearPastB = null;
      lastActiveBFrame = null;
    }
  }

  function observeNative(row, {host, load, command, positionNs, sampleRate: rate = null} = {}) {
    if (!host || !load || row.token !== load.token) return false;
    const effectiveRate = Number.isSafeInteger(rate) && rate > 0
      ? rate
      : (row.abLoop?.sampleRate ?? row.signalPath?.source?.sampleRate ?? sampleRate);
    if (row.state === 'stopped' && row.released) {
      if (matchesBinding(host.sessionId, row.token, load.proof)) {
        if (FREEZE_PHASES.has(phase)) {
          bookmarkFrozen = true;
          bookmarkFrozenToken = row.token;
          if (lastActiveBFrame !== null && awaitingLinearPastB === null) awaitingLinearPastB = lastActiveBFrame;
        }
        paused = false;
        clearLoopFields(null);
      }
      return true;
    }
    if (!matchesBinding(host.sessionId, row.token, load.proof)) {
      if (command === 'open' || command === 'resume-bookmark' || command === 'transition') {
        bindOccurrence({
          sessionId: host.sessionId,
          token: row.token,
          epoch: row.epoch,
          playbackOccurrence: load.proof,
          segment: load.segment,
          sampleRate: effectiveRate
        });
      } else {
        return false;
      }
    }
    if (row.epoch < binding.epoch) return false;
    const ab = row.abLoop;
    const hasAb = Boolean(ab && AB_LOOP_PHASES.has(ab.phase));
    const incomingSeq = hasAb ? toSafeNumber(ab.commandSeq) : null;
    if (incomingSeq !== null && incomingSeq < lastAcceptedSeq) return false;
    binding.epoch = row.epoch;
    if (Number.isSafeInteger(effectiveRate) && effectiveRate > 0) sampleRate = effectiveRate;
    paused = row.state === 'paused';

    if (hasAb) {
      if (incomingSeq !== null && incomingSeq > lastAcceptedSeq) lastAcceptedSeq = incomingSeq;
      if (incomingSeq !== null && incomingSeq > commandSeq) commandSeq = incomingSeq;

      const prevPhase = phase;
      const prevA = aFrame;
      const prevB = bFrame;
      const prevCf = crossfadeFrames;
      const prevPeriod = effectivePeriodFrames;
      const prevReason = lastReason;

      const nextA = toSafeNumber(ab.aFrame);
      const nextB = toSafeNumber(ab.bFrame);
      const nextCf = toSafeNumber(ab.crossfadeFrames) ?? 0;
      const nextPeriod = toSafeNumber(ab.effectivePeriodFrames) ?? 0;
      const nextReason = ab.lastErrorCode ? mapAbLoopErrorCode(ab.lastErrorCode) : null;

      if (FREEZE_PHASES.has(ab.phase)) {
        bookmarkFrozen = true;
        bookmarkFrozenToken = row.token;
        if (nextB !== null) lastActiveBFrame = nextB;
      } else if (ab.phase === 'off') {
        if (PROCESSING_PHASES.has(prevPhase)) {
          bookmarkFrozen = true;
          bookmarkFrozenToken = row.token;
          if (lastActiveBFrame !== null && awaitingLinearPastB === null) {
            awaitingLinearPastB = lastActiveBFrame;
          }
        } else if (prevPhase === 'marked' || prevPhase === 'preparing') {
          if (awaitingLinearPastB === null) {
            bookmarkFrozen = false;
            bookmarkFrozenToken = null;
            lastActiveBFrame = null;
          }
        }
      }

      phase = ab.phase;
      aFrame = ab.phase === 'off' ? null : nextA;
      bFrame = ab.phase === 'off' ? null : nextB;
      crossfadeFrames = ab.phase === 'off' ? 0 : nextCf;
      effectivePeriodFrames = ab.phase === 'off' ? 0 : nextPeriod;
      lastReason = nextReason;
      if (phase !== prevPhase || aFrame !== prevA || bFrame !== prevB ||
          crossfadeFrames !== prevCf || effectivePeriodFrames !== prevPeriod || lastReason !== prevReason) {
        bumpRevision();
      }
    }

    if (phase === 'off' && awaitingLinearPastB !== null) {
      checkLinearPastB({state: row.state, positionNs: positionNs ?? row.positionNs, abLoop: ab}, sampleRate);
    }
    return true;
  }

  function resolveRelativeInputFrame({explicitFrame, nativeAbLoop, positionNs, segment, durationNs, rate, isEnd = false}) {
    const bounds = authorizedBounds(segment, durationNs, rate);
    if (!bounds) {
      throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '无法确定当前曲目的授权帧范围。');
    }
    let rel = explicitFrame;
    if (rel === undefined) {
      let sourceFrame = null;
      if (nativeAbLoop && PROCESSING_PHASES.has(nativeAbLoop.phase) && nativeAbLoop.logicalFrame !== null) {
        sourceFrame = toSafeNumber(nativeAbLoop.logicalFrame);
      } else if (isSafeNonNegative(positionNs) && positionNs >= (segment.startNs ?? 0)) {
        sourceFrame = nsToFrame(positionNs, rate);
      }
      if (sourceFrame === null || sourceFrame < bounds.startFrame) {
        throw errorWith('ERR_AB_LOOP_UNSUPPORTED', '无法证明当前逻辑播放帧位置，请显式指定帧号。');
      }
      rel = sourceFrame - bounds.startFrame;
    }
    const source = BigInt(bounds.startFrame) + BigInt(rel);
    if (source > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw errorWith('ERR_AB_LOOP_RANGE', DEFAULT_MESSAGES.ERR_AB_LOOP_RANGE);
    }
    const sourceFrame = Number(source);
    if (sourceFrame < bounds.startFrame ||
        (bounds.endFrame !== null && (isEnd ? sourceFrame > bounds.endFrame : sourceFrame >= bounds.endFrame))) {
      throw errorWith('ERR_AB_LOOP_RANGE', DEFAULT_MESSAGES.ERR_AB_LOOP_RANGE);
    }
    return {relativeFrame: rel, sourceFrame, bounds};
  }

  function view({segment = binding?.segment, sampleRate: rate = sampleRate, paused: isPaused = paused} = {}) {
    const authStart = segment && Number.isSafeInteger(rate) && rate > 0
      ? authorizedBounds(segment, -1, rate)?.startFrame ?? null
      : null;
    const relA = aFrame === null ? null : (authStart !== null ? relativeFrame(aFrame, authStart) : aFrame);
    const relB = bFrame === null ? null : (authStart !== null ? relativeFrame(bFrame, authStart) : bFrame);
    const processing = PROCESSING_PHASES.has(phase);
    return Object.freeze({
      phase,
      paused: ENGAGED_PHASES.has(phase) ? Boolean(isPaused) : false,
      loopRevision,
      aFrame: relA,
      bFrame: relB,
      crossfadeFrames,
      effectivePeriodFrames,
      sampleRate: Number.isSafeInteger(rate) && rate > 0 ? rate : null,
      processing,
      bitPerfect: processing ? false : null,
      ...(lastReason ? {reason: lastReason} : {})
    });
  }

  function ipcResult(options) {
    const snapshot = view(options);
    return publicAbLoopResult(snapshot);
  }

  return {
    isEnabled: () => Boolean(enabled),
    revision: () => loopRevision,
    phase: () => phase,
    isEngaged: () => ENGAGED_PHASES.has(phase),
    isProcessing: () => PROCESSING_PHASES.has(phase),
    isBookmarkFrozen: load => bookmarkFrozen && (load == null || bookmarkFrozenToken === null || load.token === bookmarkFrozenToken),
    awaitingLinearPastB: () => awaitingLinearPastB,
    markedSourceA: () => (phase === 'marked' || phase === 'preparing') ? aFrame : null,
    bindOccurrence,
    matchesBinding,
    invalidate,
    afterLinearSeek,
    beginCommand,
    isCurrentAttempt,
    observeNative,
    resolveRelativeInputFrame,
    view,
    ipcResult
  };
}

module.exports = {
  AB_LOOP_MAX_SECONDS,
  AB_LOOP_MAX_BYTES,
  AB_LOOP_QUEUE_OVERHEAD,
  AB_LOOP_MAX_CHANNELS,
  AB_LOOP_MAX_RATE,
  AB_LOOP_PHASES,
  mapAbLoopErrorCode,
  mapAbLoopError,
  bytesPerFrame,
  nsToFrame,
  authorizedBounds,
  computeLoopGeometry,
  relativeFrame,
  sanitizeAbLoopPayload,
  publicAbLoopResult,
  createAbLoopCoordinator
};
