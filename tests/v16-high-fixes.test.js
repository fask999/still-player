'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {PassThrough, Writable} = require('node:stream');
const test = require('node:test');
const {pathToFileURL} = require('node:url');

const {createGStreamerService} = require('../src/main/gstreamer');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {createContinuousPeakEvidenceResolver} = require('../src/main/continuity-planner');
const {hasCrossBoundaryPeakEvidence} = require('../src/main/hifi-pcm-policy');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');
const {snapshot} = require('../src/main/hifi-report');
const {buildEditionComparison} = require('../src/main/edition-comparison');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {queryQuality} = require('../src/main/quality-query');

const NS = 1e9;

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

function makeNativeMock({
  dacId = 'wasapi:dac1',
  supportedRates = [44100, 96000],
  stopPositionNs = 12 * NS,
  openPositionNs = 5 * NS
} = {}) {
  const opens = [];
  const commands = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 8801;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let exited = false;
    const emitExit = (code = 0, signal = null) => {
      if (exited) return;
      exited = true;
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    };
    child.kill = () => emitExit(0, null);
    let epoch = 0, token = 0, state = 'stopped', posNs = 0, durNs = 120 * NS, released = true, lastSignalPath = null;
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
          commands.push({cmd, args});
          if (cmd === 'hello') {
            send(JSON.stringify({
              id, ok: true, protocol: 1, gstreamerVersion: '1.28.9',
              capabilities: {
                signalPath: true, contiguousCue: true, gapless: true, gaplessRefill: true,
                precisionPolicy: 1, submittedSignalPath: 1, outputHealth: 1, hifiAnalysis: 1,
                pcmProcessing: 1, dsdTransport: 1, dspGapless: 1, abLoop: 1,
                pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1
              }
            }));
          } else if (cmd === 'outputs') {
            send(JSON.stringify({
              id, ok: true,
              outputs: [
                {id: 'default', name: 'Default', mode: 'default', device: null, exclusive: false},
                {id: dacId, name: 'Mock DAC', mode: 'wasapi-exclusive', device: 'dev1', exclusive: true, supportedRates}
              ]
            }));
          } else if (cmd === 'open') {
            opens.push(args);
            token = Number(args[0]);
            epoch += 1;
            state = 'playing';
            posNs = Math.max(Number(args[2]) || 0, openPositionNs);
            const vol = Number(args[5]);
            released = false;
            lastSignalPath = {
              mode: 'wasapi-exclusive',
              source: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
              output: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
              hardware: null,
              volume: Number.isFinite(vol) ? vol : 1
            };
            send(JSON.stringify({
              id, ok: true, token, epoch, state, positionNs: posNs, durationNs: durNs, released,
              signalPath: lastSignalPath
            }));
          } else if (cmd === 'stop' || cmd === 'quit') {
            epoch += 1;
            state = 'stopped';
            released = true;
            posNs = stopPositionNs;
            lastSignalPath = null;
            send(JSON.stringify({
              id, ok: true, token, epoch, state, positionNs: stopPositionNs, durationNs: durNs, released, signalPath: null
            }));
            if (cmd === 'quit') setImmediate(() => emitExit(0, null));
          } else {
            send(JSON.stringify({
              id, ok: true, token, epoch, state, positionNs: posNs, durationNs: durNs, released, signalPath: lastSignalPath
            }));
          }
        }
        cb();
      }
    });
    return child;
  };
  return {spawnImpl, opens, commands};
}

function makeFilteredAnalysis({rate = 44100, totalFrames = 44100 * 120} = {}) {
  return {
    async probe() {
      return {
        source: {rate, channels: 2, layout: ['FL', 'FR'], container: 'flac', totalFrames},
        range: {frames: totalFrames}
      };
    },
    async analyze(_seg, options = {}) {
      const isCross = options?.dsp?.targetRate != null;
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
          {frame: rate * 10, stateBase64: Buffer.alloc(16, 2).toString('base64')}
        ]
      };
    }
  };
}

