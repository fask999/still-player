'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const {DatabaseSync} = require('node:sqlite');
const {pathToFileURL} = require('node:url');
const test = require('node:test');
const {createBoundaryHealthRing} = require('../src/main/pcm-route-capability');
const {classifyBoundary, buildContinuityPreview} = require('../src/main/continuity-planner');
const {createHifiBatchService} = require('../src/main/hifi-batch');
const {queryQuality} = require('../src/main/quality-query');
const {resolveEditionWorkUnit, compareAuthoritativeTrackOrder, buildBookmarkListeningContext} = require('../src/main/listening-unit');
const {filterAlbumOnlyReplayGain, sanitizeStoredReplayGain, extractReplayGainTags} = require('../src/main/replaygain-tags');
const {parseCue, cueTracks} = require('../src/main/cue-import');
const {validateEditionComparisonInput, buildEditionComparison} = require('../src/main/edition-comparison');
const {createPcmEventDetector} = require('../src/main/pcm-event-detector');
const {truePeakMeter, compareScans, MAX_DIFF_BUCKETS} = require('../src/main/hifi-analysis');
const {snapshot: reportSnapshot} = require('../src/main/hifi-report');
const {formatJournalMarkdown} = require('../src/main/journal-store');
const {createDesktopIntegration} = require('../src/main/desktop-integration');
const {createHandlers} = require('../src/main/ipc-handlers');
const {createGStreamerService} = require('../src/main/gstreamer');
const {createPlaybackCoordinator} = require('../src/main/playback-coordinator');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {createLibraryService} = require('../src/main/library');

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  t.after(() => fsp.rm(dir, {recursive: true, force: true}));
  return dir;
}

test('E1 P0-1: continuity preview preserves missing slots, catches duplicate URI, bit-depth, 101 truncation & stopped PEQ', () => {
  const dac = {id: 'wasapi:dx5', mode: 'wasapi-exclusive'};
  const t16 = {id: 't1', path: '/a.flac', sampleRate: 44100, bitsPerSample: 16, channels: 2, duration: 60};
  const t24 = {id: 't2', path: '/b.flac', sampleRate: 44100, bitsPerSample: 24, channels: 2, duration: 60};

  // [t1, missing, t2] must NOT collapse into adjacent t1 -> t2
  const withMissing = buildContinuityPreview({
    tracks: [t16, {id: 'missing-id', missing: true}, t24],
    output: dac,
    negotiated: {gapless: true}
  });
  assert.equal(withMissing.boundaries.length, 2);
  assert.equal(withMissing.boundaries[0].status, 'blocked');
  assert.equal(withMissing.boundaries[0].reason, 'MISSING_MEMBER');
  assert.equal(withMissing.boundaries[1].reason, 'MISSING_MEMBER');

  // [t1, t1] duplicate URI must require reopen
  const dup = classifyBoundary({from: t16, to: t16, output: dac, negotiated: {gapless: true}});
  assert.equal(dup.status, 'requires-reopen');
  assert.equal(dup.reason, 'DUPLICATE_URI_REOPEN');

  // 16-bit -> 24-bit mismatch
  const bitDiff = classifyBoundary({from: t16, to: t24, output: dac, negotiated: {gapless: true}});
  assert.equal(bitDiff.status, 'requires-reopen');
  assert.equal(bitDiff.reason, 'BIT_DEPTH_CHANGED');

  // Stopped-state configured PEQ triggers FILTERED_CONTINUATION_UNSUPPORTED
  const stoppedPeq = classifyBoundary({
    from: {id: 'c1', path: '/d.cue', subsong: 1, sampleRate: 44100, channels: 2},
    to: {id: 'c2', path: '/d.cue', subsong: 2, sampleRate: 44100, channels: 2},
    output: dac,
    negotiated: {contiguousCue: true},
    peqActive: false,
    peqConfigured: true
  });
  assert.equal(stoppedPeq.status, 'requires-reopen');
  assert.equal(stoppedPeq.reason, 'FILTERED_CONTINUATION_UNSUPPORTED');

  // 101 requestedCount reports truncated: true even when passed pre-sliced 100 tracks
  const trunc = buildContinuityPreview({tracks: [t16, t24], requestedCount: 101});
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.requestedCount, 101);
  assert.equal(typeof trunc.statusCounts.unknown, 'number');

  // .cue pointing to non-analyzable .ape under PCM album loudness is blocked
  const cueApe = classifyBoundary({
    from: {id: 'c1', path: '/d.cue', resolvedPath: '/d.ape', subsong: 1, sampleRate: 44100, channels: 2},
    to: {id: 'c2', path: '/d.cue', resolvedPath: '/d.ape', subsong: 2, sampleRate: 44100, channels: 2},
    output: dac,
    negotiated: {contiguousCue: true, dspGapless: 1},
    pcmPreferences: {loudness: {mode: 'album'}, rateRules: []}
  });
  assert.equal(cueApe.status, 'blocked');
  assert.equal(cueApe.reason, 'FORMAT_NOT_ANALYZABLE');
});

test('E1 P0-2: boundary health ring enforces openedOccurrence identity & rejects fake 0 deltas on identical samples', () => {
  const ring = createBoundaryHealthRing();

  // Different openedOccurrence on the SAME device must NOT compute a delta -> reset
  const crossOpen = ring.record({
    kind: 'open',
    beforeHealth: {outputId: 'wasapi:dx5', openedOccurrence: 'occ-1', sampleSeq: 1, submittedFrames: '9007199254740992', xrunCount: '1'},
    afterHealth: {outputId: 'wasapi:dx5', openedOccurrence: 'occ-2', sampleSeq: 2, submittedFrames: '9007199254740993', xrunCount: '2'}
  });
  assert.equal(crossOpen.observationState, 'reset');
  assert.equal(crossOpen.healthDelta, null);

  // Same sampleSeq (e.g. transition with outputHealth: null retaining old sample) -> pending, NOT fake 0
  const sameSample = ring.record({
    kind: 'transition',
    reusedOutput: true,
    beforeHealth: {outputId: 'wasapi:dx5', openedOccurrence: 'occ-2', sampleSeq: 5, submittedFrames: '1000', xrunCount: '0'},
    afterHealth: {outputId: 'wasapi:dx5', openedOccurrence: 'occ-2', sampleSeq: 5, submittedFrames: '1000', xrunCount: '0'}
  });
  assert.equal(sameSample.observationState, 'pending');
  assert.equal(sameSample.healthDelta, null);

  // Same open + strictly newer sample + > 2^53 BigInt counters -> observed exact delta
  const valid = ring.record({
    kind: 'transition',
    reusedOutput: true,
    beforeHealth: {outputId: 'wasapi:dx5', openedOccurrence: 'occ-2', sampleSeq: 5, submittedFrames: '9007199254740992', xrunCount: '0'},
    afterHealth: {outputId: 'wasapi:dx5', openedOccurrence: 'occ-2', sampleSeq: 6, submittedFrames: '9007199254740995', xrunCount: '0'}
  });
  assert.equal(valid.observationState, 'observed');
  assert.equal(valid.healthDelta.submittedFrames, '3');
  assert.equal(valid.healthDelta.xrunCount, '0');
});

