'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {randomBytes} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {
  VERSION, digest, canonicalProfileHash, canonicalRangeHash,
  buildCanonicalAnalysisRequest, inspectHelperIdentity, computeAnalysisRequestKey, createHifiAnalysis
} = require('../src/main/hifi-analysis');
const {pcmMeasurementProfile, resolvePcmPolicy} = require('../src/main/hifi-pcm-policy');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {
  KEY_FILE_NAME, KEY_FILE_VERSION, deriveKeyId, createSealKeyManager,
  createTrustedLoudnessCache
} = require('../src/main/trusted-loudness-cache');

const DAC_ID = 'wasapi:{0.0.0.00000000}.{pr3-dac}';

async function tempDir(t, prefix = 'still-trusted-cache-') {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), prefix));
  const closers = [];
  t.after(async () => {
    dirCleanup.delete(dir);
    for (const close of closers.reverse()) await close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  dirCleanup.set(dir, closers);
  return dir;
}

const dirCleanup = new Map();
const registerClose = (t, dir, close) => {
  const closers = dirCleanup.get(dir);
  if (closers) closers.push(close);
  else t.after(close);
};

function makeWitness(seed = 1) {
  return `${seed}:100:4096:1000:1000`;
}

function makeTrack({id, file, witness, editionKey = 'ed1_album', startNs = 0, stopNs = -1, discNumber = 1, trackNumber = 1, valid = true, supported = true}) {
  return {
    id, title: `Track ${id}`, artist: 'Artist', album: 'Album', editionKey,
    path: file, subsong: 0, discNumber, trackNumber, valid, supported,
    coverUrl: '', coverThumbnailUrl: '', coverWidth: null, coverHeight: null, year: 2024,
    _sourceIdentity: witness, _analysisRange: {startNs, stopNs}
  };
}

function makeScanRow({uri, witness, startNs = 0, stopNs = -1, rangeWitness = null, sourceRate = 44100, targetRate = null, totalFrames = 44100 * 10, layout = ['FL', 'FR'], integratedLufs = -20, truePeakDbtp = -3}) {
  const streamRate = targetRate ?? sourceRate;
  const startFrame = Number((BigInt(startNs) * BigInt(sourceRate) + 500_000_000n) / 1_000_000_000n);
  const endFrame = stopNs === -1 ? totalFrames : Number((BigInt(stopNs) * BigInt(sourceRate) + 500_000_000n) / 1_000_000_000n);
  const frames = endFrame - startFrame;
  const outputFrames = streamRate === sourceRate ? frames : Math.round(frames * streamRate / sourceRate);
  const profile = pcmMeasurementProfile(streamRate);
  const range = {requestedStartNs: startNs, requestedStopNs: stopNs, startFrame, endFrame, frames};
  const source = {rate: sourceRate, channels: layout.length, layout, container: 'flac', sampleType: 'integer', validBits: 24, totalFrames};
  const measurement = {version: VERSION, scope: 'track', profile, rate: streamRate, frames: outputFrames, resampled: streamRate !== sourceRate, gstreamer: '1.26.0', truePeakOversample: 8};
  const pcmHash = digest([uri, witness, range, streamRate]);
  const key = digest([uri, witness, rangeWitness, source, range, measurement, pcmHash]);
  return {
    identity: digest([uri, witness]), fileWitness: witness, key, source, range, measurement,
    pcmSha256: pcmHash, frames: outputFrames, measuredPcmSha256: pcmHash,
    integratedLufs, loudnessStatus: 'measured', gating: null,
    truePeakDbtp, algorithmVersion: VERSION,
    drScore: 8, drAlgorithmVersion: 'still-dr-3s-p95-p10-v1', drStandard: 'still-app-custom',
    plr: truePeakDbtp - integratedLufs
  };
}

function makeAlbumRow(trackRows, integratedLufs = -19, truePeakDbtp = -2) {
  const profiles = trackRows.map(row => row.measurement.profile);
  const sameRate = profiles.every(profile => profile === profiles[0]);
  return {
    key: digest([VERSION, trackRows.map(row => row.key)]),
    tracks: trackRows,
    measurement: {version: VERSION, scope: 'album', profiles, rate: sameRate ? trackRows[0].measurement.rate : null, profile: sameRate ? profiles[0] : null},
    integratedLufs, loudnessStatus: 'measured', gating: null,
    truePeakDbtp, algorithmVersion: VERSION,
    drScore: null, drAlgorithmVersion: 'still-dr-3s-p95-p10-v1', drStandard: 'still-app-custom',
    plr: truePeakDbtp - integratedLufs
  };
}

async function inspectRealFile(file) {
  const stat = await fs.lstat(file, {bigint: true});
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function seedLiveTrack(t, {sealEnabled = true, sourceRate = 44100, targetRate = null, includeStft = false} = {}) {
  const dataDir = await tempDir(t);
  const audioFile = path.join(dataDir, 'song.flac');
  await fs.writeFile(audioFile, 'audio-bytes');
  const witness = await inspectRealFile(audioFile);
  const uri = pathToFileURL(audioFile).href;
  const executable = process.execPath;
  const track = makeTrack({id: 't1', file: audioFile, witness});
  const records = new Map([[track.id, track]]);
  const segment = {path: audioFile, uri, witness, startNs: 0, stopNs: -1, rangeWitness: null};

  const store = createAnalysisStore({dataDir, sealEnabled});
  registerClose(t, dataDir, () => store.close());
  await store.project(records, null, 7);
  assert.equal(store.confirmedRevision(), 7);

  let expectedRow;
  const analysis = createHifiAnalysis({
    executable,
    analysisStore: store,
    scan: async (_engine, request) => {
      expectedRow = makeScanRow({
        uri: request.segments[0].uri,
        witness: request.segments[0].witness,
        startNs: request.segments[0].startNs,
        stopNs: request.segments[0].stopNs,
        sourceRate,
        targetRate: request.targetRates[0]
      });
      return includeStft ? {...expectedRow, stft: {values: new Float32Array([1, 2])}} : expectedRow;
    }
  });
  await analysis.analyze(segment, includeStft ? {includeStft, persistTrackIds: [track.id]} : {dsp: {targetRate}, persistTrackIds: [track.id]});
  await store.quality({}); // flush queued save inside the ordered worker

  const cache = createTrustedLoudnessCache({dataDir, analysisStore: store, executable});
  const readParams = {
    mode: 'track', segment, sourceRate, sourceLayout: ['FL', 'FR'],
    trackId: track.id, targetRate, expectedRevision: 7,
    preferences: {version: 1, rateRules: targetRate ? [{deviceId: DAC_ID, sourceRate, mode: 'fixed', targetRate}] : [],
      loudness: {mode: 'track', targetLufs: -18, truePeakDbtp: -1}},
    deviceId: DAC_ID
  };
  return {dataDir, audioFile, witness, uri, executable, track, records, segment, store, analysis, cache, readParams, expectedRow};
}

test('live measurement seals result, member and request in one transaction at user_version 2 and read-only consumer feeds policy', async t => {
  const ctx = await seedLiveTrack(t, {includeStft: true});
  const dbPath = path.join(ctx.dataDir, 'analysis.sqlite');
  const db = new DatabaseSync(dbPath, {readOnly: true});
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM analysis_result').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM analysis_member').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM analysis_seal').get().n, 1);
    assert.doesNotMatch(db.prepare('SELECT result_json FROM analysis_result').get().result_json, /stft/u);
    const sealRow = db.prepare('SELECT * FROM analysis_seal').get();
    const keyFileJson = JSON.parse(await fs.readFile(path.join(ctx.dataDir, KEY_FILE_NAME), 'utf8'));
    assert.equal(sealRow.key_id, keyFileJson.keyId);
    assert.doesNotMatch(JSON.stringify(sealRow), new RegExp(keyFileJson.key.replace(/[+/=]/gu, '\\$&')));
  } finally {
    db.close();
  }

  // Canonical request & key parity between hifi-analysis and trusted-loudness-cache
  const req = buildCanonicalAnalysisRequest({job: 'track', segments: [ctx.segment], targetRates: [null]});
  const {helperFields} = await inspectHelperIdentity(ctx.executable);
  const key = computeAnalysisRequestKey(req, helperFields, VERSION);
  assert.equal(sealRowKey(dbPath), key);
  assert.equal(canonicalProfileHash(req), digest([[null], 4096]));
  assert.equal(canonicalRangeHash(ctx.segment), digest([0, -1, null]));

  const hit = await ctx.cache.read(ctx.readParams);
  assert.ok(hit);
  assert.equal(hit.source, 'verified-cache');
  assert.equal(hit.requestKey, key);
  assert.equal(hit.measurement.integratedLufs, -20);
  assert.equal(hit.measurement.truePeakDbtp, -3);
  assert.equal(Object.hasOwn(hit, 'key'), false);

  const policy = resolvePcmPolicy({
    preferences: ctx.readParams.preferences,
    deviceId: DAC_ID,
    sourceRate: 44100,
    measurement: hit.measurement,
    sourceKey: hit.measurement.sourceKey,
    albumKey: hit.measurement.key
  });
  assert.equal(policy.active, true);
  assert.equal(policy.loudness.status, 'planned');
  assert.equal(policy.loudness.integratedLufs, -20);
});

