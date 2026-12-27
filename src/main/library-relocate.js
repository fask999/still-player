'use strict';

const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {setImmediate: yieldRead} = require('node:timers/promises');
const {createMediaFileReader} = require('./media-file-safety');
const {badInput, createPager, failure, fields, isRevision, revisionError} = require('./edition-overrides');

const ttl = 300000;
const maxEntries = 5000;
const maxBytes = 64 * 1024 ** 3;
const scopeError = () => failure('ERR_RELOCATE_SCOPE', 'Select a smaller library directory.');
const proofError = () => failure('ERR_RELOCATE_PROOF', 'The selected files could not be verified. Preview again.');
const conflictError = () => failure('ERR_RELOCATE_CONFLICT', 'The selected tracks conflict with the existing library.');
const expired = () => failure('ERR_RELOCATE_EXPIRED', 'The relocation preview has expired.');
const opaque = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,96}$/u.test(value);
const label = file => [...path.basename(file).replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, 160).join('') || 'Folder';

function createContentReader(fileSystem = fs) {
  const media = createMediaFileReader({fileSystem});
  let pending = Promise.resolve();

  function read(file, expected, {signal, budget, samples} = {}) {
    const operation = pending.then(async () => {
      signal?.throwIfAborted();
      const before = await media.inspect(file);
      if (before.identity !== expected) throw proofError();
      const size = Number(before.stat.size);
      if (!Number.isSafeInteger(size) || size < 0) throw scopeError();
      const handle = await fileSystem.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const same = stat => stat.isFile() && (stat.nlink === 1n || stat.nlink === 1) &&
          ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => stat[key] === before.stat[key]);
        if (!same(await handle.stat({bigint: true}))) throw proofError();
        const sample = createHash('sha256').update(String(size));
        const full = createHash('sha256');
        const buffer = Buffer.alloc(256 * 1024);
        async function consume(hash, offset, length) {
          let readBytes = 0;
          while (readBytes < length) {
            signal?.throwIfAborted();
            const {bytesRead} = await handle.read(buffer, 0, Math.min(length - readBytes, buffer.length), offset + readBytes);
            if (!bytesRead) throw proofError();
            hash.update(buffer.subarray(0, bytesRead));
            readBytes += bytesRead;
            await yieldRead(undefined, {signal});
          }
        }
        for (const offset of new Set([0, Math.floor(size / 2), Math.max(0, size - 4096)])) {
          await consume(sample, offset, Math.min(size - offset, 4096));
        }
        const candidate = sample.digest('hex');
        const complete = !samples || samples.has(candidate);
        if (complete) {
          if (budget && budget.bytes + size > maxBytes) throw scopeError();
          if (budget) budget.bytes += size;
          await consume(full, 0, size);
        }
        if (!same(await handle.stat({bigint: true})) || (await media.inspect(file)).identity !== expected) throw proofError();
        return {sample: candidate, sha256: complete ? full.digest('hex') : null, size, witness: expected};
      } finally { await handle.close(); }
    });
    pending = operation.catch(() => {});
    return operation;
  }
  return {read};
}

function relativeSource(root, row, manual = false) {
  const relative = file => typeof file === 'string' && file ? path.relative(root, file).split(path.sep).join('/') : '';
  return JSON.stringify([relative(row._cuePath || row.path), manual ? '' : relative(row._physicalPath || row.path),
    row._embeddedCueWitness ? 'embedded' : row._cuePath ? 'external' : 'ordinary', row._cueTrackNumber ?? row.subsong]);
}

function rangeKey(row) {
  if (row._embeddedCueWitness && !row._sampleRange) return null;
  if (row._cuePath && (!row._analysisRange || !row._cueContentHash || !Number.isSafeInteger(row.sampleRate) || row.sampleRate <= 0)) return null;
  return JSON.stringify([row._analysisRange || null, row._sampleRange || null, row._cueContentHash || null, row._cuePath ? row.sampleRate : null]);
}