test('E1 P0-3: desktop media command forwards PCM_SEEK_REOPEN_REQUIRED recoveryOptions without auto-recovering', async () => {
  const emitted = [];
  let shortcutCb = null;
  const desktop = createDesktopIntegration({
    settings: {get: () => ({desktop: {globalShortcutsEnabled: true, hotkeyToggle: 'Control+Alt+P', systemMediaControls: false}})},
    globalShortcut: {
      register: (accel, cb) => { if (accel === 'Control+Alt+P') shortcutCb = cb; return true; },
      unregister: () => {},
      isRegistered: () => false
    },
    emit: (ch, val) => emitted.push({ch, val}),
    onError: () => {},
    getPlayer: async () => ({available: true, state: 'paused', source: 'local', generation: 4, playbackOccurrence: 'p1', duration: 200}),
    getSources: async () => ({selectedSource: 'local', sources: {local: {available: true, capabilities: {playback: true}}}}),
    performAction: async () => {
      throw Object.assign(new Error('reopen required'), {
        code: 'PCM_SEEK_REOPEN_REQUIRED',
        holdGeneration: 7,
        generation: 4,
        recoveryOptions: [{id: 'restart-filtered', label: '从头重播'}, {id: 'keep-paused', label: '保持暂停'}]
      });
    }
  });
  assert.ok(typeof shortcutCb === 'function', 'MediaPlayPause shortcut must register');
  shortcutCb();
  await new Promise(r => setTimeout(r, 30));
  const rec = emitted.find(e => e.ch === 'error' && e.val?.code === 'PCM_SEEK_REOPEN_REQUIRED');
  assert.ok(rec, 'media key failure must emit sanitized PCM_SEEK_REOPEN_REQUIRED error event');
  assert.equal(rec.val.holdGeneration, 7);
  assert.equal(rec.val.generation, 4);
  assert.equal(rec.val.recoveryOptions.length, 2);
  await desktop.dispose();
});

test('E1 P0-3 active-seek hold: active filtered cross-rate seek establishes real released pausedHold with holdGeneration', async t => {
  const dir = await tempDir(t, 'still-e1-seek-hold-');
  const wav = path.join(dir, 'track.wav');
  await fsp.writeFile(wav, Buffer.alloc(64));
  let token = 0, epoch = 0;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 4242;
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
            reply({
              token, epoch, state: 'playing', positionNs: Math.max(startNs, 5_000_000_000), durationNs: 180_000_000_000,
              released: false, signalPath: {
                mode: 'wasapi-exclusive',
                source: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
                output: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
                hardware: null, volume: Number.isFinite(vol) ? vol : 0.2
              }
            });
          } else if (cmd === 'stop' || cmd === 'quit') {
            epoch += 1;
            reply({token, epoch, state: 'stopped', positionNs: 10_000_000_000, durationNs: 180_000_000_000, released: true, signalPath: null});
            if (cmd === 'quit') queueMicrotask(() => child.emit('exit', 0, null));
          } else {
            epoch += 1;
            reply({token, epoch, state: 'stopped', positionNs: 10_000_000_000, durationNs: 180_000_000_000, released: true, signalPath: null});
          }
        }
        buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
        cb();
      }
    });
    return child;
  };
  const service = createGStreamerService({
    dataDir: dir,
    executable: process.execPath,
    spawnImpl,
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16, container: 'wave', frames: 44100 * 180}}),
      analyze: async () => ({
        cacheDomain: 'filtered-pcm-v2',
        measurement: {cacheDomain: 'filtered-pcm-v2', scope: 'track'},
        truePeak: 0.5, effectiveTruePeak: 0.5, samplePeak: 0.5, boundaryPeakBound: 0.5, integratedLufs: -16,
        checkpoints: null
      })
    },
    trustedLoudnessCache: {},
    resolveLocation: async () => ({path: wav, uri: pathToFileURL(wav).href, witness: '1:2:64:1000:1000', startNs: 0, stopNs: 180_000_000_000})
  });
  t.after(() => service.close());
  await service.initialize();
  await service.selectOutput('wasapi:dx5');
  await service.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  await service.setAudioPreferences({rateRule: {deviceId: 'wasapi:dx5', sourceRate: 44100, mode: 'fixed', targetRate: 96000}});
  await service.play({
    locations: [{id: 't1', path: wav, subsong: 0, title: 'T1', sampleRate: 44100, channels: 2, codec: 'WAV', duration: 180, preEmphasis: {status: 'detected', override: 'apply', overrideStale: false}}],
    startIndex: 0
  });
  let caught = null;
  try {
    await service.seek(60);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'active cross-rate filtered seek must throw PCM_SEEK_REOPEN_REQUIRED');
  assert.equal(caught.code, 'PCM_SEEK_REOPEN_REQUIRED');
  assert.ok(Number.isSafeInteger(caught.holdGeneration) && caught.holdGeneration >= 1, 'must establish real pausedHold with holdGeneration');
  assert.ok(Array.isArray(caught.recoveryOptions) && caught.recoveryOptions.length >= 3);
  assert.equal(service.canRecoverPaused({action: 'keep-paused', holdGeneration: caught.holdGeneration}), true);
});