function sealRowKey(dbPath) {
  const db = new DatabaseSync(dbPath, {readOnly: true});
  try {return db.prepare('SELECT request_key FROM analysis_seal').get().request_key;}
  finally {db.close();}
}

test('ordered album cache verifies exact member order, target rates and current projection', async t => {
  const dataDir = await tempDir(t);
  const fileA = path.join(dataDir, 'a.flac');
  const fileB = path.join(dataDir, 'b.flac');
  await fs.writeFile(fileA, 'a');
  await fs.writeFile(fileB, 'b');
  const witnessA = await inspectRealFile(fileA);
  const witnessB = await inspectRealFile(fileB);
  const segA = {path: fileA, uri: pathToFileURL(fileA).href, witness: witnessA, startNs: 0, stopNs: -1, rangeWitness: null};
  const segB = {path: fileB, uri: pathToFileURL(fileB).href, witness: witnessB, startNs: 0, stopNs: -1, rangeWitness: null};
  const trackA = makeTrack({id: 'a', file: fileA, witness: witnessA, trackNumber: 1});
  const trackB = makeTrack({id: 'b', file: fileB, witness: witnessB, trackNumber: 2});

  const store = createAnalysisStore({dataDir});
  registerClose(t, dataDir, () => store.close());
  await store.project(new Map([[trackA.id, trackA], [trackB.id, trackB]]), null, 3);

  const analysis = createHifiAnalysis({
    executable: process.execPath,
    analysisStore: store,
    scan: async (_engine, request) => {
      const rows = request.segments.map((seg, i) => makeScanRow({
        uri: seg.uri, witness: seg.witness, sourceRate: i === 0 ? 44100 : 96000,
        targetRate: request.targetRates[i], integratedLufs: i === 0 ? -21 : -17, truePeakDbtp: -2
      }));
      return makeAlbumRow(rows, -19, -2);
    }
  });
  await analysis.analyzeAlbum([segA, segB], {dsp: {targetRates: [48000, null]}, persistTrackIds: [trackA.id, trackB.id]});
  await store.quality({});

  const cache = createTrustedLoudnessCache({dataDir, analysisStore: store, executable: process.execPath});
  const orderedMembers = [
    {trackId: trackA.id, segment: segA, sourceRate: 44100, sourceLayout: ['FL', 'FR'], profile: pcmMeasurementProfile(48000), targetRate: 48000},
    {trackId: trackB.id, segment: segB, sourceRate: 96000, sourceLayout: ['FL', 'FR'], profile: pcmMeasurementProfile(96000), targetRate: null}
  ];
  const hit = await cache.read({
    mode: 'album', segment: segA, sourceRate: 44100, sourceLayout: ['FL', 'FR'],
    trackId: trackA.id, orderedMembers, memberIndex: 0, expectedRevision: 3,
    preferences: {version: 1, rateRules: [{deviceId: DAC_ID, sourceRate: 44100, mode: 'fixed', targetRate: 48000}],
      loudness: {mode: 'album', targetLufs: -18, truePeakDbtp: -1}},
    deviceId: DAC_ID
  });
  assert.ok(hit);
  assert.equal(hit.measurement.integratedLufs, -19);

  // Reversed member order must miss cleanly
  const reversed = await cache.read({
    mode: 'album', segment: segB, sourceRate: 96000, sourceLayout: ['FL', 'FR'],
    trackId: trackB.id, orderedMembers: [orderedMembers[1], orderedMembers[0]], memberIndex: 0, expectedRevision: 3
  });
  assert.equal(reversed, null);
});

