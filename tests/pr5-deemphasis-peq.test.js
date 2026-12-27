'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const {spawn} = require('node:child_process');
const readline = require('node:readline');
const {
  createPeqPresets, validatePeqPreset, validatePeqBinding, MAX_PEQ_PRESETS, MAX_PEQ_FILE_BYTES
} = require('../src/main/peq-presets');
const {parseAutoEqText, createPeqImport} = require('../src/main/peq-import');
const {createGStreamerAudioPreferences} = require('../src/main/gstreamer-audio-preferences');
const {createHandlers, invokeSafely, commandAvailability, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const {createGStreamerService} = require('../src/main/gstreamer');
const {FILTER_CURVE_ID, FILTER_DOMAIN, resolvePcmPolicy, encodePcmPlan} = require('../src/main/hifi-pcm-policy');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {gstreamerRuntime} = require('../src/main/gstreamer-runtime');

const root = path.join(__dirname, '..');
const dx5 = 'wasapi:dx5';
const otherDac = 'wasapi:other';
const validPreset = (extra = {}) => ({
  name: 'HD650', preampDb: -6,
  bands: [{type: 'PK', fc: 1000, gainDb: 3, q: 1}],
  ...extra
});

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('PEQ preset and binding validators enforce the locked ranges', () => {
  assert.equal(MAX_PEQ_PRESETS, 64);
  assert.equal(MAX_PEQ_FILE_BYTES, 256 * 1024);
  const preset = validatePeqPreset(validPreset());
  assert.equal(preset.bands[0].type, 'PK');
  assert.throws(() => validatePeqPreset(validPreset({preampDb: 1})), {code: 'ERR_PEQ_INVALID'});
  assert.throws(() => validatePeqPreset(validPreset({bands: [{type: 'HP', fc: 80, gainDb: 0, q: 0.7}]})), {code: 'ERR_PEQ_INVALID'});
  assert.throws(() => validatePeqPreset(validPreset({bands: [{type: 'PK', fc: 1000, gainDb: 13, q: 1}]})), {code: 'ERR_PEQ_INVALID'});
  assert.throws(() => validatePeqPreset(validPreset({bands: Array.from({length: 11}, () => ({type: 'PK', fc: 1000, gainDb: 0, q: 1}))})), {code: 'ERR_PEQ_INVALID'});
  const binding = validatePeqBinding({deviceId: dx5, profileName: 'HD650', presetId: 'abc', enabled: true});
  assert.equal(binding.deviceId, dx5);
  assert.throws(() => validatePeqBinding({deviceId: 'default', profileName: 'HD650', enabled: true}), {code: 'ERR_PEQ_INVALID'});
  assert.throws(() => validatePeqBinding({deviceId: dx5, profileName: '', enabled: true}), {code: 'ERR_PEQ_INVALID'});
});

test('PEQ store persists atomically, caps 64 presets, and drops binding on DAC change', async t => {
  const dir = await tempDir(t, 'still-pr5-peq-');
  const store = createPeqPresets({dataDir: dir, persist: true});
  await store.load();
  const emptyList = store.list({deviceId: dx5, wasapi: true});
  assert.equal(emptyList.enabled, true);
  assert.equal(emptyList.activeBinding, null);
  assert.equal(store.list({deviceId: dx5, wasapi: true, featureEnabled: false}).enabled, false);
  const saved = await store.savePreset(validPreset());
  await store.bindDevice({deviceId: dx5, profileName: 'HD650', presetId: saved.id, enabled: true});
  const listed = store.list({deviceId: dx5, wasapi: true});
  assert.equal(listed.enabled, true);
  assert.equal(listed.bindings[dx5].enabled, true);
  assert.equal(listed.bindings[dx5].profileName, 'HD650');
  assert.equal(listed.activeBinding.presetId, saved.id);
  const switched = store.list({deviceId: otherDac, wasapi: true});
  assert.equal(switched.enabled, true);
  assert.equal(switched.activeBinding, null);
  const nonWasapi = store.list({deviceId: dx5, wasapi: false});
  assert.equal(nonWasapi.enabled, true);
  assert.equal(nonWasapi.activeBinding, null);
  const disk = JSON.parse(await fsp.readFile(path.join(dir, 'gstreamer-peq-presets.json'), 'utf8'));
  assert.equal(disk.presets.length, 1);
  // Concurrent savePreset calls must serialize and preserve all presets
  const [c1, c2] = await Promise.all([
    store.savePreset(validPreset({name: 'Concurrent-A'})),
    store.savePreset(validPreset({name: 'Concurrent-B'}))
  ]);
  const afterConcurrent = store.list({deviceId: dx5, wasapi: true}).presets;
  assert.equal(afterConcurrent.some(p => p.id === c1.id), true);
  assert.equal(afterConcurrent.some(p => p.id === c2.id), true);
  for (let i = 0; i < 61; i++) await store.savePreset(validPreset({name: `P${i}`}));
  await assert.rejects(store.savePreset(validPreset({name: 'overflow'})), {code: 'ERR_PEQ_LIMIT'});
});

test('AutoEQ parser accepts the locked subset and rejects the blueprint counter-examples', () => {
  const ok = parseAutoEqText('Preamp: -6.0 dB\nFilter 1: ON LSC Fc 105 Hz Gain 3.5 dB Q 0.70\nFilter 2: OFF PK Fc 1000 Hz Gain 1 dB Q 1\nFilter 3: ON HSC Fc 8000 Hz Gain -2 dB Q 0.7\n');
  assert.equal(ok.preampDb, -6);
  assert.equal(ok.bands.length, 2);
  assert.equal(ok.bands[0].type, 'LS');
  assert.equal(ok.bands[1].type, 'HS');
  assert.equal(ok.ignoredOffCount, 1);
  for (const text of [
    'Include: other.txt\nPreamp: -1 dB\nFilter 1: ON PK Fc 1000 Hz Gain 1 dB Q 1\n',
    'GraphicEQ: 20 0\n',
    'Device: foo\n',
    'Channel: 1\n',
    'Convolution: x.wav\n',
    'Preamp: -1 dB\nFilter 1: ON PK Fc 1000 Hz Gain 1 dB Q 1\nhttps://example.com\n',
    'Preamp: NaN dB\nFilter 1: ON PK Fc 1000 Hz Gain 1 dB Q 1\n',
    'Preamp: -1 dB\nFilter 1: ON PK Fc 1000 Hz Gain Inf dB Q 1\n',
    'Preamp: 1 dB\nFilter 1: ON PK Fc 1000 Hz Gain 1 dB Q 1\n',
    'Preamp: -1 dB\nFilter 1: ON PK Fc 1000 Hz Gain 13 dB Q 1\n',
    'Preamp: -1 dB\nFilter 1: ON PK Fc 1000 Hz Gain 1 dB Q 1\nFilter 2: OFF PK Fc 20001 Hz Gain 13 dB Q 99\n',
    'Preamp: -1 dB\nFilter 1: ON PK Fc 1000 Hz Gain 1 dB Q 1\nFilter 1: ON PK Fc 2000 Hz Gain 1 dB Q 1\n',
    'Preamp: -1 dB\n' + Array.from({length: 11}, (_, i) => `Filter ${i + 1}: ON PK Fc 1000 Hz Gain 0 dB Q 1`).join('\n'),
    'x'.repeat(64 * 1024 + 1)
  ]) assert.throws(() => parseAutoEqText(text), {code: 'ERR_PEQ_IMPORT'});
  assert.throws(() => parseAutoEqText('Preamp: -1 dB\nFilter 1: ON PK Fc 10000 Hz Gain 1 dB Q 1\n', {outputRate: 16000}), {code: 'ERR_PEQ_IMPORT'});
});

test('PEQ import preview token is one-shot and expires', async t => {
  const dir = await tempDir(t, 'still-pr5-import-');
  const file = path.join(dir, 'autoeq.txt');
  await fsp.writeFile(file, 'Preamp: -3 dB\nFilter 1: ON PK Fc 1000 Hz Gain 2 dB Q 1\n');
  const store = createPeqPresets({dataDir: dir, persist: true});
  await store.load();
  let now = 1_000;
  const importer = createPeqImport({
    peqPresets: store, now: () => now,
    dialog: {showOpenDialog: async () => ({canceled: false, filePaths: [file]})}
  });
  const preview = await importer.preview();
  assert.equal(preview.canceled, false);
  assert.equal(preview.bands.length, 1);
  const saved = await importer.confirm(preview.previewToken);
  assert.equal(saved.saved, true);
  await assert.rejects(importer.confirm(preview.previewToken), {code: 'ERR_PEQ_EXPIRED'});
  const again = await importer.preview();
  now += 5 * 60 * 1000 + 1;
  await assert.rejects(importer.confirm(again.previewToken), {code: 'ERR_PEQ_EXPIRED'});
});

test('PEQ import rejects symlink and cancel returns canceled', async t => {
  const dir = await tempDir(t, 'still-pr5-link-');
  const target = path.join(dir, 'real.txt');
  const link = path.join(dir, 'link.txt');
  await fsp.writeFile(target, 'Preamp: -3 dB\nFilter 1: ON PK Fc 1000 Hz Gain 2 dB Q 1\n');
  try { await fsp.symlink(target, link); }
  catch { t.skip('symlink not permitted'); return; }
  const store = createPeqPresets({dataDir: dir, persist: true});
  const importer = createPeqImport({
    peqPresets: store,
    dialog: {showOpenDialog: async () => ({canceled: false, filePaths: [link]})}
  });
  await assert.rejects(importer.preview(), {code: 'ERR_PEQ_IMPORT'});
  const cancelled = createPeqImport({
    peqPresets: store,
    dialog: {showOpenDialog: async () => ({canceled: true, filePaths: []})}
  });
  assert.deepEqual(await cancelled.preview(), {canceled: true});
});

test('deemphasisPolicy defaults to detect-only and persists confirmed-apply', async t => {
  const dir = await tempDir(t, 'still-pr5-pref-');
  const writes = [];
  const prefs = createGStreamerAudioPreferences({
    dataDir: dir, persist: true,
    writePreference: async (file, value) => { writes.push(value); await fsp.writeFile(file, JSON.stringify(value)); },
    onInvalid: () => {}
  });
  assert.equal(prefs.deemphasisPolicy, 'detect-only');
  await prefs.setDeemphasisPolicy('confirmed-apply');
  assert.equal(prefs.deemphasisPolicy, 'confirmed-apply');
  const reloaded = createGStreamerAudioPreferences({dataDir: dir, persist: true, writePreference: async () => {}, onInvalid: () => {}});
  await reloaded.load();
  assert.equal(reloaded.deemphasisPolicy, 'confirmed-apply');
});

test('IPC channel counts, read-only gates, choices passthrough and restricted writes', async t => {
  const preload = await fsp.readFile(path.join(root, 'src/main/preload.js'), 'utf8');
  const general = [...preload.split('const channels = new Set([')[1].split(']);')[0].matchAll(/'([^']+)'/gu)].map(match => match[1]);
  assert.equal(new Set(general).size, 87);
  assert.equal(new Set([...general, 'library:importDropped', 'app:window', 'playlist:setTracks', 'playlist:removeTracks']).size, 91);
  assert.equal(SMOKE_READ_CHANNELS.size, 21);
  assert.equal(RECOVERY_READ_CHANNELS.size, 22);
  assert.equal(SMOKE_READ_CHANNELS.has('audio:peqList'), true);
  assert.equal(RECOVERY_READ_CHANNELS.has('audio:peqList'), true);
  assert.equal(SMOKE_READ_CHANNELS.has('audio:peqSave'), false);
  assert.equal(RECOVERY_READ_CHANNELS.has('audio:peqImportFile'), false);
  assert.equal(commandAvailability('audio:peqSave', {readOnly: true}).ok, false);
  assert.equal(commandAvailability('audio:peqImportFile', {readOnly: true}).ok, false);
  assert.equal(commandAvailability('audio:peqList', {readOnly: true}).ok, true);
  const listed = require('../installer/public-files.json');
  assert.equal(listed.files.length, 110);
  assert.equal(listed.files.some(item => item.path === 'src/main/peq-presets.js'), true);
  assert.equal(listed.files.some(item => item.path === 'src/main/peq-import.js'), true);

  const dir = await tempDir(t, 'still-pr5-ipc-');
  const handlers = createHandlers({
    library: {getStatus: () => ({}), list: () => ({tracks: []}), getTrack: async () => null},
    persistUIState: true, dataDir: dir, dialog: {showOpenDialog: async () => ({canceled: true, filePaths: []})},
    settings: {get: () => ({})}, getRuntimeState: () => ({})
  });
  t.after(() => handlers.closePlaybackContext());
  const list = await handlers['audio:peqList']({});
  assert.equal(Array.isArray(list.presets), true);
  const saved = await handlers['audio:peqSave']({action: 'save-preset', preset: validPreset()});
  assert.equal(saved.name, 'HD650');
  const restricted = createHandlers({
    library: {getStatus: () => ({readOnly: true}), list: () => ({tracks: []})},
    persistUIState: false, dataDir: dir, getRuntimeState: () => ({readOnly: true})
  });
  t.after(() => restricted.closePlaybackContext());
  await assert.rejects(async () => restricted['audio:peqSave']({action: 'save-preset', preset: validPreset()}));
  const failed = await invokeSafely(async () => {
    throw Object.assign(new Error('unverified'), {code: 'ERR_PCM_COMBINATION_UNVERIFIED',
      choices: [{id: 'bypass-once', label: '本次旁路去加重'}, {id: 'cancel', label: '取消播放'}]});
  }, {});
  assert.equal(failed.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
  assert.equal(failed.choices.length, 2);
});

function mockChild(capabilities) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kills = 0;
  child.state = {token: 0, epoch: 0, state: 'stopped', positionNs: 0, durationNs: -1, released: true, signalPath: null, pcmProcessing: null};
  child.send = payload => child.stdout.write(JSON.stringify(payload) + '\n');
  child.kill = () => {child.kills++; queueMicrotask(() => child.emit('exit', 0, null)); return true;};
  child.stdin = new Writable({write(buffer, _, done) {
    const [id, name, ...fields] = buffer.toString('utf8').trimEnd().split('\t');
    queueMicrotask(() => {
      const reply = (payload = {}) => child.send({id: Number(id), ok: true, ...payload});
      if (name === 'hello') return reply({protocol: 1, gstreamerVersion: '1.26.0', capabilities});
      if (name === 'outputs') return reply({outputs: [
        {id: 'default', name: 'System Default', mode: 'default', exclusive: false, device: null},
        {id: dx5, name: 'USB DAC', mode: 'wasapi-exclusive', exclusive: true, device: 'USB DAC'}
      ]});
      if (name === 'open') {
        const token = Number(fields[0]);
        const epoch = child.state.epoch + 1;
        const pcmArg = fields.find(field => field.startsWith('pcm='));
        const pcmParts = pcmArg ? Buffer.from(pcmArg.slice(4), 'base64').toString('utf8').split('|') : null;
        const hasPcm = Boolean(pcmParts);
        const deemphOn = Boolean(pcmParts && pcmParts[0] === '2' && pcmParts[4] !== 'none');
        const peqOn = Boolean(pcmParts && pcmParts[0] === '2' && pcmParts[5] !== '0');
        const loudnessMode = pcmParts ? (pcmParts[0] === '2' ? pcmParts[7] : pcmParts[4]) || 'off' : 'off';
        const vol = Number(fields[5]);
        Object.assign(child.state, {token, epoch, state: 'playing', positionNs: 0, durationNs: 1e9, released: false,
          signalPath: {mode: 'wasapi-exclusive', source: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
            output: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
            hardware: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'}, volume: Number.isFinite(vol) ? vol : 1},
          pcmProcessing: hasPcm ? {token, epoch, loudness: loudnessMode, sourceRate: 44100, outputRate: Number(pcmParts[3]) || 44100, sourceValidBits: 16,
            endpointValidBits: 16, sourceFrames: '1', processedFrames: '1', sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
            preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0', preGainSamplePeak: 0.2, outputSamplePeak: 0.2,
            rangeMatched: true, srcApplied: Number(pcmParts[3]) > 0 && Number(pcmParts[3]) !== 44100, gainApplied: true, endpointVerified: true,
            deemphasisApplied: deemphOn, peqApplied: peqOn, peakGuardActive: true} : null});
        return reply(child.state);
      }
      if (name === 'state') return reply(child.state);
      if (name === 'stop' || name === 'quit') {
        Object.assign(child.state, {state: 'stopped', released: true, signalPath: null, pcmProcessing: null});
        reply(child.state);
        if (name === 'quit') queueMicrotask(() => child.emit('exit', 0, null));
        return;
      }
      reply(child.state);
    });
    done();
  }});
  queueMicrotask(() => child.emit('spawn'));
  return child;
}

async function mockService(t, {track, analysis, capabilities, abxActive} = {}) {
  const dir = await tempDir(t, 'still-pr5-gst-');
  const audio = path.join(dir, 'pre.wav');
  await fsp.writeFile(audio, 'audio');
  const stat = await fsp.lstat(audio, {bigint: true});
  const witness = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const caps = capabilities ?? {signalPath: true, pcmProcessing: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1, abLoop: 1};
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => mockChild(caps), commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: () => ({path: audio, startNs: 0, stopNs: -1, witness}),
    analysis: analysis ?? {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
      analyze: async () => ({
        cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4,
        integratedLufs: -18, silent: false, checkpoints: [],
        measurement: {cacheDomain: FILTER_DOMAIN, profile: `${FILTER_DOMAIN}:44100`, scope: 'track'}
      })
    },
    abxActive
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput(dx5);
  return {service, dir, track: track ?? {id: 't1', path: audio, sampleRate: 44100, channels: 2,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}}};
}

test('confirmed-apply same-rate deemphasis extinguishes bit-perfect and blocks A-B', async t => {
  const {service, track} = await mockService(t);
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const state = await service.play({locations: [track]});
  assert.equal(state.deemphasisPolicy, 'confirmed-apply');
  assert.equal(state.deemphasisApplied, true);
  assert.equal(state.signalPath.bitPerfect, false);
  assert.equal(state.peakGuard.active, true);
  await assert.rejects(service.abLoop({action: 'mark-a', generation: state.generation, playbackOccurrence: state.playbackOccurrence, expectedLoopRevision: 0, aFrame: 100}),
    {code: 'ERR_AB_LOOP_UNSUPPORTED'});
});

test('detect-only and non-44.1 never apply deemphasis; DSD and ABX bypass', async t => {
  const detect = await mockService(t);
  const idle = await detect.service.play({locations: [detect.track]});
  assert.equal(idle.deemphasisApplied, false);
  assert.equal(idle.deemphasisIgnoredReason, 'detect-only');

  const rate = await mockService(t, {analysis: {
    probe: async () => ({source: {rate: 48000, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 48000, frames: 48000}}),
    analyze: async () => ({cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, measurement: {cacheDomain: FILTER_DOMAIN}})
  }});
  await rate.service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const other = await rate.service.play({locations: [{...rate.track, sampleRate: 48000}]});
  assert.equal(other.deemphasisApplied, false);
  assert.equal(other.deemphasisIgnoredReason, 'not-44100');

  const abx = await mockService(t, {abxActive: () => true});
  await abx.service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const bypassed = await abx.service.play({locations: [abx.track]});
  assert.equal(bypassed.deemphasisApplied, false);
  assert.equal(bypassed.deemphasisIgnoredReason, 'abx');
});

test('unverified SRC combination throws choices and same-rate-once does not persist', async t => {
  const {service, track} = await mockService(t);
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({rateRule: {deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 48000}});
  await assert.rejects(service.play({locations: [track]}), error => {
    assert.equal(error.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
    assert.equal(error.choices.some(item => item.id === 'bypass-once'), true);
    assert.equal(error.choices.some(item => item.id === 'same-rate-once'), true);
    assert.equal(error.choices.some(item => item.id === 'cancel'), true);
    return true;
  });
  const played = await service.play({locations: [track], filterPolicyOverride: 'same-rate-once'});
  assert.equal(played.deemphasisApplied, true);
  const outputs = await service.outputs();
  assert.equal(outputs.pcmPreferences.rateRules.some(rule => rule.targetRate === 48000), true);
});

test('STILL_DEEMPHASIS=0 and STILL_PEQ=0 independently disable product filters', async t => {
  const previousD = process.env.STILL_DEEMPHASIS, previousP = process.env.STILL_PEQ;
  t.after(() => {
    if (previousD === undefined) delete process.env.STILL_DEEMPHASIS; else process.env.STILL_DEEMPHASIS = previousD;
    if (previousP === undefined) delete process.env.STILL_PEQ; else process.env.STILL_PEQ = previousP;
  });
  process.env.STILL_DEEMPHASIS = '0';
  process.env.STILL_PEQ = '0';
  const {service, track} = await mockService(t);
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const store = service.peqStore;
  const preset = await store.savePreset(validPreset());
  await store.bindDevice({deviceId: dx5, profileName: 'HD650', presetId: preset.id, enabled: true});
  const state = await service.play({locations: [track]});
  assert.equal(state.deemphasisEnabled, false);
  assert.equal(state.deemphasisApplied, false);
  assert.equal(state.peqEnabled, false);
  assert.equal(state.peqActive, null);
  assert.notEqual(state.pcmPolicy?.hasFilter, true);
  const listed = await service.peqList();
  assert.equal(listed.enabled, false);
  assert.equal(listed.activeBinding, null);

  process.env.STILL_DEEMPHASIS = '0';
  delete process.env.STILL_PEQ;
  const peqOnly = await mockService(t);
  await peqOnly.service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const p2 = await peqOnly.service.peqStore.savePreset(validPreset());
  await peqOnly.service.peqStore.bindDevice({deviceId: dx5, profileName: 'HD650', presetId: p2.id, enabled: true});
  const peqOnlyState = await peqOnly.service.play({locations: [peqOnly.track]});
  assert.equal(peqOnlyState.deemphasisApplied, false);
  assert.equal(peqOnlyState.peqActive?.presetId, p2.id);
  assert.equal(peqOnlyState.pcmPolicy?.hasFilter, true);
  assert.equal(peqOnlyState.signalPath.bitPerfect, false);
});

test('bypass-once keeps active device PEQ, mid-track bind waits for next open, and lossy MP3 never de-emphasizes', async t => {
  const {service, track} = await mockService(t);
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({rateRule: {deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 48000}});
  const preset = await service.peqStore.savePreset(validPreset());
  await service.peqStore.bindDevice({deviceId: dx5, profileName: 'HD650', presetId: preset.id, enabled: true});
  const bypassed = await service.play({locations: [track], filterPolicyOverride: 'bypass-once'});
  assert.equal(bypassed.deemphasisApplied, false);
  assert.equal(bypassed.deemphasisIgnoredReason, 'bypass-once');
  assert.equal(bypassed.peqActive?.presetId, preset.id);
  assert.equal(bypassed.pcmPolicy?.hasFilter, true);
  assert.equal(bypassed.signalPath.bitPerfect, false);

  const mid = await mockService(t);
  const playingUnfiltered = await mid.service.play({locations: [mid.track]});
  assert.equal(playingUnfiltered.peqActive, null);
  const midPreset = await mid.service.peqStore.savePreset(validPreset());
  await mid.service.peqStore.bindDevice({deviceId: dx5, profileName: 'HD650', presetId: midPreset.id, enabled: true});
  const stillPlaying = await mid.service.getState();
  assert.equal(stillPlaying.peqActive, null);
  assert.equal(stillPlaying.peq?.presetId, midPreset.id);

  const lossy = await mockService(t, {track: {id: 'mp3', path: 'track.mp3', codec: 'MP3', sampleRate: 44100, channels: 2,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}}});
  await lossy.service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const lossyState = await lossy.service.play({locations: [lossy.track]});
  assert.equal(lossyState.deemphasisApplied, false);
  assert.equal(lossyState.deemphasisIgnoredReason, 'not-lossless');
});

test('one-shot filterPolicyOverride survives exclusive pause/resume and album measurement failure returns combination choices', async t => {
  const cpState = Buffer.alloc(16).toString('base64');
  const {service, track} = await mockService(t, {
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave'},
        range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
      analyze: async () => ({
        cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4,
        integratedLufs: -18, silent: false, checkpoints: [{frame: 0, stateBase64: cpState}],
        measurement: {cacheDomain: FILTER_DOMAIN, profile: `${FILTER_DOMAIN}:44100`, scope: 'track'}
      })
    }
  });
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({rateRule: {deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 48000}});

  const samePlayed = await service.play({locations: [track], filterPolicyOverride: 'same-rate-once'});
  assert.equal(samePlayed.deemphasisApplied, true);
  const samePaused = await service.pause();
  assert.equal(samePaused.state, 'paused');
  const sameResumed = await service.resume();
  assert.equal(sameResumed.state, 'playing');
  assert.equal(sameResumed.deemphasisApplied, true);

  const bypassPlayed = await service.play({locations: [track], filterPolicyOverride: 'bypass-once'});
  assert.equal(bypassPlayed.deemphasisApplied, false);
  assert.equal(bypassPlayed.deemphasisIgnoredReason, 'bypass-once');
  const bypassPaused = await service.pause();
  assert.equal(bypassPaused.state, 'paused');
  const bypassResumed = await service.resume();
  assert.equal(bypassResumed.state, 'playing');
  assert.equal(bypassResumed.deemphasisApplied, false);
  assert.equal(bypassResumed.deemphasisIgnoredReason, 'bypass-once');

  const dir = await tempDir(t, 'still-pr5-album-fail-');
  const audio = path.join(dir, 'pre.wav');
  await fsp.writeFile(audio, 'audio');
  const st = await fsp.lstat(audio, {bigint: true});
  const witness = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const albumTrack = {id: 'a1', path: audio, sampleRate: 44100, channels: 2,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}};
  const albumSvc = createGStreamerService({
    dataDir: dir, executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => mockChild({signalPath: true, pcmProcessing: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1, abLoop: 1}),
    commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: () => ({path: audio, startNs: 0, stopNs: -1, witness}),
    resolveAlbum: async () => ({members: [albumTrack], memberIndex: 0}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave'},
        range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
      analyzeAlbum: async () => null
    }
  });
  t.after(() => albumSvc.close());
  await albumSvc.initialize();
  await albumSvc.selectOutput(dx5);
  await albumSvc.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await albumSvc.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
  await assert.rejects(albumSvc.play({locations: [albumTrack]}), error => {
    assert.equal(error.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
    assert.equal(Array.isArray(error.choices) && error.choices.length >= 2, true);
    return true;
  });
});

