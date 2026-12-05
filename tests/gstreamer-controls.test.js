'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');

function fixture(t, {beforeMove = async () => {}} = {}) {
  const tracks = ['a', 'b', 'c'].map((id, index) => ({id, path: path.resolve('fixtures', `${id}.wav`),
    subsong: 0, title: id, occurrence: `${index + 1}`.repeat(64)}));
  const observations = {local: 0}, seeks = [];
  let index = 0, state = 'playing', position = 0;
  const select = next => {index = next; position = 0;};
  async function move(direction, context) {
    const next = Math.max(0, Math.min(tracks.length - 1, index + direction));
    await beforeMove(next);
    context.check();
    select(next);
  }
  const local = {
    next: context => move(1, context),
    previous: context => move(-1, context),
    pause() {state = 'paused';},
    stop() {state = 'stopped';},
    releaseOutput: () => ({released: true}),
    seek(target) {
      if (typeof target !== 'number' && target.playbackOccurrence !== tracks[index].occurrence) {
        throw Object.assign(new Error('playback changed'), {code: 'STILL_CONTEXT_CHANGED'});
      }
      seeks.push(['local', target]);
      position = typeof target === 'number' ? target : target.position;
    },
    getState() {observations.local++; return {available: true, state, position,
      currentTrack: tracks[index], playbackOccurrence: tracks[index].occurrence};}
  };
  const coordinator = createPlaybackCoordinator({engines: {local}});
  const emitted = [];
  const handlers = createHandlers({coordinator, localEngine: local, getPlayerTracks: () => tracks,
    emit(name, value) {if (name === 'player') emitted.push(value);}});
  t.after(async () => {handlers.closePlaybackContext(); await coordinator.close();});
  return {call: (channel, payload = {}) => invokeSafely(handlers[channel], payload),
    coordinator, emitted, select, observations, seeks};
}

for (const [secondCommand, finalTrack] of [['next', 'c'], ['previous', 'a']]) {
  test(`local Next then ${secondCommand} applies both controls to successive occurrences`, async t => {
    const entered = Promise.withResolvers(), unblock = Promise.withResolvers();
    let moves = 0;
    const player = fixture(t, {async beforeMove() {
      if (++moves === 1) {entered.resolve(); await unblock.promise;}
    }});
    const first = player.call('player:next');
    await entered.promise;
    const second = player.call(`player:${secondCommand}`);
    unblock.resolve();
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map(result => result.value?.currentTrackId ?? result.code), ['b', finalTrack]);
    assert.ok(results[0].value.revision < results[1].value.revision);
  });
}

test('stop interrupts both active and pending local navigation', async t => {
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers();
  let moves = 0;
  const player = fixture(t, {async beforeMove() {moves++; entered.resolve(); await unblock.promise;}});
  const first = player.call('player:next');
  await entered.promise;
  const second = player.call('player:next');
  try {
    const stop = await player.call('player:stop');
    assert.equal(stop.value.state, 'stopped');
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map(result => result.code), ['STILL_CANCELLED', 'STILL_CANCELLED']);
  } finally {unblock.resolve();}
  await player.coordinator.close();
  assert.equal(moves, 1);
});

test('playback mutation emits the already verified state with one read per engine', async t => {
  const player = fixture(t);
  const result = await player.call('player:pause');
  assert.equal(result.value.state, 'paused');
  assert.deepEqual(player.observations, {local: 1});
  assert.deepEqual(player.emitted, [result.value]);
});

test('a local seek only affects the matching occurrence, including after automatic track changes', async t => {
  const player = fixture(t);
  const first = (await player.call('player:state')).value;
  player.select(1); // Same coordinator generation, as with an EOS switch.
  const stale = await player.call('player:seek', {source: 'local', position: 4, playbackOccurrence: first.playbackOccurrence});
  assert.equal(stale.code, 'STILL_CONTEXT_CHANGED');
  assert.deepEqual(player.seeks, []);

  const second = (await player.call('player:state')).value;
  const valid = await player.call('player:seek', {source: 'local', position: 4, playbackOccurrence: second.playbackOccurrence});
  assert.equal(valid.value.position, 4);
  assert.deepEqual(player.seeks, [['local', {position: 4, playbackOccurrence: second.playbackOccurrence}]]);

  const invalidSource = await player.call('player:seek', {source: 'other', position: 2});
  assert.equal(invalidSource.ok, false);
});
