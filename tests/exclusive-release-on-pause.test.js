'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const test = require('node:test');
const {createGStreamerService} = require('../src/main/gstreamer');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');

const NS = 1e9;
const shared = {id: 'default', name: 'System', mode: 'default', device: null, exclusive: false};
const dac = {id: 'wasapi:usb', name: 'USB DAC', mode: 'wasapi-exclusive', device: 'USB', exclusive: true};
const alsa = {id: 'alsa:hw:1', name: 'ALSA', mode: 'alsa-hw', device: 'hw:1', exclusive: true};
const decode = text => Buffer.from(text, 'base64').toString('utf8');
const pcm = {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'};
const capabilities = {signalPath: true, outputHealth: 1, dsdTransport: 1, pcmProcessing: 1,
  pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1, abLoop: 1};

function dsdState({token, epoch, released}, route) {
  const dop = route === 'dop';
  return {token, epoch, released, source: 'DSF', route, mode: dop ? 'event' : 'callback', bitRate: 2822400,
    channels: 2, endpointRate: dop ? 176400 : 2822400, validBits: dop ? 24 : 1, containerBits: dop ? 24 : 8,
    callbackBufferFrames: 512, asioSampleType: dop ? 0 : 32, lsbFirst: true, eos: false, channelMask: 3,
    sourceBitsSubmitted: '8192', transportFrames: '512', submissions: '1', firstSubmitQpc: '1', lastSubmitQpc: '2',
    releaseQpc: released ? '3' : '0', qpcFrequency: '10000000', firstPayload: ''};
}

// The clock advances independently of JS. Only a stop/quit reply exposes finalNs.
function ownedChild() {
  const outputs = [shared, dac, alsa], commands = [], opens = [];
  const state = {token: 0, epoch: 0, state: 'stopped', released: true, positionNs: 0, durationNs: -1};
  const controls = {finalNs: null, failStop: false, eosBeforeStop: false, holdVolume: null, holdOutputs: null, holdOpen: null};
  let emitEvent = null;
  function spawnImpl() {
    const child = new EventEmitter();
    child.pid = 9100;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const exit = () => child.emit('exit', 0, null);
    child.kill = () => {queueMicrotask(exit); return true;};
    let route;
    child.stdin = new Writable({write(buffer, _, done) {
      const [id, name, ...args] = buffer.toString().trimEnd().split('\t');
      commands.push(name);
      const reply = payload => child.stdout.write(JSON.stringify({id: Number(id), ok: true, ...payload}) + '\n');
      emitEvent = payload => child.stdout.write(JSON.stringify(payload) + '\n');
      queueMicrotask(() => {
        if (name === 'hello') return reply({protocol: 1, gstreamerVersion: '1.28', capabilities});
        if (name === 'outputs') {
          const finish = () => reply({outputs});
          if (typeof controls.holdOutputs === 'function') {
            controls.holdOutputs(finish);
            return;
          }
          return finish();
        }
        if (name === 'open') {
          const finishOpen = () => {
            opens.push(args);
            const output = outputs.find(row => row.id === decode(args[4]));
            const wire = args.find(arg => arg.startsWith('dsd='));
            route = wire && decode(wire.slice(4)).split('|')[0];
            Object.assign(state, {token: Number(args[0]), epoch: state.epoch + 1, state: 'playing', released: false,
              positionNs: Number(args[2]), durationNs: 90 * NS, signalPath: route ? null : {
                mode: output.mode, source: pcm, output: pcm, hardware: null, volume: Number(args[5])}});
            reply({...state, dsdTransport: route ? dsdState(state, route) : null});
          };
          if (typeof controls.holdOpen === 'function') {
            controls.holdOpen(finishOpen);
            return;
          }
          finishOpen();
          return;
        } else if (name === 'stop' || name === 'quit') {
          if (name === 'stop' && controls.failStop) return reply({ok: false, code: 'RELEASE_FAILED', message: 'busy', released: false});
          if (name === 'stop' && controls.eosBeforeStop) {
            controls.eosBeforeStop = false;
            child.stdout.write(JSON.stringify({event: 'end', token: state.token, epoch: ++state.epoch, released: true}) + '\n');
          }
          Object.assign(state, {state: 'stopped', epoch: state.epoch + 1, released: true,
            positionNs: controls.finalNs ?? state.positionNs, signalPath: null});
        } else if (name === 'pause' || name === 'resume') {
          state.state = name === 'pause' ? 'paused' : 'playing'; state.epoch++;
        } else if (name === 'volume') {
          const finish = () => {
            if (state.signalPath) state.signalPath = {...state.signalPath, volume: Number(args[0])};
            state.epoch++;
            reply({...state, dsdTransport: route ? dsdState(state, route) : null});
          };
          if (typeof controls.holdVolume === 'function') {
            controls.holdVolume(finish);
            return;
          }
          finish();
          return;
        } else if (name !== 'state') return reply({ok: false, code: 'UNEXPECTED_COMMAND', message: name, released: false});
        reply({...state, dsdTransport: route ? dsdState(state, route) : null});
        if (name === 'quit') queueMicrotask(exit);
      });
      done();
    }});
    return child;
  }
  return {spawnImpl, controls, outputs, commands, opens, state, emitEnd() {
    Object.assign(state, {state: 'stopped', epoch: state.epoch + 1, released: true, signalPath: null});
    emitEvent?.({event: 'end', token: state.token, epoch: state.epoch, released: true});
  }};
}

async function fixture(t, {output = dac, dsd, filter, resumeBookmark, cue = false} = {}) {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-exclusive-'));
  const native = ownedChild();
  const track = {id: 'first', path: path.join(dataDir, dsd ? 'music.dsf' : cue ? 'music.cue' : 'music.wav'), subsong: cue ? 1 : 0};
  const other = {id: 'second', path: path.join(dataDir, 'second.wav')};
  const startNs = cue ? 10 * NS : 0;
  const segment = {path: cue ? path.join(dataDir, 'music.flac') : track.path, startNs,
    stopNs: cue ? 30 * NS : -1, witness: '5:123:456:123:456'};
  const write = (name, value) => fs.writeFile(path.join(dataDir, name), JSON.stringify(value));
  if (dsd) {
    const endpoint = dsd === 'dop' ? {bitRate: 2822400, wasapiMode: 'event', containerBits: 24}
      : {driver: 'USB DAC', clsid: '{12345678-1234-1234-1234-123456789abc}'};
    await write('gstreamer-dsd-endpoints.json', {version: 1, routes: [{deviceId: output.id, mode: dsd, ...endpoint}]});
  }
  let analysis;
  if (filter) {
    const rateRules = filter === 'src' ? [{deviceId: dac.id, sourceRate: 44100, mode: 'fixed', targetRate: 96000}] : [];
    await write('gstreamer-audio-preferences.json', {version: 1, precisionPolicy: 'preserve', pcm: {version: 1, rateRules,
      loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}}});
    await write('gstreamer-peq-presets.json', {version: 1, enabled: true,
      presets: [{id: 'pr45-pk-preset-1', name: 'PR45 PK', preampDb: -6, bands: [{type: 'PK', fc: 1000, gainDb: 6, q: 2}]}],
      bindings: [{deviceId: dac.id, profileName: 'DX5', presetId: 'pr45-pk-preset-1', enabled: true}]});
    const stateBase64 = Buffer.alloc(32).toString('base64');
    analysis = {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}}),
      analyze: async (_, {fresh}) => ({cacheDomain: 'filtered-pcm-v2', measurement: {scope: 'track', cacheDomain: 'filtered-pcm-v2'},
        samplePeak: 0.4, truePeak: 0.4, effectiveTruePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -20,
        checkpoints: filter === 'same' || (filter === 'refresh' && fresh) ? [{frame: 0, stateBase64}, {frame: 44100, stateBase64}] : null})
    };
  }
  const service = createGStreamerService({dataDir, executable: path.join(dataDir, 'mock-helper'), spawnImpl: native.spawnImpl,
    resolveLocation: item => item.id === track.id ? segment : {path: item.path, startNs: 0, stopNs: -1},
    analysis, trustedLoudnessCache: {}, resumeBookmark, commandTimeoutMs: 800, exitTimeoutMs: 100});
  t.after(async () => {
    try {await service.close();} finally {await fs.rm(dataDir, {recursive: true, force: true});}
  });
  await service.selectOutput(output.id);
  if (dsd) await service.setAudioPreferences({dsdMode: dsd, confirmFullScaleDsd: true});
  const playing = await service.play([track, other]);
  native.commands.length = 0;
  return {service, playing, track, other, segment, dataDir, ...native};
}

