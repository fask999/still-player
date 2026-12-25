'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createLibraryService, trackId} = require('../src/main/library');
const {createLibraryRelocate} = require('../src/main/library-relocate');
const {createLibraryWatcher} = require('../src/main/library-watcher');
const {createResumeBookmark} = require('../src/main/resume-bookmark');
const {createSettingsService} = require('../src/main/settings');
const {createHandlers, createLibraryView, resolveHifiAlbum, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS, validateSmokePlan} = require('../src/main/smoke');
const {workTags} = require('../src/main/edition');

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-library-v3-'));
  const dataDir = path.join(dir, 'data'), oldRoot = path.join(dir, 'old'), newRoot = path.join(dir, 'new');
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    await fs.rm(dir, {recursive: true, force: true});
  });
  await Promise.all([dataDir, oldRoot, newRoot].map(directory => fs.mkdir(directory)));
  const database = path.join(dataDir, 'library.json');
  const create = extra => {
    const library = createLibraryService({dataDir, gstreamerCue: true, returnDeltas: true,
      metadataParser: () => ({common: {}, format: {duration: 60, sampleRate: 44100}}), ...options, ...extra});
    services.push(library);
    return library;
  };
  return {dir, dataDir, database, oldRoot, newRoot, create};
}

function renameFault(file, reject) {
  return {...fs, async rename(source, target) {
    if (target === file && reject()) throw Object.assign(new Error('injected rename failure'), {code: 'EIO'});
    return fs.rename(source, target);
  }};
}

test('v2 migration verifies independent backup and persists each stable asset ID', async t => {
  const {database, oldRoot, create} = await fixture(t);
  const file = path.join(oldRoot, 'album.wav');
  const id = trackId(file);
  const original = Buffer.from(JSON.stringify({version: 2, revision: 8, folders: [oldRoot],
    tracks: [{id, path: file, valid: true}], playlists: [{id: 'old', name: 'Saved', trackIds: [id, id]}]}, null, 2));
  await fs.writeFile(database, original);
  const library = create();
  const snapshot = await library.initialize();
  const installed = JSON.parse(await fs.readFile(database, 'utf8'));
  assert.equal(installed.version, 3);
  assert.equal(installed.revision, 8);
  assert.deepEqual(installed.editionOverrides, []);
  assert.deepEqual(installed.bookmarkMigrations, []);
  assert.match(snapshot.tracks[0].assetId, /^ast1_[a-f0-9-]{36}$/);
  assert.equal(snapshot.tracks[0].assetId, installed.tracks[0].assetId);
  assert.deepEqual(snapshot.playlists[0].trackIds, [id, id]);
  const backup = (await fs.readdir(path.dirname(database))).find(file => file.startsWith('library-v2-backup-'));
  assert.deepEqual(await fs.readFile(path.join(path.dirname(database), backup)), original);
  assert.equal((await create().initialize()).tracks[0].assetId, snapshot.tracks[0].assetId);
});

test('v2 migration rename failure preserves bytes and future formats reject mutation and clear', async t => {
  const {database, create, oldRoot} = await fixture(t);
  const old = JSON.stringify({version: 2, tracks: [], playlists: [], folders: [oldRoot]});
  await fs.writeFile(database, old);
  const offline = create({fileSystem: renameFault(database, () => true)});
  assert.equal((await offline.initialize()).status.readOnly, true);
  assert.equal(await fs.readFile(database, 'utf8'), old);
  await assert.rejects(offline.createPlaylist('blocked'), /read-only/i);
  const future = JSON.stringify({version: 4, tracks: [{path: path.join(oldRoot, 'one.wav'), valid: true}], playlists: []});
  await fs.writeFile(database, future);
  const newer = create();
  const snapshot = await newer.initialize({reset: true});
  assert.equal(snapshot.status.error.code, 'ERR_LIBRARY_VERSION');
  assert.equal(snapshot.tracks.length, 1);
  await assert.rejects(newer.reset(), /newer version/i);
  assert.equal(await fs.readFile(database, 'utf8'), future);
});

for (const stored of [{version: 4}, {version: 5, tracks: {}, playlists: []}, {version: 3, metadataVersion: 4, tracks: [], playlists: []}]) {
  test(`future library lock precedes schema validation: v${stored.version}`, async t => {
    const {database, create} = await fixture(t);
    const bytes = Buffer.from(JSON.stringify(stored, null, 2) + '\n');
    await fs.writeFile(database, bytes);
    const library = create();
    const {status} = await library.initialize();
    assert.equal(status.readOnly, true);
    assert.equal(status.error.code, 'ERR_LIBRARY_VERSION');
    await assert.rejects(library.reset(), {code: 'ERR_LIBRARY_VERSION'});
    await assert.rejects(library.initialize({reset: true}), {code: 'ERR_LIBRARY_VERSION'});
    assert.equal((await create().initialize({reset: true})).status.error.code, 'ERR_LIBRARY_VERSION');
    assert.deepEqual(await fs.readFile(database), bytes);
    assert.deepEqual(await fs.readdir(path.dirname(database)), ['library.json']);
  });
}

for (const method of ['reset', 'initialize']) {
  test(`${method} rechecks disk version and retains the future lock`, async t => {
    const {database, create} = await fixture(t);
    const library = create();
    await library.initialize();
    const bytes = Buffer.from(JSON.stringify({version: 99, tracks: {}}));
    await fs.writeFile(database, bytes);
    await assert.rejects(method === 'reset' ? library.reset() : library.initialize({reset: true}), {code: 'ERR_LIBRARY_VERSION'});
    assert.equal(library.getStatus().readOnly, true);
    assert.deepEqual(await fs.readFile(database), bytes);
    const replacement = '{"version":3}';
    await fs.writeFile(database, replacement);
    await assert.rejects(library.reset(), {code: 'ERR_LIBRARY_VERSION'});
    assert.equal(await fs.readFile(database, 'utf8'), replacement);
  });
}

for (const version of [1, 2, 3]) {
  test(`explicit reset recovers malformed supported v${version} with a backup`, async t => {
    const {database, create} = await fixture(t);
    const original = JSON.stringify({version, tracks: {}, playlists: []});
    await fs.writeFile(database, original);
    const library = create();
    assert.equal((await library.initialize()).status.readOnly, true);
    await library.reset();
    assert.equal(library.getStatus().recovered, true);
    assert.equal(await fs.readFile(library.getStatus().backupPath, 'utf8'), original);
    assert.deepEqual(JSON.parse(await fs.readFile(database)).tracks, []);
  });
}

test('legacy Lab view falls back without a write and newly invalid settings are rejected', async t => {
  const {dataDir} = await fixture(t);
  const file = path.join(dataDir, 'settings.json');
  const bytes = '{ "appearance": {"localView": "lab"} }\n';
  await fs.writeFile(file, bytes);
  const settings = createSettingsService({dataDir});
  t.after(() => settings.close());
  const loaded = await settings.initialize();
  assert.equal(loaded.appearance.localView, 'albums');
  assert.equal(loaded.library.watchFolders, false);
  await assert.rejects(settings.update({appearance: {localView: 'lab'}}), /Invalid setting/);
  assert.equal(await fs.readFile(file, 'utf8'), bytes);
  assert.equal((await settings.update({library: {watchFolders: true}})).library.watchFolders, true);
});

