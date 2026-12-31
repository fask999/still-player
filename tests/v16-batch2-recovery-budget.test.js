'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const test = require('node:test');
const {pathToFileURL} = require('node:url');
const {
  planCheckpointStride,
  estimateCheckpointBytes,
  checkSerializedCheckpointBudget
} = require('../src/main/filter-checkpoint-budget');
const {
  RECOVERY_ACTIONS,
  buildPausedRecoveryOptions,
  sanitizeRecoveryOptions,
  validateRecoverPausedPayload
} = require('../src/main/resume-recovery');
const {createTrustedLoudnessCache, FILTER_DOMAIN} = require('../src/main/trusted-loudness-cache');
const {createGStreamerService} = require('../src/main/gstreamer');
const {FILTER_CURVE_ID} = require('../src/main/hifi-pcm-policy');
const {invokeSafely} = require('../src/main/ipc-handlers');

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('planCheckpointStride adapts stride to stay inside 7200 points and 2 MiB budget', () => {
  const cross = planCheckpointStride({sourceRate: 44100, targetRate: 96000, durationSec: 300, channels: 2, filter: {deemphasis: FILTER_CURVE_ID}});
  assert.equal(cross.supported, false);
  assert.equal(cross.reason, 'cross-rate-unsupported');

  const short10 = planCheckpointStride({
    sourceRate: 44100, durationSec: 300, channels: 2,
    filter: {deemphasis: FILTER_CURVE_ID, peq: {bands: Array.from({length: 10}, () => ({type: 'PK', fc: 1000, gainDb: 1, q: 1}))}}
  });
  assert.equal(short10.supported, true);
  assert.equal(short10.strideSeconds, 1);
  assert.equal(short10.strideFrames, 44100);

  const long10 = planCheckpointStride({
    sourceRate: 44100, durationSec: 7200, channels: 2,
    filter: {deemphasis: FILTER_CURVE_ID, peq: {bands: Array.from({length: 10}, () => ({type: 'PK', fc: 1000, gainDb: 1, q: 1}))}}
  });
  assert.equal(long10.supported, true);
  assert.ok(long10.strideSeconds >= 2, 'long 11-section filter must widen stride so checkpoints stay below 2 MiB');
  assert.ok(long10.estimatedCount <= 7200);
  assert.ok(long10.estimatedBytes <= 2 * 1024 * 1024);
  assert.ok(estimateCheckpointBytes({channels: 2, sections: 11}) > 400);
});

test('trusted-loudness-cache records explicit checkpointsDroppedReason when entry exceeds 2 MiB', async t => {
  const dir = await tempDir(t, 'still-v16-cache-');
  const cache = createTrustedLoudnessCache({dataDir: dir, enabled: true});
  const reqKey = 'a'.repeat(64);
  const bigState = 'A'.repeat(2048);
  const hugeCheckpoints = Array.from({length: 1200}, (_, i) => ({frame: i * 44100, stateBase64: bigState}));
  const budget = checkSerializedCheckpointBudget({checkpoints: hugeCheckpoints});
  assert.equal(budget.ok, false);
  assert.equal(budget.checkpointsDroppedReason, 'entry-budget-exceeded');

  const written = await cache.writeFiltered({
    requestKey: reqKey,
    helperIdentity: 'helper-1',
    filterDigest: 'b'.repeat(64),
    rangeHash: 'c'.repeat(64),
    sourceRate: 44100,
    outputRate: 44100,
    layout: 'stereo',
    measurement: {
      cacheDomain: FILTER_DOMAIN,
      scope: 'track',
      silent: false,
      truePeak: 0.5,
      effectiveTruePeak: 0.5,
      samplePeak: 0.5,
      boundaryPeakBound: 0.5,
      integratedLufs: -14
    },
    checkpoints: hugeCheckpoints
  });
  assert.equal(written, true);
  const readBack = await cache.readFiltered({
    requestKey: reqKey,
    profile: FILTER_DOMAIN,
    helperIdentity: 'helper-1',
    filterDigest: 'b'.repeat(64),
    rangeHash: 'c'.repeat(64),
    sourceRate: 44100,
    outputRate: 44100,
    layout: 'stereo'
  });
  assert.equal(readBack.checkpoints, null);
  assert.equal(readBack.checkpointsDroppedReason, 'entry-budget-exceeded');
});

