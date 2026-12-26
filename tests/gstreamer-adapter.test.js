'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const {setImmediate: turn} = require('node:timers/promises');
const test = require('node:test');
const {fileURLToPath} = require('node:url');
const {createGStreamerService} = require('../src/main/gstreamer');
const {createLibraryService} = require('../src/main/library');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {createHandlers, mapPlayer} = require('../src/main/ipc-handlers');
const {createResumeBookmark} = require('../src/main/resume-bookmark');

const NS = 1e9;
const DIR = path.join(os.tmpdir(), 'STILL 测试');
const CUE = path.join(DIR, '实况 #唱片.cue');
const AUDIO = path.join(DIR, '实况 #唱片.flac');
const OTHER = path.join(DIR, '开场.wav');
const SECOND_FLAC = path.join(DIR, '下一首 #.flac');
const defaultOutput = {id: 'default', name: '系统默认', mode: 'default', exclusive: false, device: null};
const dac = {id: 'wasapi:{设备}', name: 'USB 音频', mode: 'wasapi-exclusive', exclusive: true, device: 'USB 音频'};
const decode = value => Buffer.from(value, 'base64').toString('utf8');
const select = (file, title = '曲目', subsong = 0) => ({path: file, title, subsong});
const delayed = () => {let resolve; const promise = new Promise(done => {resolve = done;}); return {promise, resolve};};

async function until(predicate) {
  for (let index = 0; index < 100; index++) {
    if (predicate()) return;
    await turn();
  }
  assert.fail('Expected state was not observed');
}

function ownedChild({deviceRows = [defaultOutput, dac], capabilities, onCommand, killExits = true} = {}) {
  const commands = [], children = [];
  function spawnImpl(executable, args, options) {
    assert(path.isAbsolute(executable));
    assert.deepEqual(args, []);
    assert.equal(options.shell, false);
    const child = new EventEmitter();
    child.pid = 7000 + children.length;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.state = {token: 0, epoch: 0, state: 'stopped', positionNs: 0, durationNs: -1, released: true};
    child.continuation = [];
    child.kills = 0;
    child.send = payload => child.stdout.write(JSON.stringify(payload) + '\n');
    child.exit = () => child.emit('exit', 0, null);
    child.kill = () => {child.kills++; if (killExits) queueMicrotask(child.exit); return true;};
    child.endTrack = () => {
      Object.assign(child.state, {epoch: child.state.epoch + 1, state: 'stopped', released: true, positionNs: child.openStopNs, signalPath: null});
      child.continuation = [];
      child.send({event: 'end', token: child.state.token, epoch: child.state.epoch, released: true});
    };
    child.transition = (durationNs = child.state.durationNs) => {
      assert.ok(child.continuation.length, 'expected an armed native continuation');
      const [token, positionNs, stopNs] = child.continuation.shift();
      const previousToken = child.state.token, epoch = child.state.epoch + 1;
      child.openStopNs = stopNs >= 0 ? stopNs : durationNs;
      Object.assign(child.state, {token, positionNs, epoch, durationNs});
      child.send({event: 'transition', previousToken, token, epoch, positionNs, durationNs});
    };
    child.stdin = new Writable({write(buffer, _, done) {
      const [id, name, ...fields] = buffer.toString('utf8').trimEnd().split('\t');
      const row = {id: Number(id), name, args: fields};
      commands.push(row);
      queueMicrotask(() => {
        const reply = (payload = {}) => child.send({id: row.id, ok: true, ...payload});
        const fail = (code, released = true, details = {}) => child.send({id: row.id, ok: false, code, message: code, released, ...details});
        const normal = (statePatch = {}) => {
          if (name === 'hello') return reply({protocol: 1, gstreamerVersion: '1.26.0', capabilities});
          if (name === 'outputs') return reply({outputs: deviceRows});
          if (name === 'open') {
            const [token, , start, stop] = fields;
            child.openStopNs = Number(stop) >= 0 ? Number(stop) : 100 * NS;
            const plan = fields[7] && !/^(?:pcm|dsd|paused|precision)=/u.test(fields[7]) ? fields[7].split(',') : [];
            child.continuation = plan[0] === 'files' ? plan.slice(1).map(future => [Number(future.split(':')[0]), 0, -1]) :
              plan.map(future => future.split(':').map(Number));
            Object.assign(child.state, {token: Number(token), epoch: child.state.epoch + 1, state: fields.includes('paused=1') ? 'paused' : 'playing',
              positionNs: Number(start), durationNs: 100 * NS, released: false});
          } else if (name === 'seek') {
            child.state.positionNs = Number(fields[0]); child.state.epoch++;
          } else if (name === 'pause' || name === 'resume') {
            child.state.state = name === 'pause' ? 'paused' : 'playing'; child.state.epoch++;
          } else if (name === 'clear-next') {
            assert.equal(Number(fields[0]), child.state.token);
            child.continuation = [];
          } else if (name === 'append-files') {
            assert.equal(Number(fields[0]), child.continuation.at(-1)?.[0] ?? child.state.token);
            child.continuation.push(...fields[1].split(',').map(future => [Number(future.split(':')[0]), 0, -1]));
            return reply();
          } else if (name === 'stop' || name === 'quit') {
            Object.assign(child.state, {epoch: child.state.epoch + 1, state: 'stopped', released: true, signalPath: null});
            child.continuation = [];
          }
          reply({...child.state, ...statePatch});
          if (name === 'quit') queueMicrotask(child.exit);
        };
        if (!onCommand?.({row, child, normal, reply, fail})) normal();
      });
      done();
    }});
    children.push(child);
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }
  return {spawnImpl, commands, children, opens: () => commands.filter(row => row.name === 'open')};
}

async function fixture(t, config = {}) {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-gstreamer-adapter-'));
  const {native = ownedChild(), ...options} = config;
  const services = [];
  const create = (more = {}) => {
    const service = createGStreamerService({dataDir, executable: path.join(dataDir, 'gst-helper'), spawnImpl: native.spawnImpl,
      commandTimeoutMs: 800, exitTimeoutMs: 20, resolveLocation: location => ({path: location.path === CUE ? AUDIO : location.path,
        startNs: (location.subsong > 0 ? location.subsong * 10 : 0) * NS, stopNs: location.subsong > 0 ? (location.subsong * 10 + 10) * NS : -1}),
      ...options, ...more});
    services.push(service);
    return service;
  };
  t.after(async () => {
    await Promise.allSettled(services.map(service => service.close()));
    await fs.rm(dataDir, {force: true, recursive: true});
  });
  return {service: create(), native, create, dataDir};
}

test('large playlists keep duplicated occurrence indices across native navigation', async t => {
  const {service} = await fixture(t);
  const locations = Array(50003).fill(AUDIO);
  locations[50001] = OTHER;
  const first = await service.play({locations, startIndex: 50000});
  assert.equal(first.playbackList.index, 50000);
  assert.equal((await service.next()).currentTrack.path, OTHER);
  assert.equal((await service.next()).playbackList.index, 50002);
  assert.equal((await service.previous()).playbackList.index, 50001);
});

test('reads are lazy and a disabled service never creates a native process', async t => {
  const {service, native, dataDir} = await fixture(t, {enabled: false});
  assert.equal((await service.getState()).state, 'unavailable');
  assert.equal((await service.audioDetails()).outputHealth, null);
  assert.equal((await service.initialize()).available, false);
  assert.deepEqual((await service.outputs()).outputs, []);
  await assert.rejects(service.play([OTHER]), {code: 'STILL_GSTREAMER_UNAVAILABLE'});
  assert.equal(native.children.length, 0);
  assert.equal((await service.close()).evidence.kind, 'process-not-started');
  assert.deepEqual(await fs.readdir(dataDir), []);
});

test('default track changes reuse output discovery and explicit reads refresh it', async t => {
  const rows = [defaultOutput, dac];
  const {service, native, create} = await fixture(t, {native: ownedChild({deviceRows: rows})});
  const commands = () => native.commands.map(({name}) => name);
  await service.play([AUDIO, OTHER, AUDIO]);
  await service.next();
  native.children[0].endTrack();
  await until(() => service.playbackContext().currentIndex === 2);
  const playbackCommands = ['hello', 'outputs', 'open', 'open', 'open'];
  assert.deepEqual(commands(), playbackCommands);

  rows.pop();
  assert.deepEqual((await service.outputs()).outputs.map(({id}) => id), ['default']);
  await service.retry();
  assert.deepEqual(commands().slice(playbackCommands.length), ['outputs', 'outputs']);

  const priorCount = native.commands.length;
  const firstRead = create();
  assert.deepEqual((await firstRead.outputs()).outputs.map(({id}) => id), ['default']);
  assert.deepEqual(commands().slice(priorCount), ['hello', 'outputs']);
});

test('starts the resolved Unicode CUE file and exposes segment-relative time under the original identity', async t => {
  const witness = '25:1897:68011:-10:1832468419276849358';
  const {service, native} = await fixture(t, {resolveLocation: () => ({path: AUDIO, startNs: 20 * NS, stopNs: 30 * NS, witness})});
  assert.equal((await service.getState()).available, false);
  assert.equal(native.children.length, 0);
  const result = await service.play({locations: [select(CUE, '第二曲', 2)], startIndex: 0});
  assert.deepEqual(result.currentTrack, {...select(CUE, '第二曲', 2), supported: true});
  assert.equal(result.duration, 10); assert.equal(result.position, 0);
  const [{args}] = native.opens();
  assert.equal(fileURLToPath(decode(args[1])), AUDIO);
  assert.deepEqual(args.slice(2, 4), [String(20 * NS), String(30 * NS)]);
  assert.equal(decode(args[4]), 'default');
  assert.equal(decode(args[6]), witness);
  const seek = await service.seek({position: 2.5, playbackOccurrence: result.playbackOccurrence});
  assert.deepEqual(native.commands.find(row => row.name === 'seek').args, [String(22.5 * NS)]);
  assert.equal(seek.position, 2.5);
  await assert.rejects(service.seek({position: 2, playbackOccurrence: 'stale'}), {code: 'STILL_CONTEXT_CHANGED'});
  await service.seek(10);
  assert.deepEqual(native.commands.filter(row => row.name === 'seek').at(-1).args, [String(30 * NS - 1)]);
  assert.equal((await service.pause()).state, 'paused');
  assert.equal((await service.toggle()).state, 'playing');
  assert.equal((await service.stop()).state, 'stopped');
  assert.equal((await service.releaseOutput()).evidence.kind, 'native-output-released');
  assert.equal((await service.close()).evidence.kind, 'owned-process-exit');
});

test('duplicate playlist and queue occurrences stay individually addressable through automatic progression', async t => {
  const lookups = [];
  const {service, native} = await fixture(t, {resolveLocation: location => {
    lookups.push(location); return {path: AUDIO, startNs: 0, stopNs: 8 * NS};
  }});
  const first = await service.play({locations: [select(CUE, '首项', 1), select(CUE, '重复项', 1), select(OTHER)], startIndex: 0});
  const selection = service.playbackContext();
  assert.equal(selection.items.length, 3);
  assert.equal(selection.currentIndex, 0);
  const duplicate = await service.selectPlaybackContext({selectionToken: selection.selectionToken, index: 1});
  assert.equal(duplicate.currentTrack.title, '重复项');
  assert.notEqual(first.playbackOccurrence, duplicate.playbackOccurrence);
  await assert.rejects(service.selectPlaybackContext({selectionToken: selection.selectionToken, index: 1}), {code: 'STILL_CONTEXT_CHANGED'});

  const beforeQueue = service.queueAdd([select(CUE, '队列甲', 1), select(CUE, '队列乙', 1)]);
  const afterRemove = await service.queueRemove(0, beforeQueue.selectionToken);
  assert.deepEqual(afterRemove.items.map(({title}) => title), ['队列乙']);
  native.children[0].endTrack();
  await until(() => service.playbackContext().items?.[0].title === '队列乙');
  assert.equal(service.playbackContext().capabilities.select, false);
  await assert.rejects(service.queueRemove(0, afterRemove.selectionToken), {code: 'STILL_QUEUE_CHANGED'});
  native.children[0].endTrack();
  await until(() => service.playbackContext().currentIndex === 2);
  assert.deepEqual(lookups.map(({title}) => title), ['首项', '重复项', '队列乙', '曲目']);
});