test('E2 P0-4: hifi-batch queues on initial exclusive, conserves counts on AbortError/cancel/missing, and resolves CUE backing', async () => {
  let exclusive = true;
  let throwAbort = false;
  const analyzedPaths = [];
  const tracks = [
    {id: 'cue1', path: '/disc.cue', subsong: 1, valid: true, supported: true},
    {id: 't2', path: '/b.flac', subsong: 0, valid: true, supported: true}
  ];
  const batch = createHifiBatchService({
    library: {
      list: () => ({tracks}),
      resolveGStreamerLocation: async loc => ({path: loc.path === '/disc.cue' ? '/disc.flac' : loc.path, startNs: 0, stopNs: -1, witness: '1:2:3:4:5'})
    },
    analysis: {
      analyze: async (seg, opts) => {
        assert.equal(opts.awaitPersistence, true, 'batch must request awaitPersistence');
        if (throwAbort) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        analyzedPaths.push(seg.path);
        return {ok: true};
      }
    },
    isExclusiveActive: () => exclusive
  });

  // 1. Start while exclusive -> MUST create real jobId & queue targets (NOT total: 0!)
  const first = batch.start({trackIds: ['cue1', 't2']});
  assert.equal(first.status, 'yielded');
  assert.ok(first.jobId);
  assert.equal(first.total, 2);
  assert.equal(first.remaining, 2);

  // 2. Cancel while yielded -> MUST return cancelled: true and transition to cancelled with count conservation
  const cancelled = batch.cancel(first.jobId);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.state.status, 'cancelled');
  assert.equal(cancelled.state.total, cancelled.state.completed + cancelled.state.skipped + cancelled.state.failed + cancelled.state.remaining);

  // 3. Start while exclusive, then release -> auto-resumes & analyzes CUE backing .flac
  const second = batch.start({trackIds: ['cue1', 't2']});
  assert.equal(second.status, 'yielded');
  exclusive = false;
  assert.equal(batch.resumeIfIdle(), true);
  await batch.waitForIdle();
  const done = batch.state();
  assert.equal(done.status, 'completed');
  assert.equal(done.completed, 2);
  assert.deepEqual(analyzedPaths, ['/disc.flac', '/b.flac']);

  // 4. Unexpected AbortError without cancel/yield -> MUST count as failed, NOT completed=0/failed=0
  throwAbort = true;
  batch.start({trackIds: ['t2']});
  await batch.waitForIdle();
  const failState = batch.state();
  assert.equal(failState.failed, 1);
  assert.equal(failState.completed, 0);
  assert.equal(failState.total, failState.completed + failState.skipped + failState.failed + failState.remaining);
  await batch.close();
});

test('E2 P0-5: quality-query isolates album clippedSamples by member ordinal & aggregates honest edition metrics', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE analysis_result(kind TEXT, request_key TEXT, algorithm_version TEXT, helper_identity TEXT,
      profile_hash TEXT, result_json TEXT, measured_at TEXT, PRIMARY KEY(kind, request_key)) STRICT;
    CREATE TABLE analysis_member(kind TEXT, request_key TEXT, ordinal INTEGER, track_id TEXT, identity_hash TEXT,
      range_hash TEXT, target_rate INTEGER, PRIMARY KEY(kind, request_key, ordinal)) STRICT;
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
  const albumJson = JSON.stringify({
    integratedLufs: -11.5,
    clippedSamples: 9,
    tracks: [{clippedSamples: 0}, {clippedSamples: 9}]
  });
  db.prepare(`INSERT INTO analysis_result VALUES('album','ak1','still-pcm-analysis-v2','h','p',?,'2026-01-01T00:00:00Z')`).run(albumJson);
  db.prepare(`INSERT INTO analysis_member VALUES('album','ak1',0,'t0','i0','r0',NULL)`).run();
  db.prepare(`INSERT INTO analysis_member VALUES('album','ak1',1,'t1','i1','r1',NULL)`).run();
  db.prepare(`INSERT INTO quality_track VALUES('t0','ed1','i0',1000,1000,1,2020,-20,-3.0,'ak1','2026-01-01','album',14.0,17.0)`).run();
  db.prepare(`INSERT INTO quality_track VALUES('t1','ed1','i1',1000,1000,1,2020,-9,0.5,'ak1','2026-01-01','album',7.0,9.5)`).run();
  db.prepare(`INSERT INTO current_track VALUES('t0',0,'Clean','A','Alb','u','tu',0,'r0',1,1,1,0)`).run();
  db.prepare(`INSERT INTO current_track VALUES('t1',1,'Hot','A','Alb','u','tu',0,'r1',1,2,1,0)`).run();
  db.exec('PRAGMA query_only=ON');

  // Track scope: ONLY t1 is clipping-risk; clean t0 is NOT contaminated by album root clippedSamples=9
  const trackRisk = queryQuality(db, {scope: 'tracks', filter: 'clipping-risk'}, () => false);
  assert.deepEqual(trackRisk.items.map(i => i.trackId), ['t1']);

  // Edition scope: shows album integrated LUFS (-11.5) & worst truePeak (+0.5), NOT clean rep track t0 (-20 / -3.0)
  const edRisk = queryQuality(db, {scope: 'editions', filter: 'clipping-risk'}, () => false);
  assert.equal(edRisk.items.length, 1);
  assert.equal(edRisk.items[0].lufs, -11.5);
  assert.equal(edRisk.items[0].truePeak, 0.5);
  assert.equal(edRisk.items[0].drScore, 7.0);
  assert.equal(edRisk.items[0].measuredCount, 2);
  assert.equal(edRisk.items[0].trackCount, 2);
  db.close();
});

test('E2 P0-6: authoritative work ordering ignores raw insertion order and binds endLatch to play generation', async () => {
  const m2 = {id: 'm2', editionKey: 'ed1', work: 'Sym 9', workComposer: 'Mahler', discNumber: 1, trackNumber: 2, duration: 600};
  const other = {id: 'other', editionKey: 'ed1', work: 'Overture', workComposer: 'Mahler', discNumber: 1, trackNumber: 5, duration: 300};
  const m1 = {id: 'm1', editionKey: 'ed1', work: 'Sym 9', workComposer: 'Mahler', discNumber: 1, trackNumber: 1, duration: 900};
  // Out-of-order raw list: [m2, other, m1]
  const unit = resolveEditionWorkUnit([m2, other, m1], 'm2');
  assert.ok(unit);
  assert.deepEqual(unit.members.map(m => m.trackId), ['m1', 'm2']);
  assert.equal(unit.startIndexInUnit, 1);
  const ctx = buildBookmarkListeningContext(unit, {currentIndex: 1, endMode: 'work'});
  assert.equal(ctx.unitDigest, unit.unitDigest);
  assert.equal(compareAuthoritativeTrackOrder(m1, m2) < 0, true);

  // Generation binding: setEndLatch must receive played.generation (5), NOT a newer global currentGeneration() (6)
  const latchCalls = [];
  let currentGen = 5;
  const handlers = createHandlers({
    library: {
      list: () => ({tracks: [{...m1, path: '/m1.flac', subsong: 0, valid: true, supported: true}, {...m2, path: '/m2.flac', subsong: 0, valid: true, supported: true}], playlists: [], folders: []}),
      getTrack: async id => (id === 'm1' ? {...m1, path: '/m1.flac', subsong: 0, valid: true, supported: true} : {...m2, path: '/m2.flac', subsong: 0, valid: true, supported: true})
    },
    coordinator: {
      play: async ({prepare}) => {
        await prepare({check: () => {}});
        currentGen = 6; // simulate a newer intent advancing global generation before post-play runs
        return {state: 'playing', generation: 5, playbackOccurrence: 'a'.repeat(64)};
      },
      currentGeneration: () => currentGen,
      setEndLatch: async req => { latchCalls.push(req); return {state: 'playing', generation: req.generation}; }
    },
    persistUIState: true
  });
  await handlers['player:play']({source: 'local', trackId: 'm2', workMode: 'work', endLatch: 'work'});
  assert.equal(latchCalls.length, 1);
  assert.equal(latchCalls[0].generation, 5);
});

