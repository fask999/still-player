'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createOutputVolumeStore} = require('../src/main/output-volume-store');
const {createDesktopIntegration} = require('../src/main/desktop-integration');
const {createSettingsService} = require('../src/main/settings');
const {createHandlers} = require('../src/main/ipc-handlers');

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-gain-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('migration binds only the confirmed ID, never an equally named device or dynamic route', async t => {
  const dataDir = await directory(t), file = path.join(dataDir, 'gstreamer-volume.json');
  const create = () => createOutputVolumeStore({dataDir, persist: true, report: assert.fail,
    writePreference: (filename, value) => fs.writeFile(filename, JSON.stringify(value))});
  await fs.writeFile(file, JSON.stringify({version: 1, volume: 0.97}));
  const store = create(), safe = {volume: 0.2, limit: 1};
  await store.load();
  assert.deepEqual(store.get('wasapi:USB'), safe);
  await store.migrate('wasapi:USB');
  await store.migrate('alsa:USB');
  assert.deepEqual(store.get('wasapi:USB'), {volume: 0.97, limit: 1});
  assert.deepEqual(store.get('alsa:USB'), safe);
  assert.deepEqual(store.get('default'), safe);
  await store.set('alsa:USB', 0, 0.4);
  await store.set('default', 1, 1);
  const reloaded = create(); await reloaded.load();
  assert.deepEqual(reloaded.get('wasapi:USB'), {volume: 0.97, limit: 1});
  assert.deepEqual(reloaded.get('alsa:USB'), {volume: 0, limit: 0.4});
  assert.deepEqual(reloaded.get('wasapi:usb'), safe);
  assert.deepEqual(reloaded.get('default'), {volume: 1, limit: 1});
});

test('IPC rejects old slider revisions and invalid or mixed limit / DSD settings before dispatch', async () => {
  const calls = [];
  const handlers = createHandlers({localEngine: {outputRevision: () => 4, setAudioPreferences: input => calls.push(input)},
    coordinator: {command: (...args) => calls.push(args), getState: () => ({})}, library: {list: () => ({tracks: []})}});
  await assert.rejects(handlers['player:volume']({volume: 1, outputRevision: 3}), {code: 'STILL_OUTPUT_CHANGED'});
  for (const limit of [0, 0.049, 1.001, '0.4', NaN]) {
    await assert.rejects(handlers['audio:preferences']({volumeLimit: {deviceId: 'default', limit}}));
  }
  await assert.rejects(handlers['audio:preferences']({dsdMode: 'dop', confirmFullScaleDsd: 1}));
  await assert.rejects(handlers['audio:preferences']({dsdMode: 'dop', volumeLimit: {deviceId: 'default', limit: 1}}));
  assert.deepEqual(calls, []);
  await handlers['player:volume']({volume: 0.4});
  assert.deepEqual(calls[0], ['setVolume', {volume: 0.4, outputRevision: 4}]);
});

test('Windows close-to-tray is opt-in; one five-item tray delegates actions and disposes on quit', async t => {
  const dataDir = await directory(t), settings = createSettingsService({dataDir});
  assert.equal((await settings.initialize()).desktop.closeToTray, false);
  await assert.rejects(settings.update({desktop: {closeToTray: 'true'}}));
  const log = [], menus = [];
  class Tray {
    setToolTip() {}
    setContextMenu(items) {menus.push(items);}
    destroy() {log.push('destroy');}
    isDestroyed() {return false;}
    on() {}
  }
  const trayOptions = {platform: 'win32', Tray, Menu: {buildFromTemplate: rows => rows},
    nativeImage: {createFromBitmap: bytes => bytes}, quit: () => log.push('quit')};
  const create = (options = {}) => createDesktopIntegration({settings, trayOptions,
    window: {isDestroyed: () => false, isMinimized: () => false, show: () => log.push('show'), focus() {}},
    getPlayer: () => ({available: true, state: 'playing', source: 'local', generation: 1, controlsReady: true}),
    getSources: () => ({sources: {local: {available: true, capabilities: {playback: true}}}}),
    performAction: ({action}) => log.push(action), ...options});
  const desktop = create();
  assert.equal(desktop.shouldCloseToTray(), false);
  desktop.observeSettings(await settings.update({desktop: {closeToTray: true, systemMediaControls: false, preventSleep: false}}));
  assert.equal(desktop.shouldCloseToTray(), true);
  assert.equal(desktop.shouldCloseToTray(), true);
  assert.equal(menus.length, 1);
  assert.deepEqual(menus[0].map(row => row.label), ['显示静室', '播放/暂停', '上一曲', '下一曲', '退出']);
  assert.deepEqual(desktop.getStatus().tray, {supported: true, enabled: true, active: true});
  for (const row of menus[0]) await row.click();
  await desktop.beginShutdown();
  assert.deepEqual(log, ['show', 'toggle', 'previous', 'next', 'quit', 'destroy']);
  assert.equal(desktop.shouldCloseToTray(), false);
  const linux = create({trayOptions: {...trayOptions, platform: 'linux'}});
  assert.equal(linux.getStatus().traySupported, false);
  assert.equal(linux.shouldCloseToTray(), false);
  await linux.dispose();
  for (const options of [{enabled: false}, {readOnly: true}, {trayOptions: {...trayOptions, Tray: class {constructor() {throw Error();}}}}]) {
    const inactive = create(options);
    assert.equal(inactive.shouldCloseToTray(), false);
    await inactive.dispose();
  }
  assert.equal(menus.length, 1);
  await settings.close();
});
