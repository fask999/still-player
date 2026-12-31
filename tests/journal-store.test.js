'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {newAssetId} = require('../src/main/edition-overrides');
const {createHandlers, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');
const {writeProtectedExport} = require('../src/main/hifi-report');
const journal = require('../src/main/journal-store');

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-journal-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  return {dir, close: fn => closers.push(fn)};
}
function track(assetId, extra = {}) {
  return {id: extra.id || assetId.slice(0, 8), assetId, title: extra.title || 'Nocturne', artist: extra.artist || 'Artist',
    album: extra.album || 'Night', albumArtist: extra.albumArtist || 'Artist', editionKey: extra.editionKey || null,
    editionShortLabel: extra.editionShortLabel || null, discNumber: extra.discNumber || 1, trackNumber: extra.trackNumber || 1,
    valid: extra.valid !== false, supported: extra.supported !== false, ...extra, assetId};
}
function library(tracks, status = {}) {
  return {list: () => ({tracks, revision: 1}), getStatus: () => ({readOnly: false, ...status}), getTrack: id => tracks.find(item => item.id === id)};
}
function handlersFor(t, tracks, options = {}) {
  const handlers = createHandlers({library: library(tracks, options.status), dataDir: options.dataDir, persistUIState: options.persistUIState,
    getLibraryTracks: () => tracks, getRuntimeState: options.getRuntimeState || (() => ({})), journalStore: options.journalStore,
    coordinator: {getState: async () => options.player || {available: false, state: 'stopped'}, getEngineState: async () => ({available: true})},
    settings: {get: () => ({})}, showSaveDialog: options.showSaveDialog, dialog: options.dialog, window: () => null});
  if (typeof options.close === 'function') options.close(() => handlers.closePlaybackContext());
  else t.after(() => handlers.closePlaybackContext());
  return handlers;
}
function playing(assetId, editionKey, overrides = {}) {
  const pcm = {format: 'S16LE', sampleRate: 44100, bitsPerSample: 16, containerBits: 16, channels: 2, layout: 'interleaved'};
  const submission = overrides.submission === undefined
    ? {validFrames: '4096', gainFirst: 1, gainLast: 1, gainRamp: false, silent: false, tpdfSamples: '0', quantization: 'none'}
    : overrides.submission;
  return {available: true, state: 'playing', source: 'local', currentTrackId: 't1', currentTrack: track(assetId, {id: 't1', editionKey}),
    position: 75, output: {name: 'RME ADI-2', mode: 'wasapi-exclusive'}, signalPath: {mode: 'wasapi-exclusive', source: pcm, output: pcm},
    submittedSignalPath: {mode: 'wasapi-exclusive', token: 2, epoch: 3, source: pcm, output: pcm, hardware: pcm, precisionLoss: 'none',
      ...(submission !== null ? {submission} : {})},
    pcmPolicy: {loudness: {mode: 'off'}}, ...overrides};
}

test('validateJournalBody rejects 2001 characters and keeps only legal breaks', () => {
  assert.equal(journal.MAX_JOURNAL_BODY_CHARS, 2000);
  assert.equal(journal.MAX_JOURNAL_BODY_BYTES, 8192);
  assert.equal(journal.MAX_JOURNAL_EDITION_ASSETS, 100);
  assert.equal(journal.MAX_JOURNAL_ENTRIES, 10000);
  assert.equal(journal.MAX_JOURNAL_TOTAL_BYTES, 80 * 1024 * 1024);
  assert.equal(journal.JOURNAL_SCHEMA_VERSION, 1);
  assert.equal(journal.validateJournalBody('a'.repeat(2000)), 'a'.repeat(2000));
  assert.throws(() => journal.validateJournalBody('a'.repeat(2001)), {code: 'ERR_STILL_BAD_INPUT'});
  assert.throws(() => journal.validateJournalBody(' \u0000\u200b '), {code: 'ERR_STILL_BAD_INPUT'});
  assert.equal(journal.validateJournalBody(' \u0000hello\tthere\n'), 'hello\tthere');
  assert.equal(journal.journalEnabled(), process.env.STILL_JOURNAL !== '0');
});

