'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const pretty = data => JSON.stringify(data, null, 2) + '\n';

function checkedPath(file) {
  const full = path.resolve(file);
  assert.equal(path.relative(full, fs.realpathSync.native(full)), '', 'Redirected release path: ' + full);
  assert(!fs.lstatSync(full).isSymbolicLink(), 'Unexpected link: ' + full);
  return full;
}

function record(file) {
  const stat = fs.lstatSync(checkedPath(file));
  assert(stat.isFile() && stat.nlink === 1, 'Expected regular, unlinked file: ' + file);
  assert(stat.size <= 384 * 1024 ** 2, 'Oversize release file: ' + file);
  return {bytes: stat.size, sha256: sha256(fs.readFileSync(file))};
}

function verifyFile(file, expected) {
  assert.deepEqual(record(file), {bytes: expected.bytes ?? expected.size, sha256: expected.sha256}, file);
}

function list(dir) {
  const result = [];
  for (const entry of fs.readdirSync(checkedPath(dir), {withFileTypes: true, recursive: true})) {
    assert(entry.isFile() || entry.isDirectory(), 'Unexpected link or special file: ' + entry.name);
    if (entry.isFile()) result.push(path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  }
  return result.sort();
}

function validateName(name) {
  assert(name.split('/').every(s => /^[a-zA-Z0-9_@-][a-zA-Z0-9_.@ -]*$/.test(s) &&
    !/[. ]$/.test(s) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)), 'Unsafe payload path: ' + name);
}

function checkoutCommit() {
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', windowsHide: true}).trim();
  const commit = git('rev-parse', 'HEAD');
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(git('status', '--porcelain=v1', '-uall'), '', 'Build requires a clean checkout');
  if (process.env.GITHUB_ACTIONS) assert.equal(commit, process.env.GITHUB_SHA, 'Checkout changed');
  return commit;
}

module.exports = {root, sha256, pretty, checkedPath, record, verifyFile, list, validateName, checkoutCommit};
