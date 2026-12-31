'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const {createGStreamerService} = require('../src/main/gstreamer');
const {createHandlers, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const {VERSION, digest} = require('../src/main/hifi-analysis');
const {pcmMeasurementProfile, hasCrossBoundaryPeakEvidence} = require('../src/main/hifi-pcm-policy');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {createTrustedLoudnessCache} = require('../src/main/trusted-loudness-cache');

const NS = 1e9;
const defaultOutput = {id: 'default', name: 'System Default', mode: 'default', exclusive: false, device: null};
const dac = {id: 'wasapi:{0.0.0.00000000}.{g4-dac}', name: 'USB DAC', mode: 'wasapi-exclusive', exclusive: true, device: 'USB DAC'};
const baseCaps = {signalPath: true, contiguousCue: true, gapless: true, precisionPolicy: 1, pcmProcessing: 1, dspGapless: 1, hifiAnalysis: 1};

function ownedChild({capabilities = baseCaps, deviceRows = [defaultOutput, dac], onCommand} = {}) {
  const commands = [], children = [];
  function spawnImpl() {
    const child = new EventEmitter();
    child.pid = 9000 + children.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.state = {token: 0, epoch: 0, state: 'stopped', positionNs: 0, durationNs: -1, released: true, signalPath: null, pcmProcessing: null};
    child.continuation = [];
    child.kills = 0;
    child.send = payload => child.stdout.write(JSON.stringify(payload) + '\n');
    child.exit = () => child.emit('exit', 0, null);
    child.kill = () => {child.kills++; queueMicrotask(child.exit); return true;};
    child.transition = (pcmProcessing) => {
      assert.ok(child.continuation.length, 'expected an armed continuation');
      const [token, positionNs, stopNs] = child.continuation.shift();
      const previousToken = child.state.token, epoch = child.state.epoch + 1;
      const decodedProcessing = pcmProcessing !== undefined ? (typeof pcmProcessing === 'function' ? pcmProcessing(token, epoch) : pcmProcessing) : undefined;
      child.openStopNs = stopNs >= 0 ? stopNs : child.state.durationNs;
      Object.assign(child.state, {token, positionNs, epoch, ...(decodedProcessing !== undefined ? {pcmProcessing: decodedProcessing} : {})});
      child.send({event: 'transition', previousToken, token, epoch, positionNs, durationNs: child.state.durationNs,
        ...(decodedProcessing !== undefined ? {pcmProcessing: decodedProcessing} : {})});
    };
    child.stdin = new Writable({write(buffer, _, done) {
      const [id, name, ...fields] = buffer.toString('utf8').trimEnd().split('\t');
      const row = {id: Number(id), name, args: fields};
      commands.push(row);
      queueMicrotask(() => {
        const reply = (payload = {}) => child.send({id: row.id, ok: true, ...payload});
        const fail = (code, released = true, details = {}) => child.send({id: row.id, ok: false, code, message: code, released, ...details});
        const normal = (patch = {}) => {
          if (name === 'hello') return reply({protocol: 1, gstreamerVersion: '1.26.0', capabilities});
          if (name === 'outputs') return reply({outputs: deviceRows});
          if (name === 'open') {
            const [token, , start, stop] = fields;
            child.openStopNs = Number(stop) >= 0 ? Number(stop) : 100 * NS;
            const plan = fields[7] && !/^(?:pcm|dsd|paused|precision)=/u.test(fields[7]) ? fields[7].split(',') : [];
            child.continuation = plan.map(item => item.split(':').map(Number));
            const pcm = {format: 'F64LE', sampleRate: 44100, channels: 2, bitsPerSample: 64, containerBits: 64, layout: 'interleaved'};
            Object.assign(child.state, {
              token: Number(token), epoch: child.state.epoch + 1,
              state: fields.includes('paused=1') ? 'paused' : 'playing',
              positionNs: Number(start), durationNs: 100 * NS, released: false,
              signalPath: {mode: Buffer.from(fields[4], 'base64').toString('utf8') === 'default' ? 'default' : 'wasapi-exclusive',
                source: pcm, output: pcm, hardware: pcm, volume: Number(fields[5])}
            });
          } else if (name === 'clear-next') {
            child.continuation = [];
          } else if (name === 'stop' || name === 'quit') {
            Object.assign(child.state, {epoch: child.state.epoch + 1, state: 'stopped', released: true, signalPath: null, pcmProcessing: null});
            child.continuation = [];
          }
          reply({...child.state, ...patch});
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

function makeCueSeg(audioFile, witness, startNs, stopNs, startSample, stopSample, sampleRate = 48000) {
  const seg = {path: audioFile, startNs, stopNs, witness};
  Object.defineProperty(seg, 'sampleRange', {
    value: Object.freeze({startSample, stopSample, sampleRate}),
    enumerable: false
  });
  return seg;
}

function makeScanRow({uri, witness, startNs, stopNs, sourceRate = 48000, targetRate = null, totalFrames = 48000 * 60, integratedLufs = -20, truePeakDbtp = -3}) {
  const streamRate = targetRate ?? sourceRate;
  const startFrame = Number((BigInt(startNs) * BigInt(sourceRate) + 500_000_000n) / 1_000_000_000n);
  const endFrame = stopNs === -1 ? totalFrames : Number((BigInt(stopNs) * BigInt(sourceRate) + 500_000_000n) / 1_000_000_000n);
  const frames = endFrame - startFrame;
  const outputFrames = streamRate === sourceRate ? frames : Math.round(frames * streamRate / sourceRate);
  const profile = pcmMeasurementProfile(streamRate);
  const range = {requestedStartNs: startNs, requestedStopNs: stopNs, startFrame, endFrame, frames};
  const source = {rate: sourceRate, channels: 2, layout: ['FL', 'FR'], container: 'flac', sampleType: 'integer', validBits: 24, totalFrames};
  const measurement = {version: VERSION, scope: 'track', profile, rate: streamRate, frames: outputFrames, resampled: streamRate !== sourceRate, gstreamer: '1.26.0', truePeakOversample: 8};
  const pcmHash = digest([uri, witness, range, streamRate]);
  const key = digest([uri, witness, null, source, range, measurement, pcmHash]);
  return {
    identity: digest([uri, witness]), fileWitness: witness, key, source, range, measurement,
    pcmSha256: pcmHash, frames: outputFrames, measuredPcmSha256: pcmHash,
    integratedLufs, loudnessStatus: 'measured', truePeakDbtp, algorithmVersion: VERSION,
    drScore: 6, drAlgorithmVersion: 'still-dr-3s-p95-p10-v1', drStandard: 'still-app-custom',
    plr: truePeakDbtp - integratedLufs
  };
}

function makeAlbumRow(trackRows, integratedLufs = -20, truePeakDbtp = -3, continuousPeakEvidence = undefined) {
  const profiles = trackRows.map(row => row.measurement.profile);
  const sameRate = profiles.every(profile => profile === profiles[0]);
  return {
    key: digest([VERSION, trackRows.map(row => row.key)]),
    tracks: trackRows,
    measurement: {version: VERSION, scope: 'album', profiles, rate: sameRate ? trackRows[0].measurement.rate : null, profile: sameRate ? profiles[0] : null},
    integratedLufs, loudnessStatus: 'measured', truePeakDbtp, algorithmVersion: VERSION,
    drScore: null, drAlgorithmVersion: 'still-dr-3s-p95-p10-v1', drStandard: 'still-app-custom',
    plr: truePeakDbtp - integratedLufs,
    ...(continuousPeakEvidence !== undefined ? {continuousPeakEvidence} : {})
  };
}

async function setupEnv(t, {native = ownedChild(), sourceRate = 48000, editionKeys = ['ed1_same', 'ed1_same'],
  fileNames, contiguous = true, sampleRate = 48000, use441Rounding = false, integratedLufs = -20, truePeakDbtp = -3,
  continuousPeakEvidence, useRealStore = false, serviceOptions = {}} = {}) {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-pr3-g4-'));
  const cueFile = path.join(dataDir, 'album.cue');
  const audioFile = path.join(dataDir, 'album.flac');
  await fs.writeFile(audioFile, 'audio');
  const stat = await fs.lstat(audioFile, {bigint: true});
  const witness = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const uri = pathToFileURL(audioFile).href;
  const totalFrames = sampleRate * 60;

  let seg1, seg2;
  if (use441Rounding) {
    seg1 = makeCueSeg(audioFile, witness, 0, 13_333_333, 0, 588, 44100);
    seg2 = makeCueSeg(audioFile, witness, 13_333_334, 26_666_666, 588, 1176, 44100);
  } else {
    seg1 = makeCueSeg(audioFile, witness, 0, 10 * NS, 0, 10 * sampleRate, sampleRate);
    seg2 = contiguous
      ? makeCueSeg(audioFile, witness, 10 * NS, 20 * NS, 10 * sampleRate, 20 * sampleRate, sampleRate)
      : makeCueSeg(audioFile, witness, 11 * NS, 21 * NS, 11 * sampleRate, 21 * sampleRate, sampleRate);
  }

  const tracks = [
    {id: 't1', title: 'Part 1', artist: 'Artist', path: fileNames ? path.join(dataDir, fileNames[0]) : cueFile, subsong: fileNames ? 0 : 1, editionKey: editionKeys[0], album: 'Suite', discNumber: 1, trackNumber: 1, valid: true, supported: true, coverUrl: '', coverThumbnailUrl: '', coverWidth: null, coverHeight: null, year: 2024, _sourceIdentity: witness, _analysisRange: {startNs: seg1.startNs, stopNs: seg1.stopNs}},
    {id: 't2', title: 'Part 2', artist: 'Artist', path: fileNames ? path.join(dataDir, fileNames[1]) : cueFile, subsong: fileNames ? 0 : 2, editionKey: editionKeys[1], album: 'Suite', discNumber: 1, trackNumber: 2, valid: true, supported: true, coverUrl: '', coverThumbnailUrl: '', coverWidth: null, coverHeight: null, year: 2024, _sourceIdentity: witness, _analysisRange: {startNs: seg2.startNs, stopNs: seg2.stopNs}}
  ];
  const segments = new Map([[tracks[0].id, seg1], [tracks[1].id, seg2]]);
  if (fileNames) {
    const f1 = path.join(dataDir, fileNames[0]), f2 = path.join(dataDir, fileNames[1]);
    await fs.writeFile(f1, 'a'); await fs.writeFile(f2, 'b');
    const s1 = await fs.lstat(f1, {bigint: true}), s2 = await fs.lstat(f2, {bigint: true});
    segments.set('t1', {path: f1, startNs: 0, stopNs: -1, witness: `${s1.dev}:${s1.ino}:${s1.size}:${s1.mtimeNs}:${s1.ctimeNs}`});
    segments.set('t2', {path: f2, startNs: 0, stopNs: -1, witness: `${s2.dev}:${s2.ino}:${s2.size}:${s2.mtimeNs}:${s2.ctimeNs}`});
  }

  let analyzeCalls = 0, analyzeAlbumCalls = 0, probeCalls = 0;
  let libraryRevision = 5;
  let store = null;
  let trustedLoudnessCache = undefined;
  let analysis;

  if (useRealStore) {
    store = createAnalysisStore({dataDir});
    await store.project(new Map(tracks.map(track => [track.id, track])), null, libraryRevision);
    trustedLoudnessCache = createTrustedLoudnessCache({dataDir, analysisStore: store, executable: process.execPath});
    analysis = createHifiAnalysis({
      executable: process.execPath,
      analysisStore: store,
      scan: async (_engine, request) => {
        if (request.job === 'probe') {
          probeCalls++;
          return {source: {rate: sourceRate, channels: 2, layout: ['FL', 'FR'], validBits: 24, totalFrames}, range: {frames: totalFrames}};
        }
        if (request.job === 'track') {
          analyzeCalls++;
          return makeScanRow({uri: request.segments[0].uri, witness: request.segments[0].witness,
            startNs: request.segments[0].startNs, stopNs: request.segments[0].stopNs, sourceRate,
            targetRate: request.targetRates[0], totalFrames, integratedLufs, truePeakDbtp});
        }
        analyzeAlbumCalls++;
        const rows = request.segments.map((seg, i) => makeScanRow({uri: seg.uri, witness: seg.witness,
          startNs: seg.startNs, stopNs: seg.stopNs, sourceRate, targetRate: request.targetRates[i],
          totalFrames, integratedLufs, truePeakDbtp}));
        return makeAlbumRow(rows, integratedLufs, truePeakDbtp, continuousPeakEvidence);
      }
    });
  } else {
    analysis = {
      async probe() {
        probeCalls++;
        return {source: {rate: sourceRate, channels: 2, layout: ['FL', 'FR'], validBits: 24, totalFrames}, range: {frames: totalFrames}};
      },
      async analyze(seg, opts) {
        analyzeCalls++;
        return makeScanRow({uri: pathToFileURL(seg.path).href, witness: seg.witness, startNs: seg.startNs, stopNs: seg.stopNs,
          sourceRate, targetRate: opts?.dsp?.targetRate ?? null, totalFrames, integratedLufs, truePeakDbtp});
      },
      async analyzeAlbum(segs, opts) {
        analyzeAlbumCalls++;
        const rows = segs.map((seg, i) => makeScanRow({uri: pathToFileURL(seg.path).href, witness: seg.witness,
          startNs: seg.startNs, stopNs: seg.stopNs, sourceRate, targetRate: opts?.dsp?.targetRates?.[i] ?? null,
          totalFrames, integratedLufs, truePeakDbtp}));
        return makeAlbumRow(rows, integratedLufs, truePeakDbtp, continuousPeakEvidence);
      }
    };
  }

  const service = createGStreamerService({
    dataDir,
    executable: process.execPath,
    spawnImpl: native.spawnImpl,
    commandTimeoutMs: 800,
    exitTimeoutMs: 50,
    analysis,
    trustedLoudnessCache,
    getLibraryRevision: () => libraryRevision,
    resolveLocation: track => segments.get(track.id),
    resolveAlbum: track => ({members: tracks, memberIndex: tracks.findIndex(item => item.id === track.id)}),
    ...serviceOptions
  });

  t.after(async () => {
    await service.close();
    if (store) await store.close();
  });

  return {dataDir, audioFile, cueFile, witness, uri, seg1, seg2, tracks, service, native, store, analysis,
    getCounts: () => ({analyzeCalls, analyzeAlbumCalls, probeCalls}),
    setLibraryRevision: rev => {libraryRevision = rev;}};
}

test('IPC channel counts stay aligned after v1.6 (SMOKE 23 / RECOVERY 24)', () => {
  assert.equal(SMOKE_READ_CHANNELS.size, 23);
  assert.equal(RECOVERY_READ_CHANNELS.size, 24);
});

test('bootstrap exposes trustedLoudnessCacheEnabled and dspGaplessEnabled switches independently', async t => {
  for (const flags of [{}, {trustedLoudnessCacheEnabled: false}, {dspGaplessEnabled: false}, {trustedLoudnessCacheEnabled: false, dspGaplessEnabled: false}]) {
    const handlers = createHandlers({...flags, library: {list: () => ({tracks: []})}, settings: {get: () => ({})},
      coordinator: {getState: () => ({state: 'stopped'}), getEngineState: () => ({available: true})}});
    t.after(() => handlers.closePlaybackContext());
    const {capabilities} = await handlers['app:bootstrap']({});
    assert.equal(capabilities.trustedLoudnessCacheEnabled, flags.trustedLoudnessCacheEnabled ?? true);
    assert.equal(capabilities.dspGaplessEnabled, flags.dspGaplessEnabled ?? true);
  }
});

test('signalPath reports live vs verified-cache loudnessSource honestly and omits it when loudness is off or silence', async t => {
  const ctx = await setupEnv(t, {useRealStore: true});
  await ctx.service.selectOutput(dac.id);

  // Fixed SRC with loudness off skips cache reads and omits loudnessSource
  let cacheReads = 0;
  const spyCache = {read: async () => {cacheReads++; return null;}};
  const offService = createGStreamerService({
    dataDir: ctx.dataDir, executable: process.execPath, spawnImpl: ctx.native.spawnImpl,
    analysis: {probe: async () => ({source: {rate: 48000, channels: 2, layout: ['FL', 'FR'], validBits: 24, totalFrames: 48000 * 60}, range: {frames: 48000 * 60}})},
    trustedLoudnessCache: spyCache,
    resolveLocation: () => ctx.seg1
  });
  t.after(() => offService.close());
  await offService.selectOutput(dac.id);
  await offService.setAudioPreferences({rateRule: {deviceId: dac.id, sourceRate: 48000, mode: 'fixed', targetRate: 96000}, loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}});
  const offState = await offService.play([ctx.tracks[0]]);
  assert.equal(cacheReads, 0);
  assert.equal(Object.hasOwn(offState.signalPath, 'loudnessSource'), false);
  assert.equal(Object.hasOwn(await offService.audioDetails(), 'loudnessSource'), false);
  await offService.close();

  // First track play with loudness='track' measures live (playback does not persist)
  await ctx.service.setAudioPreferences({loudness: {mode: 'track', targetLufs: -18, truePeakDbtp: -1}});
  const liveState = await ctx.service.play([ctx.tracks[0]]);
  assert.equal(liveState.signalPath.loudnessSource, 'live');
  assert.equal((await ctx.service.audioDetails()).loudnessSource, 'live');
  assert.equal(ctx.getCounts().analyzeCalls, 1);

  // Explicit IPC-style analysis persists result + member + HMAC seal in one transaction
  await ctx.analysis.analyze(ctx.seg1, {persistTrackIds: [ctx.tracks[0].id]});
  await ctx.store.quality({});
  await ctx.service.stop();

  // Second play hits verified sealed cache with 0 extra analyze() calls (total remains 1)
  const cachedState = await ctx.service.play([ctx.tracks[0]]);
  assert.equal(cachedState.signalPath.loudnessSource, 'verified-cache');
  assert.equal((await ctx.service.audioDetails()).loudnessSource, 'verified-cache');
  assert.equal(ctx.getCounts().analyzeCalls, 1);

  // Silence (integratedLufs: null) must not claim live or verified-cache loudnessSource
  const silenceEnv = await setupEnv(t, {integratedLufs: null});
  await silenceEnv.service.selectOutput(dac.id);
  await silenceEnv.service.setAudioPreferences({loudness: {mode: 'track', targetLufs: -18, truePeakDbtp: -1}});
  const silenceState = await silenceEnv.service.play([silenceEnv.tracks[0]]);
  assert.equal(Object.hasOwn(silenceState.signalPath, 'loudnessSource'), false);
  assert.equal(Object.hasOwn(await silenceEnv.service.audioDetails(), 'loudnessSource'), false);
});

test('same-source contiguous CUE with constant album gain enables frozen-plan DSP gapless and validates transition pcmProcessing', async t => {
  for (const use441Rounding of [false, true]) {
    const ctx = await setupEnv(t, {sourceRate: use441Rounding ? 44100 : 48000, sampleRate: use441Rounding ? 44100 : 48000, use441Rounding});
    await ctx.service.selectOutput(dac.id);
    await ctx.service.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
    const first = await ctx.service.play(ctx.tracks);
    assert.equal(ctx.native.opens().length, 1);
    assert.ok(ctx.native.opens()[0].args.some(arg => arg.startsWith('pcm=')));
    assert.equal(ctx.native.children[0].continuation.length, 1);
    assert.equal(first.pcmPolicy.loudness.mode, 'album');
    assert.equal(first.signalPath.loudnessSource, 'live');

    const rate = use441Rounding ? 44100 : 48000;
    ctx.native.children[0].transition((token, epoch) => ({
      token, epoch, loudness: 'album', sourceRate: rate, outputRate: rate,
      sourceValidBits: 24, endpointValidBits: 24,
      sourceFrames: '48000', processedFrames: '48000',
      sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
      preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0',
      preGainSamplePeak: 0.5, outputSamplePeak: 0.5,
      rangeMatched: true, srcApplied: false, gainApplied: true, endpointVerified: true
    }));

    const second = await ctx.service.getState();
    assert.equal(second.currentTrack.id, 't2');
    assert.equal(second.pcmPolicy.loudness.mode, 'album');
    assert.equal(second.pcmProcessing.loudness, 'album');
    assert.equal(second.pcmProcessing.rangeMatched, true);
    assert.equal(ctx.native.opens().length, 1);
  }
});

test('continuous SRC cross-boundary peak gate allows verified whole-span/upper-bound evidence and rejects per-track peaks', async t => {
  // Missing cross-boundary peak evidence -> falls back to single open (no continuation)
  const unverified = await setupEnv(t, {sourceRate: 48000, sampleRate: 48000});
  await unverified.service.selectOutput(dac.id);
  await unverified.service.setAudioPreferences({
    rateRule: {deviceId: dac.id, sourceRate: 48000, mode: 'fixed', targetRate: 96000},
    loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}
  });
  await unverified.service.play(unverified.tracks);
  assert.equal(unverified.native.children[0].continuation.length, 0);
  assert.equal((await unverified.service.audioDetails()).crossBoundaryPeakVerified, false);

  // Verified whole-span evidence -> allowed and reported
  const wholeSpanEvidence = {
    verified: true, continuousHistory: true, kind: 'whole-span',
    profile: pcmMeasurementProfile(96000), sourceRate: 48000, sourceLayout: ['FL', 'FR'],
    startNs: 0, stopNs: 20 * NS, truePeakDbtp: -3
  };
  const verified = await setupEnv(t, {sourceRate: 48000, sampleRate: 48000});
  // Inject matching uri/witness via resolveContinuousPeakEvidence
  const verifiedCtx = await setupEnv(t, {
    sourceRate: 48000, sampleRate: 48000,
    serviceOptions: {
      continuousSrcCueEnabled: true,
      resolveContinuousPeakEvidence: ({segments}) => ({...wholeSpanEvidence, uri: segments[0].uri, witness: segments[0].witness})
    }
  });
  await verifiedCtx.service.selectOutput(dac.id);
  await verifiedCtx.service.setAudioPreferences({
    rateRule: {deviceId: dac.id, sourceRate: 48000, mode: 'fixed', targetRate: 96000},
    loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}
  });
  await verifiedCtx.service.play(verifiedCtx.tracks);
  assert.equal(verifiedCtx.native.children[0].continuation.length, 1);
  assert.equal((await verifiedCtx.service.audioDetails()).crossBoundaryPeakVerified, true);

  // Equivalent upper bound exceeding inputTruePeakDbtp must be rejected
  assert.equal(hasCrossBoundaryPeakEvidence({
    pcmPolicy: {rate: {quality: 10, targetRate: 96000}, loudness: {status: 'planned', inputTruePeakDbtp: -3}},
    segments: [{uri: verified.uri, witness: verified.witness, startNs: 0, stopNs: 10 * NS}, {uri: verified.uri, witness: verified.witness, startNs: 10 * NS, stopNs: 20 * NS}],
    sourceRate: 48000, sourceLayout: ['FL', 'FR'],
    evidence: {...wholeSpanEvidence, kind: 'equivalent-upper-bound', marginDb: 0.5, uri: verified.uri, witness: verified.witness}
  }), false);
});

for (const [label, opts, prefs] of [
  ['different editionKey', {editionKeys: ['ed1_a', 'ed1_b']}, {loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}}],
  ['non-contiguous CUE', {contiguous: false}, {loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}}],
  ['independent PCM files', {fileNames: ['a.flac', 'b.flac']}, {loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}}],
  ['per-track loudness mode', {}, {loudness: {mode: 'track', targetLufs: -18, truePeakDbtp: -1}}],
  ['legacy helper dspGapless=0', {native: ownedChild({capabilities: {...baseCaps, dspGapless: 0}})}, {loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}}],
  ['dspGaplessEnabled=false switch', {serviceOptions: {dspGaplessEnabled: false}}, {loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}}]
]) {
  test(`DSP gapless rejects ineligible case: ${label}`, async t => {
    const ctx = await setupEnv(t, opts);
    await ctx.service.selectOutput(dac.id);
    await ctx.service.setAudioPreferences(prefs);
    await ctx.service.play(ctx.tracks);
    assert.equal(ctx.native.children[0].continuation.length, 0);
    assert.ok(ctx.native.opens()[0].args.some(arg => arg.startsWith('pcm=')));
  });
}

test('library revision/edition change invalidates frozen DSP plan and revokes continuations', async t => {
  const ctx = await setupEnv(t);
  await ctx.service.selectOutput(dac.id);
  await ctx.service.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
  await ctx.service.play(ctx.tracks);
  assert.equal(ctx.native.children[0].continuation.length, 1);

  ctx.setLibraryRevision(6);
  ctx.service.refreshLibraryEditions(ctx.tracks);
  // Wait for clear-next queued on write lock
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(ctx.native.commands.some(row => row.name === 'clear-next'));
  assert.equal(ctx.native.children[0].continuation.length, 0);
});

test('endLatch and seek revoke frozen DSP plan and seek re-verifies plan or stops cleanly without bare reopen', async t => {
  const ctx = await setupEnv(t);
  await ctx.service.selectOutput(dac.id);
  await ctx.service.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
  const opened = await ctx.service.play(ctx.tracks);
  assert.equal(ctx.native.children[0].continuation.length, 1);

  // endLatch clears DSP continuations
  await ctx.service.setEndLatch({mode: 'track', playbackOccurrence: opened.playbackOccurrence});
  assert.equal(ctx.native.children[0].continuation.length, 0);

  // Re-open with DSP continuation armed, then seek -> clear-next, re-verify DSP plan, reopen single with pcm=
  const rearmed = await ctx.service.play(ctx.tracks);
  assert.equal(ctx.native.children[0].continuation.length, 1);
  const albumCallsBefore = ctx.getCounts().analyzeAlbumCalls;
  await ctx.service.seek({position: 3, playbackOccurrence: rearmed.playbackOccurrence});
  assert.equal(ctx.native.children[0].continuation.length, 0);
  assert.ok(ctx.getCounts().analyzeAlbumCalls > albumCallsBefore);
  assert.ok(ctx.native.opens().at(-1).args.some(arg => arg.startsWith('pcm=')));
  assert.equal(ctx.native.opens().at(-1).args[2], String(3 * NS));

  // If clear-next fails unrecoverably on force, seek stops and never does a bare reopen
  let opensBefore = 0;
  const failNative = ownedChild({onCommand({row, child, fail}) {
    if (row.name !== 'clear-next') return false;
    fail('CONTINUATION_TOO_LATE', false, {token: child.state.token, epoch: child.state.epoch, positionNs: child.state.positionNs});
    return true;
  }});
  const failCtx = await setupEnv(t, {native: failNative});
  await failCtx.service.selectOutput(dac.id);
  await failCtx.service.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
  await failCtx.service.play(failCtx.tracks);
  opensBefore = failNative.opens().length;
  await assert.rejects(failCtx.service.seek(2), {code: 'CONTINUATION_TOO_LATE'});
  assert.equal(failNative.opens().length, opensBefore);
  assert.equal((await failCtx.service.getState()).state, 'stopped');
});

test('transition with mismatched pcmProcessing evidence fails protocol verification', async t => {
  const ctx = await setupEnv(t);
  await ctx.service.selectOutput(dac.id);
  await ctx.service.setAudioPreferences({loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}});
  await ctx.service.play(ctx.tracks);
  ctx.native.children[0].transition((token, epoch) => ({
    token, epoch, loudness: 'track', sourceRate: 48000, outputRate: 48000,
    sourceValidBits: 24, endpointValidBits: 24,
    sourceFrames: '48000', processedFrames: '48000',
    sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
    preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0',
    preGainSamplePeak: 0.5, outputSamplePeak: 0.5,
    rangeMatched: true, srcApplied: false, gainApplied: true, endpointVerified: true
  }));
  await new Promise(resolve => setImmediate(resolve));
  const state = await ctx.service.getState();
  assert.equal(state.errorCode, 'STILL_GSTREAMER_PROTOCOL');
  assert.equal(ctx.native.children[0].kills, 1);
});