const bookmarks = (observe, drain = async () => {}) => ({observe, drain, clear() {}, deferProgress() {}});

test('WASAPI pause releases once, keeps the CUE occurrence, latch, queue and bookmark, and seeks without IPC', async t => {
  const saved = [];
  const {service, commands, controls, opens, playing, other, dataDir} = await fixture(t, {cue: true,
    resumeBookmark: bookmarks((sample, reason) => saved.push([reason, sample.state, sample.position]))});
  await service.queueAdd([other]);
  await service.setEndLatch({mode: 'track', playbackOccurrence: playing.playbackOccurrence});
  const context = service.playbackContext();
  controls.finalNs = 12_345_678_901;
  const paused = await service.pause();
  assert.deepEqual(commands, ['stop']);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.position, 2.345678901);
  assert.equal(paused.duration, 20);
  assert.equal(paused.playbackOccurrence, playing.playbackOccurrence);
  assert.deepEqual(paused.currentTrack, playing.currentTrack);
  assert.deepEqual(paused.playbackList, playing.playbackList);
  assert.deepEqual(paused.outputHealth, {...playing.outputHealth, status: 'paused'});
  assert.equal(paused.endLatch.state, 'armed');
  assert.equal(paused.endLatch.canArmTrack, true);
  assert.deepEqual(service.playbackContext(), context);
  for (const key of ['signalPath', 'submittedSignalPath', 'pcmProcessing', 'dsdTransport']) assert.equal(paused[key], null);
  const details = await service.audioDetails();
  assert.equal(details.active, null);
  assert.equal(details.state, 'paused');
  assert.equal(details.released, true);
  assert.equal(details.releaseEvidence.kind, 'native-output-released');
  assert.equal(details.releaseEvidence.command, 'stop');
  await assert.rejects(service.seek({position: 1, playbackOccurrence: 'stale'}), {code: 'STILL_CONTEXT_CHANGED'});
  for (const target of [-1, NaN, 20.001]) await assert.rejects(service.seek(target));
  assert.equal((await service.seek({position: 4.125, playbackOccurrence: playing.playbackOccurrence})).state, 'paused');
  assert.equal((await service.setVolume(0.35)).volume, 0.35);
  const profiles = JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-volume.json'), 'utf8'));
  assert.equal(profiles.devices.find(row => row.id === dac.id).volume, 0.35);
  assert.equal((await service.getState()).position, 4.125);
  assert.equal((await service.pause()).state, 'paused');
  assert.deepEqual(saved, [['pause', 'paused', 2.345678901], ['pause', 'paused', 4.125]]);
  assert.deepEqual(commands, ['stop']);
  const resumed = await service.resume();
  assert.deepEqual(commands, ['stop', 'outputs', 'open']);
  assert.equal(resumed.state, 'playing');
  assert.equal(resumed.position, 4.125);
  assert.deepEqual(resumed.playbackList, playing.playbackList);
  assert.equal(resumed.endLatch.state, 'armed');
  assert.equal(service.queueList().items.length, 1);
  assert.deepEqual(opens[1].slice(2, 4), ['14125000000', '30000000000']);
  assert.equal(opens[1][5], '0.35');
  assert.equal(opens[1].includes('paused=1'), false);
});

