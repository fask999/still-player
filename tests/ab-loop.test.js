'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {EventEmitter} = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const {setTimeout: delay} = require('node:timers/promises');
const test = require('node:test');
const {createGStreamerService} = require('../src/main/gstreamer');
const {gstreamerRuntime} = require('../src/main/gstreamer-runtime');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {createResumeBookmark} = require('../src/main/resume-bookmark');
const {createHandlers, commandAvailability, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const {computeLoopGeometry, bytesPerFrame} = require('../src/main/ab-loop');

const NS = 1e9;
const defaultOutput = {id: 'default', name: 'System Default', mode: 'default', exclusive: false, device: null};
const dac = {id: 'wasapi:{0.0.0.00000000}.{g5-dac}', name: 'USB DAC', mode: 'wasapi-exclusive', exclusive: true, device: 'USB DAC'};
const baseCaps = {signalPath: true, contiguousCue: true, gapless: true, precisionPolicy: 1, pcmProcessing: 1, dspGapless: 1, abLoop: 1};

function ownedAbChild({capabilities = baseCaps, deviceRows = [defaultOutput, dac], pcmFormat = {
  format: 'S16LE', sampleRate: 48000, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'
}, onCommand, durationNs = 10 * NS} = {}) {
  const commands = [], children = [];
  function spawnImpl() {
    const child = new EventEmitter();
    child.pid = 9500 + children.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.continuation = [];
    child.kills = 0;
    child.abSeq = 0;
    child.ab = {
      phase: 'off', commandSeq: 0, aFrame: null, bFrame: null,
      crossfadeFrames: 0, effectivePeriodFrames: 0, logicalFrame: null,
      outputFrames: '0', commitFrame: null
    };
    child.state = {
      token: 0, epoch: 0, state: 'stopped', positionNs: 0, durationNs: -1, released: true,
      signalPath: null, pcmProcessing: null, abLoop: null
    };
    child.send = payload => child.stdout.write(JSON.stringify(payload) + '\n');
    child.exit = () => child.emit('exit', 0, null);
    child.kill = () => {child.kills++; queueMicrotask(child.exit); return true;};
    child.resetAb = (keepSeq = false) => {
      if (!keepSeq) child.abSeq = 0;
      child.ab = {
        phase: 'off', commandSeq: keepSeq ? child.abSeq : 0, aFrame: null, bFrame: null,
        crossfadeFrames: 0, effectivePeriodFrames: 0, logicalFrame: null,
        outputFrames: '0', commitFrame: null
      };
    };
    child.stdin = new Writable({write(buffer, _, done) {
      const [id, name, ...fields] = buffer.toString('utf8').trimEnd().split('\t');
      const row = {id: Number(id), name, args: fields};
      commands.push(row);
      queueMicrotask(() => {
        const reply = (payload = {}) => child.send({id: row.id, ok: true, ...payload});
        const fail = (code, released = false, details = {}) => child.send({id: row.id, ok: false, code, message: code, released, ...details});
        const snapshot = (patch = {}) => ({
          ...child.state,
          abLoop: capabilities.abLoop === 1 && child.state.state !== 'stopped' ? {...child.ab} : null,
          ...patch
        });
        const normal = (patch = {}) => {
          if (name === 'hello') return reply({protocol: 1, gstreamerVersion: '1.26.0', capabilities});
          if (name === 'outputs') return reply({outputs: deviceRows});
          if (name === 'open') {
            const [token, , start, stop] = fields;
            child.openStopNs = Number(stop) >= 0 ? Number(stop) : durationNs;
            const plan = fields[7] && !/^(?:pcm|dsd|paused|precision)=/u.test(fields[7]) ? fields[7].split(',') : [];
            child.continuation = plan.map(item => item.split(':').map(Number));
            child.resetAb(false);
            const mode = Buffer.from(fields[4], 'base64').toString('utf8') === 'default' ? 'default' : 'wasapi-exclusive';
            Object.assign(child.state, {
              token: Number(token), epoch: child.state.epoch + 1,
              state: fields.includes('paused=1') ? 'paused' : 'playing',
              positionNs: Number(start), durationNs, released: false,
              signalPath: {mode, source: pcmFormat, output: pcmFormat, hardware: pcmFormat, volume: Number(fields[5])}
            });
          } else if (name === 'pause' || name === 'resume') {
            child.state.state = name === 'pause' ? 'paused' : 'playing';
            child.state.epoch++;
          } else if (name === 'seek') {
            child.resetAb(true);
            child.state.positionNs = Number(fields[0]);
            child.state.epoch++;
          } else if (name === 'clear-next') {
            child.continuation = [];
          } else if (name === 'set-ab-loop') {
            const [token, epoch, seq, action, aStr, bStr] = fields;
            if (Number(token) !== child.state.token || Number(epoch) !== child.state.epoch) return fail('STALE_PLAYBACK', false);
            if (Number(seq) <= child.abSeq) return fail('STALE_COMMAND', false);
            if (child.continuation.length) return fail('AB_LOOP_BUSY', false);
            const a = Number(aStr);
            if (action === 'arm') {
              child.abSeq = Number(seq);
              child.ab = {
                phase: 'marked', commandSeq: child.abSeq, aFrame: a, bFrame: null,
                crossfadeFrames: 0, effectivePeriodFrames: 0, logicalFrame: a,
                outputFrames: '0', commitFrame: null
              };
            } else {
              const b = Number(bStr);
              const cf = Math.min(Math.round(pcmFormat.sampleRate * 0.010), Math.floor((b - a) / 4));
              child.abSeq = Number(seq);
              child.ab = {
                phase: 'preparing', commandSeq: child.abSeq, aFrame: a, bFrame: b,
                crossfadeFrames: cf, effectivePeriodFrames: (b - a) - cf,
                logicalFrame: a, outputFrames: '0', commitFrame: b - cf
              };
            }
          } else if (name === 'clear-ab-loop') {
            const [token, epoch, seq] = fields;
            if (Number(token) !== child.state.token || Number(epoch) !== child.state.epoch) return fail('STALE_PLAYBACK', false);
            if (Number(seq) <= child.abSeq) return fail('STALE_COMMAND', false);
            child.abSeq = Number(seq);
            if (child.ab.phase === 'active' || child.ab.phase === 'clearing') {
              child.ab = {...child.ab, phase: 'clearing', commandSeq: child.abSeq};
            } else {
              child.resetAb(true);
            }
          } else if (name === 'stop' || name === 'quit') {
            child.resetAb(false);
            Object.assign(child.state, {epoch: child.state.epoch + 1, state: 'stopped', released: true, signalPath: null, pcmProcessing: null});
            child.continuation = [];
          }
          reply(snapshot(patch));
          if (name === 'quit') queueMicrotask(child.exit);
        };
        if (!onCommand?.({row, child, normal, reply, fail, snapshot})) normal();
      });
      done();
    }});
    children.push(child);
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }
  return {spawnImpl, commands, children, opens: () => commands.filter(row => row.name === 'open')};
}

async function makeFixture(t, {native = ownedAbChild(), seg, tracks, serviceOptions = {}, handlerOptions = {}, withBookmark = false, now = () => 1000} = {}) {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-pr3-g5-'));
  const audioFile = path.join(dataDir, 'track.wav');
  await fs.writeFile(audioFile, 'audio');
  const stat = await fs.lstat(audioFile, {bigint: true});
  const witness = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const defaultSeg = seg ?? {path: audioFile, startNs: 0, stopNs: -1, witness};
  const cueFile = path.join(dataDir, 'album.cue');
  const trackList = tracks ?? [
    {id: 't1', title: 'Track 1', artist: 'Artist', album: 'Album', path: audioFile, subsong: 0, editionKey: 'ed1_a', valid: true, supported: true, duration: 10, sampleRate: 48000},
    {id: 't2', title: 'Track 2', artist: 'Artist', album: 'Album', path: cueFile, subsong: 2, editionKey: 'ed1_a', valid: true, supported: true, duration: 10, sampleRate: 48000}
  ];
  const segments = new Map([
    [trackList[0].id, defaultSeg],
    ...(trackList[1] ? [[trackList[1].id, {path: audioFile, startNs: 10 * NS, stopNs: 20 * NS, witness}]] : [])
  ]);
  const bookmark = withBookmark ? createResumeBookmark({dataDir, persistUIState: true, now}) : null;
  const service = createGStreamerService({
    dataDir,
    executable: process.execPath,
    spawnImpl: native.spawnImpl,
    commandTimeoutMs: 1200,
    exitTimeoutMs: 200,
    resumeBookmark: bookmark,
    resolveLocation: track => segments.get(track.id) ?? defaultSeg,
    ...serviceOptions
  });
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  const library = {
    list: () => ({tracks: trackList, playlists: [], folders: [], roots: [], revision: 1, status: {}}),
    getTrack: id => trackList.find(item => item.id === id) || null,
    getStatus: () => ({readOnly: false, recovered: false}),
    getSnapshotState: () => ({revision: 1}),
    resolveGStreamerLocation: track => segments.get(track.id) ?? defaultSeg
  };
  const events = [];
  const handlers = createHandlers({
    library,
    localEngine: service,
    coordinator,
    resumeBookmark: bookmark,
    settings: {get: () => ({})},
    emit: (channel, payload) => events.push({channel, payload}),
    dataDir,
    ...handlerOptions
  });
  t.after(async () => {
    await handlers.closePlaybackContext();
    await coordinator.close();
    await service.close();
    await bookmark?.drain();
    await fs.rm(dataDir, {recursive: true, force: true, maxRetries: 4});
  });
  return {dataDir, audioFile, witness, trackList, service, coordinator, bookmark, handlers, native, events, segments};
}

function writeStereoS16Wav(filePath, {sampleRate = 48000, seconds = 3} = {}) {
  const channels = 2;
  const frames = Math.round(sampleRate * seconds);
  const bpf = channels * 2;
  const dataBytes = frames * bpf;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * bpf, 28);
  wav.writeUInt16LE(bpf, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const left = Math.round(12000 * Math.sin(2 * Math.PI * 330 * i / sampleRate));
    const right = Math.round(12000 * Math.sin(2 * Math.PI * 495 * i / sampleRate));
    wav.writeInt16LE(left, 44 + i * bpf);
    wav.writeInt16LE(right, 44 + i * bpf + 2);
  }
  return fs.writeFile(filePath, wav);
}