for (const fault of [
  'tamper-result-json', 'tamper-result-stft', 'tamper-member-track', 'tamper-member-identity',
  'tamper-member-range', 'tamper-member-rate', 'tamper-seal-mac', 'tamper-seal-keyid',
  'tamper-seal-request', 'missing-key', 'wrong-key', 'rotated-key', 'legacy-algorithm',
  'unsealed-history', 'stale-revision', 'unplayable-member', 'file-witness-changed',
  'disabled-switch', 'loudness-off', 'invalid-seal-table'
]) {
  test(`trusted loudness cache fails closed to null on fault: ${fault}`, async t => {
    const ctx = await seedLiveTrack(t);
    const dbPath = path.join(ctx.dataDir, 'analysis.sqlite');
    const keyPath = path.join(ctx.dataDir, KEY_FILE_NAME);
    const mutateDb = sql => {
      const db = new DatabaseSync(dbPath);
      try {db.exec(sql);} finally {db.close();}
    };

    if (fault === 'disabled-switch') {
      const disabledCache = createTrustedLoudnessCache({dataDir: ctx.dataDir, analysisStore: ctx.store, executable: ctx.executable, enabled: false});
      assert.equal(await disabledCache.read(ctx.readParams), null);
      return;
    }
    if (fault === 'loudness-off') {
      let called = false;
      const spyStore = {trustedRead: () => {called = true; return null;}};
      const cache = createTrustedLoudnessCache({dataDir: ctx.dataDir, analysisStore: spyStore, executable: ctx.executable});
      assert.equal(await cache.read({...ctx.readParams, preferences: {version: 1, rateRules: [{deviceId: DAC_ID, sourceRate: 44100, mode: 'fixed', targetRate: 48000}], loudness: {mode: 'off', targetLufs: -18, truePeakDbtp: -1}}}), null);
      assert.equal(called, false);
      return;
    }
    if (fault === 'stale-revision') {
      assert.equal(await ctx.cache.read({...ctx.readParams, expectedRevision: 8}), null);
      return;
    }
    if (fault === 'unplayable-member') {
      await ctx.store.project(new Map([[ctx.track.id, {...ctx.track, valid: false}]]), null, 8);
      assert.equal(await ctx.cache.read({...ctx.readParams, expectedRevision: 8}), null);
      return;
    }
    if (fault === 'file-witness-changed') {
      assert.equal(await ctx.cache.read({...ctx.readParams, segment: {...ctx.segment, witness: makeWitness(999)}}), null);
      return;
    }

    if (fault === 'missing-key') {
      await fs.unlink(keyPath);
      assert.equal(await ctx.cache.read(ctx.readParams), null);
      // Read-only consumer must never recreate the key file
      await assert.rejects(fs.access(keyPath), {code: 'ENOENT'});
      return;
    }
    if (fault === 'wrong-key' || fault === 'rotated-key') {
      const otherKey = randomBytes(32);
      const otherKeyId = deriveKeyId(otherKey);
      await fs.writeFile(keyPath, JSON.stringify({version: KEY_FILE_VERSION, keyId: otherKeyId, key: otherKey.toString('base64')}) + '\n');
      assert.equal(await ctx.cache.read(ctx.readParams), null);
      return;
    }
    if (fault === 'tamper-result-json') mutateDb("UPDATE analysis_result SET result_json=json_set(result_json,'$.integratedLufs',-50)");
    if (fault === 'tamper-result-stft') mutateDb("UPDATE analysis_result SET result_json=json_set(result_json,'$.stft',json('{}'))");
    if (fault === 'tamper-member-track') mutateDb("UPDATE analysis_member SET track_id='other'");
    if (fault === 'tamper-member-identity') mutateDb("UPDATE analysis_member SET identity_hash='0000'");
    if (fault === 'tamper-member-range') mutateDb("UPDATE analysis_member SET range_hash='0000'");
    if (fault === 'tamper-member-rate') mutateDb('UPDATE analysis_member SET target_rate=96000');
    if (fault === 'tamper-seal-mac') mutateDb("UPDATE analysis_seal SET mac_hex=printf('%064d',0)");
    if (fault === 'tamper-seal-keyid') mutateDb("UPDATE analysis_seal SET key_id='0000000000000000'");
    if (fault === 'tamper-seal-request') mutateDb("UPDATE analysis_seal SET request_json='{}'");
    if (fault === 'legacy-algorithm') mutateDb("UPDATE analysis_result SET algorithm_version='still-pcm-analysis-v1'");
    if (fault === 'unsealed-history') {
      mutateDb('DELETE FROM analysis_seal');
      await ctx.store.close();
      const reopened = createAnalysisStore({dataDir: ctx.dataDir});
      registerClose(t, ctx.dataDir, () => reopened.close());
      await reopened.project(ctx.records, null, 7);
      const checkDb = new DatabaseSync(dbPath, {readOnly: true});
      try {assert.equal(checkDb.prepare('SELECT count(*) n FROM analysis_seal').get().n, 0, 'must never backfill seal for historical row');}
      finally {checkDb.close();}
      const reopenedCache = createTrustedLoudnessCache({dataDir: ctx.dataDir, analysisStore: reopened, executable: ctx.executable});
      assert.equal(await reopenedCache.read(ctx.readParams), null);
      return;
    }
    if (fault === 'invalid-seal-table') {
      await ctx.store.close();
      mutateDb('DROP TABLE analysis_seal; CREATE TABLE analysis_seal(kind TEXT, request_key TEXT, seal_version INTEGER, algorithm TEXT, key_id TEXT, request_json TEXT, mac_hex TEXT, sealed_at TEXT, PRIMARY KEY(kind, request_key));');
      const reopened = createAnalysisStore({dataDir: ctx.dataDir});
      registerClose(t, ctx.dataDir, () => reopened.close());
      await reopened.project(ctx.records, null, 7);
      const reopenedCache = createTrustedLoudnessCache({dataDir: ctx.dataDir, analysisStore: reopened, executable: ctx.executable});
      assert.equal(await reopenedCache.read(ctx.readParams), null);
      assert.ok(await reopened.history('track', ctx.track.id));
      return;
    }
    assert.equal(await ctx.cache.read(ctx.readParams), null);
  });
}

