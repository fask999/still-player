'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const vm = require('node:vm');
const test = require('node:test');
const {createHandlers, commandAvailability, invokeSafely, isTrustedApplicationSender} = require('../src/main/ipc-handlers');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const main = require('../src/main/main');

const RETIRED_CHANNELS = [
  'backend:setupStatus', 'backend:setupBegin', 'backend:setupComplete', 'backend:setupCancel',
  'dac:list', 'dac:prepare', 'dac:confirm', 'dac:revoke'
];

function fakeEngine(overrides = {}) {
  return {
    cancelPending() {},
    getState() {return {available: true, state: 'stopped', position: 0, duration: 0, volume: 1};},
    play() {return {available: true, state: 'playing', position: 0, duration: 0, volume: 1};},
    stop() {},
    releaseOutput() {return {released: true, evidence: {kind: 'test-output-released'}};},
    ...overrides
  };
}

test('preload and the main handler map no longer expose retired setup and DAC channels', async () => {
  const preloadCode = await fs.readFile(path.join(__dirname, '..', 'src', 'main', 'preload.js'), 'utf8');
  const invoked = [];
  let bridge;
  vm.runInNewContext(preloadCode, {
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: {exposeInMainWorld(key, api) {assert.equal(key, 'still'); bridge = api;}},
        ipcRenderer: {
          invoke(channel) {invoked.push(channel); return {ok: true, value: channel};},
          on() {throw new Error('retired event reached the main process');},
          removeListener() {}
        },
        webUtils: {getPathForFile: () => ''}
      };
    }
  });
  for (const channel of RETIRED_CHANNELS) {
    await assert.rejects(bridge.invoke(channel, {}), /Unknown application command/);
    assert.equal(SMOKE_READ_CHANNELS.has(channel), false);
    assert.equal(commandAvailability(channel, {readOnly: true}).ok, false);
  }
  assert.throws(() => bridge.on('backend-setup', () => {}), /Invalid application event/);

  assert.deepEqual(invoked, []);
  const handlers = createHandlers({localEngine: fakeEngine(), library: {list: () => ({tracks: [], playlists: []})},
    settings: {get: () => ({})}, backendSetup: {}, dacAuthorization: {}});
  try {
    for (const channel of RETIRED_CHANNELS) assert.equal(Object.hasOwn(handlers, channel), false);
    const retained = ['backend:retry', 'app:safeOwnedExitStatus', 'app:safeOwnedExit', 'audio:outputs', 'audio:select', 'audio:details'];
    for (const channel of retained) {
      assert.equal(typeof handlers[channel], 'function');
      assert.equal(await bridge.invoke(channel), channel);
    }
    assert.deepEqual(invoked, retained);
    const {capabilities} = await handlers['app:bootstrap']({});
    assert.equal(capabilities.engine, 'GStreamer');
    assert.equal(capabilities.transport, 'owned-stdio');
    assert.equal(Object.hasOwn(capabilities, 'dacAuthorization'), false);
    assert.equal((await invokeSafely(handlers['app:safeOwnedExitStatus'], {extra: true})).ok, false);
    assert.equal((await invokeSafely(handlers['app:safeOwnedExit'], {selectionToken: 'bad'})).ok, false);
    assert.equal(commandAvailability('backend:retry', {readOnly: true}).ok, false);
    assert.equal(commandAvailability('app:safeOwnedExitStatus', {readOnly: true}).ok, true);
  } finally {await handlers.closePlaybackContext();}
});

test('IPC trust requires the current window, main frame and exact renderer URL', () => {
  const url = 'file:///app/index.html', senderFrame = {url}, sender = {mainFrame: senderFrame};
  const trusted = event => isTrustedApplicationSender(event, {webContents: sender}, url);
  assert.equal(trusted({sender, senderFrame}), true);
  assert.equal(trusted({sender: {...sender}, senderFrame}), false);
  assert.equal(trusted({sender, senderFrame: {url}}), false);
  senderFrame.url += '?other';
  assert.equal(trusted({sender, senderFrame}), false);
});

