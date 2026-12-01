'use strict';

const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const db = linear => 20 * Math.log10(linear);
const toNs = (frame, rate) => Math.round(frame * 1e9 / rate);
const stereo = 2;
const masterFrames = 42487;
const partCuts = [0, 14821, 27667, masterFrames];
const cueFrames = [0, 14700, 27636, masterFrames];

function wave(raw, sampleRate, validBits, containerBits = validBits) {
  const extensible = validBits !== containerBits;
  const header = Buffer.alloc(extensible ? 68 : 44);
  const stride = stereo * containerBits / 8;
  header.write('RIFF');
  header.writeUInt32LE(header.length - 8 + raw.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(extensible ? 40 : 16, 16);
  header.writeUInt16LE(extensible ? 0xfffe : 1, 20);
  header.writeUInt16LE(stereo, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * stride, 28);
  header.writeUInt16LE(stride, 32);
  header.writeUInt16LE(containerBits, 34);
  if (extensible) {
    header.writeUInt16LE(22, 36);
    header.writeUInt16LE(validBits, 38);
    header.writeUInt32LE(3, 40);
    Buffer.from('0100000000001000800000aa00389b71', 'hex').copy(header, 44);
  }
  header.write('data', header.length - 8);
  header.writeUInt32LE(raw.length, header.length - 4);
  return Buffer.concat([header, raw]);
}

function normalized(raw, bits) {
  if (bits === 32) return raw;
  const signed = Buffer.alloc(raw.length / 3 * 4);
  for (let i = 0; i < raw.length / 3; ++i) signed.writeInt32LE(raw.readIntLE(i * 3, 3) * 256, i * 4);
  return signed;
}

function markerSignal(frames, rate, bits, seed) {
  const width = bits / 8;
  const peak = Math.round(10 ** (-66 / 20) * 2 ** (bits - 1));
  const precisionMask = bits === 32 ? 255 : 63;
  const signal = Buffer.alloc(frames * stereo * width);
  for (let frame = 0; frame < frames; ++frame) {
    for (let channel = 0; channel < stereo; ++channel) {
      const index = frame * stereo + channel;
      const phase = seed / 53 + channel * 0.21;
      const value = 0.71 * Math.sin(2 * Math.PI * (317 + channel * 113) * frame / rate + phase) +
        0.25 * Math.sin(2 * Math.PI * (1649 + channel * 83) * frame / rate);
      const mark = (Math.imul(index + seed, 0x9e3779b9) >>> 24) & precisionMask;
      const sample = (Math.round(value * (peak - precisionMask)) & ~precisionMask) + mark;
      signal.writeIntLE(sample, index * width, width);
    }
  }
  return signal;
}

function tone(frames, frequency, levelDb, {phase = 0, ramp = 0} = {}) {
  const signal = Buffer.alloc(frames * stereo * 3);
  for (let frame = 0; frame < frames; ++frame) {
    const edge = ramp ? Math.min(1, frame / ramp, (frames - 1 - frame) / ramp) : 1;
    const sample = Math.round(2 ** 23 * 10 ** (levelDb / 20) * edge * Math.sin(2 * Math.PI * frequency * frame / 48000 + phase));
    for (let channel = 0; channel < stereo; ++channel) signal.writeIntLE(sample, (frame * stereo + channel) * 3, 3);
  }
  return signal;
}

function dsf(channelBytes, rate) {
  const header = Buffer.alloc(92);
  const dataBytes = channelBytes * stereo;
  header.write('DSD ');
  header.writeBigUInt64LE(28n, 4);
  header.writeBigUInt64LE(BigInt(header.length + dataBytes), 12);
  header.write('fmt ', 28);
  header.writeBigUInt64LE(52n, 32);
  header.writeUInt32LE(1, 40);
  header.writeUInt32LE(2, 48);
  header.writeUInt32LE(stereo, 52);
  header.writeUInt32LE(rate, 56);
  header.writeUInt32LE(1, 60);
  header.writeBigUInt64LE(BigInt(channelBytes * 8), 64);
  header.writeUInt32LE(4096, 72);
  header.write('data', 80);
  header.writeBigUInt64LE(BigInt(dataBytes + 12), 84);
  return Buffer.concat([header, Buffer.alloc(dataBytes, 0x96)]);
}

function dffChunk(name, ...data) {
  const payload = Buffer.concat(data);
  const header = Buffer.alloc(12);
  header.write(name);
  header.writeBigUInt64BE(BigInt(payload.length), 4);
  return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)]);
}

function dff(channelBytes, rate) {
  const frequency = Buffer.alloc(4);
  frequency.writeUInt32BE(rate);
  return dffChunk('FRM8', Buffer.from('DSD '),
    dffChunk('FVER', Buffer.from([1, 5, 0, 0])),
    dffChunk('PROP', Buffer.from('SND '), dffChunk('FS  ', frequency),
      dffChunk('CHNL', Buffer.from([0, 2]), Buffer.from('SLFTSRGT')),
      dffChunk('CMPR', Buffer.from('DSD '), Buffer.from([14]), Buffer.from('not compressed'))),
    dffChunk('DSD ', Buffer.alloc(channelBytes * stereo, 0x69)));
}

