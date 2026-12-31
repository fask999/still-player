'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {newAssetId} = require('../src/main/edition-overrides');
const {createHandlers, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const journal = require('../src/main/journal-store');
const {createLyricsService} = require('../src/main/lyrics');

async function tempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
  const closers = [];
  t.after(async () => {
    for (const fn of closers) await fn();
    await fsp.rm(dir, {recursive: true, force: true});
  });
  return {dir, close: fn => closers.push(fn)};
}

test('Batch 3a: journal:mark + journal:save + journal:replay preserves mark time vs save time, creates backup & anchor table at user_version=1, and enforces file witness', async t => {
  const {dir, close} = await tempDir(t, 'still-v17-anchor-');
  const assetId = newAssetId();
  const occurrence = 'a'.repeat(64);
  const pcm = {format: 'S16LE', sampleRate: 44100, bitsPerSample: 16, containerBits: 16, channels: 2, layout: 'interleaved'};
  const track = {id: 't1', assetId, subsong: 0, title: 'Nocturne', artist: 'Chopin', album: 'Preludes', duration: 300, sampleRate: 44100, path: path.join(dir, 'a.flac'), valid: true, supported: true};
  let currentPos = 156.42;
  let currentWitness = 'witness-v1';
  let currentStopNs = -1;
  const seeks = [];

  const handlers = createHandlers({
    dataDir: dir,
    library: {
      list: () => ({tracks: [track], revision: 1}),
      getSnapshotState: () => ({revision: 1}),
      getStatus: () => ({readOnly: false}),
      getTrack: id => (id === 't1' ? track : null),
      resolveGStreamerLocation: async () => ({path: track.path, uri: 'file:///a.flac', witness: currentWitness, startNs: 0, stopNs: currentStopNs})
    },
    coordinator: {
      getState: async () => ({
        available: true, state: 'playing', source: 'local', generation: 7, revision: 3,
        playbackOccurrence: occurrence, position: currentPos, duration: 300,
        currentTrackId: 't1', currentTrack: track,
        output: {name: 'RME ADI-2', mode: 'wasapi-exclusive'},
        signalPath: {mode: 'wasapi-exclusive', source: pcm, output: pcm},
        submittedSignalPath: {
          mode: 'wasapi-exclusive', token: 1, epoch: 1, source: pcm, output: pcm, hardware: pcm, precisionLoss: 'none',
          submission: {validFrames: '4096', gainFirst: 1, gainLast: 1, gainRamp: false, silent: false, tpdfSamples: '0', quantization: 'none'}
        },
        pcmPolicy: {loudness: {mode: 'off'}}
      }),
      getEngineState: async () => ({available: true}),
      commandForCurrentSource: async (_src, _gen, method, arg) => {
        const sec = typeof arg === 'object' && arg !== null ? arg.position : arg;
        seeks.push({method, sec, playbackOccurrence: arg?.playbackOccurrence ?? null});
        currentPos = sec;
        return {available: true, state: 'playing', position: sec, generation: 7, playbackOccurrence: occurrence};
      }
    },
    settings: {get: () => ({})},
    window: () => null
  });
  close(() => handlers.closePlaybackContext());

  // 1) Mark at 156.42s, then playback advances to 240s while user writes note
  const marked = await handlers['journal:mark']({kind: 'playhead', trackId: 't1', generation: 7, playbackOccurrence: occurrence}, {id: 1});
  assert.match(marked.markRef, /^mark1_/u);
  assert.equal(marked.positionMs, 156420);
  assert.equal(marked.playbackSnapshot.bitPerfect, true);
  currentPos = 240;

  // Save using markRef -> anchor stays at 156.42s, NOT 240s!
  const saved = await handlers['journal:save']({targetKind: 'track', assetId, body: '弦乐群进入，声场变紧。', markRef: marked.markRef}, {id: 1});
  assert.equal(saved.anchor.positionMs, 156420);
  assert.equal(saved.anchor.sourceKind, 'playhead');
  assert.equal(saved.playbackSnapshot.positionSec, 156.42);
  // Hashes/witness must NEVER leak to renderer
  assert.equal(Object.hasOwn(saved.anchor, 'identityHash'), false);
  assert.equal(Object.hasOwn(saved.anchor, 'rangeHash'), false);

  // Verify SQLite user_version remains 1 and consistent pre-anchor backup was created
  const files = await fsp.readdir(dir);
  assert.ok(files.some(name => name.startsWith('journal.sqlite.pre-anchor-v1-')), 'must create consistent pre-anchor backup before first anchor table creation');
  const db = new DatabaseSync(path.join(dir, 'journal.sqlite'), {readOnly: true});
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='journal_anchor_v1'").get());
  db.close();

  // 2) Replay with 2s pre-roll -> seeks to 154.42s without changing output/PEQ/volume
  const replayed = await handlers['journal:replay']({
    entryId: saved.entryId, expectedRevision: saved.revision, mode: 'current-track',
    preRollMs: 2000, generation: 7, playbackOccurrence: occurrence
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.targetSec, 154.42);
  assert.deepEqual(seeks, [{method: 'seek', sec: 154.42, playbackOccurrence: occurrence}]);

  // 3) Replay rejected when file witness changes (preserves text, refuses replay)
  currentWitness = 'witness-v2-modified';
  await assert.rejects(handlers['journal:replay']({
    entryId: saved.entryId, expectedRevision: saved.revision, mode: 'current-track',
    preRollMs: 0, generation: 7, playbackOccurrence: occurrence
  }), {code: 'STILL_BOOKMARK_CHANGED'});

  // 4) SQL keyword search works & Markdown export keeps readable numbers (-14.2, 156.42) without HTML entity mangling
  const found = await handlers['journal:list']({query: '声场'});
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].entryId, saved.entryId);
  const notFound = await handlers['journal:list']({query: '不存在的词'});
  assert.equal(notFound.items.length, 0);

  const md = journal.formatJournalMarkdown([{
    titleSnapshot: 'Test -14.2 dB',
    body: 'Position 02:36.420 at -14.2 LUFS <script>',
    anchor: saved.anchor
  }]);
  assert.equal(md.includes('-14.2'), true, 'numbers and minus signs must remain readable');
  assert.equal(md.includes('02:36.420'), true);
  assert.equal(md.includes('<script>'), false, 'HTML tags must still be escaped');
  assert.equal(md.includes('timeAnchor'), true);
});