test('PR3-C channel counts and read-only whitelist stay aligned (preload 94, union 98, smoke 23, recovery 25)', async () => {
  const preload = await fs.readFile(path.join(__dirname, '../src/main/preload.js'), 'utf8');
  const general = [...preload.split('const channels = new Set([')[1].split(']);')[0].matchAll(/'([^']+)'/gu)].map(match => match[1]);
  assert.equal(general.includes('player:abLoop'), true);
  assert.equal(general.includes('journal:mark'), true);
  assert.equal(general.includes('journal:replay'), true);
  assert.equal(new Set(general).size, 94);
  assert.equal(new Set([...general, 'library:importDropped', 'app:window', 'playlist:setTracks', 'playlist:removeTracks']).size, 98);
  assert.equal(SMOKE_READ_CHANNELS.size, 23);
  assert.equal(RECOVERY_READ_CHANNELS.size, 25);
  assert.equal(RECOVERY_READ_CHANNELS.has('journal:export'), true);
  assert.equal(SMOKE_READ_CHANNELS.has('journal:export'), false);
  assert.equal(SMOKE_READ_CHANNELS.has('journal:mark'), false);
  assert.equal(RECOVERY_READ_CHANNELS.has('journal:mark'), false);
  assert.equal(SMOKE_READ_CHANNELS.has('journal:replay'), false);
  assert.equal(RECOVERY_READ_CHANNELS.has('journal:replay'), false);
  assert.equal(SMOKE_READ_CHANNELS.has('player:abLoop'), false);
  assert.equal(RECOVERY_READ_CHANNELS.has('player:abLoop'), false);
  for (const state of [{readOnly: true}, {shuttingDown: true}, {fatal: true}]) {
    assert.equal(commandAvailability('player:abLoop', state).ok, false);
  }
});

