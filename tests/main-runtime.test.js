'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {mainFixture} = require('./helpers/gstreamer-main-fixture.cjs');

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('GStreamer fixture did not reach its expected state');
}

test('actual main.run shows the local library before GStreamer initialization settles', {timeout: 1500}, async t => {
  const f = await mainFixture(t, {holdInitialize: true});
  assert.ok(f.calls.includes('window-shown'));
  assert.ok(f.calls.indexOf('renderer-loaded') < f.calls.indexOf('gstreamer-init'));
  assert.ok(f.calls.indexOf('window-shown') < f.calls.indexOf('gstreamer-init'));
  assert.equal(f.calls.includes('gstreamer-ready'), false);
  const before = await f.invoke('app:bootstrap');
  assert.equal(before.ok, true);
  assert.equal(before.value.player.available, false);
  assert.deepEqual(before.value.library.tracks, []);
  assert.equal(before.value.capabilities.engine, 'GStreamer');
  assert.equal(before.value.capabilities.transport, 'owned-stdio');
  f.startReady();
  await waitFor(() => f.calls.includes('gstreamer-ready'));
  const after = await f.invoke('player:state');
  assert.equal(after.value.available, true);
  assert.equal(after.value.state, 'stopped');
});

test('actual main.run returns offline source state without showing the retired setup UI', async t => {
  const f = await mainFixture(t, {mode: 'unavailable'});
  const source = await f.invoke('source:status');
  assert.equal(source.ok, true);
  assert.deepEqual(Object.keys(source.value.sources), ['local']);
  assert.equal(source.value.sources.local.capabilities.playback, false);
  assert.equal((await f.invoke('backend:setupStatus')).value.state, 'not-applicable');
  assert.equal((await f.invoke('backend:setupBegin')).ok, false);
});

test('actual main.run uses fresh local playback to update desktop observers and look up diagnostics', async t => {
  const f = await mainFixture(t);
  f.setReadback({state: 'playing', source: 'local', position: 4, duration: 20,
    currentTrack: {id: 'current-song', title: 'Synthetic title'}});
  const state = (await f.invoke('player:state')).value;
  assert.equal(state.currentTrack.title, 'Synthetic title');
  assert.equal(state.position, 4);
  assert.equal(typeof state.generation, 'number');
  const saved = await f.invoke('app:exportDiagnostics');
  assert.equal(saved.ok, true);
  assert.equal(path.dirname(saved.value.filePath), path.join(f.dataDir, 'diagnostics'));
  const diagnostic = JSON.parse(await fs.readFile(saved.value.filePath, 'utf8'));
  assert.equal(diagnostic.schemaVersion, 1);
  assert.equal(diagnostic.snapshot.player.source, 'local');
  assert.equal(diagnostic.snapshot.player.state, 'playing');
  assert.equal(diagnostic.snapshot.backend.available, true);
  assert.equal(diagnostic.snapshot.apple, undefined);
  assert.equal((await f.invoke('app:exportDiagnostics', {scope: 'apple'})).ok, false);
  assert.ok(f.calls.some(value => value.observedSources?.sources?.local));
});

test('actual main.run wires desktop restore and the reviewed media pin without fallback', async t => {
  for (const invalidPin of [false, true]) {
    const f = await mainFixture(t, {invalidPin});
    assert.equal(f.desktopOptions.enabled, true);
    assert.equal(f.calls.includes('desktop-restore'), true);
    assert.equal(f.desktopOptions.mediaManifestSha256, process.platform === 'win32' && !invalidPin ? 'a'.repeat(64) : undefined);
    assert.equal(typeof f.desktopOptions.getArtwork, 'function');
    assert.equal((await f.invoke('desktop:status')).ok, true);
  }
});

test('actual main.run makes the desktop read-only during incomplete GStreamer shutdown', {timeout: 1500}, async t => {
  const f = await mainFixture(t, {failClose: true});
  f.app.quit();
  await waitFor(() => f.calls.includes('error-box'));
  assert.equal(f.calls.includes('normal-exit'), false);
  assert.equal(f.intervals.size, 1);
  assert.equal((await f.invoke('settings:update', {patch: {}})).ok, false);
  assert.equal((await f.invoke('app:exportDiagnostics')).ok, true);
  f.app.quit();
  await waitFor(() => f.calls.includes('normal-exit'));
  assert.equal(f.intervals.size, 0);
  assert.equal(f.operations.length, 0);
});

test('actual main.run waits for physical GStreamer release before completing a fatal exit', {timeout: 1500}, async t => {
  const f = await mainFixture(t, {holdDrain: true});
  f.processTarget.emit('uncaughtException', new Error('synthetic private error'));
  await waitFor(() => f.calls.includes('backend-close'));
  assert.equal((await f.invoke('settings:update', {patch: {}})).ok, false);
  assert.deepEqual(f.exits, []);
  f.releaseDrain();
  await waitFor(() => f.exits.includes(1));
  assert.deepEqual(f.exits, [1]);
  assert.equal(f.operations.length, 0);
  assert.equal(JSON.stringify(f.log.snapshot()).includes('synthetic private error'), false);
});

test('the trusted main frame can query local playback and an unrelated frame cannot', async t => {
  const f = await mainFixture(t);
  assert.equal((await f.invoke('player:state')).ok, true);
  const caller = {sender: f.mainWindow.webContents, senderFrame: {url: f.mainWindow.webContents.mainFrame.url}};
  assert.equal((await f.invoke('player:state', {}, caller)).ok, false);
});
