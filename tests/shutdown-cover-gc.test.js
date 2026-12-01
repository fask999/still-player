'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {createLibraryService} = require('../src/main/library');
const {createRuntimeLog, sanitizeRuntimeLog} = require('../src/main/runtime-log');
const {mainFixture} = require('./helpers/gstreamer-main-fixture.cjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1sAAAAASUVORK5CYII=', 'base64');
const filename = bytes => `${createHash('sha256').update(bytes).digest('hex')}.png`;
const coverUrl = bytes => `still-cover://art/${filename(bytes)}`;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {if (Date.now() > deadline) throw new Error('Synthetic shutdown did not reach its expected state'); await flush();}
}

test('actual normal quit collects only after the GStreamer release proof and every cover writer drains, preserving refs and the cached player URL', async t => {
  const playerBytes = Buffer.concat([PNG, Buffer.from('cached-player')]), orphan = Buffer.concat([PNG, Buffer.from('orphan')]);
  const f = await mainFixture(t, {playerCover: coverUrl(playerBytes), holdDrain: true});
  const track = path.join(f.root, 'referenced.wav'); await fs.writeFile(track, 'synthetic'); await f.library.importFiles([track]);
  await f.addCover(playerBytes); await f.addCover(orphan); await fs.writeFile(path.join(f.coversDir, 'user-photo.png'), PNG);
  // The first poll can precede completion of asynchronous backend startup.
  await f.poll(); assert.ok(f.observedCovers.has(coverUrl(playerBytes)));
  f.arm(); f.app.quit(); await waitFor(() => f.calls.includes('library-drained'));
  assert.equal(f.operations.length, 0, 'one outstanding service drain blocks GC');
  f.releaseDrain(); await waitFor(() => f.calls.includes('normal-exit'));
  assert.equal(f.operations.length, 1); assert.equal(f.deletes(), 1);
  for (const event of ['backend-close', 'library-drained', 'metadata-drained', 'artwork-drained', 'lyrics-drained']) assert.ok(f.calls.indexOf(event) < f.calls.indexOf('gc-start'), event);
  assert.ok(f.calls.indexOf('gc-start') < f.calls.indexOf('diagnostics-close'));
  for (const bytes of [PNG, playerBytes]) assert.deepEqual(await fs.readFile(path.join(f.coversDir, filename(bytes))), bytes);
  assert.deepEqual(await fs.readFile(path.join(f.coversDir, 'user-photo.png')), PNG);
  await assert.rejects(fs.access(path.join(f.coversDir, filename(orphan))), {code: 'ENOENT'});
});

test('a timed-out plan may resume after normal quit but its aborted operation never unlinks', async t => {
  const f = await mainFixture(t, {holdPlan: true}); await f.addCover(PNG); f.arm(); f.app.quit();
  await f.planEntered; await waitFor(() => f.calls.includes('normal-exit'));
  assert.deepEqual(f.operations[0].getState(), {phase: 'planning', pendingDeletes: 0, settled: false});
  assert.equal(f.deletes(), 0); assert.ok(f.log.snapshot().entries.some(row => row.event === 'cover-gc-expired'));
  const next = createLibraryService({dataDir: f.dataDir, metadataParser: async () => ({common: {picture: [{data: PNG}]}})});
  const track = path.join(f.root, 'new-session-reference.wav'); await fs.writeFile(track, 'synthetic'); await next.importFiles([track]);
  try {f.releasePlan(); await f.operations[0]; assert.equal(f.deletes(), 0);}
  finally {await next.close();}
  assert.deepEqual(await fs.readFile(path.join(f.coversDir, filename(PNG))), PNG);
});

test('a timed-out physical unlink keeps one read-only poll and diagnostics; retries observe the same operation until it really settles', async t => {
  const f = await mainFixture(t, {holdUnlink: true});
  await f.addCover(PNG); await f.addCover(Buffer.concat([PNG, Buffer.from('future')])); f.arm(); f.app.quit();
  await f.unlinkEntered; await waitFor(() => f.calls.includes('error-box'));
  const operation = f.operations[0]; assert.equal(operation.getState().pendingDeletes, 1); assert.equal(operation.getState().settled, false);
  assert.equal(f.calls.includes('normal-exit'), false); assert.equal(f.intervals.size, 1); assert.equal(f.calls.includes('diagnostics-close'), false);
  assert.equal((await f.invoke('settings:update', {patch: {}})).ok, false);
  assert.equal((await f.invoke('app:exportDiagnostics')).ok, true);
  const firstCloses = f.closes(); f.app.quit(); await waitFor(() => f.calls.filter(value => value === 'error-box').length === 2);
  assert.equal(f.operations.length, 1); assert.equal(f.operations[0], operation); assert.equal(f.deletes(), 1);
  assert.equal(f.closes(), firstCloses); assert.equal(f.intervals.size, 1);
  f.releaseUnlink(); await operation; f.app.quit(); await waitFor(() => f.calls.includes('normal-exit'));
  assert.equal(f.operations.length, 1); assert.equal(f.deletes(), 1); assert.equal(f.closes(), firstCloses);
  assert.equal(operation.getState().pendingDeletes, 0); assert.equal(operation.getState().settled, true);
  assert.equal(f.calls.filter(value => value === 'normal-exit').length, 1); assert.equal(f.intervals.size, 0);
  assert.equal((await fs.readdir(f.coversDir)).length, 1);
});