test('player:abLoop enforces strict payload whitelist and blocks smoke/recovery/read-only/shutdown including clear', async t => {
  const ctx = await makeFixture(t);
  const state = await ctx.handlers['player:play']({trackId: 't1'});
  const valid = {action: 'mark-a', generation: state.generation, playbackOccurrence: state.playbackOccurrence, expectedLoopRevision: state.abLoop.loopRevision, aFrame: 12000};

  for (const bad of [
    null,
    [],
    {...valid, extra: true},
    {...valid, action: 'delete'},
    {...valid, action: 'clear', aFrame: 0},
    {...valid, action: 'clear', bFrame: 48000},
    {...valid, action: 'mark-a', bFrame: 48000},
    {...valid, generation: -1},
    {...valid, playbackOccurrence: 'not-a-hash'},
    {...valid, expectedLoopRevision: 1.5},
    {...valid, aFrame: -1},
    {action: 'set', generation: state.generation, playbackOccurrence: state.playbackOccurrence, expectedLoopRevision: 0, aFrame: 0, bFrame: Number.MAX_SAFE_INTEGER + 1}
  ]) {
    await assert.rejects(() => Promise.resolve().then(() => ctx.handlers['player:abLoop'](bad)), {code: 'ERR_STILL_BAD_INPUT'});
  }
  // Getter property rejected
  const withGetter = {...valid};
  Object.defineProperty(withGetter, 'aFrame', {get: () => 0, enumerable: true});
  await assert.rejects(() => Promise.resolve().then(() => ctx.handlers['player:abLoop'](withGetter)), {code: 'ERR_STILL_BAD_INPUT'});

  // Blocked in all restricted modes, including clear
  for (const [label, handlerOptions] of [
    ['persistUIState=false', {persistUIState: false}],
    ['smoke', {getRuntimeState: () => ({smoke: true})}],
    ['smokeMode', {getRuntimeState: () => ({smokeMode: true})}],
    ['recovery', {getRuntimeState: () => ({recovery: true})}],
    ['recovered', {getRuntimeState: () => ({recovered: true})}],
    ['readOnly', {getRuntimeState: () => ({readOnly: true})}],
    ['shuttingDown', {getRuntimeState: () => ({shuttingDown: true})}],
    ['fatal', {getRuntimeState: () => ({fatal: true})}],
    ['library.readOnly', {library: {getStatus: () => ({readOnly: true}), list: () => ({tracks: []})}}]
  ]) {
    const blocked = createHandlers({
      library: handlerOptions.library ?? {getStatus: () => ({readOnly: false}), list: () => ({tracks: []})},
      coordinator: {abLoop: () => {throw new Error('must not be called');}},
      settings: {get: () => ({})},
      ...handlerOptions
    });
    t.after(() => blocked.closePlaybackContext());
    await assert.rejects(
      () => Promise.resolve().then(() => blocked['player:abLoop']({
        action: 'clear', generation: 1, playbackOccurrence: 'a'.repeat(64), expectedLoopRevision: 0
      })),
      err => err.code === 'ERR_AB_LOOP_UNSUPPORTED' || /只读|安全退出/.test(err.message),
      label
    );
  }
});

test('bootstrap exposes abLoopEnabled and disabling abLoopEnabled or legacy helper abLoop=0 degrades cleanly', async t => {
  const disabled = await makeFixture(t, {serviceOptions: {abLoopEnabled: false}, handlerOptions: {abLoopEnabled: false}});
  assert.equal((await disabled.handlers['app:bootstrap']({})).capabilities.abLoopEnabled, false);
  const s1 = await disabled.handlers['player:play']({trackId: 't1'});
  await assert.rejects(
    () => disabled.handlers['player:abLoop']({
      action: 'mark-a', generation: s1.generation, playbackOccurrence: s1.playbackOccurrence, expectedLoopRevision: s1.abLoop.loopRevision, aFrame: 100
    }),
    {code: 'ERR_AB_LOOP_UNSUPPORTED'}
  );
  assert.equal(disabled.native.commands.some(row => row.name === 'set-ab-loop' || row.name === 'clear-ab-loop'), false);

  const legacy = await makeFixture(t, {native: ownedAbChild({capabilities: {...baseCaps, abLoop: 0}})});
  const s2 = await legacy.handlers['player:play']({trackId: 't1'});
  assert.equal((await legacy.handlers['app:bootstrap']({})).capabilities.abLoopEnabled, true);
  assert.equal((await legacy.handlers['app:bootstrap']({})).capabilities.abLoop, 0);
  await assert.rejects(
    () => legacy.handlers['player:abLoop']({
      action: 'mark-a', generation: s2.generation, playbackOccurrence: s2.playbackOccurrence, expectedLoopRevision: s2.abLoop.loopRevision, aFrame: 100
    }),
    {code: 'ERR_AB_LOOP_UNSUPPORTED'}
  );
  assert.equal(legacy.native.commands.some(row => row.name === 'set-ab-loop' || row.name === 'clear-ab-loop'), false);
});

