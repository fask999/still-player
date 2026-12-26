import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, mkdtemp, open as openFile, readFile, rm, stat, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';

const executable = process.argv[2] && resolve(process.argv[2]);
const ns = 1_000_000_000;
const rate = 48_000;
const fft = 4096;
const frequencies = [24, 136, 500].map((bin) => bin * rate / fft);
const encode = (text) => Buffer.from(text).toString('base64');

function wavFixture() {
  const frames = 4 * rate;
  const wave = Buffer.alloc(44 + 2 * frames);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24);
  wave.writeUInt32LE(rate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(2 * frames, 40);
  for (let i = 0; i < frames; i++) {
    const index = Math.min(2, Math.floor(i / (rate * 1.2)));
    const value = Math.round(32767 * Math.sin(2 * Math.PI * frequencies[index] * i / rate));
    wave.writeInt16LE(value, 44 + i * 2);
  }
  return wave;
}

function native(t, args = ['--test-audio-sink']) {
  const child = spawn(executable, args, {windowsHide: true});
  const events = [];
  const responses = new Map();
  let errors = '';
  let counter = 0;
  let outputError;
  const closed = new Promise((done) => child.on('close', (code, signal) => done({code, signal})));
  child.on('error', (error) => { outputError = error; });
  child.stdin.on('error', (error) => { outputError = error; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => { errors += text; });
  createInterface({input: child.stdout}).on('line', (line) => {
    try {
      const entry = JSON.parse(line);
      if (entry.event) events.push(entry);
      else responses.set(entry.id, entry);
    } catch (error) {
      outputError = error;
    }
  });
  t.after(async () => {
    child.stdin.end();
    const stopped = await Promise.race([closed, delay(1_000, null)]);
    if (!stopped) {
      child.kill();
      await closed;
    }
    if (errors) t.diagnostic(errors.trim());
  });

  async function until(get, timeout = 2_000) {
    const deadline = performance.now() + timeout;
    do {
      if (outputError) throw outputError;
      const result = get();
      if (result) return result;
      await delay(5);
    } while (performance.now() < deadline);
    assert.fail(`Native helper did not respond after ${timeout} ms. ${errors}`);
  }

  return {
    events,
    child,
    closed,
    until,
    async command(...fields) {
      const id = ++counter;
      child.stdin.write([id, ...fields].join('\t') + '\n');
      const response = await until(() => responses.get(id), 9_000);
      responses.delete(id);
      return response;
    }
  };
}

const expectedBand = (index) => Math.floor(48 * Math.log(frequencies[index] / 20) / Math.log(1_000));

function verifySpectrum(frame, tone) {
  assert.equal(frame.sampleRate, rate);
  assert.equal(frame.channels, 1);
  assert.equal(frame.bands.length, 48);
  assert.ok(frame.bands.includes(null));
  assert.ok(Date.now() - frame.capturedAtUnixMs < 250);
  const expected = expectedBand(tone);
  assert.ok(Math.abs(frame.bands[expected] - (-3.0103)) < 0.03,
    `Expected full-scale PCM tone in band ${expected}, got ${frame.bands[expected]}`);
  for (const adjacent of [0, 1, 2].filter((index) => index !== tone))
    assert.ok(frame.bands[expectedBand(adjacent)] < -75);
}

async function writeFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'still-gst-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const fixture = join(directory, '三段.wav');
  await writeFile(fixture, wavFixture());
  const {dev, ino, size, mtimeNs, ctimeNs} = await stat(fixture, {bigint: true});
  const identity = [dev, ino, size, mtimeNs, ctimeNs];
  return {directory, fixture, uri: encode(pathToFileURL(fixture).href), identity};
}

async function writeSigned32Fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'still-gst-signed32-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const fixture = join(directory, 'signed32.wav');
  const capture = join(directory, 'rendered-静室.pcm');
  const sampleRate = 44_100;
  const frameBytes = 8;
  const frames = 2 * sampleRate;
  const wave = Buffer.alloc(44 + frameBytes * frames);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(2, 22);
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * frameBytes, 28);
  wave.writeUInt16LE(frameBytes, 32);
  wave.writeUInt16LE(32, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(frameBytes * frames, 40);
  for (let sample = 0; sample < 2 * frames; sample++) {
    wave.writeInt32LE(Math.imul(sample + 1, 0x9e3779b9) ^ 0x6b13d02d, 44 + 4 * sample);
  }
  await writeFile(fixture, wave);
  const {dev, ino, size, mtimeNs, ctimeNs} = await stat(fixture, {bigint: true});
  const witness = encode([dev, ino, size, mtimeNs, ctimeNs].join(':'));
  return {
    capture, witness, uri: encode(pathToFileURL(fixture).href),
    pcm: (start = 0, stop = frames) => wave.subarray(44 + frameBytes * start, 44 + frameBytes * stop),
    time: (frame) => Math.round(frame * ns / sampleRate),
    format: {
      format: 'S32LE', sampleRate, channels: 2, bitsPerSample: 32, containerBits: 32, layout: 'interleaved'
    }
  };
}

test('short Windows Hi-Fi scans deliver the exact range and exit after the last sample',
  {skip: !executable || process.platform !== 'win32', timeout: 30000}, async (t) => {
    const {uri, witness, pcm, time} = await writeSigned32Fixture(t);
    const decode = value => Buffer.from(value, 'base64').toString('utf8');
    const end = 8820;
    const input = [decode(uri), decode(witness), 0, time(end), 0].join('\t') + '\n';
    for (let i = 0; i < 16; i++) {
      const result = spawnSync(executable, ['--hifi-scan-v1'], {input, windowsHide: true, timeout: 10000});
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr.toString());
      const newline = result.stdout.indexOf(10);
      assert.ok(newline > 0);
      assert.equal(JSON.parse(result.stdout.toString('utf8', 0, newline)).range.frames, end);
      assert.deepEqual(result.stdout.subarray(newline + 1), pcm(0, end));
    }
  });

