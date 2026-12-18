'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {decodeCapabilities, decodeSelection, decodeState} = require('../src/main/gstreamer-protocol');

const invalid = {code: 'STILL_GSTREAMER_PROTOCOL'};
const playing = {token: 2, epoch: 3, state: 'playing', positionNs: 0, durationNs: -1, released: false};

test('capability negotiation ignores unknown versions but rejects malformed values', () => {
  const negotiated = decodeCapabilities({gaplessRefill: true, submittedSignalPath: 2, pcmProcessing: 1});
  assert.equal(negotiated.gaplessRefill, false);
  assert.equal(negotiated.submittedSignalPath, 0);
  assert.equal(negotiated.pcmProcessing, 1);
  assert.equal(decodeCapabilities({gapless: true, gaplessRefill: true}).gaplessRefill, true);
  assert.throws(() => decodeCapabilities({gapless: 1}), invalid);
  assert.throws(() => decodeCapabilities({submittedSignalPath: '1'}), invalid);
});

test('output identities are unique and exclusive flags must match the route', () => {
  const device = {id: 'dac', name: 'DAC', mode: 'wasapi-exclusive', exclusive: true, device: 'fixture'};
  assert.equal(decodeSelection([device])[0].configuredExclusive, true);
  assert.throws(() => decodeSelection([device, {...device}]), invalid);
  assert.throws(() => decodeSelection([{...device, exclusive: false}]), invalid);
  assert.throws(() => decodeSelection([{...device, mode: 'unknown'}]), invalid);
});

test('submitted evidence must be negotiated and belong to the active token and epoch', () => {
  const negotiated = decodeCapabilities({submittedSignalPath: 1});
  const state = submittedSignalPath => ({...playing, submittedSignalPath});
  const incomplete = {token: 2, epoch: 3};
  assert.equal(decodeState(state(incomplete), decodeCapabilities()).submittedSignalPath, null);
  assert.equal(decodeState(state({token: 1, epoch: 3}), negotiated).submittedSignalPath, null);
  assert.equal(decodeState(state({token: 2, epoch: 1}), negotiated).submittedSignalPath, null);
  assert.throws(() => decodeState(state(incomplete), negotiated), invalid);
});

test('v1 output health is optional, epoch-bound and lossless across the entire unsigned 64-bit range', () => {
  const negotiated = decodeCapabilities({outputHealth: 1});
  const sample = {token: 2, epoch: 3, wasapiMode: 'event', state: 'running', submittedFrames: '18446744073709551615',
    unexpectedZeroFillFrames: '9007199254740993', xrunCount: '1', driverTimeouts: '0'};
  const read = (overrides, caps = negotiated) => decodeState({...playing, outputHealth: {...sample, ...overrides}}, caps).outputHealth;
  assert.equal(read({}, decodeCapabilities()), null);
  assert.equal(read({}, decodeCapabilities({outputHealth: 2})), null);
  assert.throws(() => decodeCapabilities({outputHealth: true}), invalid);
  assert.equal(read({token: 1}), null);
  assert.equal(read({epoch: 2}), null);
  assert.equal(read({}).submittedFrames, sample.submittedFrames);
  assert.equal(read({}).unexpectedZeroFillFrames, sample.unexpectedZeroFillFrames);
  assert.equal(read({}).driverTimeouts, '0');
  assert.equal(read({wasapiMode: 'push', driverTimeouts: null}).driverTimeouts, null);
  assert.equal(read({state: 'priming', driverTimeouts: null}).driverTimeouts, null);
  for (const submittedFrames of [0, -1, null, '00', '-1', '1.1', '1e3', '18446744073709551616'])
    assert.throws(() => read({submittedFrames}), invalid);
  for (const bad of [{wasapiMode: 'push'}, {wasapiMode: 'default'}, {state: 'busy'}, {xrunCount: 1}, {driverTimeouts: 0}])
    assert.throws(() => read(bad), invalid);
});

test('active playback cannot report a released device or a zero token', () => {
  for (const state of ['playing', 'paused']) {
    assert.throws(() => decodeState({...playing, state, released: true}, decodeCapabilities()), invalid);
    assert.throws(() => decodeState({...playing, state, token: 0}, decodeCapabilities()), invalid);
  }
});