test('context mismatches, DSD, DSP and unsupported PCM formats are rejected accurately', async t => {
  const ctx = await makeFixture(t);
  const s = await ctx.handlers['player:play']({trackId: 't1'});

  // Mismatched generation / playbackOccurrence / expectedLoopRevision
  await assert.rejects(() => ctx.handlers['player:abLoop']({
    action: 'mark-a', generation: s.generation + 1, playbackOccurrence: s.playbackOccurrence, expectedLoopRevision: s.abLoop.loopRevision, aFrame: 0
  }), {code: 'STILL_CONTEXT_CHANGED'});
  await assert.rejects(() => ctx.handlers['player:abLoop']({
    action: 'mark-a', generation: s.generation, playbackOccurrence: '0'.repeat(64), expectedLoopRevision: s.abLoop.loopRevision, aFrame: 0
  }), {code: 'STILL_CONTEXT_CHANGED'});
  await assert.rejects(() => ctx.handlers['player:abLoop']({
    action: 'mark-a', generation: s.generation, playbackOccurrence: s.playbackOccurrence, expectedLoopRevision: s.abLoop.loopRevision + 9, aFrame: 0
  }), {code: 'STILL_CONTEXT_CHANGED'});

  // Unsupported PCM layout (non-interleaved)
  const badLayout = await makeFixture(t, {native: ownedAbChild({pcmFormat: {
    format: 'F32LE', sampleRate: 48000, channels: 2, bitsPerSample: 32, containerBits: 32, layout: 'non-interleaved'
  }})});
  const sb = await badLayout.handlers['player:play']({trackId: 't1'});
  await assert.rejects(() => badLayout.handlers['player:abLoop']({
    action: 'mark-a', generation: sb.generation, playbackOccurrence: sb.playbackOccurrence, expectedLoopRevision: sb.abLoop.loopRevision, aFrame: 0
  }), {code: 'ERR_AB_LOOP_UNSUPPORTED'});

  // DSD route rejected
  const dsd = await makeFixture(t, {tracks: [{id: 'd1', title: 'DSD', path: path.join(os.tmpdir(), 'x.dsf'), subsong: 0, valid: true, supported: true}]});
  const dsdFile = path.join(dsd.dataDir, 'x.dsf');
  await fs.writeFile(dsdFile, 'dsd');
  const dsdStat = await fs.lstat(dsdFile, {bigint: true});
  dsd.segments.set('d1', {path: dsdFile, startNs: 0, stopNs: -1, witness: `${dsdStat.dev}:${dsdStat.ino}:${dsdStat.size}:${dsdStat.mtimeNs}:${dsdStat.ctimeNs}`});
  const sd = await dsd.handlers['player:play']({trackId: 'd1'});
  await assert.rejects(() => dsd.handlers['player:abLoop']({
    action: 'mark-a', generation: sd.generation, playbackOccurrence: sd.playbackOccurrence, expectedLoopRevision: sd.abLoop.loopRevision, aFrame: 0
  }), {code: 'ERR_AB_LOOP_UNSUPPORTED'});

  // Active DSP route rejected
  const dsp = await makeFixture(t, {
    serviceOptions: {
      analysis: {
        probe: async () => ({source: {rate: 48000, channels: 2, layout: ['FL', 'FR'], validBits: 24, totalFrames: 480000}, range: {frames: 480000}})
      }
    }
  });
  await dsp.service.selectOutput(dac.id);
  await dsp.service.setAudioPreferences({rateRule: {deviceId: dac.id, sourceRate: 48000, mode: 'fixed', targetRate: 96000}});
  const sp = await dsp.handlers['player:play']({trackId: 't1'});
  await assert.rejects(() => dsp.handlers['player:abLoop']({
    action: 'mark-a', generation: sp.generation, playbackOccurrence: sp.playbackOccurrence, expectedLoopRevision: sp.abLoop.loopRevision, aFrame: 0
  }), {code: 'ERR_AB_LOOP_UNSUPPORTED'});

  // Unprovable logical frame when aFrame omitted
  const noPos = await makeFixture(t, {native: ownedAbChild({onCommand({row, child, normal}) {
    if (row.name === 'open') {normal({positionNs: -1}); return true;}
    if (row.name === 'state') {normal({positionNs: -1}); child.state.positionNs = -1; return true;}
    return false;
  }})});
  const sn = await noPos.handlers['player:play']({trackId: 't1'});
  await assert.rejects(() => noPos.handlers['player:abLoop']({
    action: 'mark-a', generation: sn.generation, playbackOccurrence: sn.playbackOccurrence, expectedLoopRevision: sn.abLoop.loopRevision
  }), {code: 'ERR_AB_LOOP_UNSUPPORTED'});
});