test('a queued occurrence removed during its lookup never reaches the native open command', async t => {
  const lookup = delayed(), entered = delayed();
  const {service, native} = await fixture(t, {resolveLocation: async location => {
    if (location.title === '删掉的重复项') {entered.resolve(); await lookup.promise;}
    return {path: location.path, startNs: 0, stopNs: -1};
  }});
  await service.play({locations: [select(AUDIO, '当前'), select(OTHER, '随后')]});
  const queue = service.queueAdd([select(AUDIO, '删掉的重复项'), select(AUDIO, '保留的重复项')]);
  native.children[0].endTrack(); await entered.promise;
  await service.queueRemove(0, queue.selectionToken); lookup.resolve();
  await until(() => service.playbackContext().items?.[0].title === '保留的重复项');
  assert.equal(native.opens().length, 2);
  assert.equal(service.queueList().items.length, 0);
});

test('coordinator cancellation fences physical writes without waiting for unresolved media lookup', async t => {
  const lookup = delayed(), entered = delayed();
  const {service, native} = await fixture(t, {resolveLocation: async location => {
    if (location.path === CUE) {entered.resolve(); await lookup.promise;}
    return {path: location.path, startNs: 0, stopNs: -1};
  }});
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  const superseded = coordinator.play({input: [CUE]});
  await entered.promise;
  const newest = coordinator.play({input: [OTHER]});
  await assert.rejects(superseded, {code: 'STILL_CANCELLED'});
  assert.equal((await newest).currentTrack.path, OTHER);
  lookup.resolve(); await turn();
  assert.equal(native.opens().length, 1);
  await coordinator.close();
});

test('an unresolved superseded EOS lookup cannot block automatic advancement of a newer playlist', async t => {
  const lookup = delayed(), entered = delayed();
  const {service, native} = await fixture(t, {resolveLocation: async location => {
    if (location.title === '挂起') {entered.resolve(); await lookup.promise;}
    return {path: location.path, startNs: 0, stopNs: -1};
  }});
  await service.play({locations: [select(AUDIO), select(OTHER, '挂起')]});
  native.children[0].endTrack(); await entered.promise;
  await service.play({locations: [select(OTHER, '新首项'), select(AUDIO, '新后续')]});
  native.children[0].endTrack();
  await until(() => service.playbackContext().currentIndex === 1);
  assert.equal(service.playbackContext().items[1].title, '新后续');
  lookup.resolve(); await turn();
  assert.equal(native.opens().length, 3);
});

test('a cancelled dispatched open releases its pipeline before completing the handoff barrier', async t => {
  const deferred = delayed(), deferredStop = delayed();
  let stops = 0;
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name === 'open' || (row.name === 'stop' && stops++ === 0)) {
      (row.name === 'open' ? deferred : deferredStop).resolve(normal);
      return true;
    }
    return false;
  }});
  const {service} = await fixture(t, {native});
  const play = service.play([OTHER]);
  const acknowledgeOpen = await deferred.promise;
  let passed = false;
  const barrier = service.cancelPending({intent: 'play', source: 'local'}).then(() => {passed = true;});
  acknowledgeOpen();
  const acknowledgeStop = await deferredStop.promise;
  assert.equal(passed, false);
  acknowledgeStop();
  await assert.rejects(play, {code: 'STILL_CANCELLED'}); await barrier;
  assert.equal((await service.getState()).state, 'stopped');
  assert.equal((await service.getState()).currentTrack, null);
});

test('a cancelled open cannot project the previous track while its native output is active', async t => {
  const deferredOpen = delayed(), deferredCompensation = delayed();
  let opens = 0, stops = 0;
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name === 'open' && ++opens === 2) {deferredOpen.resolve(normal); return true;}
    if (row.name === 'stop' && ++stops === 1) {deferredCompensation.resolve(normal); return true;}
    return false;
  }});
  const {service} = await fixture(t, {native});
  const first = await service.play([select(AUDIO, 'A'), select(OTHER, 'B')]);
  const cancelled = assert.rejects(service.next(), {code: 'STILL_CANCELLED'});
  const acknowledgeOpen = await deferredOpen.promise;
  const stopping = service.stop();
  acknowledgeOpen();
  const acknowledgeCompensation = await deferredCompensation.promise;
  let stopped;
  try {
    const state = await service.getState();
    const {available, state: physicalState, controlsReady, controlUncertain, currentTrack, playbackOccurrence} = state;
    assert.deepEqual({available, physicalState, controlsReady, controlUncertain, currentTrack, playbackOccurrence}, {
      available: true, physicalState: 'playing', controlsReady: false, controlUncertain: true, currentTrack: null, playbackOccurrence: null
    });
    assert.equal(state.playbackList, undefined);
    assert.deepEqual(service.playbackContext(), {status: 'unavailable', reason: 'no-active-playlist'});
    const details = await service.audioDetails();
    assert.equal(details.active.id, 'default');
    assert.equal(details.released, false);
    assert.equal(details.releaseEvidence, null);
    assert.equal(details.source, null);
  } finally {
    acknowledgeCompensation();
    await cancelled;
    stopped = await stopping;
  }
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.currentTrack.title, 'A');
  assert.equal(stopped.playbackOccurrence, first.playbackOccurrence);
  assert.equal(stopped.controlUncertain, false);
  const restarted = await service.toggle();
  assert.equal(restarted.state, 'playing');
  assert.equal(restarted.currentTrack.title, 'A');
  assert.notEqual(restarted.playbackOccurrence, first.playbackOccurrence);
});

test('an overlapping toggle uses the state acknowledged by the previous native write', async t => {
  const deferredPause = delayed();
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name !== 'pause') return false;
    deferredPause.resolve(normal);
    return true;
  }});
  const {service} = await fixture(t, {native});
  await service.play([OTHER]);
  const pause = service.pause();
  const acknowledge = await deferredPause.promise;
  const toggle = service.toggle();
  acknowledge();
  await assert.rejects(pause, {code: 'STILL_CANCELLED'});
  assert.equal((await toggle).state, 'playing');
  assert.deepEqual(native.commands.slice(-2).map(({name}) => name), ['pause', 'resume']);
});

test('explicit output selection survives restart and a missing or busy output never falls back', async t => {
  const rows = [defaultOutput, dac];
  let busy = false;
  const native = ownedChild({deviceRows: rows, onCommand({row, fail}) {
    if (row.name === 'open' && busy) {fail('OUTPUT_BUSY'); return true;}
    return false;
  }});
  const {service, create, dataDir} = await fixture(t, {native});
  await service.play([OTHER]);
  const selection = await service.selectOutput(dac.id);
  assert.equal(selection.selected.id, dac.id);
  assert.equal(selection.active, null);
  assert.equal((await service.getState()).state, 'stopped');
  assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-output.json'), 'utf8')).id, dac.id);
  await service.close(); rows.pop();
  const restarted = create();
  await assert.rejects(restarted.play([OTHER]), {code: 'STILL_OUTPUT_DISCONNECTED'});
  assert.deepEqual(native.commands.slice(-2).map(({name}) => name), ['hello', 'outputs']);
  assert.equal((await restarted.outputs()).selected.unavailableInList, true);
  assert.equal(native.opens().length, 1);
  rows.push(dac); busy = true;
  await assert.rejects(restarted.play([OTHER]), {code: 'OUTPUT_BUSY'});
  assert.deepEqual(native.commands.slice(-2).map(({name}) => name), ['outputs', 'open']);
  assert.deepEqual(native.opens().map(row => decode(row.args[4])), ['default', dac.id]);
  assert.equal((await restarted.audioDetails()).selection.id, dac.id);

  busy = false;
  const active = await restarted.play([OTHER, AUDIO]);
  const openCount = native.opens().length;
  rows.pop();
  await assert.rejects(restarted.next(), {code: 'STILL_OUTPUT_DISCONNECTED'});
  assert.equal(native.opens().length, openCount);
  assert.equal((await restarted.getState()).playbackOccurrence, active.playbackOccurrence);
});

const volumeFile = volume => ({version: 2, default: {volume, limit: 1}, devices: []});

test('local volume is isolated across output cutover and survives helper and service restarts including mute', async t => {
  const {service, native, create, dataDir} = await fixture(t);
  const file = path.join(dataDir, 'gstreamer-volume.json');
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal((await service.getState()).volume, 0.2);
  await assert.rejects(fs.access(file), {code: 'ENOENT'});
  assert.equal((await service.setVolume(0.37)).volume, 0.37);
  assert.equal(native.children.length, 0);
  assert.deepEqual(await read(), volumeFile(0.37));
  await service.close();

  const restarted = create();
  assert.equal((await restarted.getState()).volume, 0.37);
  assert.equal(native.children.length, 0);
  await restarted.play([AUDIO]);
  await restarted.selectOutput(dac.id);
  assert.equal((await restarted.getState()).volume, 0.2);
  await restarted.play([AUDIO]);
  assert.deepEqual(native.opens().map(({args}) => [decode(args[4]), Number(args[5])]), [['default', 0.37], [dac.id, 0.2]]);
  assert.deepEqual(await read(), volumeFile(0.37));
  assert.equal((await restarted.setVolume(0)).volume, 0);
  const {name, args} = native.commands.at(-1);
  assert.deepEqual({name, args}, {name: 'volume', args: ['0']});
  assert.deepEqual(await read(), {...volumeFile(0.37), devices: [{id: dac.id, volume: 0, limit: 1}]});

  native.children[0].exit();
  await restarted.retry();
  assert.equal(native.children.length, 2);
  assert.equal((await restarted.getState()).volume, 0);
  assert.equal((await restarted.play([AUDIO])).volume, 0);
  assert.equal(native.opens().at(-1).args[5], '0');
  await restarted.close();
  const muted = create();
  assert.equal((await muted.getState()).volume, 0);
  await muted.play([AUDIO]);
  assert.equal(native.opens().at(-1).args[5], '0');
});

test('local volume persists only after the native command is successfully acknowledged', async t => {
  const pending = delayed();
  const native = ownedChild({onCommand({row, fail}) {
    if (row.name !== 'volume') return false;
    pending.resolve(() => fail('VOLUME_FAILED', false));
    return true;
  }});
  const {service, create, dataDir} = await fixture(t, {native});
  const file = path.join(dataDir, 'gstreamer-volume.json');
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
  await service.setVolume(0.24);
  await service.play([AUDIO]);
  const rejected = assert.rejects(service.setVolume(0.66), {code: 'VOLUME_FAILED'});
  const fail = await pending.promise;
  try {
    assert.equal((await service.getState()).volume, 0.24);
    assert.deepEqual(await read(), volumeFile(0.24));
  } finally {fail();}
  await rejected;
  assert.equal((await service.getState()).volume, 0.24);
  await service.close();
  const restarted = create();
  await restarted.play([AUDIO]);
  assert.equal(native.opens().at(-1).args[5], '0.24');
});

test('overlapping volume commands save the gain in native acknowledgement order', async t => {
  const first = delayed(), second = delayed();
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name !== 'volume') return false;
    (row.args[0] === '0.25' ? first : second).resolve(normal);
    return true;
  }});
  const {service, dataDir} = await fixture(t, {native});
  const read = async () => JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-volume.json'), 'utf8'));
  await service.play([AUDIO]);
  const superseded = assert.rejects(service.setVolume(0.25), {code: 'STILL_CANCELLED'});
  const acknowledgeFirst = await first.promise;
  const latest = service.setVolume(0.5);
  acknowledgeFirst();
  await superseded;
  const acknowledgeSecond = await second.promise;
  try {
    assert.deepEqual(await read(), volumeFile(0.25));
    assert.equal((await service.getState()).volume, 0.25);
  } finally {acknowledgeSecond();}
  assert.equal((await latest).volume, 0.5);
  assert.deepEqual(native.commands.filter(({name}) => name === 'volume').map(({args}) => args), [['0.25'], ['0.5']]);
  assert.deepEqual(await read(), volumeFile(0.5));
});