test('playback snapshot drops paths, serials and unproven fields', () => {
  const empty = journal.sanitizePlaybackSnapshot(null);
  assert.equal(Object.values(empty).every(value => value === null), true);
  const proven = journal.provePlaybackSnapshot(playing('ast1_11111111-1111-4111-8111-111111111111'), {
    targetKind: 'track', assetIds: ['ast1_11111111-1111-4111-8111-111111111111']});
  assert.equal(proven.deviceDisplayName, 'RME ADI-2');
  assert.equal(proven.outputMode, 'wasapi-exclusive');
  assert.equal(proven.sampleRate, 44100);
  assert.equal(proven.transport, 'PCM');
  assert.equal(proven.bitPerfect, true);
  assert.equal(proven.positionSec, 75);
  assert.equal(proven.deemphasisApplied, null);
  // v1.7 unified Bit-Perfect verdict: non-unity gain is never Bit-Perfect, missing submission is unknown (null).
  const attenuated = journal.provePlaybackSnapshot(playing('ast1_11111111-1111-4111-8111-111111111111', undefined, {
    submission: {gainFirst: 0.5, gainLast: 0.5, gainRamp: false, silent: false, tpdfSamples: '0', quantization: 'gain'}
  }), {targetKind: 'track', assetIds: ['ast1_11111111-1111-4111-8111-111111111111']});
  assert.equal(attenuated.bitPerfect, false);
  const unproven = journal.provePlaybackSnapshot(playing('ast1_11111111-1111-4111-8111-111111111111', undefined, {
    submission: null
  }), {targetKind: 'track', assetIds: ['ast1_11111111-1111-4111-8111-111111111111']});
  assert.equal(unproven.bitPerfect, null);
  const leaked = journal.sanitizePlaybackSnapshot({deviceDisplayName: 'D:\\secret\\dac', outputMode: 'wasapi-exclusive',
    sampleRate: 44100, transport: 'PCM', peqPresetName: 'serial-00112233445566778899aabbccddeeff'});
  assert.equal(leaked.deviceDisplayName, null);
  assert.equal(leaked.peqPresetName, null);
  assert.equal(journal.formatJournalMarkdown([{titleSnapshot: 'A', body: '<img>\u0000*'}]).includes('<img>'), false);
  assert.match(journal.formatJournalMarkdown([{titleSnapshot: 'A', body: '<img>'}]), /&#60;img&#62;/u);
});

test('journal store stays lazy, isolates analysis.sqlite, and preserves damage', async t => {
  const {dir, close} = await directory(t);
  const store = journal.createJournalStore({dataDir: dir, maxEntries: 3, maxTotalBytes: 40});
  close(() => store.close());
  assert.deepEqual(await store.list(), {items: [], nextCursor: null, total: 0, available: true, readOnly: false, enabled: true});
  assert.equal(await fs.stat(path.join(dir, 'journal.sqlite')).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.join(dir, 'analysis.sqlite')).then(() => true, () => false), false);
  const assetA = newAssetId(), assetB = newAssetId(), assetC = newAssetId();
  const created = await store.save({targetKind: 'edition', assetIds: [assetA, assetB], titleSnapshot: 'Album', artistSnapshot: 'Artist',
    albumSnapshot: 'Album', editionHint: '原 1984 日版首压', body: 'first', playbackSnapshot: null, liveAssetIds: [assetA, assetB]});
  assert.equal(created.revision, 1);
  assert.equal(created.orphaned, false);
  assert.deepEqual(created.assetIds, [assetA, assetB]);
  await store.close();
  const db = new DatabaseSync(path.join(dir, 'journal.sqlite'), {readOnly: true});
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare("PRAGMA table_list('journal_entry')").get().strict, 1);
  assert.equal(db.prepare("SELECT sql FROM sqlite_schema WHERE name='idx_journal_asset'").get().sql.includes('asset_id, entry_id'), true);
  db.close();
  const again = journal.createJournalStore({dataDir: dir, maxEntries: 3, maxTotalBytes: 40});
  close(() => again.close());
  const edited = await again.save({entryId: created.entryId, expectedRevision: 1, targetKind: 'edition', body: 'edited', liveAssetIds: [assetB]});
  assert.equal(edited.revision, 2);
  assert.equal(edited.playbackSnapshot, null);
  assert.equal(edited.body, 'edited');
  await assert.rejects(again.save({entryId: created.entryId, expectedRevision: 1, targetKind: 'edition', body: 'stale'}), {code: 'ERR_JOURNAL_REVISION'});
  await assert.rejects(again.delete({entryId: created.entryId, expectedRevision: 1}), {code: 'ERR_JOURNAL_REVISION'});
  assert.equal((await again.list({liveAssetIds: [assetB]})).items[0].body, 'edited');
  const split = await again.list({anyAssetIds: [assetA], liveAssetIds: [assetC]});
  assert.equal(split.items.length, 1);
  assert.equal(split.items[0].editionHint, '原 1984 日版首压');
  assert.equal(split.items[0].orphaned, true);
  assert.equal((await again.list({assetId: assetC, liveAssetIds: [assetC]})).items.length, 0);
  const other = await again.save({targetKind: 'track', assetIds: [assetC], titleSnapshot: 'Solo', artistSnapshot: 'Artist', albumSnapshot: 'Solo',
    body: 'second', liveAssetIds: [assetC]});
  const merged = await again.list({anyAssetIds: [assetA, assetC], liveAssetIds: [assetA, assetC]});
  assert.deepEqual(merged.items.map(item => item.entryId).sort(), [created.entryId, other.entryId].sort());
  await assert.rejects(again.save({targetKind: 'edition', assetIds: Array.from({length: 101}, () => newAssetId()), titleSnapshot: 'X',
    artistSnapshot: 'Y', albumSnapshot: 'Z', body: 'too many'}), {code: 'ERR_JOURNAL_LIMIT'});
  await again.save({targetKind: 'track', assetIds: [newAssetId()], titleSnapshot: 'Third', artistSnapshot: 'A', albumSnapshot: 'B', body: 'third'});
  await assert.rejects(again.save({targetKind: 'track', assetIds: [newAssetId()], titleSnapshot: 'Fourth', artistSnapshot: 'A', albumSnapshot: 'B', body: 'fourth'}), {code: 'ERR_JOURNAL_LIMIT'});
  assert.equal((await again.list()).total, 3);
  const removed = await again.delete({entryId: other.entryId, expectedRevision: other.revision});
  assert.deepEqual(removed, {deleted: true, entryId: other.entryId});
  await assert.rejects(again.delete({entryId: other.entryId, expectedRevision: other.revision}), {code: 'ERR_JOURNAL_NOT_FOUND'});
  const page = await again.list({limit: 1});
  assert.equal(page.items.length, 1);
  assert.equal(page.total, 2);
  const rest = await again.list({limit: 1, cursor: page.nextCursor});
  assert.equal(rest.items.length, 1);
  assert.notEqual(rest.items[0].entryId, page.items[0].entryId);
  await again.close();
  const file = path.join(dir, 'journal.sqlite');
  const bytes = await fs.readFile(file);
  await fs.writeFile(file, Buffer.from('not a database'));
  const damaged = journal.createJournalStore({dataDir: dir});
  close(() => damaged.close());
  const blocked = await damaged.list();
  assert.equal(blocked.available, false);
  assert.equal(blocked.corrupted, true);
  await assert.rejects(damaged.save({targetKind: 'track', assetIds: [assetA], titleSnapshot: 'A', artistSnapshot: 'B', albumSnapshot: 'C', body: 'nope'}), {code: 'ERR_JOURNAL_UNAVAILABLE'});
  assert.equal(Buffer.compare(await fs.readFile(file), Buffer.from('not a database')), 0);
  await damaged.close();
  await fs.writeFile(file, bytes);
  const higher = new DatabaseSync(file);
  higher.exec('PRAGMA user_version=2');
  higher.close();
  const kept = await fs.readFile(file);
  const future = journal.createJournalStore({dataDir: dir});
  close(() => future.close());
  assert.equal((await future.list()).corrupted, true);
  await assert.rejects(future.save({targetKind: 'track', assetIds: [assetA], titleSnapshot: 'A', artistSnapshot: 'B', albumSnapshot: 'C', body: 'nope'}), {code: 'ERR_JOURNAL_UNAVAILABLE'});
  assert.equal(Buffer.compare(await fs.readFile(file), kept), 0);
});