test('maps CUE relative frames to native source frames, sanitizes IPC output and reports non-Bit-Perfect truth', async t => {
  const ctx = await makeFixture(t, {native: ownedAbChild({durationNs: 30 * NS})});
  const seg2 = {path: ctx.audioFile, startNs: 10 * NS, stopNs: 20 * NS, witness: ctx.witness};
  Object.defineProperty(seg2, 'sampleRange', {value: {startSample: 480000, stopSample: 960000, sampleRate: 48000}, enumerable: false});
  ctx.segments.set('t2', seg2);

  const started = await ctx.handlers['player:play']({trackId: 't2'});
  const marked = await ctx.handlers['player:abLoop']({
    action: 'mark-a', generation: started.generation, playbackOccurrence: started.playbackOccurrence,
    expectedLoopRevision: started.abLoop.loopRevision, aFrame: 24000
  });
  assert.deepEqual(Object.keys(marked).sort(), ['aFrame', 'bFrame', 'crossfadeFrames', 'effectivePeriodFrames', 'loopRevision', 'phase']);
  assert.equal(marked.phase, 'marked');
  assert.equal(marked.aFrame, 24000);
  const armCmd = ctx.native.commands.find(row => row.name === 'set-ab-loop');
  assert.equal(armCmd.args[3], 'arm');
  assert.equal(armCmd.args[4], '504000'); // 480000 + 24000

  const setRes = await ctx.handlers['player:abLoop']({
    action: 'set', generation: started.generation, playbackOccurrence: started.playbackOccurrence,
    expectedLoopRevision: marked.loopRevision, bFrame: 48000
  });
  assert.equal(setRes.phase, 'preparing');
  assert.equal(setRes.aFrame, 24000);
  assert.equal(setRes.bFrame, 48000);
  assert.equal(setRes.crossfadeFrames, 480);
  assert.equal(setRes.effectivePeriodFrames, 23520);
  const setCmd = ctx.native.commands.filter(row => row.name === 'set-ab-loop')[1];
  assert.equal(setCmd.args[4], '504000');
  assert.equal(setCmd.args[5], '528000');

  // Native enters active -> signalPath explicitly marks processing and non-Bit-Perfect
  ctx.native.children[0].ab.phase = 'active';
  const activeState = await ctx.handlers['player:state']({});
  assert.equal(activeState.abLoop.phase, 'active');
  assert.equal(activeState.abLoop.processing, true);
  assert.equal(activeState.abLoop.bitPerfect, false);
  assert.equal(activeState.abLoop.aFrame, 24000);
  assert.equal(activeState.abLoop.bFrame, 48000);
  assert.equal(activeState.signalPath.abLoopProcessing, true);
  assert.equal(activeState.signalPath.bitPerfect, false);

  const details = await ctx.handlers['audio:details']({});
  assert.equal(details.abLoop.phase, 'active');
  assert.equal(details.abLoop.processing, true);
  assert.equal(details.abLoop.bitPerfect, false);
  assert.equal(details.signalPath.bitPerfect, false);
  assert.equal(ctx.events.some(e => e.channel === 'player' && e.payload.abLoop?.phase === 'preparing'), true);
});

test('set clears continuations and endLatch without force, and rejects cleanly on CONTINUATION_TOO_LATE', async t => {
  const seg1 = {path: 'ignored', startNs: 0, stopNs: 10 * NS, witness: '1:1:1:1:1'};
  const seg2 = {path: 'ignored', startNs: 10 * NS, stopNs: 20 * NS, witness: '1:1:1:1:1'};
  const cueTracks = [
    {id: 'c1', title: 'C1', path: path.join(os.tmpdir(), 's.cue'), subsong: 1, editionKey: 'ed1_s', valid: true, supported: true},
    {id: 'c2', title: 'C2', path: path.join(os.tmpdir(), 's.cue'), subsong: 2, editionKey: 'ed1_s', valid: true, supported: true}
  ];

  // Happy path: clear-next without force + endLatch cleared before set-ab-loop
  const okNative = ownedAbChild();
  const okCtx = await makeFixture(t, {native: okNative, tracks: cueTracks});
  seg1.path = okCtx.audioFile; seg1.witness = okCtx.witness;
  seg2.path = okCtx.audioFile; seg2.witness = okCtx.witness;
  okCtx.segments.set('c1', seg1); okCtx.segments.set('c2', seg2);
  const s = await okCtx.handlers['player:play']({trackId: 'c1', trackIds: ['c1', 'c2']});
  await okCtx.handlers['player:endLatch']({mode: 'album', generation: s.generation, playbackOccurrence: s.playbackOccurrence});
  assert.equal(okNative.children[0].continuation.length, 1);

  const res = await okCtx.handlers['player:abLoop']({
    action: 'set', generation: s.generation, playbackOccurrence: s.playbackOccurrence,
    expectedLoopRevision: s.abLoop.loopRevision, aFrame: 1000, bFrame: 25000
  });
  assert.equal(res.phase, 'preparing');
  const clearNext = okNative.commands.find(row => row.name === 'clear-next');
  assert.ok(clearNext);
  assert.equal(clearNext.args.includes('force'), false);
  assert.equal((await okCtx.handlers['player:state']({})).endLatch.mode, 'off');

  // Too-late continuation: rejects ERR_AB_LOOP_TOO_LATE without force and preserves endLatch
  const lateNative = ownedAbChild({onCommand({row, child, fail}) {
    if (row.name !== 'clear-next') return false;
    fail('CONTINUATION_TOO_LATE', false, {token: child.state.token, epoch: child.state.epoch, positionNs: child.state.positionNs});
    return true;
  }});
  const lateCtx = await makeFixture(t, {native: lateNative, tracks: cueTracks});
  lateCtx.segments.set('c1', {path: lateCtx.audioFile, startNs: 0, stopNs: 10 * NS, witness: lateCtx.witness});
  lateCtx.segments.set('c2', {path: lateCtx.audioFile, startNs: 10 * NS, stopNs: 20 * NS, witness: lateCtx.witness});
  const sl = await lateCtx.handlers['player:play']({trackId: 'c1', trackIds: ['c1', 'c2']});
  await lateCtx.handlers['player:endLatch']({mode: 'album', generation: sl.generation, playbackOccurrence: sl.playbackOccurrence});
  await assert.rejects(() => lateCtx.handlers['player:abLoop']({
    action: 'set', generation: sl.generation, playbackOccurrence: sl.playbackOccurrence,
    expectedLoopRevision: sl.abLoop.loopRevision, aFrame: 1000, bFrame: 25000
  }), {code: 'ERR_AB_LOOP_TOO_LATE'});
  assert.equal(lateNative.commands.some(row => row.name === 'clear-next' && row.args.includes('force')), false);
  assert.equal(lateNative.commands.some(row => row.name === 'set-ab-loop'), false);
  assert.equal((await lateCtx.handlers['player:state']({})).endLatch.mode, 'album');
});