test('coordinator volume changes do not cancel a track lookup', async t => {
  const lookup = delayed(), entered = delayed();
  const {service, native} = await fixture(t, {resolveLocation: async location => {
    if (location.path === OTHER) {entered.resolve(); await lookup.promise;}
    return {path: location.path, startNs: 0, stopNs: -1};
  }});
  const coordinator = createPlaybackCoordinator({engines: {local: service}, preemptPreview: () => ({released: true})});
  t.after(() => coordinator.close());
  await coordinator.play({input: [AUDIO]});
  const switching = coordinator.play({input: [OTHER]});
  switching.catch(() => {});
  const generation = coordinator.currentGeneration();
  await entered.promise;
  try {
    assert.equal((await coordinator.command('setVolume', 0.35)).volume, 0.35);
  } finally {lookup.resolve();}
  assert.equal((await switching).currentTrack.path, OTHER);
  const state = await coordinator.getState();
  assert.deepEqual([state.state, state.currentTrack.path, state.volume, state.generation], ['playing', OTHER, 0.35, generation]);
  assert.deepEqual(native.opens().map(({args}) => [fileURLToPath(decode(args[1])), args[5]]), [[AUDIO, '0.2'], [OTHER, '0.35']]);
});

test('coordinator volume changes wait for a dispatched open without cancelling it', async t => {
  const deferred = delayed();
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name !== 'open' || fileURLToPath(decode(row.args[1])) !== OTHER) return false;
    deferred.resolve(normal);
    return true;
  }});
  const {service} = await fixture(t, {native});
  const coordinator = createPlaybackCoordinator({engines: {local: service}, preemptPreview: () => ({released: true})});
  t.after(() => coordinator.close());
  await coordinator.play({input: [AUDIO]});
  const switching = coordinator.play({input: [OTHER]});
  switching.catch(() => {});
  const generation = coordinator.currentGeneration();
  const acknowledge = await deferred.promise;
  const changing = coordinator.command('setVolume', 0.4);
  changing.catch(() => {});
  try {
    await turn();
    assert.equal(native.commands.some(({name}) => name === 'volume'), false);
  } finally {acknowledge();}
  const [opened, changed] = await Promise.all([switching, changing]);
  assert.equal(opened.currentTrack.path, OTHER);
  assert.deepEqual([changed.state, changed.currentTrack.path, changed.volume, changed.generation], ['playing', OTHER, 0.4, generation]);
  const writes = native.commands.filter(({name}) => ['open', 'volume', 'stop'].includes(name));
  assert.deepEqual(writes.map(({name}) => name), ['open', 'open', 'volume']);
  assert.deepEqual(writes.at(-1).args, ['0.4']);
});

for (const method of ['play', 'next', 'previous']) {
  test('a mute behind an older gain reaches native open before ' + method, async t => {
    const held = delayed();
    const native = ownedChild({onCommand({row, normal}) {
      if (row.name !== 'volume' || row.args[0] !== '0.8') return false;
      held.resolve(normal); return true;
    }});
    const {service, dataDir} = await fixture(t, {native});
    const coordinator = createPlaybackCoordinator({engines: {local: service}, preemptPreview: () => ({released: true})});
    t.after(() => coordinator.close());
    await coordinator.play({input: {locations: [select(OTHER), select(AUDIO), select(OTHER)], startIndex: 1}});
    const stale = assert.rejects(coordinator.command('setVolume', 0.8), {code: 'STILL_CANCELLED'});
    const acknowledge = await held.promise;
    const mute = coordinator.command('setVolume', 0);
    if (method === 'play') await turn();
    const switching = method === 'play' ? coordinator.play({input: [OTHER]}) : coordinator.command(method);
    acknowledge();
    const [, , playing] = await Promise.all([stale, mute, switching]);
    assert.equal(playing.currentTrack.path, OTHER);
    assert.equal(native.commands.filter(row => row.name === 'open').at(-1).args[5], '0');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-volume.json'), 'utf8')), volumeFile(0));
  });
}

test('mute delayed by preview release blocks open, but stop can cancel both', async t => {
  const {service, native} = await fixture(t);
  const released = {released: true}, gate = delayed();
  let hold = false;
  const coordinator = createPlaybackCoordinator({engines: {local: service}, preemptPreview: () => {
    if (hold) {hold = false; return gate.promise;}
    return released;
  }});
  t.after(() => coordinator.close());
  await coordinator.play({input: [AUDIO]});
  hold = true;
  const mute = assert.rejects(coordinator.command('setVolume', 0), {code: 'STILL_CANCELLED'});
  const switching = assert.rejects(coordinator.play({input: [OTHER]}), {code: 'STILL_CANCELLED'});
  try {
    await until(() => !hold);
    await turn();
    await coordinator.command('stop');
  } finally {gate.resolve(released);}
  await Promise.all([mute, switching]);
  assert.equal(native.commands.filter(row => row.name === 'open').length, 1);
  assert.equal(native.commands.some(row => row.name === 'volume'), false);
});

test('a rejected pending mute cannot open the next track at the previous gain', async t => {
  const held = delayed();
  const native = ownedChild({onCommand({row, fail}) {
    if (row.name !== 'volume') return false;
    held.resolve(() => fail('VOLUME_FAILED', false)); return true;
  }});
  const {service} = await fixture(t, {native});
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  t.after(() => coordinator.close());
  await coordinator.play({input: [AUDIO]});
  const mute = assert.rejects(coordinator.command('setVolume', 0), {code: 'VOLUME_FAILED'});
  const rejectGain = await held.promise;
  const switching = assert.rejects(coordinator.play({input: [OTHER]}), {code: 'VOLUME_FAILED'});
  rejectGain();
  await Promise.all([mute, switching]);
  assert.equal(native.commands.filter(row => row.name === 'open').length, 1);
});

test('R1: play delayed by ABX release does not cancel a newer mute waiting on native gain', async t => {
  const firstGain = delayed(), playRelease = delayed(), muteRelease = delayed();
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name !== 'volume' || row.args[0] !== '0.3') return false;
    firstGain.resolve(normal);
    return true;
  }});
  let locatingOther = false;
  const {service, dataDir} = await fixture(t, {native, resolveLocation: location => {
    if (location.path === OTHER) locatingOther = true;
    return {path: location.path, startNs: 0, stopNs: -1};
  }});
  const releases = [], released = {released: true};
  const coordinator = createPlaybackCoordinator({engines: {local: service}, preemptPreview: () => releases.shift()?.promise ?? released});
  t.after(() => coordinator.close());

  await coordinator.play({input: [AUDIO]});
  const cancelled = assert.rejects(coordinator.command('setVolume', 0.3), {code: 'STILL_CANCELLED'});
  cancelled.catch(() => {});
  const acknowledge = await firstGain.promise;
  releases.push(playRelease, muteRelease);
  const switching = coordinator.play({input: [OTHER]});
  switching.catch(() => {});
  const muting = coordinator.command('setVolume', 0);
  muting.catch(() => {});
  const gains = () => native.commands.filter(({name}) => name === 'volume').map(({args}) => args);
  try {
    await until(() => releases.length === 0);
    muteRelease.resolve(released);
    await turn(); // Let mute queue behind the held acknowledgement before play can enter the adapter.
    playRelease.resolve(released);
    await until(() => locatingOther);
    assert.deepEqual(gains(), [['0.3']]);
  } finally {
    muteRelease.resolve(released);
    playRelease.resolve(released);
    acknowledge();
  }

  await cancelled;
  assert.equal((await switching).currentTrack.path, OTHER);
  assert.equal((await muting).volume, 0);
  const state = await service.getState();
  assert.deepEqual([state.state, state.currentTrack.path, state.volume], ['playing', OTHER, 0]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-volume.json'), 'utf8')), volumeFile(0));
  assert.deepEqual(gains(), [['0.3'], ['0']]);
});

test('a stale adapter command cannot cancel an in-progress open', async t => {
  const pending = delayed();
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name !== 'open') return false;
    pending.resolve(normal);
    return true;
  }});
  const {service} = await fixture(t, {native});
  const opening = service.play([OTHER]);
  opening.catch(() => {});
  const acknowledge = await pending.promise;
  try {
    await assert.rejects(service.stop({signal: AbortSignal.abort()}), {code: 'STILL_CANCELLED'});
  } finally {acknowledge();}
  assert.equal((await opening).state, 'playing');
  assert.equal(native.commands.some(({name}) => name === 'stop'), false);
});

test('coordinator volume requires ABX release and shutdown waits for an in-flight gain acknowledgement', async t => {
  const pending = delayed();
  const native = ownedChild({onCommand({row, normal}) {
    if (row.name !== 'volume') return false;
    pending.resolve(normal);
    return true;
  }});
  const {service, dataDir} = await fixture(t, {native});
  let released = true;
  const coordinator = createPlaybackCoordinator({engines: {local: service}, preemptPreview: () => ({released})});
  t.after(() => coordinator.close());
  await coordinator.play({input: [AUDIO]});
  released = false;
  await assert.rejects(coordinator.command('setVolume', 0.25), {code: 'ABX_RELEASE_UNVERIFIED'});
  assert.equal(native.commands.some(({name}) => name === 'volume'), false);

  released = true;
  const cancelled = assert.rejects(coordinator.command('setVolume', 0.5), {code: 'STILL_CANCELLED'});
  const acknowledge = await pending.promise;
  let drained = false;
  const shutdown = coordinator.close().then(() => {drained = true;});
  try {
    await cancelled;
    await turn();
    assert.equal(drained, false);
  } finally {acknowledge();}
  await shutdown;
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-volume.json'), 'utf8')), volumeFile(0.5));
});

test('invalid local volume preferences preserve the initial gain without rewriting the file', async t => {
  const {create, dataDir, native} = await fixture(t);
  const file = path.join(dataDir, 'gstreamer-volume.json');
  for (const contents of ['{', '{"version":2,"volume":0.4}', '{"version":1,"volume":"0"}',
    '{"version":1,"volume":1e400}', '{"version":1,"volume":-1}', '{"version":1,"volume":1.1}']) {
    const diagnostics = [];
    await fs.writeFile(file, contents);
    const service = create({onDiagnostic: event => diagnostics.push(event)});
    assert.equal((await service.getState()).volume, 0.2);
    assert.deepEqual(diagnostics.map(({code}) => code), ['STILL_VOLUME_PREFERENCE_INVALID']);
    assert.equal(await fs.readFile(file, 'utf8'), contents);
    await service.close();
  }
  assert.equal(native.children.length, 0);
});

test('volume persistence can be disabled for a temporary service', async t => {
  const {create, dataDir} = await fixture(t);
  const file = path.join(dataDir, 'gstreamer-volume.json');
  const contents = JSON.stringify({version: 1, volume: 0.43});
  await fs.writeFile(file, contents);
  const transient = create({persistOutputSelection: false});
  assert.equal((await transient.getState()).volume, 0.2);
  assert.equal((await transient.setVolume(0)).volume, 0);
  await transient.close();
  assert.equal(await fs.readFile(file, 'utf8'), contents);
  assert.equal((await create().outputs()).volume, 0.43);
});

