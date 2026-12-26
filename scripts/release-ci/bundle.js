'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {root, sha256, pretty, record, list, verifyFile} = require('./files');
const {version} = require('../../package.json');
const source = require('../../installer/gstreamer-source.json');
const tools = require('../../installer/release-tools.json');

const names = {
  installer: `STILL-${version}-Setup-x64.exe`, source: source.archiveName, sums: `SHA256SUMS-${version}.txt`
};
const metadata = 'RELEASE-INFO.json';
const buildInfo = 'BUILD-INFO.json';
const publicNames = Object.values(names);

function sourceSnapshot() {
  const files = require('../../installer/public-files.json').files.map(row => row.path);
  files.push('package.json', 'package-lock.json', 'public-release.json');
  return Object.fromEntries(files.sort().map(file => [file, record(path.join(root, file))]));
}

function checksums(assets) {
  return [names.installer, names.source].map(name => assets[name].sha256 + '  ' + name + '\n').join('');
}

function closeBundle(dir, identity, installBuildId) {
  const assets = {};
  for (const file of [names.installer, names.source]) assets[file] = record(path.join(dir, file));
  fs.writeFileSync(path.join(dir, names.sums), checksums(assets), {flag: 'wx'});
  assets[names.sums] = record(path.join(dir, names.sums));
  const bundle = {schema: 1, version, ...identity, installBuildId, assets, build: record(path.join(dir, buildInfo))};
  fs.writeFileSync(path.join(dir, metadata), pretty(bundle), {flag: 'wx'});
  return sha256(pretty(bundle));
}

function verifyBundle(dir, identity, expectedDigest) {
  assert.deepEqual(list(dir), [...publicNames, buildInfo, metadata].sort(), 'Unexpected release assets');
  assert.match(expectedDigest, /^[a-f0-9]{64}$/);
  const metaFile = path.join(dir, metadata);
  assert.equal(record(metaFile).sha256, expectedDigest, 'Release metadata changed');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  assert.equal(meta.schema, 1);
  assert.equal(meta.version, version);
  for (const [k, v] of Object.entries(identity)) assert.equal(meta[k], v, 'Release identity mismatch: ' + k);
  assert.match(meta.installBuildId, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(meta.assets).sort(), [...publicNames].sort());
  for (const file of publicNames) verifyFile(path.join(dir, file), meta.assets[file]);
  assert.equal(fs.readFileSync(path.join(dir, names.sums), 'utf8'), checksums(meta.assets));
  const file = path.join(dir, buildInfo);
  verifyFile(file, meta.build);
  const info = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(info.gitCommit, identity.commit);
  assert.equal(info.gitDirty, false);
  assert.equal(info.version, version);
  assert.equal(info.publicDistribution, true);
  assert.equal(info.sourceSnapshotSha256, sha256(pretty(sourceSnapshot())));
  assert.equal(info.gstreamer.sourceArchive.sha256, meta.assets[names.source].sha256);
  assert.equal(info.gstreamer.sourceArchive.size, meta.assets[names.source].bytes);
  assert.equal(info.gstreamer.sourceArchive.name, names.source);
  return meta;
}

function identityFor(commit, env = process.env) {
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.match(names.source, /^STILL-GStreamer-[\d.]+-Windows-x64-Source\.tar$/);
  const run = env.GITHUB_ACTIONS === 'true';
  if (run) {
    assert.equal(env.GITHUB_REPOSITORY, tools.repository);
    assert.equal(env.GITHUB_SHA, commit);
    for (const field of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) assert.match(env[field], /^[1-9]\d*$/);
  }
  return {commit, runId: run ? env.GITHUB_RUN_ID : 'local', attempt: run ? env.GITHUB_RUN_ATTEMPT : 'local'};
}

module.exports = {names, publicNames, version, identityFor, sourceSnapshot, closeBundle, verifyBundle};