test('Batch 3b: read-only / recovery mode allows journal:export without writing SQLite, while smoke mode blocks export', async t => {
  const {dir, close} = await tempDir(t, 'still-v17-ro-export-');
  const assetId = newAssetId();
  const track = {id: 't1', assetId, title: 'A', artist: 'B', album: 'C', valid: true, supported: true};
  const rwStore = journal.createJournalStore({dataDir: dir});
  await rwStore.save({targetKind: 'track', assetIds: [assetId], titleSnapshot: 'A', artistSnapshot: 'B', albumSnapshot: 'C', body: 'rescue me -12.5 dB'});
  await rwStore.close();

  const outPath = path.join(dir, 'rescue.md');
  const recoveryHandlers = createHandlers({
    dataDir: dir,
    persistUIState: false,
    getRuntimeState: () => ({readOnly: true}),
    library: {list: () => ({tracks: [track], revision: 1}), getStatus: () => ({readOnly: true})},
    coordinator: {getState: async () => ({available: false, state: 'stopped'}), getEngineState: async () => ({available: false})},
    settings: {get: () => ({})},
    showSaveDialog: async () => ({canceled: false, filePath: outPath}),
    window: () => null
  });
  close(() => recoveryHandlers.closePlaybackContext());

  assert.equal(RECOVERY_READ_CHANNELS.has('journal:export'), true);
  assert.equal(SMOKE_READ_CHANNELS.has('journal:export'), false);
  const exported = await recoveryHandlers['journal:export']({format: 'md', scope: 'all'});
  assert.deepEqual(exported, {saved: true});
  const text = await fsp.readFile(outPath, 'utf8');
  assert.match(text, /rescue me -12\.5 dB/u);
  // Read-only export must NEVER have created journal_anchor_v1
  const db = new DatabaseSync(path.join(dir, 'journal.sqlite'), {readOnly: true});
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='journal_anchor_v1'").get(), undefined);
  db.close();

  const smokeHandlers = createHandlers({
    dataDir: dir,
    smokeMode: true,
    persistUIState: false,
    getRuntimeState: () => ({smoke: true}),
    library: {list: () => ({tracks: [track], revision: 1}), getStatus: () => ({readOnly: true})},
    coordinator: {getState: async () => ({available: false, state: 'stopped'}), getEngineState: async () => ({available: false})},
    settings: {get: () => ({})},
    showSaveDialog: async () => ({canceled: false, filePath: path.join(dir, 'smoke.md')}),
    window: () => null
  });
  close(() => smokeHandlers.closePlaybackContext());
  await assert.rejects(smokeHandlers['journal:export']({format: 'md', scope: 'all'}), {code: 'ERR_JOURNAL_UNAVAILABLE'});
});

test('Batch 3c: lyrics.migrateRelocatedTracks preserves manual lyrics bindings and offsetMs across trackId relocation', async t => {
  const {dir, close} = await tempDir(t, 'still-v17-lyrics-reloc-');
  const lrcFile = path.join(dir, 'manual.lrc');
  await fsp.writeFile(lrcFile, '[00:01.00]Hello relocated world\n', 'utf8');
  let tracks = [{id: 'old-track-id', path: path.join(dir, 'old.flac'), title: 'Song', artist: 'Artist', duration: 120}];
  const svc = createLyricsService({
    dataDir: dir,
    getTrack: id => tracks.find(tr => tr.id === id) || null,
    getSettings: () => ({onlineEnabled: false, cacheEnabled: true})
  });
  close(() => svc.close());
  await svc.initialize();
  await svc.importFile({trackId: 'old-track-id', path: lrcFile});
  await svc.setOffset({trackId: 'old-track-id', offsetMs: 1250});

  // Simulate library relocation assigning a new trackId
  tracks = [{id: 'new-track-id', path: path.join(dir, 'moved', 'old.flac'), title: 'Song', artist: 'Artist', duration: 120}];
  const migrated = await svc.migrateRelocatedTracks([{fromId: 'old-track-id', toId: 'new-track-id'}]);
  assert.equal(migrated.migrated, 1);

  const resolved = await svc.resolve({trackId: 'new-track-id'});
  assert.equal(resolved.bound, true);
  assert.equal(resolved.offsetMs, 1250);
  assert.equal(resolved.lines[0].text, 'Hello relocated world');
});
