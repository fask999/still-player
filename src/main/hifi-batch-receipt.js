'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const RECEIPT_FILENAME = 'analysis-batch-receipt.json';
const RECEIPT_VERSION = 1;
const MAX_RECEIPT_TARGETS = 2000;
const MAX_RECEIPT_BYTES = 512 * 1024;
const VALID_GRANULARITIES = new Set(['tracks', 'editions']);
const VALID_STATUSES = new Set(['running', 'yielded', 'interrupted', 'completed', 'cancelled']);

function isSafeId(value, max = 256) {
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !/[\p{Cc}\p{Cf}\\/]/u.test(value);
}

function sanitizeReceipt(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== RECEIPT_VERSION) return null;
  if (!isSafeId(raw.jobId, 80)) return null;
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 0) return null;
  if (!VALID_GRANULARITIES.has(raw.granularity)) return null;
  if (!VALID_STATUSES.has(raw.status)) return null;
  if (!Array.isArray(raw.targets) || raw.targets.length > MAX_RECEIPT_TARGETS) return null;
  const targets = [];
  for (const item of raw.targets) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    if (!isSafeId(item.trackId, 256)) return null;
    const entry = {trackId: item.trackId};
    if (item.assetId !== undefined && item.assetId !== null) {
      if (!isSafeId(item.assetId, 128)) return null;
      entry.assetId = item.assetId;
    }
    if (item.editionKey !== undefined && item.editionKey !== null) {
      if (!isSafeId(item.editionKey, 256)) return null;
      entry.editionKey = item.editionKey;
    }
    if (item.subsong !== undefined && item.subsong !== null) {
      if (!Number.isSafeInteger(item.subsong) || item.subsong < 0) return null;
      entry.subsong = item.subsong;
    }
    targets.push(Object.freeze(entry));
  }
  return Object.freeze({
    version: RECEIPT_VERSION,
    jobId: raw.jobId,
    revision: raw.revision,
    granularity: raw.granularity,
    status: raw.status,
    createdAt: Number.isSafeInteger(raw.createdAt) && raw.createdAt >= 0 ? raw.createdAt : 0,
    updatedAt: Number.isSafeInteger(raw.updatedAt) && raw.updatedAt >= 0 ? raw.updatedAt : 0,
    targets: Object.freeze(targets)
  });
}

function createHifiBatchReceiptStore({dataDir, persist = true} = {}) {
  const enabled = Boolean(persist && typeof dataDir === 'string' && path.isAbsolute(dataDir) && !/[\0\r\n]/u.test(dataDir));
  const filePath = enabled ? path.join(path.resolve(dataDir), RECEIPT_FILENAME) : null;
  let queue = Promise.resolve();
  let corrupt = false;

  function loadSync() {
    if (!enabled || !filePath) return {status: 'none', receipt: null};
    let fd = null;
    try {
      const lstat = fs.lstatSync(filePath);
      if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size > MAX_RECEIPT_BYTES) {
        corrupt = true;
        return {status: 'corrupt', receipt: null};
      }
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      fd = fs.openSync(filePath, flags);
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.size > MAX_RECEIPT_BYTES || (lstat.ino && fstat.ino && fstat.ino !== lstat.ino)) {
        corrupt = true;
        return {status: 'corrupt', receipt: null};
      }
      const buf = Buffer.allocUnsafe(fstat.size);
      let read = 0;
      while (read < fstat.size) {
        const n = fs.readSync(fd, buf, read, fstat.size - read, read);
        if (n <= 0) break;
        read += n;
      }
      const raw = JSON.parse(buf.subarray(0, read).toString('utf8'));
      const receipt = sanitizeReceipt(raw);
      if (!receipt) {
        corrupt = true;
        return {status: 'corrupt', receipt: null};
      }
      if (receipt.status === 'completed' || receipt.status === 'cancelled' || receipt.targets.length === 0) {
        return {status: 'none', receipt: null};
      }
      // On startup, any unfinished receipt is exposed as interrupted — NEVER auto-resumed.
      const interrupted = Object.freeze({...receipt, status: 'interrupted'});
      return {status: 'ok', receipt: interrupted};
    } catch (error) {
      if (error?.code === 'ENOENT') return {status: 'none', receipt: null};
      corrupt = true;
      return {status: 'corrupt', receipt: null};
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  function save(payload) {
    if (!enabled || !filePath || corrupt) return Promise.resolve(false);
    const clean = sanitizeReceipt(payload);
    if (!clean) return Promise.resolve(false);
    const serialized = `${JSON.stringify(clean, null, 2)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RECEIPT_BYTES) return Promise.resolve(false);
    const task = queue.then(async () => {
      const dir = path.dirname(filePath);
      await fsp.mkdir(dir, {recursive: true});
      const dirStat = await fsp.lstat(dir).catch(() => null);
      if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
      try {
        const existing = await fsp.lstat(filePath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          corrupt = true;
          return false;
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') return false;
      }
      const tmp = path.join(dir, `${RECEIPT_FILENAME}.tmp-${randomUUID()}`);
      try {
        await fsp.writeFile(tmp, serialized, {encoding: 'utf8', mode: 0o600});
        const recheck = await fsp.lstat(filePath).catch(e => (e?.code === 'ENOENT' ? null : 'err'));
        if (recheck === 'err' || (recheck && (recheck.isSymbolicLink() || !recheck.isFile()))) {
          await fsp.rm(tmp, {force: true}).catch(() => {});
          return false;
        }
        await fsp.rename(tmp, filePath);
        return true;
      } catch {
        await fsp.rm(tmp, {force: true}).catch(() => {});
        return false;
      }
    });
    queue = task.catch(() => {});
    return task;
  }

  function clear() {
    if (!enabled || !filePath || corrupt) return Promise.resolve(false);
    const task = queue.then(async () => {
      try {
        const st = await fsp.lstat(filePath);
        if (st.isSymbolicLink() || !st.isFile()) return false;
        await fsp.unlink(filePath);
        return true;
      } catch {
        return false;
      }
    });
    queue = task.catch(() => {});
    return task;
  }

  return {
    enabled,
    filePath,
    isCorrupt: () => corrupt,
    loadSync,
    save,
    clear,
    drain: () => queue
  };
}

module.exports = {
  RECEIPT_FILENAME,
  RECEIPT_VERSION,
  MAX_RECEIPT_TARGETS,
  MAX_RECEIPT_BYTES,
  sanitizeReceipt,
  createHifiBatchReceiptStore
};
