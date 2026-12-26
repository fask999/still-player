'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {EventEmitter, once} = require('node:events');
const {readFileSync} = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {PassThrough, Writable} = require('node:stream');
const {setTimeout: delay} = require('node:timers/promises');
const {pathToFileURL} = require('node:url');
const vm = require('node:vm');
const test = require('node:test');
const {createGStreamerService} = require('../src/main/gstreamer');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');

const encode = value => Buffer.from(value).toString('base64');
const sha = value => createHash('sha256').update(value).digest('hex');
const ns = 1_000_000_000;
const shared = {id: 'default', name: 'System default', mode: 'default', exclusive: false, device: null};
const wasapi = {id: 'wasapi:{fixture}', name: 'Fixture endpoint', mode: 'wasapi-exclusive', exclusive: true, device: 'Fixture'};
const capabilities = {signalPath: true, contiguousCue: true, gapless: true, precisionPolicy: 1, submittedSignalPath: 1};
const s32 = {format: 'S32LE', sampleRate: 44100, channels: 2, layout: 'interleaved', containerBits: 32, bitsPerSample: 32};
const s24 = {...s32, format: 'S24LE', containerBits: 24, bitsPerSample: 24};

function submitted({token, epoch}, options = {}) {
  const {generation = '1', qpc = '9007199254740993', precisionPolicy = 'preserve', precisionLoss = 'none',
    validBits = 24, gainFirst = 1, gainLast = gainFirst, quantization = 'none', tpdfSamples = '0'} = options;
  return {token, epoch, mode: wasapi.mode, precisionPolicy, precisionLoss,
    source: {...s32, format: 'PCM', bitsPerSample: validBits}, output: {...s32, bitsPerSample: validBits},
    hardware: {...(precisionLoss === 'integer-narrowing' ? s24 : s32), channelMask: 3},
    submission: {generation, qpc, qpcFrequency: '10000000', validFrames: '128', fillFrames: '4',
      releaseFlags: quantization === 'silence' ? 2 : 0, tpdfSamples, gainFirst, gainLast,
      gainRamp: gainFirst !== gainLast, quantization, prefill: false, silent: quantization === 'silence',
      sourceStartFrame: '0', sourceEndFrame: '128'}};
}

function protocolFixture(getCapabilities = () => capabilities) {
  const children = [], commands = [];
  function spawnImpl() {
    const child = new EventEmitter();
    child.pid = 1000 + children.length;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.state = {token: 0, epoch: 0, state: 'stopped', durationNs: -1, positionNs: 0, released: true};
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    const stop = () => Object.assign(child.state, {state: 'stopped', released: true, epoch: child.state.epoch + 1,
      signalPath: null, submittedSignalPath: null});
    child.exit = () => child.emit('exit', 0, null);
    child.kill = () => {queueMicrotask(child.exit); return true;};
    child.end = () => {stop(); send({event: 'end', ...child.state});};
    child.transition = token => {
      const previousToken = child.state.token;
      Object.assign(child.state, {token, epoch: child.state.epoch + 1});
      send({event: 'transition', previousToken, ...child.state});
    };
    child.stdin = new Writable({write(buffer, _encoding, done) {
      const [id, name, ...args] = buffer.toString().trimEnd().split('\t');
      commands.push({name, args, child: child.pid, wasReleased: child.state.released});
      queueMicrotask(() => {
        let result = child.state;
        switch (name) {
          case 'hello': result = {protocol: 1, gstreamerVersion: 'fixture', capabilities: getCapabilities()}; break;
          case 'outputs': result = {outputs: [shared, wasapi]}; break;
          case 'open': {
            const mode = Buffer.from(args[4], 'base64').toString() === wasapi.id ? wasapi.mode : shared.mode;
            Object.assign(child.state, {token: Number(args[0]), epoch: child.state.epoch + 1, state: 'playing', released: false,
              durationNs: ns, positionNs: Number(args[2]), signalPath: {mode, source: s32, output: s32,
                hardware: mode === wasapi.mode ? s32 : null, volume: Number(args[5])}, submittedSignalPath: null});
            break;
          }
          case 'seek': child.state.positionNs = Number(args[0]); child.state.epoch++; break;
          case 'resume':
          case 'pause': child.state.state = name === 'pause' ? 'paused' : 'playing'; child.state.epoch++; break;
          case 'stop':
          case 'quit': stop(); break;
        }
        send({id: Number(id), ok: true, ...result});
        if (name === 'quit') queueMicrotask(child.exit);
      });
      done();
    }});
    children.push(child);
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }
  return {spawnImpl, children, commands, get child() {return children.at(-1);}, get open() {return commands.filter(row => row.name === 'open').at(-1);}};
}

