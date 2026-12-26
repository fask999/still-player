'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {editionAssignments, releaseTags} = require('../src/main/edition');
const {createLibraryService, trackId} = require('../src/main/library');
const {resolveHifiAlbum} = require('../src/main/ipc-handlers');

const a = '22222222-0000-4111-8222-333333333333', b = '33333333-0000-4111-8222-333333333333';
const row = (id, fields) => ({id, album: 'CAFÉ', artist: 'An Artist', path: path.resolve(`${id}.flac`), supported: true, ...fields});
function project(...tracks) {
  const fields = editionAssignments(tracks);
  return tracks.map(track => ({...track, ...fields.get(track.id)}));
}

test('release tag allowlist ignores Release Group IDs, garbage, objects and empty values', () => {
  const tags = releaseTags({common: {musicbrainz_releasegroupid: b, musicbrainz_albumid: 'not an id', label: ['', ' Test  Label '], catalognumber: [{}, ' A-001']},
    native: {id3: [{id: 'TXXX:MusicBrainz Release Group Id', value: b}, {id: 'TXXX:MusicBrainz Album Release Country', value: 'DE'}]}});
  assert.deepEqual(tags, {musicbrainzReleaseId: '', recordLabel: 'Test Label', catalogNumber: 'A-001', releaseCountry: 'DE'});
  assert.equal(releaseTags({native: {vorbis: [{id: 'MUSICBRAINZ_ALBUMID', value: a}]}}).musicbrainzReleaseId, a);
});

test('edition keys use NFC and stable lower case, merge multi-disc folders but not independent directories or CUE sheets', () => {
  const [one, two, other, cue, secondCue] = project(row('album/CD1/1'), row('album/Disc 2/2', {album: ' cafe\u0301 ', albumArtist: ' AN   ARTIST ', year: 2012, sampleRate: 96000}),
    row('other/3'), row('album/4', {_cuePath: path.resolve('album/a.cue')}), row('album/5', {_cuePath: path.resolve('album/b.cue')}));
  assert.match(one.editionKey, /^ed1_[a-f0-9]{64}$/u);
  assert.equal(one.editionKey, two.editionKey);
  assert.equal(new Set([one, other, cue, secondCue].map(t => t.editionKey)).size, 4);
  assert.equal(other.editionDisplay, null);
  const [left, right] = project(row('one/file', {discNumber: 1}), row('two/file', {discNumber: 2}));
  assert.equal(left.editionKey, right.editionKey);
});

test('only explicit conflicts split editions; unmarked peers cannot leak into album gain', async () => {
  for (const [first, second] of [[{musicbrainzReleaseId: a}, {musicbrainzReleaseId: b}], [{catalogNumber: 'A'}, {catalogNumber: 'B'}],
    [{recordLabel: 'ECM', releaseCountry: 'DE'}, {recordLabel: 'ECM', releaseCountry: 'US'}]]) {
    const tracks = project(row('1', first), row('2', second), row('3'));
    assert.equal(new Set(tracks.map(t => t.editionKey)).size, 3);
    assert.equal(tracks[2].editionAmbiguous, true);
    const library = {list: () => ({tracks})};
    await assert.rejects(resolveHifiAlbum(library, tracks[2]), {code: 'ERR_HIFI_EDITION_AMBIGUOUS'});
    assert.deepEqual((await resolveHifiAlbum(library, tracks[0])).members, [tracks[0]]);
    const [marked, blank] = project(row('1', first), row('3'));
    assert.equal(marked.editionKey, blank.editionKey);
    assert.equal(blank.editionAmbiguous, false);
  }
  const [first, second] = project(row('a', {recordLabel: 'One'}), row('b', {recordLabel: 'Two'}));
  assert.equal(first.editionKey, second.editionKey);
  assert.equal(first.editionDisplay, null);
});

test('old identity cache refresh backfills local fields, keeps foobar IDs, duplicate occurrences and publishes changed peers', async t => {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-editions-'));
  t.after(() => fs.rm(dataDir, {recursive: true, force: true}));
  const file = path.join(dataDir, 'a.wav'), other = path.join(dataDir, 'b.wav');
  await fs.writeFile(file, 'audio'); await fs.writeFile(other, 'audio');
  const id = trackId(file);
  const {dev, ino, size, mtimeNs, ctimeNs} = await fs.stat(file, {bigint: true});
  const stored = {version: 2, tracks: [{id, path: file, valid: true, album: 'Album', source: 'foobar2000', _sourceIdentity: [dev, ino, size, mtimeNs, ctimeNs].join(':')}],
    playlists: [{id: 'old', name: 'old', source: 'foobar2000', sourcePlaylistId: '0', trackIds: [id, id]}]};
  await fs.writeFile(path.join(dataDir, 'library.json'), JSON.stringify(stored));
  const deltas = [];
  const library = createLibraryService({dataDir, onDelta: delta => deltas.push(delta), metadataParser: filename => ({common: {
    album: 'Album', label: ['ECM'], releasecountry: 'DE', catalognumber: [filename === file ? 'A' : 'B']}})});
  await library.initialize();
  const refreshed = await library.refresh();
  assert.deepEqual(refreshed.tracks[0].editionDisplay, {label: 'ECM', country: 'DE', catalogNumber: 'A'});
  assert.equal(refreshed.tracks[0].id, id);
  assert.equal(refreshed.tracks[0].source, 'foobar2000');
  assert.deepEqual(refreshed.playlists[0].trackIds, [id, id]);
  await library.importFiles([other]);
  assert.equal(deltas.at(-1).tracks.length, 2);
  assert.notEqual(library.getTrack(id).editionKey, refreshed.tracks[0].editionKey);
  await library.close();
  const reopened = createLibraryService({dataDir});
  assert.deepEqual((await reopened.initialize()).tracks, library.list().tracks);
  await reopened.close();
});