for (const [name, output, dsd] of [['ALSA', alsa], ['DoP', dac, 'dop'], ['ASIO', dac, 'asio-native']]) {
  test(`${name} toggle releases immediately and reopens at the final nanosecond`, async t => {
    const {service, controls, commands, opens, playing} = await fixture(t, {output, dsd});
    if (dsd) assert.equal(playing.dsdTransport.route, dsd);
    controls.finalNs = 5_000_000_123;
    const paused = await service.toggle();
    assert.equal(paused.state, 'paused');
    assert.equal(paused.dsdTransport, null);
    assert.equal((await service.audioDetails()).released, true);
    assert.deepEqual(commands, ['stop']);
    const resumed = await service.toggle();
    assert.equal(resumed.state, 'playing');
    if (dsd) assert.equal(resumed.dsdTransport.route, dsd);
    assert.equal(Number(opens[1][2]), controls.finalNs);
    assert.deepEqual(commands, ['stop', 'outputs', 'open']);
  });
}

for (const filter of ['same', 'refresh', 'src', 'missing']) {
  test(`filtered hold uses verified sparse warmup or refuses unsafe resume: ${filter}`, async t => {
    const {service, controls, commands, opens, playing} = await fixture(t, {filter});
    assert.equal(playing.pcmPolicy.hasFilter, true);
    controls.finalNs = 1_250_000_000;
    const paused = await service.pause();
    assert.deepEqual(paused.pcmPolicy, playing.pcmPolicy);
    await service.seek(1.5);
    assert.deepEqual(commands, ['stop']);
    if (filter === 'src' || filter === 'missing') {
      await assert.rejects(service.resume(), {code: 'PCM_SEEK_REOPEN_REQUIRED'});
      assert.equal(opens.length, 1);
      assert.equal((await service.audioDetails()).released, true);
      const stillPaused = await service.getState();
      assert.equal(stillPaused.state, 'paused');
      assert.equal(stillPaused.position, 1.5);
      await assert.rejects(service.resume(), {code: 'PCM_SEEK_REOPEN_REQUIRED'});
      assert.equal((await service.getState()).state, 'paused');
      assert.equal((await service.audioDetails()).released, true);
    } else {
      assert.equal((await service.resume()).state, 'playing');
      assert.equal(Number(opens[1][2]), NS);
      const field = opens[1].find(arg => arg.startsWith('checkpoint='));
      assert.match(decode(field.slice('checkpoint='.length)), /^1\|44100\|66150\|/u);
    }
  });
}