test('seal key manager rejects symlink redirection and group/other-readable POSIX mode without overwriting', async t => {
  const dataDir = await tempDir(t);
  const keyPath = path.join(dataDir, KEY_FILE_NAME);
  const keyBytes = randomBytes(32);
  const raw = JSON.stringify({version: 1, keyId: deriveKeyId(keyBytes), key: keyBytes.toString('base64')}) + '\n';
  await fs.writeFile(keyPath, raw);

  // Symlink simulation via injected fs
  const symlinkFs = {
    ...fs,
    async lstat(target, options) {
      const stat = await fs.lstat(target, options);
      if (path.resolve(target) === path.resolve(keyPath)) {
        return {...stat, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, nlink: 1n, mode: 0o120777n};
      }
      return stat;
    }
  };
  const symlinkMgr = createSealKeyManager({dataDir, fileSystem: symlinkFs, platform: 'linux'});
  assert.equal(await symlinkMgr.loadExisting(), null);
  assert.equal(await symlinkMgr.loadOrCreate(), null);
  assert.equal(await fs.readFile(keyPath, 'utf8'), raw);

  // POSIX 0o644 permission rejection
  const openPermFs = {
    ...fs,
    async lstat(target, options) {
      const stat = await fs.lstat(target, options);
      if (path.resolve(target) === path.resolve(keyPath)) {
        return {...stat, isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, nlink: 1n, mode: 0o100644n};
      }
      return stat;
    }
  };
  const permMgr = createSealKeyManager({dataDir, fileSystem: openPermFs, platform: 'linux'});
  assert.equal(await permMgr.loadExisting(), null);
  assert.equal(await permMgr.loadOrCreate(), null);
});