test('resume-recovery validators and option builders enforce strict whitelist', () => {
  assert.deepEqual(RECOVERY_ACTIONS, ['restart-filtered', 'resume-same-rate', 'resume-bypass-filters', 'keep-paused']);
  const opts = buildPausedRecoveryOptions({
    pcmPolicy: {rate: {sourceRate: 44100, quality: 10}},
    supportedRates: [44100, 96000]
  });
  assert.deepEqual(opts.map(o => o.id), ['restart-filtered', 'resume-same-rate', 'resume-bypass-filters', 'keep-paused']);
  const noSameRate = buildPausedRecoveryOptions({
    pcmPolicy: {rate: {sourceRate: 44100, quality: 10}},
    supportedRates: [96000]
  });
  assert.equal(noSameRate.some(o => o.id === 'resume-same-rate'), false);
  assert.deepEqual(validateRecoverPausedPayload({action: 'resume-same-rate', generation: 3}), {action: 'resume-same-rate', generation: 3});
  assert.throws(() => validateRecoverPausedPayload({action: 'invalid'}), {code: 'ERR_STILL_BAD_INPUT'});
  assert.throws(() => validateRecoverPausedPayload({action: 'keep-paused', extra: 1}), {code: 'ERR_STILL_BAD_INPUT'});
  assert.equal(sanitizeRecoveryOptions([{id: 'evil', label: 'x'}]), null);
});

test('invokeSafely forwards sanitized recoveryOptions for PCM_SEEK_REOPEN_REQUIRED', async () => {
  const err = Object.assign(new Error('cross-rate blocked'), {
    code: 'PCM_SEEK_REOPEN_REQUIRED',
    recoveryOptions: [
      {id: 'restart-filtered', label: '重播', detail: 'ok'},
      {id: 'injected', label: 'bad'}
    ]
  });
  const res = await invokeSafely(() => { throw err; }, {});
  assert.equal(res.ok, false);
  assert.equal(res.code, 'PCM_SEEK_REOPEN_REQUIRED');
  assert.deepEqual(res.recoveryOptions, [{id: 'restart-filtered', label: '重播', detail: 'ok'}]);
});

