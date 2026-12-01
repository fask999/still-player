'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
// Production core fixture reused with fake files/processes/fetches only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createRequire} = require('node:module');
const {createHandlers, guardFoobarService} = require('../src/main/main');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const testPath = path.join(__dirname, 'owned-handoff.test.js'), load = createRequire(testPath), ownModule = {exports: {}};
// Keep the fixture in the Node realm so its strict array assertions compare
// the same prototypes as real production callbacks; only registration is muted.
const compileFixture = vm.runInThisContext('(function(require,module,exports,__dirname,__filename){\n' + fs.readFileSync(testPath, 'utf8') + '\nmodule.exports={coldFixture};\n})', {filename: testPath});
compileFixture(name => name === 'node:test' ? () => {} : load(name), ownModule, ownModule.exports, __dirname, testPath);
async function mainCold(t, options = {}) {
  const cold = await ownModule.exports.coldFixture(t, options); await cold.coordinator.close();
  const bridgeReady = false; let starts = 0, prepares = 0;
  const getInfo = () => {const value = cold.life.manager.getInfo(), pending = cold.life.local.getHandoffStatus().pendingRestore;
    return {...value, verified: value.available && bridgeReady && !pending, pendingHandoff: value.pendingHandoff || pending};};
  const guarded = guardFoobarService(cold.life.local, getInfo), apple = {getStatus: () => ({available: true, capabilities: {playback: true, maxPlayItems: 1, playableTypes: ['songs']}}),
    cancelPending: async () => {}, getState: async () => ({available: true, state: starts ? 'playing' : 'stopped', currentTrackId: starts ? 'target' : null}),
    play: async () => {starts++;}};
  const coordinator = createPlaybackCoordinator({engines: {local: guarded, apple}, prepareAppleHandoff: () => {prepares++; assert.fail('The public handler must never prepare the retired source');}});
  const h = createHandlers({apple, foobar: guarded, coordinator, getBackendInfo: getInfo, library: {list: () => ({tracks: []})}});
  t.after(() => coordinator.close());
  return {cold, h, coordinator, starts: () => starts, prepares: () => prepares};
}
test('main rejects retired source requests before touching an installed cold session', async t => {
  for (const options of [{}, {prepared: true}, {changedFingerprint: true}, {changedCold: true}, {reusedCold: true}]) {
    const f = await mainCold(t, options);
    const beforeSpawns = f.cold.f.spawnCount(), beforeExits = f.cold.f.exitCalls();
    await assert.rejects(f.h['player:play']({source: 'apple', id: 'target', kind: 'songs'}), /Invalid playback source/);
    assert.equal(f.starts(), 0); assert.equal(f.prepares(), 0);
    assert.equal(f.cold.f.spawnCount(), beforeSpawns); assert.equal(f.cold.f.exitCalls(), beforeExits);
    assert.equal(f.cold.f.calls.some(row => row.method === 'POST' && row.route.startsWith('player/play')), false);
  }
});
