'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {MAX_TRANSPORT_WAIT_MS, boundedMilliseconds, errorWith, isSafetyError, createShutdownWriteGate} = require('../src/main/transport-primitives');

test('boundedMilliseconds clamps the accepted 1..25000 window', () => {
  assert.equal(MAX_TRANSPORT_WAIT_MS, 25000);
  assert.equal(boundedMilliseconds(1, 4000), 1);
  assert.equal(boundedMilliseconds(25000, 4000), 25000);
  assert.equal(boundedMilliseconds(25001, 4000), 25000);
  assert.equal(boundedMilliseconds(Number.MAX_SAFE_INTEGER, 4000), 25000);
  assert.equal(boundedMilliseconds(24999.9, 4000), 24999);
});

test('boundedMilliseconds floors positive fractions but never returns zero', () => {
  assert.equal(boundedMilliseconds(0.4, 4000), 1);
  assert.equal(boundedMilliseconds(0.999, 4000), 1);
  assert.equal(boundedMilliseconds(1.999, 4000), 1);
  assert.equal(boundedMilliseconds(12345.9, 4000), 12345);
});

test('boundedMilliseconds falls back for values outside positive finite numbers', () => {
  for (const value of [0, -1, -0, NaN, Infinity, -Infinity, '5000', null, undefined, {}, [], 10n]) {
    assert.equal(boundedMilliseconds(value, 4000), 4000, String(value));
  }
  assert.equal(boundedMilliseconds(0, undefined), undefined);
  assert.equal(boundedMilliseconds(0, 8000), 8000);
});

test('errorWith builds a coded Error and copies caller evidence', () => {
  const plain = errorWith('STILL_QUEUE_CHANGED', '队列已改变。');
  assert.ok(plain instanceof Error);
  assert.equal(plain.message, '队列已改变。');
  assert.equal(plain.code, 'STILL_QUEUE_CHANGED');
  assert.equal(Object.hasOwn(plain, 'released'), false);
  assert.equal(typeof plain.stack, 'string');

  const evidence = errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '未确认。', {released: false, status: 0});
  assert.equal(evidence.code, 'STILL_OUTPUT_RELEASE_UNVERIFIED');
  assert.equal(evidence.message, '未确认。');
  assert.equal(evidence.released, false);
  assert.equal(evidence.status, 0);
  assert.ok(evidence instanceof Error);
});

test('only identity, response, access and redirect failures count as safety errors', () => {
  for (const code of ['STILL_BACKEND_IDENTITY_MISMATCH', 'STILL_BACKEND_INVALID_RESPONSE',
    'STILL_BACKEND_ACCESS_DENIED', 'STILL_BACKEND_REDIRECT_REJECTED']) {
    assert.equal(isSafetyError(errorWith(code, 'denied')), true);
  }
  for (const error of [undefined, null, {}, {code: 'STILL_CANCELLED'}, {code: 'STILL_TRANSPORT_UNCERTAIN'}]) {
    assert.equal(isSafetyError(error), false);
  }
});

const closed = {code: 'STILL_SHUTDOWN_WRITES_CLOSED'};
test('shutdown quiesces synchronously once and only permits a single owned stop', async () => {
  let owned = true, quiesces = 0, stops = 0;
  const gate = createShutdownWriteGate({isOwned: () => owned, onQuiesce() {
    quiesces++;
    assert.equal(gate.quiesced, true);
    assert.throws(() => gate.assert('player/play'), closed);
  }, stop(shutdownPermit) {
    stops++;
    assert.ok(Object.isFrozen(shutdownPermit));
    gate.assert('player/stop', {shutdownPermit});
    assert.throws(() => gate.assert('player/play', {shutdownPermit}), closed);
    owned = false;
    assert.throws(() => gate.assert('player/stop', {shutdownPermit}), closed);
    return 'done';
  }});
  assert.equal(gate.quiesced, false);
  gate.assert('player/play');
  const shutdown = gate.begin();
  assert.ok(Object.isFrozen(shutdown));
  assert.equal(gate.begin(), shutdown);
  assert.equal(quiesces, 1);
  assert.throws(() => gate.assert('player/stop', {shutdownPermit: Object.freeze({})}), closed);
  const pending = shutdown.stop();
  await assert.rejects(shutdown.stop(), closed);
  assert.equal(await pending, 'done');
  assert.equal(stops, 1);
});

test('rejected ownership or a throwing stop consumes the shutdown permit', async () => {
  const failure = new Error('stop failed');
  for (const owned of [false, true]) {
    let calls = 0;
    const gate = createShutdownWriteGate({isOwned: () => owned, onQuiesce() {}, stop() {calls++; throw failure;}});
    await assert.rejects(gate.begin().stop(), owned ? failure : {code: 'STILL_SHUTDOWN_NOT_OWNED'});
    await assert.rejects(gate.begin().stop(), closed);
    assert.equal(calls, Number(owned));
  }
});
