'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {PassThrough, Writable} = require('node:stream');
const test = require('node:test');
const {pathToFileURL} = require('node:url');

const {createGStreamerService} = require('../src/main/gstreamer');
const {resolvePcmPolicy} = require('../src/main/hifi-pcm-policy');
const {expectedLinearGain, expectedLinearGainApplied, buildSignalPathEvidence} = require('../src/main/pcm-route-capability');
const {deriveCueSampleRange} = require('../src/main/gstreamer-cue');
const {createResumeBookmark, bookmarkStart} = require('../src/main/resume-bookmark');
const {resolveWorkUnit, buildBookmarkListeningContext} = require('../src/main/listening-unit');
const {createHifiBatchService} = require('../src/main/hifi-batch');
const {DR_METRIC_ID, queryQuality} = require('../src/main/quality-query');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');

const NS = 1e9;

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

function makeFaultableNative({
  dacId = 'wasapi:dac1',
  supportedRates = [44100, 96000],
  onOpen = null
} = {}) {
  const opens = [];
  const children = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 7700 + children.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killCalled = false;
    let exited = false;
    const emitExit = (code = 0, signal = null) => {
      if (exited) return;
      exited = true;
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    };
    child.emitExit = emitExit;
    child.kill = () => { child.killCalled = true; };
    let epoch = 0, token = 0, state = 'stopped', posNs = 0, durNs = 120 * NS, released = true;
    const send = line => child.stdout.write(line + '\n');
    let buf = '';
    child.stdin = new Writable({
      write(chunk, _enc, cb) {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const raw = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!raw) continue;
          const parts = raw.split('\t');
          const id = Number(parts[0]), cmd = parts[1], args = parts.slice(2);
          if (cmd === 'hello') {
            send(JSON.stringify({id, ok: true, protocol: 1, gstreamerVersion: '1.28.9', capabilities: {
              signalPath: true, contiguousCue: true, gapless: true, gaplessRefill: true,
              precisionPolicy: 1, submittedSignalPath: 1, outputHealth: 1, hifiAnalysis: 1,
              pcmProcessing: 1, dsdTransport: 1, dspGapless: 1, abLoop: 1,
              pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1
            }}));
          } else if (cmd === 'outputs') {
            send(JSON.stringify({id, ok: true, outputs: [
              {id: 'default', name: 'Default', mode: 'default', device: null, exclusive: false},
              {id: dacId, name: 'Mock DAC', mode: 'wasapi-exclusive', device: 'dev1', exclusive: true, supportedRates}
            ]}));
          } else if (cmd === 'open') {
            opens.push(args);
            const custom = onOpen ? onOpen({id, args, send, child, opensCount: opens.length}) : null;
            if (custom === 'handled') continue;
            token = Number(args[0]);
            epoch += 1;
            state = 'playing';
            posNs = Math.max(Number(args[2]) || 0, 5 * NS);
            const vol = Number(args[5]);
            released = false;
            send(JSON.stringify({
              id, ok: true, token, epoch, state, positionNs: posNs, durationNs: durNs, released,
              signalPath: {
                mode: 'wasapi-exclusive',
                source: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
                output: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
                hardware: null,
                volume: Number.isFinite(vol) ? vol : 0.2
              }
            }));
          } else if (cmd === 'stop' || cmd === 'quit') {
            epoch += 1;
            state = 'stopped';
            released = true;
            send(JSON.stringify({id, ok: true, token, epoch, state, positionNs: 12 * NS, durationNs: durNs, released, signalPath: null}));
            if (cmd === 'quit') setImmediate(() => emitExit(0, null));
          } else if (cmd === 'state') {
            send(JSON.stringify({id, ok: true, token, epoch, state, positionNs: posNs, durationNs: durNs, released, signalPath: null}));
          } else {
            send(JSON.stringify({id, ok: true, token, epoch, state, positionNs: posNs, durationNs: durNs, released, signalPath: null}));
          }
        }
        cb();
      }
    });
    children.push(child);
    return child;
  };
  return {spawnImpl, opens, children};
}

function makeFilteredAnalysis({sourceRate = 44100, totalFrames = 44100 * 120, onAnalyze = null} = {}) {
  const analyzeCalls = [];
  return {
    analyzeCalls,
    probe: async () => ({
      source: {rate: sourceRate, channels: 2, layout: ['FL', 'FR'], container: 'flac', totalFrames},
      range: {frames: totalFrames}
    }),
    analyze: async (seg, opts = {}) => {
      analyzeCalls.push({seg, opts});
      if (onAnalyze) return onAnalyze(seg, opts);
      const isCross = opts?.dsp?.targetRate != null;
      return {
        cacheDomain: 'filtered-pcm-v2',
        effectiveTruePeak: 0.4,
        truePeak: 0.4,
        samplePeak: 0.4,
        boundaryPeakBound: 0.4,
        integratedLufs: -14,
        measurement: {
          cacheDomain: 'filtered-pcm-v2', scope: 'track', silent: false,
          effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14
        },
        checkpoints: isCross ? null : [
          {frame: 0, stateBase64: Buffer.alloc(16, 1).toString('base64')},
          {frame: sourceRate * 10, stateBase64: Buffer.alloc(16, 2).toString('base64')}
        ]
      };
    }
  };
}

