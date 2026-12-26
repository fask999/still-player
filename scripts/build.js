'use strict';

const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {Script} = require('node:vm');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const manifest = require('../installer/public-files.json');
const {stillInputs} = require('../installer/gstreamer-source.json');
const {assets} = require('../src/main/runtime-assets.json');
const root = path.resolve(__dirname, '..');
const files = new Set(manifest.files.map(row => row.path));

function sourceFile(file) {
  const full = path.resolve(root, file);
  assert.equal(path.relative(root, fs.realpathSync(full)).split(path.sep).join('/'), file, 'Invalid file path: ' + file);
  assert.ok(!file.startsWith('../') && fs.lstatSync(full).isFile(), 'Not a regular source file: ' + file);
  return full;
}

function included(file) {
  assert.ok(files.has(file), 'Missing from public file list: ' + file);
  return sourceFile(file);
}

function verify(file, expected) {
  const bytes = fs.readFileSync(included(file));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, 'Artifact mismatch: ' + file);
  return bytes;
}

assert.equal(pkg.version, lock.version);
assert.equal(pkg.version, lock.packages[''].version);
assert.equal(manifest.schemaVersion, 1);
assert.equal(files.size, manifest.files.length, 'Duplicate public files');
const nativeInputs = new Set(stillInputs.map(item => item.path));
assert.equal(nativeInputs.size, stillInputs.length, 'Duplicate GStreamer source input');
for (const name of fs.readdirSync(path.join(root, 'native/gstreamer'))) {
  if (/\.(?:c|cpp|h|manifest)$/.test(name)) assert.ok(nativeInputs.has('native/gstreamer/' + name), 'Unlisted native source: ' + name);
}
for (const item of stillInputs) {
  const bytes = fs.readFileSync(sourceFile(item.path));
  assert.equal(bytes.length, item.size, 'Native input size mismatch: ' + item.path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256, 'Native input mismatch: ' + item.path);
}
for (const file of files) included(file);
for (const item of fs.readdirSync(path.join(root, 'src'), {recursive: true, withFileTypes: true})) {
  if (!item.isFile()) continue;
  const file = path.relative(root, path.join(item.parentPath, item.name)).split(path.sep).join('/');
  const full = included(file);
  if (!file.endsWith('.js')) continue;
  const source = fs.readFileSync(full, 'utf8');
  new Script(source, {filename: file});
  if (file.startsWith('src/main/')) {
    for (const [, name] of source.matchAll(/\brequire\(['"](\.\.?\/[^'"]+)['"]\)/g)) {
      const dependency = require.resolve(path.resolve(path.dirname(full), name));
      if (dependency !== path.join(root, 'package.json')) included(path.relative(root, dependency).split(path.sep).join('/'));
    }
  }
}
included(pkg.main);
included('src/main/preload.js');
const html = fs.readFileSync(included('src/renderer/index.html'), 'utf8');
for (const [, asset] of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) included('src/renderer/' + asset);
for (const name of ['backendOutputPolicy', 'desktopMediaManifest', 'cueReadLeaseManifest']) {
  const {relativePath, sha256} = assets[name];
  const data = JSON.parse(verify(relativePath, sha256));
  if (name === 'backendOutputPolicy') continue;
  for (const entry of data.files) {
    const file = path.posix.join(path.posix.dirname(relativePath), entry.path);
    assert.equal(verify(file, entry.sha256).length, entry.bytes, file);
  }
}
console.log('STILL ' + pkg.version + ': checked source, renderer references and ' + files.size + ' public files.');