test('E3 C2 & C3: CUE album-only RG inheritance, stored RG sanitization & INDEX 00 pregap read-only visibility', () => {
  const fullRg = extractReplayGainTags({
    common: {replaygain_track_gain: {dB: -5.1}, replaygain_track_peak: {ratio: 0.99}, replaygain_album_gain: {dB: -7.2}, replaygain_album_peak: {ratio: 0.95}},
    native: {vorbis: [{id: 'R128_TRACK_GAIN', value: '-256'}, {id: 'R128_ALBUM_GAIN', value: '-512'}]}
  });
  const albumOnly = filterAlbumOnlyReplayGain(fullRg);
  assert.equal(albumOnly.scope, 'backing-file-album');
  assert.equal(albumOnly.trackGainDb, null);
  assert.equal(albumOnly.trackPeak, null);
  assert.equal(albumOnly.r128TrackGainDb, null);
  assert.equal(albumOnly.albumGainDb, -7.2);
  assert.equal(albumOnly.albumPeak, 0.95);
  assert.equal(albumOnly.r128AlbumGainDb, -2);

  // Track-only tags yield null for CUE subsongs
  const trackOnly = extractReplayGainTags({common: {replaygain_track_gain: {dB: -4}}});
  assert.equal(filterAlbumOnlyReplayGain(trackOnly), null);

  // Sanitize stored RG preserves valid fields and drops invalid ones
  assert.equal(sanitizeStoredReplayGain(albumOnly).albumGainDb, -7.2);
  assert.equal(sanitizeStoredReplayGain({trackGainDb: 999}), null);

  // C3 INDEX 00 pregap visibility without touching INDEX 01 startFrame/startNs
  const parsed = parseCue([
    'TITLE "Concert"',
    'FILE "disc.flac" WAVE',
    '  TRACK 01 AUDIO',
    '    INDEX 00 00:00:00',
    '    INDEX 01 00:00:32',
    '  TRACK 02 AUDIO',
    '    INDEX 00 03:58:00',
    '    INDEX 01 04:00:00'
  ].join('\n'));
  const tracks = cueTracks(parsed, ref => path.join('/music', ref));
  assert.equal(tracks[0].startFrame, 32);
  assert.equal(tracks[0].pregapFrames, 32);
  assert.equal(tracks[1].startFrame, 4 * 60 * 75);
  assert.equal(tracks[1].pregapFrames, 150);
});

test('E3 F1: dual-edition comparison pairs strictly by unique disc+track, never averages album LUFS, and rejects bad inputs', () => {
  assert.throws(() => validateEditionComparisonInput({scope: 'edition-comparison', leftEditionKey: 'e1', rightEditionKey: 'e1'}));
  const leftTracks = [
    {id: 'l1', title: 'Opening', album: 'Album', editionKey: 'e1', discNumber: 1, trackNumber: 1, duration: 120, sampleRate: 44100, channels: 2},
    {id: 'l2', title: 'Finale', album: 'Album', editionKey: 'e1', discNumber: 1, trackNumber: 2, duration: 180, sampleRate: 44100, channels: 2}
  ];
  const rightTracks = [
    {id: 'r1', title: 'Opening', album: 'Album', editionKey: 'e2', discNumber: 1, trackNumber: 1, duration: 120, sampleRate: 96000, channels: 2},
    {id: 'r2', title: 'Finale', album: 'Album', editionKey: 'e2', discNumber: 1, trackNumber: 2, duration: 180, sampleRate: 96000, channels: 2},
    {id: 'r3', title: 'Bonus', album: 'Album', editionKey: 'e2', discNumber: 1, trackNumber: 3, duration: 90, sampleRate: 96000, channels: 2}
  ];
  const res = buildEditionComparison({
    leftEditionKey: 'e1',
    rightEditionKey: 'e2',
    leftTracks,
    rightTracks,
    leftAlbumMeasurement: {complete: true, stale: false, historical: false, integratedLufs: -17.1},
    rightAlbumMeasurement: null, // partial -> MUST be null, NEVER arithmetic average!
    trackMetricsById: {
      l1: {lufs: -18, truePeak: -1.2, drScore: 13.5, plr: 16.8, clippedSamples: 0, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false},
      l2: {lufs: -16, truePeak: -0.5, drScore: 12.0, plr: 15.5, clippedSamples: 0, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false},
      r1: {lufs: -10, truePeak: 0.4, drScore: 7.5, plr: 10.4, clippedSamples: 12, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false},
      r2: {lufs: -20, truePeak: -2.0, drScore: 11.0, plr: 18.0, clippedSamples: 0, algorithmVersion: 'still-pcm-analysis-v2', stale: false, historical: false}
    }
  });
  assert.equal(res.left.albumIntegratedLufs, -17.1);
  assert.equal(res.right.albumIntegratedLufs, null);
  assert.equal(res.right.clippingRiskCount, 1);
  assert.equal(res.pairing.matchedCount, 2);
  assert.equal(res.pairing.rightOnlyCount, 1);
  assert.equal(res.rows[0].deltas.lufs, 8);
  assert.ok(res.comparabilityNotes.some(n => n.includes('采样率')));
});