test('unplugged DAC cannot silently resume on another endpoint and preserves paused position on reconnect', async t => {
  const {service, commands, outputs} = await fixture(t);
  await service.pause();
  await service.seek(21);
  outputs.splice(outputs.indexOf(dac), 1);
  await assert.rejects(service.resume(), {code: 'STILL_OUTPUT_DISCONNECTED'});
  assert.deepEqual(commands, ['stop', 'outputs']);
  outputs.push(dac);
  const resumed = await service.resume();
  assert.equal(resumed.state, 'playing');
  assert.equal(resumed.position, 21);
});

test('pause racing with EOS on exclusive output never auto-advances queued track or reacquires USB', async t => {
  const {service, commands, controls, other} = await fixture(t);
  service.queueAdd([other]);
  controls.eosBeforeStop = true;
  await assert.rejects(service.pause(), {code: 'STILL_CONTEXT_CHANGED'});
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal((await service.getState()).state, 'stopped');
  assert.equal((await service.audioDetails()).released, true);
  assert.equal(service.queueList().items.length, 1);
  assert.equal(commands.includes('open'), false);
});

test('out-of-range stop reply falls back to the last observed CUE position', async t => {
  const {service, controls, state} = await fixture(t, {cue: true});
  state.positionNs = 14 * NS;
  await service.getState();
  controls.finalNs = 31 * NS;
  assert.equal((await service.pause()).position, 4);
  assert.equal((await service.resume()).position, 4);
});

