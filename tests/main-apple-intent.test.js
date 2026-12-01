'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHandlers} = require('../src/main/main');

test('retired cross-source play requests cannot cancel a live local playback intent', async () => {
  const writes = [];
  const localEngine = {
    getState: async () => ({available: true, state: 'playing', source: 'local', currentTrackId: 'actually-playing'}),
    cancelPending: () => writes.push('cancel'),
    stop: () => writes.push('stop'),
    play: () => writes.push('play')
  };
  const h = createHandlers({localEngine, library: {list: () => ({tracks: []})}});
  const before = await h['player:state']();
  for (const payload of [
    {source: 'apple', id: 'i.fixtureA', kind: 'library-songs'},
    {source: 'apple', id: 'i.fixtureB', kind: 'songs', album: {id: 'i.album', index: 1}},
    {source: 'apple', ids: ['i.fixtureA', 'i.fixtureB'], kind: 'songs'}
  ]) {
    await assert.rejects(h['player:play'](payload), /Invalid playback source/);
  }
  const after = await h['player:state']();
  assert.equal(after.state, 'playing');
  assert.equal(after.currentTrackId, before.currentTrackId);
  assert.equal(after.generation, before.generation);
  assert.deepEqual(writes, []);
  assert.equal(h['apple:status'], undefined);
  assert.equal(h['source:select'], undefined);
});