test('Windows cold start uses the external plugin scanner from a Unicode application path',
  {skip: !executable || process.platform !== 'win32', timeout: 20000}, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), '静室 插件-'));
    t.after(() => rm(dir, {recursive: true, force: true, maxRetries: 4}));
    const helper = join(dir, 'still-gstreamer.exe'), registry = join(dir, 'registry.bin');
    await copyFile(executable, helper);
    const result = spawnSync(helper, ['--test-audio-sink'], {
      windowsHide: true, timeout: 15000, encoding: 'utf8', input: '1\thello\n2\tquit\n',
      env: {...process.env, GST_REGISTRY: registry, GST_REGISTRY_1_0: registry}
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.split('\n')[0]).protocol, 1);
    assert.doesNotMatch(result.stderr, /External plugin loader failed|Couldn't build cmd string/i);
    assert.ok((await stat(registry)).size > 0);
  });

test('stop reports the final playing position and release in one reply without a state poll',
  {skip: !executable, timeout: 7_000}, async (t) => {
    const {uri, identity} = await writeFixture(t);
    const runtime = native(t);
    const opened = await runtime.command('open', 1, uri, 0, -1, encode('default'), 1, encode(identity.join(':')));
    assert.equal(opened.state, 'playing', JSON.stringify(opened));
    await delay(250);
    const stopped = await runtime.command('stop');
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.released, true);
    assert.ok(stopped.positionNs > 0 && stopped.positionNs > opened.positionNs, JSON.stringify(stopped));
    assert.equal((await runtime.command('quit')).released, true);
  });