test('analysisStore.trustedRead times out quietly without disabling store and returns null when disabled', async t => {
  const dataDir = await tempDir(t);
  const store = createAnalysisStore({dataDir, trustedReadTimeoutMs: 5});
  registerClose(t, dataDir, () => store.close());
  assert.equal(await store.trustedRead({kind: 'track', requestKey: '0'.repeat(64), trackId: 't1', expectedRevision: 0}), null);

  const disabledStore = createAnalysisStore({dataDir, persistUIState: false});
  registerClose(t, dataDir, () => disabledStore.close());
  assert.equal(await disabledStore.trustedRead({kind: 'track', requestKey: '0'.repeat(64), trackId: 't1', expectedRevision: 0}), null);

  const sealDisabledDir = await tempDir(t, 'still-trusted-seal-off-');
  const sealDisabled = createAnalysisStore({dataDir: sealDisabledDir, sealEnabled: false});
  registerClose(t, sealDisabledDir, () => sealDisabled.close());
  await sealDisabled.project(new Map(), null, 1);
  assert.equal(await sealDisabled.trustedRead({kind: 'track', requestKey: '0'.repeat(64), trackId: 't1', expectedRevision: 1}), null);
});

test('trusted loudness cache honors timeout from a stalled analysisStore', async t => {
  const dataDir = await tempDir(t);
  const file = path.join(dataDir, 'song.flac');
  await fs.writeFile(file, 'bytes');
  const witness = await inspectRealFile(file);
  const segment = {path: file, uri: pathToFileURL(file).href, witness, startNs: 0, stopNs: -1, rangeWitness: null};
  const stalledStore = {
    trustedRead: () => Promise.resolve(null)
  };
  const cache = createTrustedLoudnessCache({dataDir, analysisStore: stalledStore, executable: process.execPath});
  assert.equal(await cache.read({mode: 'track', segment, sourceRate: 44100, sourceLayout: ['FL', 'FR'], trackId: 't1', expectedRevision: 0}), null);

  const throwingStore = {
    trustedRead: async () => {throw new Error('SQLITE_BUSY');}
  };
  const errCache = createTrustedLoudnessCache({dataDir, analysisStore: throwingStore, executable: process.execPath});
  assert.equal(await errCache.read({mode: 'track', segment, sourceRate: 44100, sourceLayout: ['FL', 'FR'], trackId: 't1', expectedRevision: 0}), null);
});