for (const mode of ['unavailable', 'unreleased', 'missing-evidence']) test(`normal quit with ${mode} GStreamer never starts GC`, async t => {
  const f = await mainFixture(t, {mode}); await f.addCover(PNG); f.arm(); f.app.quit();
  await waitFor(() => f.calls.includes(mode === 'unavailable' ? 'normal-exit' : 'error-box'));
  assert.equal(f.calls.includes('normal-exit'), mode === 'unavailable');
  assert.equal(f.operations.length, 0); assert.equal(f.deletes(), 0);
});

for (const status of [{status: 'read-only', readOnly: true}, {status: 'recovered', recovered: true}]) test(`normal quit with ${status.status} library skips GC`, async t => {
  const f = await mainFixture(t); f.library.getStatus = () => status;
  await f.addCover(PNG); f.arm(); f.app.quit(); await waitFor(() => f.calls.includes('normal-exit')); assert.equal(f.operations.length, 0);
});

test('a prior normal shutdown failure permanently prevents a new GC on its later successful retry', async t => {
  const f = await mainFixture(t, {failClose: true}); await f.addCover(PNG); f.arm(); f.app.quit(); await waitFor(() => f.calls.includes('error-box'));
  f.app.quit(); await waitFor(() => f.calls.includes('normal-exit')); assert.equal(f.operations.length, 0); assert.equal(f.deletes(), 0);
});

test('a failed cover-writer drain does not start GC or dispose read services', async t => {
  const f = await mainFixture(t, {failDrain: true}); await f.addCover(PNG); f.arm(); f.app.quit(); await waitFor(() => f.calls.includes('error-box'));
  assert.equal(f.operations.length, 0); assert.equal(f.calls.includes('diagnostics-close'), false); assert.equal(f.intervals.size, 1);
});

test('settled GC errors remain sanitized maintenance records and preserve successful normal quit', async t => {
  const f = await mainFixture(t, {failUnlink: true}); await f.addCover(PNG); f.arm(); f.app.quit(); await waitFor(() => f.calls.includes('normal-exit'));
  assert.equal(f.calls.includes('error-box'), false); assert.equal(f.operations.length, 1);
  const rows = f.log.snapshot().entries; assert.ok(rows.some(row => row.event === 'cover-gc-failed' && row.failures === 1));
  assert.equal(JSON.stringify(rows).includes('SECRET'), false); assert.equal(JSON.stringify(rows).includes(f.root), false);
});

test('fatal during a pending plan synchronously aborts future deletion and cannot resume normal quit', async t => {
  const f = await mainFixture(t, {holdPlan: true}); await f.addCover(PNG); f.arm(); f.app.quit(); await f.planEntered;
  f.processTarget.emit('uncaughtException', new Error('RAW FATAL SECRET')); f.releasePlan(); await f.operations[0];
  await waitFor(() => f.exits.includes(1)); assert.equal(f.calls.includes('normal-exit'), false); assert.equal(f.deletes(), 0);
});

test('caught startup cleanup and fatal cleanup never create a cover collection', async t => {
  const caught = await mainFixture(t, {caught: true}); await waitFor(() => caught.exits.length > 0);
  assert.deepEqual(caught.exits, [1]); assert.equal(caught.operations.length, 0);
  const fatal = await mainFixture(t); fatal.processTarget.emit('uncaughtException', new Error('SECRET')); await waitFor(() => fatal.exits.includes(1));
  assert.equal(fatal.operations.length, 0);
});

test('caught-startup read-only recovery can later finish one normal user quit without starting GC', async t => {
  const f = await mainFixture(t, {caught: true, failClose: true});
  await waitFor(() => f.calls.includes('error-box'));
  assert.deepEqual(f.exits, []); assert.equal(f.intervals.size, 1); assert.equal(f.calls.includes('error-box'), true);
  await f.addCover(PNG); f.arm(); f.app.quit(); await waitFor(() => f.calls.includes('normal-exit'));
  assert.equal(f.operations.length, 0); assert.equal(f.deletes(), 0); assert.equal(f.intervals.size, 0);
  assert.equal(f.calls.filter(value => value === 'normal-exit').length, 1);
});

test('read-only smoke quit never creates a cover collection', async t => {
  const f = await mainFixture(t, {smoke: true}); await waitFor(() => f.exits.length > 0); assert.equal(f.operations.length, 0);
});

test('GC logging retains only fixed events and bounded counters', () => {
  const log = createRuntimeLog({sink: () => {}});
  log.record('cover-gc-pending', {message: 'SECRET', path: 'C:/SECRET', collected: 2, pendingDeletes: 1, failures: 3});
  log.record('cover-gc-complete', {collected: Infinity, pendingDeletes: -1});
  const safe = sanitizeRuntimeLog(log.snapshot()); assert.equal(JSON.stringify(safe).includes('SECRET'), false);
  assert.equal(safe.entries[0].pendingDeletes, 1); assert.equal(safe.entries[0].collected, 2);
  assert.equal(Object.hasOwn(safe.entries[1], 'collected'), false); assert.equal(Object.hasOwn(safe.entries[1], 'pendingDeletes'), false);
});