async function rendererBridge(handlers) {
  let bridge;
  const script = await fs.readFile(path.join(__dirname, '..', 'src/main/preload.js'), 'utf8');
  vm.runInNewContext(script, {require(name) {
    assert.equal(name, 'electron');
    return {contextBridge: {exposeInMainWorld(_name, api) {bridge = api;}},
      ipcRenderer: {invoke: (channel, payload) => invokeSafely(handlers[channel], payload)}};
  }});
  return bridge.invoke;
}

async function app(t, protocol = protocolFixture()) {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-hifi-app-test-'));
  const tracks = [44100, 48000].map(sampleRate => ({id: String(sampleRate), title: String(sampleRate), sampleRate,
    path: path.join(dataDir, `${sampleRate}.wav`), subsong: 0}));
  const close = [];
  const create = async () => {
    const service = createGStreamerService({dataDir, executable: path.join(dataDir, 'helper'), spawnImpl: protocol.spawnImpl,
      resolveLocation: track => ({path: track.path, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})});
    const coordinator = createPlaybackCoordinator({engines: {local: service}});
    const handlers = createHandlers({coordinator, localEngine: service, getPlayerTracks: () => tracks, getLibraryTracks: () => tracks,
      library: {getTrack: id => tracks.find(track => track.id === id)}});
    close.push(async () => {
      await handlers.closePlaybackContext();
      await coordinator.close();
      await service.close();
    });
    return {service, invoke: await rendererBridge(handlers)};
  };
  t.after(async () => {
    try {await Promise.all(close.map(fn => fn()));}
    finally {await fs.rm(dataDir, {recursive: true, force: true});}
  });
  return {dataDir, create, protocol, ...(await create())};
}

test('settings and library playback use the preload and IPC policy with release before replacement', async t => {
  const {invoke, protocol, dataDir, create} = await app(t);
  await fs.writeFile(path.join(dataDir, 'gstreamer-output.json'), JSON.stringify({version: 1, id: wasapi.id, name: wasapi.name, mode: wasapi.mode}));
  await fs.writeFile(path.join(dataDir, 'gstreamer-volume.json'), JSON.stringify({version: 1, volume: 0.75}));
  assert.equal((await invoke('audio:outputs')).precisionPolicy, 'preserve');
  await invoke('audio:select', {id: wasapi.id});
  await invoke('player:play', {trackId: '44100', trackIds: ['44100', '48000']});
  assert.deepEqual(protocol.open.args.slice(5, 7), ['0.75', encode('1:2:3:4:5')]);
  assert.match(protocol.open.args.at(-2), /^files,/);
  assert.equal(protocol.open.args.at(-1), 'precision=preserve');
  await assert.rejects(invoke('audio:precisionPolicy', {precisionPolicy: 'unsafe'}), {code: 'STILL_PRECISION_POLICY_INVALID'});
  assert.equal(protocol.child.state.state, 'playing');
  assert.equal((await invoke('audio:precisionPolicy', {precisionPolicy: 'compatible'})).precisionPolicy, 'compatible');
  assert.equal(protocol.child.state.released, true);
  assert.ok(protocol.commands.slice(protocol.commands.indexOf(protocol.open) + 1).some(row => row.name === 'stop'));
  assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-output.json'), 'utf8')).id, wasapi.id);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-volume.json'), 'utf8')).devices,
    [{id: wasapi.id, volume: 0.75, limit: 1}]);
  const restarted = await create();
  assert.equal((await restarted.invoke('audio:outputs')).precisionPolicy, 'compatible');
  await restarted.invoke('player:play', {trackId: '48000'});
  assert.equal(protocol.open.args.at(-1), 'precision=compatible');
});