test('P0-01: failed recovery open invalidates prior pause receipt and never fakes released=true before OS exit', async t => {
  const dir = await tempDir(t, 'still-v16-p001-');
  const file = path.join(dir, 'track.flac');
  await fsp.writeFile(file, 'flac');
  let failSecondOpen = true;
  const native = makeFaultableNative({
    onOpen: ({send, opensCount}) => {
      if (opensCount === 2 && failSecondOpen) {
        failSecondOpen = false;
        // Malformed protocol line triggers transport failure without exit yet
        send('NOT_VALID_JSON{{{');
        return 'handled';
      }
      return null;
    }
  });
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, spawnImpl: native.spawnImpl, exitTimeoutMs: 500,
    analysis: makeFilteredAnalysis(),
    resolveLocation: async () => ({path: file, uri: pathToFileURL(file).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  });
  t.after(() => {
    for (const c of native.children) c.emitExit(0, 'SIGTERM');
    return service.close().catch(() => {});
  });
  await service.initialize();
  await service.selectOutput('wasapi:dac1');
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({
    rateRule: {deviceId: 'wasapi:dac1', sourceRate: 44100, mode: 'fixed', targetRate: 96000}
  });
  const track = {
    id: 't1', path: file, subsong: 0, sampleRate: 44100, channels: 2, duration: 120,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}
  };
  await service.play([track]);
  await service.pause();
  const pausedDetails = await service.audioDetails();
  assert.equal(pausedDetails.released, true);
  assert.equal(pausedDetails.releaseEvidence.command, 'stop');

  // Recovery open triggers protocol fault; child has NOT exited yet
  await assert.rejects(() => service.recoverPaused({action: 'restart-filtered'}), {code: 'STILL_GSTREAMER_PROTOCOL'});
  const faultDetails = await service.audioDetails();
  assert.equal(faultDetails.released, false, 'stale pause receipt must be invalidated after new open fault');
  assert.equal(faultDetails.releaseEvidence, null);

  // releaseOutput must wait for OS exit rather than returning old stop receipt
  let releaseResolved = false;
  const relPromise = service.releaseOutput().then(r => { releaseResolved = true; return r; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(releaseResolved, false, 'releaseOutput must block until OS exit is proved');
  native.children[0].emitExit(0, 'SIGTERM');
  const rel = await relPromise;
  assert.equal(rel.released, true);
  assert.notEqual(rel.evidence.command, 'stop');
});

test('P1-01 & P1-02 & P1-03: stale recover cannot resurrect stop, restart-filtered checks drift, unsupported same-rate & stale holdGeneration rejected', async t => {
  const dir = await tempDir(t, 'still-v16-p101-');
  const file = path.join(dir, 'track.flac');
  await fsp.writeFile(file, 'flac');
  let startNsOverride = 0;
  let blockResolve = null;
  const native = makeFaultableNative({supportedRates: [96000]}); // 44.1 kHz NOT supported!
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, spawnImpl: native.spawnImpl,
    analysis: makeFilteredAnalysis(),
    resolveLocation: async () => {
      if (blockResolve) {
        const p = blockResolve;
        blockResolve = null;
        await p;
      }
      return {path: file, uri: pathToFileURL(file).href, startNs: startNsOverride, stopNs: -1, witness: '1:2:3:4:5'};
    }
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dac1');
  const savedPeq = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'TestPEQ', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1}]}
  });
  await service.peqSave({
    action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: savedPeq.id, profileName: 'Desk'
  });
  await service.setAudioPreferences({
    rateRule: {deviceId: 'wasapi:dac1', sourceRate: 44100, mode: 'fixed', targetRate: 96000}
  });
  const track = {
    id: 't1', path: file, subsong: 0, sampleRate: 44100, channels: 2, duration: 120
  };
  await service.play([track]);
  const paused = await service.pause();
  assert.ok(Number.isSafeInteger(paused.holdGeneration) && paused.holdGeneration >= 1);
  assert.equal(paused.recoveryOptions.some(o => o.id === 'resume-same-rate'), false);

  // P1-03: Stale holdGeneration rejected
  await assert.rejects(() => service.recoverPaused({action: 'keep-paused', holdGeneration: paused.holdGeneration + 99}), {code: 'STILL_CONTEXT_CHANGED'});
  // P1-03: Disallowed resume-same-rate rejected by server
  await assert.rejects(() => service.recoverPaused({action: 'resume-same-rate', holdGeneration: paused.holdGeneration}), {code: 'PCM_RATE_UNSUPPORTED'});

  // P1-02: Filter policy drift (disabling PEQ) rejects restart-filtered instead of playing unfiltered
  await service.peqSave({
    action: 'bind-device', deviceId: 'wasapi:dac1', enabled: false, presetId: savedPeq.id, profileName: 'Desk'
  });
  await assert.rejects(() => service.recoverPaused({action: 'restart-filtered', holdGeneration: paused.holdGeneration}), {code: 'PCM_PEAK_EVIDENCE_REQUIRED'});
  await service.peqSave({
    action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: savedPeq.id, profileName: 'Desk'
  });

  // P1-02: Segment drift rejects restart-filtered
  startNsOverride = 1_000_000_000;
  await assert.rejects(() => service.recoverPaused({action: 'restart-filtered'}), {code: 'STILL_CONTEXT_CHANGED'});
  startNsOverride = 0;

  // P1-01: User stop during pending recover prevents stale rollback resurrection
  await service.play([track]);
  await service.pause();
  let releaseGate;
  blockResolve = new Promise(resolve => { releaseGate = resolve; });
  const recoverPromise = service.recoverPaused({action: 'restart-filtered'});
  await new Promise(r => setTimeout(r, 15));
  await service.stop();
  releaseGate();
  await assert.rejects(() => recoverPromise, {code: 'STILL_CANCELLED'});
  const afterStop = await service.getState();
  assert.equal(afterStop.state, 'stopped');
});

test('Claude P1-1: expectedLinearGain reads real resolvePcmPolicy().totalGain for non-unity filtered plans', () => {
  const realPlan = resolvePcmPolicy({
    preferences: {version: 1, loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}, rateRules: []},
    deviceId: 'wasapi:dac1',
    endpoint: {id: 'wasapi:dac1', mode: 'wasapi-exclusive', supportedRates: [44100, 48000]},
    sourceRate: 48000,
    channels: 2,
    filters: {
      deemphasis: 'none',
      peq: {preampDb: -6, bands: [{type: 'PK', fc: 1000, gainDb: 0, q: 1}]}
    },
    measurement: {
      cacheDomain: 'filtered-pcm-v2', scope: 'track', silent: false,
      effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14
    }
  });
  assert.equal(realPlan.hasFilter, true);
  assert.ok(realPlan.totalGain < 0.6);
  assert.ok(expectedLinearGain(realPlan) < 0.6);
  assert.equal(expectedLinearGainApplied(realPlan), true);
  const ev = buildSignalPathEvidence({output: {id: 'wasapi:dac1', mode: 'wasapi-exclusive'}, planned: realPlan});
  assert.equal(ev.planned.peqBandCount, 1);
  assert.equal(ev.planned.expectedGainApplied, true);
});