test('main no longer exports the retired foobar lifecycle and DAC authorization helpers', () => {
  for (const name of ['resolveFoobarDir', 'initializeBackend', 'requiresAbnormalStartupExit',
    'prepareLocalPlaybackLifecycle', 'guardFoobarService', 'shutdownDesktop',
    'createDacCurrentReaders', 'createDacWindowConfirmation']) {
    assert.equal(main[name], undefined);
  }
  for (const name of ['revealBeforeBackend', 'settleWithin', 'shutdownStartupServices', 'createDesktopPlaybackCallbacks', 'run']) {
    assert.equal(typeof main[name], 'function');
  }
});

test('coordinator accepts only the local engine and rejects legacy sources without dispatching', async () => {
  const calls = [];
  const engine = fakeEngine(Object.fromEntries(['play', 'pause', 'getState', 'stop', 'releaseOutput', 'cancelPending']
    .map(name => [name, () => calls.push(name)])));
  assert.throws(() => createPlaybackCoordinator({engines: {local: engine, apple: engine}}), /仅支持本地播放引擎/);
  assert.throws(() => createPlaybackCoordinator({engines: {local: engine}, defaultSource: 'apple'}), /仅支持本地播放引擎/);

  const coordinator = createPlaybackCoordinator({engines: {local: engine}});
  try {
    await assert.rejects(coordinator.play({source: 'apple', input: []}), {code: 'STILL_SOURCE_UNSUPPORTED'});
    await assert.rejects(coordinator.getEngineState('apple'), {code: 'STILL_SOURCE_UNSUPPORTED'});
    await assert.rejects(coordinator.getStateWithEngine('apple'), {code: 'STILL_SOURCE_UNSUPPORTED'});
    await assert.rejects(coordinator.readBackgroundState('apple'), {code: 'STILL_SOURCE_UNSUPPORTED'});
    await assert.rejects(coordinator.commandForCurrentSource('apple', coordinator.currentGeneration(), 'pause'),
      {code: 'STILL_CONTEXT_CHANGED'});
    await assert.rejects(coordinator.stopAndReleaseForCurrentSource({source: 'apple', generation: 0, origin: 'sleep-timer'}),
      {code: 'STILL_CONTEXT_CHANGED'});
    assert.equal(coordinator.currentGeneration(), 0);
    assert.deepEqual(coordinator.cachedHandoffStatus(), {current: null, history: [], pendingRestore: false, exitUnverified: false});
    assert.deepEqual(calls, []);
  } finally {await coordinator.close();}
});

test('a background read that loses its epoch cannot publish stale player state', async () => {
  let resolveRead;
  const engine = fakeEngine({getState: () => new Promise(resolve => {resolveRead = resolve;})});
  const coordinator = createPlaybackCoordinator({engines: {local: engine}});
  try {
    const revision = coordinator.currentRevision();
    const pending = coordinator.readBackgroundState('local', {isCurrent: () => true});
    await coordinator.cancelPending();
    resolveRead({available: true, state: 'playing', position: 4, duration: 10, volume: 0.5});
    assert.equal(await pending, null);
    assert.equal(coordinator.currentRevision(), revision);
  } finally {await coordinator.close();}
});

test('sleep stop releases only after a fresh stopped readback, and requires release evidence', async () => {
  let stopped = 0, released = 0, state = 'playing';
  const engine = fakeEngine({
    getState: () => ({available: true, state, position: 1, duration: 10, volume: 1}),
    stop() {stopped++;},
    releaseOutput() {released++; return {released: true, evidence: {kind: 'test-output-released'}};}
  });
  const coordinator = createPlaybackCoordinator({engines: {local: engine}});
  try {
    await assert.rejects(coordinator.stopAndReleaseForCurrentSource({source: 'local',
      generation: coordinator.currentGeneration(), origin: 'sleep-timer'}), {code: 'STILL_TRANSPORT_UNCERTAIN'});
    assert.equal(stopped, 1);
    assert.equal(released, 0, 'release must not run when stop readback is unconfirmed');
    state = 'stopped';
    await coordinator.stopAndReleaseForCurrentSource({source: 'local',
      generation: coordinator.currentGeneration(), origin: 'sleep-timer'});
    assert.equal(released, 1);
  } finally {await coordinator.close();}

  const unevidenced = createPlaybackCoordinator({engines: {local: fakeEngine({
    getState: () => ({available: true, state, position: 1, duration: 10, volume: 1}),
    releaseOutput: () => ({released: true})
  })}});
  try {
    await assert.rejects(unevidenced.stopAndReleaseForCurrentSource({source: 'local',
      generation: unevidenced.currentGeneration(), origin: 'sleep-timer'}), {code: 'STILL_OUTPUT_RELEASE_UNVERIFIED'});
  } finally {await unevidenced.close();}
});