test('pure Edition edits publish affected rows and rollback atomically on save failure', async t => {
  const {database, oldRoot, create} = await fixture(t);
  const projected = [], published = [];
  let fail = false, invalidations = 0;
  const library = create({fileSystem: renameFault(database, () => fail), onDelta: value => published.push(value),
    beforePublish: () => {invalidations++;}, analysisStore: {project: records => projected.push([...records])}});
  const files = ['a.wav', 'b.wav'].map(file => path.join(oldRoot, file));
  await Promise.all(files.map(file => fs.writeFile(file, file)));
  await library.initialize();
  await library.importFiles(files);
  const [a, b] = library.list().tracks;
  const edit = (action, input) => library.updateOverride({action, expectedRevision: library.getSnapshotState().revision, ...input});
  const split = await edit('split', {assetIds: [a.assetId], shortLabel: 'First'});
  assert.equal(split.kind, 'library-delta');
  assert.match(split.editionId, /^edm1_/);
  assert.equal(split.tracks[0].editionKey, split.editionId);
  assert.equal(split.tracks[0].autoEditionKey, a.editionKey);
  assert.equal((await resolveHifiAlbum(library, split.tracks[0])).members.length, 1);
  await edit('merge', {editionId: split.editionId, assetIds: [b.assetId]});
  const renamed = await edit('rename', {editionId: split.editionId, shortLabel: 'Remaster'});
  assert.equal(renamed.tracks.length, 2);
  assert.ok(renamed.tracks.every(row => row.editionShortLabel === 'Remaster'));
  await edit('restore-auto', {assetIds: [b.assetId]});
  await assert.rejects(edit('split', {assetIds: [a.assetId, a.assetId]}), {code: 'ERR_EDITION_CONFLICT'});
  await assert.rejects(edit('rename', {editionId: split.editionId, shortLabel: '\u0007'}), {code: 'ERR_STILL_BAD_INPUT'});
  await assert.rejects(library.updateOverride({action: 'restore-auto', assetIds: [b.assetId], expectedRevision: 0}), {code: 'ERR_STILL_REVISION'});
  const before = library.list(), bytes = await fs.readFile(database);
  const projections = projected.length;
  fail = true;
  await assert.rejects(edit('rename', {editionId: split.editionId, shortLabel: 'Failed'}), /injected/);
  assert.deepEqual(await fs.readFile(database), bytes);
  assert.deepEqual(library.list().tracks, before.tracks);
  assert.equal(library.list().revision, before.revision);
  assert.equal(library.listOverrides().items[0].shortLabel, 'Remaster');
  assert.equal(projected.length, projections);
  assert.equal(published.at(-1).status.readOnly, true);
  assert.equal(invalidations, 4);
});

test('non-string Edition actions never mutate overrides, revision or database bytes', async t => {
  const {database, oldRoot, create} = await fixture(t);
  const library = create();
  const before = await importProven(library, oldRoot, [['one.wav', 'audio']]);
  const assetIds = [before.tracks[0].assetId];
  const {editionId} = await library.updateOverride({expectedRevision: before.revision, action: 'split', assetIds});
  const expectedRevision = library.list().revision, groups = library.listOverrides().items, bytes = await fs.readFile(database);
  for (const action of [['split'], ['merge'], ['restore-auto'], {toString: () => 'split'}, null, 123]) {
    const input = {action, expectedRevision, assetIds, ...(action?.[0] === 'merge' ? {editionId} : {})};
    await assert.rejects(library.updateOverride(input), {code: 'ERR_STILL_BAD_INPUT'});
    assert.equal(library.list().revision, expectedRevision);
    assert.deepEqual(library.listOverrides().items, groups);
    assert.deepEqual(await fs.readFile(database), bytes);
  }
});

test('Work uses format-specific explicit tags and never infers from grouping or composer', () => {
  const tags = entries => Object.entries(entries).map(([id, value]) => ({id, value}));
  assert.deepEqual(workTags({vorbis: tags({WORK: ' Concerto ', MOVEMENTNAME: 'Adagio', MOVEMENTNUMBER: '2', MOVEMENTTOTAL: '3', COMPOSER: 'Author'})}),
    {work: 'Concerto', movementName: 'Adagio', movementNumber: 2, movementTotal: 3, workComposer: 'Author'});
  assert.equal(workTags({'ID3v2.4': tags({'TXXX:WORK': 'A', MVIN: '3/4'})}).movementTotal, 4);
  assert.equal(workTags({iTunes: tags({'©wrk': 'A', '©mvn': 'Presto', '©mvi': 2, '©mvc': 4})}).movementName, 'Presto');
  assert.equal(workTags({APEv2: tags({GROUPING: 'A', PART: 1, COMPOSER: 'Author'})}).work, null);
  assert.equal(workTags({unknown: tags({WORK: 'A'})}).work, null);
  assert.equal(workTags({vorbis: tags({WORK: 'A', MOVEMENTNUMBER: 3, MOVEMENTTOTAL: 2})}).movementNumber, null);
});

function relocateFor(library, chooseRoot, now) {
  return createLibraryRelocate({getRoot: library.rootSource, scan: library.scanFolder, apply: library.applyRelocation,
    currentRevision: () => library.getSnapshotState().revision, allowed: () => !library.getStatus().readOnly, chooseRoot, now});
}

async function importProven(library, oldRoot, files) {
  for (const [name, value] of files) await fs.writeFile(path.join(oldRoot, name), value);
  await library.initialize();
  await library.importFolder(oldRoot);
  await library.applyWatchedScan(oldRoot, await library.scanFolder(oldRoot), library.getSnapshotState().revision, () => true);
  return library.list();
}

test('relocation verifies source proof, binds and consumes a token, preserves duplicate occurrences and publishes roots', async t => {
  const {database, oldRoot, newRoot, create} = await fixture(t);
  const view = createLibraryView();
  const library = create({onDelta: delta => view.apply(delta)});
  view.replace(await library.initialize());
  const before = await importProven(library, oldRoot, [['one.wav', 'authentic'], ['two.wav', 'second']]);
  for (const row of before.tracks) await fs.copyFile(row.path, path.join(newRoot, path.basename(row.path)));
  const original = before.tracks[0];
  await library.createPlaylist('Saved');
  const playlistId = library.list().playlists[0].id;
  await library.setPlaylistTracks(playlistId, [original.id, original.id]);
  const expectedRevision = library.getSnapshotState().revision;
  const relocate = relocateFor(library, () => newRoot);
  const owner = {}, requestId = 'request1', rootRef = before.roots[0].rootRef;
  const preview = await relocate.preview({action: 'start', requestId, rootRef, expectedRevision}, owner);
  assert.deepEqual(preview.items.map(row => row.proofLevel), ['verified', 'verified']);
  const firstPage = await relocate.preview({action: 'page', token: preview.token, limit: 1}, owner);
  const nextPage = await relocate.preview({action: 'page', token: preview.token, limit: 1, cursor: firstPage.nextCursor}, owner);
  assert.equal(firstPage.items.length, 1);
  assert.notEqual(nextPage.items[0].trackId, firstPage.items[0].trackId);
  for (const page of [preview, firstPage, nextPage]) {
    assert.equal(page.sourceTrackCount, 2);
    assert.equal(page.unmatchedSourceCount, 0);
    assert.equal(JSON.stringify(page).includes(JSON.stringify(oldRoot).slice(1, -1)), false);
    assert.equal(JSON.stringify(page).includes(JSON.stringify(newRoot).slice(1, -1)), false);
  }
  await assert.rejects(relocate.preview({action: 'page', token: preview.token}, {}), {code: 'ERR_RELOCATE_EXPIRED'});
  const choice = preview.items.find(row => row.trackId === original.id);
  const request = {token: preview.token, expectedRevision, choices: [{candidateId: choice.candidateId}]};
  assert.deepEqual(await relocate.submit(request, owner), {revision: expectedRevision + 1, moved: 1, unresolved: 1, bookmarkPending: false});
  assert.throws(() => relocate.submit(request, owner), {code: 'ERR_RELOCATE_EXPIRED'});
  const id = trackId(path.join(newRoot, path.basename(original.path)));
  assert.equal(library.getTrack(id).assetId, original.assetId);
  assert.deepEqual(library.list().playlists[0].trackIds, [id, id]);
  assert.deepEqual(view.snapshot().roots, library.list().roots);
  assert.equal(view.snapshot().roots[0].label, path.basename(newRoot));
  assert.ok(Object.keys(library.getTrack(id)).every(key => !key.startsWith('_')));
  assert.match(JSON.parse(await fs.readFile(database)).tracks.find(row => row.id === id)._contentProof.sha256, /^[a-f0-9]{64}$/);
});

test('relocation counts unmatched source tracks after filtering and agrees with the partial receipt', async t => {
  const {oldRoot, newRoot, create} = await fixture(t);
  const library = create(), owner = {};
  const before = await importProven(library, oldRoot, [['a.wav', 'one'], ['b.wav', 'two']]);
  const relocate = relocateFor(library, () => newRoot);
  const expectedRevision = before.revision;
  const start = requestId => relocate.preview({action: 'start', rootRef: before.roots[0].rootRef, expectedRevision, requestId}, owner);
  const empty = await start('empty');
  assert.deepEqual([empty.sourceTrackCount, empty.unmatchedSourceCount, empty.items], [2, 2, []]);
  await fs.copyFile(path.join(oldRoot, 'a.wav'), path.join(newRoot, 'a.wav'));
  const partial = await start('partial');
  assert.deepEqual([partial.sourceTrackCount, partial.unmatchedSourceCount, partial.items.length], [2, 1, 1]);
  const result = await relocate.submit({token: partial.token, expectedRevision, choices: [{candidateId: partial.items[0].candidateId}]}, owner);
  assert.deepEqual([result.moved, result.unresolved], [1, 1]);
});