test('a failed preference replacement preserves live gain and cleans up the temporary file', async t => {
  const {service, dataDir, native} = await fixture(t);
  await fs.mkdir(path.join(dataDir, 'gstreamer-volume.json'));
  await assert.rejects(service.setVolume(0), {code: 'STILL_VOLUME_PREFERENCE_WRITE_FAILED'});
  assert.equal((await service.getState()).volume, 0);
  assert.equal((await service.play([AUDIO])).volume, 0);
  assert.equal(native.opens().at(-1).args[5], '0');
  assert.deepEqual(await fs.readdir(dataDir), ['gstreamer-volume.json']);
});

test('a failed native release requires observed process death and shutdown can accept later proof', async t => {
  const native = ownedChild({killExits: false, onCommand({row, fail}) {
    if (['stop', 'quit'].includes(row.name)) {fail('OUTPUT_RELEASE_FAILED', false); return true;}
    return false;
  }});
  const {service} = await fixture(t, {native});
  await service.play([OTHER]);
  await assert.rejects(service.releaseOutput(), {code: 'STILL_OUTPUT_RELEASE_UNVERIFIED'});
  await assert.rejects(service.retry(), {code: 'STILL_OUTPUT_RELEASE_UNVERIFIED'});
  assert.equal(native.children.length, 1);
  await assert.rejects(service.close(), {code: 'STILL_OUTPUT_RELEASE_UNVERIFIED'});
  native.children[0].exit();
  assert.equal((await service.close()).evidence.kind, 'owned-process-exit');
});

test('spectrum requires fresh native PCM and the precise cached generation, occurrence and identity', async t => {
  let clock = 1000;
  const {service, native} = await fixture(t, {monotonicClock: () => clock, wallClock: () => 1e6 + clock});
  const state = await service.play({locations: [select(CUE, '曲目', 2)]});
  const child = native.children[0];
  const publish = overrides => child.send({event: 'spectrum', token: child.state.token, epoch: child.state.epoch, sequence: 1,
    sampleRate: 48000, channels: 2, bands: [null, ...Array(47).fill(-43)], capturedAtUnixMs: 1e6 + clock - 10, ...overrides});
  const player = {...state, source: 'local', generation: 3};
  const view = {player, generation: 3};
  clock += 20;
  publish({capturedAtUnixMs: 1e6 + clock - 500});
  assert.equal(service.readSpectrum(view).available, false);
  publish();
  const spectrum = service.readSpectrum(view);
  assert.equal(spectrum.available, true);
  assert.equal(spectrum.ageMs, 10);
  assert.equal(spectrum.bands[0].lowHz, 20);
  assert.deepEqual(spectrum.bands[0], {...spectrum.bands[0], hasBins: false, dbfs: -100});
  assert.equal(spectrum.bands.at(-1).highHz, 20000);
  assert.equal(service.readSpectrum({...view, generation: 4}).reason, 'cached-generation-mismatch');
  assert.equal(service.readSpectrum({...view, player: {...player, currentTrack: {...player.currentTrack, subsong: 1}}}).reason, 'track-mismatch');
  assert.equal(service.readSpectrum({...view, player: {...player, playbackOccurrence: 'other'}}).reason, 'track-mismatch');
  clock += 251;
  assert.equal(service.readSpectrum(view).reason, 'stale-frame');
  const oldEpoch = child.state.epoch;
  await service.seek(1);
  clock += 20;
  publish({epoch: oldEpoch, sequence: 2});
  assert.equal(service.readSpectrum(view).reason, 'no-pcm');
  publish();
  assert.notEqual(service.readSpectrum(view).streamId, spectrum.streamId);
  await service.pause();
  assert.equal(service.readSpectrum(view).reason, 'paused');
});

test('repeat and shuffle order operate on occurrence positions and preserve manual navigation', async t => {
  const {service, native} = await fixture(t, {chooseRandom: () => 0});
  const locations = ['甲', '乙', '丙'].map(title => select(AUDIO, title));
  await service.setOrder(3);
  await service.play({locations, startIndex: 1});
  assert.equal((await service.next()).currentTrack.title, '丙');
  assert.equal((await service.previous()).currentTrack.title, '乙');
  await service.setOrder(2);
  const old = service.playbackContext().playbackOccurrence;
  native.children[0].endTrack();
  await until(() => service.playbackContext().currentIndex === 1 && service.playbackContext().playbackOccurrence !== old);
  assert.equal((await service.next()).currentTrack.title, '丙');
  await service.setOrder(1);
  assert.equal((await service.next()).currentTrack.title, '甲');
});

const cueCapabilities = {contiguousCue: true, signalPath: true};
const verifiedWitness = '1:2:3:4:5';
const cueLocations = [1, 2, 3].map(number => select(CUE, `分轨 ${number}`, number));
function verifiedCue(location) {
  if (location.path !== CUE) return {path: location.path, startNs: 0, stopNs: -1, witness: verifiedWitness};
  return {path: AUDIO, startNs: (location.subsong - 1) * 10 * NS,
    stopNs: location.subsong === 3 ? -1 : location.subsong * 10 * NS, witness: verifiedWitness};
}

const healthEvidence = (token, epoch, submittedFrames, state = 'running') => ({token, epoch, wasapiMode: 'event', state,
  submittedFrames, unexpectedZeroFillFrames: '0', xrunCount: '0', driverTimeouts: '0'});

test('per-open output health survives control epochs, failed opens and release, and becomes stale on output change', async t => {
  let failOpen = false;
  const native = ownedChild({capabilities: {outputHealth: 1}, onCommand({row, child, fail}) {
    if (row.name === 'open') {
      if (failOpen) {fail('OPEN_FAILED'); return true;}
      child.state.outputHealth = healthEvidence(Number(row.args[0]), child.state.epoch + 1, '0', 'priming');
    }
    if (['pause', 'resume', 'seek', 'stop'].includes(row.name)) child.state.outputHealth = null;
  }});
  const {service} = await fixture(t, {native});
  await service.selectOutput(dac.id);
  assert.equal((await service.audioDetails()).outputHealth, null);
  const first = await service.play([OTHER]);
  const [child] = native.children;
  assert.deepEqual(first.outputHealth, {playbackOccurrence: first.playbackOccurrence, openedOccurrence: first.playbackOccurrence,
    outputId: dac.id, mode: dac.mode, status: 'playing', stale: false, wasapiMode: 'event', state: 'priming',
    submittedFrames: '0', unexpectedZeroFillFrames: '0', xrunCount: '0', driverTimeouts: '0'});
  child.state.outputHealth = healthEvidence(child.state.token, child.state.epoch, '9007199254740993');
  const live = (await service.getState()).outputHealth;
  assert.equal(live.submittedFrames, '9007199254740993');
  child.state.outputHealth = healthEvidence(child.state.token, child.state.epoch, '1');
  assert.deepEqual((await service.getState()).outputHealth, live);
  assert.deepEqual((await service.pause()).outputHealth, {...live, status: 'paused'});
  assert.equal(native.commands.at(-1).name, 'stop');
  assert.equal((await service.audioDetails()).released, true);
  assert.deepEqual((await service.seek(2)).outputHealth, {...live, status: 'paused'});
  const resumed = await service.resume();
  assert.equal(native.opens().length, 2);
  assert.deepEqual(resumed.outputHealth, {...first.outputHealth, playbackOccurrence: resumed.playbackOccurrence,
    openedOccurrence: resumed.playbackOccurrence});
  const stopped = await service.stop();
  assert.equal(stopped.submittedSignalPath, null);
  assert.deepEqual(stopped.outputHealth, {...resumed.outputHealth, status: 'stopped'});
  assert.deepEqual(mapPlayer({...stopped, source: 'local'}, []).outputHealth, stopped.outputHealth);
  assert.equal(mapPlayer({...stopped, source: 'other'}, []).outputHealth, null);
  failOpen = true;
  await assert.rejects(service.play([AUDIO]), {code: 'OPEN_FAILED'});
  assert.deepEqual((await service.audioDetails()).outputHealth, stopped.outputHealth);
  await service.selectOutput(dac.id);
  assert.equal((await service.getState()).outputHealth.stale, false);
  await service.selectOutput(defaultOutput.id);
  assert.deepEqual((await service.audioDetails()).outputHealth, {...stopped.outputHealth, stale: true});
  await service.selectOutput(dac.id);
  assert.equal((await service.getState()).outputHealth.stale, true);
  failOpen = false;
  const next = await service.play([AUDIO]);
  assert.notEqual(next.playbackOccurrence, first.playbackOccurrence);
  assert.equal(next.outputHealth.submittedFrames, '0');
  assert.equal(next.outputHealth.stale, false);
  await service.selectOutput(defaultOutput.id);
  const shared = (await service.play([AUDIO])).outputHealth;
  assert.equal(shared.mode, 'default');
  for (const key of ['wasapiMode', 'state', 'submittedFrames', 'unexpectedZeroFillFrames', 'xrunCount', 'driverTimeouts'])
    assert.equal(shared[key], null);
});

test('terminal events retain the last release counters and gapless tokens share one open', async t => {
  const native = ownedChild({capabilities: {...cueCapabilities, outputHealth: 1}});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  await service.selectOutput(dac.id);
  const first = await service.play(cueLocations);
  const [child] = native.children;
  child.state.outputHealth = healthEvidence(child.state.token, child.state.epoch, '48000');
  await service.getState();
  child.transition();
  const second = await service.getState();
  assert.notEqual(second.playbackOccurrence, first.playbackOccurrence);
  assert.equal(second.outputHealth.openedOccurrence, first.playbackOccurrence);
  assert.equal(second.outputHealth.playbackOccurrence, second.playbackOccurrence);
  assert.equal(second.outputHealth.submittedFrames, '48000');
  child.transition();
  for (const event of ['end', 'error']) {
    if (event === 'error') await service.play([OTHER]);
    Object.assign(child.state, {epoch: child.state.epoch + 1, state: 'stopped', released: true, outputHealth: null});
    const {token, epoch} = child.state;
    child.send({event, token, epoch, released: true, code: 'PLAYBACK_FAILED', message: 'error',
      outputHealth: {...healthEvidence(token, epoch, '96000', 'stopped'), driverTimeouts: event === 'error' ? '2' : '0'}});
    const stopped = await service.getState();
    assert.equal(stopped.outputHealth.status, 'stopped');
    assert.equal(stopped.outputHealth.submittedFrames, '96000');
    assert.equal(stopped.outputHealth.driverTimeouts, event === 'error' ? '2' : '0');
    assert.deepEqual((await service.audioDetails()).outputHealth, stopped.outputHealth);
    assert.deepEqual(mapPlayer({...stopped, source: 'local'}, []).outputHealth, stopped.outputHealth);
  }
});

test('a legacy helper cannot claim WASAPI health by attaching unsolicited zeroes', async t => {
  const native = ownedChild({onCommand({row, child}) {
    if (row.name === 'open') child.state.outputHealth = healthEvidence(Number(row.args[0]), child.state.epoch + 1, '0');
  }});
  const {service} = await fixture(t, {native});
  await service.selectOutput(dac.id);
  const {outputHealth} = await service.play([OTHER]);
  assert.equal(service.capabilities().outputHealth, 0);
  assert.equal(outputHealth.submittedFrames, null);
  assert.equal(outputHealth.driverTimeouts, null);
});

test('ALSA output does not acquire WASAPI evidence', async t => {
  const alsa = {id: 'alsa:hw:1', mode: 'alsa-hw', name: 'hw:1', device: 'hw:1', exclusive: true};
  const native = ownedChild({deviceRows: [alsa], capabilities: {outputHealth: 1}});
  const {service} = await fixture(t, {native});
  await service.selectOutput(alsa.id);
  const {outputHealth} = await service.play([OTHER]);
  assert.equal(outputHealth.mode, 'alsa-hw');
  assert.equal(outputHealth.submittedFrames, null);
  assert.equal(outputHealth.driverTimeouts, null);
});