test('PR5 Astra P1 regressions: legacy pcm.filters blocked, gapless skips confirmed next, mixed album per-track filters, probe/cap fail-closed, supportedRates choices', async t => {
  const dir = await tempDir(t, 'still-pr5-astra-p1-');
  const wavA = path.join(dir, 'a.wav'), wavB = path.join(dir, 'b.wav');
  await fsp.writeFile(wavA, 'audioA');
  await fsp.writeFile(wavB, 'audioB');
  const stA = await fsp.lstat(wavA, {bigint: true}), stB = await fsp.lstat(wavB, {bigint: true});
  const witA = `${stA.dev}:${stA.ino}:${stA.size}:${stA.mtimeNs}:${stA.ctimeNs}`;
  const witB = `${stB.dev}:${stB.ino}:${stB.size}:${stB.mtimeNs}:${stB.ctimeNs}`;
  const fullCaps = {signalPath: true, contiguousCue: true, gapless: true, pcmProcessing: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1, abLoop: 1};

  function makeTrackedChild({caps = fullCaps, outputs, opens}) {
    const child = mockChild(caps);
    const origWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = (buf, ...rest) => {
      const line = buf.toString('utf8').trimEnd();
      const [id, name, ...fields] = line.split('\t');
      if (name === 'open') opens.push(fields);
      if (name === 'outputs' && outputs) {
        queueMicrotask(() => child.send({id: Number(id), ok: true, outputs}));
        return true;
      }
      return origWrite(buf, ...rest);
    };
    return child;
  }

  // P1-2: legacy pcm.filters cannot bypass STILL_DEEMPHASIS=0 / STILL_PEQ=0 / detect-only
  const legacyDir = path.join(dir, 'legacy');
  await fsp.mkdir(legacyDir, {recursive: true});
  await fsp.writeFile(path.join(legacyDir, 'gstreamer-output.json'), JSON.stringify({version: 1, id: dx5, name: 'USB DAC', mode: 'wasapi-exclusive'}) + '\n');
  await fsp.writeFile(path.join(legacyDir, 'gstreamer-audio-preferences.json'), JSON.stringify({
    version: 1, precisionPolicy: 'preserve', deemphasisPolicy: 'detect-only',
    pcm: {version: 1, rateRules: [], loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1},
      filters: {deemphasis: FILTER_CURVE_ID, peq: {preampDb: -3, bands: [{type: 'PK', fc: 1000, gainDb: 3, q: 1}]}}}
  }) + '\n');
  const legacyOpens = [];
  const legacySvc = createGStreamerService({
    dataDir: legacyDir, executable: process.execPath, deemphasisEnabled: false, peqEnabled: false,
    spawnImpl: () => makeTrackedChild({opens: legacyOpens}), commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: () => ({path: wavA, startNs: 0, stopNs: -1, witness: witA}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave'}, range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
      analyze: async () => ({cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -18, silent: false, checkpoints: [], measurement: {cacheDomain: FILTER_DOMAIN, scope: 'track'}})
    }
  });
  t.after(() => legacySvc.close());
  await legacySvc.initialize();
  const legacyState = await legacySvc.play({locations: [{id: 'u1', path: wavA, sampleRate: 44100, channels: 2}]});
  assert.equal(legacyOpens.length, 1);
  assert.equal(legacyOpens[0].some(f => f.startsWith('pcm=')), false, 'legacy pcm.filters must never bypass switches/confirmation');
  assert.equal(legacyState.deemphasisApplied, false);
  assert.equal(legacyState.peqActive, null);

  // P1-3: gapless continuation (independent WAV & adjacent CUE) must not swallow confirmed-PRE next track
  const gapOpens = [];
  const gapSvc = createGStreamerService({
    dataDir: path.join(dir, 'gap'), executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => makeTrackedChild({opens: gapOpens}), commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: track => track.subsong > 0
      ? {path: wavA, startNs: (track.subsong - 1) * 1e9, stopNs: track.subsong * 1e9, witness: witA}
      : {path: track.path, startNs: 0, stopNs: -1, witness: track.path === wavA ? witA : witB},
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave'}, range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
      analyze: async () => ({cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -18, silent: false, checkpoints: [], measurement: {cacheDomain: FILTER_DOMAIN, scope: 'track'}})
    }
  });
  t.after(() => gapSvc.close());
  await gapSvc.initialize();
  await gapSvc.selectOutput(dx5);
  await gapSvc.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const plainFile = {id: 'b', path: wavB, subsong: 0, sampleRate: 44100, channels: 2};
  const preFile = {id: 'a', path: wavA, subsong: 0, sampleRate: 44100, channels: 2,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}};
  await gapSvc.play({locations: [plainFile, preFile]});
  assert.equal(gapOpens[0].some(f => f.startsWith('next=') || f.startsWith('files=')), false, 'WAV gapless must not pre-enqueue confirmed-PRE track');
  const plainCue = {id: 'cb', path: path.join(dir, 'sheet.cue'), subsong: 1, sampleRate: 44100, channels: 2};
  const preCue = {id: 'ca', path: path.join(dir, 'sheet.cue'), subsong: 2, sampleRate: 44100, channels: 2,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}};
  await gapSvc.play({locations: [plainCue, preCue]});
  assert.equal(gapOpens[1].some(f => f.startsWith('next=')), false, 'CUE gapless must not pre-enqueue confirmed-PRE track');

  // P1-4 + Astra e11 P1-1 + P2: mixed-PRE album passes per-member filtersList from BOTH Track A and Track B,
  // computes unified album gain, and returns ERR_PCM_COMBINATION_UNVERIFIED on error or too-short/below-gate (null LUFS)
  let observedAlbumDsp = null;
  let albumMode = 'throw';
  const mixedSvc = createGStreamerService({
    dataDir: path.join(dir, 'mixed'), executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => makeTrackedChild({opens: []}), commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: track => ({path: track.path, startNs: 0, stopNs: -1, witness: track.path === wavA ? witA : witB}),
    resolveAlbum: async track => ({members: [preFile, plainFile], memberIndex: track.id === preFile.id ? 0 : 1}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave'}, range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
      analyzeAlbum: async (_segs, opts) => {
        observedAlbumDsp = opts.dsp;
        if (albumMode === 'throw') throw new Error('album scan failed');
        if (albumMode === 'too-short') {
          return {
            cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4,
            integratedLufs: null, silent: false, tracks: [{checkpoints: [], truePeak: 0.4}, {checkpoints: [], truePeak: 0.4}],
            measurement: {cacheDomain: FILTER_DOMAIN, scope: 'album'}
          };
        }
        return {
          cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4,
          integratedLufs: -15, silent: false,
          tracks: [{checkpoints: [], truePeak: 0.4, effectiveTruePeak: 0.4}, {checkpoints: [], truePeak: 0.4, effectiveTruePeak: 0.4}],
          measurement: {cacheDomain: FILTER_DOMAIN, scope: 'album'}
        };
      }
    }
  });
  t.after(() => mixedSvc.close());
  await mixedSvc.initialize();
  await mixedSvc.selectOutput(dx5);
  await mixedSvc.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await mixedSvc.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
  await assert.rejects(mixedSvc.play({locations: [preFile]}), error => {
    assert.equal(error.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
    assert.equal(Array.isArray(error.choices) && error.choices.length >= 2, true);
    return true;
  });
  albumMode = 'too-short';
  await assert.rejects(mixedSvc.play({locations: [preFile]}), error => {
    assert.equal(error.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
    assert.equal(Array.isArray(error.choices) && error.choices.length >= 2, true);
    return true;
  });
  albumMode = 'ok';
  const playedA = await mixedSvc.play({locations: [preFile, plainFile], startIndex: 0});
  assert.equal(observedAlbumDsp.filters, undefined, 'mixed album must pass per-track filtersList, not shared filters');
  assert.equal(Array.isArray(observedAlbumDsp.filtersList) && observedAlbumDsp.filtersList.length === 2, true);
  assert.equal(observedAlbumDsp.filtersList[0]?.deemphasis, FILTER_CURVE_ID);
  assert.equal(observedAlbumDsp.filtersList[1], null);
  observedAlbumDsp = null;
  const playedB = await mixedSvc.play({locations: [preFile, plainFile], startIndex: 1});
  assert.equal(Array.isArray(observedAlbumDsp?.filtersList) && observedAlbumDsp.filtersList.length === 2, true,
    'starting mixed album from unconfirmed track B must still scan sibling A with deemphasis');
  assert.equal(observedAlbumDsp.filtersList[0]?.deemphasis, FILTER_CURVE_ID);
  assert.equal(observedAlbumDsp.filtersList[1], null);
  assert.ok(Math.abs(playedA.pcmPolicy.loudness.gainDb - playedB.pcmPolicy.loudness.gainDb) < 1e-6,
    `mixed album gain mismatch A=${playedA.pcmPolicy.loudness.gainDb} vs B=${playedB.pcmPolicy.loudness.gainDb}`);
  // Opus 5.5 P2: selectPlaybackContext accepts one-shot filterPolicyOverride
  const ctx = mixedSvc.playbackContext();
  const selectedBypass = await mixedSvc.selectPlaybackContext({
    selectionToken: ctx.selectionToken, index: 0, filterPolicyOverride: 'bypass-once'
  });
  assert.equal(selectedBypass.deemphasisApplied, false);
  assert.equal(selectedBypass.deemphasisIgnoredReason, 'bypass-once');

  // P1-5: probe() throwing ERR_HIFI_DECODE and old helper lacking filter caps must fail closed (no silent bypass)
  const probeFailOpens = [];
  const probeFailSvc = createGStreamerService({
    dataDir: path.join(dir, 'probefail'), executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => makeTrackedChild({opens: probeFailOpens}), commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: () => ({path: wavA, startNs: 0, stopNs: -1, witness: witA}),
    analysis: {probe: async () => { throw Object.assign(new Error('decode failed'), {code: 'ERR_HIFI_DECODE'}); }}
  });
  t.after(() => probeFailSvc.close());
  await probeFailSvc.initialize();
  await probeFailSvc.selectOutput(dx5);
  await probeFailSvc.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await assert.rejects(probeFailSvc.play({locations: [preFile]}), {code: 'PCM_PEAK_EVIDENCE_REQUIRED'});
  assert.equal(probeFailOpens.length, 0);

  const oldCapOpens = [];
  const oldCapSvc = createGStreamerService({
    dataDir: path.join(dir, 'oldcap'), executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => makeTrackedChild({caps: {signalPath: true, pcmProcessing: 1, pcmFilterPlan: 0, filteredScan: 0, peakGuard: 0}, opens: oldCapOpens}),
    commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: () => ({path: wavA, startNs: 0, stopNs: -1, witness: witA}),
    analysis: {probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave'}, range: {startFrame: 0, endFrame: 44100, frames: 44100}})}
  });
  t.after(() => oldCapSvc.close());
  await oldCapSvc.initialize();
  await oldCapSvc.selectOutput(dx5);
  await oldCapSvc.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await assert.rejects(oldCapSvc.play({locations: [preFile]}), {code: 'PCM_PEAK_EVIDENCE_REQUIRED'});
  assert.equal(oldCapOpens.length, 0);

  // P1-6 + Astra e11 P1-2: DAC supporting only [48000] rejects unsupported 88.2k/96k (even with bypass-once),
  // and on supported fixed 48k offers bypass-once (which succeeds) while omitting 44.1k same-rate-once
  const dac48Opens = [];
  const dac48Svc = createGStreamerService({
    dataDir: path.join(dir, 'dac48'), executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => makeTrackedChild({
      opens: dac48Opens,
      outputs: [
        {id: 'default', name: 'System Default', mode: 'default', exclusive: false, device: null},
        {id: dx5, name: '48k DAC', mode: 'wasapi-exclusive', exclusive: true, device: '48k DAC', supportedRates: [48000]}
      ]
    }),
    commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: () => ({path: wavA, startNs: 0, stopNs: -1, witness: witA}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave'}, range: {startFrame: 0, endFrame: 44100, frames: 44100}})
    }
  });
  t.after(() => dac48Svc.close());
  await dac48Svc.initialize();
  await dac48Svc.selectOutput(dx5);
  await dac48Svc.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await dac48Svc.setAudioPreferences({rateRule: {deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 88200}});
  await assert.rejects(dac48Svc.play({locations: [preFile]}), {code: 'PCM_TARGET_RATE_UNSUPPORTED'});
  await assert.rejects(dac48Svc.play({locations: [preFile], filterPolicyOverride: 'bypass-once'}), {code: 'PCM_TARGET_RATE_UNSUPPORTED'});
  await dac48Svc.setAudioPreferences({rateRule: {deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 96000}});
  await assert.rejects(dac48Svc.play({locations: [preFile]}), {code: 'PCM_TARGET_RATE_UNSUPPORTED'});
  assert.equal(dac48Opens.length, 0, '48k-only DAC must never open unsupported 88.2k or 96k');
  await dac48Svc.setAudioPreferences({rateRule: {deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 48000}});
  await assert.rejects(dac48Svc.play({locations: [preFile]}), error => {
    assert.equal(error.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
    assert.equal(error.choices.some(c => c.id === 'same-rate-once'), false, '48k-only DAC must not offer 44.1 same-rate-once');
    assert.equal(error.choices.some(c => c.id === 'bypass-once'), true);
    return true;
  });
  const bypassed48 = await dac48Svc.play({locations: [preFile], filterPolicyOverride: 'bypass-once'});
  assert.equal(bypassed48.deemphasisApplied, false);
  assert.equal(bypassed48.deemphasisIgnoredReason, 'bypass-once');
  assert.equal(dac48Opens.length, 1);
});

function makeStereoWav(rate, frames, fn) {
  const bpf = 4;
  const buf = Buffer.alloc(44 + bpf * frames);
  buf.write('RIFF', 0); buf.writeUInt32LE(buf.length - 8, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * bpf, 28); buf.writeUInt16LE(bpf, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(bpf * frames, 40);
  for (let f = 0; f < frames; f++) for (let ch = 0; ch < 2; ch++) {
    const sample = Math.max(-1, Math.min(1, fn(f, ch)));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), 44 + f * bpf + ch * 2);
  }
  return buf;
}

async function runNativeCapture(executable, env, capturePath, openFields) {
  const child = spawn(executable, ['--test-exclusive-audio-capture', capturePath], {env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
  const closed = new Promise(resolve => child.once('close', resolve));
  const events = [], responses = new Map();
  const rl = readline.createInterface({input: child.stdout});
  rl.on('line', line => { try { const parsed = JSON.parse(line); if (parsed.event) events.push(parsed); else responses.set(parsed.id, parsed); } catch {} });
  let seq = 0;
  async function waitFor(predicate, timeoutMs = 12000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { const found = predicate(); if (found) return found; await new Promise(r => setTimeout(r, 10)); }
    throw new Error('Native helper timed out');
  }
  async function cmd(...args) { const id = ++seq; child.stdin.write([id, ...args].join('\t') + '\n'); return waitFor(() => responses.get(id)); }
  try {
    assert.equal((await cmd('hello')).ok, true);
    const opened = await cmd('open', ...openFields);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    await waitFor(() => events.find(e => e.event === 'end' && e.token === openFields[0]));
    await cmd('quit');
    return {opened, bytes: fs.readFileSync(capturePath)};
  } finally {
    rl.close(); child.stdin.end();
    const exited = await Promise.race([closed.then(() => true), new Promise(r => setTimeout(() => r(false), 2000))]);
    if (!exited) { child.kill(); await closed; }
  }
}

test('native 44.1 same-rate and 44.1 to 96 kHz apply deemphasis before SRC', async t => {
  const helper = path.join(root, 'native/gstreamer/bin/win32-x64/still-gstreamer.exe');
  if (process.platform !== 'win32' || !fs.existsSync(helper) || !process.env.STILL_GSTREAMER_ROOT) {
    t.skip('Windows native helper and STILL_GSTREAMER_ROOT required');
    return;
  }
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'still-pr5-native-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {runtimeEnvironment} = gstreamerRuntime({appRoot: root, dataDir: dir});
  const env = {...process.env, ...runtimeEnvironment};
  const wavPath = path.join(dir, 'pre.wav');
  // 10 kHz tone: CD 50/15us de-emphasis theoretical attenuation at 10 kHz is -7.60 dB
  fs.writeFileSync(wavPath, makeStereoWav(44100, 44100, (f, ch) => 0.4 * Math.sin(2 * Math.PI * (ch ? 10000 : 10000) * f / 44100)));
  const st = fs.statSync(wavPath, {bigint: true});
  const witness = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  const uri = pathToFileURL(wavPath).href;
  const segment = {path: wavPath, uri, witness, startNs: 0, stopNs: -1};
  const analysis = createHifiAnalysis({executable: helper, runtimeEnvironment});
  const filters = {deemphasis: FILTER_CURVE_ID};
  const scanned = await analysis.analyze(segment, {dsp: {filters: {deemphasis: FILTER_CURVE_ID, peqSpec: '0'}, checkpointStrideFrames: 44100}});
  assert.equal(scanned.cacheDomain, FILTER_DOMAIN);
  const same = resolvePcmPolicy({
    preferences: {version: 1, rateRules: [], loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}},
    deviceId: dx5, sourceRate: 44100, channels: 2, filters, measurement: scanned
  });
  assert.equal(same.hasAppliedProcessing, true);
  const enc = s => Buffer.from(s, 'utf8').toString('base64');
  const inspectF64 = bytes => {
    assert.equal(bytes.length % 16, 0);
    const frames = bytes.length / 16;
    let peak = 0, steadySq = 0, steadyN = 0;
    const start = Math.floor(frames * 0.2), end = Math.floor(frames * 0.8);
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < 2; c++) {
        const v = bytes.readDoubleLE((f * 2 + c) * 8);
        assert.equal(Number.isFinite(v), true);
        if (Math.abs(v) > peak) peak = Math.abs(v);
        if (f >= start && f < end) { steadySq += v * v; steadyN++; }
      }
    }
    return {frames, peak, rms: Math.sqrt(steadySq / steadyN)};
  };
  const sameRun = await runNativeCapture(helper, env, path.join(dir, 'same.f64le'), [
    1, enc(uri), 0, -1, enc(dx5), 1, enc(witness), 'pcm=' + enc(encodePcmPlan(same))
  ]);
  assert.equal(sameRun.opened.pcmProcessing.deemphasisApplied, true);
  assert.equal(sameRun.opened.pcmProcessing.srcApplied, false);
  const sameStats = inspectF64(sameRun.bytes);
  assert.equal(sameStats.frames, 44100);
  assert.ok(sameStats.peak <= 10 ** (-1 / 20) + 1e-6);
  const inputRms = 0.4 / Math.SQRT2;
  const sameGainDb = 20 * Math.log10(sameStats.rms / inputRms);
  assert.ok(sameGainDb > -8.0 && sameGainDb < -7.2, `expected ~-7.60 dB 10 kHz attenuation at 44.1k, got ${sameGainDb.toFixed(2)} dB`);

  const scanned96 = await analysis.analyze(segment, {dsp: {targetRate: 96000, filters: {deemphasis: FILTER_CURVE_ID, peqSpec: '0'}, checkpointStrideFrames: 0}});
  const up = resolvePcmPolicy({
    preferences: {version: 1, rateRules: [{deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 96000}],
      loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}},
    deviceId: dx5, sourceRate: 44100, channels: 2, filters, measurement: scanned96
  });
  assert.equal(up.rate.quality, 10);
  const upRun = await runNativeCapture(helper, env, path.join(dir, 'up.f64le'), [
    2, enc(uri), 0, -1, enc(dx5), 1, enc(witness), 'pcm=' + enc(encodePcmPlan(up))
  ]);
  assert.equal(upRun.opened.pcmProcessing.deemphasisApplied, true);
  assert.equal(upRun.opened.pcmProcessing.srcApplied, true);
  assert.equal(upRun.opened.pcmProcessing.outputRate, 96000);
  const upStats = inspectF64(upRun.bytes);
  assert.ok(Math.abs(upStats.frames - 96000) <= 4, `expected ~96000 resampled frames, got ${upStats.frames}`);
  assert.ok(upStats.peak <= 10 ** (-1 / 20) + 1e-6);
  const upGainDb = 20 * Math.log10(upStats.rms / inputRms);
  assert.ok(upGainDb > -8.0 && upGainDb < -7.2, `expected ~-7.60 dB 10 kHz attenuation at 96k, got ${upGainDb.toFixed(2)} dB`);
  assert.ok(Math.abs(upGainDb - sameGainDb) < 0.2, `44.1k vs 96k de-emphasis gain mismatch: ${sameGainDb.toFixed(3)} vs ${upGainDb.toFixed(3)}`);
});

