'use strict';

function safeRev(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function captureEvidenceRevision({libraryRevision = null, outputRevision = null, playerGeneration = null, processingDigest = null} = {}) {
  return Object.freeze({
    libraryRevision: safeRev(libraryRevision),
    outputRevision: safeRev(outputRevision),
    playerGeneration: safeRev(playerGeneration),
    processingDigest: typeof processingDigest === 'string' && processingDigest ? processingDigest : null
  });
}

function verifyEvidenceRevision(start, end) {
  const before = captureEvidenceRevision(start);
  const after = captureEvidenceRevision(end);
  const changedFields = [];
  if (before.libraryRevision !== null && after.libraryRevision !== null && before.libraryRevision !== after.libraryRevision) {
    changedFields.push('libraryRevision');
  }
  if (before.outputRevision !== null && after.outputRevision !== null && before.outputRevision !== after.outputRevision) {
    changedFields.push('outputRevision');
  }
  if (before.playerGeneration !== null && after.playerGeneration !== null && before.playerGeneration !== after.playerGeneration) {
    changedFields.push('playerGeneration');
  }
  if (before.processingDigest !== null && after.processingDigest !== null && before.processingDigest !== after.processingDigest) {
    changedFields.push('processingDigest');
  }
  const stale = changedFields.length > 0;
  return Object.freeze({
    evidenceState: stale ? 'stale' : 'current',
    retryRequired: stale,
    changedFields: Object.freeze(changedFields)
  });
}

module.exports = {captureEvidenceRevision, verifyEvidenceRevision};
