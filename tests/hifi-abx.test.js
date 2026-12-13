'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createAbxService, binomialTail} = require('../src/main/hifi-abx');

const routeKey = 'private-endpoint-32in32:event:pcm:q10';
const range = Object.freeze({startFrame: 0, endFrame: 14700});
const sources = {a: {path: 'private-source-amber.wav'}, b: {path: 'private-source-indigo.flac'}};
const startInput = {...sources, range, trials: 3};

function fixture({bits = [0, 1, 1], peakLimitDbfs = -60, targetRate = 44100, ...behavior} = {}) {
  const events = [];
  const assets = {a: {path: 'private-asset-amber.wav'}, b: {path: 'private-asset-indigo.wav'}};
  let drawn = 0;
  const service = createAbxService({
    peakLimitDbfs,
    chooseX() {return bits[drawn++ % bits.length];},
    async analyzePair(input) {
      const {a, b, range: selected} = input;
      const frameCount = selected.endFrame - selected.startFrame;
      const measurement = {profile: `gst-pcm-v1:f64:q10:${targetRate}`, rate: targetRate,
        resampled: targetRate !== 44100, gstreamer: '1.28.9', truePeakOversample: 4};
      const clip = source => ({source, sampleRate: 44100, channels: 2, channelLayout: 'FL,FR',
        range: selected, frameCount, measurement: {...measurement}});
      const analysis = {alignment: 'aligned', offsetFrames: 0, routeKey,
        previewFrameCount: Math.round(frameCount * targetRate / 44100),
        a: {...clip(a), truePeakDbtp: -20, integratedLufs: -18},
        b: {...clip(b), truePeakDbtp: -25, integratedLufs: -26}};
      events.push(['analyze', input]);
      return behavior.analyze ? behavior.analyze(analysis, input) : analysis;
    },
    async preparePair(input) {
      events.push(['prepare', input]);
      const clip = label => ({asset: assets[label], routeKey, peakDbfs: -62, frameCount: input.previewFrameCount});
      const pair = {a: clip('a'), b: clip('b'), dispose() {events.push(['dispose']);}};
      return behavior.prepare ? behavior.prepare(pair, input) : pair;
    },
    async acquireOutput({leaseId, signal}) {
      events.push(['acquire', leaseId]);
      const lease = {
        leaseId,
        normalReleased: true,
        async play(input) {
          events.push(['play', input]);
          const proof = {operationId: input.operationId, routeKey: input.routeKey, started: true};
          return behavior.play ? behavior.play(proof, input) : proof;
        },
        async stop({operationId}) {
          events.push(['stop', operationId]);
          const proof = {operationId, released: true};
          return behavior.stop ? behavior.stop(proof) : proof;
        },
        async release({leaseId: id}) {
          events.push(['release', id]);
          const proof = {leaseId: id, released: true};
          return behavior.release ? behavior.release(proof) : proof;
        }
      };
      return behavior.acquire ? behavior.acquire(lease, signal) : lease;
    }
  });
  const order = () => events.map(([event]) => event);
  const plays = () => events.filter(([event]) => event === 'play').map(([, input]) => input);
  return {service, events, assets, order, plays, draws: () => drawn};
}

function expectedActive(sessionId, trial, levelMatch = 'original') {
  return {status: 'active', sessionId, plannedTrials: 3, answered: trial - 1, trial, levelMatch};
}

test('IPC projections stay identical under different X assignments until a released result', async t => {
  const outputs = [];
  for (const bits of [[0, 1, 1], [1, 0, 0]]) {
    const {service, assets, plays, draws} = fixture({bits});
    const start = await service.start(startInput);
    const {sessionId} = start;
    const publicEvents = [];
    const record = value => publicEvents.push({...value, sessionId: 'public-session'});
    assert.deepEqual(start, expectedActive(sessionId, 1));
    record(start);
    for (const trial of [1, 2, 3]) {
      for (const choice of ['A', 'B', 'X']) {
        const ack = service.preview({sessionId, trial, choice});
        assert.deepEqual(ack, {sessionId, trial, accepted: true});
        record(ack);
        record(service.state());
      }
      record(service.answer({sessionId, trial, choice: 'A'}));
    }
    const result = (await service.finish(sessionId)).result;
    assert.equal(draws(), 3);
    assert.equal(result.kind, 'formal');
    assert.equal(result.plannedTrials, 3);
    assert.equal(result.completedTrials, 3);
    assert.deepEqual(result.trials, bits.map((bit, index) => ({
      trial: index + 1, answer: 'A', x: bit ? 'B' : 'A', correct: bit === 0
    })));
    const expectedCorrect = bits.filter(bit => bit === 0).length;
    assert.equal(result.correctCount, expectedCorrect);
    assert.equal(result.pValue, expectedCorrect === 1 ? 7 / 8 : 1 / 2);
    assert.deepEqual(plays().map(({asset}) => asset),
      bits.flatMap(bit => [assets.a, assets.b, bit ? assets.b : assets.a]));
    t.diagnostic(JSON.stringify(result));
    result.trials[0].x = 'mutated outside service';
    assert.equal(service.state().result.trials[0].x, bits[0] ? 'B' : 'A');
    outputs.push(publicEvents);
  }
  assert.deepEqual(outputs[0], outputs[1]);
  assert.doesNotMatch(JSON.stringify(outputs), /source-|asset-|endpoint|operationId|leaseId|peak|spectrum|correct|pValue|result/);
  t.diagnostic(JSON.stringify(outputs[0]));
});

