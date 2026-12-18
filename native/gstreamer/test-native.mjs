import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, open as openFile, readFile, rm, stat, unlink, writeFile} from 'node:fs/promises';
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
