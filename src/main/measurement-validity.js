'use strict';

const CURRENT_ALGORITHM_VERSION = 'still-pcm-analysis-v2';

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function classifyMeasurementValidity(metrics, {storageUnavailable = false} = {}) {
  if (storageUnavailable === true) {
    return Object.freeze({state: 'unavailable', reason: 'storage-unavailable'});
  }
  const hasMetrics = Boolean(metrics && typeof metrics === 'object');
  const hasScalar = Boolean(hasMetrics && (
    finiteOrNull(metrics.lufs) !== null ||
    finiteOrNull(metrics.truePeak) !== null ||
    finiteOrNull(metrics.drScore) !== null
  ));
  if (!hasScalar) {
    return Object.freeze({state: 'missing', reason: 'not-measured'});
  }
  const versionCurrent = metrics.algorithmVersion === CURRENT_ALGORITHM_VERSION;
  if (!versionCurrent) {
    return Object.freeze({state: 'historical', reason: 'algorithm-changed'});
  }
  if (metrics.stale === true) {
    const reason = typeof metrics.staleReason === 'string' && metrics.staleReason
      ? metrics.staleReason
      : 'file-changed';
    return Object.freeze({state: 'historical', reason});
  }
  if (metrics.historical === true) {
    return Object.freeze({state: 'historical', reason: 'algorithm-changed'});
  }
  return Object.freeze({state: 'current', reason: null});
}

module.exports = {
  CURRENT_ALGORITHM_VERSION,
  classifyMeasurementValidity
};