function albumScanResult({peakA, peakB, integratedLufs = -24}) {
  const albumPeak = Math.max(peakA, peakB);
  const row = (peak, key) => ({
    key, effectiveTruePeak: peak, truePeak: peak, samplePeak: peak, boundaryPeakBound: peak,
    truePeakDbtp: peak > 0 ? 20 * Math.log10(peak) : -180, integratedLufs, silent: peak === 0,
    cacheDomain: FILTER_DOMAIN, measurement: {scope: 'album', cacheDomain: FILTER_DOMAIN, profile: `${FILTER_DOMAIN}:44100`}
  });
  return {
    key: 'a'.repeat(64), cacheDomain: FILTER_DOMAIN, integratedLufs, silent: albumPeak === 0,
    effectiveTruePeak: albumPeak, truePeak: albumPeak, samplePeak: albumPeak, boundaryPeakBound: albumPeak,
    measurement: {scope: 'album', cacheDomain: FILTER_DOMAIN, profiles: [`${FILTER_DOMAIN}:44100`, `${FILTER_DOMAIN}:44100`]},
    tracks: [row(peakA, 'b'.repeat(64)), row(peakB, 'c'.repeat(64))]
  };
}

async function mixedAlbumFixture(t, {peakA, peakB}) {
  const dir = await tempDir(t, 'still-pr5-album-');
  const fileA = path.join(dir, 'a.wav'), fileB = path.join(dir, 'b.wav');
  await fsp.writeFile(fileA, 'audio-a');
  await fsp.writeFile(fileB, 'audio-b');
  const witnessOf = async file => {
    const stat = await fsp.lstat(file, {bigint: true});
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  };
  const tracks = [
    {id: 'A', path: fileA, sampleRate: 44100, channels: 2, editionKey: 'ed-mix', album: 'Mix',
      preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}},
    {id: 'B', path: fileB, sampleRate: 44100, channels: 2, editionKey: 'ed-mix', album: 'Mix',
      preEmphasis: {status: 'detected', override: null, overrideStale: false}}
  ];
  const segments = new Map([
    ['A', {path: fileA, startNs: 0, stopNs: -1, witness: await witnessOf(fileA)}],
    ['B', {path: fileB, startNs: 0, stopNs: -1, witness: await witnessOf(fileB)}]
  ]);
  const scanned = albumScanResult({peakA, peakB});
  const analysis = {
    probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
    analyze: async () => scanned.tracks[0],
    analyzeAlbum: async () => scanned
  };
  const caps = {signalPath: true, pcmProcessing: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1, abLoop: 1};
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => mockChild(caps), commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: track => segments.get(track.id),
    resolveAlbum: async track => ({members: tracks, memberIndex: tracks.findIndex(item => item.id === track.id)}),
    analysis
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput(dx5);
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
  return {service, tracks};
}