test('retains every nonzero S32LE sample through the shared sink while monitoring F32',
  {skip: !executable, timeout: 7_000}, async (t) => {
    const {capture, witness, uri, pcm, format} = await writeSigned32Fixture(t);
    const runtime = native(t, ['--test-audio-capture', capture]);
    const hello = await runtime.command('hello');
    assert.equal(hello.capabilities.signalPath, true);
    assert.equal(hello.protocol, 1);
    assert.ok([0, 1].includes(hello.capabilities.outputHealth));
    assert.equal((await runtime.command('state')).outputHealth, null);
    const opened = await runtime.command('open', 1, uri, 0, -1, encode('default'), 1, witness);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.deepEqual(opened.signalPath, {mode: 'default', source: format, output: format, hardware: null, volume: 1});
    assert.equal(opened.outputHealth, null);
    const spectrum = await runtime.until(() => runtime.events.find((entry) => entry.event === 'spectrum'));
    assert.equal(spectrum.sampleRate, format.sampleRate);
    assert.equal(spectrum.channels, format.channels);
    assert.equal((await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'), 3_000)).token, 1);
    const rendered = await readFile(capture);
    assert.equal(rendered.length, pcm().length);
    assert.equal(rendered.compare(pcm()), 0, 'shared PCM changed at unity gain');
    assert.equal((await runtime.command('state')).signalPath, null);
    assert.equal((await runtime.command('quit')).released, true);
  });

test('continues witnessed CUE ranges on one clock with exact adjacent PCM and stale seek fencing',
  {skip: !executable, timeout: 7_000}, async (t) => {
    const {capture, witness, uri, pcm, time} = await writeSigned32Fixture(t);
    const runtime = native(t, ['--test-exclusive-audio-capture', capture]);
    assert.equal((await runtime.command('hello')).capabilities.contiguousCue, true);
    const [start, first, second, stop] = [3136, 25789, 44931, 70889];
    const continuation = `2:${time(first)}:${time(second)},3:${time(second)}:${time(stop)}`;
    const opened = await runtime.command('open', 1, uri, time(start), time(first), encode('default'), 1,
      witness, continuation);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.token, 1);
    const openedAt = performance.now();
    assert.equal(opened.signalPath.hardware, null);
    assert.equal(opened.outputHealth, null, 'test-exclusive file output is not a WASAPI observation');
    const firstSwitch = await runtime.until(() => runtime.events.find((entry) => entry.event === 'transition'));
    assert.deepEqual([firstSwitch.previousToken, firstSwitch.token, firstSwitch.positionNs], [1, 2, time(first)]);
    assert.ok(performance.now() - openedAt > (time(first - start) / 1_000_000 - 75), 'logical track switched early');
    const late = await runtime.command('seek', time(start), 1);
    assert.equal(late.code, 'STALE_PLAYBACK');
    assert.equal((await runtime.command('state')).token, 2);
    const end = await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'), 3_000);
    assert.equal(end.token, 3);
    assert.equal(end.released, true);
    assert.equal(end.outputHealth, null);
    assert.equal((await runtime.command('state')).outputHealth, null);
    assert.deepEqual(runtime.events.filter(({event}) => event === 'transition').map(({previousToken, token, positionNs}) =>
      [previousToken, token, positionNs]), [[1, 2, time(first)], [2, 3, time(second)]]);
    const rendered = await readFile(capture);
    assert.equal(rendered.length, pcm(start, stop).length);
    assert.equal(rendered.compare(pcm(start, stop)), 0, 'continuous CUE PCM was shifted, dropped, or repeated');
    assert.equal((await runtime.command('quit')).released, true);
  });

test('clears a future CUE range in place and drains the exact current range',
  {skip: !executable, timeout: 7_000}, async (t) => {
    const {capture, witness, uri, pcm, time} = await writeSigned32Fixture(t);
    const runtime = native(t, ['--test-audio-capture', capture]);
    const [start, stop] = [3136, 47887];
    const opened = await runtime.command('open', 17, uri, time(start), time(stop), encode('default'), 1,
      witness, `29:${time(stop)}:-1`);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const cleared = await runtime.command('clear-next', 17);
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal(cleared.epoch, opened.epoch);
    assert.equal(cleared.token, 17);
    assert.equal((await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'))).token, 17);
    assert.ok(runtime.events.every(({event}) => event !== 'transition'));
    const rendered = await readFile(capture);
    assert.equal(rendered.length, pcm(start, stop).length);
    assert.equal(rendered.compare(pcm(start, stop)), 0, 'clearing next changed the current PCM range');
    assert.equal((await runtime.command('quit')).released, true);
  });

test('flushes a queued next range while preserving the paused token and original seek bounds',
  {skip: !executable, timeout: 7_000}, async (t) => {
    const {witness, uri, time} = await writeSigned32Fixture(t);
    const runtime = native(t);
    const [start, stop] = [3136, 11136];
    const opened = await runtime.command('open', 32, uri, time(start), time(stop), encode('default'), 1,
      witness, `33:${time(stop)}:-1`);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const paused = await runtime.command('pause');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.token, 32);
    const unforced = await runtime.command('clear-next', 32);
    assert.equal(unforced.code, 'CONTINUATION_TOO_LATE');
    assert.equal(unforced.token, 32);
    const cleared = await runtime.command('clear-next', 32, 'force');
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal(cleared.state, 'paused');
    assert.equal(cleared.token, 32);
    assert.ok(cleared.epoch > paused.epoch);
    assert.equal((await runtime.command('seek', time(start), 32)).ok, true);
    assert.equal((await runtime.command('seek', time(stop), 32)).code, 'INVALID_RANGE');
    assert.equal((await runtime.command('resume')).token, 32);
    assert.equal((await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'))).token, 32);
    assert.ok(runtime.events.every(({event}) => event !== 'transition'));
    assert.equal((await runtime.command('quit')).released, true);
  });

test('plays real PCM, isolates bounded CUE audio, and releases after synchronized EOS',
  {skip: !executable, timeout: 15_000}, async (t) => {
    const runtime = native(t);
    const {directory, fixture, uri, identity} = await writeFixture(t);
    const witness = encode(identity.join(':'));
    const open = async (token, start, stop) =>
      runtime.command('open', token, uri, start, stop, encode('default'), 1, witness);
    const spectrum = (token, epoch) => runtime.until(() =>
      runtime.events.find((entry) => entry.event === 'spectrum' && entry.token === token && entry.epoch === epoch));

    const hello = await runtime.command('hello');
    assert.equal(hello.protocol, 1);
    assert.match(hello.gstreamerVersion, /GStreamer 1\./);
    const initial = await runtime.command('state');
    assert.equal(initial.state, 'stopped');
    assert.equal(initial.released, true);

    const middle = await open(1, 1.2 * ns, 2.4 * ns);
    assert.equal(middle.ok, true, JSON.stringify(middle));
    assert.equal(middle.state, 'playing');
    assert.equal(middle.released, false);
    assert.ok(Math.abs(middle.positionNs - 1.2 * ns) < 0.15 * ns, JSON.stringify(middle));
    assert.equal(middle.durationNs, 4 * ns);
    verifySpectrum(await spectrum(1, middle.epoch), 1);

    const paused = await runtime.command('pause');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.state, 'paused');
    assert.ok(paused.epoch > middle.epoch);
    const beforeWait = runtime.events.length;
    await delay(150);
    assert.ok(Math.abs((await runtime.command('state')).positionNs - paused.positionNs) < 0.02 * ns);
    assert.ok(runtime.events.slice(beforeWait).every((entry) => entry.event !== 'spectrum'));

    const tooFar = await runtime.command('seek', 2.4 * ns);
    assert.equal(tooFar.code, 'INVALID_RANGE');
    assert.equal(tooFar.released, false);
    const sought = await runtime.command('seek', 1.7 * ns);
    assert.equal(sought.ok, true, JSON.stringify(sought));
    assert.equal(sought.state, 'paused');
    assert.ok(Math.abs(sought.positionNs - 1.7 * ns) < 0.01 * ns, JSON.stringify(sought));
    assert.ok(sought.epoch > paused.epoch);

    const resumed = await runtime.command('resume');
    const resumeAt = performance.now();
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.ok(resumed.epoch > sought.epoch);
    verifySpectrum(await spectrum(1, resumed.epoch), 1);
    const end = await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'));
    assert.equal(end.token, 1);
    assert.equal(end.released, true);
    assert.ok(end.epoch > resumed.epoch);
    assert.ok(performance.now() - resumeAt > 550, 'EOS was emitted before the bounded segment played');
    assert.equal((await runtime.command('state')).released, true);
    await (await openFile(fixture, 'r+')).close();
    const nextBand = runtime.events.filter((entry) => entry.event === 'spectrum' && entry.token === 1)
      .map((entry) => [entry.epoch, entry.sequence, entry.bands[expectedBand(1)], entry.bands[expectedBand(2)]]);
    assert.ok(nextBand.every((entry) => entry[3] < -75), JSON.stringify(nextBand));

    const all = await open(2, 0, -1);
    assert.equal(all.ok, true, JSON.stringify(all));
    verifySpectrum(await spectrum(2, all.epoch), 0);
    const last = await runtime.command('seek', 2.6 * ns);
    assert.equal(last.ok, true, JSON.stringify(last));
    assert.equal(last.state, 'playing');
    assert.ok(last.epoch > all.epoch);
    verifySpectrum(await spectrum(2, last.epoch), 2);
    const stopped = await runtime.command('stop');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.released, true);
    await (await openFile(fixture, 'r+')).close();
    assert.equal((await open(3, 0, -1)).state, 'playing');

    const bad = await runtime.command('open', 4, encode('https://example.invalid/file.wav'), 0, -1, encode('default'), 1);
    assert.equal(bad.code, 'INVALID_OPEN');
    assert.equal(bad.released, false);
    const wrongIdentity = identity.map((field, index) => index === 2 ? field + 1n : field);
    const changed = await runtime.command('open', 5, uri, 1.2 * ns, 2.4 * ns, encode('default'), 1,
      encode(wrongIdentity.join(':')));
    assert.equal(changed.code, 'STILL_CUE_PLAYBACK_REVALIDATION_REQUIRED');
    assert.equal(changed.released, true);
    const missing = await runtime.command('open', 6, encode(pathToFileURL(join(directory, 'missing.wav')).href),
      0, -1, encode('default'), 1, witness);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'STILL_MEDIA_IDENTITY_CHANGED');
    assert.equal(missing.released, true);
    assert.equal((await runtime.command('stop')).released, true);
    assert.equal((await runtime.command('quit')).released, true);
    assert.deepEqual(await runtime.closed, {code: 0, signal: null});
  });

test('closes active playback and the pinned file on parent protocol EOF',
  {skip: !executable, timeout: 5_000}, async (t) => {
    const runtime = native(t);
    const {fixture, uri, identity} = await writeFixture(t);
    const opened = await runtime.command('open', 1, uri, 0, -1, encode('default'), 1, encode(identity.join(':')));
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.state, 'playing');
    if (process.platform === 'win32') {
      try {
        await assert.rejects(unlink(fixture), {code: /EPERM|EBUSY|EACCES/});
      } catch (error) {
        assert.fail(`Playback did not hold the witnessed file against deletion. ${error}`);
      }
    }
    runtime.child.stdin.end();
    assert.deepEqual(await runtime.closed, {code: 0, signal: null});
    await unlink(fixture);
  });