test('F-01: disabling PEQ, deleting preset, or switching deemphasisPolicy while paused allows normal resume', async t => {
  const dir = await tempDir(t, 'still-f01-');
  const file = path.join(dir, 'track.flac');
  await fsp.writeFile(file, 'flac');
  const native = makeNativeMock();
  const service = createGStreamerService({
    dataDir: dir,
    executable: process.execPath,
    spawnImpl: native.spawnImpl,
    analysis: makeFilteredAnalysis(),
    resolveLocation: async () => ({path: file, uri: pathToFileURL(file).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dac1');

  const preset = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'Warm', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1}]}
  });
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: preset.id, profileName: 'Desk'});

  const track = {
    id: 't1', path: file, subsong: 0, sampleRate: 44100, channels: 2, duration: 120,
    preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}
  };

  // Case 1: disable PEQ while paused -> normal resume succeeds without PCM_PEAK_EVIDENCE_REQUIRED
  await service.play([track]);
  await service.pause();
  const bindRes = await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: false, presetId: preset.id, profileName: 'Desk', applyNow: true});
  assert.equal(bindRes.applied, false);
  assert.equal(bindRes.reason, 'paused-next-resume');
  const resumed1 = await service.resume();
  assert.equal(resumed1.state, 'playing');

  // Case 2: delete active PEQ preset while paused -> normal resume succeeds
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: preset.id, profileName: 'Desk'});
  await service.play([track]);
  await service.pause();
  await service.peqSave({action: 'delete-preset', presetId: preset.id});
  const resumed2 = await service.resume();
  assert.equal(resumed2.state, 'playing');

  // Case 3: switch deemphasisPolicy from confirmed-apply to detect-only while paused -> normal resume succeeds
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.play([track]);
  await service.pause();
  await service.setAudioPreferences({deemphasisPolicy: 'detect-only'});
  const resumed3 = await service.resume();
  assert.equal(resumed3.state, 'playing');
});

test('F-02: peqSave applyNow routes through PlaybackCoordinator, uses releasedClock post-stop position, and preserves active ABX', async t => {
  const dir = await tempDir(t, 'still-f02-');
  const file = path.join(dir, 'track.flac');
  await fsp.writeFile(file, 'flac');
  const native = makeNativeMock({openPositionNs: 5 * NS, stopPositionNs: 37 * NS});
  let abxIsActive = false;
  const service = createGStreamerService({
    dataDir: dir,
    executable: process.execPath,
    spawnImpl: native.spawnImpl,
    analysis: makeFilteredAnalysis(),
    abxActive: () => abxIsActive,
    resolveLocation: async () => ({path: file, uri: pathToFileURL(file).href, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
  });
  t.after(() => service.close());

  let preemptCalls = 0;
  const coordinator = createPlaybackCoordinator({
    engines: {local: service},
    preemptPreview: async () => {
      preemptCalls += 1;
      return {released: true};
    }
  });
  const exclusivePhases = [];
  coordinator.addExclusiveListener(phase => exclusivePhases.push(phase));

  const events = [];
  const handlers = createHandlers({
    coordinator,
    localEngine: service,
    library: {
      list: () => ({tracks: []}),
      getStatus: () => ({readOnly: false, recovered: false})
    },
    emit: (name, payload) => events.push({name, payload}),
    peqEnabled: true,
    persistUIState: true,
    dataDir: dir
  });
  t.after(() => handlers.closePlaybackContext());

  await service.initialize();
  await service.selectOutput('wasapi:dac1');
  const preset = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'LivePEQ', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1}]}
  });
  const track = {id: 't1', path: file, subsong: 0, sampleRate: 44100, channels: 2, duration: 120};
  await coordinator.play({input: [track]});

  const genBefore = coordinator.currentGeneration();
  exclusivePhases.length = 0;
  preemptCalls = 0;
  events.length = 0;

  // Bind + applyNow via IPC handler: must go through coordinator, bump generation, preempt preview,
  // notify exclusive listeners, emit player state, and reopen using stop ACK position (37s, not stale 5s).
  const res = await handlers['audio:peqSave']({
    action: 'bind-device',
    deviceId: 'wasapi:dac1',
    enabled: true,
    presetId: preset.id,
    profileName: 'Desk',
    applyNow: true
  });
  assert.equal(res.applied, true);
  assert.equal(res.reason, 'reopened-at-position');
  assert.ok(coordinator.currentGeneration() > genBefore);
  assert.equal(preemptCalls, 1);
  assert.deepEqual(exclusivePhases, ['before-acquire', 'settled']);
  assert.ok(events.some(e => e.name === 'player'));
  // Last open command should start from checkpoint at 10s (derived from post-stop 37s, not 0s from stale 5s)
  const lastOpen = native.opens.at(-1);
  assert.equal(Number(lastOpen[2]), 10 * NS);

  // When ABX preview lease is active, peqSave(applyNow) must NOT preempt preview and must return abx-active.
  const releaseLease = await coordinator.acquirePreview({leaseId: 'abx-1'});
  abxIsActive = true;
  preemptCalls = 0;
  const abxRes = await handlers['audio:peqSave']({
    action: 'bind-device',
    deviceId: 'wasapi:dac1',
    enabled: false,
    presetId: preset.id,
    profileName: 'Desk',
    applyNow: true
  });
  assert.equal(abxRes.applied, false);
  assert.equal(abxRes.reason, 'abx-active');
  assert.equal(preemptCalls, 0);
  abxIsActive = false;
  releaseLease();
});