test('maps native error codes without destroying active signalPath and enforces duration/memory budgets', async t => {
  assert.equal(bytesPerFrame({format: 'F64LE', sampleRate: 48000, channels: 64, layout: 'interleaved'}), 512);
  assert.throws(() => computeLoopGeometry({aFrame: 0, bFrame: 121 * 48000, sampleRate: 48000, bpf: 4}), {code: 'ERR_AB_LOOP_BUDGET'});
  assert.throws(() => computeLoopGeometry({aFrame: 0, bFrame: 200000, sampleRate: 48000, bpf: 512}), {code: 'ERR_AB_LOOP_BUDGET'});
  assert.throws(() => computeLoopGeometry({aFrame: 0, bFrame: 7, sampleRate: 48000, bpf: 4}), {code: 'ERR_AB_LOOP_RANGE'});

  let errorToEmit = 'AB_LOOP_RANGE';
  const native = ownedAbChild({onCommand({row, fail}) {
    if (row.name !== 'set-ab-loop') return false;
    fail(errorToEmit, false);
    return true;
  }});
  const ctx = await makeFixture(t, {native});
  const s = await ctx.handlers['player:play']({trackId: 't1'});
  for (const [nativeCode, bizCode] of [
    ['AB_LOOP_RANGE', 'ERR_AB_LOOP_RANGE'],
    ['AB_LOOP_BUDGET', 'ERR_AB_LOOP_BUDGET'],
    ['AB_LOOP_TOO_LATE', 'ERR_AB_LOOP_TOO_LATE'],
    ['AB_LOOP_BUSY', 'ERR_AB_LOOP_BUSY'],
    ['AB_LOOP_UNSUPPORTED', 'ERR_AB_LOOP_UNSUPPORTED'],
    ['STALE_COMMAND', 'STILL_CONTEXT_CHANGED']
  ]) {
    errorToEmit = nativeCode;
    await assert.rejects(() => ctx.handlers['player:abLoop']({
      action: 'set', generation: s.generation, playbackOccurrence: s.playbackOccurrence,
      expectedLoopRevision: s.abLoop.loopRevision, aFrame: 0, bFrame: 24000
    }), {code: bizCode});
    // Non-fatal rejection must keep signalPath and release state intact!
    assert.ok((await ctx.handlers['player:state']({})).signalPath);
  }
});

test('bookmark stays frozen during loop (including pause/stop) and unfreezes only after linear progress past B', async t => {
  let clock = 1000;
  const native = ownedAbChild();
  const ctx = await makeFixture(t, {native, withBookmark: true, now: () => clock});
  const library = {
    getTrack: id => ctx.trackList.find(item => item.id === id) || null,
    resolveGStreamerLocation: loc => ctx.segments.get(ctx.trackList.find(item => item.path === loc.path && (item.subsong ?? 0) === (loc.subsong ?? 0))?.id)
  };

  const s = await ctx.handlers['player:play']({trackId: 't1'});
  // Linear play to 1.2s (>= 1s delta threshold in resume-bookmark) -> save bookmark
  native.children[0].state.positionNs = Math.round(1.2 * NS);
  clock += 31000;
  await ctx.service.getState();
  await ctx.bookmark.drain();
  const initialBm = await ctx.bookmark.view(library);
  assert.ok(initialBm);
  assert.equal(initialBm.position, 1.2);

  // Enter active loop [2.0s, 3.0s)
  const setRes = await ctx.handlers['player:abLoop']({
    action: 'set', generation: s.generation, playbackOccurrence: s.playbackOccurrence,
    expectedLoopRevision: s.abLoop.loopRevision, aFrame: 96000, bFrame: 144000
  });
  assert.equal(setRes.phase, 'preparing');
  native.children[0].ab.phase = 'active';
  native.children[0].ab.logicalFrame = 120000;
  native.children[0].state.positionNs = Math.round(2.5 * NS);
  clock += 31000;
  await ctx.service.getState();
  await ctx.handlers['player:pause']({});
  await ctx.bookmark.drain();
  assert.equal((await ctx.bookmark.view(library)).position, 1.2);

  // Clear -> clearing -> off right at B (frame 144000 / 3.0s): STILL frozen
  const resumedState = await ctx.handlers['player:toggle']({});
  const clearing = await ctx.handlers['player:abLoop']({
    action: 'clear', generation: resumedState.generation, playbackOccurrence: resumedState.playbackOccurrence,
    expectedLoopRevision: resumedState.abLoop.loopRevision
  });
  assert.equal(clearing.phase, 'clearing');
  native.children[0].ab = {
    phase: 'off', commandSeq: native.children[0].abSeq, aFrame: null, bFrame: null,
    crossfadeFrames: 0, effectivePeriodFrames: 0, logicalFrame: 144000,
    outputFrames: '48000', commitFrame: null
  };
  native.children[0].state.positionNs = 3.0 * NS; // exactly B
  clock += 31000;
  await ctx.service.getState();
  await ctx.bookmark.drain();
  assert.equal((await ctx.bookmark.view(library)).position, 1.2);

  // Linear progress strictly past B (4.5s) -> unfreezes and writes new bookmark!
  native.children[0].state.positionNs = Math.round(4.5 * NS);
  clock += 31000;
  await ctx.service.getState();
  await ctx.bookmark.drain();
  assert.equal((await ctx.bookmark.view(library)).position, 4.5);

  // Stop while active must also NOT overwrite last linear bookmark
  const beforeStop = await ctx.bookmark.view(library);
  const s2 = await ctx.handlers['player:state']({});
  await ctx.handlers['player:abLoop']({
    action: 'set', generation: s2.generation, playbackOccurrence: s2.playbackOccurrence,
    expectedLoopRevision: s2.abLoop.loopRevision, aFrame: 12000, bFrame: 36000
  });
  native.children[0].ab.phase = 'active';
  native.children[0].state.positionNs = Math.round(0.6 * NS);
  await ctx.handlers['player:stop']({});
  await ctx.bookmark.drain();
  assert.equal((await ctx.bookmark.view(library)).position, beforeStop.position);
});

