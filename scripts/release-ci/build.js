'use strict';

// This CLI runs only in the read-only candidate job or a clean local checkout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {root, sha256, pretty, record, list, verifyFile, validateName, checkoutCommit, checkedPath} = require('./files');
const {names, version, identityFor, sourceSnapshot, closeBundle, verifyBundle} = require('./bundle');
const {compile} = require('./installer');
const gst = require('./gstreamer');
const runtime = require('../../installer/gstreamer-runtime.json');
const source = require('../../installer/gstreamer-source.json');
const tools = require('../../installer/release-tools.json');
const electron = require('../../installer/electron-files.json');
const dependencies = require('../../installer/dependency-files.json');

const app = 'resources/app/';
const gstreamer = 'resources/gstreamer/win32-x64/';
const helper = 'native/gstreamer/bin/win32-x64/still-gstreamer.exe';

function assemble(pkg, stage, identity, native) {
  fs.mkdirSync(pkg);
  const files = {}, seen = new Set();
  function add(name, src, expected) {
    validateName(name);
    assert(!seen.has(name.toLowerCase()), 'Duplicate package file: ' + name);
    seen.add(name.toLowerCase());
    const target = path.join(pkg, name);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    if (Buffer.isBuffer(src)) fs.writeFileSync(target, src, {flag: 'wx'});
    else {
      verifyFile(src, expected);
      fs.copyFileSync(src, target, fs.constants.COPYFILE_EXCL);
      verifyFile(target, expected);
    }
    files[name] = record(target);
  }

  const electronDir = path.join(stage, 'electron');
  assert.equal(electron.archiveSha256, tools.electron.sha256);
  assert.deepEqual(list(electronDir), electron.files.map(e => e.path).sort());
  for (const e of electron.files) {
    const file = path.join(electronDir, e.path);
    if (e.path === 'resources/default_app.asar') verifyFile(file, e);
    else add(e.path === 'electron.exe' ? 'Still.exe' : e.path, file, e);
  }
  for (const entry of runtime.files) add(gstreamer + entry.path, path.join(native.output, entry.path), entry);
  for (const e of source.derivedNotices) {
    const name = 'share/licenses/' + e.path;
    add(gstreamer + name, path.join(native.output, name), e);
  }
  const plugin = runtime.patchedPlugin.path;
  add(gstreamer + plugin, path.join(native.output, plugin), native.receipt.patchedPlugin);
  const index = path.join(native.output, runtime.sourceIndexPath);
  add(gstreamer + runtime.sourceIndexPath, index, record(index));
  add(app + helper, path.join(stage, 'build/still-gstreamer.exe'), native.receipt.helper);

  // Only the committed application and production dependency allowlists enter Setup.
  const sourceFiles = sourceSnapshot();
  for (const [name, expected] of Object.entries(sourceFiles)) add(app + name, path.join(root, name), expected);
  for (const entry of dependencies.files) {
    const file = path.join(root, entry.path);
    if (entry.path.endsWith('.test-d.ts')) verifyFile(file, entry);
    else add(app + entry.path, file, entry);
  }
  add('CHANGELOG.md', path.join(root, 'CHANGELOG.md'), record(path.join(root, 'CHANGELOG.md')));
  add('THIRD-PARTY-NOTICES.txt', Buffer.from(
    'See LICENSE, LICENSES.chromium.html, resources/gstreamer/win32-x64/share/licenses, resources/app/installer/NSIS-COPYING.txt and resources/app/docs/gstreamer-redistribution.md. Historical integrations listed below are not bundled.\n\n' +
    fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8')));
  add('START-HERE.txt', Buffer.from(`STILL ${version} | Windows x64 | Unsigned\r\nBack up your data before upgrading. The default directory is %LOCALAPPDATA%\\STILL.\r\nSee CHANGELOG.md and resources\\app\\docs\\gstreamer-playback.md.\r\n`));

  const info = {
    schemaVersion: 1, version, gitCommit: identity.commit, gitDirty: false, builtAt: new Date().toISOString(),
    platform: 'win32', arch: 'x64', publicDistribution: true, unsigned: true,
    electron: {version: electron.version, archive: electron.archive},
    gstreamer: {version: source.version, spectrumHz: 20, bundledAudioBufferSplit: true,
      helper: native.receipt.helper, wasapi2: native.receipt.patchedPlugin, sourceArchive: native.release},
    sourceSnapshotSha256: sha256(pretty(sourceFiles)), sourceFiles, files
  };
  const data = pretty(info);
  fs.writeFileSync(path.join(pkg, 'BUILD-INFO.json'), data, {flag: 'wx'});
  fs.writeFileSync(path.join(pkg, 'BUILD-INFO.sha256'), sha256(data) + '  BUILD-INFO.json\n', {flag: 'wx'});
  return {...files, 'BUILD-INFO.json': record(path.join(pkg, 'BUILD-INFO.json')),
    'BUILD-INFO.sha256': record(path.join(pkg, 'BUILD-INFO.sha256'))};
}

function testNative(pkg, stage) {
  const rt = path.join(pkg, gstreamer);
  const env = {...process.env, STILL_HIFI_TEST_EXECUTABLE: path.join(pkg, app, helper),
    STILL_HIFI_TEST_RUNTIME: rt, STILL_GSTREAMER_ROOT: rt, GST_REGISTRY: path.join(stage, 'test-registry.bin')};
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  env[pathKey] = path.join(rt, 'bin') + path.delimiter + env[pathKey];
  env.GST_PLUGIN_SYSTEM_PATH = env.GST_PLUGIN_SYSTEM_PATH_1_0 = path.join(rt, 'lib/gstreamer-1.0');
  env.GST_PLUGIN_PATH = env.GST_PLUGIN_PATH_1_0 = '';
  env.GST_PLUGIN_SCANNER = env.GST_PLUGIN_SCANNER_1_0 = path.join(rt, 'libexec/gstreamer-1.0/gst-plugin-scanner.exe');
  const options = {env, cwd: root, stdio: 'inherit', windowsHide: true, timeout: 300000};
  execFileSync(process.execPath, ['native/gstreamer/test-native.mjs', env.STILL_HIFI_TEST_EXECUTABLE], options);
  execFileSync(process.execPath, ['--test', 'tests/ab-loop.test.js', 'tests/hifi-analysis.test.js', 'tests/hifi-product.test.js'], options);
}

async function build(stage, sdk, vcvars) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');
  assert.equal(process.versions.node, tools.node.version);
  assert(!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN, 'No repository token may enter the build');
  const identity = identityFor(checkoutCommit());
  const buildDir = path.join(stage, 'build');
  const vc = path.join(stage, 'vc');
  const sourceDir = path.join(stage, 'upstream');
  gst.extractCrt(path.join(stage, runtime.microsoftRuntime.installFile), vc);
  gst.completeWasapiBuild(buildDir, sdk, vcvars);
  const native = await gst.prepare({stage, sdk, sourceDir, build: buildDir, vc, commit: identity.commit});
  const pkg = path.join(stage, 'package');
  const files = assemble(pkg, stage, identity, native);
  testNative(pkg, stage);
  const dir = path.join(stage, 'bundle');
  fs.mkdirSync(dir);
  const installBuildId = compile({stage, pkg, output: path.join(dir, names.installer), version,
    nsis: path.join(stage, 'nsis', tools.nsis.prefix)});
  assert.deepEqual(list(pkg), Object.keys(files).sort());
  for (const [name, expected] of Object.entries(files)) verifyFile(path.join(pkg, name), expected);
  assert.equal(checkoutCommit(), identity.commit);
  for (const file of [path.join(pkg, 'BUILD-INFO.json'), path.join(stage, names.source)]) {
    fs.copyFileSync(file, path.join(dir, path.basename(file)), fs.constants.COPYFILE_EXCL);
  }
  const digest = closeBundle(dir, identity, installBuildId);
  verifyBundle(dir, identity, digest);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'manifest=' + digest + '\n');
  process.stdout.write('Verified candidate ' + identity.commit + ' (' + digest + ')\n');
}

if (require.main === module) {
  const [stage, sdk, vcvars] = process.argv.slice(2).map(checkedPath);
  build(stage, sdk, vcvars).catch(error => {process.stderr.write(error.stack + '\n'); process.exitCode = 1;});
}