test('cross-rate filtered pausedHold keeps PCM_SEEK_REOPEN_REQUIRED on resume() and supports all 4 recoverPaused routes', async t => {
  const dir = await tempDir(t, 'still-v16-recover-');
  const audioFile = path.join(dir, 'pre.wav');
  await fsp.writeFile(audioFile, Buffer.alloc(64));
  const uri = pathToFileURL(audioFile).href;
  const openCalls = [];
  let token = 0, epoch = 0;

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 7771;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit('exit', 0, null)); return true; };
    let buffer = '';
    child.stdin = new Writable({
      write(chunk, _enc, cb) {
        buffer += chunk.toString('utf8');
        for (const line of buffer.split('\n').slice(0, -1)) {
          const parts = line.split('\t');
          const id = Number(parts[0]), cmd = parts[1];
          const reply = obj => child.stdout.write(JSON.stringify({id, ok: true, ...obj}) + '\n');
          if (cmd === 'hello') {
            reply({
              protocol: 1, gstreamerVersion: '1.28.9',
              capabilities: {
                signalPath: true, outputHealth: 1, dsdTransport: 1, pcmProcessing: 1,
                pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1, abLoop: 1
              }
            });
          } else if (cmd === 'outputs') {
            reply({outputs: [
              {id: 'default', name: 'System', mode: 'default', device: null, exclusive: false},
              {id: 'wasapi:dx5', name: 'DX5', mode: 'wasapi-exclusive', device: 'dx5', exclusive: true, supportedRates: [44100, 96000]}
            ]});
          } else if (cmd === 'open') {
            token = Number(parts[2]);
            epoch += 1;
            const startNs = Number(parts[4]);
            const vol = Number(parts[7]);
            const pcmArg = parts.find(p => p.startsWith('pcm=')) || null;
            const cpArg = parts.find(p => p.startsWith('checkpoint=')) || null;
            openCalls.push({token, startNs, pcmArg, cpArg});
            reply({
              token, epoch, state: 'playing', positionNs: Math.max(startNs, 5_000_000_000), durationNs: 60_000_000_000,
              released: false, signalPath: {
                mode: 'wasapi-exclusive',
                source: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
                output: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
                hardware: null,
                volume: Number.isFinite(vol) ? vol : 0.2
              }
            });
          } else if (cmd === 'stop' || cmd === 'quit') {
            epoch += 1;
            reply({token, epoch, state: 'stopped', positionNs: 12_000_000_000, durationNs: 60_000_000_000, released: true, signalPath: null});
            if (cmd === 'quit') queueMicrotask(() => child.emit('exit', 0, null));
          } else {
            epoch += 1;
            reply({token, epoch, state: 'stopped', positionNs: 12_000_000_000, durationNs: 60_000_000_000, released: true, signalPath: null});
          }
        }
        buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
        cb();
      }
    });
    return child;
  };

  const track = {
    id: 'trk-pre', title: 'PreTrack', path: audioFile, subsong: 0, duration: 60,
    sampleRate: 44100, channels: 2, codec: 'WAV',
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}
  };
  const service = createGStreamerService({
    dataDir: dir,
    executable: process.execPath,
    spawnImpl,
    resolveLocation: async () => ({path: audioFile, uri, startNs: 0, stopNs: 60_000_000_000, witness: '1:2:64:1000:1000'}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave', frames: 44100 * 60}}),
      analyze: async (_seg, opts) => ({
        cacheDomain: 'filtered-pcm-v2',
        measurement: {cacheDomain: 'filtered-pcm-v2', scope: 'track'},
        truePeak: 0.6, effectiveTruePeak: 0.6, samplePeak: 0.6, boundaryPeakBound: 0.6, integratedLufs: -14,
        checkpoints: opts?.dsp?.checkpointStrideFrames > 0
          ? [{frame: 0, stateBase64: Buffer.alloc(32).toString('base64')}, {frame: 44100 * 10, stateBase64: Buffer.alloc(32).toString('base64')}]
          : null
      })
    },
    trustedLoudnessCache: {}
  });
  t.after(() => service.close());

  await service.initialize();
  await service.selectOutput('wasapi:dx5');
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({rateRule: {deviceId: 'wasapi:dx5', sourceRate: 44100, mode: 'fixed', targetRate: 96000}});

  // 1. Open cross-rate 44.1 -> 96 kHz de-emphasis and pause (releases exclusive device)
  await service.play({locations: [track]});
  const paused = await service.pause();
  assert.equal(paused.state, 'paused');
  assert.ok(Array.isArray(paused.pausedRecoveryOptions));
  assert.equal(paused.pausedRecoveryOptions.some(o => o.id === 'resume-same-rate'), true);

  // 2. Bare resume() preserves existing security contract + attaches recoveryOptions
  await assert.rejects(service.resume(), err => {
    assert.equal(err.code, 'PCM_SEEK_REOPEN_REQUIRED');
    assert.ok(Array.isArray(err.recoveryOptions));
    assert.equal(err.recoveryOptions.length, 4);
    return true;
  });

  // 3. keep-paused preserves hold cleanly
  const kept = await service.recoverPaused({action: 'keep-paused'});
  assert.equal(kept.state, 'paused');
  assert.equal(kept.position, 12);

  // 4. resume-same-rate reopens at checkpoint near 12s with same-rate filter
  const resumedSameRate = await service.recoverPaused({action: 'resume-same-rate'});
  assert.equal(resumedSameRate.state, 'playing');
  const lastSameRateOpen = openCalls[openCalls.length - 1];
  assert.ok(lastSameRateOpen.cpArg && lastSameRateOpen.cpArg.startsWith('checkpoint='));
  assert.equal(lastSameRateOpen.startNs, 10_000_000_000);

  // Re-enter cross-rate filtered pause, then test resume-bypass-filters from 12s without mutating saved preferences
  await service.play({locations: [track]});
  await service.pause();
  const bypassed = await service.recoverPaused({action: 'resume-bypass-filters'});
  assert.equal(bypassed.state, 'playing');
  assert.equal(bypassed.deemphasisApplied, false);
  assert.equal(bypassed.deemphasisIgnoredReason, 'bypass-once');
  assert.equal(openCalls[openCalls.length - 1].startNs, 12_000_000_000);

  // Saved preferences must remain intact (still confirmed-apply + 96k rule)
  const details = await service.outputs();
  assert.equal(details.deemphasisPolicy, 'confirmed-apply');
  assert.equal(details.pcmPreferences.rateRules[0].targetRate, 96000);

  // Pause once more on cross-rate and test restart-filtered from 0
  await service.play({locations: [track]});
  await service.pause();
  const restarted = await service.recoverPaused({action: 'restart-filtered'});
  assert.equal(restarted.state, 'playing');
  assert.equal(openCalls[openCalls.length - 1].startNs, 0);
});