test('extends a compatible album with a bounded tail and clears it before a queue edit', async t => {
  const native = ownedChild({capabilities: {gapless: true, gaplessRefill: true}});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const album = Array.from({length: 24}, (_, index) => select(path.join(DIR, `录音-${index}.wav`)));
  await service.play(album);
  const [child] = native.children;
  assert.equal(child.continuation.length, 16);
  const firstTail = child.continuation.at(-1)[0];
  child.transition();
  child.transition();
  await until(() => child.continuation.at(-1)[0] > firstTail);
  const extension = native.commands.find(row => row.name === 'append-files');
  assert.equal(Number(extension.args[0]), firstTail);
  assert.equal(child.continuation.length, 16);
  assert.equal(native.opens().length, 1);
  await service.queueAdd([SECOND_FLAC]);
  assert.equal(child.continuation.length, 0);
  assert.equal(service.queueList().items[0].path, SECOND_FLAC);
  assert.equal(service.playbackContext().currentIndex, 2);
});

test('negotiated signal-path caps and volume reach the public local state without implying DAC readback', async t => {
  const source = {format: 'S24_32LE', sampleRate: 96000, channels: 2, bitsPerSample: 24, containerBits: 32, layout: 'interleaved'};
  const output = {...source, format: 'S24LE', containerBits: 24};
  const hardware = {...source, format: 'S32LE', bitsPerSample: 32};
  const native = ownedChild({capabilities: cueCapabilities, onCommand({row, child, fail}) {
    if (row.name === 'open') child.state.signalPath = {mode: dac.mode, source: {...source, leaked: true}, output, hardware,
      volume: Number(row.args[5]), devicePath: 'private'};
    if (row.name === 'volume') child.state.signalPath = {...child.state.signalPath, volume: Number(row.args[0])};
    if (row.name === 'seek') {
      child.state.signalPath = null;
      fail('SEEK_FAILED', false); return true;
    }
    return false;
  }});
  const {service} = await fixture(t, {native});
  await service.selectOutput(dac.id);
  await service.setVolume(0.25);
  const expected = {mode: dac.mode, source, output, hardware, volume: 0.25};
  const opened = await service.play([OTHER]);
  assert.deepEqual(opened.signalPath, expected);
  assert.deepEqual(mapPlayer({...opened, source: 'local'}, []).signalPath, expected);
  assert.equal(mapPlayer({...opened, source: 'other'}, []).signalPath, null);
  assert.equal(mapPlayer({...opened, source: 'local', conflictingSources: ['local', 'other']}, []).signalPath, null);
  const details = await service.audioDetails();
  assert.deepEqual(details.signalPath, expected);
  assert.equal(details.actualDacRate, null);
  assert.deepEqual(details.measured, {exclusive: null, sampleRate: 96000, bitsPerSample: 32, channels: 2});
  assert.match(details.unknowns[0], /DAC.*未独立测量/u);
  assert.deepEqual((await service.setVolume(1)).signalPath, {...expected, volume: 1});
  assert.equal((await service.pause()).signalPath, null);
  assert.equal(native.commands.at(-1).name, 'stop');
  assert.equal((await service.audioDetails()).released, true);
  assert.equal((await service.seek(2)).signalPath, null);
  assert.deepEqual((await service.resume()).signalPath, {...expected, volume: 1});
  await assert.rejects(service.seek(2), {code: 'SEEK_FAILED'});
  assert.equal((await service.getState()).signalPath, null);
  await service.play([OTHER]);
  await service.selectOutput(defaultOutput.id);
  assert.equal((await service.audioDetails()).signalPath, null);
  assert.equal((await service.stop()).signalPath, null);
});