test('waits for each exact stop proof before the next privately started clip', async () => {
  const playing = Promise.withResolvers(), firstPlayAck = Promise.withResolvers();
  const stopping = Promise.withResolvers(), stopAck = Promise.withResolvers();
  let firstOperation;
  const {service, plays, order} = fixture({
    play(proof) {
      if (firstOperation) return proof;
      firstOperation = proof.operationId;
      playing.resolve();
      return firstPlayAck.promise.then(() => proof);
    },
    stop(proof) {
      if (proof.operationId !== firstOperation) return proof;
      stopping.resolve();
      return stopAck.promise.then(() => proof);
    }
  });
  const {sessionId} = await service.start(startInput);
  for (const choice of ['A', 'B', 'X']) assert.equal(service.preview({sessionId, trial: 1, choice}).accepted, true);
  await playing.promise;
  assert.deepEqual(order(), ['analyze', 'prepare', 'acquire', 'play']);
  service.answer({sessionId, trial: 1, choice: 'A'});
  firstPlayAck.resolve();
  await stopping.promise;
  assert.equal(plays().length, 1);
  stopAck.resolve();
  const result = (await service.finish(sessionId)).result;
  assert.deepEqual(order(), ['analyze', 'prepare', 'acquire', 'play', 'stop', 'play', 'stop', 'play', 'stop', 'release', 'dispose']);
  assert.equal(new Set(plays().map(({operationId}) => operationId)).size, 3);
  assert.deepEqual(result.levels, {mode: 'original', commonTrimDb: -40, gainDb: {a: -40, b: -40}});
});

test('locks each answer immediately and marks early scoring as exploratory', async t => {
  const {service} = fixture();
  const {sessionId} = await service.start(startInput);
  assert.throws(() => service.answer({sessionId, trial: 1, choice: 'A'}), {code: 'ABX_PREVIEW_REQUIRED'});
  service.preview({sessionId, trial: 1, choice: 'X'});
  assert.deepEqual(service.answer({sessionId, trial: 1, choice: 'A'}), expectedActive(sessionId, 2));
  assert.throws(() => service.answer({sessionId, trial: 1, choice: 'B'}), {code: 'ABX_STALE'});
  assert.throws(() => service.preview({sessionId, trial: 1, choice: 'X'}), {code: 'ABX_STALE'});
  const finished = await service.finish(sessionId);
  assert.deepEqual(finished.result, {
    kind: 'exploratory', plannedTrials: 3, completedTrials: 1, correctCount: 1, pValue: 1 / 2,
    levels: {mode: 'original', commonTrimDb: -40, gainDb: {a: -40, b: -40}},
    trials: [{trial: 1, answer: 'A', x: 'A', correct: true}]
  });
  t.diagnostic(JSON.stringify(finished.result));
  assert.deepEqual(await service.finish(sessionId), finished);
});