test('P1-05 & P1-06: 7200s track uses totalFrames for stride budget AND seek fresh scan is off write() lane', async t => {
  const dir = await tempDir(t, 'still-v16-seek-');
  const file = path.join(dir, 'long.flac');
  await fsp.writeFile(file, 'flac');
  let blockScan = null;
  let scanStartedResolve;
  const scanStarted = new Promise(r => { scanStartedResolve = r; });
  const analysis = makeFilteredAnalysis({
    sourceRate: 44100,
    totalFrames: 44100 * 7200,
    onAnalyze: async (_seg, opts) => {
      if (opts.fresh && blockScan) {
        scanStartedResolve();
        await new Promise((resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {code: 'STILL_CANCELLED'})), {once: true});
          blockScan.then(resolve);
        });
      }
      return {
        cacheDomain: 'filtered-pcm-v2',
        effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14,
        measurement: {
          cacheDomain: 'filtered-pcm-v2', scope: 'track', silent: false,
          effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14
        },
        checkpoints: null // intentionally drop checkpoints to force fresh scan on seek
      };
    }
  });
  const native = makeFaultableNative();
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, spawnImpl: native.spawnImpl, analysis,
    resolveLocation: async () => ({path: file, uri: pathToFileURL(file).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dac1');
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  const track = {
    id: 't1', path: file, subsong: 0, sampleRate: 44100, channels: 2,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}
  };
  await service.play([track]);
  // Verify P1-05: 7200s totalFrames widened strideFrames above 1s (44100) so native 7200 point limit is never hit
  const firstStride = analysis.analyzeCalls[0]?.opts?.dsp?.checkpointStrideFrames;
  assert.ok(firstStride > 44100, `expected strideFrames > 44100 for 7200s track, got ${firstStride}`);

  // Verify P1-06: seek() fresh scan runs outside write() lane so stop() preempts immediately
  blockScan = new Promise(() => {});
  const seekPromise = service.seek(30);
  await scanStarted;
  const stopResult = await service.stop();
  assert.equal(stopResult.state, 'stopped');
  await assert.rejects(() => seekPromise, {code: 'STILL_CANCELLED'});
});

test('Claude P1-3: peqSave applyNow validates boolean, rejects non-wasapi, and reports applied=false when paused', async t => {
  const dir = await tempDir(t, 'still-v16-peq-apply-');
  const file = path.join(dir, 'track.flac');
  await fsp.writeFile(file, 'flac');
  const native = makeFaultableNative();
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, spawnImpl: native.spawnImpl, analysis: makeFilteredAnalysis(),
    resolveLocation: async () => ({path: file, uri: pathToFileURL(file).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dac1');
  const saved = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'Test', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1}]}
  });
  await assert.rejects(() => service.peqSave({
    action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: saved.id, applyNow: 'yes'
  }), {code: 'ERR_PEQ_INVALID'});

  await service.play([{id: 't1', path: file, subsong: 0, sampleRate: 44100, channels: 2, duration: 120}]);
  await service.pause();
  const pausedApply = await service.peqSave({
    action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: saved.id, profileName: 'Desk', applyNow: true
  });
  assert.equal(pausedApply.applied, false);
  assert.equal(pausedApply.reason, 'paused-next-resume');
});

test('P1-07: hifi-batch persists via persistTrackIds, aborts immediately on yieldForExclusive, serializes jobs & resumes when idle', async () => {
  let exclusive = false;
  let concurrent = 0, maxConcurrent = 0;
  const persisted = [];
  const tracks = [
    {id: 't1', path: '/a.flac', subsong: 0, valid: true, supported: true},
    {id: 't2', path: '/b.flac', subsong: 0, valid: true, supported: true}
  ];
  let blockFirst = true;
  let firstStartedResolve;
  const firstStarted = new Promise(r => { firstStartedResolve = r; });

  const batch = createHifiBatchService({
    library: {
      list: () => ({tracks}),
      resolveGStreamerLocation: async loc => ({path: loc.path, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
    },
    analysis: {
      analyze: async (seg, opts = {}) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        try {
          if (seg.trackId === 't1' && blockFirst) {
            blockFirst = false;
            firstStartedResolve();
            await new Promise((_res, reject) => {
              opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {code: 'ERR_HIFI_CANCELLED'})), {once: true});
            });
          }
          persisted.push(opts.persistTrackIds);
          return {ok: true};
        } finally {
          concurrent--;
        }
      }
    },
    isExclusiveActive: () => exclusive
  });

  // Empty trackIds explicitly rejected
  assert.throws(() => batch.start({trackIds: []}), {code: 'ERR_STILL_BAD_INPUT'});

  // Immediate abort on yieldForExclusive mid-scan
  batch.start({trackIds: ['t1', 't2']});
  await firstStarted;
  exclusive = true;
  assert.equal(batch.yieldForExclusive('exclusive-playback'), true);
  await batch.waitForIdle();
  assert.equal(batch.state().status, 'yielded');
  assert.equal(batch.state().remaining, 2);

  // Resume automatically when exclusive playback ends
  exclusive = false;
  assert.equal(batch.resumeIfIdle(), true);
  await batch.waitForIdle();
  assert.equal(batch.state().status, 'completed');
  assert.equal(batch.state().completed, 2);
  assert.deepEqual(persisted, [['t1'], ['t2']]);
  assert.equal(maxConcurrent, 1);
  await batch.close();
});