test('keeps playing after a successful backward seek around EOS',
  {skip: !executable, timeout: 18_000}, async (t) => {
    const runtime = native(t);
    const {uri, identity} = await writeFixture(t);
    const witness = encode(identity.join(':'));
    let successfulSeeks = 0;
    for (let token = 1; token <= 40; token++) {
      const opened = await runtime.command('open', token, uri, 0, -1, encode('default'), 1, witness);
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const closeToEnd = await runtime.command('seek', opened.durationNs - 20_000_000);
      assert.equal(closeToEnd.ok, true, JSON.stringify(closeToEnd));

      // Try both sides of the clocked EOS boundary within the native bus poll interval.
      await delay(8 + token % 17);
      const back = await runtime.command('seek', opened.durationNs - 250_000_000);
      const terminal = () => runtime.events.find((entry) => entry.token === token &&
        (entry.event === 'end' || entry.event === 'error'));
      if (back.ok) {
        successfulSeeks++;
        assert.equal(back.state, 'playing', JSON.stringify(back));
        await delay(80);
        assert.equal(terminal(), undefined, 'The previous seek interrupted the new position');
        assert.equal((await runtime.command('state')).state, 'playing');
      } else {
        assert.equal(back.code, 'NO_PLAYBACK', JSON.stringify(back));
        assert.equal(back.released, true);
      }
      const end = await runtime.until(terminal);
      assert.equal(end.event, 'end', JSON.stringify(end));
      assert.equal(end.released, true);
    }
    assert.ok(successfulSeeks > 0);
    assert.equal((await runtime.command('quit')).released, true);
    assert.deepEqual(await runtime.closed, {code: 0, signal: null});
  });

test('keeps witnessed CUE data aligned across repeated playing and paused flush seeks',
  {skip: !executable, timeout: 15_000}, async (t) => {
    const runtime = native(t);
    const {uri, identity} = await writeFixture(t);
    const witness = encode(identity.join(':'));
    for (let token = 1; token <= 12; token++) {
      const opened = await runtime.command('open', token, uri, 1.2 * ns, 2.4 * ns, encode('default'), 1, witness);
      assert.equal(opened.ok, true, JSON.stringify(opened));
      if (token % 2 === 0)
        assert.equal((await runtime.command('pause')).state, 'paused');
      const sought = await runtime.command('seek', (2_225 + (token % 4) * 20) * 1_000_000);
      assert.equal(sought.ok, true, JSON.stringify(sought));
      if (sought.state === 'paused')
        assert.equal((await runtime.command('resume')).state, 'playing');
      const end = await runtime.until(() => runtime.events.find((entry) => entry.event === 'end' && entry.token === token));
      assert.equal(end.released, true);
      const frames = runtime.events.filter((entry) => entry.event === 'spectrum' && entry.token === token
        && entry.epoch >= sought.epoch);
      assert.ok(frames.length > 0, `PCM missing after seek for token ${token}`);
      for (const frame of frames)
        verifySpectrum(frame, 1);
    }
    assert.equal((await runtime.command('quit')).released, true);
    assert.deepEqual(await runtime.closed, {code: 0, signal: null});
  });

function writePcmWav(rate, channels, format, frames, sampleFn) {
  const bytesPerSample = format === 'F64LE' ? 8 : format === 'S16LE' ? 2 : 4;
  const audioFormat = format === 'F32LE' || format === 'F64LE' ? 3 : 1;
  const bits = bytesPerSample * 8;
  const bpf = channels * bytesPerSample;
  const wave = Buffer.alloc(44 + bpf * frames);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(audioFormat, 20);
  wave.writeUInt16LE(channels, 22);
  wave.writeUInt32LE(rate, 24);
  wave.writeUInt32LE(rate * bpf, 28);
  wave.writeUInt16LE(bpf, 32);
  wave.writeUInt16LE(bits, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(bpf * frames, 40);
  for (let frame = 0; frame < frames; frame++) {
    for (let ch = 0; ch < channels; ch++) {
      const offset = 44 + frame * bpf + ch * bytesPerSample;
      const val = sampleFn(frame, ch);
      if (format === 'S16LE') wave.writeInt16LE(val, offset);
      else if (format === 'S32LE') wave.writeInt32LE(val, offset);
      else if (format === 'F32LE') wave.writeFloatLE(val, offset);
      else wave.writeDoubleLE(val, offset);
    }
  }
  return wave;
}

async function createPcmFixture(t, prefix, rate, channels, format, frames, sampleFn) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const fixture = join(directory, 'audio.wav');
  const capture = join(directory, 'capture.pcm');
  const wave = writePcmWav(rate, channels, format, frames, sampleFn);
  await writeFile(fixture, wave);
  const {dev, ino, size, mtimeNs, ctimeNs} = await stat(fixture, {bigint: true});
  const witness = encode([dev, ino, size, mtimeNs, ctimeNs].join(':'));
  const bpf = channels * (format === 'F64LE' ? 8 : format === 'S16LE' ? 2 : 4);
  return {
    directory, fixture, capture, witness,
    uri: encode(pathToFileURL(fixture).href),
    bpf,
    pcm: (start = 0, stop = frames) => wave.subarray(44 + bpf * start, 44 + bpf * stop),
    time: (frame) => Math.round(frame * ns / rate)
  };
}

function makeDspPlan(deviceId, sourceRate, targetRate, loudness, gain, ceilingDbtp, measuredDbtp) {
  return 'pcm=' + encode(['1', encode(deviceId), sourceRate, targetRate, loudness, gain, ceilingDbtp, measuredDbtp].join('|'));
}