test('matches loudness by attenuation at the target SRC rate, then applies common safety trim', async () => {
  const {service, events} = fixture({targetRate: 48000});
  const {sessionId} = await service.start({...startInput, levelMatch: 'equal-loudness'});
  assert.deepEqual(service.state(), expectedActive(sessionId, 1, 'equal-loudness'));
  const [, prepared] = events.find(([event]) => event === 'prepare');
  assert.equal(prepared.a.measurement.profile, 'gst-pcm-v1:f64:q10:48000');
  assert.deepEqual(prepared.gainDb, {a: -43, b: -35});
  assert.equal(prepared.peakLimitDbfs, -60);
  assert.equal(prepared.previewFrameCount, 16000);
  assert.deepEqual(prepared.range, range);
  const {result} = await service.finish(sessionId);
  assert.deepEqual(result.levels, {mode: 'equal-loudness', commonTrimDb: -35, gainDb: {a: -43, b: -35}});
  assert.equal(result.kind, 'exploratory');
  assert.equal(result.pValue, null);
  assert.deepEqual(result.trials, []);
});

test('keeps pinned original levels at unity when both peaks already fit the ceiling', async () => {
  const {service, events} = fixture({analyze(analysis) {
    analysis.a.truePeakDbtp = -66;
    analysis.b.truePeakDbtp = -Infinity;
    analysis.b.integratedLufs = null;
    return analysis;
  }});
  const {sessionId} = await service.start({...sources, range});
  assert.equal(service.state().plannedTrials, 16);
  assert.deepEqual(events.find(([event]) => event === 'prepare')[1].gainDb, {a: 0, b: 0});
  await service.cancel(sessionId);
});

test('rejects unsafe or noncomparable preflight before any draw or device acquisition', async t => {
  const cases = [
    ['offset', {analyze: a => ({...a, offsetFrames: 113})}, 'ABX_ALIGNMENT'],
    ['unresolved alignment', {analyze: a => ({...a, offsetFrames: null})}, 'ABX_ALIGNMENT'],
    ['layout', {analyze: a => ({...a, b: {...a.b, channelLayout: 'FR,FL'}})}, 'ABX_ALIGNMENT'],
    ['source rate', {analyze: a => ({...a, b: {...a.b, sampleRate: 48000}})}, 'ABX_ALIGNMENT'],
    ['window bounds', {analyze: a => ({...a, b: {...a.b, range: {startFrame: 1, endFrame: 14701}}})}, 'ABX_ALIGNMENT'],
    ['window count', {analyze: a => ({...a, b: {...a.b, frameCount: 14699}})}, 'ABX_ALIGNMENT'],
    ['missing peak', {analyze: a => ({...a, b: {...a.b, truePeakDbtp: null}})}, 'ABX_PREFLIGHT_FAILED'],
    ['wrong actual profile', {analyze: a => ({...a, b: {...a.b, measurement: {...a.b.measurement, profile: 'q4'}}})}, 'ABX_PREFLIGHT_FAILED'],
    ['missing loudness', {analyze: a => ({...a, a: {...a.a, integratedLufs: null}})}, 'ABX_LEVEL_MATCH'],
    ['different route', {prepare: p => ({...p, b: {...p.b, routeKey: 'different-output'}})}, 'ABX_PREFLIGHT_FAILED'],
    ['different output frame count', {prepare: p => ({...p, b: {...p.b, frameCount: 14699}})}, 'ABX_PREFLIGHT_FAILED'],
    ['post-route peak exceeds ceiling', {prepare: p => ({...p, b: {...p.b, peakDbfs: -59.999}})}, 'ABX_PREFLIGHT_FAILED'],
    ['unknown peak', {prepare: p => ({...p, b: {...p.b, peakDbfs: NaN}})}, 'ABX_PREFLIGHT_FAILED']
  ];
  for (const [name, behavior, code] of cases) {
    await t.test(name, async () => {
      const {service, order, draws} = fixture(behavior);
      await assert.rejects(service.start({...startInput, levelMatch: 'equal-loudness'}), {code});
      assert.deepEqual(service.state(), {status: 'idle'});
      assert.equal(draws(), 0);
      assert.deepEqual(order(), behavior.prepare ? ['analyze', 'prepare', 'dispose'] : ['analyze']);
    });
  }
});