test('status and playback expose the local source only and reject legacy playback sources', async t => {
  const handlers = createHandlers({localEngine: fakeEngine(), getBackendInfo: () => ({status: 'ready', available: true})});
  t.after(() => handlers.closePlaybackContext());
  const status = await handlers['source:status']({});
  assert.equal(status.selectedSource, 'local');
  assert.deepEqual(Object.keys(status.sources), ['local']);
  for (const source of ['apple', 'foobar2000', null]) {
    await assert.rejects(handlers['player:play']({source, trackId: 'track'}), /Invalid playback source/);
  }
});

test('legacy library provenance and duplicate subsongs survive local playback without becoming engine IDs', async t => {
  const file = path.resolve('album.flac');
  const tracks = [0, 73].map(subsong => ({id: `track-${subsong}`, path: file, subsong, source: 'foobar2000', valid: true}));
  const playlist = {id: 'old', source: 'foobar2000', sourcePlaylistId: '42', name: 'Imported', trackIds: ['track-73', 'track-0', 'track-73']};
  const library = {list: () => ({tracks, playlists: [playlist]}), getTrack: id => tracks.find(track => track.id === id)};
  let input;
  const localEngine = fakeEngine({play(value) {input = value;}, getState() {
    return {available: true, state: 'playing', currentTrack: input.locations[input.startIndex]};
  }});
  const handlers = createHandlers({library, localEngine});
  t.after(() => handlers.closePlaybackContext());
  const player = await handlers['player:play']({trackId: 'track-73', playlistId: 'old', startIndex: 2});
  assert.deepEqual(input.locations.map(item => item.subsong), [73, 0, 73]);
  assert.equal(input.startIndex, 2);
  assert.equal(player.source, 'local');
  assert.equal(player.currentTrackId, 'track-73');
  assert.equal(player.currentTrack.source, 'foobar2000');
  assert.equal((await handlers['library:list']()).playlists[0].sourcePlaylistId, '42');
});

test('out-of-order background reads publish only the newest matching source card and revision', async t => {
  const first = Promise.withResolvers();
  let reads = 0;
  const coordinator = createPlaybackCoordinator({engines: {local: fakeEngine({getState() {
    return ++reads === 1 ? first.promise : {available: true, state: 'paused', position: 7};
  }})}});
  t.after(() => coordinator.close());
  const older = coordinator.readBackgroundState('local');
  const current = await coordinator.readBackgroundState('local');
  first.resolve({available: true, state: 'playing', position: 1});
  assert.equal(await older, null);
  assert.equal(current.state.source, 'local');
  assert.equal(current.state.position, 7);
  assert.equal(current.engineState.position, 7);
  assert.equal(coordinator.currentRevision(), 1);
});

for (const [own, latest] of [['stopped', 'playing'], ['paused', 'stopped']]) {
  test(`sleep stop refuses conflicting readbacks: own ${own}, latest ${latest}`, async t => {
    const reading = Promise.withResolvers(), result = Promise.withResolvers();
    let reads = 0, releases = 0;
    const local = fakeEngine({getState() {
      if (++reads === 2) {reading.resolve(); return result.promise;}
      return {available: true, state: reads === 1 ? 'playing' : latest};
    }, releaseOutput() {releases++;}});
    const coordinator = createPlaybackCoordinator({engines: {local}});
    t.after(() => coordinator.close());
    const pending = coordinator.stopAndReleaseForCurrentSource({source: 'local', generation: 0, origin: 'sleep-timer'});
    await reading.promise;
    const newer = await coordinator.readBackgroundState('local');
    assert.equal(newer.state.state, latest);
    result.resolve({available: true, state: own});
    await assert.rejects(pending, {code: 'STILL_TRANSPORT_UNCERTAIN'});
    assert.equal(releases, 0);
  });
}

