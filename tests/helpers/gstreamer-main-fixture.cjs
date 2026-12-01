'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const {EventEmitter} = require('node:events');
const {pathToFileURL} = require('node:url');
const {createHash} = require('node:crypto');
const {createCanonicalTemp} = require('./canonical-temp.cjs');
const {createLibraryService} = require('../../src/main/library');
const {createRuntimeLog, installRuntimeFailureHandlers} = require('../../src/main/runtime-log');
const {createRuntimePoll} = require('../../src/main/runtime-poll');
const {createShutdownCoverGc} = require('../../src/main/shutdown-cover-gc');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1sAAAAASUVORK5CYII=', 'base64');
const filename = bytes => `${createHash('sha256').update(bytes).digest('hex')}.png`;
const deferred = () => Promise.withResolvers();
const flush = () => new Promise(resolve => setImmediate(resolve));

// Real main.run and library GC with a controlled GStreamer release result.
// Electron, network, native process and settings use synthetic adapters.
async function mainFixture(t, {mode = 'released', holdPlan = false, holdUnlink = false, failUnlink = false,
  failClose = false, failDrain = false, holdDrain = false, playerCover = '', budgetMs = 100, smoke = false, caught = false, holdInitialize = false, invalidPin = false} = {}) {
  const {root, parent} = createCanonicalTemp('still-shutdown-cover-gc-');
  const dataDir = path.join(root, 'data'), coversDir = path.join(dataDir, 'covers');
  await fs.mkdir(coversDir, {recursive: true});
  const calls = [], exits = [], intervals = new Map(), ipc = new Map(), operations = [], observedCovers = new Set();
  const startGate = deferred();
  t.after(() => startGate.resolve());
  const planGate = deferred(), planEntered = deferred(), unlinkGate = deferred(), unlinkEntered = deferred(), drainGate = deferred();
  const log = createRuntimeLog({sink: () => {}});
  let mainWindow, desktopOptions, library, poll, options, timerId = 0, armed = false, deletes = 0, closes = 0, backendCloses = 0;
  const io = {...fs, async readdir(target, settings) {
    if (armed && target === coversDir && holdPlan) {calls.push('plan-entered'); planEntered.resolve(); await planGate.promise;}
    return fs.readdir(target, settings);
  }, async unlink(target) {
    if (armed && path.dirname(target) === coversDir) {
      deletes++; calls.push('unlink-entered'); unlinkEntered.resolve();
      if (holdUnlink) await unlinkGate.promise;
      if (failUnlink) throw new Error('RAW GC PATH SECRET');
    }
    return fs.unlink(target);
  }};
  const processTarget = new EventEmitter(); Object.assign(processTarget, {env: {STILL_DATA_DIR: dataDir, ...(smoke ? {STILL_SMOKE_TEST: '1'} : {})}, argv: ['node', 'entry.js', ...(smoke ? ['--smoke'] : [])],
    platform: process.platform, arch: process.arch, versions: {node: process.versions.node}, exit: code => exits.push(code)});
  const app = new EventEmitter(); Object.assign(app, {isPackaged: false, getPath: () => path.join(root, 'Still.exe'), setPath() {},
    requestSingleInstanceLock: () => true, whenReady: async () => {}, getVersion: () => '1.1.3', exit: code => exits.push(code),
    quit() {let prevented = false; app.emit('before-quit', {preventDefault() {prevented = true;}}); if (!prevented) calls.push('normal-exit');}});
  class Window extends EventEmitter {
    constructor() {super(); mainWindow = this; this.webContents = new EventEmitter(); this.webContents.mainFrame = {url: ''};
      Object.assign(this.webContents, {setWindowOpenHandler() {}, setAudioMuted() {}, send() {},
        session: {setPermissionRequestHandler() {}, setPermissionCheckHandler() {}}});}
    async loadFile(file) {calls.push('renderer-loaded'); this.webContents.mainFrame.url = pathToFileURL(file).href; if (caught) throw new Error('RAW CAUGHT STARTUP SECRET');}
    isDestroyed() {return false;} show() {calls.push('window-shown');} focus() {} isMinimized() {return false;}
  }
  let initialized = !holdInitialize;
  const reachable = () => mode !== 'unavailable' && initialized;
  let readback = {state: 'stopped', currentTrack: playerCover ? {id: 'old-player-dto', coverUrl: playerCover} : null};
  const local = {
    getInfo: () => ({available: reachable(), status: initialized ? 'ready' : 'starting'}),
    initialize: async () => {
      calls.push('gstreamer-init');
      if (holdInitialize) await startGate.promise;
      initialized = true;
      calls.push('gstreamer-ready');
    },
    getState: async () => {
      calls.push('gstreamer-read');
      return {...readback, available: reachable(), backendReachable: reachable()};
    },
    audioDetails: async () => ({}), capabilities: () => ({}),
    cancelPending: async () => {},
    async close() {
      calls.push('backend-close'); backendCloses++;
      if (holdDrain) await drainGate.promise;
      if (failClose && backendCloses === 1) throw new Error('RAW BACKEND SECRET');
      if (mode === 'unreleased') return {released: false};
      if (mode === 'missing-evidence') return {released: true};
      return {released: true, evidence: {synthetic: true}};
    }
  };
  const native = {app, BrowserWindow: Window, ipcMain: {handle: (channel, fn) => ipc.set(channel, fn)},
    protocol: {registerSchemesAsPrivileged() {}, handle() {}, unhandle() {}}, net: {fetch() {throw new Error('No real native fetch');}},
    session: {fromPartition: () => ({fetch() {throw new Error('No real network');}, closeAllConnections: async () => {}})},
    dialog: {showErrorBox: () => calls.push('error-box'), showSaveDialog: async () => ({canceled: true})}, shell: {}, Menu: {setApplicationMenu() {}},
    screen: {getPrimaryDisplay: () => ({workAreaSize: {width: 1024, height: 768}})}, nativeTheme: {}, nativeImage: {createFromBuffer() {throw new Error('No native image decoding in GC wiring fixture');}}};
  const overrides = {
    electron: native,
    './cue-inspector': {createCueInspector: () => ({inspect: async () => {throw new Error('No CUE discovery in GC fixture');}, close: () => Promise.resolve()})},
    './backend-job': {readDesktopMediaRuntimeAssets: async () => {
      if (invalidPin) throw Object.assign(new Error('synthetic pin failure'), {code: 'STILL_DESKTOP_RUNTIME_ASSET_UNVERIFIED'});
      return {desktopMediaManifest: {sha256: 'a'.repeat(64)}};
    }},
    './desktop-artwork': {createDesktopArtworkReader: () => async () => null},
    './desktop-integration': {desktopWindowOptions: () => ({options: {width: 1024, height: 768}}), createDesktopIntegration: config => {desktopOptions = config; return {
      restoreWindow() {calls.push('desktop-restore');}, observePlayer(value) {if (value.currentTrack?.coverUrl) observedCovers.add(value.currentTrack.coverUrl);}, observeSources(value) {calls.push({observedSources: value});}, observeSettings(value) {calls.push({observedSettings: value});},
      handlers: {'desktop:status': () => ({available: false, readOnly: true})}, beginShutdown: () => {calls.push('desktop-shutdown'); return Promise.resolve();}
    };}},
    'node:fs/promises': {mkdir: async () => {}, readFile: async () => {throw Object.assign(new Error('No build fixture'), {code: 'ENOENT'});}},
    './runtime-log': {...require('../../src/main/runtime-log'), createRuntimeLog: () => log,
      installRuntimeFailureHandlers: config => installRuntimeFailureHandlers({...config, processTarget})},
    './runtime-poll': {...require('../../src/main/runtime-poll'), createRuntimePoll: config => {
      poll = createRuntimePoll({...config, setIntervalFn: fn => {intervals.set(++timerId, fn); return timerId;}, clearIntervalFn: id => intervals.delete(id)});
      return poll;
    }},
    './shutdown-cover-gc': {...require('../../src/main/shutdown-cover-gc'), createShutdownCoverGc: config => createShutdownCoverGc({...config, budgetMs})},
    './settings': {createSettingsService: () => ({initialize: async () => {}, get: () => ({onlineCovers: {}}), async close() {
      calls.push('settings-close'); if (failDrain) throw new Error('RAW DRAIN SECRET');
    }})},
    './library': {createLibraryService: config => {
      options = config; library = createLibraryService({...config, fileSystem: io, metadataParser: async () => ({common: {picture: [{data: PNG}]}})});
      const close = library.close, collect = library.collectCovers;
      library.close = async () => {closes++; calls.push('library-close'); await close(); calls.push('library-drained');};
      library.collectCovers = settings => {calls.push('gc-start'); const operation = collect(settings); operations.push(operation); return operation;};
      return library;
    }},
    './gstreamer-runtime': {...require('../../src/main/gstreamer-runtime'),
      appDataDirectory: config => require('../../src/main/gstreamer-runtime').appDataDirectory({...config, env: processTarget.env})},
    './gstreamer': {createGStreamerService: () => local, createGStreamerAbxPreview: () => null},
    './online-artwork': {createOnlineArtworkService: () => ({urlFor: () => '', handleRequest: () => ({}), close: async () => {calls.push('artwork-drained');}})},
    './diagnostics': {...require('../../src/main/diagnostics'), createDiagnosticsService: config => {
      const diagnostics = require('../../src/main/diagnostics').createDiagnosticsService(config);
      return {...diagnostics, close: async () => {calls.push('diagnostics-close'); await diagnostics.close();}};
    }},
    './native-cover-transform': {createNativeCoverTransform: () => undefined},
    './metadata-covers': {createMetadataCoverService: () => ({initialize: async () => {}, decorateTrack: value => value, forgetTracks() {},
      close: async () => {calls.push('metadata-drained');}})},
    './spectrum-client': {createSpectrumClient: () => ({getDiagnostics: () => ({}), dispose() {}}), DEFAULT_READER_PATH: 'SYNTHETIC'},
    './player-spectrum': {createPlayerSpectrumService: () => ({refresh() {}, read: async () => ({}), dispose() {calls.push('diagnostics-close');}}), emptySpectrum: () => ({})},
    './lyrics': {createLyricsService: () => ({initialize: async () => {}, close: async () => {calls.push('lyrics-drained');}})},
    './qq-lyrics': {createQqLyricsClient: () => ({})},
    './smoke': {...require('../../src/main/smoke'), runDesktopSmoke: async () => ({passed: true})}
  };
  const mainFile = path.resolve(__dirname, '../../src/main/main.js'), source = await fs.readFile(mainFile, 'utf8'), mod = {exports: {}};
  const load = name => Object.hasOwn(overrides, name) ? overrides[name] : name.startsWith('./') ? require(path.resolve(path.dirname(mainFile), name)) : require(name);
  vm.runInNewContext(source, {module: mod, exports: mod.exports, require: load, __dirname: path.dirname(mainFile), process: processTarget,
    URL, Headers, Response, AbortController, Buffer, setTimeout, clearTimeout, setInterval, clearInterval}, {filename: mainFile});
  await mod.exports.run(); await flush();
  t.after(async () => {
    planGate.resolve(); unlinkGate.resolve(); drainGate.resolve();
    await Promise.allSettled(operations); await library?.close();
    processTarget.removeAllListeners(); intervals.clear();
    assert.equal(path.dirname(root), parent); assert.ok(path.basename(root).startsWith('still-shutdown-cover-gc-'));
    await fs.rm(root, {recursive: true, force: true});
  });
  const addCover = async bytes => {await fs.writeFile(path.join(coversDir, filename(bytes)), bytes);};
  return {root, dataDir, coversDir, calls, exits, operations, log, library, options, app, processTarget, intervals, observedCovers,
    poll: () => poll.tick(), mainWindow, desktopOptions, startReady: startGate.resolve,
    setReadback: value => {readback = value;},
    arm: () => {armed = true;}, addCover, planEntered: planEntered.promise, unlinkEntered: unlinkEntered.promise,
    releasePlan: planGate.resolve, releaseUnlink: unlinkGate.resolve, releaseDrain: drainGate.resolve,
    deletes: () => deletes, closes: () => closes,
    invoke: (channel, payload = {}, caller = {sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame}) => ipc.get(channel)(caller, payload)};
}

module.exports = {mainFixture};