test('a corrupt precision preference defaults to preserve and can be replaced', async t => {
  const {invoke, dataDir} = await app(t);
  await fs.writeFile(path.join(dataDir, 'gstreamer-audio-preferences.json'), '{"version":1,"precisionPolicy":"bogus"}');
  assert.equal((await invoke('audio:outputs')).precisionPolicy, 'preserve');
  await invoke('audio:precisionPolicy', {precisionPolicy: 'compatible'});
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'gstreamer-audio-preferences.json'), 'utf8')),
    {version: 1, precisionPolicy: 'compatible'});
});

test('a legacy helper can be playing with caps and submit-like data while the submitted path stays unknown', async t => {
  const {invoke, protocol} = await app(t, protocolFixture(() => ({signalPath: true})));
  assert.equal((await invoke('audio:select', {id: wasapi.id})).precisionPolicySupported, false);
  await assert.rejects(invoke('audio:precisionPolicy', {precisionPolicy: 'compatible'}), {code: 'STILL_PRECISION_POLICY_UNAVAILABLE'});
  await invoke('player:play', {trackId: '44100'});
  assert.equal(protocol.open.args.at(-1), encode('1:2:3:4:5'));
  protocol.child.state.submittedSignalPath = submitted(protocol.child.state);
  const player = await invoke('player:state');
  assert.equal(player.state, 'playing');
  assert.equal(player.signalPath.hardware.bitsPerSample, 32);
  assert.equal(player.submittedSignalPath, null);
  assert.equal((await invoke('audio:details')).submittedSignalPath, null);
});

test('capable helper stays unknown before submission, clears at track/epoch/restart, and accepts current real evidence', async t => {
  const {invoke, protocol, service} = await app(t);
  await invoke('audio:select', {id: wasapi.id});
  const opened = await invoke('player:play', {trackId: '44100', trackIds: ['44100', '48000']});
  assert.equal(opened.submittedSignalPath, null);
  assert.equal((await invoke('audio:details')).submittedSignalPath, null);
  const firstChild = protocol.child;
  const first = submitted(firstChild.state);
  firstChild.state.submittedSignalPath = first;
  assert.deepEqual((await invoke('player:state')).submittedSignalPath, first);
  const next = Number(protocol.open.args.at(-2).split(',')[1].split(':')[0]);
  firstChild.transition(next);
  assert.equal((await invoke('player:state')).submittedSignalPath, null);
  firstChild.state.submittedSignalPath = {...first, token: next, epoch: firstChild.state.epoch};
  assert.equal((await invoke('player:state')).submittedSignalPath, null, 'previous packet cannot be rebound');
  const second = submitted(firstChild.state, {qpc: '9007199254740994', gainLast: 0.5, quantization: 'gain', tpdfSamples: '182'});
  firstChild.state.submittedSignalPath = second;
  assert.deepEqual((await invoke('audio:details')).submittedSignalPath, second);
  const paused = await service.pause();
  assert.equal(paused.submittedSignalPath, null);
  await service.seek(0.125);
  assert.equal((await service.resume()).submittedSignalPath, null);
  await invoke('player:play', {trackId: '48000'});
  firstChild.state.submittedSignalPath = submitted(firstChild.state, {qpc: '9007199254740995'});
  assert.equal((await service.getState()).submittedSignalPath, null, 'a new open needs a new COM generation');
  firstChild.state.submittedSignalPath = submitted(firstChild.state, {generation: '2', qpc: '9007199254740995'});
  assert.equal((await service.getState()).submittedSignalPath.submission.generation, '2');
  firstChild.exit();
  await service.retry();
  assert.equal((await service.getState()).submittedSignalPath, null);
  await invoke('player:play', {trackId: '44100'});
  protocol.child.state.submittedSignalPath = second;
  assert.equal((await service.getState()).submittedSignalPath, null);
  const restarted = submitted(protocol.child.state, {generation: '1', qpc: '9007199254740995',
    gainFirst: 0, quantization: 'silence'});
  protocol.child.state.submittedSignalPath = restarted;
  assert.deepEqual((await service.getState()).submittedSignalPath, restarted);
  assert.equal((await service.stop()).submittedSignalPath, null);
});

