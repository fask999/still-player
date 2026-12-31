'use strict';

const {randomUUID} = require('node:crypto');
const {isMarkRef, ANCHOR_SOURCE_KINDS, MAX_POSITION_NS} = require('./journal-anchor');

const MAX_MARKS = 32;
const DEFAULT_TTL_MS = 30 * 60 * 1000;

function createJournalAnchorRegistry({ttlMs = DEFAULT_TTL_MS, maxMarks = MAX_MARKS, now = () => Date.now()} = {}) {
  const entries = new Map();

  function prune() {
    const t = now();
    for (const [key, item] of entries.entries()) {
      if (item.expiresAt <= t) entries.delete(key);
    }
    while (entries.size > maxMarks) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  function issue({
    senderId = null,
    assetId,
    trackId,
    subsong = 0,
    sourceKind,
    positionNs,
    sampleRate = null,
    sourceFrame = null,
    identityHash,
    rangeHash,
    playbackSnapshot = null,
    libraryRevision = null
  }) {
    prune();
    if (!ANCHOR_SOURCE_KINDS.has(sourceKind)) throw Object.assign(new Error('锚点来源无效。'), {code: 'ERR_STILL_BAD_INPUT'});
    if (!Number.isSafeInteger(positionNs) || positionNs < 0 || positionNs > MAX_POSITION_NS) {
      throw Object.assign(new Error('锚点时间无效。'), {code: 'ERR_STILL_BAD_INPUT'});
    }
    if (typeof identityHash !== 'string' || !identityHash || typeof rangeHash !== 'string' || !rangeHash) {
      throw Object.assign(new Error('锚点文件身份尚未证实。'), {code: 'ERR_JOURNAL_ANCHOR_UNVERIFIED'});
    }
    const createdAt = now();
    const markRef = `mark1_${randomUUID()}`;
    const record = Object.freeze({
      markRef,
      senderId,
      assetId,
      trackId,
      subsong: Number.isSafeInteger(subsong) && subsong >= 0 ? subsong : 0,
      sourceKind,
      positionNs,
      sampleRate: Number.isSafeInteger(sampleRate) && sampleRate > 0 ? sampleRate : null,
      sourceFrame: Number.isSafeInteger(sourceFrame) && sourceFrame >= 0 ? sourceFrame : null,
      identityHash,
      rangeHash,
      playbackSnapshot,
      libraryRevision: Number.isSafeInteger(libraryRevision) ? libraryRevision : null,
      createdAt,
      expiresAt: createdAt + ttlMs
    });
    entries.set(markRef, record);
    prune();
    const positionMs = Math.round(positionNs / 1_000_000);
    return Object.freeze({
      markRef,
      positionMs,
      positionSec: Math.round(positionMs) / 1000,
      sourceKind,
      expiresInMs: ttlMs,
      playbackSnapshot
    });
  }

  const reserved = new Set();

  function peek(markRef, {senderId = null, assetId = null} = {}) {
    prune();
    if (!isMarkRef(markRef)) return null;
    const item = entries.get(markRef);
    if (!item) return null;
    if (item.senderId !== null && senderId !== null && item.senderId !== senderId) return null;
    if (assetId !== null && item.assetId !== assetId) return null;
    return item;
  }

  function reserve(markRef, {senderId = null, assetId = null} = {}) {
    const item = peek(markRef, {senderId, assetId});
    if (!item || reserved.has(markRef)) return null;
    reserved.add(markRef);
    return item;
  }

  function commit(markRef) {
    reserved.delete(markRef);
    return entries.delete(markRef);
  }

  function release(markRef) {
    reserved.delete(markRef);
  }

  function consume(markRef, {senderId = null, assetId = null} = {}) {
    const item = peek(markRef, {senderId, assetId});
    if (!item || reserved.has(markRef)) return null;
    entries.delete(markRef);
    return item;
  }

  function revokeAll() {
    reserved.clear();
    entries.clear();
  }

  return {
    issue,
    peek,
    reserve,
    commit,
    release,
    consume,
    revokeAll,
    size: () => { prune(); return entries.size; }
  };
}

module.exports = {createJournalAnchorRegistry, MAX_MARKS, DEFAULT_TTL_MS};
