'use strict';

const {createHash} = require('node:crypto');

const MAX_WORK_MEMBERS = 100;

function normalizedText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function workGroupKey(track) {
  const work = normalizedText(track?.work);
  if (!work) return null;
  const editionKey = normalizedText(track?.editionKey) || null;
  const composer = normalizedText(track?.workComposer);
  return JSON.stringify([editionKey, work, composer]);
}

function sameWorkGroup(a, b) {
  const keyA = workGroupKey(a);
  if (!keyA) return false;
  return keyA === workGroupKey(b);
}

function compareAuthoritativeTrackOrder(a, b) {
  const discA = Number.isInteger(a?.discNumber) && a.discNumber > 0 ? a.discNumber : 1;
  const discB = Number.isInteger(b?.discNumber) && b.discNumber > 0 ? b.discNumber : 1;
  if (discA !== discB) return discA - discB;
  const numA = Number.isInteger(a?.trackNumber) && a.trackNumber > 0 ? a.trackNumber : (Number.isInteger(a?.subsong) && a.subsong > 0 ? a.subsong : 0);
  const numB = Number.isInteger(b?.trackNumber) && b.trackNumber > 0 ? b.trackNumber : (Number.isInteger(b?.subsong) && b.subsong > 0 ? b.subsong : 0);
  if (numA !== numB) return numA - numB;
  const movA = Number.isInteger(a?.movementNumber) && a.movementNumber > 0 ? a.movementNumber : 0;
  const movB = Number.isInteger(b?.movementNumber) && b.movementNumber > 0 ? b.movementNumber : 0;
  if (movA !== movB) return movA - movB;
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

function resolveEditionWorkUnit(tracks, anchorTrackId, {maxMembers = MAX_WORK_MEMBERS} = {}) {
  if (!Array.isArray(tracks) || typeof anchorTrackId !== 'string' || !anchorTrackId) return null;
  const anchor = tracks.find(t => t?.id === anchorTrackId);
  if (!anchor) return null;
  const key = workGroupKey(anchor);
  if (!key) return null;
  const editionKey = normalizedText(anchor.editionKey) || null;
  const editionTracks = editionKey
    ? tracks.filter(t => t && normalizedText(t.editionKey) === editionKey)
    : tracks.filter(t => t && !normalizedText(t.editionKey));
  const sorted = editionTracks.slice().sort(compareAuthoritativeTrackOrder);
  const anchorIdx = sorted.findIndex(t => t?.id === anchorTrackId);
  if (anchorIdx < 0) return null;
  return resolveWorkUnit(sorted, anchorIdx, {maxMembers});
}

function resolveWorkUnit(tracks, startIndex, {maxMembers = MAX_WORK_MEMBERS} = {}) {
  if (!Array.isArray(tracks) || !Number.isInteger(startIndex) || startIndex < 0 || startIndex >= tracks.length) {
    return null;
  }
  const anchor = tracks[startIndex];
  const key = workGroupKey(anchor);
  if (!key) return null;

  let first = startIndex;
  while (first > 0 && sameWorkGroup(tracks[first - 1], anchor)) first -= 1;
  let last = startIndex;
  while (last + 1 < tracks.length && sameWorkGroup(tracks[last + 1], anchor)) last += 1;

  const slice = tracks.slice(first, last + 1);
  if (slice.length > maxMembers) return null;

  let totalDurationSec = 0;
  let remainingDurationSec = 0;
  let durationComplete = true;
  const startIndexInUnit = startIndex - first;

  const members = slice.map((track, idx) => {
    const duration = Number.isFinite(track?.duration) && track.duration > 0 ? track.duration : null;
    if (duration === null) durationComplete = false;
    else {
      totalDurationSec += duration;
      if (idx >= startIndexInUnit) remainingDurationSec += duration;
    }
    return Object.freeze({
      trackId: String(track.id),
      assetId: typeof track.assetId === 'string' ? track.assetId : null,
      subsong: Number.isInteger(track.subsong) && track.subsong >= 0 ? track.subsong : 0,
      occurrenceIndex: first + idx,
      movementName: normalizedText(track.movementName) || null,
      movementNumber: Number.isInteger(track.movementNumber) ? track.movementNumber : null,
      movementTotal: Number.isInteger(track.movementTotal) ? track.movementTotal : null,
      duration
    });
  });

  const editionKey = normalizedText(anchor.editionKey) || null;
  const work = normalizedText(anchor.work);
  const workComposer = normalizedText(anchor.workComposer) || null;
  const unitDigest = createHash('sha256')
    .update(JSON.stringify({
      kind: 'work',
      editionKey,
      work,
      workComposer,
      members: members.map(m => [m.trackId, m.assetId, m.subsong])
    }))
    .digest('hex');

  return Object.freeze({
    kind: 'work',
    editionKey,
    work,
    workComposer,
    firstIndex: first,
    lastIndex: last,
    startIndexInUnit,
    members: Object.freeze(members),
    totalDurationSec: durationComplete ? totalDurationSec : null,
    remainingDurationSec: durationComplete ? remainingDurationSec : null,
    unitDigest
  });
}

function buildBookmarkListeningContext(unit, {currentIndex = 0, endMode = 'work'} = {}) {
  if (!unit || unit.kind !== 'work' || !Array.isArray(unit.members) || !unit.members.length || unit.members.length > MAX_WORK_MEMBERS) {
    return null;
  }
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= unit.members.length) return null;
  if (!['off', 'work'].includes(endMode)) return null;
  return {
    kind: 'work',
    editionKey: unit.editionKey ?? null,
    work: unit.work,
    workComposer: unit.workComposer ?? null,
    ...(typeof unit.unitDigest === 'string' && unit.unitDigest ? {unitDigest: unit.unitDigest} : {}),
    endMode,
    currentIndex,
    members: unit.members.map(m => ({
      trackId: m.trackId,
      ...(m.assetId ? {assetId: m.assetId} : {}),
      subsong: m.subsong ?? 0
    }))
  };
}

module.exports = {
  MAX_WORK_MEMBERS,
  workGroupKey,
  sameWorkGroup,
  compareAuthoritativeTrackOrder,
  resolveWorkUnit,
  resolveEditionWorkUnit,
  buildBookmarkListeningContext
};