test('seek clears active loop before seeking, stop/switch invalidates in-flight replies and ABX waits for exit+release', async t => {
  const native = ownedAbChild();
  const ctx = await makeFixture(t, {native});
  const s = await ctx.handlers['player:play']({trackId: 't1'});
  await ctx.handlers['player:abLoop']({
    action: 'set', generation: s.generation, playbackOccurrence: s.playbackOccurrence,
    expectedLoopRevision: s.abLoop.loopRevision, aFrame: 0, bFrame: 24000
  });
  native.children[0].ab.phase = 'active';
  await ctx.service.getState();

  // Manual seek sends clear-ab-loop BEFORE seek
  await ctx.handlers['player:seek']({position: 3, playbackOccurrence: s.playbackOccurrence, source: 'local'});
  const clearIdx = native.commands.findIndex(row => row.name === 'clear-ab-loop');
  const seekIdx = native.commands.findIndex(row => row.name === 'seek');
  assert.ok(clearIdx >= 0 && seekIdx > clearIdx);

  // ABX arbitration: clear-ab-loop runs before stop/release; preview lease blocks player:abLoop
  const s2 = await ctx.handlers['player:state']({});
  await ctx.handlers['player:abLoop']({
    action: 'set', generation: s2.generation, playbackOccurrence: s2.playbackOccurrence,
    expectedLoopRevision: s2.abLoop.loopRevision, aFrame: 0, bFrame: 24000
  });
  native.children[0].ab.phase = 'active';
  await ctx.service.getState();
  native.commands.length = 0;

  const relinquish = await ctx.coordinator.acquirePreview({leaseId: 'lease-1'});
  const abxClearIdx = native.commands.findIndex(row => row.name === 'clear-ab-loop');
  const abxStopIdx = native.commands.findIndex(row => row.name === 'stop');
  assert.ok(abxClearIdx >= 0 && abxStopIdx > abxClearIdx);
  await assert.rejects(() => ctx.coordinator.abLoop({
    action: 'mark-a', generation: ctx.coordinator.currentGeneration(), playbackOccurrence: s2.playbackOccurrence, expectedLoopRevision: 0, aFrame: 0
  }), {code: 'ERR_AB_LOOP_BUSY'});
  relinquish();

  // Stale in-flight set-ab-loop reply ignored after stop
  let releaseDelayed;
  const staleNative = ownedAbChild({onCommand({row, normal}) {
    if (row.name !== 'set-ab-loop') return false;
    releaseDelayed = () => normal();
    return true;
  }});
  const staleCtx = await makeFixture(t, {native: staleNative});
  const s3 = await staleCtx.handlers['player:play']({trackId: 't1'});
  const pendingSet = staleCtx.handlers['player:abLoop']({
    action: 'set', generation: s3.generation, playbackOccurrence: s3.playbackOccurrence,
    expectedLoopRevision: s3.abLoop.loopRevision, aFrame: 0, bFrame: 24000
  });
  await delay(20);
  const stopPromise = staleCtx.service.revokeAbLoop('read-only');
  assert.equal(typeof releaseDelayed, 'function');
  releaseDelayed();
  await assert.rejects(pendingSet, {code: 'STILL_CONTEXT_CHANGED'});
  await stopPromise;
  assert.equal((await staleCtx.handlers['player:state']({})).abLoop.phase, 'off');
});