test('mixed PRE album peakGuard uses album peak so A/B gains stay aligned', async t => {
  for (const peaks of [{peakA: 0.98, peakB: 0.20}, {peakA: 0.20, peakB: 0.98}]) {
    const {service, tracks} = await mixedAlbumFixture(t, peaks);
    const playedA = await service.play({locations: [tracks[0], tracks[1]], startIndex: 0});
    const playedB = await service.play({locations: [tracks[0], tracks[1]], startIndex: 1});
    assert.equal(playedA.pcmPolicy.loudness.peakProtection, 'gain-limited');
    assert.equal(playedB.pcmPolicy.loudness.peakProtection, 'gain-limited');
    assert.ok(Math.abs(playedA.pcmPolicy.loudness.gainDb - playedB.pcmPolicy.loudness.gainDb) < 1e-6);
    assert.ok(Math.abs(playedA.pcmPolicy.loudness.gainDb - (-1.611)) < 0.01);
    await service.stop();
  }
});

test('filteredCache skips non-silent empty loudness and rescans', async t => {
  const dir = await tempDir(t, 'still-pr5-cache-');
  const fileA = path.join(dir, 'a.wav'), fileB = path.join(dir, 'b.wav');
  await fsp.writeFile(fileA, 'audio-a');
  await fsp.writeFile(fileB, 'audio-b');
  const segmentOf = async file => {
    const stat = await fsp.lstat(file, {bigint: true});
    return {path: file, startNs: 0, stopNs: -1, witness: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`};
  };
  let scanCount = 0;
  const analysis = createHifiAnalysis({
    executable: process.execPath,
    scan: async () => {
      scanCount++;
      if (scanCount === 1) {
        return {cacheDomain: FILTER_DOMAIN, integratedLufs: null, silent: false,
          effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4,
          measurement: {scope: 'album', cacheDomain: FILTER_DOMAIN}};
      }
      return {cacheDomain: FILTER_DOMAIN, integratedLufs: -18, silent: false,
        effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4,
        measurement: {scope: 'album', cacheDomain: FILTER_DOMAIN}};
    }
  });
  const segments = [await segmentOf(fileA), await segmentOf(fileB)];
  const dsp = {filtersList: [{deemphasis: FILTER_CURVE_ID, peqSpec: '0'}, null], targetRates: [null, null], checkpointStrideFrames: 0};
  const first = await analysis.analyzeAlbum(segments, {dsp});
  const second = await analysis.analyzeAlbum(segments, {dsp});
  assert.equal(scanCount, 2);
  assert.equal(first.integratedLufs, null);
  assert.equal(second.integratedLufs, -18);
});

test('selectionToken combination error returns latest generation and stale token stays rejected', async t => {
  const dir = await tempDir(t, 'still-pr5-token-');
  const fileA = path.join(dir, 'a.wav'), fileB = path.join(dir, 'b.wav');
  await fsp.writeFile(fileA, 'audio-a');
  await fsp.writeFile(fileB, 'audio-b');
  const witnessOf = async file => {
    const stat = await fsp.lstat(file, {bigint: true});
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  };
  const tracks = [
    {id: 'A', path: fileA, subsong: 0, valid: true, supported: true, sampleRate: 44100, channels: 2,
      preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}},
    {id: 'B', path: fileB, subsong: 0, valid: true, supported: true, sampleRate: 44100, channels: 2,
      preEmphasis: {status: 'none', override: null, overrideStale: false}}
  ];
  const segments = new Map([
    ['A', {path: fileA, startNs: 0, stopNs: -1, witness: await witnessOf(fileA)}],
    ['B', {path: fileB, startNs: 0, stopNs: -1, witness: await witnessOf(fileB)}]
  ]);
  const caps = {signalPath: true, pcmProcessing: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1};
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, persistOutputSelection: true,
    spawnImpl: () => mockChild(caps), commandTimeoutMs: 800, exitTimeoutMs: 200,
    resolveLocation: track => segments.get(track.id),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 44100, frames: 44100}}),
      analyze: async () => ({
        cacheDomain: FILTER_DOMAIN, effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4,
        integratedLufs: -18, silent: false, checkpoints: [],
        measurement: {cacheDomain: FILTER_DOMAIN, profile: `${FILTER_DOMAIN}:44100`, scope: 'track'}
      })
    }
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput(dx5);
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({rateRule: {deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 48000}});
  const coordinator = createPlaybackCoordinator({engines: {local: service}});
  const library = {
    list: () => ({tracks, playlists: [], folders: [], roots: [], revision: 1, status: {}}),
    getTrack: async id => tracks.find(item => item.id === id) || null,
    getStatus: () => ({readOnly: false, recovered: false}),
    getSnapshotState: () => ({revision: 1})
  };
  const handlers = createHandlers({
    library, localEngine: service, coordinator, persistUIState: true, dataDir: dir,
    getPlayerTracks: () => tracks, getLibraryTracks: () => tracks,
    settings: {get: () => ({})}, getRuntimeState: () => ({})
  });
  t.after(() => handlers.closePlaybackContext());

  const started = await handlers['player:play']({source: 'local', trackId: 'B', trackIds: ['A', 'B'], startIndex: 1});
  assert.equal(started.generation, 1);
  const context = await handlers['player:context']({source: 'local'});
  assert.equal(typeof context.selectionToken, 'string');
  const failed = await invokeSafely(() => handlers['player:play']({
    source: 'local', selectionToken: context.selectionToken, itemIndex: 0, generation: 1
  }), {});
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
  assert.equal(failed.generation, 2);

  const bypassed = await handlers['player:play']({
    source: 'local', selectionToken: context.selectionToken, itemIndex: 0, generation: 2, filterPolicyOverride: 'bypass-once'
  });
  assert.equal(bypassed.currentTrack?.id || bypassed.currentTrackId, 'A');

  const back = await handlers['player:play']({source: 'local', trackId: 'B', trackIds: ['A', 'B'], startIndex: 1});
  const context2 = await handlers['player:context']({source: 'local'});
  const failed2 = await invokeSafely(() => handlers['player:play']({
    source: 'local', selectionToken: context2.selectionToken, itemIndex: 0, generation: back.generation
  }), {});
  assert.equal(failed2.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
  const sameRate = await handlers['player:play']({
    source: 'local', selectionToken: context2.selectionToken, itemIndex: 0,
    generation: failed2.generation, filterPolicyOverride: 'same-rate-once'
  });
  assert.equal(sameRate.currentTrack?.id || sameRate.currentTrackId, 'A');

  const staleToken = context2.selectionToken;
  await handlers['player:play']({source: 'local', trackId: 'B', trackIds: ['A', 'B'], startIndex: 1});
  const latest = coordinator.currentGeneration();
  const stale = await invokeSafely(() => handlers['player:play']({
    source: 'local', selectionToken: staleToken, itemIndex: 0, generation: latest
  }), {});
  assert.equal(stale.code, 'STILL_CONTEXT_CHANGED');
});

test('preload returns a clone-safe combination error across contextBridge', async t => {
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('../src/main/preload.js');
  const previousElectron = require.cache[electronPath];
  const previousPreload = require.cache[preloadPath];
  t.after(() => {
    if (previousElectron) require.cache[electronPath] = previousElectron;
    else delete require.cache[electronPath];
    if (previousPreload) require.cache[preloadPath] = previousPreload;
    else delete require.cache[preloadPath];
  });
  let exposed = null;
  const combination = {
    ok: false,
    code: 'ERR_PCM_COMBINATION_UNVERIFIED',
    error: '当前去加重与采样率或专辑响度组合尚未通过验证。',
    choices: [
      {id: 'bypass-once', label: '本次旁路去加重', detail: '保留当前采样率与响度设置，仅这一次不启用去加重。'},
      {id: 'same-rate-once', label: '本次改用同率输出', detail: '仅这一次按源采样率播放并启用已验证去加重，不改写已保存设置。'},
      {id: 'cancel', label: '取消播放'}
    ],
    generation: 2
  };
  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: {
      contextBridge: {exposeInMainWorld(name, api) { exposed = {name, api}; }},
      ipcRenderer: {
        invoke: async (channel) => channel === 'player:play' ? combination : {
          ok: false, code: 'ERR_PEQ_INVALID', error: 'PEQ 预设格式无效。'
        }
      },
      webUtils: {}
    }
  };
  delete require.cache[preloadPath];
  require(preloadPath);
  assert.equal(exposed?.name, 'still');
  const resolved = await exposed.api.invoke('player:play', {source: 'local'});
  const cloned = structuredClone(resolved);
  assert.equal(cloned.ok, false);
  assert.equal(cloned.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
  assert.equal(cloned.error, combination.error);
  assert.deepEqual(cloned.choices, combination.choices);
  assert.equal(cloned.generation, 2);
  await assert.rejects(exposed.api.invoke('audio:peqSave', {action: 'save-preset'}), error => {
    assert.equal(error.code, 'ERR_PEQ_INVALID');
    return true;
  });
});
