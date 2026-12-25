'use strict';

const {randomUUID} = require('node:crypto');

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const assetPattern = new RegExp(`^ast1_${uuid}$`, 'u');
const manualPattern = new RegExp(`^edm1_${uuid}$`, 'u');
const editionConflict = () => failure('ERR_EDITION_CONFLICT', 'The requested edition or membership is unavailable.');
const badInput = () => failure('ERR_STILL_BAD_INPUT', 'Invalid library command parameters.');
const revisionError = () => failure('ERR_STILL_REVISION', 'The library view has changed. Refresh and retry.');

function failure(code, message) { return Object.assign(new Error(message), {code}); }
function newAssetId() { return `ast1_${randomUUID()}`; }
function isAssetId(id) { return typeof id === 'string' && assetPattern.test(id); }
function isManualEditionId(id) { return typeof id === 'string' && manualPattern.test(id); }
function isRevision(value) { return Number.isSafeInteger(value) && value >= 0; }

function fields(input, required, optional = []) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !required.includes(key) && !optional.includes(key)) ||
      required.some(key => !Object.hasOwn(input, key))) throw badInput();
  return input;
}

function createPager(now = Date.now) {
  const cursors = new Map();
  return function page(items, input, version, owner) {
    const {cursor, limit = 50} = input;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36))) throw badInput();
    let offset = 0;
    if (cursor !== undefined) {
      const entry = cursors.get(cursor);
      if (!entry || entry.version !== version || entry.owner !== owner || entry.expires <= now()) throw revisionError();
      offset = entry.offset;
    }
    let nextCursor = null;
    if (offset + limit < items.length) {
      if (cursors.size >= 512) cursors.delete(cursors.keys().next().value);
      nextCursor = randomUUID();
      cursors.set(nextCursor, {offset: offset + limit, version, owner, expires: now() + 300000});
    }
    return {items: items.slice(offset, offset + limit), nextCursor};
  };
}

function shortLabel(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value)) throw badInput();
  const normalized = value.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if ([...normalized].length > 32) throw badInput();
  return normalized || null;
}

function restoreOverrides(raw) {
  if (!Array.isArray(raw)) throw editionConflict();
  const owners = new Set(), editions = new Set();
  return raw.flatMap(group => {
    if (!isManualEditionId(group?.editionId) || editions.has(group.editionId) || !Array.isArray(group.assetIds)) throw editionConflict();
    editions.add(group.editionId);
    for (const id of group.assetIds) {
      if (!isAssetId(id) || owners.has(id)) throw editionConflict();
      owners.add(id);
    }
    const label = group.shortLabel === null ? null : shortLabel(group.shortLabel);
    return group.assetIds.length ? [{editionId: group.editionId, shortLabel: label, assetIds: [...group.assetIds]}] : [];
  });
}

function overrideMembers(groups) {
  const members = new Map();
  for (const group of groups) for (const id of group.assetIds) members.set(id, group);
  return members;
}

function overrideSummary(groups, tracks) {
  const available = new Set();
  for (const track of tracks) if (track.valid && track.supported) available.add(track.assetId);
  return groups.map(({editionId, shortLabel, assetIds}) => ({editionId, shortLabel, memberCount: assetIds.length,
    orphanCount: assetIds.filter(id => !available.has(id)).length}));
}

function changeOverride(groups, tracks, input, revision) {
  const actions = {
    split: [['assetIds'], ['shortLabel']],
    merge: [['assetIds', 'editionId'], []],
    rename: [['editionId', 'shortLabel'], []],
    'restore-auto': [['assetIds'], []],
  };
  const action = input?.action;
  if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw badInput();
  const [required, optional] = actions[action];
  const {assetIds, expectedRevision} = fields(input, ['action', 'expectedRevision', ...required], optional);
  if (!isRevision(expectedRevision) || (required.includes('editionId') && !isManualEditionId(input.editionId))) throw badInput();
  if (expectedRevision !== revision) throw revisionError();
  const label = Object.hasOwn(input, 'shortLabel') ? shortLabel(input.shortLabel) : null;
  let editionId = input.editionId;
  if (editionId && !groups.some(group => group.editionId === editionId)) throw editionConflict();
  if (action === 'rename') {
    return {editionId, groups: groups.map(group => group.editionId === editionId ? {...group, shortLabel: label} : group)};
  }
  if (!Array.isArray(assetIds) || assetIds.length < 1 || assetIds.length > 1000 || !assetIds.every(isAssetId)) throw badInput();
  const selected = new Set(assetIds);
  if (selected.size !== assetIds.length) throw editionConflict();
  const known = new Set(overrideMembers(groups).keys());
  for (const track of tracks) known.add(track.assetId);
  if (assetIds.some(id => !known.has(id))) throw editionConflict();
  const next = groups.map(group => ({...group, assetIds: group.assetIds.filter(id => !selected.has(id))}));
  switch (action) {
    case 'split':
      editionId = `edm1_${randomUUID()}`;
      next.push({editionId, shortLabel: label, assetIds: [...assetIds]});
      break;
    case 'merge':
      next.find(group => group.editionId === editionId).assetIds.push(...assetIds);
      break;
    case 'restore-auto': break;
    default: throw badInput();
  }
  return {editionId, groups: next.filter(group => group.assetIds.length)};
}

module.exports = {badInput, changeOverride, createPager, failure, fields, isAssetId, isManualEditionId, isRevision,
  newAssetId, overrideMembers, overrideSummary, restoreOverrides, revisionError};