function sameProvenSelection(before, after) {
  const digest = before._contentProof?.sha256;
  const range = rangeKey(before);
  return Boolean(digest && digest === after._contentProof?.sha256 && range && range === rangeKey(after) &&
    before._contentProof.witness === before._sourceIdentity && after._contentProof.witness === after._sourceIdentity &&
    before.subsong === after.subsong && before._cueTrackNumber === after._cueTrackNumber);
}

function relocationCandidates(root, target, tracks, scan, offline) {
  const source = tracks.filter(row => row.assetId);
  const matched = [], strongCounts = new Map(), physicalCopies = new Map(), oldCopies = new Map();
  function countCopy(index, row) {
    const digest = row._contentProof?.sha256;
    if (!digest) return;
    if (!index.has(digest)) index.set(digest, new Set());
    index.get(digest).add(row._physicalPath || row.path);
  }
  for (const row of scan) countCopy(physicalCopies, row);
  for (const row of source) countCopy(oldCopies, row);
  const indexed = new Map(), manualIndex = new Map();
  for (const row of scan) {
    for (const [map, manual] of [[indexed, false], [manualIndex, true]]) {
      const key = relativeSource(target, row, manual);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
  }
  for (const before of source) {
    const manual = !before._contentProof?.sha256 && before._legacyAsset && offline.has(before.id);
    const candidates = (manual ? manualIndex : indexed).get(relativeSource(root, before, manual)) || [];
    for (const after of candidates) {
      const digest = before._contentProof?.sha256;
      const verified = Boolean(sameProvenSelection(before, after) &&
        oldCopies.get(digest)?.size === 1 && physicalCopies.get(digest)?.size === 1 && candidates.length === 1);
      if (!verified && !manual) continue;
      const item = {candidateId: randomUUID(), oldLabel: label(before.path), newLabel: label(after.path),
        proofLevel: verified ? 'verified' : 'manual', assetId: before.assetId, trackId: before.id};
      matched.push({item, before, after});
      if (matched.length > maxEntries) throw scopeError();
      if (verified) strongCounts.set(after.id, (strongCounts.get(after.id) || 0) + 1);
    }
  }
  return matched.filter(({item, after}) => item.proofLevel !== 'verified' || strongCounts.get(after.id) === 1);
}

function createLibraryRelocate({getRoot, scan, apply, chooseRoot, currentRevision, allowed, now = Date.now}) {
  const requests = new Map(), tokens = new Map(), paginate = createPager(now);
  const busy = () => failure('ERR_RELOCATE_BUSY', 'Library relocation is currently unavailable.');
  function revoke(entry) {
    entry.controller.abort();
    if (entry.token) tokens.delete(entry.token);
    const owned = requests.get(entry.owner);
    owned?.delete(entry.requestId);
    if (!owned?.size) requests.delete(entry.owner);
  }
  function cancelAll() {
    for (const owned of requests.values()) for (const entry of owned.values()) revoke(entry);
  }
  function prune() {
    for (const owned of requests.values()) for (const entry of owned.values()) if (entry.expires <= now()) revoke(entry);
  }
  function ownedToken(token, owner) {
    if (!opaque(token)) throw badInput();
    const entry = tokens.get(token);
    if (!entry || entry.owner !== owner) throw expired();
    if (entry.revision !== currentRevision()) {revoke(entry); throw revisionError();}
    return entry;
  }
  function page(entry, input) {
    return {token: entry.token, expiresAt: new Date(entry.expires).toISOString(), revision: entry.revision,
      sourceTrackCount: entry.unresolved, unmatchedSourceCount: entry.unmatchedSourceCount,
      ...paginate(entry.candidates.map(candidate => candidate.item), input, entry.token, entry.owner)};
  }
  async function preview(input, owner) {
    if (!allowed() || !owner) throw busy();
    prune();
    if (input?.action === 'page') {
      fields(input, ['action', 'token'], ['cursor', 'limit']);
      return page(ownedToken(input.token, owner), input);
    }
    if (input?.action === 'cancel') {
      fields(input, ['action', 'requestId']);
      if (!opaque(input.requestId)) throw badInput();
      const entry = requests.get(owner)?.get(input.requestId);
      if (entry) revoke(entry);
      return {cancelled: true};
    }
    fields(input, ['action', 'rootRef', 'expectedRevision', 'requestId']);
    const {action, rootRef, expectedRevision, requestId} = input;
    if (action !== 'start' || !opaque(rootRef) || !opaque(requestId) || !isRevision(expectedRevision)) throw badInput();
    if (expectedRevision !== currentRevision()) throw revisionError();
    const source = getRoot(rootRef);
    if (!source) throw badInput();
    const owned = requests.get(owner) || new Map();
    if (owned.has(requestId) || [...requests.values()].reduce((total, entries) => total + entries.size, 0) >= 8 ||
        [...owned.values()].some(entry => !entry.token)) throw busy();
    const controller = new AbortController(), {signal} = controller;
    const entry = {owner, requestId, controller, expires: Infinity, revision: expectedRevision};
    owned.set(requestId, entry);
    requests.set(owner, owned);
    try {
      const selected = await chooseRoot(owner);
      if (!selected || signal.aborted) return {cancelled: true};
      if (!allowed()) throw busy();
      if (expectedRevision !== currentRevision()) throw revisionError();
      entry.target = path.resolve(selected);
      if (entry.target === source.path) throw conflictError();
      const result = await scan(entry.target, {signal, maxEntries, budget: {bytes: 0}, source});
      signal.throwIfAborted();
      if (!allowed()) throw busy();
      if (expectedRevision !== currentRevision()) throw revisionError();
      entry.candidates = relocationCandidates(source.path, entry.target, source.tracks, result.tracks, result.offline || new Set());
      entry.scanned = result.tracks;
      entry.root = source.path;
      entry.sourceTrackIds = source.tracks.map(row => row.id);
      entry.recheck = result.recheck;
      entry.unresolved = source.tracks.length;
      const matchedSourceIds = new Set(entry.candidates.map(({item}) => item.trackId));
      entry.unmatchedSourceCount = Math.max(0, entry.unresolved - matchedSourceIds.size);
      entry.token = randomUUID();
      entry.expires = now() + ttl;
      tokens.set(entry.token, entry);
      return page(entry, {});
    } catch (error) {
      if (signal.aborted) return {cancelled: true};
      if (['ERR_RELOCATE_SCOPE', 'ERR_RELOCATE_CONFLICT', 'ERR_RELOCATE_BUSY', 'ERR_STILL_REVISION'].includes(error.code)) throw error;
      throw proofError();
    } finally { if (!entry.token) revoke(entry); }
  }
  function submit(input, owner) {
    if (!allowed() || !owner) throw busy();
    prune();
    const {token, expectedRevision, choices} = fields(input, ['token', 'expectedRevision', 'choices']);
    if (!isRevision(expectedRevision) || !Array.isArray(choices) || !choices.length || choices.length > maxEntries) throw badInput();
    const entry = ownedToken(token, owner);
    if (expectedRevision !== entry.revision) throw revisionError();
    const seen = new Set(), candidates = new Map(entry.candidates.map(row => [row.item.candidateId, row]));
    const selected = choices.map(choice => {
      const {candidateId, confirmUnproven} = fields(choice, ['candidateId'], ['confirmUnproven']);
      if (!opaque(candidateId) || (confirmUnproven !== undefined && typeof confirmUnproven !== 'boolean') || seen.has(candidateId)) throw badInput();
      seen.add(candidateId);
      const candidate = candidates.get(candidateId);
      if (!candidate || (candidate.item.proofLevel === 'manual' && confirmUnproven !== true)) throw proofError();
      return candidate;
    });
    revoke(entry);
    return Promise.resolve(apply(entry, selected, allowed)).catch(error => {
      if (['ERR_RELOCATE_SCOPE', 'ERR_RELOCATE_CONFLICT', 'ERR_RELOCATE_BUSY', 'ERR_RELOCATE_PROOF', 'ERR_STILL_REVISION'].includes(error.code)) throw error;
      throw proofError();
    });
  }
  return {preview, submit, cancelAll};
}

module.exports = {createContentReader, createLibraryRelocate, conflictError, label, proofError, rangeKey, sameProvenSelection, scopeError};