for (const action of ['stop', 'releaseOutput', 'close']) {
  test(`held ${action} never reopens, polls or issues a second hardware stop`, async t => {
    const saved = [];
    const {service, commands} = await fixture(t, {resumeBookmark: bookmarks(
      sample => saved.push(sample.position), async () => {saved.push('drain');})});
    await service.pause();
    await service.seek(7.5);
    const result = await service[action]();
    assert.deepEqual(saved, [0, 7.5]);
    assert.equal(result.released, true);
    if (action === 'close') {
      assert.equal(result.evidence.kind, 'owned-process-exit');
      assert.deepEqual(commands, ['stop', 'quit']);
    } else {
      assert.equal(result.evidence.command, 'stop');
      assert.deepEqual(commands, ['stop']);
      await assert.rejects(service.resume(), {code: 'STILL_CONTEXT_CHANGED'});
    }
  });
}

for (const action of ['pause', 'stop', 'close']) {
  test(`${action} obtains release and final position before slow bookmark IO`, {timeout: 5000}, async t => {
    let unblock, notify;
    const gate = new Promise(resolve => {unblock = resolve;});
    const writing = new Promise(resolve => {notify = resolve;});
    const order = [];
    const resumeBookmark = bookmarks((sample, reason) => {
      order.push('observe'); notify({sample, reason}); return gate;
    }, async () => {order.push('drain'); await gate;});
    const {service, commands, controls, state} = await fixture(t, {resumeBookmark});
    controls.finalNs = 18_765_432_101;
    const work = service[action]();
    try {
      const {sample, reason} = await writing;
      assert.equal(state.released, true);
      assert.deepEqual(commands, [action === 'close' ? 'quit' : 'stop']);
      assert.deepEqual(order, ['observe']);
      assert.equal(reason, action === 'close' ? 'quit' : action);
      assert.equal(sample.position, 18.765432101);
    } finally {unblock(); await work;}
    if (action !== 'pause') assert.deepEqual(order, ['observe', 'drain']);
  });
}

test('failed stop never becomes a successful pause', async t => {
  const {service, controls} = await fixture(t);
  controls.failStop = true;
  await assert.rejects(service.pause(), {code: 'RELEASE_FAILED'});
  assert.notEqual((await service.getState()).state, 'paused');
  await assert.rejects(service.resume());
});

test('held playlist navigation and library edits do not retain old track pointers', async t => {
  const {service, track, other} = await fixture(t);
  await service.pause();
  const {selectionToken} = service.playbackContext();
  assert.equal((await service.selectPlaybackContext({selectionToken, index: 1})).currentTrack.id, other.id);
  await service.pause();
  assert.equal((await service.previous()).currentTrack.id, track.id);
  await service.pause();
  assert.equal((await service.next()).currentTrack.id, other.id);
  await service.pause();
  await service.withLibraryEdit(async check => assert.equal(check(), true), new Set([other.id]));
  assert.equal((await service.getState()).currentTrack, null);
  await assert.rejects(service.resume(), {code: 'STILL_CONTEXT_CHANGED'});
});

test('resuming a queued occurrence does not pop a second queued track or lose the playlist cursor', async t => {
  const {service, other, track} = await fixture(t);
  await service.queueAdd([{...other, id: 'queued-one'}, {...track, id: 'queued-two'}]);
  assert.equal((await service.next()).currentTrack.id, 'queued-one');
  await service.pause();
  await service.seek(2);
  assert.equal((await service.resume()).currentTrack.id, 'queued-one');
  assert.equal(service.queueList().items.length, 1);
  assert.equal((await service.next()).currentTrack.id, 'queued-two');
  assert.equal((await service.next()).currentTrack.id, other.id);
});

