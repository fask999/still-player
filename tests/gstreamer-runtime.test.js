'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {appDataDirectory, gstreamerRuntime} = require('../src/main/gstreamer-runtime');

const app = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(file, 'utf8');

test('Windows entry locates the sibling private runtime and keeps the plugin registry in the data directory', () => {
  const appRoot = path.join(app, 'fixture', 'resources', 'app');
  const publicDataDir = path.join(app, 'fixture', 'data');
  const env = {Path: 'ambient-path', STILL_DATA_DIR: 'dev-override'};
  const dataDir = appDataDirectory({publicDataDir, runtimeRoot: appRoot, env, platform: 'win32'});
  assert.equal(dataDir, publicDataDir);
  const runtime = gstreamerRuntime({appRoot, dataDir, env, platform: 'win32', arch: 'x64'});
  const root = path.join(appRoot, '..', 'gstreamer', 'win32-x64');
  const plugins = path.join(root, 'lib', 'gstreamer-1.0');
  const scanner = path.join(root, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner.exe');
  assert.equal(runtime.runtimeRoot, root);
  assert.equal(runtime.executable, path.join(appRoot, 'native', 'gstreamer', 'bin', 'win32-x64', 'still-gstreamer.exe'));
  assert.equal(runtime.runtimeEnvironment.GST_REGISTRY, path.join(dataDir, 'gstreamer-win32-x64-registry.bin'));
  assert.equal(runtime.runtimeEnvironment.GST_PLUGIN_PATH, '');
  assert.equal(runtime.runtimeEnvironment.GST_PLUGIN_PATH_1_0, '');
  assert.equal(runtime.runtimeEnvironment.GST_PLUGIN_SYSTEM_PATH, plugins);
  assert.equal(runtime.runtimeEnvironment.GST_PLUGIN_SYSTEM_PATH_1_0, plugins);
  assert.equal(runtime.runtimeEnvironment.GST_PLUGIN_SCANNER, scanner);
  assert.equal(runtime.runtimeEnvironment.GST_PLUGIN_SCANNER_1_0, scanner);
  assert.equal(runtime.runtimeEnvironment.Path.split(';')[0], path.join(root, 'bin'));
});

test('the renderer entry resolves local scripts, styles and assets in playback bootstrap order', () => {
  const renderer = path.join(app, 'src', 'renderer');
  const html = read(path.join(renderer, 'index.html'));
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gu)].map(match => match[1]);
  const styles = [...html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/gu)].map(match => match[1]);
  assert.ok(scripts.includes('cover-pool.js'));
  assert.ok(scripts.includes('popover.js'));
  assert.equal(scripts.at(-1), 'bootstrap.js');
  for (const dependency of ['cover-pool.js', 'popover.js', 'glass.js', 'library-state.js']) {
    assert.ok(scripts.indexOf(dependency) >= 0 && scripts.indexOf(dependency) < scripts.indexOf('app.js'));
  }
  for (const file of [...scripts, ...styles]) {
    assert.match(file, /^[a-z][a-z0-9-]*\.(?:js|css)$/u);
    assert.ok(fs.statSync(path.join(renderer, file)).isFile(), file);
  }
  const assets = styles.flatMap(file => [...read(path.join(renderer, file)).matchAll(/url\(["']?(assets\/[a-z0-9.-]+)["']?\)/gu)]);
  assert.ok(assets.some(match => match[1] === 'assets/moonlit-lake-v1.webp'));
  for (const [, file] of assets) assert.ok(fs.statSync(path.join(renderer, file)).isFile(), file);
});