function generate(directory, gstLaunch) {
  assert(path.isAbsolute(directory), 'Use an absolute path to a new scratch directory');
  assert(path.isAbsolute(gstLaunch), 'Use the absolute path to the pinned SDK gst-launch executable');
  fs.mkdirSync(directory);
  const files = {};
  const cases = {};
  function save(id, filename, bytes, fields = {}) {
    fs.writeFileSync(path.join(directory, filename), bytes, {flag: 'wx'});
    return describe(id, filename, bytes, fields);
  }
  function describe(id, filename, bytes, fields) {
    assert(!Object.hasOwn(files, id));
    return files[id] = {path: filename, sha256: sha256(bytes), size: bytes.length, ...fields};
  }
  function gst(...args) {
    const result = spawnSync(gstLaunch, args, {cwd: directory, windowsHide: true, encoding: 'utf8', timeout: 30_000});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const version = gst('--version');
  assert.match(version, /GStreamer 1\.28\.9/);
  function pcm(id, raw, rate, bits, containerBits = bits, cuts = []) {
    const signed = normalized(raw, containerBits);
    const frames = signed.length / (stereo * 4);
    let peak = 0;
    for (let i = 0; i < signed.length; i += 4) peak = Math.max(peak, Math.abs(signed.readInt32LE(i)));
    const window = (first, end) => ({range: [first, end], pcmSha256: sha256(signed.subarray(first * 8, end * 8))});
    return save(id, id + '.wav', wave(raw, rate, bits, containerBits), {
      frames, sampleRate: rate, channels: stereo, validBits: bits, containerBits, pcmSha256: sha256(signed), peakDbfs: db(peak / 2 ** 31),
      windows: {head: window(0, Math.min(256, frames)), tail: window(Math.max(0, frames - 256), frames),
        cuts: cuts.map(frame => window(frame - 256, frame + 256))}
    });
  }
  function flac(id, source) {
    const filename = id + '.flac';
    gst('-q', 'filesrc', 'location=' + source.path, '!', 'wavparse', '!', 'flacenc', '!', 'filesink', 'location=' + filename);
    const bytes = fs.readFileSync(path.join(directory, filename));
    const {path: _path, size: _size, sha256: _sha, ...signal} = source;
    return describe(id, filename, bytes, signal);
  }
  function resample(id, input, format, inputRate, raw = false) {
    const filename = id + (format === 'S32LE' ? '.s32le' : '.f64le');
    const parser = raw ? ['rawaudioparse', 'format=pcm', 'pcm-format=f64le', 'num-channels=2', 'sample-rate=' + inputRate] : ['wavparse'];
    const caps = 'audio/x-raw,format=' + format + ',channels=2,layout=interleaved';
    gst('-q', 'filesrc', 'location=' + input, '!', ...parser, '!', 'audioconvert', 'dithering=none', 'noise-shaping=none',
      '!', caps, '!', 'audioresample', 'quality=10', '!', caps + ',rate=48000', '!', 'filesink', 'location=' + filename, 'sync=false');
    const bytes = fs.readFileSync(path.join(directory, filename));
    const frames = bytes.length / (format === 'S32LE' ? 8 : 16);
    return describe(id, filename, bytes, {frames, pcmSha256: sha256(bytes)});
  }

  const master = markerSignal(masterFrames, 44100, 24, 11);
  const signedMaster = normalized(master, 24);
  const m441 = pcm('m441-wav', master, 44100, 24, 24, partCuts.slice(1, -1));
  flac('m441-flac', m441);
  pcm('m480-wav', markerSignal(16853, 48000, 24, 701), 48000, 24);
  for (const [suffix, frames, rate, seed] of [['441', masterFrames, 44100, 11], ['480', 16853, 48000, 701]]) {
    const signal = markerSignal(frames, rate, 32, seed);
    pcm('b' + suffix + '-wav', signal, rate, 32);
    const rounded = Buffer.alloc(signal.length);
    for (let i = 0; i < signal.length; i += 4) {
      const exact = signal.readInt32LE(i) / 256;
      const floor = Math.floor(exact);
      const residual = exact - floor;
      const nearestEven = floor + Number(residual > 0.5 || (residual === 0.5 && floor % 2 !== 0));
      rounded.writeInt32LE(nearestEven * 256, i);
    }
    pcm('b' + suffix + '-compatible24', rounded, rate, 24, 32);
  }
  for (let i = 0; i < partCuts.length - 1; ++i) {
    const name = 'p441-' + (i + 1);
    flac(name + '-flac', pcm(name + '-wav', master.subarray(partCuts[i] * 6, partCuts[i + 1] * 6), 44100, 24));
  }
  const tracks = cueFrames.slice(0, -1).map((start, i) => {
    const stop = cueFrames[i + 1];
    return {range: [start, stop], startNs: toNs(start, 44100), stopNs: toNs(stop, 44100),
      pcmSha256: sha256(signedMaster.subarray(start * 8, stop * 8))};
  });
  const cueText = 'FILE "m441-wav.wav" WAVE\n' + ['00:00:00', '00:00:25', '00:00:47'].map((position, i) =>
    '  TRACK 0' + (i + 1) + ' AUDIO\n    INDEX 01 ' + position + '\n').join('');
  save('m441-cue', 'm441.cue', Buffer.from(cueText));
  cases['same-source-cue'] = {tracks, windows: {...m441.windows, cuts: cueFrames.slice(1, -1).map(frame =>
    ({range: [frame - 256, frame + 256], pcmSha256: sha256(signedMaster.subarray((frame - 256) * 8, (frame + 256) * 8))}))}};
  const changed = Buffer.from(master);
  for (const sample of [6, 801, 21760]) changed.writeIntLE(changed.readIntLE(sample * 3, 3) + 1, sample * 3, 3);
  pcm('compare-changed', changed, 44100, 24);
  const offsetFrames = 113;
  pcm('compare-offset', Buffer.concat([master.subarray(offsetFrames * 6), master.subarray(0, offsetFrames * 6)]), 44100, 24);
  cases['compare-equal'] = {overlapFrames: masterFrames};
  cases['compare-offset'] = {offsetFrames, sourceRange: [offsetFrames, masterFrames], targetRange: [0, masterFrames - offsetFrames]};
  cases['compare-different'] = {differingFrames: 3, differingSamples: 3};
  pcm('album-quiet', tone(48000, 1000, -65), 48000, 24);
  pcm('album-loud', tone(48000, 1000, -61), 48000, 24);
  cases.album = {order: ['album-quiet', 'album-loud'], trackProfile: {gainsDb: [-3, -7]}, albumProfile: {gainDb: -7}};
  const intersample = pcm('true-peak', tone(24000, 12000, db(1.1), {phase: Math.PI / 4, ramp: 128}), 48000, 24);
  cases['true-peak'] = {sustainedInterior: [128, 23872], analyticalTruePeakDbtp: db(1.1), samplePeakDbfs: intersample.peakDbfs};
  pcm('short', tone(2, 12000, -66, {phase: Math.PI / 4}), 48000, 24);
  pcm('full-scale', Buffer.from('000080ffff7fffff7f000080', 'hex'), 48000, 24);

  const dsdRate = 2822400;
  const dsdChannelBytes = 4096 * 96;
  const dsfSilence = dsf(dsdChannelBytes, dsdRate);
  save('silence-dsf', 'silence.dsf', dsfSilence);
  const dffSilence = dff(dsdChannelBytes, dsdRate);
  save('silence-dff', 'silence.dff', dffSilence);
  save('disguised-dsf', 'dsf-as-wav.wav', dsfSilence.subarray(0, 128));
  const carrier = Buffer.alloc(dsdChannelBytes * 3, 0x69);
  for (let i = 0; i < carrier.length / 3; ++i) carrier[i * 3 + 2] = Math.floor(i / 2) % 2 ? 0xfa : 0x05;
  flac('silence-dop-flac', pcm('silence-dop-wav', carrier, 176400, 24));
  pcm('silence-dop-24in32', normalized(carrier, 24), 176400, 24, 32);
  save('broken-dsf', 'broken.dsf', dsfSilence.subarray(0, 128));
  save('broken-dff', 'broken.dff', dffSilence.subarray(0, 160));
  save('disguised-dop', 'dop-as-flac.flac', wave(carrier.subarray(0, 12288), 176400, 24));
  const mixed = Buffer.from(carrier.subarray(0, 12000));
  mixed[511 * 6 + 5] = 0;
  pcm('mixed-dop', mixed, 176400, 24);
  const coincidence = Buffer.alloc(512 * 6);
  for (let frame = 0; frame < 512; frame += 127) coincidence[frame * 6 + 2] = 0x05;
  pcm('pcm-marker-coincidence', coincidence, 176400, 24);

  cases['src-match'] = {reference: resample('src-match-reference', m441.path, 'S32LE', 44100)};
  resample('src-f64-reference', m441.path, 'F64LE', 44100);
  const [cueStart, cueEnd] = tracks[1].range;
  const cue = Buffer.alloc((cueEnd - cueStart) * stereo * 8);
  for (let i = 0; i < cue.length / 8; ++i)
    cue.writeDoubleLE(signedMaster.readInt32LE(cueStart * 8 + i * 4) / 2 ** 31, i * 8);
  const cueRaw = save('cue-raw', 'cue-source.f64le', cue);
  resample('cue-f64-reference', cueRaw.path, 'F64LE', 44100, true);

  const manifest = {schemaVersion: 1, origin: 'Deterministic generated signals, for offline tests only',
    gstreamerVersion: '1.28.9', files, cases};
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx'});
}

if (require.main === module) generate(...process.argv.slice(2));