test('new playback and output selection discard a released hold', async t => {
  const {service, other} = await fixture(t);
  await service.pause();
  await service.seek(8);
  const replacement = await service.play([other]);
  assert.equal(replacement.currentTrack.id, other.id);
  assert.equal(replacement.position, 0);
  await service.pause();
  await service.selectOutput(shared.id);
  await assert.rejects(service.resume(), {code: 'STILL_CONTEXT_CHANGED'});
  assert.equal((await service.getState()).state, 'stopped');
});

test('shared pause and resume continue using the existing pipeline', async t => {
  const {service, commands, playing, opens} = await fixture(t, {output: shared});
  const paused = await service.pause();
  assert.deepEqual(paused.signalPath, playing.signalPath);
  assert.equal((await service.audioDetails()).released, false);
  assert.equal((await service.resume()).playbackOccurrence, playing.playbackOccurrence);
  assert.deepEqual(commands, ['pause', 'state', 'resume']);
  assert.equal(opens.length, 1);
});

test('shutdown does not enqueue an A-B clear ahead of local.close()', async () => {
  const source = await fs.readFile(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const shutdown = source.slice(source.indexOf('const beginShutdown ='), source.indexOf('fatalCleanup = () => beginShutdown'));
  assert.match(shutdown, /local\.close\(\)/u);
  assert.doesNotMatch(shutdown, /revokeAbLoop|clear-ab-loop/u);
});

for (const method of ['pause', 'toggle']) {
  test(`coordinator ${method} while setVolume is in-flight blocks EOS auto-advance and never reacquires USB`, async t => {
    const {service, controls, opens, other, emitEnd} = await fixture(t);
    const coordinator = createPlaybackCoordinator({engines: {local: service}});
    t.after(async () => {await coordinator.close();});
    await service.queueAdd([{...other, id: 'queued-next'}]);
    const volumeDispatched = Promise.withResolvers();
    let releaseVolume;
    controls.holdVolume = finish => {
      releaseVolume = finish;
      volumeDispatched.resolve();
    };
    const volumeWork = coordinator.command('setVolume', 0.5).catch(() => {});
    await volumeDispatched.promise;
    const pauseWork = coordinator.command(method);
    emitEnd();
    releaseVolume();
    await volumeWork;
    const settled = await pauseWork;
    await new Promise(resolve => setTimeout(resolve, 40));
    const details = await service.audioDetails();
    assert.equal(settled.state, 'stopped');
    assert.equal(details.released, true);
    assert.equal(opens.length, 1);
    assert.equal(service.queueList().items.length, 1);
    assert.equal(service.queueList().items[0].id, 'queued-next');
  });
}

test('coordinator pause arriving after EOS while setVolume is in-flight cancels pending auto-advance', async t => {
  const {service, controls, opens, other, emitEnd} = await fixture(t);
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  t.after(async () => {await coordinator.close();});
  await service.queueAdd([{...other, id: 'queued-next'}]);
  const volumeDispatched = Promise.withResolvers();
  let releaseVolume;
  controls.holdVolume = finish => {
    releaseVolume = finish;
    volumeDispatched.resolve();
  };
  const volumeWork = coordinator.command('setVolume', 0.5).catch(() => {});
  await volumeDispatched.promise;
  emitEnd();
  await new Promise(resolve => setImmediate(resolve));
  const pauseWork = coordinator.command('pause');
  releaseVolume();
  await volumeWork;
  const settled = await pauseWork;
  await new Promise(resolve => setTimeout(resolve, 40));
  const details = await service.audioDetails();
  assert.equal(settled.state, 'stopped');
  assert.equal(details.released, true);
  assert.equal(opens.length, 1);
  assert.equal(service.queueList().items.length, 1);
  assert.equal(service.queueList().items[0].id, 'queued-next');
});

test('coordinator pause arriving while auto-advance is already preparing next track cancels it cleanly', async t => {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-exclusive-auto-'));
  const native = ownedChild();
  const track = {id: 'first', path: path.join(dataDir, 'music.wav'), subsong: 0};
  const other = {id: 'queued-next', path: path.join(dataDir, 'second.wav'), subsong: 0};
  const nextPreparing = Promise.withResolvers();
  let releaseNext;
  const service = createGStreamerService({
    dataDir,
    executable: path.join(dataDir, 'mock-helper'),
    spawnImpl: native.spawnImpl,
    resolveLocation: async item => {
      if (item.id === other.id) {
        nextPreparing.resolve();
        await new Promise(resolve => {releaseNext = resolve;});
      }
      return {path: item.path, startNs: 0, stopNs: -1};
    },
    commandTimeoutMs: 800,
    exitTimeoutMs: 100
  });
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  t.after(async () => {
    releaseNext?.();
    try {await coordinator.close();} finally {
      try {await service.close();} finally {await fs.rm(dataDir, {recursive: true, force: true});}
    }
  });
  await service.selectOutput(dac.id);
  await service.play([track]);
  await service.queueAdd([other]);
  native.emitEnd();
  await nextPreparing.promise;
  const pauseWork = coordinator.command('pause');
  releaseNext();
  const settled = await pauseWork;
  await new Promise(resolve => setTimeout(resolve, 40));
  const details = await service.audioDetails();
  assert.equal(settled.state, 'stopped');
  assert.equal(details.released, true);
  assert.equal(native.opens.length, 1);
  assert.equal(service.queueList().items.length, 1);
  assert.equal(service.queueList().items[0].id, other.id);
});

for (const second of ['toggle', 'pause', 'stop']) {
  test(`rapid toggle then ${second} while resume awaits outputs preserves hold or stops cleanly without open@0`, async t => {
    const {service, controls, opens} = await fixture(t);
    const coordinator = createPlaybackCoordinator({engines: {local: service}});
    t.after(async () => {await coordinator.close();});
    await coordinator.command('pause');
    await coordinator.command('seek', 21.125);
    const outputsDispatched = Promise.withResolvers();
    let releaseOutputs;
    controls.holdOutputs = finish => {
      controls.holdOutputs = null;
      releaseOutputs = finish;
      outputsDispatched.resolve();
    };
    const first = coordinator.command('toggle').catch(error => error);
    await outputsDispatched.promise;
    const followUp = coordinator.command(second);
    releaseOutputs();
    const firstResult = await first;
    assert.equal(firstResult?.code, 'STILL_CANCELLED');
    const settled = await followUp;
    const details = await service.audioDetails();
    assert.equal(opens.length, 1);
    assert.equal(details.released, true);
    if (second === 'stop') {
      assert.equal(settled.state, 'stopped');
    } else {
      assert.equal(settled.state, 'paused');
      assert.equal(settled.position, 21.125);
      const resumed = await coordinator.command('resume');
      assert.equal(resumed.state, 'playing');
      assert.equal(opens.length, 2);
      assert.equal(Number(opens[1][2]), 21_125_000_000);
    }
  });
}

for (const filter of ['src', 'missing']) {
  test(`rapid double toggle on filtered ${filter} hold never falls through to open@0`, async t => {
    const {service, controls, opens} = await fixture(t, {filter});
    const coordinator = createPlaybackCoordinator({engines: {local: service}});
    t.after(async () => {await coordinator.close();});
    await coordinator.command('pause');
    await coordinator.command('seek', 1.5);
    const outputsDispatched = Promise.withResolvers();
    let releaseOutputs;
    controls.holdOutputs = finish => {
      controls.holdOutputs = null;
      releaseOutputs = finish;
      outputsDispatched.resolve();
    };
    const first = coordinator.command('toggle').catch(error => error);
    await outputsDispatched.promise;
    const second = coordinator.command('toggle');
    releaseOutputs();
    const firstResult = await first;
    assert.equal(firstResult?.code, 'STILL_CANCELLED');
    const settled = await second;
    assert.equal(settled.state, 'paused');
    assert.equal(settled.position, 1.5);
    assert.equal(opens.length, 1);
    assert.equal((await service.audioDetails()).released, true);
    await assert.rejects(coordinator.command('resume'), {code: 'PCM_SEEK_REOPEN_REQUIRED'});
    assert.equal((await service.getState()).state, 'paused');
    assert.equal(opens.length, 1);
  });
}

for (const second of ['toggle', 'pause']) {
  test(`cancelling resume while native open is in-flight via ${second} preserves paused timeline, context and seek bookmark`, async t => {
    const saved = [];
    const {service, controls} = await fixture(t, {
      resumeBookmark: bookmarks((sample, reason) => saved.push({reason, state: sample.state, position: sample.position}))
    });
    const coordinator = createPlaybackCoordinator({engines: {local: service}});
    t.after(async () => {await coordinator.close();});
    await coordinator.command('pause');
    await coordinator.command('seek', 21.125);
    const openDispatched = Promise.withResolvers();
    let releaseOpen;
    controls.holdOpen = finish => {
      controls.holdOpen = null;
      releaseOpen = finish;
      openDispatched.resolve();
    };
    const first = coordinator.command('toggle').catch(error => error);
    await openDispatched.promise;
    const cancelWork = coordinator.command(second);
    releaseOpen();
    assert.equal((await first)?.code, 'STILL_CANCELLED');
    const paused = await cancelWork;
    assert.equal(paused.state, 'paused');
    assert.equal(paused.position, 21.125);
    assert.equal(paused.duration, 90);
    assert.equal(service.playbackContext().status, 'ready');
    assert.equal((await service.audioDetails()).released, true);
    const sought = await coordinator.command('seek', 31.375);
    assert.equal(sought.state, 'paused');
    assert.equal(sought.position, 31.375);
    assert.equal(saved.at(-1)?.position, 31.375);
  });
}

test('stale cancelled resolveLocation with changed witness never clears a newer track pausedHold', async t => {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-exclusive-stale-'));
  const native = ownedChild();
  const trackA = {id: 'track-a', path: path.join(dataDir, 'a.wav'), subsong: 0};
  const trackB = {id: 'track-b', path: path.join(dataDir, 'b.wav'), subsong: 0};
  let holdResolveA = false;
  const resolveADispatched = Promise.withResolvers();
  let releaseResolveA;
  const service = createGStreamerService({
    dataDir,
    executable: path.join(dataDir, 'mock-helper'),
    spawnImpl: native.spawnImpl,
    resolveLocation: async item => {
      if (item.id === trackA.id && holdResolveA) {
        holdResolveA = false;
        resolveADispatched.resolve();
        await new Promise(resolve => {releaseResolveA = resolve;});
        return {path: item.path, startNs: 0, stopNs: -1, witness: '5:999:999:999:999'};
      }
      return {path: item.path, startNs: 0, stopNs: -1, witness: item.id === trackA.id ? '5:1:1:1:1' : '5:2:2:2:2'};
    },
    commandTimeoutMs: 800,
    exitTimeoutMs: 100
  });
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  t.after(async () => {
    releaseResolveA?.();
    try {await coordinator.close();} finally {
      try {await service.close();} finally {await fs.rm(dataDir, {recursive: true, force: true});}
    }
  });
  await service.selectOutput(dac.id);
  await coordinator.play({input: [trackA]});
  await coordinator.command('pause');
  holdResolveA = true;
  const staleResume = coordinator.command('resume').catch(error => error);
  await resolveADispatched.promise;
  await coordinator.play({input: [trackB]});
  await coordinator.command('pause');
  await coordinator.command('seek', 35.125);
  releaseResolveA();
  assert.equal((await staleResume)?.code, 'STILL_CANCELLED');
  const pausedB = await service.getState();
  assert.equal(pausedB.state, 'paused');
  assert.equal(pausedB.currentTrack.id, trackB.id);
  assert.equal(pausedB.position, 35.125);
  const resumedB = await coordinator.command('resume');
  assert.equal(resumedB.state, 'playing');
  assert.equal(resumedB.currentTrack.id, trackB.id);
  assert.equal(Number(native.opens.at(-1)[2]), 35_125_000_000);
});
