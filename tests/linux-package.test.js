'use strict';

const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function assertPackagedMainLoads(platform = process.platform) {
  const recipe = readFileSync(path.join(__dirname, '../scripts/package-gstreamer-linux.py'), 'utf8');
  const match = /^LINUX_EXCLUDED_MAIN_FILES\s*=\s*frozenset\(\{([\s\S]*?)\}\)/m.exec(recipe);
  assert.ok(match, 'Missing LINUX_EXCLUDED_MAIN_FILES in Linux packaging recipe');
  const excluded = JSON.parse('[' + match[1].trim().replace(/,$/, '') + ']');
  const entry = path.join(__dirname, '../src/main/main.js');
  const child = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const Module = require('node:module');
    const path = require('node:path');
    const entry = require.resolve(process.argv[1]);
    Object.defineProperty(process, 'platform', {value: process.argv[3]});
    const excluded = new Set(JSON.parse(process.argv[2]).map(name => path.join(path.dirname(entry), name)));
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function(...args) {
      const filename = resolve.apply(this, args);
      if (excluded.has(filename)) throw Object.assign(
        new Error('Module excluded from the Linux package: ' + filename), {code: 'MODULE_NOT_FOUND'});
      return filename;
    };
    const load = Module.prototype.require;
    Module.prototype.require = function(request) {
      return request === 'electron' ? {} : load.call(this, request);
    };
    assert.equal(typeof require(entry).run, 'function');
  `, '--', entry, JSON.stringify(excluded), platform], {encoding: 'utf8', timeout: 15000});
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
}

test('Linux package keeps the modules needed to load main.js', () => assertPackagedMainLoads());

test('Linux package loads main.js with the simulated Linux branch', () => {
  // This only exercises module loading with a simulated platform, not a full Ubuntu runtime.
  assertPackagedMainLoads('linux');
});
