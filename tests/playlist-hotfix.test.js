'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');

test('local context selection dispatches the selected duplicate position, uses readback and rejects stale generations or another owner', async () => {
  const path = 'E:\\Repeated.flac', selectionToken = 'local-select:' + 'a'.repeat(64), calls = [];
  let index = 0, readOnly = false;
  const foobar = {
    getState: () => ({available: true, state: 'playing', currentTrack: {path, subsong: 0}}),
    playbackContext: () => ({status: 'ready', playlist: {id: 'list'}, currentIndex: index, selectionToken, capabilities: {select: true},
      items: [0, 1].map(itemIndex => ({playlistId: 'list', itemIndex, path, subsong: 0, title: 'Repeat', supported: true}))}),
    selectPlaybackContext(selection, context) {context.check(); calls.push(selection); index = selection.index;},
    stop() {},
    releaseOutput: () => ({released: true})
  };
  const h = createHandlers({foobar, getLibraryTracks: () => [], getRuntimeState: () => ({readOnly})});
  const read = () => h['player:context']({source: 'local'});
  const first = await read();
  assert.equal(first.currentIndex, 0);
  assert.equal(first.capabilities.select, true);
  assert.equal(first.selectionToken, selectionToken);
  const select = {source: 'local', selectionToken, itemIndex: 1, generation: first.generation};
  assert.equal((await invokeSafely(h['player:play'], select)).value.source, 'local');
  const second = await read();
  assert.equal(second.currentIndex, 1);
  assert.ok(second.generation > first.generation);
  assert.equal((await invokeSafely(h['player:play'], select)).ok, false);
  assert.equal((await invokeSafely(h['player:play'], {...select, generation: second.generation, trackId: 'repeat'})).ok, false);
  readOnly = true;
  const restricted = await read();
  assert.equal(restricted.capabilities.select, false);
  assert.equal(Object.hasOwn(restricted, 'selectionToken'), false);
  assert.equal((await invokeSafely(h['player:play'], {...select, generation: second.generation})).ok, false);
  readOnly = false;
  assert.equal((await invokeSafely(h['player:play'], {...select, source: 'apple', generation: second.generation})).ok, false);
  assert.deepEqual(calls, [{selectionToken, index: 1}]);
});

test('playback order targets only the current local generation and reads the selected mode back', async () => {
  const calls = [];
  let selected = 0;
  const localEngine = {
    getState: async () => ({available: true, state: 'playing', source: 'local', playbackOrder: {id: selected}}),
    setOrder(id, context) {context.check(); calls.push(id); selected = id;}
  };
  const handlers = createHandlers({localEngine, library: {list: () => ({tracks: []})}});
  const current = await handlers['player:state']();
  const choose = payload => invokeSafely(handlers['player:order'], payload);
  assert.equal((await choose({source: 'local', generation: current.generation + 1, id: 2})).ok, false);
  assert.equal((await choose({source: 'apple', generation: current.generation, id: 2})).ok, false);
  assert.deepEqual(calls, []);
  const changed = await choose({source: 'local', generation: current.generation, id: 2});
  assert.equal(changed.ok, true);
  assert.equal(changed.value.playbackOrder.id, 2);
  assert.deepEqual(calls, [2]);
});