test('aborts pending playback, drains the old lease, and only then allows the next session', async () => {
  const playing = Promise.withResolvers(), lateAck = Promise.withResolvers();
  const releasing = Promise.withResolvers(), releaseAck = Promise.withResolvers();
  const {service, order, plays} = fixture({
    async play(proof, {signal}) {
      playing.resolve(signal);
      await lateAck.promise;
      return proof;
    },
    async release(proof) {
      releasing.resolve();
      await releaseAck.promise;
      return proof;
    }
  });
  const {sessionId} = await service.start(startInput);
  service.preview({sessionId, trial: 1, choice: 'X'});
  const signal = await playing.promise;
  service.preview({sessionId, trial: 1, choice: 'B'});
  const cancelled = service.cancel(sessionId);
  assert.equal(signal.aborted, true);
  await assert.rejects(service.start(startInput), {code: 'ABX_BUSY'});
  lateAck.resolve();
  await releasing.promise;
  assert.equal(plays().length, 1);
  assert.equal(service.state().status, 'closing');
  assert.equal(order().includes('dispose'), false);
  releaseAck.resolve();
  assert.deepEqual(await cancelled, {released: true});
  assert.equal(order().at(-1), 'dispose');
  const next = await service.start(startInput);
  assert.notEqual(next.sessionId, sessionId);
  assert.throws(() => service.preview({sessionId, trial: 1, choice: 'X'}), {code: 'ABX_STALE'});
  assert.throws(() => service.answer({sessionId, trial: 1, choice: 'A'}), {code: 'ABX_STALE'});
  await service.cancel(next.sessionId);
});

test('normal preemption drains a lease granted after cancellation without starting the clip', async () => {
  const acquiring = Promise.withResolvers(), lateLease = Promise.withResolvers();
  const {service, order} = fixture({async acquire(lease, signal) {
    acquiring.resolve(signal);
    await lateLease.promise;
    return lease;
  }});
  const {sessionId} = await service.start(startInput);
  service.preview({sessionId, trial: 1, choice: 'X'});
  const signal = await acquiring.promise;
  const normalCanStart = service.preempt();
  assert.equal(signal.aborted, true);
  lateLease.resolve();
  assert.deepEqual(await normalCanStart, {released: true});
  assert.deepEqual(order(), ['analyze', 'prepare', 'acquire', 'release', 'dispose']);
  assert.deepEqual(service.state(), {status: 'idle'});
});

test('preemption during preparation disposes a late asset pair before clearing the session', async () => {
  const preparing = Promise.withResolvers(), latePair = Promise.withResolvers();
  const {service, order, draws} = fixture({async prepare(pair, {signal}) {
    preparing.resolve(signal);
    await latePair.promise;
    return pair;
  }});
  const starting = service.start(startInput);
  const rejected = assert.rejects(starting, {code: 'ABX_STALE'});
  const signal = await preparing.promise;
  const preempting = service.preempt();
  assert.equal(signal.aborted, true);
  latePair.resolve();
  await Promise.all([preempting, rejected]);
  assert.deepEqual(order(), ['analyze', 'prepare', 'dispose']);
  assert.deepEqual(service.state(), {status: 'idle'});
  assert.equal(draws(), 0);
});

test('does not accept previous-session play or release receipts for a new session', async () => {
  let earlyPlay, earlyRelease, staleRelease = false;
  const {service, order} = fixture({
    play(proof) {earlyPlay ??= proof; return earlyPlay;},
    release(proof) {earlyRelease ??= proof; return staleRelease ? earlyRelease : proof;}
  });
  const first = await service.start({...startInput, trials: 1});
  service.preview({sessionId: first.sessionId, trial: 1, choice: 'X'});
  service.answer({sessionId: first.sessionId, trial: 1, choice: 'A'});
  assert.equal((await service.finish(first.sessionId)).result.correctCount, 1);
  const second = await service.start(startInput);
  staleRelease = true;
  service.preview({sessionId: second.sessionId, trial: 1, choice: 'X'});
  service.answer({sessionId: second.sessionId, trial: 1, choice: 'A'});
  await assert.rejects(service.finish(second.sessionId), {code: 'ABX_RELEASE_UNVERIFIED'});
  await assert.rejects(service.start(startInput), {code: 'ABX_BUSY'});
  assert.equal(order().filter(event => event === 'dispose').length, 1);
  staleRelease = false;
  await assert.rejects(service.finish(second.sessionId), {code: 'ABX_PREVIEW_FAILED'});
  assert.equal(service.state().status, 'failed');
  assert.equal(Object.hasOwn(service.state(), 'result'), false);
});

test('rejects a stale clip stop and keeps the output fenced until confirmed release', async () => {
  let canRelease = false;
  const {service, plays, order} = fixture({
    stop(proof) {return {...proof, operationId: 'stale-operation'};},
    release(proof) {return {...proof, released: canRelease};}
  });
  const {sessionId} = await service.start(startInput);
  service.preview({sessionId, trial: 1, choice: 'A'});
  service.preview({sessionId, trial: 1, choice: 'X'});
  service.answer({sessionId, trial: 1, choice: 'A'});
  await assert.rejects(service.finish(sessionId), {code: 'ABX_RELEASE_UNVERIFIED'});
  await assert.rejects(service.preempt(), {code: 'ABX_RELEASE_UNVERIFIED'});
  assert.equal(plays().length, 1);
  assert.equal(order().includes('dispose'), false);
  canRelease = true;
  assert.deepEqual(await service.preempt(), {released: true});
  assert.deepEqual(service.state(), {status: 'idle'});
});