test('reconnect cancels a preview waiting for writes before it can release or reserve the output', async t => {
  const writes = Promise.withResolvers(), waiting = Promise.withResolvers();
  let releases = 0;
  const local = fakeEngine({cancelPending({intent}) {
    if (intent === 'preview') {waiting.resolve(); return writes.promise;}
  }, releaseOutput() {releases++; return {released: true, evidence: {kind: 'released'}};}});
  const coordinator = createPlaybackCoordinator({engines: {local}});
  t.after(() => coordinator.close());
  const pending = coordinator.acquirePreview({leaseId: 'superseded'});
  await waiting.promise;
  await coordinator.cancelPending();
  writes.resolve();
  await assert.rejects(pending, {code: 'STILL_CANCELLED'});
  assert.equal(releases, 0);
  const release = await coordinator.acquirePreview({leaseId: 'current'});
  release();
  assert.equal(releases, 1);
});

test('timed stop cannot dispatch past an unconfirmed write barrier', async t => {
  const writes = Promise.withResolvers(), calls = [];
  const local = fakeEngine({cancelPending: () => writes.promise, getState() {calls.push('read');},
    stop() {calls.push('stop');}, releaseOutput() {calls.push('release');}});
  const coordinator = createPlaybackCoordinator({engines: {local}, clock: {
    setTimeout(callback) {queueMicrotask(callback);}, clearTimeout() {}
  }});
  t.after(() => {writes.resolve(); return coordinator.close();});
  await assert.rejects(coordinator.stopAndReleaseForCurrentSource({source: 'local', generation: 0, origin: 'sleep-timer'}),
    {code: 'STILL_TRANSPORT_UNCERTAIN'});
  assert.deepEqual(calls, []);
});

test('ABX waits for pending writes, requires evidence again after reactivation and yields to normal playback', async t => {
  const writes = Promise.withResolvers();
  let state = 'stopped', releases = 0, lease, controls = 0;
  const local = fakeEngine({getState: () => ({available: true, state}), cancelPending: () => writes.promise,
    releaseOutput: () => ({released: true, evidence: ++releases === 2 ? {} : {kind: 'released'}}),
    pause() {controls++;}});
  const coordinator = createPlaybackCoordinator({engines: {local}, preemptPreview() {
    lease?.(); lease = null;
    return {released: true};
  }});
  t.after(() => coordinator.close());
  const pending = coordinator.acquirePreview({leaseId: 'first'});
  await new Promise(setImmediate);
  assert.equal(releases, 0);
  writes.resolve();
  lease = await pending;
  await assert.rejects(coordinator.acquirePreview({leaseId: 'second'}), {code: 'STILL_CANCELLED'});
  state = 'paused';
  await coordinator.command('pause');
  assert.equal(controls, 1);
  assert.equal(lease, null);
  await assert.rejects(coordinator.acquirePreview({leaseId: 'third'}), {code: 'ABX_RELEASE_UNVERIFIED'});
  assert.equal(releases, 2);
});

test('slow preparation and playback verification never block a newer stop; shutdown cancels synchronously and drains writes', async () => {
  const preparing = Promise.withResolvers(), prepared = Promise.withResolvers();
  const playing = Promise.withResolvers(), verified = Promise.withResolvers(), drain = Promise.withResolvers();
  const calls = [];
  const local = fakeEngine({cancelPending({intent}) {calls.push(intent); if (intent === 'quit') return drain.promise;},
    play() {playing.resolve(); return verified.promise;}, stop() {calls.push('stop');}});
  const coordinator = createPlaybackCoordinator({engines: {local}});
  const first = coordinator.play({prepare() {preparing.resolve(); return prepared.promise;}});
  await preparing.promise;
  const second = coordinator.play();
  await assert.rejects(first, {code: 'STILL_CANCELLED'});
  await playing.promise;
  const stopped = coordinator.command('stop');
  assert.deepEqual(calls, ['play', 'play', 'command']);
  await assert.rejects(second, {code: 'STILL_CANCELLED'});
  await stopped;
  const shutdown = coordinator.beginShutdown();
  assert.equal(coordinator.beginShutdown(), shutdown);
  assert.deepEqual(calls, ['play', 'play', 'command', 'stop', 'quit']);
  prepared.resolve(); verified.resolve();
  let settled = false;
  shutdown.settled.then(() => {settled = true;});
  await new Promise(setImmediate);
  assert.equal(settled, false);
  drain.resolve();
  await shutdown.settled;
  await assert.rejects(coordinator.play(), /closed/);
});