test('E4 F2: pcm-event-detector locates full-scale runs, float overs & exact 1/8-frame intersample overs without EOS flush leakage', () => {
  const sr = 44100;
  const totalFrames = 256;
  const detector = createPcmEventDetector({sampleRate: sr, channels: 1, totalFramesHint: totalFrames});
  const tp = truePeakMeter(1, (f, c, p, m) => detector.recordIntersample(f, c, p, m));
  const frame = new Float64Array(1);
  for (let n = 0; n < totalFrames; n++) {
    // Alternating +-0.99 step at n=100..103 creates a real intersample over > 1.0
    let val = 0;
    if (n === 50 || n === 51 || n === 52) val = 1.0; // full-scale run of 3
    else if (n === 80) val = 1.25; // float over-full-scale
    else if (n >= 100 && n < 104) val = (n % 2 === 0 ? 0.99 : -0.99);
    const amp = Math.abs(val);
    detector.recordSample(n, 0, {amplitude: amp, isRail: val >= 1 || val <= -1, isOverFullScale: amp > 1});
    frame[0] = val;
    tp.push(frame);
  }
  tp.finish(); // flushes 32 zero frames; must NOT create out-of-range events >= 8*totalFrames
  const out = detector.finish(totalFrames);
  assert.equal(out.domain, 'raw-source-pcm');
  assert.ok(out.items.some(e => e.kind === 'full-scale-run' && e.startFrame === 50 && e.sampleCount === 3));
  assert.ok(out.items.some(e => e.kind === 'over-full-scale' && e.peakFrame === 80));
  const iso = out.items.find(e => e.kind === 'intersample-over');
  assert.ok(iso, 'must detect 8x intersample over');
  assert.ok(iso.peakK8 >= 0 && iso.peakK8 < 8 * totalFrames, 'coordinate strictly inside [0, 8*totalFrames)');
  assert.ok(iso.phase8 >= 1 && iso.phase8 <= 7);

  // Bounded cap <= 128 on adversarial input
  const boundedDet = createPcmEventDetector({sampleRate: sr, channels: 1});
  for (let i = 0; i < 600; i++) {
    const over = i % 2 === 0;
    boundedDet.recordSample(i, 0, {amplitude: over ? 1.05 + i * 0.0001 : 0, isRail: over, isOverFullScale: over});
  }
  const capped = boundedDet.finish(600);
  assert.equal(capped.items.length, 128);
  assert.equal(capped.truncated, true);
  assert.equal(capped.total, 300);
});

test('E4 F3: compareScans emits bounded diffTimeline & hifi-report produces sanitized compare snapshot', async () => {
  const makeDecoder = samples => {
    const frames = samples.length, data = Buffer.alloc(frames * 8);
    samples.forEach((v, i) => data.writeDoubleLE(v, i * 8));
    let pos = 0;
    const take = n => {
      const bytes = data.subarray(pos, pos + n * 8);
      pos += bytes.length;
      return bytes.length ? bytes : null;
    };
    return {
      meta: {source: {rate: 44100, layout: ['MONO'], channels: 1, validBits: 24}, range: {frames}, streamRate: 44100, streamFormat: 'F64LE'},
      bytesPerFrame: 8, segment: {}, prefix: take, take, finish: () => ({frames})
    };
  };
  const aSamples = Array.from({length: 4096}, (_, i) => Math.sin(i * 0.05) * 0.5);
  const bSamples = aSamples.slice();
  bSamples[2500] += 0.05;
  const cmp = await compareScans(makeDecoder(aSamples), makeDecoder(bSamples), 64, 'exact');
  assert.equal(cmp.status, 'different');
  assert.equal(cmp.differingFrames, 1);
  assert.ok(cmp.diffTimeline);
  assert.ok(cmp.diffTimeline.bucketCount <= MAX_DIFF_BUCKETS);
  assert.equal(cmp.diffTimeline.buckets.reduce((s, b) => s + b.differingFrames, 0), 1);

  const rep = reportSnapshot('compare', cmp, 'Master A vs B', ['Master A', 'Master B']);
  assert.equal(rep.kind, 'compare');
  assert.equal(rep.status, 'different');
  assert.equal(rep.differingFrames, 1);
  assert.equal(rep.diffTimelineSummary.nonZeroBuckets, 1);
  assert.equal(JSON.stringify(rep).includes('file:///'), false);
});

test('E5 F5a: formatJournalMarkdown preserves sanitized playbackSnapshot', () => {
  const md = formatJournalMarkdown([{
    entryId: 'j1', targetKind: 'track', titleSnapshot: 'Nocturne', artistSnapshot: 'Chopin',
    albumSnapshot: 'Solo', editionHint: '1984 CD', orphaned: false, revision: 1,
    createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z',
    assetIds: ['ast1_abc'], body: 'Warm piano tone.',
    playbackSnapshot: {
      deviceDisplayName: 'Topping DX5', outputMode: 'wasapi-exclusive',
      sampleRate: 44100, bitsPerSample: 16, transport: 'PCM', bitPerfect: true,
      deemphasisApplied: false, peqPresetName: 'HD800S', loudnessMode: 'off', positionSec: 83.25
    }
  }]);
  assert.ok(md.includes('playbackSnapshot'));
  assert.ok(md.includes('Topping DX5'));
  assert.ok(md.includes('44100'));
  assert.ok(md.includes('HD800S'));
  assert.ok(md.includes('positionSec'));
});