test('hides the preview exception and keeps pre-answer state neutral', async () => {
  const failedPlay = Promise.withResolvers();
  const {service} = fixture({play() {
    failedPlay.resolve();
    throw new Error('private-source-amber.wav endpoint token 42');
  }});
  const {sessionId} = await service.start(startInput);
  assert.deepEqual(service.preview({sessionId, trial: 1, choice: 'X'}), {sessionId, trial: 1, accepted: true});
  await failedPlay.promise;
  assert.deepEqual(service.state(), expectedActive(sessionId, 1));
  assert.deepEqual(service.answer({sessionId, trial: 1, choice: 'A'}), expectedActive(sessionId, 2));
  await assert.rejects(service.finish(sessionId), error => {
    assert.equal(error.code, 'ABX_PREVIEW_FAILED');
    assert.doesNotMatch(String(error.stack), /private-source|token 42/);
    return true;
  });
});

test('requires affirmative proof that the normal route was released before private play', async () => {
  const {service, plays, order} = fixture({acquire: lease => ({...lease, normalReleased: false})});
  const {sessionId} = await service.start(startInput);
  service.preview({sessionId, trial: 1, choice: 'X'});
  service.answer({sessionId, trial: 1, choice: 'A'});
  await assert.rejects(service.finish(sessionId), {code: 'ABX_PREVIEW_FAILED'});
  assert.equal(plays().length, 0);
  assert.deepEqual(order(), ['analyze', 'prepare', 'acquire', 'release', 'dispose']);
});

test('suppresses results for late native errors while still honoring actual release', async t => {
  for (const method of ['stop', 'release']) {
    await t.test(method, async () => {
      const {service, order} = fixture({[method]: proof => ({...proof, previewFailed: true})});
      const {sessionId} = await service.start(startInput);
      service.preview({sessionId, trial: 1, choice: 'X'});
      service.answer({sessionId, trial: 1, choice: 'A'});
      await assert.rejects(service.finish(sessionId), {code: 'ABX_PREVIEW_FAILED'});
      assert.equal(order().at(-1), 'dispose');
      assert.equal(service.state().status, 'failed');
      assert.equal(Object.hasOwn(service.state(), 'result'), false);
      assert.deepEqual(await service.preempt(), {released: true});
    });
  }
});

test('retains the closing session on asset cleanup failure without stopping the lease twice', async () => {
  let canDispose = false;
  const {service, order} = fixture({prepare(pair) {
    return {...pair, dispose() {
      if (!canDispose) throw new Error('private asset is still open');
      pair.dispose();
    }};
  }});
  const {sessionId} = await service.start(startInput);
  service.preview({sessionId, trial: 1, choice: 'X'});
  service.answer({sessionId, trial: 1, choice: 'A'});
  await assert.rejects(service.finish(sessionId), {code: 'ABX_RELEASE_UNVERIFIED'});
  assert.equal(service.state().status, 'closing');
  assert.equal(Object.hasOwn(service.state(), 'result'), false);
  await assert.rejects(service.start(startInput), {code: 'ABX_BUSY'});
  canDispose = true;
  assert.deepEqual(await service.preempt(), {released: true});
  assert.equal(order().filter(event => event === 'release').length, 1);
  assert.deepEqual(service.state(), {status: 'idle'});
});

test('matches exact one-sided binomial reference tails', async t => {
  const examples = [[0, 0, 1], [0, 16, 1], [1, 2, 3 / 4], [2, 2, 1 / 4], [8, 10, 56 / 1024],
    [12, 16, 2517 / 65536], [13, 16, 697 / 65536], [100, 100, 2 ** -100]];
  for (const [correct, trials, expected] of examples) assert.equal(binomialTail(correct, trials), expected);
  for (const args of [[4, 3], [1.5, 5], [0, 101], [-1, 10]]) assert.throws(() => binomialTail(...args), RangeError);
  t.diagnostic(JSON.stringify(examples.map(([correct, trials, pValue]) => ({correct, trials, pValue}))));
});