test('exposes dspGapless and abLoop capabilities and streams contiguous CUE through one DSP instance',
  {skip: !executable, timeout: 12_000}, async (t) => {
    const sampleRate = 48_000;
    const totalFrames = 3 * sampleRate;
    const {capture, witness, uri, time} = await createPcmFixture(
      t, 'still-gst-dsp-cue-', sampleRate, 2, 'S32LE', totalFrames,
      (frame, ch) => Math.round(0x20000000 * Math.sin(2 * Math.PI * (ch === 0 ? 440 : 660) * frame / sampleRate))
    );
    const runtime = native(t, ['--test-exclusive-audio-capture', capture]);
    const hello = await runtime.command('hello');
    assert.equal(hello.capabilities.pcmProcessing, 1);
    assert.equal(hello.capabilities.dspGapless, 1);
    assert.equal(hello.capabilities.abLoop, 1);

    const deviceId = 'wasapi:test-dsp-gapless';
    const plan = makeDspPlan(deviceId, sampleRate, 96_000, 'album', 0.5, -1, -6);
    const [start, split, stop] = [0, sampleRate, 2 * sampleRate];
    const continuation = `2:${time(split)}:${time(stop)}`;

    // Independent files with pcm= must still be rejected.
    const badFiles = await runtime.command('open', 99, uri, 0, -1, encode(deviceId), 1, witness,
      `files,100:${uri}:${witness}`, plan);
    assert.equal(badFiles.ok, false);
    assert.equal(badFiles.code, 'INVALID_CONTINUATION');

    const opened = await runtime.command('open', 1, uri, time(start), time(split), encode(deviceId), 1,
      witness, continuation, plan);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.pcmProcessing.rangeMatched, true);
    assert.equal(opened.pcmProcessing.loudness, 'album');
    assert.equal(opened.pcmProcessing.sourceRate, sampleRate);
    assert.equal(opened.pcmProcessing.outputRate, 96_000);

    // Seek protection on processed PCM remains intact.
    const seekRejected = await runtime.command('seek', time(1000), 1);
    assert.equal(seekRejected.ok, false);
    assert.equal(seekRejected.code, 'PCM_SEEK_REOPEN_REQUIRED');

    // A-B loop must be rejected while PCM processing is active.
    const abRejected = await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', 4800, 24000);
    assert.equal(abRejected.ok, false);
    assert.equal(abRejected.code, 'AB_LOOP_UNSUPPORTED');

    const switched = await runtime.until(() => runtime.events.find((entry) => entry.event === 'transition'), 4_000);
    assert.equal(switched.previousToken, 1);
    assert.equal(switched.token, 2);
    assert.equal(switched.positionNs, time(split));
    assert.ok(switched.pcmProcessing, JSON.stringify(switched));
    assert.equal(switched.pcmProcessing.token, 2);
    assert.equal(switched.pcmProcessing.epoch, switched.epoch);
    assert.equal(switched.pcmProcessing.loudness, 'album');
    assert.equal(switched.pcmProcessing.rangeMatched, true);
    assert.equal(switched.pcmProcessing.srcApplied, true);
    assert.equal(switched.pcmProcessing.gainApplied, true);
    assert.equal(switched.pcmProcessing.sourceRate, sampleRate);
    assert.equal(switched.pcmProcessing.outputRate, 96_000);

    const end = await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'), 4_000);
    assert.equal(end.token, 2);
    assert.equal(end.released, true);

    const rendered = await readFile(capture);
    const frameBytes = 2 * 8; // F64LE stereo
    const outFrames = rendered.length / frameBytes;
    assert.equal(rendered.length % frameBytes, 0);
    assert.ok(Math.abs(outFrames - 2 * 96_000) <= 256, `Unexpected DSP gapless output frames: ${outFrames}`);
    assert.equal((await runtime.command('quit')).released, true);
    assert.deepEqual(await runtime.closed, {code: 0, signal: null});
  });

test('shortens a contiguous CUE DSP plan in place via clear-next without losing rangeMatched',
  {skip: !executable, timeout: 10_000}, async (t) => {
    const sampleRate = 48_000;
    const {capture, witness, uri, time} = await createPcmFixture(
      t, 'still-gst-dsp-clear-', sampleRate, 2, 'S32LE', 3 * sampleRate,
      (frame) => Math.round(0x20000000 * Math.sin(2 * Math.PI * 440 * frame / sampleRate))
    );
    const runtime = native(t, ['--test-exclusive-audio-capture', capture]);
    const deviceId = 'wasapi:test-dsp-clear';
    const plan = makeDspPlan(deviceId, sampleRate, 0, 'album', 0.5, -1, -6);
    const [start, split, stop] = [0, Math.floor(1.5 * sampleRate), 3 * sampleRate];
    const opened = await runtime.command('open', 10, uri, time(start), time(split), encode(deviceId), 1,
      witness, `11:${time(split)}:${time(stop)}`, plan);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const cleared = await runtime.command('clear-next', 10);
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal(cleared.token, 10);
    assert.equal(cleared.pcmProcessing.rangeMatched, true);
    assert.equal(cleared.pcmProcessing.loudness, 'album');
    const end = await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'), 4_000);
    assert.equal(end.token, 10);
    assert.equal(end.released, true);
    assert.ok(runtime.events.every((entry) => entry.event !== 'transition'));
    const rendered = await readFile(capture);
    const outFrames = rendered.length / (2 * 8);
    assert.equal(outFrames, split, `Expected shortened DSP frame count ${split}, got ${outFrames}`);
    assert.equal((await runtime.command('quit')).released, true);
    assert.deepEqual(await runtime.closed, {code: 0, signal: null});
  });