test('Review P1 regressions (A-P1-01/02/03/04 + A-P2-06/07): cancelled seek, pause-then-filter recovery, batch replacement, coordinator acquire & health observation', async t => {
  // 1) A-P1-03: old batch exiting after abort must NOT clobber newly queued batch during exclusive playback
  let exclusive = false;
  let releaseFirstScan = null;
  const firstScanBlocked = new Promise(resolve => { releaseFirstScan = resolve; });
  let analyzeCalls = 0;
  const tracks = [
    {id: 'a1', path: '/a1.flac', valid: true, supported: true},
    {id: 'b1', path: '/b1.flac', valid: true, supported: true}
  ];
  const batch = createHifiBatchService({
    library: {
      list: () => ({tracks}),
      resolveGStreamerLocation: async ({path: p}) => ({path: p, startNs: 0, stopNs: -1, witness: 'w'})
    },
    analysis: {
      analyze: async (_seg, {signal}) => {
        analyzeCalls++;
        if (analyzeCalls === 1) {
          await firstScanBlocked;
          if (signal?.aborted) throw Object.assign(new Error('aborted'), {code: 'ERR_HIFI_CANCELLED'});
        }
        return {integratedLufs: -18};
      }
    },
    isExclusiveActive: () => exclusive
  });
  t.after(() => { releaseFirstScan?.(); return batch.close(); });
  batch.start({trackIds: ['a1']});
  await new Promise(r => setTimeout(r, 10));
  exclusive = true;
  batch.yieldForExclusive('exclusive-playback');
  const bState = batch.start({trackIds: ['b1']});
  assert.equal(bState.status, 'yielded');
  assert.ok(bState.jobId);
  releaseFirstScan();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(batch.state().jobId, bState.jobId, 'old batch drain must not overwrite new queued batch');
  assert.equal(batch.state().status, 'yielded');
  exclusive = false;
  assert.equal(batch.resumeIfIdle(), true);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(batch.state().status, 'completed');
  assert.equal(batch.state().completed, 1);

  // 2) A-P1-04 + A-P2-06: coordinator tracks isAcquiringOutput() across non-play commands & attaches generation on PCM_SEEK_REOPEN_REQUIRED
  let releaseNext = null;
  let observedAcquiringDuringNext = false;
  const engine = {
    getState: async () => ({available: true, state: 'paused', position: 10, duration: 100}),
    next: async () => {
      observedAcquiringDuringNext = coord.isAcquiringOutput();
      await new Promise(resolve => { releaseNext = resolve; });
    },
    resume: async () => {
      throw Object.assign(new Error('reopen'), {code: 'PCM_SEEK_REOPEN_REQUIRED', recoveryOptions: [{id: 'keep-paused', label: '保持暂停'}], holdGeneration: 7});
    },
    stop: async () => {}
  };
  const coord = createPlaybackCoordinator({engines: {local: engine}});
  const nextPromise = coord.command('next');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(observedAcquiringDuringNext, true, 'isAcquiringOutput must be true while next() is executing');
  assert.equal(coord.isAcquiringOutput(), true);
  releaseNext();
  await nextPromise;
  assert.equal(coord.isAcquiringOutput(), false);
  await assert.rejects(
    () => coord.command('resume'),
    err => err.code === 'PCM_SEEK_REOPEN_REQUIRED' && Number.isSafeInteger(err.generation) && err.holdGeneration === 7
  );

  // 3) A-P2-07: boundaryHealth.observeHealth upgrades pending same-open transition to observed
  const ring = createBoundaryHealthRing(8);
  const h0 = {outputId: 'wasapi:dx5', openedOccurrence: 'occ-1', stale: false, sampleSeq: 1, submittedFrames: '1000', unexpectedZeroFillFrames: '0', xrunCount: '0', driverTimeouts: '0'};
  const pendingEntry = ring.record({kind: 'transition', fromToken: 1, toToken: 2, reusedOutput: true, beforeHealth: h0, afterHealth: h0});
  assert.equal(pendingEntry.observationState, 'pending');
  const h1 = {outputId: 'wasapi:dx5', openedOccurrence: 'occ-1', stale: false, sampleSeq: 2, submittedFrames: '1480', unexpectedZeroFillFrames: '0', xrunCount: '0', driverTimeouts: '0'};
  assert.equal(ring.observeHealth(h1), true);
  assert.equal(ring.list()[0].observationState, 'observed');
  assert.equal(ring.list()[0].healthDelta.submittedFrames, '480');
});

test('Review P1 regressions (A-P1-02): pause without filter -> enable filter -> resume -> all 4 recovery actions execute', async t => {
  const dir = await tempDir(t, 'still-rev-p102-');
  const wav = path.join(dir, 'pre.wav');
  await fsp.writeFile(wav, Buffer.alloc(64, 0));
  const exec = path.join(dir, 'still-gstreamer.exe');
  await fsp.writeFile(exec, 'fake');
  const dx5 = 'wasapi:{dx5-p102}';
  await fsp.writeFile(path.join(dir, 'gstreamer-output.json'), JSON.stringify({version: 1, id: dx5, name: 'DX5', mode: 'wasapi-exclusive'}) + '\n');
  await fsp.writeFile(path.join(dir, 'gstreamer-audio-preferences.json'), JSON.stringify({
    version: 1, precisionPolicy: 'preserve', deemphasisPolicy: 'detect-only',
    pcm: {version: 1, rateRules: [{deviceId: dx5, sourceRate: 44100, mode: 'fixed', targetRate: 96000}], loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}}
  }) + '\n');
  let epoch = 0;
  let lastToken = 0;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 7777;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit('close', 0, null);
    let buf = '';
    child.stdin.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line) continue;
        const parts = line.split('\t');
        const id = Number(parts[0]), cmd = parts[1];
        const send = obj => child.stdout.write(JSON.stringify({id, ...obj}) + '\n');
        if (cmd === 'hello') {
          send({ok: true, protocol: 1, gstreamerVersion: 'GStreamer 1.28.9',
            capabilities: {signalPath: true, contiguousCue: true, gapless: true, precisionPolicy: 1,
              hifiAnalysis: 1, pcmProcessing: 1, dspGapless: 1, abLoop: 1, pcmFilterPlan: 1, filteredScan: 1, peakGuard: 1}});
        } else if (cmd === 'outputs') {
          send({ok: true, outputs: [{id: dx5, name: 'DX5', mode: 'wasapi-exclusive', exclusive: true, device: 'dx5-dev', supportedRates: [44100, 96000]}]});
        } else if (cmd === 'open') {
          lastToken = Number(parts[2]); epoch++;
          const vol = Number(parts[7]);
          send({ok: true, token: lastToken, epoch, state: 'playing', positionNs: Number(parts[4]), durationNs: 120_000_000_000, released: false,
            signalPath: {mode: 'wasapi-exclusive', source: {format: 'S16LE', sampleRate: 44100, channels: 2, bitsPerSample: 16, containerBits: 16, layout: 'interleaved'},
              output: {format: 'F64LE', sampleRate: 96000, channels: 2, bitsPerSample: 64, containerBits: 64, layout: 'interleaved'}, hardware: null, volume: Number.isFinite(vol) ? vol : 0.2},
            pcmProcessing: {token: lastToken, epoch, sourceRate: 44100, outputRate: 96000, sourceValidBits: 16, endpointValidBits: 32,
              sourceFrames: '10', processedFrames: '20', sourceFullScaleSamples: '0', sourceOverFullScaleSamples: '0',
              preGainOverFullScaleSamples: '0', outputOverFullScaleSamples: '0', preGainSamplePeak: 0.4, outputSamplePeak: 0.4,
              loudness: 'off', rangeMatched: true, srcApplied: true, gainApplied: false, endpointVerified: true,
              deemphasisApplied: false, peqApplied: false, peakGuardActive: false, warmupDroppedFrames: '0'}});
        } else if (cmd === 'stop' || cmd === 'quit') {
          epoch++;
          send({ok: true, token: lastToken, epoch, state: 'stopped', positionNs: 30_000_000_000, durationNs: 120_000_000_000, released: true});
          if (cmd === 'quit') child.emit('close', 0, null);
        }
      }
    });
    return child;
  };
  const svc = createGStreamerService({
    dataDir: dir, executable: exec, spawnImpl,
    resumeBookmark: {check() {}, observe() {}, clear() {}, deferProgress() {}, drain: async () => {}},
    resolveLocation: async () => ({path: wav, uri: pathToFileURL(wav).href, startNs: 0, stopNs: -1, witness: '1:2:64:100:100'}),
    analysis: {
      probe: async () => ({source: {rate: 44100, channels: 2, layout: ['FL', 'FR'], validBits: 16}, range: {startFrame: 0, endFrame: 44100 * 120, frames: 44100 * 120}}),
      analyze: async () => ({
        measurement: {scope: 'track', cacheDomain: 'filtered-pcm-v2'}, cacheDomain: 'filtered-pcm-v2',
        integratedLufs: -18, samplePeak: 0.4, truePeak: 0.4, boundaryPeakBound: 0.4, effectiveTruePeak: 0.4, checkpoints: null
      })
    }
  });
  t.after(() => svc.close().catch(() => {}));
  await svc.initialize();
  await svc.play({locations: [{id: 't1', path: wav, subsong: 0, preEmphasis: {status: 'confirmed', override: 'apply', overrideStale: false}}]});
  await svc.pause();
  await svc.setAudioPreferences({deemphasisPolicy: 'confirmed-apply'});
  let resumeErr = null;
  try { await svc.resume(); } catch (err) { resumeErr = err; }
  assert.equal(resumeErr?.code, 'PCM_SEEK_REOPEN_REQUIRED');
  assert.ok(Number.isSafeInteger(resumeErr?.holdGeneration) && resumeErr.holdGeneration >= 1);
  assert.equal(resumeErr.recoveryOptions.length, 4);
  for (const action of ['keep-paused', 'restart-filtered', 'resume-same-rate', 'resume-bypass-filters']) {
    assert.equal(svc.canRecoverPaused({action, holdGeneration: resumeErr.holdGeneration}), true, `canRecoverPaused must accept ${action}`);
  }
  const kept = await svc.recoverPaused({action: 'keep-paused', holdGeneration: resumeErr.holdGeneration});
  assert.equal(kept.state, 'paused');
});

