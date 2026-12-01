'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
const test = require('node:test');
const assert = require('node:assert/strict');
const {createPlaybackContextService} = require('../src/main/playback-context');
const deferred = () => {let resolve; const promise = new Promise(done => {resolve = done;}); return {promise, resolve};};
const rawLocal = () => ({status: 'ready', playlist: {id: 'real', name: 'Real playing list'}, currentIndex: 2, items: [0, 1, 2].map(index =>
  ({playlistId: 'real', itemIndex: index, path: index === 1 ? 'E:\\Other.flac' : 'E:\\Repeated.flac', subsong: 0, title: 'Song', artist: 'Artist', album: 'Album', supported: true}))});
test('local context resolves exact library metadata, hides file paths and retains occurrence keys and real current index', async () => {
  const library = [{id: 'known', path: 'e:/repeated.flac', subsong: 0, coverUrl: 'still-online-art://art/' + 'a'.repeat(64),
    coverThumbnailUrl: 'still-cover://art/' + 'b'.repeat(64) + '.png', coverLargeUrl: 'still-cover://art/' + 'c'.repeat(64) + '.png', cueTrack: true, _cuePath: 'E:/PRIVATE.cue'}];
  const service = createPlaybackContextService({local: {playbackContext: () => rawLocal()}, getTracks: () => library, getGeneration: () => 7, getRevision: () => 11});
  const value = await service.read('local');
  assert.equal(value.status, 'ready'); assert.equal(value.currentIndex, 2); assert.equal(value.generation, 7); assert.equal(value.revision, 11);
  assert.deepEqual(value.items.map(item => item.trackId), ['known', null, 'known']); assert.equal(new Set(value.items.map(item => item.key)).size, 3);
  assert.deepEqual(value.items[2].reference, {source: 'local', playlistId: 'real', itemIndex: 2}); assert.equal(value.items[0].coverUrl, library[0].coverUrl);
  assert.equal(value.items[0].coverThumbnailUrl, library[0].coverThumbnailUrl); assert.equal(value.items[0].coverLargeUrl, library[0].coverLargeUrl);
  assert.equal(value.items[0].cueTrack, true); assert.equal(JSON.stringify(value).includes('PRIVATE'), false);
  assert.equal(JSON.stringify(value).includes('Repeated.flac'), false); assert.deepEqual(value.capabilities, {select: false, predictNeighbors: false});
});
test('retired context sources fail before reading the local engine or library', async () => {
  const service = createPlaybackContextService({
    local: {playbackContext() {assert.fail('Retired source must not fall through to local reads');}},
    getTracks() {assert.fail('Retired source must not load library metadata');}
  });
  await assert.rejects(service.read('apple'), /Invalid playback context source/);
});

test('a timed-out read keeps its physical source slot until actual settlement and performs no late metadata work', async () => {
  const gate = deferred(); let calls = 0, tracks = 0, signal;
  const service = createPlaybackContextService({timeoutMs: 10, local: {playbackContext: input => {calls++; signal = input.signal; return gate.promise;}}, getTracks: () => {tracks++; return [];}});
  assert.equal((await service.read('local')).reason, 'context-timeout'); assert.equal(signal.aborted, true);
  assert.equal((await service.read('local')).reason, 'context-busy'); assert.equal(calls, 1);
  gate.resolve(rawLocal()); await new Promise(resolve => setImmediate(resolve)); assert.equal(tracks, 0);
  const next = await service.read('local'); assert.equal(calls, 2); assert.equal(next.status, 'ready');
});
test('new intent and close promptly invalidate logical results without freeing unsettled transport or publishing late data', async () => {
  for (const action of ['invalidate', 'close']) {
    const gate = deferred(), entered = deferred(); let generation = 1, calls = 0;
    const service = createPlaybackContextService({local: {playbackContext: () => {calls++; entered.resolve(); return gate.promise;}}, getGeneration: () => generation});
    const pending = service.read('local'); await entered.promise;
    if (action === 'invalidate') {generation++; service.invalidate();} else service.close();
    const value = await pending; assert.notEqual(value.status, 'ready'); assert.deepEqual(value.items, []); assert.equal(value.currentIndex, null);
    assert.equal((await service.read('local')).reason, action === 'close' ? 'context-closed' : 'context-busy'); assert.equal(calls, 1);
    gate.resolve(rawLocal()); await new Promise(resolve => setImmediate(resolve));
    if (action === 'close') assert.equal((await service.read('local')).reason, 'context-closed');
  }
});
test('context serialization ignores unknown data/getters and cannot accept unsupported sources or counts', async () => {
  const raw = rawLocal(); let reads = 0;
  Object.defineProperty(raw.items[0], 'title', {get() {reads++; throw new Error('PRIVATE');}});
  Object.defineProperty(raw, 'credentials', {get() {reads++; throw new Error('PRIVATE');}});
  const service = createPlaybackContextService({local: {playbackContext: () => raw}}), value = await service.read('local');
  assert.equal(value.items[0].title, ''); assert.equal(reads, 0); assert.equal(JSON.stringify(value).includes('PRIVATE'), false);
  await assert.rejects(service.read('unknown')); assert.throws(() => createPlaybackContextService({maxItems: 501}), /limit/);
});

test('close before dispatch prevents even the first local engine read', async () => {
  let calls = 0;
  const service = createPlaybackContextService({local: {playbackContext: () => {calls++; return rawLocal();}}});
  const pending = service.read('local'); service.close();
  assert.equal((await pending).reason, 'context-closed');
  assert.equal(calls, 0);
});

test('neighbor prediction stays false unless the local backend explicitly confirms it', async () => {
  for (const evidence of [undefined, false, 'normal', 0, true]) {
    const local = createPlaybackContextService({local: {playbackContext: () => ({...rawLocal(), predictNeighbors: evidence})}});
    assert.equal((await local.read('local')).capabilities.predictNeighbors, evidence === true);
  }
});