test('captures bit-exact A-B loop with 10ms raised-cosine crossfade and seamless linear exit at B',
  {skip: !executable, timeout: 15_000}, async (t) => {
    const sampleRate = 48_000;
    const totalFrames = 3 * sampleRate;
    const aFrame = 24_000; // 0.5s
    const bFrame = 48_000; // 1.0s
    const cf = Math.round(sampleRate * 0.010); // 480
    const period = bFrame - aFrame - cf; // 23520
    const {capture, witness, uri, pcm, bpf} = await createPcmFixture(
      t, 'still-gst-ab-s16-', sampleRate, 2, 'S16LE', totalFrames,
      (frame, ch) => Math.round(18000 * Math.sin(2 * Math.PI * (ch === 0 ? 273 : 511) * frame / sampleRate))
    );
    const runtime = native(t, ['--test-audio-capture', capture]);
    const hello = await runtime.command('hello');
    assert.equal(hello.capabilities.abLoop, 1);

    const opened = await runtime.command('open', 1, uri, 0, -1, encode('default'), 1, witness, 'paused=1');
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.abLoop.phase, 'off');

    // Stale token/epoch/commandSeq rejections leave state untouched.
    assert.equal((await runtime.command('set-ab-loop', 2, opened.epoch, 1, 'arm', aFrame)).code, 'STALE_PLAYBACK');
    assert.equal((await runtime.command('set-ab-loop', 1, opened.epoch + 1, 1, 'arm', aFrame)).code, 'STALE_PLAYBACK');
    assert.equal((await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', aFrame, aFrame + 7)).code, 'AB_LOOP_RANGE');

    const armed = await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'arm', aFrame);
    assert.equal(armed.ok, true, JSON.stringify(armed));
    assert.equal(armed.abLoop.phase, 'marked');
    assert.equal(armed.abLoop.aFrame, aFrame);
    assert.equal((await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', aFrame, bFrame)).code, 'STALE_COMMAND');

    const configured = await runtime.command('set-ab-loop', 1, opened.epoch, 2, 'set', aFrame, bFrame);
    assert.equal(configured.ok, true, JSON.stringify(configured));
    assert.equal(configured.abLoop.phase, 'preparing');
    assert.equal(configured.abLoop.aFrame, aFrame);
    assert.equal(configured.abLoop.bFrame, bFrame);
    assert.equal(configured.abLoop.crossfadeFrames, cf);
    assert.equal(configured.abLoop.effectivePeriodFrames, period);
    assert.equal(configured.abLoop.commitFrame, bFrame - cf);

    const resumed = await runtime.command('resume');
    assert.equal(resumed.ok, true, JSON.stringify(resumed));

    // Wait until the loop is actively looping past one full iteration.
    {
      const deadline = performance.now() + 5_000;
      let st;
      do {
        st = await runtime.command('state');
        if (st.abLoop?.phase === 'active' && BigInt(st.abLoop.outputFrames) >= BigInt(period + 4800)) break;
        await delay(10);
      } while (performance.now() < deadline);
      assert.equal(st?.abLoop?.phase, 'active', JSON.stringify(st));
      assert.ok(BigInt(st.abLoop.outputFrames) >= BigInt(period + 4800), JSON.stringify(st));
    }

    // Pause freezes outputFrames.
    const paused = await runtime.command('pause');
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.abLoop.phase, 'active');
    const frozenOut = paused.abLoop.outputFrames;
    await delay(150);
    const pausedAgain = await runtime.command('state');
    assert.equal(pausedAgain.abLoop.phase, 'active');
    assert.equal(pausedAgain.abLoop.outputFrames, frozenOut);

    // Clear while paused moves to clearing; resume drains tail cleanly and joins linear B.
    const clearing = await runtime.command('clear-ab-loop', 1, pausedAgain.epoch, 3);
    assert.equal(clearing.ok, true, JSON.stringify(clearing));
    assert.equal(clearing.abLoop.phase, 'clearing');
    assert.equal((await runtime.command('resume')).ok, true);

    const end = await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'), 8_000);
    assert.equal(end.released, true);

    // Verify exact rendered byte layout: prefix + N*(cf + body) + unmixed tail [B-F,B) + linear [B,end).
    const rendered = await readFile(capture);
    const renderedFrames = rendered.length / bpf;
    assert.equal(rendered.length % bpf, 0);
    const extraFrames = renderedFrames - totalFrames;
    assert.ok(extraFrames > 0 && extraFrames % period === 0,
      `Expected exact multiple of period ${period}, got extraFrames=${extraFrames} (total=${renderedFrames})`);
    const loops = extraFrames / period;

    // Build expected S16LE crossfade block.
    const expectedCf = Buffer.alloc(cf * bpf);
    const src = pcm(0, totalFrames);
    for (let i = 0; i < cf; i++) {
      const w = 0.5 * (1 - Math.cos(Math.PI * i / (cf - 1)));
      for (let ch = 0; ch < 2; ch++) {
        const tailVal = src.readInt16LE((bFrame - cf + i) * bpf + ch * 2);
        const headVal = src.readInt16LE((aFrame + i) * bpf + ch * 2);
        const mixed = Math.max(-32768, Math.min(32767, Math.round(tailVal * (1 - w) + headVal * w)));
        expectedCf.writeInt16LE(mixed, i * bpf + ch * 2);
      }
    }

    const parts = [pcm(0, bFrame - cf)];
    for (let n = 0; n < loops; n++) {
      parts.push(expectedCf, pcm(aFrame + cf, bFrame - cf));
    }
    parts.push(pcm(bFrame - cf, totalFrames));
    const expected = Buffer.concat(parts);
    assert.equal(rendered.length, expected.length);
    assert.equal(rendered.compare(expected), 0, 'A-B loop S16LE capture deviated from exact raised-cosine model');
    assert.equal((await runtime.command('quit')).released, true);
    assert.deepEqual(await runtime.closed, {code: 0, signal: null});
  });

test('enforces A-B loop F32LE crossfade, late rejection, budgets, and stop cleanup',
  {skip: !executable, timeout: 30_000}, async (t) => {
    // 1. F32LE bounded CUE segment loop past original stop_ns + backfill + crossfade + stop cleanup.
    {
      const sampleRate = 48_000;
      const totalFrames = 3 * sampleRate;
      const startFrame = 4800;
      const stopFrame = 48_000;
      const aFrame = 12_000;
      const bFrame = 36_000;
      const cf = 480;
      const period = bFrame - aFrame - cf;
      const {capture, witness, uri, time, pcm, bpf} = await createPcmFixture(
        t, 'still-gst-ab-f32-', sampleRate, 2, 'F32LE', totalFrames,
        (frame, ch) => 0.4 * Math.sin(2 * Math.PI * (ch === 0 ? 313 : 527) * frame / sampleRate)
      );
      const runtime = native(t, ['--test-audio-capture', capture]);
      const opened = await runtime.command('open', 1, uri, time(startFrame), time(stopFrame), encode('default'), 1, witness);
      assert.equal(opened.ok, true, JSON.stringify(opened));
      // A is likely already past due to preroll/queue; native must safely backfill from witnessed source.
      const setRes = await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', aFrame, bFrame);
      assert.equal(setRes.ok, true, JSON.stringify(setRes));
      assert.equal(setRes.abLoop.crossfadeFrames, cf);
      assert.equal(setRes.abLoop.effectivePeriodFrames, period);
      assert.equal((await runtime.command('set-ab-loop', 1, opened.epoch, 2, 'set', aFrame, stopFrame + 100)).code, 'AB_LOOP_BUSY');

      // Wait until real clocked output has passed the original bounded CUE duration (stopFrame - startFrame).
      {
        const deadline = performance.now() + 8_000;
        let st;
        do {
          st = await runtime.command('state');
          if (st.abLoop?.phase === 'active' && BigInt(st.abLoop.outputFrames) >= BigInt((stopFrame - startFrame) + 24_000)) break;
          await delay(20);
        } while (performance.now() < deadline);
        assert.equal(st?.abLoop?.phase, 'active', JSON.stringify(st));
        assert.ok(BigInt(st.abLoop.outputFrames) >= BigInt((stopFrame - startFrame) + 24_000), JSON.stringify(st));
      }
      await delay(500);
      const stopped = await runtime.command('stop');
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      assert.equal(stopped.released, true);
      assert.equal(stopped.abLoop, null);
      const rendered = await readFile(capture);
      const renderedFrames = rendered.length / bpf;
      assert.equal(rendered.length % bpf, 0);
      assert.ok(renderedFrames > stopFrame - startFrame,
        `F32LE CUE loop did not extend past segment stop (${renderedFrames} <= ${stopFrame - startFrame})`);
      // Verify the first crossfade block starting at (bFrame - cf - startFrame) matches raised-cosine F32LE.
      const src = pcm(0, totalFrames);
      const cfOffset = (bFrame - cf - startFrame) * bpf;
      for (let i = 0; i < cf; i++) {
        const w = 0.5 * (1 - Math.cos(Math.PI * i / (cf - 1)));
        for (let ch = 0; ch < 2; ch++) {
          const tailVal = src.readFloatLE((bFrame - cf + i) * bpf + ch * 4);
          const headVal = src.readFloatLE((aFrame + i) * bpf + ch * 4);
          const expected = Math.max(-1, Math.min(1, tailVal * (1 - w) + headVal * w));
          const actual = rendered.readFloatLE(cfOffset + i * bpf + ch * 4);
          assert.ok(Math.abs(actual - expected) < 1e-6, `F32LE crossfade mismatch at ${i}/${ch}: ${actual} vs ${expected}`);
        }
      }
      assert.equal((await runtime.command('quit')).released, true);
    }

    // 1b. Bounded CUE with B == stopFrame exits via normal EOS (no fake B frame).
    {
      const sampleRate = 48_000;
      const stopFrame = 48_000;
      const aFrame = 24_000;
      const bFrame = stopFrame;
      const cf = 480;
      const period = bFrame - aFrame - cf;
      const {capture, witness, uri, time, bpf} = await createPcmFixture(
        t, 'still-gst-ab-eos-', sampleRate, 2, 'S32LE', 2 * sampleRate,
        (frame, ch) => Math.round(0x20000000 * Math.sin(2 * Math.PI * (ch === 0 ? 293 : 440) * frame / sampleRate))
      );
      const runtime = native(t, ['--test-audio-capture', capture]);
      const opened = await runtime.command('open', 1, uri, 0, time(stopFrame), encode('default'), 1, witness, 'paused=1');
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const setRes = await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', aFrame, bFrame);
      assert.equal(setRes.ok, true, JSON.stringify(setRes));
      assert.equal((await runtime.command('resume')).ok, true);
      {
        const deadline = performance.now() + 5_000;
        let st;
        do {
          st = await runtime.command('state');
          if (st.abLoop?.phase === 'active' && BigInt(st.abLoop.outputFrames) >= BigInt(period + 2400)) break;
          await delay(10);
        } while (performance.now() < deadline);
        assert.equal(st?.abLoop?.phase, 'active', JSON.stringify(st));
        assert.equal((await runtime.command('clear-ab-loop', 1, st.epoch, 2)).ok, true);
      }
      const end = await runtime.until(() => runtime.events.find((entry) => entry.event === 'end'), 5_000);
      assert.equal(end.released, true);
      const rendered = await readFile(capture);
      assert.equal(rendered.length % bpf, 0);
      const extra = rendered.length / bpf - stopFrame;
      assert.ok(extra > 0 && extra % period === 0, `EOS A-B loop expected multiple of ${period}, got extra=${extra}`);
      assert.equal((await runtime.command('quit')).released, true);
    }

    // 2. AB_LOOP_TOO_LATE when playback has already committed past B - F.
    {
      const sampleRate = 48_000;
      const {witness, uri} = await createPcmFixture(
        t, 'still-gst-ab-late-', sampleRate, 2, 'S16LE', 2 * sampleRate,
        (frame) => Math.round(8000 * Math.sin(2 * Math.PI * 440 * frame / sampleRate))
      );
      const runtime = native(t);
      const opened = await runtime.command('open', 1, uri, 0, -1, encode('default'), 1, witness);
      assert.equal(opened.ok, true, JSON.stringify(opened));
      await delay(300);
      const late = await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', 0, 2000);
      assert.equal(late.ok, false);
      assert.equal(late.code, 'AB_LOOP_TOO_LATE');
      assert.equal((await runtime.command('stop')).released, true);
      assert.equal((await runtime.command('quit')).released, true);
    }

    // 3. >120s duration budget rejection (compact 8kHz mono WAV = ~1.9MB).
    {
      const sampleRate = 8_000;
      const {witness, uri} = await createPcmFixture(
        t, 'still-gst-ab-120s-', sampleRate, 1, 'S16LE', 122 * sampleRate,
        () => 0
      );
      const runtime = native(t);
      const opened = await runtime.command('open', 1, uri, 0, -1, encode('default'), 1, witness, 'paused=1');
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const tooLong = await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', 0, 121 * sampleRate);
      assert.equal(tooLong.ok, false);
      assert.equal(tooLong.code, 'AB_LOOP_BUDGET');
      assert.equal((await runtime.command('stop')).released, true);
      assert.equal((await runtime.command('quit')).released, true);
    }

    // 4. >96 MiB byte budget rejection (192kHz stereo S32LE, 66s <= 120s but ~101 MiB > 96 MiB).
    {
      const sampleRate = 192_000;
      const frames = 66 * sampleRate;
      const directory = await mkdtemp(join(tmpdir(), 'still-gst-ab-96m-'));
      t.after(() => rm(directory, {recursive: true, force: true}));
      const fixture = join(directory, 'huge.wav');
      const bpf = 8;
      const dataBytes = frames * bpf;
      const fh = await openFile(fixture, 'w');
      try {
        const hdr = Buffer.alloc(44);
        hdr.write('RIFF', 0);
        hdr.writeUInt32LE(36 + dataBytes, 4);
        hdr.write('WAVEfmt ', 8);
        hdr.writeUInt32LE(16, 16);
        hdr.writeUInt16LE(1, 20);
        hdr.writeUInt16LE(2, 22);
        hdr.writeUInt32LE(sampleRate, 24);
        hdr.writeUInt32LE(sampleRate * bpf, 28);
        hdr.writeUInt16LE(bpf, 32);
        hdr.writeUInt16LE(32, 34);
        hdr.write('data', 36);
        hdr.writeUInt32LE(dataBytes, 40);
        await fh.write(hdr, 0, 44, 0);
        await fh.truncate(44 + dataBytes);
      } finally {
        await fh.close();
      }
      const {dev, ino, size, mtimeNs, ctimeNs} = await stat(fixture, {bigint: true});
      const witness = encode([dev, ino, size, mtimeNs, ctimeNs].join(':'));
      const uri = encode(pathToFileURL(fixture).href);
      const runtime = native(t);
      const opened = await runtime.command('open', 1, uri, 0, -1, encode('default'), 1, witness, 'paused=1');
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const tooBig = await runtime.command('set-ab-loop', 1, opened.epoch, 1, 'set', 0, frames);
      assert.equal(tooBig.ok, false);
      assert.equal(tooBig.code, 'AB_LOOP_BUDGET');
      assert.equal((await runtime.command('stop')).released, true);
      assert.equal((await runtime.command('quit')).released, true);
    }
  });

function makeFilterPlan(deviceId, sourceRate, targetRate, deemphasis, peqSpec, preampDb, totalGain, ceiling, measured) {
  const parts = ['2', encode(deviceId), String(sourceRate), String(targetRate), deemphasis, peqSpec,
    String(preampDb), 'off', String(totalGain), String(ceiling), String(measured)];
  const digest = createHash('sha256').update(`still-pcm-plan-v2|${parts.join('|')}`, 'utf8').digest('hex');
  const wire = parts.concat(digest).join('|');
  return {field: 'pcm=' + encode(wire), digest, wire};
}

test('Plan v2 advertises filter capabilities, rejects a tampered digest, and drops checkpoint warmup',
  {skip: !executable, timeout: 15_000}, async (t) => {
    const runtime = native(t, ['--test-exclusive-audio-sink']);
    const hello = await runtime.command('hello');
    assert.equal(hello.capabilities.pcmFilterPlan, hello.capabilities.pcmProcessing);
    assert.equal(hello.capabilities.filteredScan, hello.capabilities.pcmProcessing);
    assert.equal(hello.capabilities.peakGuard, hello.capabilities.pcmProcessing);
    assert.equal(hello.capabilities.pcmFilterPlan, 1);
    const deviceId = 'wasapi:pcm-filter-pr4';
    const good = makeFilterPlan(deviceId, 44100, 44100, 'deemph-44100-minphase-v1', '0', 0, 0.5, -1, -6);
    const tampered = 'pcm=' + encode(good.wire.slice(0, -8) + '00000000');
    const rejected = await runtime.command('open', 1, encode('file:///C:/missing.wav'), 0, -1, encode(deviceId), 1,
      encode('1:1:1:1:1'), tampered);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'PCM_INVALID_PLAN');
    const hp = makeFilterPlan(deviceId, 44100, 44100, 'none', 'HP,80,0,0.707', 0, 0.5, -1, -6);
    const hpRejected = await runtime.command('open', 2, encode('file:///C:/missing.wav'), 0, -1, encode(deviceId), 1,
      encode('1:1:1:1:1'), hp.field);
    assert.equal(hpRejected.ok, false);
    assert.equal(hpRejected.code, 'PCM_INVALID_PLAN');

    const sampleRate = 44100;
    const frames = 256;
    const {capture, witness, uri} = await createPcmFixture(
      t, 'still-pcm-filter-pr4-', sampleRate, 2, 'S16LE', frames,
      (frame) => (frame < 32 ? 8000 : 1000)
    );
    const playing = native(t, ['--test-exclusive-audio-capture', capture]);
    assert.equal((await playing.command('hello')).capabilities.peakGuard, 1);
    const plan = makeFilterPlan(deviceId, sampleRate, sampleRate, 'deemph-44100-minphase-v1', 'PK,1000,0,1', 0, 0.5, -1, -6);
    const opened = await playing.command('open', 3, uri, 0, -1, encode(deviceId), 1, witness, plan.field);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.pcmProcessing.deemphasisApplied, true);
    assert.equal(opened.pcmProcessing.peqApplied, true);
    assert.equal(opened.pcmProcessing.peakGuardActive, true);
    assert.equal((await playing.command('stop')).released, true);

    const state = Buffer.alloc((1 + 1) * 2 * 2 * 8).toString('base64');
    const checkpoint = ['1', '0', '32', plan.digest, state].join('|');
    const warmed = await playing.command('open', 4, uri, 0, -1, encode(deviceId), 1, witness, plan.field,
      'checkpoint=' + encode(checkpoint));
    assert.equal(warmed.ok, true, JSON.stringify(warmed));
    const ended = await playing.until(() => playing.events.find(entry => entry.event === 'end' && entry.token === 4), 8_000);
    assert.equal(ended.released, true);
    assert.equal((await playing.command('quit')).released, true);
    const rendered = await readFile(capture);
    const frameBytes = 2 * 8;
    assert.equal(rendered.length, (frames - 32) * frameBytes, `warmup leaked into the sink: ${rendered.length}`);
  });
