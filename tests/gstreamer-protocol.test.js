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

test('dspGapless capability accepts 0 or 1, defaults to 0, and rejects invalid types or out-of-range numbers', () => {
  assert.equal(decodeCapabilities().dspGapless, 0);
  assert.equal(decodeCapabilities({}).dspGapless, 0);
  assert.equal(decodeCapabilities({dspGapless: 0}).dspGapless, 0);
  assert.equal(decodeCapabilities({dspGapless: 1}).dspGapless, 1);
  for (const bad of [true, false, '1', '0', -1, 2, 1.5, NaN, null, {}]) {
    assert.throws(() => decodeCapabilities({dspGapless: bad}), invalid);
  }
});

test('abLoop capability accepts 0 or 1, defaults to 0, and rejects invalid types or out-of-range numbers', () => {
  assert.equal(decodeCapabilities().abLoop, 0);
  assert.equal(decodeCapabilities({}).abLoop, 0);
  assert.equal(decodeCapabilities({abLoop: 0}).abLoop, 0);
  assert.equal(decodeCapabilities({abLoop: 1}).abLoop, 1);
  for (const bad of [true, false, '1', '0', -1, 2, 1.5, NaN, null, {}]) {
    assert.throws(() => decodeCapabilities({abLoop: bad}), invalid);
  }
});

test('pcm filter capabilities default to 0 and accept only the integers 0 and 1', () => {
  const absent = decodeCapabilities();
  assert.equal(absent.pcmFilterPlan, 0);
  assert.equal(absent.filteredScan, 0);
  assert.equal(absent.peakGuard, 0);
  assert.equal(decodeCapabilities({}).pcmFilterPlan, 0);
  const ready = decodeCapabilities({pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1, pcmProcessing: 1});
  assert.equal(ready.pcmFilterPlan, 1);
  assert.equal(ready.filteredScan, 1);
  assert.equal(ready.peakGuard, 1);
  for (const key of ['pcmFilterPlan', 'filteredScan', 'peakGuard']) {
    for (const bad of [true, false, '1', '0', -1, 2, 1.5, NaN, null, {}]) {
      assert.throws(() => decodeCapabilities({[key]: bad}), invalid);
    }
  }
});

test('abLoop snapshot decoding validates phases, bounded integers, u64 strings and preserves existing guards', () => {
  const negotiated = decodeCapabilities({abLoop: 1});
  const baseLoop = {
    phase: 'active',
    commandSeq: 3,
    aFrame: 24000,
    bFrame: 48000,
    crossfadeFrames: 480,
    effectivePeriodFrames: 23520,
    logicalFrame: 30000,
    outputFrames: '9007199254740993',
    commitFrame: 47520
  };
  assert.equal(decodeState({...playing, abLoop: baseLoop}, decodeCapabilities()).abLoop, null);
  assert.equal(decodeState({...playing, abLoop: null}, negotiated).abLoop, null);

  const decoded = decodeState({...playing, abLoop: {...baseLoop, sampleRate: 48000, lastErrorCode: 'AB_LOOP_TOO_LATE'}}, negotiated).abLoop;
  assert.equal(decoded.phase, 'active');
  assert.equal(decoded.commandSeq, 3);
  assert.equal(decoded.outputFrames, '9007199254740993');
  assert.equal(decoded.sampleRate, 48000);
  assert.equal(decoded.lastErrorCode, 'AB_LOOP_TOO_LATE');

  // Optional > MAX_SAFE_INTEGER decimal strings allowed for frame/counter fields
  const wide = decodeState({...playing, abLoop: {
    ...baseLoop,
    commandSeq: '9007199254740995',
    aFrame: '9007199254740994',
    bFrame: '18446744073709551615',
    crossfadeFrames: '480',
    effectivePeriodFrames: '9007199254740993',
    logicalFrame: '9007199254740994',
    outputFrames: '18446744073709551615',
    commitFrame: '18446744073709551135'
  }}, negotiated).abLoop;
  assert.equal(wide.bFrame, '18446744073709551615');
  assert.equal(wide.outputFrames, '18446744073709551615');
  assert.equal(wide.sampleRate, null);
  assert.equal(wide.lastErrorCode, null);

  // Invalid phases, numbers, strings, or active loop on stopped state rejected
  for (const bad of [
    {phase: 'unknown'},
    {commandSeq: -1},
    {commandSeq: 1.5},
    {commandSeq: '18446744073709551616'},
    {aFrame: -1},
    {bFrame: '00'},
    {crossfadeFrames: null},
    {effectivePeriodFrames: true},
    {outputFrames: 0},
    {outputFrames: '18446744073709551616'},
    {outputFrames: '-1'},
    {commitFrame: 'bad'},
    {sampleRate: 0},
    {sampleRate: 768001},
    {lastErrorCode: 'bad code with spaces'}
  ]) {
    assert.throws(() => decodeState({...playing, abLoop: {...baseLoop, ...bad}}, negotiated), invalid);
  }
  assert.throws(() => decodeState({...playing, state: 'stopped', released: true, abLoop: baseLoop}, negotiated), invalid);
  assert.equal(decodeState({...playing, state: 'stopped', released: true, abLoop: {...baseLoop, phase: 'off', aFrame: null, bFrame: null, commitFrame: null}}, negotiated).abLoop.phase, 'off');
  assert.throws(() => decodeState({...playing, released: true, abLoop: baseLoop}, negotiated), invalid);
});
