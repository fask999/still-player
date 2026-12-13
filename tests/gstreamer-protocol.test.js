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

test('active playback cannot report a released device or a zero token', () => {
  for (const state of ['playing', 'paused']) {
    assert.throws(() => decodeState({...playing, state, released: true}, decodeCapabilities()), invalid);
    assert.throws(() => decodeState({...playing, state, token: 0}, decodeCapabilities()), invalid);
  }
});