for (const [oldRate, newRate] of [[44100, 48000], [48000, 44100]]) {
  test(`library EOS reopens ${oldRate} → ${newRate} only after release`, async t => {
    const {invoke, protocol, service} = await app(t);
    const tracks = [String(oldRate), String(newRate)];
    await invoke('audio:select', {id: wasapi.id});
    await invoke('player:play', {trackId: tracks[0], trackIds: tracks});
    const old = {...protocol.child.state};
    protocol.child.end();
    await eventually(() => service.playbackContext().currentIndex === 1);
    assert.equal(protocol.commands.filter(row => row.name === 'open').length, 2);
    assert.equal(protocol.open.wasReleased, true);
    const state = await invoke('player:state');
    assert.equal(state.currentTrackId, tracks[1]);
    assert.equal(state.submittedSignalPath, null);
    protocol.child.state.submittedSignalPath = submitted(old);
    assert.equal((await invoke('player:state')).submittedSignalPath, null);
  });
}

async function eventually(get, timeout = 9000) {
  const deadline = performance.now() + timeout;
  do {
    const found = get();
    if (found) return found;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('Timed out waiting for evidence');
}

test('signal page renders only submitted precision, gain, silence and actual TPDF', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', 'src/renderer/features.js'), 'utf8');
  const start = source.indexOf('  function detailRow('), end = source.indexOf('  function validContact(', start);
  const node = (tag, _class, textContent = '') => ({tag, textContent, children: [], handlers: {},
    append(...items) {this.children.push(...items);}, setAttribute() {}, addEventListener(name, fn) {this.handlers[name] = fn;}});
  const calls = [];
  const {createSignalPath, createPrecisionPolicySetting} = vm.runInNewContext(
    source.slice(start, end) + '\n({createSignalPath, createPrecisionPolicySetting})',
    {node, paragraph: text => node('p', '', text), section: (_title, child) => child,
      invoke: (channel, payload) => {calls.push([channel, payload.precisionPolicy]); return payload;}});
  const view = createSignalPath();
  const [list, status] = view.element.children;
  const read = name => list.children[list.children.findIndex(item => item.tag === 'dt' && item.textContent === name) + 1].textContent;
  const initial = {output: wasapi, signalPath: {source: s32, hardware: s32}, submittedSignalPath: null};
  view.update(initial, true);
  for (const key of ['源音频', '应用输出 PCM', '驱动端点 PCM', '输出精度', '数字音量', 'TPDF 抖动']) assert.equal(read(key), '未知', key);
  const pathFor = options => submitted({token: 1, epoch: 1}, options);
  view.update({...initial, submittedSignalPath: pathFor({})}, true);
  assert.match(read('源音频'), /24 有效位（32 位容器）/u);
  assert.match(read('驱动端点 PCM'), /32 有效位/u);
  assert.equal(read('输出精度'), '端点保留精度');
  assert.equal(read('TPDF 抖动'), '未应用');
  view.update({...initial, submittedSignalPath: pathFor({precisionPolicy: 'compatible', precisionLoss: 'integer-narrowing',
    validBits: 32, quantization: 'integer-narrowing', tpdfSamples: '256'})}, true);
  assert.equal(read('输出精度'), '端点有效位减少');
  assert.match(read('TPDF 抖动'), /256/u);
  view.update({...initial, submittedSignalPath: pathFor({quantization: 'gain', gainLast: 0.5, tpdfSamples: '216'})}, true);
  assert.match(read('输出精度'), /衰减后量化/u);
  assert.equal(read('数字音量'), '100% → 50%');
  view.update({...initial, submittedSignalPath: pathFor({quantization: 'silence', gainFirst: 0})}, true);
  assert.equal(read('数字音量'), '静音（0%）');
  assert.equal(read('TPDF 抖动'), '未应用');
  view.update({...initial, output: shared}, true);
  assert.match(status.textContent, /共享.*未知/u);
  assert.equal(read('驱动端点 PCM'), '未知');
  const [oldRow] = createPrecisionPolicySetting({precisionPolicySupported: false}, () => true);
  assert.equal(oldRow.children[1].disabled, true);
  const [row] = createPrecisionPolicySetting({precisionPolicySupported: true, precisionPolicy: 'preserve'}, () => true);
  const select = row.children[1];
  select.value = 'compatible'; await select.handlers.change();
  assert.equal(select.value, 'compatible');
  assert.deepEqual(calls, [['audio:precisionPolicy', 'compatible']]);
});