test('P1-08 & P1-09: CUE stopSample <= totalFrames, bookmark sampleRange bounds, and strict work bookmark validation', async t => {
  // P1-09: explicit stopFrame exceeding totalFrames rejected
  assert.equal(deriveCueSampleRange({startFrame: 0, stopFrame: 150, sampleRate: 44100, totalFrames: 44100}), null);

  // P1-09: bookmark past sampleRange.stopSample rejected even when track.duration is absent
  const dir = await tempDir(t, 'still-v16-p109-');
  const trackNoDur = {id: 't1', assetId: 'a1', subsong: 1, title: 'T1', artist: 'A', album: 'B', path: '/disc.cue'};
  const segShort = {path: '/disc.flac', startNs: 0, stopNs: -1, witness: '1:2:3:4:5'};
  Object.defineProperty(segShort, 'sampleRange', {value: {startSample: 0, stopSample: 44100, sampleRate: 44100}, enumerable: false});
  Object.defineProperty(segShort, 'sampleRangeOrigin', {value: 'text-cue', enumerable: false});
  const bm = createResumeBookmark({dataDir: dir, persistUIState: true});
  await bm.observe({source: 'local', state: 'paused', track: trackNoDur, segment: {path: '/disc.flac', startNs: 0, stopNs: -1, witness: '1:2:3:4:5'}, position: 2, duration: 10}, 'pause');
  await bm.drain();
  const savedV1 = JSON.parse(await fsp.readFile(path.join(dir, 'resume-bookmark.json'), 'utf8'));
  assert.throws(() => bookmarkStart(savedV1, trackNoDur, segShort), {code: 'STILL_BOOKMARK_CHANGED'});

  // P1-08: strict work validation degrades when member's work metadata or order changed
  const t1 = {id: 't1', assetId: 'a1', subsong: 1, title: 'M1', artist: 'A', album: 'B', editionKey: 'ed1', work: 'Sym 5', workComposer: 'Beethoven', duration: 60, path: '/a.flac'};
  const t2 = {id: 't2', assetId: 'a2', subsong: 2, title: 'M2', artist: 'A', album: 'B', editionKey: 'ed1', work: 'Sym 5', workComposer: 'Beethoven', duration: 60, path: '/b.flac'};
  const unit = resolveWorkUnit([t1, t2], 0);
  const ctx = buildBookmarkListeningContext(unit, {currentIndex: 0, endMode: 'work'});
  const seg = {path: '/a.flac', startNs: 0, stopNs: 60 * NS, witness: '1:2:3:4:5'};
  await bm.observe({source: 'local', state: 'paused', track: t1, segment: seg, position: 5, duration: 60, listeningContext: ctx}, 'pause');
  await bm.drain();

  const driftedT2 = {...t2, work: 'Other Work'};
  const degraded = await bm.resolve({
    getTrack: async id => (id === 't1' ? t1 : driftedT2),
    list: () => ({tracks: [t1, driftedT2]}),
    resolveGStreamerLocation: async () => seg
  });
  assert.equal(degraded.listeningContext, null);
  assert.equal(degraded.contextDegraded, true);
});

test('P1-04 & Claude P1-4 & P1-6: IPC restricted recoverPaused, clone-safe recovery payload, real continuityPreview, and workMode play', async () => {
  const dac = {id: 'wasapi:dac1', mode: 'wasapi-exclusive'};
  const t1 = {id: 't1', assetId: 'a1', path: '/disc.cue', subsong: 1, title: 'M1', editionKey: 'ed1', work: 'Sym 5', workComposer: 'Beethoven', sampleRate: 44100, channels: 2, duration: 60, valid: true, supported: true};
  const t2 = {id: 't2', assetId: 'a2', path: '/disc.cue', subsong: 2, title: 'M2', editionKey: 'ed1', work: 'Sym 5', workComposer: 'Beethoven', sampleRate: 44100, channels: 2, duration: 60, valid: true, supported: true};
  const t3 = {id: 't3', assetId: 'a3', path: '/disc.cue', subsong: 3, title: 'M3', editionKey: 'ed1', work: 'Sym 5', workComposer: 'Beethoven', sampleRate: 44100, channels: 2, duration: 60, valid: true, supported: true};

  let runtimeState = {recovery: true};
  let endLatchCalls = [];
  let playPrepareResult = null;
  const handlers = createHandlers({
    library: {
      list: () => ({tracks: [t1, t2, t3], playlists: [], folders: [], status: {readOnly: false}}),
      getSnapshotState: () => ({revision: 7}),
      getStatus: () => ({readOnly: false, recovered: false}),
      getTrack: async id => [t1, t2, t3].find(x => x.id === id) || null
    },
    localEngine: {
      getState: async () => ({source: 'local', state: 'stopped', output: dac, endLatch: {mode: 'off'}}),
      audioDetails: async () => ({
        selection: dac,
        capabilities: {contiguousCue: true, gapless: true, dspGapless: 1},
        pcmPreferences: {rateRules: [{deviceId: dac.id, sourceRate: 44100, mode: 'fixed', targetRate: 96000}], loudness: {mode: 'album'}},
        deemphasisPolicy: 'detect-only',
        peqActive: null,
        outputRevision: 2
      }),
      setEndLatch: async req => { endLatchCalls.push(req); return {source: 'local', state: 'playing', endLatch: {mode: req.mode, state: 'armed'}}; },
      play: async input => { playPrepareResult = input; return {source: 'local', state: 'playing'}; },
      recoverPaused: async () => ({source: 'local', state: 'playing'}),
      capabilities: () => ({hifiAnalysis: 1}),
      isExclusiveActive: () => false
    },
    getRuntimeState: () => runtimeState,
    persistUIState: true,
    emit: () => {}
  });

  // P1-04: recovery, restricted, closing, closed modes all block player:recoverPaused
  for (const blockedState of [{recovery: true}, {restricted: true}, {closing: true}, {closed: true}]) {
    runtimeState = blockedState;
    await assert.rejects(() => handlers['player:recoverPaused']({action: 'keep-paused'}), {code: 'ERR_RECOVERY_RESTRICTED'});
  }

  // P1-04: invokeSafely returns structuredClone-safe recoveryOptions + holdGeneration + generation
  const env = await invokeSafely(async () => {
    throw Object.assign(new Error('need recovery'), {
      code: 'PCM_SEEK_REOPEN_REQUIRED',
      holdGeneration: 4,
      generation: 9,
      recoveryOptions: [{id: 'keep-paused', label: '保持暂停'}]
    });
  }, {});
  const cloned = structuredClone(env);
  assert.equal(cloned.code, 'PCM_SEEK_REOPEN_REQUIRED');
  assert.equal(cloned.holdGeneration, 4);
  assert.equal(cloned.generation, 9);
  assert.equal(cloned.recoveryOptions.length, 1);

  // Claude P1-4 & Codex P2-03: continuityPreview reads real selection/capabilities/pcmPreferences & catches non-contiguous CUE 1->3
  runtimeState = {};
  const previewSrc = await handlers['library:continuityPreview']({trackIds: ['t1', 't2']});
  assert.equal(previewSrc.boundaries[0].reason, 'CONTINUOUS_SRC_GATE_DISABLED');
  const previewGap = await handlers['library:continuityPreview']({trackIds: ['t1', 't3']});
  assert.equal(previewGap.boundaries[0].reason, 'NON_CONTIGUOUS_CUE');

  // Claude P1-6 & P1-N01: workMode expands full tracks with valid paths & exact startIndex for both 'work' and 'from-current'
  await handlers['player:play']({source: 'local', trackId: 't2', workMode: 'work', endLatch: 'work'});
  assert.equal(playPrepareResult.locations.length, 3);
  assert.equal(playPrepareResult.locations.every(l => typeof l.path === 'string' && l.path.length > 0), true);
  assert.equal(playPrepareResult.locations.every(l => l.duration === 60), true);
  assert.equal(playPrepareResult.startIndex, 0);
  assert.equal(endLatchCalls.length, 1);
  assert.equal(endLatchCalls[0].mode, 'work');

  await handlers['player:play']({source: 'local', trackId: 't2', workMode: 'from-current', endLatch: 'work'});
  assert.equal(playPrepareResult.locations.length, 3);
  assert.equal(playPrepareResult.startIndex, 1);
  assert.equal(playPrepareResult.locations[1].id, 't2');
});