test('IPC journal commands follow lifecycle, gates, snapshot and export rules', async t => {
  const {dir, close} = await directory(t);
  const editionKey = `ed1_${'ab'.repeat(32)}`;
  const first = track(newAssetId(), {id: 't1', editionKey, editionShortLabel: '原版', trackNumber: 1});
  const second = track(newAssetId(), {id: 't2', editionKey, title: 'Second', trackNumber: 2});
  let tracks = [first, second];
  const handlers = handlersFor(t, tracks, {dataDir: dir, close, player: playing(first.assetId, editionKey)});
  assert.equal((await handlers['journal:list']({})).items.length, 0);
  assert.equal(await fs.stat(path.join(dir, 'journal.sqlite')).then(() => true, () => false), false);
  await assert.rejects(handlers['journal:save']({targetKind: 'track', assetId: first.assetId, body: 'hello', path: 'D:\\secret.flac'}), {code: 'ERR_STILL_BAD_INPUT'});
  assert.equal(await fs.stat(path.join(dir, 'journal.sqlite')).then(() => true, () => false), false);
  const created = await handlers['journal:save']({targetKind: 'track', assetId: first.assetId, body: '  hello\u0000 ', capturePlayback: true});
  assert.equal(created.body, 'hello');
  assert.equal(created.playbackSnapshot.deviceDisplayName, 'RME ADI-2');
  assert.equal(created.playbackSnapshot.positionSec, 75);
  assert.equal(Object.hasOwn(created.playbackSnapshot, 'path'), false);
  const edited = await handlers['journal:save']({entryId: created.entryId, expectedRevision: 1, targetKind: 'track', assetId: first.assetId, body: 'revised'});
  assert.equal(edited.revision, 2);
  assert.equal(edited.playbackSnapshot.deviceDisplayName, 'RME ADI-2');
  const edition = await handlers['journal:save']({targetKind: 'edition', editionKey, body: 'album note', capturePlayback: false});
  assert.deepEqual(edition.assetIds, [first.assetId, second.assetId]);
  assert.equal(edition.editionHint, '原版');
  assert.equal(edition.playbackSnapshot, null);
  await handlers.journalStore.close();
  const splitHandlers = handlersFor(t, [track(first.assetId, {id: 't1', editionKey: `ed1_${'cd'.repeat(32)}`}), track(second.assetId, {id: 't2', editionKey: `ed1_${'ef'.repeat(32)}`})], {dataDir: dir, close});
  const left = await splitHandlers['journal:list']({editionKey: `ed1_${'cd'.repeat(32)}`});
  const right = await splitHandlers['journal:list']({editionKey: `ed1_${'ef'.repeat(32)}`});
  assert.equal(left.items.filter(item => item.entryId === edition.entryId && item.editionHint === '原版').length, 1);
  assert.equal(right.items.filter(item => item.entryId === edition.entryId).length, 1);
  await splitHandlers.journalStore.close();
  const replacement = track(newAssetId(), {id: 't9', title: 'Replacement'});
  const replaced = handlersFor(t, [replacement], {dataDir: dir, close});
  const orphaned = await replaced['journal:list']({orphanedOnly: true});
  assert.equal(orphaned.items.some(item => item.entryId === created.entryId && item.orphaned === true), true);
  assert.equal((await replaced['journal:list']({assetId: replacement.assetId})).items.length, 0);
  await replaced.journalStore.close();
  const readOnly = handlersFor(t, [first], {dataDir: dir, close, persistUIState: false});
  await assert.rejects(readOnly['journal:save']({targetKind: 'track', assetId: first.assetId, body: 'blocked'}), {code: 'ERR_JOURNAL_UNAVAILABLE'});
  const smoke = handlersFor(t, [first], {dataDir: dir, close, getRuntimeState: () => ({smoke: true})});
  await assert.rejects(smoke['journal:save']({targetKind: 'track', assetId: first.assetId, body: 'blocked'}), {code: 'ERR_JOURNAL_UNAVAILABLE'});
  const before = await fs.readFile(path.join(dir, 'journal.sqlite'));
  const previous = process.env.STILL_JOURNAL;
  process.env.STILL_JOURNAL = '0';
  t.after(() => {if (previous === undefined) delete process.env.STILL_JOURNAL; else process.env.STILL_JOURNAL = previous;});
  const disabled = handlersFor(t, [first], {dataDir: dir, close});
  assert.equal((await disabled['app:bootstrap']({})).capabilities.journalEnabled, false);
  await assert.rejects(disabled['journal:save']({targetKind: 'track', assetId: first.assetId, body: 'off'}), {code: 'ERR_JOURNAL_UNAVAILABLE'});
  assert.equal(Buffer.compare(await fs.readFile(path.join(dir, 'journal.sqlite')), before), 0);
  process.env.STILL_JOURNAL = previous === undefined ? '' : previous;
  if (previous === undefined) delete process.env.STILL_JOURNAL;
  const destination = path.join(dir, 'out.md');
  let exportRequest;
  const exporting = handlersFor(t, [first, second], {dataDir: dir, close, showSaveDialog: async request => {exportRequest = request; return {canceled: false, filePath: destination};}});
  assert.deepEqual(await exporting['journal:export']({format: 'md', scope: 'entry', entryId: created.entryId}), {saved: true});
  assert.equal(exportRequest.defaultPath, 'STILL-journal.md');
  assert.equal((await fs.readFile(destination, 'utf8')).includes('<'), false);
  assert.match(await fs.readFile(destination, 'utf8'), /revised/u);
  await exporting.journalStore.close();
  const cancelling = handlersFor(t, [first], {dataDir: dir, close, showSaveDialog: async () => ({cancelled: true})});
  assert.deepEqual(await cancelling['journal:export']({format: 'json', scope: 'all'}), {cancelled: true});
  await assert.rejects(writeProtectedExport({file: path.join(dir, 'album.cue.md'), format: 'md', dataDir: dir, bytes: Buffer.from('# no')}), {code: 'ERR_REPORT_DESTINATION'});
  assert.equal(await fs.stat(path.join(dir, 'album.cue.md')).then(() => true, () => false), false);
  await assert.rejects(cancelling['journal:export']({format: 'md', scope: 'all', entryId: created.entryId}), {code: 'ERR_STILL_BAD_INPUT'});
  await cancelling.journalStore.close();
  assert.equal(SMOKE_READ_CHANNELS.has('journal:list'), true);
  assert.equal(RECOVERY_READ_CHANNELS.has('journal:list'), true);
  assert.equal(SMOKE_READ_CHANNELS.has('journal:export'), false);
  assert.equal(RECOVERY_READ_CHANNELS.has('journal:export'), true);
  for (const channel of ['journal:save', 'journal:delete', 'journal:mark', 'journal:replay']) {
    assert.equal(SMOKE_READ_CHANNELS.has(channel), false);
    assert.equal(RECOVERY_READ_CHANNELS.has(channel), false);
  }
  const listed = require('../installer/public-files.json');
  assert.ok(listed.files.length >= 120);
  assert.equal(listed.files.some(item => item.path === 'src/main/journal-store.js'), true);
  assert.equal(listed.files.some(item => item.path === 'src/main/journal-store-worker.js'), true);
});
