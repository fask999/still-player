'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const BACKUP_NAME = /^library-(?:corrupt|reset|v2-backup)-\d{8}T\d{9}Z-[a-f0-9-]{36}\.json$/;

function samePath(left, right) {
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(left) === normalize(right);
}

function unsafe(message) {
  const error = new Error(message);
  error.code = 'ERR_LIBRARY_UNSAFE_PATH';
  return error;
}

function exactInteger(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw unsafe('An exact library file identity is unavailable.');
}

function sameFile(left, right) {
  return exactInteger(left.dev) === exactInteger(right.dev) && exactInteger(left.ino) === exactInteger(right.ino);
}

function singleLink(stat) { return stat.nlink === 1n || stat.nlink === 1; }

function sameMtime(left, right) {
  if (left.mtimeNs !== undefined && right.mtimeNs !== undefined) return exactInteger(left.mtimeNs) === exactInteger(right.mtimeNs);
  return left.mtimeMs === right.mtimeMs;
}

function createLibraryStorage({ dataDir, fileSystem = fs, backupLimit = 5, filename = 'library.json', maxBytes = Infinity }) {
  if (!Number.isSafeInteger(backupLimit) || backupLimit < 1 || backupLimit > 100) throw new TypeError('The library backup limit must be an integer from 1 to 100.');
  const root = path.resolve(dataDir);
  const databasePath = path.join(root, filename);
  const allowDatabaseHardlinks = filename === 'library.json';
  const coversDir = path.join(root, 'covers');
  const io = fileSystem;
  let expectedBytes;
  let expectedIdentity;

  function inside(target) {
    const relative = path.relative(root, path.resolve(target));
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw unsafe('The library file must stay inside its data directory.');
    return path.resolve(target);
  }

  async function statOrNull(target) {
    try { return await io.lstat(target, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  async function assertDirectories(directory = root, { create = false } = {}) {
    const absolute = path.resolve(directory);
    if (absolute !== root) inside(absolute);
    const parsed = path.parse(absolute);
    let current = parsed.root;
    const segments = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
    for (const segment of segments) {
      current = path.join(current, segment);
      let stat = await statOrNull(current);
      if (!stat && create) {
        try { await io.mkdir(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        stat = await statOrNull(current);
      }
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe(`The library directory is missing or is a link: ${current}`);
    }
    if (!samePath(await io.realpath(absolute), absolute)) throw unsafe('The library directory resolves through a link.');
  }

  function assertRegular(stat, target, { allowHardlinks = false } = {}) {
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || (!allowHardlinks && !singleLink(stat))) throw unsafe(`The library file is not a safe regular file: ${target}`);
  }

  async function readRegular(target, { missing = false, withIdentity = false } = {}) {
    target = inside(target);
    // Seed commits deliberately hard-link the database. Reading and replacing its
    // name atomically never writes any linked inode; images and backups stay stricter.
    const checks = { allowHardlinks: allowDatabaseHardlinks && target === databasePath };
    await assertDirectories(path.dirname(target));
    const before = await statOrNull(target);
    if (!before && missing) return null;
    assertRegular(before, target, checks);
    let handle;
    try {
      handle = await io.open(target, 'r');
      const opened = await handle.stat({ bigint: true });
      assertRegular(opened, target, checks);
      if (!sameFile(before, opened)) throw unsafe('The library file changed while being opened.');
      if (opened.size > maxBytes) throw unsafe('The stored data exceeds its byte limit.');
      let bytes;
      if (Number.isFinite(maxBytes)) {
        const buffer = Buffer.alloc(Number(opened.size) + 1);
        let length = 0;
        while (length < buffer.length) {
          const result = await handle.read(buffer, length, buffer.length - length, length);
          if (!result.bytesRead) break;
          length += result.bytesRead;
        }
        if (length !== Number(opened.size)) throw unsafe('The stored data changed size while being read.');
        bytes = buffer.subarray(0, length);
      } else bytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      assertRegular(after, target, checks);
      await assertDirectories(path.dirname(target));
      const named = await io.lstat(target, { bigint: true });
      assertRegular(named, target, checks);
      if (!sameFile(after, named) || exactInteger(after.size) !== exactInteger(named.size) || !sameMtime(after, named) || exactInteger(opened.size) !== exactInteger(after.size) || !sameMtime(opened, after)) throw unsafe('The library file changed while being read.');
      return withIdentity ? { bytes, stat: after } : bytes;
    } finally { if (handle) await handle.close(); }
  }

  async function writeAtomic(target, bytes, { replace = false, beforeReplace, check } = {}) {
    target = inside(target);
    await assertDirectories(path.dirname(target));
    const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let handle;
    let created = false;
    let createdStat;
    try {
      handle = await io.open(temporary, 'wx');
      created = true;
      createdStat = await handle.stat({ bigint: true });
      assertRegular(createdStat, temporary);
      // Validate precision before retaining an ownership witness. A DI filesystem
      // that ignores bigint options must fail closed for unsafe numeric IDs.
      sameFile(createdStat, createdStat);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      await assertDirectories(path.dirname(target));
      const tempStat = await io.lstat(temporary, { bigint: true });
      assertRegular(tempStat, temporary);
      if (!sameFile(tempStat, createdStat) || exactInteger(tempStat.size) !== BigInt(bytes.length)) throw unsafe('The temporary library file was replaced before commit.');
      const written = await readRegular(temporary, { withIdentity: true });
      if (!sameFile(written.stat, createdStat) || !written.bytes.equals(bytes)) throw unsafe('The temporary library bytes or identity changed before commit.');
      if (beforeReplace) await beforeReplace();
      const existing = await statOrNull(target);
      if (existing) assertRegular(existing, target, { allowHardlinks: allowDatabaseHardlinks && replace && target === databasePath });
      if (!replace && existing) throw unsafe('The library backup destination already exists.');
      if (replace) await assertDatabaseUnchanged();
      const finalTemporary = await io.lstat(temporary, { bigint: true });
      assertRegular(finalTemporary, temporary);
      if (!sameFile(finalTemporary, createdStat) || exactInteger(finalTemporary.size) !== BigInt(bytes.length) || !sameMtime(finalTemporary, written.stat)) throw unsafe('The temporary library file changed immediately before commit.');
      check?.();
      await io.rename(temporary, target);
      created = false;
      return tempStat;
    } finally {
      if (handle) await handle.close().catch(() => {});
      if (created) {
        const stat = await statOrNull(temporary).catch(() => null);
        // A substituted pathname is not ours to delete, even after rejecting it.
        if (stat && createdStat && stat.isFile() && !stat.isSymbolicLink() && singleLink(stat) && sameFile(stat, createdStat)) await io.unlink(temporary).catch(() => {});
      }
    }
  }

  async function readDatabase() {
    await assertDirectories(root, { create: true });
    const current = await readRegular(databasePath, { missing: true, withIdentity: true });
    expectedBytes = current?.bytes ?? null;
    expectedIdentity = current?.stat ?? null;
    return expectedBytes;
  }

  async function assertDatabaseUnchanged() {
    const current = await readRegular(databasePath, { missing: true, withIdentity: true });
    if (expectedBytes === undefined || (expectedBytes === null ? current !== null : !current || !current.bytes.equals(expectedBytes) || !sameFile(current.stat, expectedIdentity))) throw unsafe('The saved library changed outside this service; reload before writing.');
  }

  async function verifyReplacement({bytes, stat}, {durable = false} = {}) {
    if (durable) await syncDirectory();
    const saved = await readRegular(databasePath, {withIdentity: true});
    if (!sameFile(saved.stat, stat) || !saved.bytes.equals(bytes)) throw unsafe('The committed file failed verification.');
    expectedBytes = bytes;
    expectedIdentity = saved.stat;
  }

  async function syncDirectory() {
    if (process.platform === 'win32') return;
    await assertDirectories();
    const directory = await io.open(root, 'r');
    try { await directory.sync(); }
    catch (error) { if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error; }
    finally { await directory.close(); }
  }

  async function writeDatabase(value, {verify = false, beforeReplace, check} = {}) {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
    const committed = await writeAtomic(databasePath, bytes, {replace: true, beforeReplace, check});
    if (verify) {
      const replacement = {bytes, stat: committed};
      try {
        await verifyReplacement(replacement, {durable: true});
      } catch (cause) {
        throw Object.assign(new Error('The atomic replacement could not be confirmed.', {cause}), {replacement});
      }
    }
    expectedBytes = bytes;
    expectedIdentity = committed;
  }

  async function restoreReplacement(replacement, original) {
    await verifyReplacement(replacement);
    const stat = await writeAtomic(databasePath, original, {replace: true});
    await verifyReplacement({bytes: original, stat});
  }

  async function deleteDatabase() {
    await assertDatabaseUnchanged();
    if (expectedBytes === null) return;
    await io.unlink(databasePath);
    expectedBytes = null;
    expectedIdentity = null;
  }

  async function backup(bytes, reason) {
    const timestamp = new Date().toISOString().replace(/[-:.]/g, '');
    const target = path.join(root, `library-${reason}-${timestamp}-${crypto.randomUUID()}.json`);
    await writeAtomic(target, bytes);
    await verifyBackup(target, bytes);
    return target;
  }

  async function verifyBackup(target, bytes) {
    if (path.dirname(path.resolve(target)) !== root || !BACKUP_NAME.test(path.basename(target))) throw unsafe('The recovery backup must be a managed file inside the library directory.');
    const saved = await readRegular(target);
    if (!saved.equals(bytes)) throw unsafe('The recovery backup does not contain the complete original library bytes.');
  }

  async function pruneBackups(keepPath, bytes) {
    await assertDirectories();
    await verifyBackup(keepPath, bytes);
    const entries = await io.readdir(root, { withFileTypes: true });
    const backups = [];
    for (const entry of entries) {
      if (!BACKUP_NAME.test(entry.name) || entry.name.startsWith('library-v2-backup-') || !entry.isFile() || entry.isSymbolicLink()) continue;
      const target = path.join(root, entry.name);
      const stat = await io.lstat(target, { bigint: true });
      if (stat.isFile() && !stat.isSymbolicLink() && singleLink(stat)) backups.push({ target, stat });
    }
    backups.sort((a, b) => (a.stat.mtimeNs > b.stat.mtimeNs ? -1 : a.stat.mtimeNs < b.stat.mtimeNs ? 1 : b.target.localeCompare(a.target)));
    const keep = new Set([keepPath, ...backups.filter(item => item.target !== keepPath).slice(0, backupLimit - 1).map(item => item.target)]);
    for (const item of backups) {
      if (keep.has(item.target)) continue;
      await assertDirectories();
      await verifyBackup(keepPath, bytes);
      const stat = await io.lstat(item.target, { bigint: true });
      if (stat.isFile() && !stat.isSymbolicLink() && singleLink(stat)) {
        if (!sameFile(stat, item.stat)) throw unsafe('An old library backup changed identity before retention cleanup.');
        await io.unlink(item.target);
      }
    }
  }

  return { root, databasePath, coversDir, inside, assertDirectories, assertRegular, readRegular, statOrNull, writeAtomic, readDatabase, writeDatabase, assertDatabaseUnchanged, verifyReplacement, restoreReplacement, deleteDatabase, backup, verifyBackup, pruneBackups };
}

function restoreImportSources(value = {}, playlists, canonicalPath) {
  const sources = new Map(), ids = new Set();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unsafe('Invalid folder import sources.');
  const imports = new Set(playlists.filter(row => row._importedTrackIds).map(row => row.id));
  for (const [folder, id] of Object.entries(value)) {
    if (!path.isAbsolute(folder) || folder.includes('\0') || canonicalPath(folder) !== folder ||
        typeof id !== 'string' || !/^playlist_import_[a-f0-9]{64}$/u.test(id) || !imports.has(id) || ids.has(id)) throw unsafe('Invalid folder import source.');
    sources.set(folder, id);
    ids.add(id);
  }
  return sources;
}

module.exports = { createLibraryStorage, BACKUP_NAME, restoreImportSources };