test('Re-check P1-02/03/04/05/07/08/N01/N02: PEQ A->B drift, coordinator holdGeneration, album 7200s stride, batch A->empty->C, v2 positive & migrate, real GStreamer workMode', async t => {
  const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
  const dir = await tempDir(t, 'still-v16-recheck-');
  const file1 = path.join(dir, 'm1.flac');
  const file2 = path.join(dir, 'm2.flac');
  await fsp.writeFile(file1, 'flac1');
  await fsp.writeFile(file2, 'flac2');

  const native = makeFaultableNative({supportedRates: [44100, 96000]});
  const albumAnalyzeCalls = [];
  const analysis = {
    probe: async seg => ({
      source: {
        rate: 44100, channels: 2, layout: ['FL', 'FR'], container: 'flac',
        totalFrames: seg.path === file2 ? 44100 * 7200 : 44100 * 120
      },
      range: {frames: seg.path === file2 ? 44100 * 7200 : 44100 * 120}
    }),
    analyze: async () => ({
      cacheDomain: 'filtered-pcm-v2',
      effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14,
      measurement: {cacheDomain: 'filtered-pcm-v2', scope: 'track', silent: false,
        effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14},
      checkpoints: null
    }),
    analyzeAlbum: async (segs, opts) => {
      albumAnalyzeCalls.push({segs, opts});
      return {
        cacheDomain: 'filtered-pcm-v2',
        effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14,
        measurement: {cacheDomain: 'filtered-pcm-v2', scope: 'album', silent: false,
          effectiveTruePeak: 0.4, truePeak: 0.4, samplePeak: 0.4, boundaryPeakBound: 0.4, integratedLufs: -14},
        tracks: segs.map(() => ({checkpoints: null}))
      };
    }
  };

  const t1 = {id: 't1', assetId: 'a1', path: file1, subsong: 0, title: 'M1', editionKey: 'ed1', work: 'Sym 9', workComposer: 'Beethoven', sampleRate: 44100, channels: 2, duration: 120, valid: true, supported: true};
  const t2 = {id: 't2', assetId: 'a2', path: file2, subsong: 0, title: 'M2', editionKey: 'ed1', work: 'Sym 9', workComposer: 'Beethoven', sampleRate: 44100, channels: 2, duration: 7200, valid: true, supported: true};
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, spawnImpl: native.spawnImpl, analysis,
    resolveLocation: async loc => ({
      path: loc.path, uri: pathToFileURL(loc.path).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'
    }),
    resolveAlbum: async () => ({members: [t1, t2], memberIndex: 0})
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dac1');

  // P1-03: plain non-filtered pause rejects recoverPaused
  await service.play([t1]);
  await service.pause();
  await assert.rejects(() => service.recoverPaused({action: 'restart-filtered'}), {code: 'STILL_CONTEXT_CHANGED'});

  // P1-05: album mode with 120s + 7200s tracks widens checkpointStrideFrames > 44100 for the 7200s member
  const peqA = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'PEQ-A', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1}]}
  });
  const peqB = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'PEQ-B', preampDb: -3, bands: [{type: 'PK', fc: 2000, gainDb: -3, q: 1.5}]}
  });
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: peqA.id, profileName: 'Desk'});
  await service.setAudioPreferences({
    loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}
  });
  await service.play([t1]);
  assert.ok(albumAnalyzeCalls.length >= 1);
  assert.ok(albumAnalyzeCalls[0].opts.dsp.checkpointStrideFrames > 44100,
    `expected album strideFrames > 44100 for 7200s member, got ${albumAnalyzeCalls[0].opts.dsp.checkpointStrideFrames}`);

  // P1-02 + P1-03 + P1-04: cross-rate toggle via coordinator carries holdGeneration; PEQ A->B drift rejects restart-filtered; stale holdGeneration does not bump generation
  await service.setAudioPreferences({
    loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1},
    rateRule: {deviceId: 'wasapi:dac1', sourceRate: 44100, mode: 'fixed', targetRate: 96000}
  });
  const coord = createPlaybackCoordinator({engines: {local: service}});
  await coord.play({source: 'local', prepare: () => ({locations: [t1]})});
  await coord.command('pause');
  let crossErr = null;
  try { await coord.command('toggle'); } catch (e) { crossErr = e; }
  assert.equal(crossErr?.code, 'PCM_SEEK_REOPEN_REQUIRED');
  assert.ok(Number.isSafeInteger(crossErr?.holdGeneration) && crossErr.holdGeneration >= 1);
  assert.equal(crossErr.recoveryOptions.length, 4);

  const genBefore = coord.currentGeneration();
  await assert.rejects(() => coord.recoverPaused({action: 'keep-paused', holdGeneration: crossErr.holdGeneration + 99}), {code: 'STILL_CONTEXT_CHANGED'});
  assert.equal(coord.currentGeneration(), genBefore, 'stale holdGeneration must not increment coordinator generation');

  // PEQ A -> PEQ B drift during pause rejects restart-filtered
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: peqB.id, profileName: 'Desk'});
  await assert.rejects(() => coord.recoverPaused({action: 'restart-filtered', holdGeneration: crossErr.holdGeneration}), {code: 'STILL_CONTEXT_CHANGED'});

  // P1-N01: real IPC -> real GStreamer workMode 'from-current' opens m2.flac with valid path and arms work endLatch
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: false, presetId: peqB.id, profileName: 'Desk'});
  await service.setAudioPreferences({rateRule: {deviceId: 'wasapi:dac1', sourceRate: 44100, mode: 'off'}});
  const libStub = {
    list: () => ({tracks: [t1, t2], playlists: [], folders: [], status: {readOnly: false}}),
    getSnapshotState: () => ({revision: 1}),
    getStatus: () => ({readOnly: false, recovered: false}),
    getTrack: async id => (id === 't1' ? t1 : id === 't2' ? t2 : null),
    resolveGStreamerLocation: async loc => ({path: loc.path, uri: pathToFileURL(loc.path).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  };
  const realHandlers = createHandlers({library: libStub, localEngine: service, coordinator: coord, persistUIState: true, emit: () => {}});
  const workRes = await realHandlers['player:play']({source: 'local', trackId: 't2', workMode: 'from-current', endLatch: 'work'});
  assert.equal(workRes.currentTrack.id, 't2');
  assert.equal(workRes.endLatch.mode, 'work');

  // P1-08 & P1-N02: v2 work bookmark resolves positively WITH library.list() AND migrates cleanly on relocation
  const bmDir = await tempDir(t, 'still-v16-bm-pos-');
  const bm = createResumeBookmark({dataDir: bmDir, persistUIState: true});
  const unit = resolveWorkUnit([t1, t2], 1);
  const ctx = buildBookmarkListeningContext(unit, {currentIndex: 1, endMode: 'work'});
  const seg2 = {path: file2, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'};
  await bm.observe({source: 'local', state: 'paused', track: t2, segment: seg2, position: 15, duration: 7200, listeningContext: ctx}, 'pause');
  await bm.drain();
  const positive = await bm.resolve(libStub);
  assert.equal(positive.contextDegraded, false);
  assert.equal(positive.listeningContext.tracks.length, 2);
  assert.equal(positive.listeningContext.endMode, 'work');

  const snap = await bm.migrationSnapshot();
  const relocatedTrack = {...t2, id: 't2-relocated'};
  const mig = await bm.migrate({id: 'mig-1', old: snap.bookmark}, {
    verifyBookmarkMigration: async () => ({track: relocatedTrack, segment: seg2})
  });
  assert.deepEqual(mig, {done: true, migrated: true});
  const afterMig = await bm.migrationSnapshot();
  assert.equal(afterMig.bookmark.trackId, 't2-relocated');

  // P1-07: batch A -> empty B -> C preserves single-concurrency <= 1
  let activeAnalyze = 0, peakAnalyze = 0;
  let releaseA;
  const gateA = new Promise(r => { releaseA = r; });
  let aEntered;
  const aStarted = new Promise(r => { aEntered = r; });
  const batch = createHifiBatchService({
    library: libStub,
    analysis: {
      analyze: async (seg, opts) => {
        activeAnalyze++;
        peakAnalyze = Math.max(peakAnalyze, activeAnalyze);
        try {
          if (seg.trackId === 't1') {
            aEntered();
            await gateA;
            if (opts.signal?.aborted) throw Object.assign(new Error('aborted'), {code: 'ERR_HIFI_CANCELLED'});
          }
          return {ok: true};
        } finally { activeAnalyze--; }
      }
    }
  });
  batch.start({trackIds: ['t1']});
  await aStarted;
  batch.start({trackIds: ['nonexistent-id']}); // empty targets must not break tailWork serialization
  batch.start({trackIds: ['t2']});
  await new Promise(r => setTimeout(r, 15));
  assert.equal(peakAnalyze, 1);
  releaseA();
  await batch.waitForIdle();
  assert.equal(peakAnalyze, 1);
  assert.equal(batch.state().status, 'completed');
  await batch.close();
});

test('Codex P2-04: queryQuality aggregates clipping-risk (incl. clippedSamples) & pre-emphasis across whole edition in query_only SQLite', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE analysis_result(kind TEXT, request_key TEXT, algorithm_version TEXT, helper_identity TEXT,
      profile_hash TEXT, result_json TEXT, measured_at TEXT, PRIMARY KEY(kind, request_key)) STRICT;
    CREATE TABLE quality_track(track_id TEXT PRIMARY KEY, edition_key TEXT, identity_hash TEXT, cover_width INTEGER,
      cover_height INTEGER, has_cover INTEGER, year INTEGER, lufs REAL, true_peak REAL, analysis_key TEXT, updated_at TEXT,
      analysis_kind TEXT, dr_score REAL, plr REAL) STRICT;
    CREATE VIEW quality_track_flags AS SELECT track_id, edition_key, NOT has_cover AS missingCover,
      (has_cover AND coalesce(min(cover_width, cover_height) < 500, 0)) AS smallCover,
      (year IS NULL) AS missingYear, EXISTS(SELECT 1 FROM analysis_result r WHERE r.kind=quality_track.analysis_kind
        AND r.request_key=quality_track.analysis_key AND r.algorithm_version='still-pcm-analysis-v2') AS measured FROM quality_track;
    CREATE VIEW quality_edition AS SELECT * FROM (
      SELECT track_id, edition_key, max(missingCover) OVER ed AS missingCover, max(smallCover) OVER ed AS smallCover,
        max(missingYear) OVER ed AS missingYear, max(measured) OVER ed AS measured,
        row_number() OVER (PARTITION BY edition_key ORDER BY measured DESC, track_id) AS rank
      FROM quality_track_flags WINDOW ed AS (PARTITION BY edition_key)
    ) WHERE rank=1;
    CREATE TEMP TABLE current_track(track_id TEXT PRIMARY KEY, position INTEGER, title TEXT, artist TEXT, album TEXT,
      coverUrl TEXT, coverThumbnailUrl TEXT, isDsd INTEGER, range_hash TEXT, disc INTEGER, number INTEGER, playable INTEGER, pre_pending INTEGER) STRICT;
  `);
  db.prepare(`INSERT INTO analysis_result VALUES('track','k2','still-pcm-analysis-v2','h','p','{"clippedSamples":5}','2026-01-01T00:00:00Z')`).run();
  db.prepare(`INSERT INTO quality_track VALUES('t1','ed1','i1',1000,1000,1,2020,-14,-1.0,NULL,'2026-01-01',NULL,12.5,11.0)`).run();
  db.prepare(`INSERT INTO quality_track VALUES('t2','ed1','i2',1000,1000,1,2020,-10,-0.2,'k2','2026-01-01','track',8.2,7.0)`).run();
  db.prepare(`INSERT INTO current_track VALUES('t1',0,'T1','A','Alb','u','tu',0,'r1',1,1,1,0)`).run();
  db.prepare(`INSERT INTO current_track VALUES('t2',1,'T2','A','Alb','u','tu',0,'r2',1,2,1,1)`).run();
  db.exec('PRAGMA query_only=ON');

  const edRes = queryQuality(db, {scope: 'editions', filter: 'clipping-risk'}, () => false);
  assert.equal(edRes.metricId, DR_METRIC_ID);
  assert.equal(edRes.total, 1);
  assert.equal(edRes.summary.clippingRisk, 1);
  assert.equal(edRes.summary.preEmphasisPending, 1);
  assert.ok(edRes.items[0].issues.includes('clipping-risk'));
  assert.ok(edRes.items[0].issues.includes('pre-emphasis'));

  const drSorted = queryQuality(db, {scope: 'tracks', sort: 'dr'}, () => false);
  assert.deepEqual(drSorted.items.map(i => i.trackId), ['t1', 't2']);
  db.close();
});

test('Final P1-03 & P1-07 races: omitted-gen recoverPaused cannot cancel pending play; delayed-abort batch auto-resumes; desktop controls sync batch', async t => {
  const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
  const {createDesktopPlaybackCallbacks} = require('../src/main/main');
  const dir = await tempDir(t, 'still-v16-final-races-');
  const file1 = path.join(dir, 'a.flac');
  const file2 = path.join(dir, 'b.flac');
  await fsp.writeFile(file1, 'flac1');
  await fsp.writeFile(file2, 'flac2');

  const native = makeFaultableNative({supportedRates: [44100, 96000]});
  const service = createGStreamerService({
    dataDir: dir, executable: process.execPath, spawnImpl: native.spawnImpl,
    analysis: makeFilteredAnalysis(),
    resolveLocation: async loc => ({path: loc.path, uri: pathToFileURL(loc.path).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dac1');
  const peq = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'P', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 1, q: 1}]}
  });
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: peq.id, profileName: 'Desk'});
  await service.setAudioPreferences({rateRule: {deviceId: 'wasapi:dac1', sourceRate: 44100, mode: 'fixed', targetRate: 96000}});

  const t1 = {id: 't1', assetId: 'a1', path: file1, subsong: 0, title: 'A', sampleRate: 44100, channels: 2, duration: 120, valid: true, supported: true};
  const t2 = {id: 't2', assetId: 'a2', path: file2, subsong: 0, title: 'B', sampleRate: 44100, channels: 2, duration: 120, valid: true, supported: true};

  let releasePlayPrepare;
  const playPrepareGate = new Promise(r => { releasePlayPrepare = r; });
  let prepareEntered;
  const prepareReady = new Promise(r => { prepareEntered = r; });
  const coord = createPlaybackCoordinator({engines: {local: service}});
  await coord.play({source: 'local', prepare: () => ({locations: [t1]})});
  await coord.command('pause');
  const pausedState = await coord.getState();

  // P1-03: Start a new play whose prepare() awaits async library lookup;
  // omitted-generation and holdGeneration-only keep-paused must be rejected WITHOUT cancelling the new play!
  const newPlay = coord.play({
    source: 'local',
    prepare: async () => { prepareEntered(); await playPrepareGate; return {locations: [t2]}; }
  });
  await prepareReady;
  await assert.rejects(() => coord.recoverPaused({action: 'keep-paused'}), {code: 'STILL_CONTEXT_CHANGED'});
  await assert.rejects(() => coord.recoverPaused({action: 'keep-paused', holdGeneration: pausedState.holdGeneration}), {code: 'STILL_CONTEXT_CHANGED'});
  releasePlayPrepare();
  const played = await newPlay;
  assert.equal(played.state, 'playing');
  assert.equal(played.currentTrack.id, 't2');
  await coord.command('stop');

  // P1-07 Race 1 + Race 2: delayed-abort auto-resume + desktop media controls yield & resume
  let exclusiveReleaseGate;
  const delayedAbortGate = new Promise(r => { exclusiveReleaseGate = r; });
  let firstStartedResolve;
  const firstStarted = new Promise(r => { firstStartedResolve = r; });
  let abortedSignals = 0;
  let blockFirst = true;
  const batchAnalysis = {
    analyze: async (seg, opts) => {
      if (seg.trackId === 't1' && blockFirst) {
        blockFirst = false;
        firstStartedResolve();
        await delayedAbortGate;
        if (opts.signal?.aborted) {
          abortedSignals++;
          throw Object.assign(new Error('aborted'), {code: 'ERR_HIFI_CANCELLED'});
        }
      }
      return {ok: true};
    }
  };
  const libStub = {
    list: () => ({tracks: [t1, t2], playlists: [], folders: [], status: {readOnly: false}}),
    getSnapshotState: () => ({revision: 1}),
    getStatus: () => ({readOnly: false, recovered: false}),
    getTrack: async id => (id === 't1' ? t1 : t2),
    resolveGStreamerLocation: async loc => ({path: loc.path, uri: pathToFileURL(loc.path).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  };
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: false, presetId: peq.id, profileName: 'Desk'});
  await service.setAudioPreferences({rateRule: {deviceId: 'wasapi:dac1', sourceRate: 44100, mode: 'off'}});
  const handlers = createHandlers({
    library: libStub, localEngine: service, coordinator: coord, hifiAnalysis: batchAnalysis,
    persistUIState: true, emit: () => {}
  });
  t.after(() => handlers.closePlaybackContext());

  // Play & pause first so desktop control can resume exclusive playback
  await coord.play({source: 'local', prepare: () => ({locations: [t1]})});
  await coord.command('pause');
  const genPaused = coord.currentGeneration();

  // Start batch while paused/released; then desktop control resumes exclusive playback -> must abort batch!
  handlers.hifiBatchService.start({trackIds: ['t1']});
  await firstStarted;
  const desktopCbs = createDesktopPlaybackCallbacks({coordinator: coord});
  await desktopCbs.performAction({action: 'play', source: 'local', generation: genPaused});
  assert.equal(service.isExclusiveActive(), true);

  // Stop via desktop control BEFORE delayed abort finishes unwinding -> batch must auto-resume & complete!
  await desktopCbs.performAction({action: 'stop', source: 'local', generation: coord.currentGeneration()});
  assert.equal(service.isExclusiveActive(), false);
  exclusiveReleaseGate();
  await new Promise(r => setTimeout(r, 30));
  await handlers.hifiBatchService.waitForIdle();
  assert.equal(abortedSignals, 1);
  assert.equal(handlers.hifiBatchService.state().status, 'completed');
  assert.equal(handlers.hifiBatchService.state().completed, 1);

  // Natural EOS on final exclusive track (no next track, no external control) auto-resumes yielded batch via onUpdate
  let syncCb = () => {};
  const eosNative = makeFaultableNative({supportedRates: [44100, 96000]});
  const eosService = createGStreamerService({
    dataDir: await tempDir(t, 'still-v16-eos-batch-'),
    executable: process.execPath,
    spawnImpl: eosNative.spawnImpl,
    analysis: makeFilteredAnalysis(),
    resolveLocation: async loc => ({path: loc.path, uri: pathToFileURL(loc.path).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'}),
    onUpdate: () => syncCb()
  });
  t.after(() => eosService.close());
  await eosService.initialize();
  await eosService.selectOutput('wasapi:dac1');
  const eosCoord = createPlaybackCoordinator({engines: {local: eosService}});
  let eosAnalyzeCount = 0;
  let eosFirstEntered;
  const eosFirstReady = new Promise(r => { eosFirstEntered = r; });
  let eosBlockFirst = true;
  const eosHandlers = createHandlers({
    library: libStub,
    localEngine: eosService,
    coordinator: eosCoord,
    hifiAnalysis: {
      analyze: async (seg, opts) => {
        if (seg.trackId === 't1' && eosBlockFirst) {
          eosBlockFirst = false;
          eosFirstEntered();
          await new Promise((_res, reject) => {
            opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {code: 'ERR_HIFI_CANCELLED'})), {once: true});
          });
        }
        eosAnalyzeCount++;
        return {ok: true};
      }
    },
    persistUIState: true,
    emit: () => {}
  });
  t.after(() => eosHandlers.closePlaybackContext());
  syncCb = () => eosHandlers.hifiBatchService.syncExclusiveState();

  eosHandlers.hifiBatchService.start({trackIds: ['t1']});
  await eosFirstReady;
  await eosCoord.play({source: 'local', prepare: () => ({locations: [t1]})});
  await eosHandlers.hifiBatchService.waitForIdle();
  assert.equal(eosHandlers.hifiBatchService.state().status, 'yielded');
  assert.equal(eosHandlers.hifiBatchService.state().remaining, 1);

  // Emit natural EOS ('end') from native child with zero external control calls
  eosNative.children[0].stdout.write(JSON.stringify({
    event: 'end', token: 1, epoch: 2, state: 'stopped', positionNs: 120 * NS, durationNs: 120 * NS, released: true
  }) + '\n');
  for (let i = 0; i < 20 && eosHandlers.hifiBatchService.state().status !== 'completed'; i++) {
    await new Promise(r => setTimeout(r, 15));
  }
  await eosHandlers.hifiBatchService.waitForIdle();
  assert.equal(eosService.isExclusiveActive(), false);
  assert.equal(eosHandlers.hifiBatchService.state().status, 'completed');
  assert.equal(eosAnalyzeCount, 1);
});
