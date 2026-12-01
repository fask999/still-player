'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const {Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {sha256, safeRelative, assertNoLinks, regularBytes, walkFiles, fileRecordAt} = require('./package-public');
const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function exact(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) throw new Error(`Invalid closed ${label}`);
}
function integer(value, label) {
  const number = typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Invalid ${label}`);
  return number;
}
function fileRecord(bytes) {return {bytes: bytes.length, sha256: sha256(bytes)};}
const CANDIDATE_ZIP_LIMIT = 768 * 1024 ** 2;
function zipPlan(read, length, {prefix = '', expectedFiles, maxTotalBytes = 768 * 1024 ** 2, maxFileBytes = 384 * 1024 ** 2} = {}) {
  const tailLength = Math.min(length, 65557), tail = read(length - tailLength, tailLength);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {end = i; break;}
  }
  if (end < 0 || tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6) || tail.readUInt16LE(end + 8) !== tail.readUInt16LE(end + 10)) throw new Error('Unsupported ZIP end/disk record');
  const count = tail.readUInt16LE(end + 10), offset = tail.readUInt32LE(end + 16), centralBytes = tail.readUInt32LE(end + 12);
  if (!count || count > 6000 || centralBytes > 8 * 1024 ** 2 || offset + centralBytes !== length - tailLength + end) throw new Error('ZIP64 or invalid ZIP directory is not permitted');
  const central = read(offset, centralBytes), entries = new Map(), tree = new Map(), ranges = [];
  let cursor = 0, total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor > central.length - 46 || central.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Invalid ZIP central entry');
    const block = central.subarray(cursor), flags = block.readUInt16LE(8), method = block.readUInt16LE(10), crc = block.readUInt32LE(16), compressed = block.readUInt32LE(20), size = block.readUInt32LE(24);
    const nameLength = block.readUInt16LE(28), extra = block.readUInt16LE(30), comment = block.readUInt16LE(32), disk = block.readUInt16LE(34), attrs = block.readUInt32LE(38), local = block.readUInt32LE(42);
    const next = cursor + 46 + nameLength + extra + comment;
    if (next > central.length || flags & ~0x80e || ![0, 8].includes(method) || (method === 0 && (compressed !== size || flags & 6)) || disk || size > maxFileBytes || compressed > CANDIDATE_ZIP_LIMIT || local > offset - 30) throw new Error('Unsupported or oversized ZIP entry');
    const mode = attrs >>> 16 & 0xf000;
    if (![0, 0x4000, 0x8000].includes(mode) || attrs & 0x400) throw new Error('ZIP links, reparse points or special files are forbidden');
    const rawName = block.subarray(46, 46 + nameLength), name = rawName.toString('utf8'), directory = name.endsWith('/');
    if (!Buffer.from(name, 'utf8').equals(rawName) || !name.startsWith(prefix) || (mode !== 0 && directory !== (mode === 0x4000))) throw new Error('ZIP filename encoding, type or root differs');
    const relative = name.slice(prefix.length).replace(/\/$/, '');
    if (relative || !directory || name !== prefix) safeRelative(relative);
    const folded = relative.toLowerCase();
    if (tree.has(folded)) throw new Error('Duplicate/case-colliding ZIP path');
    tree.set(folded, {relative, directory});
    const localHeader = read(local, 30);
    if (localHeader.readUInt32LE(0) !== 0x04034b50 || localHeader.readUInt16LE(6) !== flags || localHeader.readUInt16LE(8) !== method) throw new Error('Invalid ZIP local header');
    const localName = localHeader.readUInt16LE(26), start = local + 30 + localName + localHeader.readUInt16LE(28), finish = start + compressed;
    if (finish > offset || localName !== nameLength || !read(local + 30, localName).equals(rawName)) throw new Error('ZIP local namespace or extent differs');
    const matches = (block, position) => block.readUInt32LE(position) === crc && block.readUInt32LE(position + 4) === compressed && block.readUInt32LE(position + 8) === size;
    let rangeEnd = finish;
    if (flags & 8) {
      if (offset - finish < 12) throw new Error('ZIP data descriptor is missing');
      const descriptor = read(finish, Math.min(16, offset - finish));
      const signed = descriptor.length === 16 && descriptor.readUInt32LE(0) === 0x08074b50 && matches(descriptor, 4);
      if (!signed && !matches(descriptor, 0)) throw new Error('ZIP data descriptor differs');
      rangeEnd += signed ? 16 : 12;
      if (!matches(localHeader, 14) && localHeader.subarray(14, 26).some(byte => byte !== 0)) throw new Error('ZIP local descriptor fields disagree');
    } else if (!matches(localHeader, 14)) throw new Error('ZIP local size/CRC differs');
    ranges.push([local, rangeEnd]);
    cursor = next;
    if (directory) {if (size || compressed || crc) throw new Error('Directory ZIP entry carries data'); continue;}
    total += size;
    if (total > maxTotalBytes) throw new Error('ZIP expanded size exceeds bound');
    entries.set(relative, {start, compressed, size, crc, method});
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges.some((range, index) => index && range[0] < ranges[index - 1][1]) || cursor !== central.length) throw new Error('ZIP entries overlap or directory is incomplete');
  if (expectedFiles) assertNames([...entries.keys()], expectedFiles, 'ZIP file namespace');
  for (const {relative} of tree.values()) {
    if (!relative) continue;
    for (let parent = path.posix.dirname(relative); parent !== '.'; parent = path.posix.dirname(parent)) {
      const known = tree.get(parent.toLowerCase());
      if (known && (!known.directory || known.relative !== parent)) throw new Error('ZIP file/directory collision');
      if (!known) tree.set(parent.toLowerCase(), {relative: parent, directory: true});
    }
  }
  return {entries, total};
}
function safeZipEntries(bytes, options) {
  const {entries} = zipPlan((offset, length) => bytes.subarray(offset, offset + length), bytes.length, options);
  return new Map([...entries].map(([name, item]) => {
    const data = bytes.subarray(item.start, item.start + item.compressed);
    const decoded = item.method === 8 ? zlib.inflateRawSync(data, {maxOutputLength: Math.max(1, item.size), info: true}) : {buffer: Buffer.from(data)};
    if (decoded.buffer.length !== item.size || zlib.crc32(decoded.buffer) !== item.crc ||
        (decoded.engine && decoded.engine.bytesWritten !== item.compressed)) throw new Error('ZIP entry CRC/length differs');
    return [name, decoded.buffer];
  }));
}
async function extractZip(archive, destination) {
  const input = assertNoLinks(archive), fd = fs.openSync(input, 'r');
  try {
    const before = fs.fstatSync(fd, {bigint: true});
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(CANDIDATE_ZIP_LIMIT)) throw new Error('Invalid compressed candidate ZIP size');
    const {entries, total} = zipPlan((offset, length) => {
      const bytes = Buffer.allocUnsafe(length);
      if (fs.readSync(fd, bytes, 0, length, offset) !== length) throw new Error('Truncated ZIP read');
      return bytes;
    }, Number(before.size));
    const root = assertNoLinks(destination, {allowMissing: true});
    if (fs.existsSync(root)) throw new Error('Extraction target already exists');
    const parent = path.dirname(root);
    fs.mkdirSync(parent, {recursive: true}); assertNoLinks(parent);
    const space = fs.statfsSync(parent, {bigint: true});
    if (space.bavail * space.bsize < BigInt(total) + 32n * 1024n ** 2n) throw new Error('Insufficient free space for bounded candidate extraction');
    fs.mkdirSync(root);
    for (const [name, item] of entries) {
      const output = assertNoLinks(path.join(root, name), {allowMissing: true});
      fs.mkdirSync(path.dirname(output), {recursive: true}); assertNoLinks(path.dirname(output));
      if (item.compressed === 0) {
        if (item.size || item.crc || item.method) throw new Error('Invalid empty ZIP member');
        fs.writeFileSync(output, Buffer.alloc(0), {flag: 'wx'});
        continue;
      }
      let bytes = 0, crc = 0;
      const check = new Transform({transform(chunk, encoding, callback) {
        bytes += chunk.length; crc = zlib.crc32(chunk, crc);
        callback(bytes > item.size ? new Error('ZIP member expanded past its declared size') : null, chunk);
      }});
      const inflate = item.method === 8 ? zlib.createInflateRaw() : null;
      const source = fs.createReadStream(input, {fd, autoClose: false, start: item.start, end: item.start + item.compressed - 1});
      await pipeline(source, ...(inflate ? [inflate] : []), check, fs.createWriteStream(output, {flags: 'wx'}));
      if (bytes !== item.size || crc !== item.crc || (inflate && inflate.bytesWritten !== item.compressed)) throw new Error('ZIP entry CRC/length differs');
    }
    const states = [fs.fstatSync(fd, {bigint: true}), fs.lstatSync(assertNoLinks(input), {bigint: true})];
    if (!states.every(stat => stat.isFile() && stat.nlink === 1n && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => before[key] === stat[key]))) throw new Error('Candidate ZIP changed during extraction');
    assertNames(walkFiles(root), [...entries.keys()], 'extracted namespace');
  } finally {fs.closeSync(fd);}
}
function assertNames(actual, expected, label) {
  if (new Set(expected.map(name => name.toLowerCase())).size !== expected.length || JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) throw new Error(`Unexpected ${label}`);
}
function writeEntries(entries, destination) {
  const root = assertNoLinks(destination, {allowMissing: true});
  if (fs.existsSync(root)) throw new Error('Extraction target already exists');
  fs.mkdirSync(path.dirname(root), {recursive: true}); assertNoLinks(path.dirname(root)); fs.mkdirSync(root);
  for (const [relative, bytes] of entries) {
    safeRelative(relative); const target = assertNoLinks(path.join(root, relative), {allowMissing: true});
    fs.mkdirSync(path.dirname(target), {recursive: true}); assertNoLinks(path.dirname(target)); fs.writeFileSync(target, bytes, {flag: 'wx'});
    if (!regularBytes(root, relative).equals(bytes)) throw new Error('Extracted file differs');
  }
  assertNames(walkFiles(root), [...entries.keys()], 'extracted namespace');
  return root;
}
function readTree(root) {return Object.fromEntries(walkFiles(root).map(relative => [relative, fileRecordAt(root, relative)]));}
function writeJsonNew(filename, value) {assertNoLinks(filename, {allowMissing: true}); fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`, {flag: 'wx'});}
module.exports = {HASH, COMMIT, VERSION, exact, integer, fileRecord, CANDIDATE_ZIP_LIMIT, safeZipEntries, extractZip, assertNames, writeEntries, readTree, writeJsonNew};
