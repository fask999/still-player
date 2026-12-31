'use strict';

const {FILTER_CURVE_ID} = require('./hifi-pcm-policy');

const NATIVE_MAX_CHECKPOINTS = 7200;
const MAX_FILTERED_ENTRY_BYTES = 2 * 1024 * 1024;
const CHECKPOINT_SAFETY_BYTES = 192 * 1024;
const MAX_STRIDE_SECONDS = 64;
const DEFAULT_HORIZON_SECONDS = 3600;
const BYTES_PER_BIQUAD_CHANNEL = 16;
const JSON_PER_CHECKPOINT_OVERHEAD = 48;

function countBiquadSections(filter) {
  if (!filter || typeof filter !== 'object') return 0;
  let sections = 0;
  if (filter.deemphasis === FILTER_CURVE_ID) sections += 1;
  if (Array.isArray(filter.peq?.bands)) {
    sections += filter.peq.bands.length;
  } else if (typeof filter.peqSpec === 'string' && filter.peqSpec && filter.peqSpec !== '0') {
    sections += filter.peqSpec.split(';').filter(Boolean).length;
  }
  return sections;
}

function estimateCheckpointBytes({channels = 2, sections = 1} = {}) {
  const ch = Number.isInteger(channels) && channels > 0 ? channels : 2;
  const sec = Number.isInteger(sections) && sections > 0 ? sections : 1;
  const rawBytes = ch * sec * BYTES_PER_BIQUAD_CHANNEL;
  const base64Bytes = 4 * Math.ceil(rawBytes / 3);
  return base64Bytes + JSON_PER_CHECKPOINT_OVERHEAD;
}

function planCheckpointStride({
  sourceRate,
  targetRate = null,
  totalFrames = null,
  durationSec = null,
  channels = 2,
  filter = null,
  maxEntryBytes = MAX_FILTERED_ENTRY_BYTES
} = {}) {
  if (!Number.isInteger(sourceRate) || sourceRate <= 0) {
    return Object.freeze({
      strideFrames: 0,
      strideSeconds: 0,
      estimatedCount: 0,
      estimatedBytes: 0,
      supported: false,
      reason: 'invalid-source-rate'
    });
  }
  if (targetRate != null && targetRate !== sourceRate) {
    return Object.freeze({
      strideFrames: 0,
      strideSeconds: 0,
      estimatedCount: 0,
      estimatedBytes: 0,
      supported: false,
      reason: 'cross-rate-unsupported'
    });
  }
  const sections = countBiquadSections(filter);
  if (sections <= 0) {
    return Object.freeze({
      strideFrames: 0,
      strideSeconds: 0,
      estimatedCount: 0,
      estimatedBytes: 0,
      supported: false,
      reason: 'no-filter-sections'
    });
  }
  const frames = Number.isSafeInteger(totalFrames) && totalFrames > 0
    ? totalFrames
    : (Number.isFinite(durationSec) && durationSec > 0
      ? Math.ceil(durationSec * sourceRate)
      : DEFAULT_HORIZON_SECONDS * sourceRate);
  const perPointBytes = estimateCheckpointBytes({channels, sections});
  const usableBudget = Math.max(64 * 1024, maxEntryBytes - CHECKPOINT_SAFETY_BYTES);

  let strideSeconds = 1;
  while (strideSeconds <= MAX_STRIDE_SECONDS) {
    const strideFrames = strideSeconds * sourceRate;
    const count = Math.floor(frames / strideFrames) + 1;
    const estimatedBytes = count * perPointBytes;
    if (count <= NATIVE_MAX_CHECKPOINTS && estimatedBytes <= usableBudget) {
      return Object.freeze({
        strideFrames,
        strideSeconds,
        estimatedCount: count,
        estimatedBytes,
        supported: true,
        reason: null
      });
    }
    strideSeconds *= 2;
  }
  return Object.freeze({
    strideFrames: 0,
    strideSeconds: 0,
    estimatedCount: Math.floor(frames / (MAX_STRIDE_SECONDS * sourceRate)) + 1,
    estimatedBytes: (Math.floor(frames / (MAX_STRIDE_SECONDS * sourceRate)) + 1) * perPointBytes,
    supported: false,
    reason: 'checkpoint-budget-exceeded'
  });
}

function checkSerializedCheckpointBudget(body, maxEntryBytes = MAX_FILTERED_ENTRY_BYTES) {
  const serialized = JSON.stringify(body);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= maxEntryBytes) {
    return {ok: true, bytes, maxEntryBytes, serialized, checkpointsDroppedReason: null};
  }
  return {ok: false, bytes, maxEntryBytes, serialized: null, checkpointsDroppedReason: 'entry-budget-exceeded'};
}

module.exports = {
  NATIVE_MAX_CHECKPOINTS,
  MAX_FILTERED_ENTRY_BYTES,
  CHECKPOINT_SAFETY_BYTES,
  MAX_STRIDE_SECONDS,
  countBiquadSections,
  estimateCheckpointBytes,
  planCheckpointStride,
  checkSerializedCheckpointBudget
};