test('real native still-gstreamer offline integration: open -> mark-a -> set -> active -> pause -> resume -> clear -> linear B',
  {timeout: 30000}, async t => {
    const appRoot = path.resolve(__dirname, '..');
    const configured = process.env.STILL_HIFI_TEST_EXECUTABLE;
    const nativeExecutable = configured || gstreamerRuntime({appRoot, dataDir: os.tmpdir()}).executable;
    try {await fs.access(nativeExecutable);}
    catch (error) {
      if (configured || error.code !== 'ENOENT') throw error;
      return t.skip('Build the local GStreamer helper or set STILL_HIFI_TEST_EXECUTABLE for offline A-B playback');
    }
    const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-pr3-ab-native-'));
    const wavPath = path.join(dataDir, 'tone.wav');
    await writeStereoS16Wav(wavPath, {sampleRate: 48000, seconds: 4});
    const stat = await fs.lstat(wavPath, {bigint: true});
    const witness = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const runtime = gstreamerRuntime({appRoot, dataDir, env: {...process.env,
      STILL_GSTREAMER_ROOT: process.env.STILL_HIFI_TEST_RUNTIME || process.env.STILL_GSTREAMER_ROOT}});
    const childRefs = [];
    const bookmark = createResumeBookmark({dataDir, persistUIState: true});

    const service = createGStreamerService({
      dataDir,
      executable: nativeExecutable,
      runtimeEnvironment: runtime.runtimeEnvironment,
      spawnImpl: (exe, _args, opts) => {
        const proc = spawn(exe, ['--test-audio-sink'], {...opts, windowsHide: true});
        childRefs.push(proc);
        return proc;
      },
      resumeBookmark: bookmark,
      commandTimeoutMs: 5000,
      exitTimeoutMs: 3000,
      resolveLocation: () => ({path: wavPath, startNs: 0, stopNs: -1, witness})
    });
    const coordinator = createPlaybackCoordinator({engines: {local: service}});
    const track = {id: 'nat-1', title: 'Tone', artist: 'Test', album: 'Test', path: wavPath, subsong: 0, valid: true, supported: true, duration: 4, sampleRate: 48000};
    const handlers = createHandlers({
      library: {
        list: () => ({tracks: [track], playlists: [], folders: [], roots: [], revision: 1, status: {}}),
        getTrack: id => id === track.id ? track : null,
        getStatus: () => ({readOnly: false, recovered: false}),
        getSnapshotState: () => ({revision: 1}),
        resolveGStreamerLocation: () => ({path: wavPath, startNs: 0, stopNs: -1, witness})
      },
      localEngine: service,
      coordinator,
      resumeBookmark: bookmark,
      settings: {get: () => ({})},
      dataDir
    });

    t.after(async () => {
      await handlers.closePlaybackContext();
      await coordinator.close();
      await service.close();
      await bookmark.drain();
      await fs.rm(dataDir, {recursive: true, force: true, maxRetries: 4});
    });

    await service.initialize();
    const caps = await handlers['app:bootstrap']({});
    assert.equal(caps.capabilities.abLoop, 1);
    assert.equal(caps.capabilities.abLoopEnabled, true);

    const aFrame = 24000; // 0.5s
    const bFrame = 48000; // 1.0s
    const opened = await handlers['player:play']({trackId: 'nat-1'});
    assert.equal(opened.state, 'playing');

    const marked = await handlers['player:abLoop']({
      action: 'mark-a', generation: opened.generation, playbackOccurrence: opened.playbackOccurrence,
      expectedLoopRevision: opened.abLoop.loopRevision, aFrame
    });
    assert.equal(marked.phase, 'marked');
    assert.equal(marked.aFrame, aFrame);

    const setRes = await handlers['player:abLoop']({
      action: 'set', generation: opened.generation, playbackOccurrence: opened.playbackOccurrence,
      expectedLoopRevision: marked.loopRevision, bFrame
    });
    assert.equal(setRes.phase, 'preparing');
    assert.equal(setRes.crossfadeFrames, 480);
    assert.equal(setRes.effectivePeriodFrames, 23520);

    // Wait until native transitions to active
    let st;
    const activeDeadline = performance.now() + 8000;
    while (performance.now() < activeDeadline) {
      st = await handlers['player:state']({});
      if (st.abLoop?.phase === 'active') break;
      await delay(25);
    }
    assert.equal(st?.abLoop?.phase, 'active', JSON.stringify(st?.abLoop));
    assert.equal(st.abLoop.processing, true);
    assert.equal(st.abLoop.bitPerfect, false);
    assert.equal(st.signalPath?.abLoopProcessing, true);
    assert.equal(st.signalPath?.bitPerfect, false);

    // Pause preserves active phase with paused=true
    const paused = await handlers['player:pause']({});
    assert.equal(paused.state, 'paused');
    assert.equal(paused.abLoop?.phase, 'active');
    assert.equal(paused.abLoop?.paused, true);

    // Resume continues active loop
    const resumed = await handlers['player:toggle']({});
    assert.equal(resumed.state, 'playing');
    assert.equal(resumed.abLoop?.phase, 'active');
    assert.equal(resumed.abLoop?.paused, false);

    // Clear moves to clearing, then drains cleanly back to off and linear playback advances past B (1.0s)
    const cleared = await handlers['player:abLoop']({
      action: 'clear', generation: resumed.generation, playbackOccurrence: resumed.playbackOccurrence,
      expectedLoopRevision: resumed.abLoop.loopRevision
    });
    assert.equal(cleared.phase, 'clearing');

    let drained;
    const drainDeadline = performance.now() + 8000;
    while (performance.now() < drainDeadline) {
      drained = await handlers['player:state']({});
      if (drained.abLoop?.phase === 'off' && drained.position > 1.05) break;
      await delay(30);
    }
    assert.equal(drained?.abLoop?.phase, 'off', JSON.stringify(drained?.abLoop));
    assert.ok(drained.position > 1.05, `Expected linear playback past B (1.0s), got ${drained?.position}`);
    assert.equal(drained.abLoop.processing, false);
    assert.equal(drained.signalPath?.abLoopProcessing, undefined);

    const closed = await service.close();
    assert.equal(closed.released, true);
    assert.equal(closed.evidence.exitCode, 0);
    assert.ok(childRefs.every(proc => proc.exitCode === 0));
  });
