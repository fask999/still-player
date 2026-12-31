'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {setImmediate: turn} = require('node:timers/promises');
const {createPlaybackBoundary} = require('../src/main/playback-boundary');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {createDesktopIntegration} = require('../src/main/desktop-integration');
const {createHandlers} = require('../src/main/ipc-handlers');

function list(keys) {
  const playlist = {entries: keys.map((editionKey, i) => ({track: {id: String(i % 2), editionKey}}))};
  return playlist.entries.map((entry, index) => ({entry, playlist, index, proof: String(index)}));
}

test('album plans freeze only the contiguous edition run, by entry rather than duplicated track ID', () => {
  const boundary = createPlaybackBoundary();
  const rows = list(['a', 'b', 'a', 'a', 'a']);
  boundary.arm(boundary.prepare('album', rows[2], 0));
  assert.equal(boundary.terminal(rows[2]), false);
  assert.equal(boundary.terminal(rows[4]), true);
  assert.equal(boundary.allows(rows[4], rows[0]), false);
  assert.equal(boundary.allows(rows[2], {playlist: null, entry: rows[3].entry}), false);
  boundary.arm(boundary.prepare('album', rows[2], 1));
  assert.equal(boundary.allows(rows[4], rows[0]), true);
  assert.equal(boundary.terminal(rows[0]), true);
  assert.equal(boundary.allows(rows[0], rows[1]), false);
  boundary.finish(true);
  assert.deepEqual(boundary.snapshot(null, 1), {mode: 'off', state: 'completed', playbackOccurrence: '2',
    terminalTrackId: '0', editionKey: 'a', work: null, workComposer: null, canArmTrack: false, canArmAlbum: false, canArmWork: false, error: null});
});

test('repeat-one and shuffle drop album but keep a track boundary; queue entries cannot arm albums', () => {
  const boundary = createPlaybackBoundary(), [load] = list(['a']);
  for (const order of [2, 3]) {
    boundary.arm(boundary.prepare('album', load, 0));
    boundary.orderChanged(order);
    assert.equal(boundary.snapshot(load, order).mode, 'off');
    assert.equal(boundary.snapshot(load, order).canArmAlbum, false);
    assert.throws(() => boundary.prepare('album', load, order), {code: 'STILL_ALBUM_BOUNDARY_UNAVAILABLE'});
    boundary.arm(boundary.prepare('track', load, order));
    boundary.orderChanged(order);
    assert.equal(boundary.terminal(load), true);
    assert.equal(boundary.allows(load, load), false);
  }
  assert.equal(boundary.snapshot({...load, playlist: null}, 0).canArmAlbum, false);
});

test('latch IPC rejects changed generation and unexpected fields without touching playback', async () => {
  let called = 0;
  const engine = {setEndLatch() {called++;}, getState: () => ({available: true, state: 'playing'})};
  const coordinator = createPlaybackCoordinator({engines: {local: engine}});
  const ipc = createHandlers({coordinator, localEngine: engine, library: {list: () => ({tracks: []})}});
  await assert.rejects(ipc['player:endLatch']({mode: 'track', generation: 1}), {code: 'STILL_CONTEXT_CHANGED'});
  for (const input of [{mode: 'random'}, {mode: 'off', path: 'x'}, {mode: 'album', playbackOccurrence: 'x'}])
    await assert.rejects(ipc['player:endLatch'](input));
  assert.equal(called, 0);
  await ipc['player:endLatch']({mode: 'track', generation: 0});
  assert.equal(called, 1);
  await coordinator.close();
});

test('racing timer and fallback join one coordinator stop and still require release evidence', async () => {
  for (const verified of [true, false]) {
    let state = 'playing', stops = 0, releases = 0, cleared = 0;
    const engine = {getState: () => ({available: true, state}), stop() {state = 'stopped'; stops++;},
      releaseOutput() {releases++; return {released: true, evidence: verified ? {kind: 'release'} : null};},
      completeSleep() {cleared++;}};
    const coordinator = createPlaybackCoordinator({engines: {local: engine}});
    const stop = origin => coordinator.stopAndReleaseForCurrentSource({origin, generation: coordinator.currentGeneration(), source: 'local'});
    const timer = stop('sleep-timer'), latch = stop('end-latch');
    assert.equal(timer, latch);
    if (verified) assert.equal((await latch).released, true);
    else await assert.rejects(latch, {code: 'STILL_OUTPUT_RELEASE_UNVERIFIED'});
    assert.deepEqual([stops, releases, cleared], [1, 1, Number(verified)]);
    await coordinator.close();
  }
});

test('EOS cancellation while a sleep timer is firing is silent and never dispatches a later stop', async () => {
  let tick, now = 0, stops = 0;
  const player = Promise.withResolvers();
  const desktop = createDesktopIntegration({settings: {get: () => ({desktop: {systemMediaControls: false, preventSleep: false}})},
    clock: {now: () => now, setTimeout(fn) {tick = fn; return 1;}, clearTimeout() {}},
    getSources: () => ({}), getPlayer: () => player.promise, stopAndRelease() {stops++;}});
  desktop.handlers['desktop:sleepTimer:set']({minutes: 1});
  now = 60000; tick(); await turn();
  assert.equal(desktop.getStatus().sleepTimer.status, 'firing');
  desktop.cancelSleepAfterBoundary();
  player.resolve({available: true, generation: 2, source: 'local', state: 'playing'});
  await turn();
  assert.equal(stops, 0);
  assert.equal(desktop.getStatus().sleepTimer.status, 'idle');
  await desktop.dispose();
});