test('Review P1 regressions (B-P1-2/3 + A-P2-03/04): album LUFS survives individual track scans, malformed JSON never crashes quality, editionMetrics overload never disables store', async t => {
  const dir = await tempDir(t, 'still-rev-store-');
  const store = createAnalysisStore({dataDir: dir, persistUIState: true});
  try {
    const records = new Map([
      ['t1', {id: 't1', title: 'T1', album: 'Alb', artist: 'Art', editionKey: 'edA', _sourceIdentity: 'w-t1', _fileValid: true, valid: true, supported: true, discNumber: 1, trackNumber: 1}],
      ['t2', {id: 't2', title: 'T2', album: 'Alb', artist: 'Art', editionKey: 'edA', _sourceIdentity: 'w-t2', _fileValid: true, valid: true, supported: true, discNumber: 1, trackNumber: 2}]
    ]);
    await store.project(records, null, 1);
    const albumKey = 'a'.repeat(64);
    const t1Key = '1'.repeat(64);
    const t2Key = '2'.repeat(64);
    const helperIdentity = 'h'.repeat(64);
    const seg1 = {uri: 'file:///t1.flac', witness: 'w-t1', startNs: 0, stopNs: -1};
    const seg2 = {uri: 'file:///t2.flac', witness: 'w-t2', startNs: 0, stopNs: -1};
    // 1) Save whole-album measurement
    await store.save({
      request: {job: 'album', segments: [seg1, seg2], targetRates: [44100, 44100]},
      key: albumKey, version: 'still-pcm-analysis-v2', helperIdentity,
      trackIds: ['t1', 't2'], measuredAt: '2026-12-31T00:00:00.000Z',
      value: {integratedLufs: -17.2, truePeakDbtp: -1.0, drScore: 11.0, plr: 16.2, tracks: [
        {integratedLufs: -17.0, truePeakDbtp: -1.0, drScore: 11.0, plr: 16.0, clippedSamples: 0},
        {integratedLufs: -17.4, truePeakDbtp: -1.2, drScore: 12.0, plr: 16.2, clippedSamples: 0}
      ]}
    });
    // 2) Now overwrite both quality_track pointers with individual track scans
    for (const [tid, k, seg] of [['t1', t1Key, seg1], ['t2', t2Key, seg2]]) {
      await store.save({
        request: {job: 'track', segments: [seg], targetRates: [44100]},
        key: k, version: 'still-pcm-analysis-v2', helperIdentity,
        trackIds: [tid], measuredAt: '2026-12-31T00:01:00.000Z',
        value: {integratedLufs: -16.5, truePeakDbtp: -0.9, drScore: 10.5, plr: 15.6, clippedSamples: 0}
      });
    }
    const edMetrics = await store.editionMetrics(['edA']);
    assert.equal(edMetrics.albums.edA?.complete, true, 'whole-album measurement must survive individual track rescans');
    assert.equal(edMetrics.albums.edA?.integratedLufs, -17.2);
    const edQual = await store.quality({scope: 'editions', filter: 'all', sort: 'lufs'});
    assert.equal(edQual.items[0].lufs, -17.2, 'quality_editions must still surface verified whole-album LUFS');
  } finally {
    await store.close();
  }

  // 3) A-P2-04: malformed result_json in SQLite must NOT throw in queryQuality
  const memDb = new DatabaseSync(':memory:');
  memDb.exec(`
    CREATE TABLE current_track(track_id TEXT PRIMARY KEY, position INT, title TEXT, artist TEXT, album TEXT, coverUrl TEXT, coverThumbnailUrl TEXT, isDsd INT, range_hash TEXT, disc INT, number INT, playable INT, pre_pending INT);
    CREATE TABLE quality_track(track_id TEXT PRIMARY KEY, edition_key TEXT, identity_hash TEXT, cover_width INT, cover_height INT, has_cover INT, year INT, lufs REAL, true_peak REAL, dr_score REAL, plr REAL, analysis_kind TEXT, analysis_key TEXT, updated_at TEXT);
    CREATE TABLE analysis_result(kind TEXT, request_key TEXT, algorithm_version TEXT, helper_identity TEXT, profile_hash TEXT, result_json TEXT, measured_at TEXT, PRIMARY KEY(kind, request_key));
    CREATE TABLE analysis_member(kind TEXT, request_key TEXT, ordinal INT, track_id TEXT, identity_hash TEXT, range_hash TEXT, target_rate INT, PRIMARY KEY(kind, request_key, ordinal));
    CREATE VIEW quality_track_flags AS SELECT track_id, 0 AS missingCover, 0 AS smallCover, 0 AS missingYear, 1 AS measured FROM quality_track;
    CREATE VIEW quality_edition AS SELECT min(track_id) AS track_id, edition_key, 0 AS missingCover, 0 AS smallCover, 0 AS missingYear, 1 AS measured FROM quality_track GROUP BY edition_key;
    INSERT INTO current_track VALUES('x1',0,'X','A','Alb','','',0,'',1,1,1,0);
    INSERT INTO quality_track VALUES('x1','edX','ih',1000,1000,1,2000,-14,-1,10,13,'track','badkey','2026-01-01T00:00:00Z');
    INSERT INTO analysis_result VALUES('track','badkey','still-pcm-analysis-v2','h','p','{MALFORMED_JSON','2026-01-01T00:00:00Z');
  `);
  const safeRes = queryQuality(memDb, {scope: 'editions', filter: 'all', sort: 'default'}, () => false);
  assert.equal(safeRes.items.length, 1);
  memDb.close();
});