test('a changed target, duplicate copy, different content and expired or cancelled previews cannot move a track', async t => {
  const {oldRoot, newRoot, create} = await fixture(t);
  const library = create();
  const before = await importProven(library, oldRoot, [['one.wav', 'authentic audio']]);
  const {rootRef} = before.roots[0], expectedRevision = before.revision, owner = {};
  const target = path.join(newRoot, 'one.wav'), duplicate = path.join(newRoot, 'duplicate.wav');
  let now = 0;
  const relocate = relocateFor(library, () => newRoot, () => now);
  const preview = requestId => relocate.preview({action: 'start', requestId, rootRef, expectedRevision}, owner);
  await fs.writeFile(target, 'impostor');
  assert.deepEqual((await preview('wrong')).items, []);
  await fs.copyFile(before.tracks[0].path, target);
  await fs.copyFile(target, duplicate);
  assert.deepEqual((await preview('duplicate')).items, []);
  await fs.unlink(duplicate);
  const valid = await preview('valid');
  assert.deepEqual(await relocate.preview({action: 'cancel', requestId: 'valid'}, owner), {cancelled: true});
  await assert.rejects(relocate.preview({action: 'page', token: valid.token}, owner), {code: 'ERR_RELOCATE_EXPIRED'});
  const expired = await preview('expired');
  now = 300001;
  await assert.rejects(relocate.preview({action: 'page', token: expired.token}, owner), {code: 'ERR_RELOCATE_EXPIRED'});
  const changed = await preview('changed');
  await fs.appendFile(target, 'something else');
  await assert.rejects(relocate.submit({token: changed.token, expectedRevision, choices: [{candidateId: changed.items[0].candidateId}]}, owner),
    {code: 'ERR_RELOCATE_PROOF'});
  assert.equal(library.list().revision, expectedRevision);
  assert.equal(library.list().tracks[0].assetId, before.tracks[0].assetId);
});