test('F-03: recoverPaused never resurrects pausedHold after STILL_CONTEXT_CHANGED witness mismatch', async t => {
  const dir = await tempDir(t, 'still-f03-');
  const file = path.join(dir, 'track.flac');
  await fsp.writeFile(file, 'flac');
  let witness = '1:2:3:4:5';
  const native = makeNativeMock({supportedRates: [96000]});
  const service = createGStreamerService({
    dataDir: dir,
    executable: process.execPath,
    spawnImpl: native.spawnImpl,
    analysis: makeFilteredAnalysis(),
    resolveLocation: async () => ({path: file, uri: pathToFileURL(file).href, startNs: 0, stopNs: -1, witness})
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dac1');
  const preset = await service.peqSave({
    action: 'save-preset',
    preset: {name: 'P', preampDb: -2, bands: [{type: 'PK', fc: 1000, gainDb: 2, q: 1}]}
  });
  await service.peqSave({action: 'bind-device', deviceId: 'wasapi:dac1', enabled: true, presetId: preset.id, profileName: 'Desk'});
  await service.setAudioPreferences({rateRule: {deviceId: 'wasapi:dac1', sourceRate: 44100, mode: 'fixed', targetRate: 96000}});

  const track = {id: 't1', path: file, subsong: 0, sampleRate: 44100, channels: 2, duration: 120};
  await service.play([track]);
  const paused = await service.pause();
  assert.ok(paused.holdGeneration >= 1);

  // Underlying file witness changes while paused
  witness = '9:9:9:9:9';
  await assert.rejects(
    () => service.recoverPaused({action: 'restart-filtered', holdGeneration: paused.holdGeneration}),
    {code: 'STILL_CONTEXT_CHANGED'}
  );

  // pausedHold MUST remain cleared (not resurrected!)
  const after = await service.getState();
  assert.equal(after.holdGeneration ?? null, null);
  assert.equal(after.state, 'stopped');
  await assert.rejects(
    () => service.recoverPaused({action: 'keep-paused'}),
    {code: 'STILL_CONTEXT_CHANGED'}
  );
});

test('F-04: createContinuousPeakEvidenceResolver accepts trailing CUE segment with stopNs === -1', async () => {
  const seenSegments = [];
  const resolver = createContinuousPeakEvidenceResolver({
    env: {STILL_CONTINUOUS_SRC_CUE: '1'},
    analysis: {
      async analyze(seg) {
        seenSegments.push(seg);
        return {truePeakDbtp: -1.8};
      }
    }
  });
  const segments = [
    {
      path: 'D:\\Music\\album.flac',
      uri: 'file:///D:/Music/album.flac',
      witness: '1:2:3:4:5',
      startNs: 0,
      stopNs: 60 * NS,
      sampleRange: {sampleRate: 44100, startSample: 0, stopSample: 44100 * 60}
    },
    {
      path: 'D:\\Music\\album.flac',
      uri: 'file:///D:/Music/album.flac',
      witness: '1:2:3:4:5',
      startNs: 60 * NS,
      stopNs: -1,
      sampleRange: {sampleRate: 44100, startSample: 44100 * 60, stopSample: 44100 * 125}
    }
  ];
  const pcmPolicy = {
    active: true,
    hasFilter: false,
    rate: {sourceRate: 44100, targetRate: 96000, quality: 'high'},
    loudness: {status: 'off'}
  };
  const evidence = await resolver({
    segments,
    pcmPolicy,
    sourceRate: 44100,
    sourceLayout: ['FL', 'FR']
  });
  assert.ok(evidence, 'expected valid whole-span peak evidence for trailing CUE track');
  assert.equal(evidence.stopNs, -1);
  assert.equal(seenSegments.length, 1);
  assert.equal(seenSegments[0].stopNs, -1);
  assert.equal(hasCrossBoundaryPeakEvidence({
    pcmPolicy,
    segments,
    sourceRate: 44100,
    sourceLayout: ['FL', 'FR'],
    evidence
  }), true);
});

test('F-05: main.js registers hifiBatchService.close() in fatalServices and awaits drain before closeReadServices()', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(mainSrc, /hifiBatchService\s*=\s*handlers\.hifiBatchService/);
  assert.match(mainSrc, /fatalServices\.push\(\(\)\s*=>\s*hifiBatchService\.close\(\)\)/);
  assert.match(mainSrc, /const\s+hifiBatchDone\s*=\s*typeof\s+hifiBatchService\?\.close\s*===\s*'function'\s*\?\s*hifiBatchService\.close\(\)\s*:\s*Promise\.resolve\(\)/);
  assert.match(mainSrc, /Promise\.allSettled\(\[hifiBatchDone,\s*waveformDone\]\)\.then\(\(\)\s*=>\s*waitForShutdownServices\(closePlaybackContext\(\),\s*closeReadServices\(\)\)\)/);
  // Ensure before-quit does NOT invoke fire-and-forget closePlaybackContext() prior to beginShutdown()
  const beforeQuitIdx = mainSrc.indexOf("app.on('before-quit'");
  const beforeQuitSlice = mainSrc.slice(beforeQuitIdx, beforeQuitIdx + 600);
  assert.equal(beforeQuitSlice.includes('closePlaybackContext()'), false);
});

test('F-06: attachRecoveryGen and selectionToken catch preserve coordinator-bound error.generation', async t => {
  const dir = await tempDir(t, 'still-f06-');
  let currentGen = 12;
  const fakePlayback = {
    currentGeneration: () => currentGen,
    getState: async () => ({available: true, state: 'playing', generation: currentGen}),
    command: async () => {
      currentGen = 15; // Newer command bumped generation before catch microtask runs
      const err = Object.assign(new Error('reopen required'), {
        code: 'PCM_SEEK_REOPEN_REQUIRED',
        generation: 12,
        holdGeneration: 3,
        recoveryOptions: [{id: 'keep-paused', label: '保持暂停'}]
      });
      throw err;
    },
    commandForCurrentSource: async () => {
      currentGen = 20;
      const err = Object.assign(new Error('unverified combination'), {
        code: 'ERR_PCM_COMBINATION_UNVERIFIED',
        generation: 15
      });
      throw err;
    }
  };
  const handlers = createHandlers({
    coordinator: fakePlayback,
    localEngine: {
      getInfo: () => ({available: true}),
      capabilities: () => ({playback: true, seek: true, hifiAnalysis: 1})
    },
    library: {list: () => ({tracks: []}), getStatus: () => ({readOnly: false, recovered: false})},
    dataDir: dir,
    persistUIState: true
  });
  t.after(() => handlers.closePlaybackContext());

  const seekRes = await invokeSafely(handlers['player:seek'], {position: 10});
  assert.equal(seekRes.ok, false);
  assert.equal(seekRes.code, 'PCM_SEEK_REOPEN_REQUIRED');
  assert.equal(seekRes.generation, 12, 'must preserve exact coordinator generation 12 instead of overwriting with 15');

  const playRes = await invokeSafely(handlers['player:play'], {
    source: 'local',
    selectionToken: 'local-select:' + 'a'.repeat(64),
    itemIndex: 0,
    generation: 15
  });
  assert.equal(playRes.ok, false);
  assert.equal(playRes.code, 'ERR_PCM_COMBINATION_UNVERIFIED');
  assert.equal(playRes.generation, 15, 'must preserve exact generation 15 instead of overwriting with 20');
});

test('F-07: compareSnapshot preserves historical, stale, and fromPersistedCache flags', () => {
  const snap = snapshot('compare', {
    algorithmVersion: 'still-pcm-analysis-v1',
    status: 'different',
    historical: true,
    stale: true,
    fromPersistedCache: true,
    offsetFrames: 0,
    overlapFrames: 44100,
    differingFrames: 10,
    differingSamples: 20,
    peakDifference: 0.01,
    rmsDifference: 0.001
  }, 'A vs B', ['A', 'B']);
  assert.equal(snap.kind, 'compare');
  assert.equal(snap.historical, true);
  assert.equal(snap.stale, true);
  assert.equal(snap.fromPersistedCache, true);
});

test('F-08: orphaned quality_track scalars without backing analysis_result are never measuredCurrent', async t => {
  // Unit check on buildEditionComparison with algorithmVersion: null
  const t1 = {id: 'a1', title: 'T1', discNumber: 1, trackNumber: 1, duration: 100, editionKey: 'edA'};
  const t2 = {id: 'b1', title: 'T1', discNumber: 1, trackNumber: 1, duration: 100, editionKey: 'edB'};
  const cmp = buildEditionComparison({
    leftEditionKey: 'edA',
    rightEditionKey: 'edB',
    leftTracks: [t1],
    rightTracks: [t2],
    trackMetricsById: {
      a1: {lufs: -14, truePeak: -1, drScore: 10, algorithmVersion: null, stale: false, historical: false},
      b1: {lufs: -12, truePeak: -0.5, drScore: 8, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false}
    }
  });
  assert.equal(cmp.rows[0].left.measuredCurrent, false);
  assert.equal(cmp.rows[0].left.measuredHistorical, true);
  assert.equal(cmp.rows[0].right.measuredCurrent, true);
  assert.equal(cmp.rows[0].deltas.lufs, null);

  // Worker check via real AnalysisStore SQLite DB with orphaned quality_track row
  const dir = await tempDir(t, 'still-f08-');
  const orphanTrack = {
    id: 'orphan-1', title: 'Orphan', artist: 'Art', album: 'Alb',
    editionKey: 'ed-orphan', valid: true, supported: true,
    discNumber: 1, trackNumber: 1, path: path.join(dir, 'a.flac'), subsong: 0,
    _sourceIdentity: '1:2:3:4:5', _analysisRange: {startNs: 0, stopNs: -1}
  };
  const store = createAnalysisStore({dataDir: dir, persistUIState: true});
  try {
    await store.project(new Map([['orphan-1', orphanTrack]]), null, 1);
  } finally {
    await store.close();
  }

  const dbFile = (await fsp.readdir(dir)).find(f => f.endsWith('.sqlite') || f.endsWith('.db'));
  assert.ok(dbFile, 'expected persisted analysis SQLite database');
  const rawDb = new DatabaseSync(path.join(dir, dbFile));
  rawDb.prepare('UPDATE quality_track SET lufs = -13.5, true_peak = -0.8, dr_score = 9.2, plr = 12.7 WHERE track_id = ?').run('orphan-1');
  rawDb.close();

  const store2 = createAnalysisStore({dataDir: dir, persistUIState: true});
  try {
    await store2.project(new Map([['orphan-1', orphanTrack]]), null, 2);
    const metrics = await store2.editionMetrics(['ed-orphan']);
    assert.equal(metrics.tracks['orphan-1'].algorithmVersion, null);
    assert.equal(metrics.tracks['orphan-1'].lufs, null);
    assert.equal(metrics.tracks['orphan-1'].stale, true);
    assert.equal(metrics.tracks['orphan-1'].historical, true);
  } finally {
    await store2.close();
  }
});

test('F-09: queryQuality editions view derives edition PLR, excludes non-v2/stale siblings, and falls back safely on stale albumKey', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE analysis_result(
      kind TEXT, request_key TEXT, algorithm_version TEXT, result_json TEXT, measured_at TEXT,
      PRIMARY KEY(kind, request_key)
    );
    CREATE TABLE analysis_member(
      kind TEXT, request_key TEXT, ordinal INTEGER, track_id TEXT, identity_hash TEXT, range_hash TEXT
    );
    CREATE TABLE quality_track(
      track_id TEXT PRIMARY KEY, edition_key TEXT, identity_hash TEXT,
      analysis_kind TEXT, analysis_key TEXT, lufs REAL, true_peak REAL, dr_score REAL, plr REAL,
      cover_width INTEGER, cover_height INTEGER, year INTEGER
    );
    CREATE TABLE current_track(
      track_id TEXT PRIMARY KEY, position INTEGER, disc INTEGER, number INTEGER,
      title TEXT, album TEXT, artist TEXT, coverUrl TEXT, coverThumbnailUrl TEXT,
      isDsd INTEGER, playable INTEGER, range_hash TEXT, pre_pending INTEGER
    );
    CREATE VIEW quality_track_flags AS
      SELECT track_id, 0 AS missingCover, 0 AS smallCover, 0 AS missingYear,
        CASE WHEN lufs IS NOT NULL THEN 1 ELSE 0 END AS measured
      FROM quality_track;
    CREATE VIEW quality_edition AS
      SELECT min(track_id) AS track_id, 0 AS missingCover, 0 AS smallCover, 0 AS missingYear,
        max(CASE WHEN lufs IS NOT NULL THEN 1 ELSE 0 END) AS measured
      FROM quality_track GROUP BY edition_key;
  `);

  // Edition 1 (2 tracks): track 1 fresh v2 (-14 LUFS, -2 dBTP, DR 12), track 2 stale v1 (clipping +1 dBTP, DR 3),
  // plus valid v2 whole-album (-15 LUFS).
  db.prepare('INSERT INTO analysis_result VALUES (?,?,?,?,?)').run(
    'album', 'alb-ed1', 'still-pcm-analysis-v2',
    JSON.stringify({integratedLufs: -15, tracks: [{clippedSamples: 0}, {clippedSamples: 0}]}),
    '2026-12-31T00:00:00Z'
  );
  db.prepare('INSERT INTO analysis_member VALUES (?,?,?,?,?,?)').run('album', 'alb-ed1', 0, 'e1-t1', 'id1', 'r1');
  db.prepare('INSERT INTO analysis_member VALUES (?,?,?,?,?,?)').run('album', 'alb-ed1', 1, 'e1-t2', 'id2', 'r2');

  db.prepare('INSERT INTO analysis_result VALUES (?,?,?,?,?)').run(
    'track', 'trk-e1-1', 'still-pcm-analysis-v2', JSON.stringify({clippedSamples: 0}), '2026-12-31T00:01:00Z'
  );
  db.prepare('INSERT INTO analysis_member VALUES (?,?,?,?,?,?)').run('track', 'trk-e1-1', 0, 'e1-t1', 'id1', 'r1');

  db.prepare('INSERT INTO analysis_result VALUES (?,?,?,?,?)').run(
    'track', 'trk-e1-2-old', 'still-pcm-analysis-v1', JSON.stringify({clippedSamples: 99}), '2026-12-30T00:00:00Z'
  );
  db.prepare('INSERT INTO analysis_member VALUES (?,?,?,?,?,?)').run('track', 'trk-e1-2-old', 0, 'e1-t2', 'id2', 'r2');

  db.prepare('INSERT INTO quality_track VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'e1-t1', 'ed1', 'id1', 'track', 'trk-e1-1', -14, -2.0, 12, 99.9, 1000, 1000, 2020
  );
  db.prepare('INSERT INTO quality_track VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'e1-t2', 'ed1', 'id2', 'track', 'trk-e1-2-old', -8, 1.5, 3, 9.5, 1000, 1000, 2020
  );
  db.prepare('INSERT INTO current_track VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'e1-t1', 0, 1, 1, 'T1', 'Alb1', 'Art', '', '', 0, 1, 'r1', 0
  );
  db.prepare('INSERT INTO current_track VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'e1-t2', 1, 1, 2, 'T2', 'Alb1', 'Art', '', '', 0, 1, 'r2', 0
  );

  // Edition 2 (1 track): albumKey matches set but isStale('album', ...) reports stale order;
  // track itself has fresh v2 track scan (-11 LUFS, -1 dBTP).
  db.prepare('INSERT INTO analysis_result VALUES (?,?,?,?,?)').run(
    'album', 'alb-ed2', 'still-pcm-analysis-v2', JSON.stringify({integratedLufs: -18}), '2026-12-31T00:00:00Z'
  );
  db.prepare('INSERT INTO analysis_member VALUES (?,?,?,?,?,?)').run('album', 'alb-ed2', 0, 'e2-t1', 'id3', 'r3');
  db.prepare('INSERT INTO analysis_result VALUES (?,?,?,?,?)').run(
    'track', 'trk-e2-1', 'still-pcm-analysis-v2', JSON.stringify({clippedSamples: 0}), '2026-12-31T00:01:00Z'
  );
  db.prepare('INSERT INTO analysis_member VALUES (?,?,?,?,?,?)').run('track', 'trk-e2-1', 0, 'e2-t1', 'id3', 'r3');
  db.prepare('INSERT INTO quality_track VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'e2-t1', 'ed2', 'id3', 'track', 'trk-e2-1', -11, -1.0, 11, 10.0, 1000, 1000, 2021
  );
  db.prepare('INSERT INTO current_track VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'e2-t1', 2, 1, 1, 'Solo', 'Alb2', 'Art', '', '', 0, 1, 'r3', 0
  );

  const res = queryQuality(db, {scope: 'editions', filter: 'all', sort: 'default', limit: 10, cursor: 0}, (kind, key) => {
    if (kind === 'album' && key === 'alb-ed2') return true;
    return false;
  });

  const ed1 = res.items.find(i => i.editionKey === 'ed1');
  assert.ok(ed1);
  assert.equal(ed1.lufs, -15, 'whole-album LUFS should be used');
  assert.equal(ed1.truePeak, -2.0, 'non-v2 sibling truePeak (+1.5) must be excluded');
  assert.equal(ed1.drScore, 12, 'non-v2 sibling DR (3) must be excluded');
  assert.equal(ed1.issues.includes('clipping-risk'), false, 'non-v2 sibling clipping must not leak');
  assert.equal(ed1.plr, 13, 'edition PLR must be derived from edition truePeak - edition LUFS (-2 - (-15) = 13), not single-track 99.9');
  assert.equal(ed1.stale, true, 'edition with non-v2/stale sibling must report stale: true');

  const ed2 = res.items.find(i => i.editionKey === 'ed2');
  assert.ok(ed2);
  assert.equal(ed2.lufs, -11, '1-track edition with stale albumKey must fall back to fresh trackLufs (-11), not stale albumLufs (-18)');
  assert.equal(ed2.plr, 10, 'derived PLR matches fresh trackLufs (-1 - (-11) = 10)');
  assert.equal(ed2.stale, true);

  db.close();
});