test('Review P1/P2 regressions (B-P1-1/4, B-P2-5/6, A-P2-01/05, cap=128): v1.5 RG backfill, stale CUE frames/pregap clear, >100 edition comparison & CUE resolvedPath', async t => {
  // 1) B-P1-1: restored v1.5 track without _rgSourceChecked acquires replayGain & _sourceTotalFrames on refresh
  const dir = await tempDir(t, 'still-rev-lib-');
  const flac = path.join(dir, 'v15.flac');
  await fsp.writeFile(flac, Buffer.alloc(64, 1));
  const seedLib = createLibraryService({
    dataDir: dir, persistUIState: true,
    metadataParser: async () => ({
      common: {title: 'Legacy', artist: 'A', album: 'B'},
      format: {duration: 10, sampleRate: 44100, bitsPerSample: 16, numberOfChannels: 2, codec: 'FLAC'},
      native: {}
    })
  });
  await seedLib.initialize();
  await seedLib.importFiles([flac]);
  await seedLib.close();
  // Simulate a v1.5 library.json by stripping _rgSourceChecked and replayGain
  const dbPath = path.join(dir, 'library.json');
  const rawDb = JSON.parse(await fsp.readFile(dbPath, 'utf8'));
  for (const tr of rawDb.tracks) { delete tr._rgSourceChecked; delete tr.replayGain; delete tr._sourceTotalFrames; }
  await fsp.writeFile(dbPath, JSON.stringify(rawDb) + '\n');
  let parseCount = 0;
  const lib = createLibraryService({
    dataDir: dir, persistUIState: true,
    metadataParser: async () => {
      parseCount++;
      return {
        common: {title: 'Legacy', artist: 'A', album: 'B', replaygain_track_gain: {dB: -5.5}, replaygain_album_gain: {dB: -6.0}},
        format: {duration: 10, sampleRate: 44100, bitsPerSample: 16, numberOfChannels: 2, codec: 'FLAC', numberOfSamples: 441000},
        native: {}
      };
    }
  });
  try {
    await lib.initialize();
    await lib.refresh();
    const refreshed = (await lib.list()).tracks[0];
    assert.equal(parseCount, 1, 'v1.5 record without _rgSourceChecked must parse once on refresh');
    assert.equal(refreshed.replayGain?.albumGainDb, -6.0);
    await lib.refresh();
    assert.equal(parseCount, 1, 'second refresh after backfill must hit cache');
  } finally {
    await lib.close();
  }

  // 2) B-P2-5: >100-track edition comparison reports full unmeasured coverage and explicit pairing truncation
  const makeEd = (prefix, n) => Array.from({length: n}, (_, i) => ({
    id: `${prefix}${i + 1}`, title: `Track ${i + 1}`, discNumber: 1, trackNumber: i + 1,
    duration: 60, sampleRate: 44100, channels: 2, editionKey: prefix
  }));
  const metrics = {};
  for (let i = 1; i <= 100; i++) metrics[`L${i}`] = {lufs: -14, truePeak: -1, drScore: 10, stale: false, historical: false, algorithmVersion: 'still-pcm-analysis-v2'};
  const bigCmp = buildEditionComparison({
    leftEditionKey: 'L', rightEditionKey: 'R',
    leftTracks: makeEd('L', 101), rightTracks: makeEd('R', 101),
    trackMetricsById: metrics
  });
  assert.equal(bigCmp.left.totalTracks, 101);
  assert.equal(bigCmp.left.unmeasuredCount, 1, '101st unmeasured track must be counted');
  assert.equal(bigCmp.pairing.totalRows, 101);
  assert.equal(bigCmp.pairing.displayedRows, 100);
  assert.equal(bigCmp.pairing.truncated, true);

  // 3) A-P2-01: continuity-planner catches different resolvedPath and unplayable/resolveFailed members
  const dac = {id: 'wasapi:dx5', mode: 'wasapi-exclusive'};
  const diffBacking = classifyBoundary({
    from: {id: 'c1', path: '/a.cue', subsong: 1, resolvedPath: '/side-a.flac', stopNs: -1},
    to: {id: 'c2', path: '/a.cue', subsong: 2, resolvedPath: '/side-b.flac', startNs: 0},
    output: dac, negotiated: {contiguousCue: true}
  });
  assert.equal(diffBacking.reason, 'DIFFERENT_BACKING_FILE');
  const unplayable = classifyBoundary({
    from: {id: 'u1', path: '/a.cue', subsong: 1, unplayable: true},
    to: {id: 'u2', path: '/a.cue', subsong: 2},
    output: dac, negotiated: {contiguousCue: true}
  });
  assert.equal(unplayable.status, 'blocked');
  assert.equal(unplayable.reason, 'UNPLAYABLE_MEMBER');

  // 4) PCM event detector hard cap at 128 even if caller requests 500
  const det = createPcmEventDetector({sampleRate: 44100, channels: 1, maxEvents: 500});
  for (let i = 0; i < 200; i++) {
    det.recordSample(i * 4, 0, {amplitude: 1.5, isRail: false, isOverFullScale: true});
    det.recordSample(i * 4 + 1, 0, {amplitude: 0, isRail: false, isOverFullScale: false});
  }
  const evRes = det.finish(800);
  assert.equal(evRes.retained, 128);
  assert.equal(evRes.truncated, true);
});
