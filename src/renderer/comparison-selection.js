'use strict';

(function attachComparisonSelection(globalScope) {
  function hitTestTimelineBucket({clientX, rectLeft, rectWidth, padX = 8, bucketCount = 0} = {}) {
    if (!Number.isFinite(clientX) || !Number.isFinite(rectLeft) || !Number.isFinite(rectWidth) || rectWidth <= 0) return -1;
    if (!Number.isSafeInteger(bucketCount) || bucketCount < 1) return -1;
    const pad = Number.isFinite(padX) && padX >= 0 ? padX : 0;
    const plotW = Math.max(20, rectWidth - pad * 2);
    const localX = clientX - rectLeft - pad;
    const ratio = Math.max(0, Math.min(0.9999999, localX / plotW));
    return Math.max(0, Math.min(bucketCount - 1, Math.floor(ratio * bucketCount)));
  }

  function computeOverlapSelection({
    bucket,
    endBucket = null,
    offsetFrames = 0,
    sampleRate = 44100,
    totalFramesA = null,
    totalFramesB = null,
    minSeconds = 0.2,
    maxSeconds = 10
  } = {}) {
    if (!bucket || !Number.isSafeInteger(sampleRate) || sampleRate <= 0) return null;
    if (!Number.isSafeInteger(bucket.startFrameA) || !Number.isSafeInteger(bucket.startFrameB) || !Number.isSafeInteger(bucket.frameCount) || bucket.frameCount <= 0) {
      return null;
    }
    const d = Number.isSafeInteger(offsetFrames) ? offsetFrames : 0;
    const sA = Math.max(d, 0);
    const sB = Math.max(-d, 0);
    const t0A = bucket.startFrameA - sA;
    const t0B = bucket.startFrameB - sB;
    // Both sides must agree on the overlap-domain start coordinate.
    if (t0A !== t0B || t0A < 0) return null;
    const tail = endBucket && Number.isSafeInteger(endBucket.startFrameA) && Number.isSafeInteger(endBucket.frameCount)
      ? endBucket
      : bucket;
    const t1A = (tail.startFrameA - sA) + tail.frameCount;
    const t1B = Number.isSafeInteger(tail.startFrameB) ? (tail.startFrameB - sB) + tail.frameCount : t1A;
    if (t1A !== t1B || t1A <= t0A) return null;

    const absD = Math.abs(d);
    const minFrames = Math.ceil(minSeconds * sampleRate);
    const maxFrames = Math.floor(maxSeconds * sampleRate);
    const minTotal = Number.isSafeInteger(totalFramesA) && Number.isSafeInteger(totalFramesB)
      ? Math.min(totalFramesA, totalFramesB)
      : null;

    // Candidate common input range [u, v) covering overlap [t0, t1) under offset d: [t0, t1 + |d|).
    let startFrame = t0A;
    let endFrame = Math.max(t1A + absD, startFrame + minFrames + absD);
    let truncated = false;
    let coversSelection = true;
    if (endFrame - startFrame > maxFrames) {
      endFrame = startFrame + maxFrames;
      truncated = true;
      coversSelection = endFrame >= t1A + absD;
    }
    if (minTotal !== null && endFrame > minTotal) {
      endFrame = minTotal;
      truncated = true;
      coversSelection = endFrame >= t1A + absD;
    }
    const effectiveOverlapFrames = endFrame - startFrame - absD;
    if (effectiveOverlapFrames < minFrames || endFrame <= startFrame) {
      return {
        ok: false,
        reason: 'insufficient-overlap',
        overlapStartFrame: t0A,
        overlapEndFrame: t1A,
        startFrame,
        endFrame,
        coversSelection: false
      };
    }
    return {
      ok: true,
      overlapStartFrame: t0A,
      overlapEndFrame: t1A,
      startFrame,
      endFrame,
      startSec: Math.round((startFrame / sampleRate) * 1000) / 1000,
      endSec: Math.round((endFrame / sampleRate) * 1000) / 1000,
      effectiveOverlapSec: Math.round((effectiveOverlapFrames / sampleRate) * 1000) / 1000,
      truncated,
      coversSelection
    };
  }

  const api = Object.freeze({hitTestTimelineBucket, computeOverlapSelection});
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (globalScope && typeof globalScope === 'object') {
    globalScope.StillComparisonSelection = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