test('invalid signal-path claims fail protocol verification and cannot leak to player or details', async t => {
  const pcm = {format: 'S16LE', sampleRate: 48000, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'};
  const valid = {mode: 'default', source: pcm, output: pcm, hardware: null, volume: 1};
  for (const [name, signalPath] of Object.entries({
    wrongMode: {...valid, mode: 'alsa-hw'}, wrongVolume: {...valid, volume: 0.75}, invalidVolume: {...valid, volume: 1.01},
    invalidPcm: {...valid, output: {...pcm, bitsPerSample: 32}}, unknownLayout: {...valid, source: {...pcm, layout: 'unknown'}},
    invalidHardware: {...valid, hardware: {format: 'S16LE'}}
  })) {
    await t.test(name, async subtest => {
      const native = ownedChild({capabilities: cueCapabilities, onCommand({row, child}) {
        if (row.name === 'open') child.state.signalPath = signalPath;
        return false;
      }});
      const {service} = await fixture(subtest, {native});
      await assert.rejects(service.play([OTHER]), {code: 'STILL_GSTREAMER_PROTOCOL'});
      assert.equal((await service.getState()).signalPath, null);
      assert.equal((await service.audioDetails()).signalPath, null);
      assert.equal(native.children[0].kills, 1);
    });
  }
});

test('withLibraryEdit rebuilds a verified file tail on the original occurrence', async t => {
  const native = ownedChild({capabilities: {gapless: true, gaplessRefill: true}});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const album = [1, 2, 3].map(index => select(path.join(DIR, `edit-${index}.wav`)));
  await service.play(album);
  const [child] = native.children;
  const original = child.continuation[0][0], token = child.state.token;
  await service.withLibraryEdit(async () => assert.deepEqual(child.continuation, []));
  await until(() => child.continuation.length === 2);
  assert.equal(child.state.token, token);
  assert.notEqual(child.continuation[0][0], original);
  child.transition();
  assert.equal((await service.getState()).currentTrack.path, album[1].path);
  assert.equal(native.opens().length, 1);
});

for (const scenario of ['split', 'merge', 'revision conflict', 'write failure']) {
  test(`album latch follows Edition commit or rollback: ${scenario}`, async t => {
    const native = ownedChild({capabilities: {gapless: true, gaplessRefill: true}});
    const {service, dataDir} = await fixture(t, {native, resolveLocation: verifiedCue});
    const root = await fs.realpath(dataDir);
    let rejectWrite = false;
    const library = createLibraryService({dataDir: root, metadataParser: () => ({common: {}, format: {}}),
      beforePublish: tracks => service.refreshLibraryEditions(tracks),
      fileSystem: {...fs, async rename(from, to) {
        if (rejectWrite && to === path.join(root, 'library.json')) throw Object.assign(new Error('write failed'), {code: 'EIO'});
        return fs.rename(from, to);
      }}});
    t.after(() => library.close());
    const files = ['first.wav', 'second.wav', 'third.wav'].map(name => path.join(root, name));
    for (const file of files) await fs.writeFile(file, 'audio');
    await library.initialize();
    await library.importFiles(files);
    const assets = library.list().tracks.map(track => track.assetId);
    const {editionId} = await library.updateOverride({action: 'split', expectedRevision: library.list().revision,
      assetIds: scenario === 'split' ? assets : assets.slice(0, 2)});
    const tracks = library.list().tracks;
    const first = await service.play(tracks);
    const [child] = native.children;
    const token = child.state.token;
    const {endLatch} = await service.setEndLatch({mode: 'album', playbackOccurrence: first.playbackOccurrence});
    assert.equal(endLatch.terminalTrackId, tracks[scenario === 'split' ? 2 : 1].id);
    const expectedRevision = library.list().revision - (scenario === 'revision conflict' ? 1 : 0);
    rejectWrite = scenario === 'write failure';
    const edit = service.withLibraryEdit(guard => {
      assert.deepEqual(child.continuation, []);
      return library.updateOverride(scenario === 'split' ? {action: 'split', assetIds: [assets[0]], expectedRevision} :
        {action: 'merge', editionId, assetIds: [assets[2]], expectedRevision}, guard);
    });
    const rollback = rejectWrite || scenario === 'revision conflict';
    if (rollback) await assert.rejects(edit, {code: rejectWrite ? 'EIO' : 'ERR_STILL_REVISION'});
    else await edit;
    const state = await service.getState();
    assert.equal(state.state, 'playing');
    assert.equal(state.playbackOccurrence, first.playbackOccurrence);
    assert.equal(child.state.token, token);
    assert.deepEqual(service.playbackContext().items.map(row => row.editionKey), library.list().tracks.map(row => row.editionKey));
    if (rollback) assert.deepEqual(state.endLatch, endLatch);
    else {
      assert.equal(state.endLatch.state, 'idle');
      assert.equal(state.endLatch.terminalTrackId, null);
      assert.equal(state.endLatch.editionKey, null);
    }
    await until(() => child.continuation.length === (rollback ? 1 : 2));
    child.transition();
    assert.equal((await service.getState()).currentTrack.id, tracks[1].id);
    if (rollback) {
      child.endTrack();
      await turn();
      assert.equal((await service.getState()).endLatch.state, 'completed');
    } else {
      child.transition();
      assert.equal((await service.getState()).currentTrack.id, tracks[2].id);
    }
    assert.equal(native.opens().length, 1);
  });
}

test('withLibraryEdit falls back to EOS when a cleared file sequence rejects append', async t => {
  const native = ownedChild({capabilities: {gapless: true, gaplessRefill: true}, onCommand({row, fail}) {
    if (row.name !== 'append-files') return false;
    fail('CONTINUATION_UNSUPPORTED', false);
    return true;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const album = [1, 2].map(index => select(path.join(DIR, `cleared-${index}.wav`)));
  await service.play(album);
  await service.withLibraryEdit(async () => {});
  await until(() => native.commands.some(row => row.name === 'append-files'));
  native.children[0].endTrack();
  await until(() => service.playbackContext().currentIndex === 1);
  assert.equal((await service.getState()).currentTrack.path, album[1].path);
  assert.equal(native.opens().length, 2);
});

for (const scenario of ['success', 'revision conflict', 'write failure', 'EOS during edit', 'stop', 'cancel']) {
  test(`withLibraryEdit fences old continuations: ${scenario}`, async t => {
    const native = ownedChild({capabilities: cueCapabilities});
    const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
    await service.play(cueLocations);
    const child = native.children[0];
    assert.equal(child.continuation.length, 2);
    const failure = scenario === 'revision conflict' ? 'ERR_STILL_REVISION' : scenario === 'write failure' ? 'EIO' : null;
    const edit = service.withLibraryEdit(async () => {
      assert.deepEqual(child.continuation, []);
      if (failure) throw Object.assign(new Error(scenario), {code: failure});
      if (scenario === 'EOS during edit') child.endTrack();
      if (scenario === 'stop') await service.stop();
      if (scenario === 'cancel') await service.cancelPending();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(native.opens().length, 1);
      return 'saved';
    });
    if (failure) await assert.rejects(edit, {code: failure});
    else assert.equal(await edit, 'saved');
    if (scenario !== 'EOS during edit' && scenario !== 'stop') child.endTrack();
    if (scenario === 'stop' || scenario === 'cancel') {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal((await service.getState()).state, 'stopped');
      assert.equal(native.opens().length, 1);
    } else {
      await until(() => service.playbackContext().currentIndex === 1);
      assert.equal((await service.getState()).currentTrack.subsong, 2);
      assert.equal(native.opens().length, 2);
    }
  });
}

test('a physical same-file CUE run publishes each new logical occurrence without another open', async t => {
  const native = ownedChild({capabilities: cueCapabilities});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const first = await service.play([...cueLocations, OTHER]);
  const child = native.children[0], firstContext = service.playbackContext();
  assert.equal(native.opens().length, 1);
  assert.deepEqual(child.continuation.map(([, start, end]) => [start, end]), [[10 * NS, 20 * NS], [20 * NS, -1]]);
  child.transition();
  const second = await service.getState(), secondContext = service.playbackContext();
  assert.equal(second.currentTrack.subsong, 2);
  assert.equal(second.position, 0);
  assert.equal(second.duration, 10);
  assert.equal(secondContext.currentIndex, 1);
  assert.notEqual(first.playbackOccurrence, second.playbackOccurrence);
  assert.notEqual(firstContext.selectionToken, secondContext.selectionToken);
  await assert.rejects(service.seek({position: 2, playbackOccurrence: first.playbackOccurrence}), {code: 'STILL_CONTEXT_CHANGED'});
  assert.equal((await service.seek({position: 4, playbackOccurrence: second.playbackOccurrence})).position, 4);
  assert.deepEqual(native.commands.find(({name}) => name === 'seek').args, [String(14 * NS), String(child.state.token)]);
  child.transition();
  assert.equal((await service.getState()).currentTrack.subsong, 3);
  assert.equal(native.opens().length, 1);
  child.endTrack();
  await until(() => service.playbackContext().currentIndex === 3);
  assert.equal((await service.getState()).currentTrack.path, OTHER);
  assert.equal(native.opens().length, 2);
});

test('a native boundary that wins a seek race preserves the new track and rejects the stale seek', async t => {
  const native = ownedChild({capabilities: cueCapabilities, onCommand({row, child, fail}) {
    if (row.name !== 'seek') return false;
    assert.equal(Number(row.args[1]), child.state.token);
    child.transition();
    fail('STALE_PLAYBACK', false); return true;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const first = await service.play(cueLocations);
  await assert.rejects(service.seek({position: 6, playbackOccurrence: first.playbackOccurrence}), {code: 'STILL_CONTEXT_CHANGED'});
  const current = await service.getState();
  assert.equal(current.currentTrack.subsong, 2);
  assert.equal(current.position, 0);
  assert.notEqual(current.playbackOccurrence, first.playbackOccurrence);
  assert.equal(native.opens().length, 1);
});

test('CUE continuity requires matching identity, exactly adjacent segments, and a bounded verification wait', async t => {
  for (const [name, mutate] of Object.entries({
    unverified: segment => ({...segment, witness: undefined}),
    replaced: segment => ({...segment, witness: '1:2:3:5:6'}),
    differentFile: segment => ({...segment, path: OTHER}),
    nonAdjacent: segment => ({...segment, startNs: segment.startNs + 1}),
    unavailable: () => {throw new Error('The successor disappeared');},
    unresolved: () => new Promise(() => {})
  })) {
    await t.test(name, async subtest => {
      const native = ownedChild({capabilities: cueCapabilities});
      const {service} = await fixture(subtest, {native, resolveLocation: location => {
        const segment = verifiedCue(location);
        return location.subsong === 2 ? mutate(segment) : segment;
      }});
      assert.equal((await service.play(cueLocations)).currentTrack.subsong, 1);
      assert.equal(native.opens()[0].args.length, 7);
      assert.deepEqual(native.children[0].continuation, []);
    });
  }
});

test('unsupported native continuation geometry falls back to a single safely released open', async t => {
  const native = ownedChild({capabilities: cueCapabilities, onCommand({row, fail}) {
    if (row.name === 'open' && row.args.length === 8) {fail('CONTINUATION_UNSUPPORTED'); return true;}
    return false;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  assert.equal((await service.play(cueLocations)).currentTrack.subsong, 1);
  assert.deepEqual(native.opens().map(({args}) => args.length), [8, 7]);
  assert.ok(Number(native.opens()[1].args[0]) > Number(native.opens()[0].args[0]));
});

test('queue insertion force-clears already buffered future PCM before committing priority', async t => {
  const forced = delayed();
  const native = ownedChild({capabilities: cueCapabilities, onCommand({row, child, fail, normal}) {
    if (row.name !== 'clear-next') return false;
    if (row.args[1] === 'force') forced.resolve(normal);
    else {
      const {token, epoch, positionNs} = child.state;
      fail('CONTINUATION_TOO_LATE', false, {token, epoch, positionNs});
    }
    return true;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const first = await service.play(cueLocations);
  await service.seek(6);
  await service.pause();
  const adding = service.queueAdd([select(OTHER, '待播优先')]);
  const acknowledge = await forced.promise;
  assert.deepEqual(service.queueList().items, []);
  assert.equal((await service.getState()).position, 6);
  acknowledge();
  assert.equal((await adding).items[0].title, '待播优先');
  const cleared = await service.getState();
  assert.equal(cleared.playbackOccurrence, first.playbackOccurrence);
  assert.equal(cleared.state, 'paused');
  assert.equal(cleared.position, 6);
  assert.deepEqual(native.children[0].continuation, []);
  await service.resume();
  native.children[0].endTrack();
  await until(() => service.queueList().items.length === 0);
  assert.equal((await service.getState()).currentTrack.title, '待播优先');
});

test('repeat is committed against the native occurrence that already entered during cancellation', async t => {
  let raced = false;
  const native = ownedChild({capabilities: cueCapabilities, onCommand({row, child, fail}) {
    if (row.name !== 'clear-next' || raced) return false;
    raced = true;
    child.transition();
    const {token, epoch, positionNs} = child.state;
    fail('CONTINUATION_TOO_LATE', false, {token, epoch, positionNs});
    return true;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  await service.play(cueLocations);
  const child = native.children[0], oldToken = child.state.token;
  const changed = await service.setOrder(2);
  assert.equal(changed.currentTrack.subsong, 2);
  assert.equal(changed.playbackOrder.id, 2);
  assert.deepEqual(native.commands.filter(({name}) => name === 'clear-next').map(({args}) => args), [[String(oldToken)], [String(child.state.token)]]);
  child.endTrack();
  await until(() => service.playbackContext().status === 'ready' && service.playbackContext().playbackOccurrence !== changed.playbackOccurrence);
  const repeated = await service.getState();
  assert.equal(repeated.currentTrack.subsong, 2);
  assert.equal(repeated.state, 'playing');
  assert.equal(native.opens().at(-1).args.length, 7);
});

test('sleep stop releases a planned CUE stream without automatic reopening', async t => {
  const native = ownedChild({capabilities: cueCapabilities});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  t.after(() => coordinator.close());
  await coordinator.play({input: cueLocations});
  assert.equal(native.children[0].continuation.length, 2);
  const timedStop = await coordinator.stopAndReleaseForCurrentSource({source: 'local',
    generation: coordinator.currentGeneration(), origin: 'sleep-timer'});
  assert.equal(timedStop.released, true);
  assert.deepEqual(native.children[0].continuation, []);
  assert.equal(native.opens().length, 1);
  await coordinator.play({input: cueLocations});
  assert.equal(native.children[0].continuation.length, 2);
  await service.releaseOutput();
  assert.equal(native.children[0].state.released, true);
  assert.deepEqual(native.children[0].continuation, []);
  assert.equal((await service.audioDetails()).signalPath, null);
  assert.equal(native.opens().length, 2);
});

test('manual next and previous keep navigating the occurrence committed by a CUE transition', async t => {
  const native = ownedChild({capabilities: cueCapabilities});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  await service.play(cueLocations);
  const manualNext = await service.next();
  assert.equal(manualNext.currentTrack.subsong, 2);
  assert.equal(native.opens().length, 2);
  native.children[0].transition();
  assert.equal((await service.getState()).currentTrack.subsong, 3);
  const previous = await service.previous();
  assert.equal(previous.currentTrack.subsong, 2);
  assert.notEqual(previous.playbackOccurrence, manualNext.playbackOccurrence);
  assert.equal(native.opens().length, 3);
});

test('separate-file gapless planning includes only an inspected, witnessed prefix of whole PCM files', async t => {
  const mixed = OTHER;
  const another = path.join(DIR, '后续 FLAC.flac');
  const inspected = [];
  const native = ownedChild({capabilities: {gapless: true}});
  const {service} = await fixture(t, {native, resolveLocation(location) {inspected.push(location.path); return verifiedCue(location);}});
  const opening = await service.play([AUDIO, SECOND_FLAC, mixed, another]);
  const next = native.opens()[0].args[7].split(',');
  assert.equal(next[0], 'files');
  assert.equal(next.length, 2);
  const [token, uri, witness] = next[1].split(':');
  assert.equal(fileURLToPath(decode(uri)), SECOND_FLAC);
  assert.equal(decode(witness), verifiedWitness);
  assert.deepEqual(inspected, [AUDIO, SECOND_FLAC]);
  native.children[0].transition(51 * NS);
  const transitioned = await service.getState();
  assert.equal(transitioned.currentTrack.path, SECOND_FLAC);
  assert.equal(transitioned.position, 0);
  assert.equal(transitioned.duration, 51);
  assert.notEqual(opening.playbackOccurrence, transitioned.playbackOccurrence);
  assert.equal(native.opens().length, 1);
  await service.seek(3);
  assert.deepEqual(native.commands.find(row => row.name === 'seek').args, [String(3 * NS), token]);
  native.children[0].endTrack();
  await until(() => service.playbackContext().currentIndex === 2);
  assert.equal((await service.getState()).currentTrack.path, mixed);
});

test('when the native file successor is incompatible, ordinary EOS still opens the intended track once', async t => {
  const native = ownedChild({capabilities: {gapless: true}, onCommand({row, child, normal}) {
    if (row.name !== 'open' || row.args.length !== 8) return false;
    normal();
    child.continuation = [];
    return true;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  await service.play([AUDIO, SECOND_FLAC]);
  assert.equal(native.opens().length, 1);
  native.children[0].endTrack();
  await until(() => service.playbackContext().currentIndex === 1);
  assert.equal((await service.getState()).currentTrack.path, SECOND_FLAC);
  assert.equal(native.opens().length, 2);
});

test('the gapless plan obeys count and wire size limits without blocking an ordinary open', async t => {
  const tooLong = path.join(DIR, `${'文'.repeat(3200)}.flac`);
  const native = ownedChild({capabilities: {gapless: true}});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  await service.play([AUDIO, ...Array.from({length: 20}, (_, i) => path.join(DIR, `${i}.flac`))]);
  assert.equal(native.children[0].continuation.length, 16);
  await service.play([tooLong, path.join(DIR, `${'字'.repeat(3200)}.flac`)]);
  assert.equal(native.opens()[1].args.length, 7);
  assert.equal((await service.getState()).currentTrack.path, tooLong);
});

test('a verified natural end racing continuation cancellation still honors a newly queued track', async t => {
  const native = ownedChild({capabilities: cueCapabilities, onCommand({row, child, fail}) {
    if (row.name !== 'clear-next') return false;
    child.endTrack();
    fail('NO_PLAYBACK'); return true;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  await service.play(cueLocations);
  assert.equal((await service.queueAdd([select(OTHER, '待播优先')])).items[0].title, '待播优先');
  await until(() => service.queueList().items.length === 0);
  assert.equal((await service.getState()).currentTrack.title, '待播优先');
  assert.equal(native.opens().length, 2);
});

test('a DAC change drains the old gain, checks online after release and opens at the new capped gain', async t => {
  const gain = delayed(), deviceRows = [defaultOutput, dac];
  const native = ownedChild({deviceRows, capabilities: {precisionPolicy: 1, submittedSignalPath: 1, hifiAnalysis: 1},
    onCommand({row, normal}) {
      if (row.name === 'volume') {gain.resolve(normal); return true;}
      return false;
    }});
  const {dataDir, service} = await fixture(t, {native});
  await fs.writeFile(path.join(dataDir, 'gstreamer-volume.json'), JSON.stringify({version: 2,
    default: {volume: 1, limit: 1}, devices: [{id: dac.id, volume: 0.99, limit: 0.25}]}));
  const old = await service.play([AUDIO]);
  const updating = assert.rejects(service.setVolume(0.87), {code: 'STILL_CANCELLED'});
  const acknowledge = await gain.promise;
  const switching = service.selectOutput(dac.id);
  await turn();
  assert.equal(native.commands.some(row => row.name === 'stop'), false);
  acknowledge(); await updating;
  const result = await switching;
  assert.ok(result.outputRevision > old.outputRevision);
  assert.equal(result.volumeClamped, true);
  assert.equal((await service.previewRoute()).volume, 0.25);
  assert.equal((await service.audioDetails()).limit, 0.25);
  await assert.rejects(service.setVolume({volume: 1, outputRevision: old.outputRevision}), {code: 'STILL_OUTPUT_CHANGED'});
  await service.play([OTHER]);
  assert.equal(native.opens().at(-1).args[5], '0.25');
  const commands = native.commands.map(row => row.name);
  const discovery = commands.indexOf('outputs', commands.indexOf('stop'));
  assert.ok(discovery > commands.indexOf('stop') && discovery < commands.lastIndexOf('open'));
  assert.equal((await service.selectOutput('default')).volume, 0.87);
});

test('a target that goes offline during release cannot replace the committed profile', async t => {
  const deviceRows = [defaultOutput, dac];
  const native = ownedChild({deviceRows, onCommand({row}) {
    if (row.name === 'stop') deviceRows.pop();
  }});
  const {service} = await fixture(t, {native});
  await service.setVolume(0.66);
  const before = await service.play([AUDIO]);
  await assert.rejects(service.selectOutput(dac.id), {code: 'STILL_OUTPUT_DISCONNECTED'});
  const state = await service.getState();
  assert.deepEqual([state.outputId, state.volume, state.outputRevision, state.state], ['default', 0.66, before.outputRevision, 'stopped']);
});

test('lowering a ceiling waits for matching attenuation before persistence; missing proof stops output', async t => {
  const gate = delayed(); let verify = true;
  const native = ownedChild({onCommand({row, child, reply}) {
    if (row.name !== 'volume') return false;
    if (verify) gate.resolve(() => reply({...child.state, volume: Number(row.args[0])}));
    else reply(child.state);
    return true;
  }});
  const {service, dataDir} = await fixture(t, {native});
  const file = path.join(dataDir, 'gstreamer-volume.json');
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8')).default;
  await service.setVolume(0.9); await service.play([AUDIO]);
  const lower = limit => service.setAudioPreferences({volumeLimit: {deviceId: 'default', limit}});
  const work = lower(0.3), confirm = await gate.promise;
  assert.deepEqual(await read(), {volume: 0.9, limit: 1});
  confirm(); assert.equal((await work).volume, 0.3);
  assert.deepEqual(await read(), {volume: 0.3, limit: 0.3});
  verify = false;
  await assert.rejects(lower(0.1), {code: 'STILL_VOLUME_UNVERIFIED'});
  assert.equal(native.children[0].state.released, true);
  assert.equal((await service.setVolume(1)).volumeClamped, true);
  assert.deepEqual(await read(), {volume: 0.3, limit: 0.3});
});

test('confirmed gain is retained if writing a new ceiling fails', async t => {
  const native = ownedChild({onCommand({row, child}) {
    if (row.name === 'volume') child.state.volume = Number(row.args[0]);
  }});
  const {dataDir, service} = await fixture(t, {native});
  await service.play([AUDIO]);
  await fs.mkdir(path.join(dataDir, 'gstreamer-volume.json'));
  await assert.rejects(service.setAudioPreferences({volumeLimit: {deviceId: 'default', limit: 0.1}}),
    {code: 'STILL_VOLUME_PREFERENCE_WRITE_FAILED'});
  assert.equal((await service.getState()).volume, 0.1);
  await service.play([OTHER]);
  assert.equal(native.opens().at(-1).args[5], '0.1');
});

for (const route of ['pcm', 'dsp', 'dop', 'asio-native']) test(`resume ${route} opens once at the witnessed offset without a zero-start seek`, async t => {
  const native = ownedChild({capabilities: {signalPath: true, gapless: true, pcmProcessing: 1, dsdTransport: 1, precisionPolicy: 1, outputHealth: 1},
    onCommand({row, child}) {
      if (row.name === 'open') child.state.outputHealth = {...healthEvidence(Number(row.args[0]), child.state.epoch + 1, '512'),
        wasapiMode: 'push', driverTimeouts: null};
      if (route === 'pcm' && row.name === 'open') {
        const source = {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'};
        child.state.signalPath = {mode: dac.mode, source, output: source, hardware: source, volume: Number(row.args[5])};
      }
      if (route === 'pcm' && row.name === 'resume') child.state.outputHealth = {...child.state.outputHealth, epoch: child.state.epoch + 1};
    }});
  const {dataDir, create} = await fixture(t, {native});
  const isDsd = ['dop', 'asio-native'].includes(route);
  const track = {path: isDsd ? path.join(DIR, 'track.dsf') : AUDIO, id: 't1', subsong: 0, duration: 80};
  const segment = {path: track.path, startNs: isDsd ? 0 : 10 * NS, stopNs: isDsd ? -1 : 90 * NS, witness: verifiedWitness};
  const library = {getTrack: () => track, list: () => ({tracks: [track]}), resolveGStreamerLocation: () => segment};
  const bookmark = createResumeBookmark({dataDir, persistUIState: true});
  const engine = create({resumeBookmark: bookmark, resolveLocation: () => segment, analysis: {probe: () => ({source: {rate: 44100}})}});
  await bookmark.observe({source: 'local', state: 'paused', position: 21.125, duration: 80, track, segment}, 'pause');
  if (isDsd) {
    const proof = route === 'dop' ? {bitRate: 2822400, wasapiMode: 'event', containerBits: 24} :
      {driver: 'USB DAC', clsid: '{12345678-1234-1234-1234-123456789abc}'};
    await fs.writeFile(path.join(dataDir, 'gstreamer-dsd-endpoints.json'), JSON.stringify({version: 1,
      routes: [{deviceId: dac.id, mode: route, ...proof}]}));
  }
  const ipc = createHandlers({localEngine: engine, library, resumeBookmark: bookmark, settings: {get: () => ({})}});
  await ipc['audio:select']({id: dac.id});
  if (route === 'dsp') await ipc['audio:preferences']({rateRule: {deviceId: dac.id, sourceRate: 44100, targetRate: 48000, mode: 'fixed'}});
  if (isDsd) {
    await assert.rejects(ipc['audio:preferences']({dsdMode: route}), {code: 'DSD_FULL_SCALE_CONFIRMATION_REQUIRED'});
    assert.equal((await ipc['audio:outputs']()).dsdMode, 'off');
    await ipc['audio:preferences']({dsdMode: route, confirmFullScaleDsd: true});
  }
  const boot = await ipc['app:bootstrap']();
  assert.equal(boot.player.source, null);
  assert.equal(boot.player.state, 'stopped');
  assert.equal(native.opens().length, 0);
  const playing = await ipc['player:resumeBookmark']({bookmarkRevision: boot.resumeBookmark.revision});
  assert.ok(Math.abs(playing.position - 21.125) < 1e-8);
  assert.equal(playing.source, 'local');
  assert.deepEqual(native.commands.filter(row => ['open', 'resume', 'seek'].includes(row.name)).map(row => row.name),
    route === 'pcm' ? ['open', 'resume'] : ['open']);
  const {args} = native.opens()[0];
  assert.equal(Number(args[2]), segment.startNs + 21125000000);
  assert.equal(args.includes('paused=1'), route === 'pcm');
  assert.equal(args.some(arg => arg.startsWith('files,')), false);
  assert.equal(args.some(arg => arg.startsWith('pcm=')), route === 'dsp');
  assert.equal(args.some(arg => arg.startsWith('dsd=')), isDsd);
  assert.equal(playing.outputHealth.submittedFrames, isDsd ? null : '512');
  assert.equal(playing.outputHealth.driverTimeouts, null);
  const stopped = await ipc['player:stop']();
  assert.equal(stopped.source, null);
  assert.deepEqual(stopped.outputHealth, {...playing.outputHealth, status: 'stopped'});
  assert.deepEqual((await ipc['player:state']()).outputHealth, stopped.outputHealth);
  assert.deepEqual((await ipc['audio:details']()).outputHealth, stopped.outputHealth);
});

for (const fault of ['none', 'device', 'cancel', 'eos']) {
  test(`private bookmark open hides preroll and proves release on ${fault}`, async t => {
    const deviceRows = [defaultOutput, dac];
    const pcm = {format: 'S16LE', sampleRate: 48000, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'};
    const native = ownedChild({deviceRows, capabilities: {signalPath: true}, onCommand({row, child, normal}) {
      if (row.name !== 'open') return;
      child.state.signalPath = {mode: 'default', source: pcm, output: pcm, hardware: null, volume: Number(row.args[5])};
      normal();
      if (fault === 'eos') child.endTrack();
      return true;
    }});
    const {dataDir, create} = await fixture(t, {native});
    const segment = {path: OTHER, startNs: 0, stopNs: -1, witness: verifiedWitness};
    const track = {...select(OTHER), id: 'bookmarked', duration: 100};
    const bookmark = createResumeBookmark({dataDir, persistUIState: true});
    await bookmark.observe({source: 'local', state: 'paused', position: 12, duration: 100, track, segment}, 'pause');
    const {row} = await bookmark.resolve({getTrack: () => track, resolveGStreamerLocation: () => segment});
    const entered = delayed(), finish = delayed(), controller = new AbortController(), updates = [];
    let reads = 0;
    const service = create({resumeBookmark: bookmark, onUpdate: value => updates.push(value), resolveLocation: async () => {
      if (++reads === 2) {
        entered.resolve();
        await finish.promise;
      }
      return segment;
    }});
    const playing = service.play({locations: [track], resumeBookmark: row}, {signal: controller.signal});
    playing.catch(() => {});
    if (['none', 'device', 'cancel'].includes(fault)) {
      await Promise.race([entered.promise, playing]);
      assert.equal((await service.getState()).state, 'stopped');
      assert.ok(updates.every(value => value.state !== 'paused' && value.state !== 'playing'));
      bookmark.check(row);
      if (fault === 'device') deviceRows.splice(0, 1);
      if (fault === 'cancel') controller.abort();
      finish.resolve();
    }
    if (fault === 'none') {
      const restored = await playing;
      assert.equal(restored.state, 'playing');
      assert.equal(restored.position, 12);
      assert.deepEqual(native.commands.map(({name}) => name).filter(name => name !== 'hello' && name !== 'outputs'),
        ['open', 'state', 'resume']);
    } else {
      await assert.rejects(playing);
      const details = await service.audioDetails();
      assert.equal(details.state, 'stopped');
      assert.equal(details.releaseEvidence?.kind, 'native-output-released');
      assert.equal(details.releaseEvidence.command, 'stop');
      assert.ok(updates.every(value => value.state !== 'paused' && value.state !== 'playing'));
      assert.equal(native.commands.some(command => ['resume', 'seek'].includes(command.name)), false);
    }
    assert.equal(native.opens().length, 1);
    assert.ok(native.opens()[0].args.includes('paused=1'));
  });
}

const bookmarkSampleRate = 32000;
const bookmarkFrameNs = NS / bookmarkSampleRate;
for (const {label, phase, patch, accepted = false} of [
  {label: 'paused position one frame after the start', phase: 'open', accepted: true,
    patch: (_, args) => ({positionNs: Number(args[2]) + bookmarkFrameNs})},
  {label: 'paused position 1 ns before the start', phase: 'open',
    patch: (_, args) => ({positionNs: Number(args[2]) - 1})},
  {label: 'paused position 1 ns past one frame', phase: 'open',
    patch: (_, args) => ({positionNs: Number(args[2]) + bookmarkFrameNs + 1})},
  {label: 'paused state with a different token', phase: 'state', patch: ({token}) => ({token: token + 1})},
  {label: 'paused state with a different epoch', phase: 'state', patch: ({epoch}) => ({epoch: epoch + 1})},
  {label: 'paused state reports playing', phase: 'state', patch: () => ({state: 'playing'})},
  {label: 'playing position below the resume window', phase: 'resume',
    patch: ({positionNs}) => ({positionNs: positionNs - bookmarkFrameNs - 1})},
  {label: 'playing position above the resume window', phase: 'resume',
    patch: ({positionNs}) => ({positionNs: positionNs + bookmarkFrameNs + 1})},
  {label: 'resume retains the paused epoch', phase: 'resume', patch: ({epoch}) => ({epoch})},
  {label: 'resume stays paused', phase: 'resume', patch: () => ({state: 'paused'})},
]) {
  test(`bookmark verifies ${label}`, async t => {
    const pcm = {format: 'S16LE', sampleRate: bookmarkSampleRate, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'};
    const native = ownedChild({capabilities: {signalPath: true}, onCommand({row, child, normal}) {
      if (row.name === 'open') {
        child.state.signalPath = {mode: 'default', source: pcm, output: pcm, hardware: null, volume: Number(row.args[5])};
      }
      if (row.name !== phase || (phase === 'state' && child.state.state !== 'paused')) return;
      normal(patch(child.state, row.args));
      return true;
    }});
    const {dataDir, create} = await fixture(t, {native, monotonicClock: () => 0});
    const track = {...cueLocations[1], id: 'bookmarked-cue', duration: 10};
    const segment = {...verifiedCue(track), sampleRange: {sampleRate: bookmarkSampleRate,
      startSample: 10 * bookmarkSampleRate, stopSample: 20 * bookmarkSampleRate}};
    const bookmark = createResumeBookmark({dataDir, persistUIState: true});
    await bookmark.observe({source: 'local', state: 'paused', position: 2, duration: 10, track, segment}, 'pause');
    const {row} = await bookmark.resolve({getTrack: () => track, resolveGStreamerLocation: () => segment});
    const service = create({resumeBookmark: bookmark, resolveLocation: () => segment});
    const playing = service.play({locations: [track], resumeBookmark: row});
    const playbackCommands = () => native.commands.map(({name}) => name).filter(name => name !== 'hello' && name !== 'outputs');
    if (accepted) {
      assert.equal((await playing).state, 'playing');
      assert.deepEqual(playbackCommands(), ['open', 'state', 'resume']);
    } else {
      await assert.rejects(playing, {code: 'STILL_BOOKMARK_CHANGED'});
      const phases = ['open', 'state', 'resume'];
      assert.deepEqual(playbackCommands(), [...phases.slice(0, phases.indexOf(phase) + 1), 'stop']);
      const details = await service.audioDetails();
      assert.equal(details.state, 'stopped');
      assert.equal(details.releaseEvidence?.kind, 'native-output-released');
      assert.equal(details.releaseEvidence.command, 'stop');
    }
    assert.equal(native.opens().length, 1);
    const {args} = native.opens()[0];
    assert.equal(Number(args[2]), segment.startNs + 2 * NS);
    assert.ok(args.includes('paused=1'));
  });
}

test('pause, stop, sleep and quit capture pre-release position; EOS and new selections clear bookmarks', async t => {
  const {native, dataDir, create} = await fixture(t);
  const resumeBookmark = createResumeBookmark({dataDir, persistUIState: true});
  const engine = create({resumeBookmark, resolveLocation: verifiedCue});
  const coordinator = createPlaybackCoordinator({engines: {local: engine}});
  const track = {...select(AUDIO), id: 'a'}, other = {...select(OTHER), id: 'b'};
  const play = (item = track) => coordinator.play({input: [item]});
  const read = async () => {await resumeBookmark.drain(); return JSON.parse(await fs.readFile(path.join(dataDir, 'resume-bookmark.json'), 'utf8'));};
  const check = async (reason, positionMs) => {
    const saved = await read(); assert.deepEqual([saved.reason, saved.positionMs], [reason, positionMs]);
  };
  await play(); const [child] = native.children;
  child.state.positionNs = 12 * NS;
  await coordinator.command('pause'); await check('pause', 12000);
  await coordinator.command('resume'); child.state.positionNs = 13 * NS;
  await coordinator.command('stop'); await check('stop', 13000);
  await play(); child.state.positionNs = 22 * NS;
  await coordinator.setEndLatch({mode: 'track'});
  await coordinator.stopAndReleaseForCurrentSource({generation: coordinator.currentGeneration(), origin: 'sleep-timer', source: 'local'});
  await check('sleep-timer', 22000);
  assert.equal((await engine.getState()).endLatch.mode, 'off');
  await play(other); await assert.rejects(read(), {code: 'ENOENT'});
  child.state.positionNs = 16 * NS; await coordinator.command('pause'); await coordinator.command('resume');
  child.endTrack(); await assert.rejects(read(), {code: 'ENOENT'});
  await play(); child.state.positionNs = 45 * NS;
  await coordinator.close(); await engine.close(); await check('quit', 45000);
});

test('track latch cuts buffered CUE, survives pause, resume and seek; EOS proof beats repeat and queued items', async t => {
  let completed = 0;
  const native = ownedChild({capabilities: cueCapabilities});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue, onEndLatchReleased: () => completed++});
  const first = await service.play(cueLocations);
  const child = native.children[0];
  assert.equal(child.continuation.length, 2);
  await service.setEndLatch({mode: 'track', playbackOccurrence: first.playbackOccurrence});
  assert.equal(child.continuation.length, 0);
  assert.equal(native.commands.at(-1).name, 'clear-next');
  await service.pause(); await service.seek(2); await service.resume();
  assert.equal((await service.getState()).endLatch.state, 'armed');
  await service.queueAdd([OTHER]);
  assert.equal((await service.getState()).endLatch.mode, 'off');
  await service.setOrder(2); await service.setEndLatch({mode: 'track'});
  child.endTrack(); await turn();
  assert.equal((await service.getState()).endLatch.state, 'completed');
  assert.equal(service.queueList().items.length, 1);
  assert.equal(native.opens().length, 1);
  assert.equal(native.commands.some(row => row.name === 'stop'), false);
  assert.equal(completed, 1);
});

test('album latch rejects order changes and stops before another edition, leaving existing queued tracks alone', async t => {
  const native = ownedChild({capabilities: cueCapabilities});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const tracks = cueLocations.map((track, index) => ({...track, id: String(index), editionKey: index < 2 ? 'a' : 'b'}));
  await service.play(tracks);
  const child = native.children[0];
  const armed = await service.setEndLatch({mode: 'album'});
  assert.equal(armed.endLatch.terminalTrackId, '1');
  assert.equal(child.continuation.length, 0);
  for (const order of [2, 3]) {
    assert.equal((await service.setOrder(order)).endLatch.mode, 'off');
    await assert.rejects(service.setEndLatch({mode: 'album'}), {code: 'STILL_ALBUM_BOUNDARY_UNAVAILABLE'});
    await service.setOrder(1); await service.setEndLatch({mode: 'album'});
  }
  assert.equal((await service.next()).endLatch.state, 'idle');
  await service.previous();
  await service.queueAdd([OTHER]); await service.setEndLatch({mode: 'album'});
  child.endTrack(); await until(() => service.playbackContext().currentIndex === 1);
  assert.equal(child.continuation.length, 0);
  child.endTrack(); await turn();
  assert.equal((await service.getState()).endLatch.state, 'completed');
  assert.equal(service.queueList().items.length, 1);
});

test('manual playback, output changes and ABX invalidate boundaries; late EOS cannot complete a new occurrence', async t => {
  const {service, native} = await fixture(t);
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  const play = () => coordinator.play({input: [AUDIO, OTHER]});
  await play(); const [child] = native.children, old = child.state.token;
  await coordinator.setEndLatch({mode: 'track'});
  assert.equal((await play()).endLatch.state, 'idle');
  await coordinator.setEndLatch({mode: 'track'});
  child.send({event: 'end', released: true, token: old, epoch: child.state.epoch + 1});
  assert.equal((await coordinator.getState()).endLatch.state, 'armed');
  await service.selectOutput(dac.id);
  assert.equal((await coordinator.getState()).endLatch.state, 'idle');
  await play(); await coordinator.setEndLatch({mode: 'track'});
  const release = await coordinator.acquirePreview({leaseId: 'test'});
  assert.equal((await coordinator.getState()).endLatch.state, 'idle');
  release(); await coordinator.close();
});

test('an in-flight FLAC refill is drained before arming and cleared before any further transition', async t => {
  const gate = delayed();
  const native = ownedChild({capabilities: {gapless: true, gaplessRefill: true}, onCommand({row, normal}) {
    if (row.name === 'append-files') {gate.resolve(normal); return true;}
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  await service.play(Array.from({length: 24}, (_, i) => select(path.join(DIR, `${i}.flac`))));
  const child = native.children[0]; child.transition(); child.transition();
  const confirm = await gate.promise;
  const arm = service.setEndLatch({mode: 'track'}); confirm(); await arm;
  assert.deepEqual(native.commands.slice(-2).map(row => row.name), ['append-files', 'clear-next']);
  assert.equal(child.continuation.length, 0);
  child.endTrack(); await turn(); assert.equal(native.opens().length, 1);
});

test('CONTINUATION_TOO_LATE never transfers a latch or clear-next to a newer token', async t => {
  const native = ownedChild({capabilities: cueCapabilities, onCommand({row, child, fail}) {
    if (row.name !== 'clear-next') return false;
    child.transition();
    const {token, epoch, positionNs} = child.state;
    fail('CONTINUATION_TOO_LATE', false, {token, epoch, positionNs}); return true;
  }});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const first = await service.play(cueLocations);
  await assert.rejects(service.setEndLatch({mode: 'track', playbackOccurrence: first.playbackOccurrence}), {code: 'STILL_CONTEXT_CHANGED'});
  assert.equal(native.commands.filter(row => row.name === 'clear-next').length, 1);
  assert.equal((await service.getState()).endLatch.mode, 'off');
  native.children[0].transition();
  assert.equal((await service.getState()).currentTrack.subsong, 3);
});

test('end without proof delegates to the coordinator; a fresh safe read and stop proof complete exactly once', async t => {
  const released = delayed();
  const {native, service} = await fixture(t, {onEndLatchReleased: () => released.resolve()});
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  await coordinator.play({input: [AUDIO, OTHER]});
  await coordinator.setEndLatch({mode: 'track'});
  const child = native.children[0];
  child.state.epoch++;
  child.send({event: 'end', token: child.state.token, epoch: child.state.epoch, released: false});
  await released.promise;
  assert.equal((await coordinator.getState()).endLatch.state, 'completed');
  assert.equal(child.state.released, true);
  assert.equal(native.opens().length, 1);
  await coordinator.close();
});

test('unreleased terminal event cannot auto-advance or report completed without a verified coordinator stop', async t => {
  const {native, service} = await fixture(t);
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  await coordinator.play({input: [AUDIO, OTHER]});
  await coordinator.setEndLatch({mode: 'track'});
  const child = native.children[0];
  Object.assign(child.state, {state: 'stopped', epoch: child.state.epoch + 1, released: false});
  child.send({event: 'error', token: child.state.token, epoch: child.state.epoch, released: false, code: 'RELEASE_FAILED', message: 'error'});
  await turn(); await turn();
  const result = await coordinator.getState();
  assert.equal(result.endLatch.state, 'error');
  assert.equal(result.endLatch.error, '已停播，独占释放未确认');
  assert.equal(native.opens().length, 1);
  await coordinator.close();
});

test('an unsolicited successor cannot change the published occurrence or inherit its signal path', async t => {
  const native = ownedChild({capabilities: cueCapabilities});
  const {service} = await fixture(t, {native, resolveLocation: verifiedCue});
  const first = await service.play(cueLocations);
  const child = native.children[0], [wrongToken] = child.continuation[1];
  child.send({event: 'transition', previousToken: child.state.token, token: wrongToken, epoch: child.state.epoch + 1,
    positionNs: 20 * NS, durationNs: child.state.durationNs});
  const state = await service.getState();
  assert.equal(state.errorCode, 'STILL_GSTREAMER_PROTOCOL');
  assert.equal(state.playbackOccurrence, first.playbackOccurrence);
  assert.equal(state.signalPath, null);
  assert.equal(child.kills, 1);
});