const executable = process.env.STILL_HIFI_P0_NATIVE;
const corpusPath = process.env.STILL_HIFI_P0_CORPUS;
const evidence = process.env.STILL_HIFI_P0_EVIDENCE;
const witness = async file => {
  const stat = await fs.stat(file, {bigint: true});
  return encode([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'));
};
const fileUri = file => encode(pathToFileURL(file).href);

async function nativeCapture(t, title) {
  assert.ok(path.isAbsolute(executable), 'STILL_HIFI_P0_NATIVE is an absolute helper path');
  if (evidence) assert.ok(path.isAbsolute(evidence), 'STILL_HIFI_P0_EVIDENCE is an absolute directory');
  const dir = await fs.mkdtemp(path.join(evidence || await fs.realpath(os.tmpdir()), `still-hifi-${title}-`));
  const capture = path.join(dir, 'audio.pcm');
  const records = [], commands = [];
  let stderr = '', id = 0, localError, exit;
  const options = {cwd: dir, windowsHide: true, env: {...process.env, GST_DEBUG_NO_COLOR: '1', GST_DEBUG: 'still-native:4'}};
  const child = spawn(executable, ['--test-exclusive-audio-capture', capture], options);
  child.on('error', error => {localError = error;});
  child.stdin.on('error', error => {localError = error;});
  child.stderr.setEncoding('utf8').on('data', value => {stderr += value;});
  const closed = once(child, 'close').then(value => {exit = value;}, error => {localError = error; exit = [-1, null];});
  createInterface({input: child.stdout}).on('line', line => {
    try {records.push(JSON.parse(line));}
    catch (error) {localError = error;}
  });
  const readRecord = get => eventually(() => {
    if (localError) throw localError;
    return records.find(get);
  });
  async function command(...fields) {
    id++;
    const wire = [id, ...fields].join('\t');
    commands.push(wire);
    child.stdin.write(wire + '\n');
    const requested = id;
    return readRecord(row => row.id === requested);
  }
  t.after(async () => {
    try {
      if (!exit) {
        child.stdin.end();
        await Promise.race([closed, delay(800, null, {ref: false})]);
        if (!exit) {child.kill(); await closed;}
      }
      if (evidence) {
        await fs.writeFile(path.join(dir, 'helper-wire.ndjson'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
        await fs.writeFile(path.join(dir, 'helper-input.tsv'), commands.join('\n') + '\n');
        await fs.writeFile(path.join(dir, 'helper-stderr.log'), stderr);
        await fs.writeFile(path.join(dir, 'process.json'), JSON.stringify({executable, sha256: sha(await fs.readFile(executable)), exit}));
        t.diagnostic(dir);
      }
    } finally {
      if (!evidence) await fs.rm(dir, {recursive: true, force: true});
    }
  });
  async function open(token, file, {start = 0, stop = -1, plan, precision = 'preserve'} = {}) {
    const args = ['open', token, fileUri(file), start, stop, encode('default'), 1, await witness(file)];
    if (plan) args.push(plan);
    return command(...args, `precision=${precision}`);
  }
  return {dir, capture, command, open, records, get stderr() {return stderr;},
    async end(token, name = `${token}.pcm`) {
      const event = await readRecord(row => row.token === token && ['end', 'error'].includes(row.event));
      assert.equal(event.event, 'end', JSON.stringify(event));
      assert.equal(event.released, true);
      const captured = await fs.readFile(capture);
      if (evidence) await fs.writeFile(path.join(dir, name), captured);
      return captured;
    }, async quit() {
      assert.equal((await command('quit')).released, true);
      await closed;
      assert.deepEqual(exit, [0, null]);
    }};
}

function extensibleWav(width, validBits, {badPadding = false, rate = 44100} = {}) {
  const frames = 2205;
  const bytes = width / 8;
  const pcm = Buffer.alloc(frames * 2 * bytes);
  for (let index = 0; index < pcm.length / bytes; index++) {
    const sample = (index % 213 - 106) * 2 ** (width - Math.min(16, validBits));
    pcm.writeIntLE(sample, index * bytes, bytes);
  }
  if (badPadding) pcm[0] |= 1;
  const header = Buffer.alloc(68);
  header.write('RIFF');
  header.writeUInt32LE(header.length + pcm.length - 8, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(40, 16);
  header.writeUInt16LE(0xfffe, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * bytes * 2, 28);
  header.writeUInt16LE(bytes * 2, 32);
  header.writeUInt16LE(width, 34);
  header.writeUInt16LE(22, 36);
  header.writeUInt16LE(validBits, 38);
  header.writeUInt32LE(3, 40);
  Buffer.from('0100000000001000800000aa00389b71', 'hex').copy(header, 44);
  header.write('data', 60);
  header.writeUInt32LE(pcm.length, 64);
  return {wav: Buffer.concat([header, pcm]), pcm};
}

function normalize(pcm, format) {
  if (format === 'S32LE') return pcm;
  const bytes = {S16LE: 2, S24LE: 3, S24_32LE: 4}[format];
  assert.ok(bytes, format);
  assert.equal(pcm.length % bytes, 0);
  const bits = format === 'S16LE' ? 16 : 24;
  const result = Buffer.alloc(pcm.length / bytes * 4);
  for (let i = 0; i < pcm.length / bytes; i++)
    result.writeInt32LE(pcm.readIntLE(i * bytes, bits / 8) * 2 ** (32 - bits), i * 4);
  return result;
}

test('native open parses policy and checks pinned extensible precision without inferring bits from zeros',
  {skip: !executable && 'Set STILL_HIFI_P0_NATIVE to run the offline helper'}, async t => {
    const host = await nativeCapture(t, 'extensible');
    const hello = await host.command('hello');
    assert.equal(hello.protocol, 1);
    assert.ok([0, 1].includes(hello.capabilities.precisionPolicy));
    assert.ok([0, 1].includes(hello.capabilities.submittedSignalPath));
    if (process.env.STILL_HIFI_P0_EXPECT_ABI === '1') {
      assert.equal(hello.capabilities.precisionPolicy, 1);
      assert.equal(hello.capabilities.submittedSignalPath, 1);
    }
    for (const [token, width, depth] of [[1, 32, 24], [2, 32, 32], [3, 24, 20], [4, 16, 12]]) {
      const vector = extensibleWav(width, depth);
      const file = path.join(host.dir, `${depth}-in-${width}.wav`);
      await fs.writeFile(file, vector.wav);
      if (token === 1) {
        const invalid = await host.open(token, file, {precision: 'invalid'});
        assert.equal(invalid.code, 'INVALID_PRECISION_POLICY');
        assert.equal(invalid.released, true);
      }
      const opened = await host.open(token, file, {precision: token === 1 ? 'compatible' : 'preserve'});
      assert.equal(opened.ok, true, JSON.stringify(opened));
      assert.equal(opened.submittedSignalPath, null, 'a file-sink write is not a driver submission');
      await eventually(() => host.stderr.includes(`valid-bits=${depth} container-bits=${width} verified=1`));
      const pcm = await host.end(token);
      const original = {16: 'S16LE', 24: 'S24LE', 32: 'S32LE'}[width];
      assert.deepEqual(normalize(pcm, opened.signalPath.output.format), normalize(vector.pcm, original));
    }
    const malformed = path.join(host.dir, 'bad-padding.wav');
    await fs.writeFile(malformed, extensibleWav(32, 24, {badPadding: true}).wav);
    const rejected = await host.open(5, malformed);
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.released, true);
    assert.match(rejected.message, /declared sample alignment/i);
    await host.quit();
  });

test('offline native corpus retains same-rate WAV, CUE and FLAC frames and reopens both rate directions',
  {skip: !(executable && corpusPath) && 'Set both STILL_HIFI_P0_NATIVE and STILL_HIFI_P0_CORPUS'}, async t => {
    assert.ok(path.isAbsolute(corpusPath), 'STILL_HIFI_P0_CORPUS is an absolute manifest path');
    const manifest = JSON.parse(await fs.readFile(corpusPath, 'utf8'));
    const host = await nativeCapture(t, 'corpus');
    async function input(fileId) {
      const row = manifest.files[fileId];
      assert.ok(row, fileId);
      const file = path.join(path.dirname(corpusPath), row.path);
      const bytes = await fs.readFile(file);
      assert.equal(sha(bytes), row.sha256, fileId);
      return {...row, file};
    }
    async function openAndCheck(token, row, options, terminalToken = token, windows = row.windows) {
      const opened = await host.open(token, row.file, options);
      assert.equal(opened.ok, true, JSON.stringify(opened));
      assert.equal(opened.signalPath.output.sampleRate, row.sampleRate);
      assert.equal(opened.submittedSignalPath, null);
      const pcm = normalize(await host.end(terminalToken), opened.signalPath.output.format);
      assert.equal(sha(pcm), row.pcmSha256);
      assert.equal(pcm.length, row.frames * row.channels * 4);
      for (const window of [windows.head, windows.tail, ...windows.cuts]) {
        const [start, stop] = window.range.map(frame => frame * row.channels * 4);
        assert.equal(sha(pcm.subarray(start, stop)), window.pcmSha256);
      }
    }
    const m441 = await input('m441-wav'), m480 = await input('m480-wav');
    for (const [token, from, to] of [[10, m441, m480], [20, m480, m441]]) {
      const mixed = `files,${token + 1}:${fileUri(to.file)}:${await witness(to.file)}`;
      await openAndCheck(token, from, {plan: mixed});
      assert.ok(!host.records.some(row => row.event === 'transition' && row.previousToken === token));
      assert.equal((await host.command('state')).released, true);
      await openAndCheck(token + 1, to);
    }
    for (const [token, ext, master] of [[30, 'wav', m441], [40, 'flac', await input('m441-flac')]]) {
      const parts = await Promise.all([1, 2, 3].map(num => input(`p441-${num}-${ext}`)));
      const plan = ['files', ...await Promise.all(parts.slice(1).map(async ({file}, index) =>
        `${token + index + 1}:${fileUri(file)}:${await witness(file)}`))].join(',');
      await openAndCheck(token, {...master, file: parts[0].file}, {plan}, token + 2);
      assert.deepEqual(host.records.filter(row => row.event === 'transition' && row.token > token && row.token <= token + 2)
        .map(row => row.token), [token + 1, token + 2]);
    }
    const cue = manifest.cases['dx5-same-cue'];
    await input('m441-cue');
    const [head, ...rest] = cue.tracks;
    const plan = rest.map((item, index) => [51 + index, item.startNs, item.stopNs].join(':')).join(',');
    await openAndCheck(50, m441, {start: head.startNs, stop: head.stopNs, plan}, 52, cue.windows);
    assert.deepEqual(host.records.filter(row => row.event === 'transition' && row.token > 50).map(row => row.token), [51, 52]);
    assert.match(host.stderr, /pinned PCM kind=3 valid-bits=24 container-bits=0 verified=1/);
    await host.quit();
  });

test('normal library IPC drives both mixed-rate EOS reopens through the offline native helper',
  {skip: !(executable && corpusPath) && 'Set both STILL_HIFI_P0_NATIVE and STILL_HIFI_P0_CORPUS'}, async t => {
    const manifest = JSON.parse(await fs.readFile(corpusPath, 'utf8'));
    const files = ['m441-wav', 'm480-wav'].map(id => ({...manifest.files[id], id,
      path: path.join(path.dirname(corpusPath), manifest.files[id].path), title: id, subsong: 0}));
    for (const order of [files, files.slice().reverse()]) {
      await t.test(order.map(file => file.sampleRate).join(' → '), async t => {
        const dir = await fs.mkdtemp(path.join(evidence || await fs.realpath(os.tmpdir()), 'still-hifi-ipc-native-'));
        const target = path.join(dir, 'playing.pcm');
        const stdout = [], captures = [];
        let captureError, stderr = '';
        const local = createGStreamerService({dataDir: dir, executable, async resolveLocation(track) {
          return {path: track.path, startNs: 0, stopNs: -1, witness: Buffer.from(await witness(track.path), 'base64').toString()};
        }, spawnImpl(binary, _args, options) {
          const child = spawn(binary, ['--test-exclusive-audio-capture', target], options);
          child.stderr.setEncoding('utf8').on('data', value => {stderr += value;});
          createInterface({input: child.stdout}).on('line', line => {
            try {
              const row = JSON.parse(line);
              stdout.push(row);
              if (row.event === 'end' && row.released) captures.push({token: row.token, pcm: readFileSync(target)});
            } catch (error) {captureError = error;}
          });
          return child;
        }});
        const coordinator = createPlaybackCoordinator({engines: {local}});
        const handlers = createHandlers({coordinator, localEngine: local, getPlayerTracks: () => files, getLibraryTracks: () => files,
          library: {getTrack: id => files.find(file => file.id === id)}});
        t.after(async () => {
          try {
            await handlers.closePlaybackContext();
            await coordinator.close();
            await local.close();
            if (evidence) {
              await fs.writeFile(path.join(dir, 'helper-wire.ndjson'), stdout.map(row => JSON.stringify(row)).join('\n') + '\n');
              await fs.writeFile(path.join(dir, 'helper-stderr.log'), stderr);
              for (const {token, pcm} of captures) await fs.writeFile(path.join(dir, `${token}.pcm`), pcm);
              t.diagnostic(dir);
            }
          } finally {
            if (!evidence) await fs.rm(dir, {recursive: true, force: true});
          }
        });
        const invoke = await rendererBridge(handlers);
        const trackIds = order.map(file => file.id);
        await invoke('player:volume', {volume: 1}); // Compare the offline capture to the unattenuated PCM hash.
        const first = await invoke('player:play', {trackId: trackIds[0], trackIds});
        assert.equal(first.currentTrackId, trackIds[0]);
        assert.equal(first.submittedSignalPath, null);
        await eventually(() => {if (captureError) throw captureError; return captures.length === 2;});
        const last = await invoke('player:state');
        assert.equal(last.currentTrackId, trackIds[1]);
        assert.equal(last.state, 'stopped');
        for (const [{token, pcm}, file] of captures.map((capture, index) => [capture, order[index]])) {
          const openIndex = stdout.findIndex(row => row.id && row.token === token && row.state === 'playing');
          const endIndex = stdout.findIndex(row => row.event === 'end' && row.token === token && row.released);
          assert.ok(openIndex >= 0 && endIndex > openIndex);
          const format = stdout[openIndex].signalPath.output;
          assert.equal(format.sampleRate, file.sampleRate);
          assert.equal(sha(normalize(pcm, format.format)), file.pcmSha256);
        }
        const firstEnd = stdout.findIndex(row => row.event === 'end' && row.token === captures[0].token && row.released);
        const secondOpen = stdout.findIndex(row => row.id && row.token === captures[1].token && row.state === 'playing');
        assert.ok(secondOpen > firstEnd);
        assert.ok(!stdout.some(row => row.event === 'transition'));
      });
    }
  });