test('directory link replacement after preview fails closed and leaves the old database intact', async t => {
  const {dir, database, oldRoot, newRoot, create} = await fixture(t);
  const library = create(), owner = {};
  const before = await importProven(library, oldRoot, [['one.wav', 'music']]);
  await fs.copyFile(before.tracks[0].path, path.join(newRoot, 'one.wav'));
  const relocate = relocateFor(library, () => newRoot), expectedRevision = before.revision;
  const preview = await relocate.preview({action: 'start', rootRef: before.roots[0].rootRef, expectedRevision, requestId: 'link'}, owner);
  assert.equal(preview.items.length, 1);
  const outside = path.join(dir, 'outside'), saved = await fs.readFile(database);
  await fs.rename(newRoot, outside);
  await fs.symlink(outside, newRoot, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(relocate.submit({token: preview.token, expectedRevision, choices: [{candidateId: preview.items[0].candidateId}]}, owner),
    {code: 'ERR_RELOCATE_PROOF'});
  assert.deepEqual(await fs.readFile(database), saved);
  assert.deepEqual(library.list().roots, before.roots);
  assert.equal(library.getStatus().readOnly, false);
});

for (const kind of ['WAV', 'embedded CUE', 'WAV reimport']) {
  for (const scenario of ['timestamp only', 'identical rewrite', 'different bytes', 'missing old proof']) {
    test(`manual ${kind} refresh verifies asset identity: ${scenario}`, async t => {
      const {database, oldRoot, create} = await fixture(t);
      const embedded = kind === 'embedded CUE';
      const name = embedded ? 'record.flac' : 'record.wav';
      const bytes = embedded ? await fs.readFile(path.join(__dirname, 'fixtures', 'embedded-cuesheet.flac')) : Buffer.from('audio');
      const file = path.join(oldRoot, name);
      const library = create();
      await fs.writeFile(file, bytes);
      await library.initialize();
      await library.importFolder(oldRoot);
      const proved = scenario !== 'missing old proof';
      if (proved) await library.applyWatchedScan(oldRoot, await library.scanFolder(oldRoot), library.list().revision, () => true);
      const {tracks} = library.list();
      assert.equal(tracks.length, embedded ? 4 : 1);
      const ids = [...tracks, tracks[0]].map(row => row.id);
      await library.createPlaylist('Pinned');
      await library.setPlaylistTracks(library.list().playlists[0].id, ids);
      const {editionId} = await library.updateOverride({action: 'split', expectedRevision: library.list().revision,
        assetIds: tracks.map(row => row.assetId)});
      const before = JSON.parse(await fs.readFile(database)).tracks;
      if (scenario === 'identical rewrite') {
        await fs.writeFile(file + '.new', bytes);
        await fs.rename(file + '.new', file);
      } else if (scenario === 'different bytes') {
        const changed = Buffer.from(bytes);
        changed[changed.length - 1] ^= 1;
        await fs.writeFile(file, changed);
      }
      await fs.utimes(file, new Date(10000), new Date(10000));
      if (kind === 'WAV reimport') await library.importFiles([file]);
      else await library.refresh();
      const same = proved && scenario !== 'different bytes';
      const after = JSON.parse(await fs.readFile(database)).tracks;
      assert.equal(after.length, tracks.length);
      for (const old of before) {
        const row = after.find(item => item.id === old.id);
        assert.notEqual(row._sourceIdentity, old._sourceIdentity);
        assert.equal(row.assetId === old.assetId, same);
        assert.equal(row.editionKey === editionId, same);
        if (proved) {
          assert.equal(row._contentProof.witness, row._sourceIdentity);
          assert.equal(row._contentProof.sha256 === old._contentProof.sha256, same);
        }
        if (embedded) assert.equal(row._embeddedCueWitness, row._sourceIdentity);
      }
      const [playlist] = library.list().playlists;
      assert.deepEqual(playlist.trackIds, same ? ids : []);
      assert.deepEqual(playlist.items.map(item => item.kind), ids.map(() => same ? 'track' : 'missing'));
      assert.equal(library.listOverrides().items[0].orphanCount, same ? 0 : tracks.length);
    });
  }
}

test('embedded CUE refresh rejects mismatched saved ranges even with identical bytes', async t => {
  const {database, oldRoot, create} = await fixture(t);
  const seed = create();
  const bytes = await fs.readFile(path.join(__dirname, 'fixtures', 'embedded-cuesheet.flac'));
  await importProven(seed, oldRoot, [['record.flac', bytes]]);
  await seed.close();
  const stored = JSON.parse(await fs.readFile(database));
  stored.tracks[0]._sampleRange.stopSample--;
  stored.tracks[1]._analysisRange.startNs++;
  await fs.writeFile(database, JSON.stringify(stored));
  await fs.utimes(stored.tracks[0].path, new Date(10000), new Date(10000));
  const library = create();
  await library.initialize();
  await library.refresh();
  for (const [index, row] of stored.tracks.entries()) {
    assert.equal(library.getTrack(row.id).assetId === row.assetId, index >= 2);
  }
});

test('same path replacement preserves repeated playlist placeholders and the orphaned edition', async t => {
  const {oldRoot, create} = await fixture(t);
  const library = create();
  const before = await importProven(library, oldRoot, [['one.wav', 'audio']]);
  const [track] = before.tracks;
  await library.createPlaylist('Saved');
  const playlist = library.list().playlists[0];
  await library.setPlaylistTracks(playlist.id, [track.id, track.id]);
  const {editionId} = await library.updateOverride({action: 'split', expectedRevision: library.getSnapshotState().revision, assetIds: [track.assetId]});
  await fs.writeFile(track.path, 'different audio');
  await library.refresh();
  const replacement = library.getTrack(track.id);
  assert.notEqual(replacement.assetId, track.assetId);
  assert.notEqual(replacement.editionKey, editionId);
  assert.deepEqual(library.list().playlists[0].items.map(item => item.kind), ['missing', 'missing']);
  assert.deepEqual(library.list().playlists[0].trackIds, []);
  assert.equal(library.listOverrides().items[0].orphanCount, 1);
  await library.refresh();
  assert.deepEqual(library.list().playlists[0].items.map(item => item.kind), ['missing', 'missing']);
});

async function moveVerified(library, target, count) {
  const relocate = relocateFor(library, () => target), owner = {};
  const {revision: expectedRevision, roots: [{rootRef}]} = library.list();
  const preview = await relocate.preview({action: 'start', rootRef, expectedRevision, requestId: 'verified'}, owner);
  assert.equal(preview.items.length, count);
  const choices = preview.items.map(({candidateId, proofLevel}) => {
    assert.equal(proofLevel, 'verified');
    return {candidateId};
  });
  const result = await relocate.submit({token: preview.token, expectedRevision, choices}, owner);
  assert.equal(result.moved, count);
  return result;
}

test('relocation preserves the library and malformed bookmark when bookmark loading is disabled', async t => {
  const {dataDir, oldRoot, newRoot, database, create} = await fixture(t);
  const file = path.join(dataDir, 'resume-bookmark.json');
  const library = create({resumeBookmark: createResumeBookmark({dataDir, persistUIState: true})});
  const {tracks: [track]} = await importProven(library, oldRoot, [['one.wav', 'original']]);
  // Use a separate writer so relocation reads the damaged file rather than a cached bookmark.
  const writer = createResumeBookmark({dataDir, persistUIState: true});
  await writer.observe({source: 'local', state: 'paused', track, segment: await library.resolveGStreamerLocation(track),
    duration: 60, position: 10}, 'pause');
  assert.equal(JSON.parse(await fs.readFile(file)).trackId, track.id);
  await fs.writeFile(file, '{bad');
  await fs.copyFile(track.path, path.join(newRoot, 'one.wav'));
  const {revision} = library.list();
  const bytes = await fs.readFile(database);
  await assert.rejects(moveVerified(library, newRoot, 1), {code: 'ERR_RELOCATE_BUSY'});
  const after = library.list();
  assert.equal(after.revision, revision);
  assert.equal(after.tracks[0].id, track.id);
  assert.equal(after.tracks[0].path, track.path);
  assert.deepEqual(await fs.readFile(database), bytes);
  assert.equal(await fs.readFile(file, 'utf8'), '{bad');
});

for (const fault of ['initial read', 'observe readback', 'migration readback', 'none']) {
  test(`relocation never treats uncertain bookmark storage as empty: ${fault}`, async t => {
    const {dataDir, oldRoot, newRoot, database, create} = await fixture(t);
    const file = path.join(dataDir, 'resume-bookmark.json');
    let failing = false, arm = false, failures = 0;
    const fileSystem = {...fs, async rename(from, to) {
      await fs.rename(from, to);
      if (arm && to === file) failing = true;
    }, async open(name, flags) {
      if (failing && name === file && flags === 'r') {
        failures++;
        throw Object.assign(new Error('busy'), {code: 'EBUSY'});
      }
      return fs.open(name, flags);
    }};
    const bookmark = createResumeBookmark({dataDir, persistUIState: true, fileSystem});
    const events = [];
    const library = create({resumeBookmark: bookmark, onBookmarkMigrated(event) {events.push(event); throw new Error('renderer closed');}});
    const {tracks: [track]} = await importProven(library, oldRoot, [['one.wav', 'original']]);
    const writer = fault === 'initial read' ? createResumeBookmark({dataDir, persistUIState: true}) : bookmark;
    arm = fault === 'observe readback';
    await writer.observe({source: 'local', state: 'paused', track, segment: await library.resolveGStreamerLocation(track),
      duration: 60, position: 10}, 'pause');
    const destination = path.join(newRoot, 'one.wav');
    await fs.copyFile(track.path, destination);
    if (fault === 'initial read' || arm) {
      failing = true;
      const bytes = await fs.readFile(database);
      await assert.rejects(moveVerified(library, newRoot, 1), {code: 'ERR_RELOCATE_BUSY'});
      assert.ok(failures >= 2);
      assert.deepEqual(await fs.readFile(database), bytes);
      assert.equal(JSON.parse(await fs.readFile(file)).trackId, track.id);
      failing = false;
    }
    arm = fault === 'migration readback';
    const receipt = await moveVerified(library, newRoot, 1);
    assert.equal(receipt.bookmarkPending, true);
    await library.recoverBookmarks();
    if (arm) {
      assert.equal(JSON.parse(await fs.readFile(database)).bookmarkMigrations.length, 1);
      assert.deepEqual(events, []);
      failing = false;
      assert.equal((await bookmark.migrationSnapshot()).state, 'ready');
      await library.recoverBookmarks();
    }
    assert.deepEqual(events, [{libraryRevision: receipt.revision}]);
    assert.deepEqual(JSON.parse(await fs.readFile(database)).bookmarkMigrations, []);
    assert.equal((await bookmark.view(library)).trackId, trackId(destination));
  });
}

for (const scenario of ['CAS mismatch', 'already committed']) {
  test(`bookmark ledger cleanup does not publish on ${scenario}`, async t => {
    const {dataDir, oldRoot, newRoot, database, create} = await fixture(t);
    const file = path.join(dataDir, 'resume-bookmark.json');
    let fail = false;
    const bookmark = createResumeBookmark({dataDir, persistUIState: true, fileSystem: renameFault(file, () => fail)});
    const library = create({resumeBookmark: bookmark});
    const {tracks: [track]} = await importProven(library, oldRoot, [['one.wav', 'original']]);
    const observe = position => bookmark.observe({source: 'local', state: 'paused', track,
      segment, duration: 60, position}, 'pause');
    const segment = await library.resolveGStreamerLocation(track);
    await observe(10);
    await fs.copyFile(track.path, path.join(newRoot, 'one.wav'));
    fail = true;
    await moveVerified(library, newRoot, 1);
    await library.recoverBookmarks();
    const [record] = JSON.parse(await fs.readFile(database)).bookmarkMigrations;
    fail = false;
    if (scenario === 'CAS mismatch') await observe(20);
    else {
      const target = library.getTrack(record.target.trackId);
      const verifier = {verifyBookmarkMigration: async () => ({track: target, segment: await library.resolveGStreamerLocation(target)})};
      assert.deepEqual(await bookmark.migrate(record, verifier), {done: true, migrated: true});
    }
    await library.close();
    const events = [];
    const reopened = create({resumeBookmark: createResumeBookmark({dataDir, persistUIState: true}), onBookmarkMigrated: e => events.push(e)});
    await reopened.initialize();
    await reopened.recoverBookmarks();
    assert.deepEqual(JSON.parse(await fs.readFile(database)).bookmarkMigrations, []);
    assert.deepEqual(events, []);
  });
}

test('failed bookmark write across A to B to C recovers directly to C after restart', async t => {
  const {dataDir, database, dir, oldRoot, newRoot, create} = await fixture(t);
  const last = path.join(dir, 'last'), file = path.join(dataDir, 'resume-bookmark.json');
  await fs.mkdir(last);
  let fail = false;
  const bookmark = createResumeBookmark({dataDir, persistUIState: true, fileSystem: renameFault(file, () => fail)});
  const library = create({resumeBookmark: bookmark});
  const {tracks: [track]} = await importProven(library, oldRoot, [['one.wav', 'audio']]);
  await bookmark.observe({source: 'local', state: 'paused', track, segment: await library.resolveGStreamerLocation(track),
    duration: 60, position: 10}, 'pause');
  fail = true;
  for (const target of [newRoot, last]) {
    await fs.copyFile(track.path, path.join(target, 'one.wav'));
    assert.equal((await moveVerified(library, target, 1)).bookmarkPending, true);
  }
  await library.close();
  const migrations = JSON.parse(await fs.readFile(database)).bookmarkMigrations;
  const destination = trackId(path.join(last, 'one.wav'));
  assert.equal(migrations.length, 1);
  assert.equal(migrations[0].old.trackId, track.id);
  assert.equal(migrations[0].target.trackId, destination);
  assert.equal(JSON.parse(await fs.readFile(file)).trackId, track.id);
  const reopened = createResumeBookmark({dataDir, persistUIState: true});
  const restarted = create({resumeBookmark: reopened});
  await restarted.initialize();
  await restarted.recoverBookmarks();
  const {row} = await reopened.resolve(restarted);
  assert.equal(row.trackId, destination);
  assert.equal(row.positionMs, 10000);
  assert.deepEqual(JSON.parse(await fs.readFile(database)).bookmarkMigrations, []);
});

test('folder import identity and removed members survive relocation, restart and reimport', async t => {
  const {oldRoot, newRoot, create} = await fixture(t);
  const library = create();
  const names = ['a.wav', 'b.wav', 'c.wav'];
  for (const name of names) await fs.writeFile(path.join(oldRoot, name), name);
  await library.initialize();
  await library.importFolder(oldRoot, {createPlaylist: true});
  await library.applyWatchedScan(oldRoot, await library.scanFolder(oldRoot), library.list().revision, () => true);
  const [{id}] = library.list().playlists;
  const kept = root => ['c.wav', 'a.wav'].map(name => trackId(path.join(root, name)));
  await library.setPlaylistTracks(id, kept(oldRoot));
  await library.renamePlaylist(id, 'Edited');
  await fs.cp(oldRoot, newRoot, {recursive: true});
  await moveVerified(library, newRoot, 3);
  await library.close();
  const restarted = create();
  await restarted.initialize();
  await restarted.importFolder(newRoot, {createPlaylist: true});
  const {playlists} = restarted.list();
  assert.equal(playlists.length, 1);
  assert.equal(playlists[0].id, id);
  assert.equal(playlists[0].name, 'Edited');
  assert.deepEqual(playlists[0].trackIds, kept(newRoot));
});

test('a relocation bookmark migration survives a post-library-commit bookmark failure', async t => {
  const {dataDir, database, oldRoot, newRoot, create} = await fixture(t);
  const file = path.join(dataDir, 'resume-bookmark.json');
  let fail = false;
  const bookmark = createResumeBookmark({dataDir, persistUIState: true, fileSystem: renameFault(file, () => fail)});
  let library = create({resumeBookmark: bookmark});
  const before = await importProven(library, oldRoot, [['one.wav', 'audio']]);
  const [track] = before.tracks;
  const segment = await library.resolveGStreamerLocation(track);
  await bookmark.observe({source: 'local', state: 'paused', track, segment, duration: 60, position: 10}, 'pause');
  await fs.copyFile(track.path, path.join(newRoot, 'one.wav'));
  const owner = {}, relocate = relocateFor(library, () => newRoot);
  const expectedRevision = before.revision;
  const preview = await relocate.preview({action: 'start', rootRef: before.roots[0].rootRef, expectedRevision, requestId: 'move'}, owner);
  fail = true;
  const outcome = await relocate.submit({token: preview.token, expectedRevision, choices: [{candidateId: preview.items[0].candidateId}]}, owner);
  assert.equal(outcome.bookmarkPending, true);
  assert.equal(JSON.parse(await fs.readFile(file)).trackId, track.id);
  assert.equal(JSON.parse(await fs.readFile(database)).bookmarkMigrations.length, 1);
  await library.close();
  const reopened = createResumeBookmark({dataDir, persistUIState: true});
  library = create({resumeBookmark: reopened});
  await library.initialize();
  await library.recoverBookmarks();
  const result = await reopened.view(library);
  assert.equal(result.revision, 2);
  assert.equal(result.trackId, trackId(path.join(newRoot, 'one.wav')));
  assert.equal(result.position, 10);
  assert.deepEqual(JSON.parse(await fs.readFile(database)).bookmarkMigrations, []);
});

test('legacy offline relocation requires a distinct manual confirmation and creates no bookmark migration', async t => {
  const {dataDir, database, oldRoot, newRoot, create} = await fixture(t);
  const source = path.join(oldRoot, 'legacy.wav'), target = path.join(newRoot, 'legacy.wav');
  await fs.writeFile(source, 'audio');
  const id = trackId(source);
  await fs.writeFile(database, JSON.stringify({version: 2, tracks: [{path: source, id, valid: true}], playlists: [], folders: [oldRoot]}));
  const bookmark = createResumeBookmark({dataDir, persistUIState: true});
  const library = create({resumeBookmark: bookmark});
  const before = await library.initialize(), track = before.tracks[0];
  const segment = await library.resolveGStreamerLocation(track);
  await bookmark.observe({source: 'local', state: 'paused', track, segment, position: 10, duration: 60}, 'pause');
  await fs.rename(source, target);
  const relocate = relocateFor(library, () => newRoot), owner = {}, expectedRevision = before.revision;
  const preview = await relocate.preview({action: 'start', rootRef: before.roots[0].rootRef, expectedRevision, requestId: 'manual'}, owner);
  const [candidate] = preview.items;
  assert.equal(candidate.proofLevel, 'manual');
  const choice = {candidateId: candidate.candidateId};
  assert.throws(() => relocate.submit({token: preview.token, expectedRevision, choices: [choice]}, owner), {code: 'ERR_RELOCATE_PROOF'});
  const result = await relocate.submit({token: preview.token, expectedRevision, choices: [{...choice, confirmUnproven: true}]}, owner);
  assert.equal(result.bookmarkPending, false);
  assert.equal(library.getTrack(trackId(target)).assetId, track.assetId);
  assert.equal(await bookmark.view(library), null);
  assert.deepEqual(JSON.parse(await fs.readFile(database)).bookmarkMigrations, []);
});

for (const scenario of ['already-committed', 'new-bookmark']) {
  test(`recovery clears the migration without a second bookmark write when ${scenario}`, async t => {
    const {dataDir, database, oldRoot, newRoot, create} = await fixture(t);
    const filename = path.join(dataDir, 'resume-bookmark.json');
    let relocating = false, committedBookmark = false;
    const bookmark = createResumeBookmark({dataDir, persistUIState: true, fileSystem: {...fs, async rename(from, to) {
      if (relocating && to === filename && scenario === 'new-bookmark') throw new Error('bookmark unavailable');
      await fs.rename(from, to);
      if (relocating && to === filename) committedBookmark = true;
    }}});
    let library = create({resumeBookmark: bookmark, fileSystem: renameFault(database, () => committedBookmark)});
    const before = await importProven(library, oldRoot, [['one.wav', 'audio'], ['two.wav', 'other']]);
    const [track, second] = before.tracks;
    const observe = async item => bookmark.observe({source: 'local', state: 'paused', track: item,
      segment: await library.resolveGStreamerLocation(item), duration: 60, position: 10}, 'pause');
    await observe(track);
    await fs.copyFile(track.path, path.join(newRoot, path.basename(track.path)));
    const owner = {}, relocate = relocateFor(library, () => newRoot), expectedRevision = before.revision;
    const preview = await relocate.preview({action: 'start', rootRef: before.roots[0].rootRef, expectedRevision, requestId: 'move'}, owner);
    relocating = true;
    assert.equal((await relocate.submit({token: preview.token, expectedRevision, choices: [{candidateId: preview.items[0].candidateId}]}, owner)).bookmarkPending, true);
    await library.recoverBookmarks();
    relocating = false;
    assert.equal(JSON.parse(await fs.readFile(database)).bookmarkMigrations.length, 1);
    if (scenario === 'new-bookmark') {
      const segment = {path: second.path, witness: '1:2:3:4:5', startNs: 0, stopNs: -1};
      await bookmark.observe({source: 'local', state: 'paused', track: second, segment, duration: 60, position: 20}, 'pause');
    }
    const bytes = await fs.readFile(filename);
    await library.close();
    library = create({resumeBookmark: createResumeBookmark({dataDir, persistUIState: true})});
    await library.initialize();
    await library.recoverBookmarks();
    assert.deepEqual(await fs.readFile(filename), bytes);
    assert.deepEqual(JSON.parse(await fs.readFile(database)).bookmarkMigrations, []);
  });
}

const externalSheet = 'FILE "disc.wav" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nINDEX 01 00:30:00\n';

for (const scenario of ['different bytes', 'reimport different bytes', 'identical bytes', 'changed INDEX', 'missing old proof']) {
  test(`external CUE refresh verifies final asset identity: ${scenario}`, async t => {
    const {oldRoot, create} = await fixture(t);
    const library = create(), audio = path.join(oldRoot, 'disc.wav'), cue = path.join(oldRoot, 'disc.cue');
    await fs.writeFile(audio, 'audio');
    await fs.writeFile(cue, externalSheet);
    await library.initialize();
    await library.importFolder(oldRoot);
    if (scenario !== 'missing old proof') await library.applyWatchedScan(oldRoot, await library.scanFolder(oldRoot), library.list().revision, () => true);
    const tracks = library.list().tracks.filter(row => row.cueTrack);
    assert.equal(tracks.length, 2);
    await library.createPlaylist('Pinned');
    await library.setPlaylistTracks(library.list().playlists[0].id, tracks.map(row => row.id));
    const {editionId} = await library.updateOverride({action: 'split', expectedRevision: library.list().revision, assetIds: tracks.map(row => row.assetId)});
    const before = await fs.stat(audio, {bigint: true});
    if (scenario === 'changed INDEX') await fs.writeFile(cue, externalSheet.replace('00:30:00', '00:31:00'));
    else {
      await fs.writeFile(audio, scenario === 'identical bytes' ? 'audio' : 'other');
      await fs.utimes(audio, new Date(10000), new Date(10000));
    }
    assert.equal((await fs.stat(audio, {bigint: true})).ino, before.ino);
    if (scenario === 'reimport different bytes') await library.importFiles([cue]);
    else await library.refresh();
    const same = scenario === 'identical bytes';
    for (const track of tracks) {
      const refreshed = library.getTrack(track.id);
      assert.equal(refreshed.assetId === track.assetId, same);
      assert.equal(refreshed.editionKey === editionId, same);
    }
    const [playlist] = library.list().playlists;
    assert.deepEqual(playlist.trackIds, same ? tracks.map(row => row.id) : []);
    assert.deepEqual(playlist.items.map(item => item.kind), Array(2).fill(same ? 'track' : 'missing'));
  });
}

test('v2 external and embedded CUE gain verified relocation proofs without watch or refresh', async t => {
  const {database, oldRoot, newRoot, create} = await fixture(t);
  const flac = await fs.readFile(path.join(__dirname, 'fixtures', 'embedded-cuesheet.flac'));
  await fs.writeFile(path.join(oldRoot, 'disc.wav'), 'audio');
  await fs.writeFile(path.join(oldRoot, 'disc.cue'), externalSheet);
  await fs.writeFile(path.join(oldRoot, 'record.flac'), flac);
  const seed = create();
  await seed.initialize();
  await seed.importFolder(oldRoot);
  await seed.close();
  const legacy = JSON.parse(await fs.readFile(database));
  legacy.version = 2;
  for (const row of legacy.tracks) {
    for (const key of ['assetId', '_contentProof', '_physicalPath', '_analysisRange', '_sampleRange']) delete row[key];
    if (row._cuePath) delete row._cueContentHash;
  }
  await fs.writeFile(database, JSON.stringify(legacy));
  const library = create({backgroundProofs: true});
  const before = await library.initialize();
  assert.equal(before.tracks.filter(row => row.cueTrack).length, 6);
  const deadline = Date.now() + 10000;
  while (!library.rootSource(before.roots[0].rootRef).tracks.every(row => row._contentProof?.sha256)) {
    assert.ok(Date.now() < deadline, 'background proofs did not complete');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const stored = JSON.parse(await fs.readFile(database));
  assert.equal(stored.tracks.filter(row => row._cuePath && row._physicalPath && row._analysisRange && row._cueContentHash).length, 2);
  assert.equal(stored.tracks.filter(row => row._embeddedCueWitness && row._physicalPath && row._sampleRange && row._analysisRange).length, 4);
  await fs.cp(oldRoot, newRoot, {recursive: true});
  await moveVerified(library, newRoot, before.tracks.length);
  assert.deepEqual(library.list().tracks.map(row => row.assetId).sort(), before.tracks.map(row => row.assetId).sort());
});

test('external CUE relocation preserves separate asset IDs and authorizations while ignoring file-level Work', async t => {
  const metadataParser = () => ({common: {}, format: {duration: 60, sampleRate: 44100},
    native: {vorbis: [{id: 'WORK', value: 'Whole file'}]}});
  const {database, oldRoot, newRoot, create} = await fixture(t, {metadataParser});
  const library = create();
  const cue = 'FILE "disc.wav" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nREM WORK "Track work"\nINDEX 01 00:30:00\n';
  const before = await importProven(library, oldRoot, [['disc.wav', 'audio'], ['disc.cue', cue]]);
  const tracks = before.tracks.filter(track => track.cueTrack);
  assert.equal(tracks.length, 2);
  assert.notEqual(tracks[0].assetId, tracks[1].assetId);
  assert.deepEqual(tracks.map(track => track.work), [null, 'Track work']);
  assert.equal(before.tracks.find(track => !track.cueTrack).work, 'Whole file');
  for (const filename of ['disc.cue', 'disc.wav']) await fs.copyFile(path.join(oldRoot, filename), path.join(newRoot, filename));
  const relocate = relocateFor(library, () => newRoot), owner = {}, expectedRevision = before.revision;
  const preview = await relocate.preview({action: 'start', rootRef: before.roots[0].rootRef, expectedRevision, requestId: 'cue'}, owner);
  const choices = preview.items.map(({candidateId, proofLevel}) => {assert.equal(proofLevel, 'verified'); return {candidateId};});
  const {moved} = await relocate.submit({token: preview.token, expectedRevision, choices}, owner);
  assert.equal(moved, 3);
  const target = path.join(newRoot, 'disc.cue');
  const stored = JSON.parse(await fs.readFile(database)).tracks.filter(track => track.path === target);
  assert.ok(stored.every(track => track._cuePath === target && track._cueAuthorizationRoot === newRoot));
  for (const track of tracks) {
    const movedTrack = library.getTrack(trackId(target, track.subsong));
    assert.equal(movedTrack.assetId, track.assetId);
    const segment = await library.resolveGStreamerLocation(movedTrack);
    assert.equal(segment.path, path.join(newRoot, 'disc.wav'));
    assert.equal(segment.startNs, track.subsong === 1 ? 0 : 30e9);
  }
});

test('embedded CUE exclusions follow a fully proved source and unproved exclusions remain', async t => {
  const {database, oldRoot, newRoot, create} = await fixture(t);
  const filename = 'record.flac', original = path.join(oldRoot, filename), target = path.join(newRoot, filename);
  const bytes = await fs.readFile(path.join(__dirname, 'fixtures', 'embedded-cuesheet.flac'));
  const library = create();
  await importProven(library, oldRoot, [[filename, bytes], ['unproved.wav', 'other']]);
  await library.remove([trackId(original, 3), trackId(path.join(oldRoot, 'unproved.wav'))]);
  await fs.copyFile(original, target);
  const before = library.list(), expectedRevision = before.revision;
  const relocate = relocateFor(library, () => newRoot), owner = {};
  const preview = await relocate.preview({action: 'start', rootRef: before.roots[0].rootRef, expectedRevision, requestId: 'embedded'}, owner);
  assert.equal(preview.items.length, 3);
  await relocate.submit({token: preview.token, expectedRevision, choices: preview.items.map(({candidateId}) => ({candidateId}))}, owner);
  const enrolled = JSON.parse(await fs.readFile(database));
  assert.ok(enrolled.excludedTrackIds.includes('embedded_cue_' + trackId(target, 3)));
  assert.ok(enrolled.excludedTrackIds.includes(trackId(path.join(oldRoot, 'unproved.wav'))));
  assert.equal(library.getTrack(trackId(target, 3)), null);
  assert.deepEqual(library.list().tracks.map(row => row.assetId).sort(), before.tracks.map(row => row.assetId).sort());
});

async function watchOnce(library, root) {
  const revision = library.list().revision;
  const scan = await library.scanFolder(root);
  await library.applyWatchedScan(root, scan, revision, () => true);
  return scan;
}

function pcmWave() {
  const bytes = Buffer.alloc(44 + 176400);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28); bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(176400, 40);
  return bytes;
}

test('stable truncated WAVs and a partially readable CUE are quarantined without delaying healthy siblings', async t => {
  const {oldRoot, create, database} = await fixture(t);
  const library = create({metadataParser: undefined}), wav = pcmWave();
  const cue = 'FILE "a.wav" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nFILE "b.wav" WAVE\nTRACK 02 AUDIO\nINDEX 01 00:00:00\n';
  const before = await importProven(library, oldRoot, [['a.wav', wav], ['b.wav', wav], ['disc.cue', cue]]);
  assert.equal(before.tracks.filter(row => row.cueTrack).length, 2);
  const saved = JSON.parse(await fs.readFile(database)).tracks;
  const file = name => path.join(oldRoot, name);
  await fs.writeFile(file('b.wav'), wav.subarray(0, 1000));
  const partial = Buffer.from(wav.subarray(0, 44 + 4));
  partial.writeUInt32LE(partial.length - 8, 4); // both RIFF and physical size contradict the data chunk
  await fs.writeFile(file('partial.wav'), partial);
  await fs.writeFile(file('broken.wav'), Buffer.from('RIFF'));
  await fs.writeFile(file('healthy.wav'), wav);
  const first = await library.scanFolder(oldRoot), second = await library.scanFolder(oldRoot);
  assert.equal(first.signature, second.signature);
  assert.deepEqual(second.tracks.map(row => path.basename(row.path)), ['healthy.wav']);
  await library.applyWatchedScan(oldRoot, second, before.revision, () => true);
  const after = JSON.parse(await fs.readFile(database)).tracks;
  for (const row of saved) assert.deepEqual(after.find(item => item.id === row.id), row);
  assert.equal(library.getTrack(trackId(file('healthy.wav'))).valid, true);
  for (const name of ['partial.wav', 'broken.wav']) assert.equal(library.getTrack(trackId(file(name))), null);
  await fs.writeFile(file('partial.wav'), wav);
  await fs.writeFile(file('b.wav'), wav);
  await watchOnce(library, oldRoot);
  assert.equal(library.getTrack(trackId(file('partial.wav'))).valid, true);
});

test('watch isolates metadata exceptions and allows ordinary tag warnings; relocation rejects the same incomplete scan', async t => {
  const {oldRoot, create} = await fixture(t);
  const library = create({metadataParser(file) {
    if (file.endsWith('bad.wav')) throw new Error('unfinished');
    const message = file.endsWith('size.wav') ? 'Data chunk size exceeds file size' :
      'Unsupported RIFF CSET code page; LIST/INFO tags will be omitted';
    return {quality: {warnings: [{message}]}};
  }});
  await library.initialize();
  await library.importFolder(oldRoot);
  for (const name of ['bad.wav', 'ok.wav', 'size.wav']) await fs.writeFile(path.join(oldRoot, name), 'audio');
  const scan = await watchOnce(library, oldRoot);
  assert.equal(scan.unstable.size, 2);
  assert.deepEqual(scan.tracks.map(row => path.basename(row.path)), ['ok.wav']);
  await assert.rejects(library.scanFolder(oldRoot, {source: {tracks: [], path: oldRoot}}), {code: 'ERR_RELOCATE_PROOF'});
});

test('watch invalidates removed external CUE selections, restores exact assets and detaches edited ranges and numbers', async t => {
  const {oldRoot, create, database} = await fixture(t);
  const library = create(), cue = path.join(oldRoot, 'disc.cue');
  const before = await importProven(library, oldRoot, [['disc.wav', 'audio'], ['disc.cue', externalSheet]]);
  const second = before.tracks.find(row => row.cueTrack && row.subsong === 2);
  await library.createPlaylist('Pinned');
  await library.setPlaylistTracks(library.list().playlists[0].id, [second.id, second.id]);
  await library.updateOverride({action: 'split', expectedRevision: library.list().revision, assetIds: [second.assetId]});
  const stored = async () => JSON.parse(await fs.readFile(database)).tracks.find(row => row.id === second.id);
  const original = await stored();
  const change = async text => {await fs.writeFile(cue, text); await watchOnce(library, oldRoot);};
  await change('FILE "disc.wav" WAVE\nTRACK 01 AUDIO\n');
  assert.equal(library.getTrack(second.id).valid, true);
  await change(externalSheet.split('TRACK 02')[0]);
  const removed = await stored();
  assert.equal(removed._fileValid, false);
  assert.equal(removed.valid, false);
  assert.equal(removed.supported, false);
  assert.ok(removed._cueValidationError);
  assert.equal(removed.assetId, second.assetId);
  assert.deepEqual(removed._contentProof, original._contentProof);
  assert.deepEqual(library.list().playlists[0].trackIds, []);
  assert.equal(library.listOverrides().items[0].orphanCount, 1);
  await change(externalSheet);
  const recovered = await stored();
  assert.ok(recovered.valid && recovered.supported && !recovered._cueValidationError);
  assert.equal(recovered.assetId, second.assetId);
  assert.deepEqual(library.list().playlists[0].trackIds, [second.id, second.id]);
  assert.equal(library.listOverrides().items[0].orphanCount, 0);
  await change(externalSheet.replace('00:30:00', '00:31:00'));
  assert.notEqual(library.getTrack(second.id).assetId, second.assetId);
  assert.deepEqual(library.list().playlists[0].items.map(item => item.kind), ['missing', 'missing']);
  await change(externalSheet.replace('TRACK 02', 'TRACK 03'));
  assert.equal(library.getTrack(second.id).supported, false);
  assert.equal(library.getTrack(trackId(cue, 3)).valid, true);
});

test('watch reconciles embedded FLAC ranges, removed audio selections and complete CUESHEET removal', async t => {
  const {oldRoot, create} = await fixture(t);
  const library = create(), file = path.join(oldRoot, 'record.flac');
  const bytes = await fs.readFile(path.join(__dirname, 'fixtures', 'embedded-cuesheet.flac'));
  const before = await importProven(library, oldRoot, [['record.flac', bytes]]);
  let block = 4;
  while ((bytes[block] & 127) !== 5) block += 4 + bytes.readUIntBE(block + 1, 3);
  const first = block + 4 + 396, third = first + 36 + bytes[first + 35] * 12;
  assert.equal(bytes[third + 8], 3);
  const change = async data => {await fs.writeFile(file, data); await watchOnce(library, oldRoot);};
  const selected = trackId(file, 3), asset = library.getTrack(selected).assetId;
  const edited = Buffer.from(bytes);
  edited[third + 21] |= 0x80; // data track, no longer playable
  await change(edited);
  assert.equal(library.getTrack(selected).valid, false);
  assert.equal(library.getTrack(selected).supported, false);
  await change(bytes);
  assert.equal(library.getTrack(selected).assetId, asset);
  assert.equal(library.getTrack(selected).supported, true);
  const shifted = Buffer.from(bytes);
  shifted.writeBigUInt64BE(bytes.readBigUInt64BE(third) + 1n, third);
  await change(shifted);
  assert.notEqual(library.getTrack(selected).assetId, asset);
  const plain = Buffer.from(bytes);
  plain[block] = (plain[block] & 128) | 1; // replace CUESHEET with padding
  plain.fill(0, block + 4, block + 4 + plain.readUIntBE(block + 1, 3));
  await change(plain);
  assert.equal(library.getTrack(trackId(file)).valid, true);
  for (const row of before.tracks) assert.equal(library.getTrack(row.id).supported, false);
});

test('watch preserves skipped and unverifiable imports and marks only confirmed deletions offline', async t => {
  const {oldRoot, create} = await fixture(t);
  const files = ['.hidden.wav', '~pending.wav', 'disc.iso', 'busy.part.wav', 'gone.wav'].map(name => path.join(oldRoot, name));
  const ids = files.map(file => trackId(file));
  let deny = false, denied = 0;
  const library = create({fileSystem: {...fs, async lstat(file, options) {
    if (deny && file === files[3]) {
      denied++;
      throw Object.assign(new Error('temporary access failure'), {code: 'EACCES'});
    }
    return fs.lstat(file, options);
  }}});
  for (const file of files) await fs.writeFile(file, 'audio');
  await library.initialize();
  await library.importFolder(oldRoot);
  await library.createPlaylist('Saved');
  await library.setPlaylistTracks(library.list().playlists[0].id, [...ids, ids[0]]);
  const before = library.list();
  assert.ok(ids.every(id => library.getTrack(id).valid));
  assert.deepEqual(before.playlists[0].trackIds, [ids[0], ids[1], ids[3], ids[4], ids[0]]);
  await fs.unlink(files[4]);
  const scan = await library.scanFolder(oldRoot);
  assert.deepEqual(scan.tracks, []);
  deny = true;
  await library.applyWatchedScan(oldRoot, scan, before.revision, () => true);
  assert.ok(denied > 0);
  for (const id of ids.slice(0, 4)) assert.deepEqual(library.getTrack(id), before.tracks.find(track => track.id === id));
  assert.equal(library.getTrack(ids[4]).valid, false);
  const [saved] = library.list().playlists;
  assert.deepEqual(saved.items, before.playlists[0].items);
  assert.deepEqual(saved.trackIds, [ids[0], ids[1], ids[3], ids[0]]);
});

test('watch checks both the skipped CUE sheet and its backing file', async t => {
  const {oldRoot, create} = await fixture(t);
  const cue = path.join(oldRoot, '.disc.cue'), audio = path.join(oldRoot, '~disc.wav');
  await fs.writeFile(cue, externalSheet.replace('disc.wav', '~disc.wav'));
  await fs.writeFile(audio, 'audio');
  const library = create();
  await library.initialize();
  await library.importFolder(oldRoot);
  const tracks = library.list().tracks.filter(row => row.cueTrack);
  assert.equal(tracks.length, 2);
  const scan = async () => library.applyWatchedScan(oldRoot, await library.scanFolder(oldRoot), library.list().revision, () => true);
  await scan();
  assert.ok(tracks.every(row => library.getTrack(row.id).valid));
  await fs.unlink(audio);
  await scan();
  assert.ok(tracks.every(row => !library.getTrack(row.id).valid));
});

test('watch commit rejects competing user edits and revocation immediately before replacement', async t => {
  const {database, oldRoot, create} = await fixture(t);
  let invalidate, current = true;
  const library = create({fileSystem: {...fs, async lstat(file, options) {
    const result = await fs.lstat(file, options);
    if (invalidate && file.startsWith(database + '.') && file.endsWith('.tmp')) current = false;
    return result;
  }}});
  await importProven(library, oldRoot, [['first.wav', 'old']]);
  await fs.writeFile(path.join(oldRoot, 'second.wav'), 'new');
  const scan = await library.scanFolder(oldRoot), initialRevision = library.getSnapshotState().revision;
  await library.createPlaylist('User edit');
  await assert.rejects(library.applyWatchedScan(oldRoot, scan, initialRevision, () => current), {code: 'ERR_STILL_REVISION'});
  const saved = await fs.readFile(database);
  invalidate = true;
  await assert.rejects(library.applyWatchedScan(oldRoot, scan, initialRevision + 1, () => current), {code: 'ERR_STILL_REVISION'});
  assert.deepEqual(await fs.readFile(database), saved);
  assert.equal(library.list().tracks.length, 1);
  assert.equal(library.getStatus().readOnly, false);
});

test('PR1 channel counts and recovery gates and smoke minimum are aligned', async t => {
  const {create} = await fixture(t);
  const library = create();
  await library.initialize();
  const preload = await fs.readFile(path.join(__dirname, '../src/main/preload.js'), 'utf8');
  const general = [...preload.split('const channels = new Set([')[1].split(']);')[0].matchAll(/'([^']+)'/gu)].map(match => match[1]);
  const watch = ['library:watchStatus', 'edition:listOverrides'];
  const write = ['edition:updateOverride', 'library:relocatePreview', 'library:relocateApply'];
  assert.equal(new Set(general).size, 75);
  assert.equal(new Set([...general, 'library:importDropped', 'app:window', 'playlist:setTracks', 'playlist:removeTracks']).size, 79);
  assert.equal(SMOKE_READ_CHANNELS.size, 18);
  assert.equal(RECOVERY_READ_CHANNELS.size, 19);
  const handlers = createHandlers({library, persistUIState: false});
  for (const channel of watch) {
    assert(general.includes(channel));
    assert(SMOKE_READ_CHANNELS.has(channel));
    assert(RECOVERY_READ_CHANNELS.has(channel));
    assert.deepEqual((await handlers[channel]({})).items, []);
  }
  for (const channel of write) {
    assert(general.includes(channel));
    assert.equal(SMOKE_READ_CHANNELS.has(channel), false);
    assert.equal(RECOVERY_READ_CHANNELS.has(channel), false);
    await assert.rejects(async () => handlers[channel]({}), {code: 'ERR_RELOCATE_BUSY'});
  }
  assert.equal(validateSmokePlan([{action: 'resize', width: 360, height: 640, allowBelowMinimum: true}])[0].width, 360);
});

test('watcher waits for two stable scans, revokes old callbacks and retains an unavailable root', async () => {
  const timers = new Map(), handles = [], stages = [];
  let ticket = 0, revision = 0, scan = 'stable', commits = 0;
  const owner = {}, root = {path: path.resolve('music'), rootRef: 'root1_test', label: 'music'};
  const watcher = createLibraryWatcher({
    library: {
      getSnapshotState: () => ({revision}), watchRoots: () => [root],
      async scanFolder() { stages.push(scan); if (scan === 'offline') throw Object.assign(new Error(), {code: 'ENOENT'}); return {signature: scan}; },
      async applyWatchedScan(_root, _result, expected, current) {
        assert(current()); assert.equal(expected, revision); commits++; revision++;
      },
    },
    watchDirectory(_directory, options, changed) {
      const handle = {options, changed, on(_event, callback) {this.error = callback;}, close() {this.closed = true;}};
      handles.push(handle); return handle;
    },
    schedule(callback, ms) {const id = ++ticket; timers.set(id, {callback, ms}); return id;},
    cancel(id) {timers.delete(id);}, settle: async () => {},
  });
  async function tick() {
    const [[id, {callback}]] = timers;
    timers.delete(id);
    callback();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(watcher.status({}, owner).enabled, false);
  watcher.update(true, false);
  assert.equal(handles.length, 0);
  watcher.update(true, true);
  assert.equal([...timers.values()][0].ms, 2000);
  await tick();
  assert.deepEqual(stages, ['stable', 'stable']);
  assert.equal(commits, 1);
  scan = 'offline';
  handles[0].changed('rename', 'one.wav');
  await tick();
  assert.equal(watcher.status({}, owner).items[0].state, 'unavailable');
  assert.equal(commits, 1);
  assert.equal(handles[0].closed, true);
  assert.equal([...timers.values()][0].ms, 30000);
  scan = 'back';
  await tick();
  assert.equal(commits, 2);
  handles[1].changed('rename', null);
  assert.equal(watcher.status({}, owner).items[0].state, 'unavailable');
  assert.equal(commits, 2);
  watcher.close();
  handles[1].changed('rename', 'stale');
  assert.equal(timers.size, 0);
  assert.equal(watcher.status({}, owner).enabled, false);
});

test('partial scans exhaust a bounded budget and remain attached until a new write', async () => {
  let changed, closed = false, partial = true, scans = 0, commits = 0;
  const timers = [], delays = [];
  const watcher = createLibraryWatcher({library: {
    getSnapshotState: () => ({revision: 1}), watchRoots: () => [{rootRef: 'watch', path: path.resolve('music')}],
    async scanFolder() {scans++; return {signature: 'stable', unstable: new Set(partial ? ['half.wav'] : [])};},
    async applyWatchedScan() {commits++;},
  }, watchDirectory(_root, _options, callback) {changed = callback; return {on() {}, close() {closed = true;}};},
  schedule: callback => timers.push(callback), settle: async ms => {delays.push(ms);}});
  watcher.update(true, true);
  const tick = async () => {timers.shift()(); await new Promise(resolve => setImmediate(resolve));};
  await tick();
  assert.deepEqual(delays, [1500, 3000, 4500]);
  assert.deepEqual([scans, commits, timers.length, closed], [6, 3, 0, false]);
  assert.equal(watcher.status().items[0].state, 'idle');
  changed('change', 'half.wav');
  await tick();
  assert.deepEqual([scans, timers.length], [12, 0]);
  partial = false;
  changed('change', 'half.wav');
  await tick();
  assert.deepEqual([scans, commits, timers.length], [14, 7, 0]);
  watcher.close();
});

test('watcher backs off on shared or incomplete files and discards an in-flight generation', async () => {
  const timers = new Map(), naps = [];
  let index = 0, scans = 0, commits = 0, entered, release;
  const inside = new Promise(resolve => {entered = resolve;});
  const blocked = new Promise(resolve => {release = resolve;});
  const watcher = createLibraryWatcher({
    library: {
      getSnapshotState: () => ({revision: 1}), watchRoots: () => [{path: path.resolve('watched'), label: 'watched', rootRef: 'root_w'}],
      async scanFolder() {
        scans++;
        if (scans === 1) throw Object.assign(new Error(), {code: 'EBUSY'});
        if (scans === 2) return {signature: 'part'};
        if (scans === 3) return {signature: 'different'};
        entered();
        await blocked;
        return {signature: 'stable'};
      },
      async applyWatchedScan() {commits++;},
    },
    watchDirectory: () => ({on() {}, close() {}}),
    schedule(callback) {const id = ++index; timers.set(id, callback); return id;},
    cancel: id => timers.delete(id),
    settle: async ms => {naps.push(ms);},
  });
  watcher.update(true, true);
  const [[id, callback]] = timers;
  timers.delete(id);
  callback();
  await inside;
  watcher.update(false, true);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(naps, [1500, 3000]);
  assert.equal(commits, 0);
  assert.equal(watcher.status().enabled, false);
  assert.equal(timers.size, 0);
  watcher.close();
});
