'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {createCueReader, parseCue} = require('../src/main/cue-import');
const {createLibraryService, trackId} = require('../src/main/library');

function wave(seconds = 4) {
  const sampleRate = 8000, sampleCount = sampleRate * seconds;
  const buffer = Buffer.alloc(44 + sampleCount * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(sampleCount * 2, 40);
  return buffer;
}

function flacWithCueTag(...sheets) {
  const streamInfo = Buffer.alloc(34);
  streamInfo.writeBigUInt64BE((44100n << 44n) | (15n << 36n) | (44100n * 4n), 10);
  const u32 = value => {const word = Buffer.alloc(4); word.writeUInt32LE(value); return word;};
  const notes = sheets.map(sheet => Buffer.from(`CUESHEET=${sheet}`));
  const comments = Buffer.concat([u32(4), Buffer.from('test'), u32(notes.length), ...notes.flatMap(note => [u32(note.length), note])]);
  const block = Buffer.alloc(4);
  block[0] = 0x84;
  block.writeUIntBE(comments.length, 1, 3);
  return Buffer.concat([Buffer.from('fLaC'), Buffer.from([0, 0, 0, streamInfo.length]), streamInfo, block, comments]);
}

function rewriteFlacMetadata(file, transform) {
  assert.equal(file.toString('ascii', 0, 4), 'fLaC');
  const blocks = [];
  let cursor = 4, last;
  do {
    last = file[cursor] & 0x80;
    const end = cursor + 4 + file.readUIntBE(cursor + 1, 3);
    blocks.push({type: file[cursor] & 0x7f, data: Buffer.from(file.subarray(cursor + 4, end))});
    cursor = end;
  } while (!last);
  const updated = transform(blocks);
  return Buffer.concat([file.subarray(0, 4), ...updated.flatMap(({type, data}, index) => {
    const header = Buffer.alloc(4);
    header[0] = type | (index === updated.length - 1 ? 0x80 : 0);
    header.writeUIntBE(data.length, 1, 3);
    return [header, data];
  }), file.subarray(cursor)]);
}

function samplesNs(samples, rounding = Math.floor) {return rounding(samples * 1e9 / 48000);}

async function binaryFixture(t) {
  const {root, open} = await fixture(t);
  const folder = path.join(root, '内嵌分轨');
  await fs.mkdir(folder);
  const file = path.join(folder, '测试专辑.flac');
  const flac = await fs.readFile(path.join(__dirname, 'fixtures', 'embedded-cuesheet.flac'));
  await fs.writeFile(file, flac);
  return {folder, file, flac, open};
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-cue-'));
  const dataDir = path.join(root, 'data'), directory = path.join(root, '专辑');
  const services = [];
  t.after(async () => {
    for (const service of services) await service.close();
    await fs.rm(root, {recursive: true, force: true});
  });
  await fs.mkdir(directory);
  const cue = path.join(directory, '合辑.cue');
  const a = path.join(directory, '第一张.wav'), b = path.join(directory, '第二张.wav');
  await fs.writeFile(a, wave());
  await fs.writeFile(b, wave());
  const text = [
    'REM GENRE Classical', 'REM DATE 2024', 'TITLE "专辑标题"', 'PERFORMER "乐队"',
    'FILE "第一张.wav" WAVE', '  TRACK 01 AUDIO', '    TITLE "序曲"', '    INDEX 01 00:00:01',
    '  TRACK 02 AUDIO', '    TITLE "正曲"', '    PERFORMER "独奏"', '    INDEX 00 00:01:00', '    INDEX 01 00:01:02',
    'FILE "第二张.wav" WAVE', '  TRACK 04 AUDIO', '    TITLE "尾声"', '    INDEX 01 00:00:03', '',
  ].join('\r\n');
  await fs.writeFile(cue, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  async function open(options) {
    const library = createLibraryService({dataDir, ...options});
    services.push(library);
    await library.initialize();
    return library;
  }
  return {root, dataDir, cue, a, b, directory, text, open};
}

function loc(path, subsong) { return {path, subsong}; }
function receipt(reason) { return {code: 'STILL_CUE_PLAYBACK_REVALIDATION_REQUIRED', reason}; }
async function assertSegment(library, location, expected) {
  const {dev, ino, size, mtimeNs, ctimeNs} = await fs.stat(expected.path, {bigint: true});
  assert.deepEqual(await library.resolveGStreamerLocation(location), {...expected, witness: [dev, ino, size, mtimeNs, ctimeNs].join(':')});
}

test('standalone Unicode CUE imports timed tracks and preserves path/subsong identity', async t => {
  const {cue, a, b, open} = await fixture(t);
  const library = await open({gstreamerCue: true, cueInspector() {assert.fail('Standalone CUE launched the old inspector');}});
  const snapshot = await library.importFiles([cue], {createPlaylist: true});
  const expected = [1, 2, 4];
  assert.deepEqual(snapshot.tracks.map(track => [track.id, track.subsong, track.title]), expected.map((subsong, index) =>
    [trackId(cue, subsong), subsong, ['序曲', '正曲', '尾声'][index]]));
  assert.deepEqual(snapshot.playlists[0].trackIds, expected.map(subsong => trackId(cue, subsong)));
  assert.deepEqual(snapshot.tracks.map(track => [track.album, track.artist, track.albumArtist, track.year, track.genre]), [
    ['专辑标题', '乐队', '乐队', 2024, 'Classical'], ['专辑标题', '独奏', '乐队', 2024, 'Classical'], ['专辑标题', '乐队', '乐队', 2024, 'Classical'],
  ]);
  assert(snapshot.tracks.every(track => track.cueTrack && track.valid && track.supported && track.codec));
  assert(Math.abs(snapshot.tracks[1].duration - (4 - 77 / 75)) < 1e-9);
  await assertSegment(library, loc(cue, 1), {path: a, startNs: 13333333, stopNs: 1026666666});
  await assertSegment(library, loc(cue, 2), {path: a, startNs: 1026666666, stopNs: -1});
  await assertSegment(library, loc(cue, 4), {path: b, startNs: 40000000, stopNs: -1});
  await assert.rejects(library.resolveGStreamerLocation(loc(cue, 3)), receipt('unknown-location'));
  await assert.rejects(library.resolveGStreamerLocation(loc(a, 0)), receipt('unknown-location'));
  await library.importFiles([a]);
  await assertSegment(library, loc(a, 0), {path: a, startNs: 0, stopNs: -1});
});

test('published CUE rejects source and sheet changes until verified refresh', async t => {
  const {cue, a, text, open} = await fixture(t);
  const library = await open({gstreamerCue: true});
  await library.importFiles([cue]);
  await fs.writeFile(cue, text.replace('00:01:02', '00:02:01'));
  await assert.rejects(library.resolveGStreamerLocation(loc(cue, 1)), receipt('cue-content-changed'));
  await library.refresh();
  await assertSegment(library, loc(cue, 1), {path: a, startNs: 13333333, stopNs: 2013333333});
  await fs.writeFile(a, wave(6));
  await assert.rejects(library.resolveGStreamerLocation(loc(cue, 1)), receipt('cue-references-changed'));
  await library.refresh();
  await assertSegment(library, loc(cue, 1), {path: a, startNs: 13333333, stopNs: 2013333333});
  assert(Math.abs(library.getTrack(trackId(cue, 2)).duration - (6 - 151 / 75)) < 1e-9);
});

test('unchanged external CUE refresh reuses saved durations without opening the audio files', async t => {
  const {cue, a, b, open} = await fixture(t);
  const opened = [];
  const options = {gstreamerCue: true, fileSystem: {...fs, async open(file, ...args) {
    if (file === a || file === b) opened.push(file);
    return fs.open(file, ...args);
  }}};
  const first = await open(options);
  const original = await first.importFiles([cue], {createPlaylist: true});
  assert.deepEqual(opened, [a, b]);
  await first.close();

  const library = await open(options);
  opened.length = 0;
  const unchanged = await library.refresh();
  t.diagnostic(`Opened ${opened.length} backing audio files during the unchanged refresh.`);
  assert.deepEqual(opened, []);
  assert.deepEqual(unchanged.tracks, original.tracks);
  assert.deepEqual(unchanged.playlists, original.playlists);

  await fs.writeFile(a, wave(6));
  await assert.rejects(library.resolveGStreamerLocation(loc(cue, 2)), receipt('cue-references-changed'));
  const refreshed = await library.refresh();
  assert(opened.includes(a));
  assert(Math.abs(library.getTrack(trackId(cue, 2)).duration - (6 - 77 / 75)) < 1e-9);
  assert.deepEqual(refreshed.playlists, original.playlists);
  await assertSegment(library, loc(cue, 2), {path: a, startNs: 1026666666, stopNs: -1});
});

test('legacy verified CUE paths retain arbitrary original subsong IDs and playlist duplicates', async t => {
  const {cue, a, b, text, open} = await fixture(t);
  const legacyItems = [loc(cue, 23), loc(a, 17), loc(b, 0)].map((item, index) =>
    ({...item, title: `Recorded ${index}`, trackNumber: [1, 2, 4][index], supported: true}));
  const legacy = await open({cueInspector(request) {
    assert.deepEqual(Object.keys(request).sort(), ['authorizationRoot', 'contentHash', 'encoding', 'path', 'references', 'trackCount']);
    return {verified: true, items: legacyItems};
  }});
  await legacy.importFiles([cue]);
  await legacy.importFoobar({playlists: [{id: 'original', items: [legacyItems[1], legacyItems[0], legacyItems[1], legacyItems[2]]}]});
  const expected = legacy.list();
  await legacy.close();

  const native = await open({gstreamerCue: true});
  assert.deepEqual(native.list().tracks.map(track => [track.id, track.title]), expected.tracks.map(track => [track.id, track.title]));
  assert.deepEqual(native.list().playlists[0].trackIds, expected.playlists[0].trackIds);
  await assertSegment(native, loc(cue, 23), {path: a, startNs: 13333333, stopNs: 1026666666});
  await assertSegment(native, loc(a, 17), {path: a, startNs: 1026666666, stopNs: -1});
  await assertSegment(native, loc(b, 0), {path: b, startNs: 40000000, stopNs: -1});
  await fs.writeFile(cue, text.replace('00:01:02', '00:01:03'));
  const refreshed = await native.refresh();
  await assertSegment(native, loc(cue, 23), {path: a, startNs: 13333333, stopNs: 1040000000});
  await assertSegment(native, loc(a, 17), {path: a, startNs: 1040000000, stopNs: -1});
  assert.deepEqual(refreshed.tracks.map(track => [track.id, track.title]), expected.tracks.map(track => [track.id, track.title]));
  assert.deepEqual(refreshed.playlists[0].trackIds, expected.playlists[0].trackIds);
});

test('a changed sheet cannot bind an opaque saved legacy identity by coincidence', async t => {
  const {cue, a, text, open} = await fixture(t);
  const legacy = await open({cueInspector() {
    return {verified: true, items: [2, 3, 4].map(subsong => ({...loc(cue, subsong), supported: true}))};
  }});
  await legacy.importFiles([cue]);
  await legacy.close();
  const native = await open({gstreamerCue: true});
  await assertSegment(native, loc(cue, 2), {path: a, startNs: 13333333, stopNs: 1026666666});
  await fs.writeFile(cue, text.replace('00:01:02', '00:01:03'));
  await native.refresh();
  assert.equal(native.getTrack(trackId(cue, 2)).supported, false);
  await assert.rejects(native.resolveGStreamerLocation(loc(cue, 2)), receipt('unverified-cue'));
});

test('legacy playlist CUE entries without discovery resolve from the saved exact track number', async t => {
  const {cue, a, open} = await fixture(t);
  const legacy = await open();
  const original = [{...loc(cue, 2), title: 'Saved title', supported: true}, {...loc(cue, 1), title: 'Other title', supported: true}];
  await legacy.importFoobar({playlists: [{id: 'old', name: 'Old playlist', items: [...original, original[0]]}]});
  await legacy.close();

  const library = await open({gstreamerCue: true});
  assert.deepEqual(library.list().playlists[0].trackIds, [trackId(cue, 2), trackId(cue, 1), trackId(cue, 2)]);
  await assertSegment(library, loc(cue, 2), {path: a, startNs: 1026666666, stopNs: -1});
  const snapshot = await library.importFiles([cue], {createPlaylist: true});
  assert.equal(library.getTrack(trackId(cue, 2)).title, 'Saved title');
  assert.deepEqual(snapshot.playlists[1].trackIds, [1, 2, 4].map(subsong => trackId(cue, subsong)));
});

test('legacy embedded CUESHEET text stays in the known audio file and cannot become whole-file playback', async t => {
  const {directory, open} = await fixture(t);
  const tagged = path.join(directory, 'embedded.flac'), ambiguous = path.join(directory, 'ambiguous.flac'), untagged = path.join(directory, 'ordinary.wav');
  const sheet = 'FILE "missing image.wav" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:01\nTRACK 02 AUDIO\nINDEX 01 00:01:17\n';
  await fs.writeFile(tagged, flacWithCueTag(sheet));
  await fs.writeFile(ambiguous, flacWithCueTag(sheet, sheet.replace('00:01:17', '00:01:16')));
  await fs.writeFile(untagged, wave());
  const library = await open({gstreamerCue: true});
  await library.importFoobar({tracks: [loc(tagged, 1), loc(tagged, 2), loc(ambiguous, 2), loc(untagged, 2)]});
  await assertSegment(library, loc(tagged, 1), {path: tagged, startNs: 13333333, stopNs: 1226666666});
  await assertSegment(library, loc(tagged, 2), {path: tagged, startNs: 1226666666, stopNs: -1});
  await assert.rejects(library.resolveGStreamerLocation(loc(ambiguous, 2)), receipt('embedded-cue-not-unique'));
  await assert.rejects(library.resolveGStreamerLocation(loc(untagged, 2)), receipt('embedded-cue-not-unique'));
});

test('CUE only opens authorized independent files and validates INDEX 01 structure', async t => {
  const {root, cue, a, directory, text, open} = await fixture(t);
  const nested = path.join(directory, 'sub'), external = path.join(root, 'out');
  await fs.mkdir(nested);
  await fs.mkdir(external);
  await fs.copyFile(a, path.join(nested, 'nested.wav'));
  await fs.copyFile(a, path.join(external, 'linked.wav'));
  const local = createCueReader();
  const into = target => `FILE "${target}" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\n`;
  const write = target => fs.writeFile(cue, into(target));

  assert.throws(() => parseCue(text.replace('    INDEX 01 00:00:01', '')), /requires INDEX 01/u);
  assert.throws(() => parseCue(text.replace('00:00:01', '00:00:75')), /valid CD/u);
  assert.throws(() => parseCue(text.replace('INDEX 00 00:01:00', 'INDEX 01 00:01:00')), /must be ordered/u);
  await write('../out/linked.wav');
  await assert.rejects(local(cue, {authorizationRoot: root}), /traversal/u);
  await write('file.wav:stream.wav');
  await assert.rejects(local(cue, {authorizationRoot: root}), /absolute or device/u);
  await write('sub\\nested.wav');
  await assert.rejects(local(cue), /outside the authorized directory/u);
  const library = await open({gstreamerCue: true});
  assert.equal((await library.importFiles([cue])).tracks[0].supported, false);
  const snapshot = await library.importFolder(directory);
  assert.equal(snapshot.tracks.filter(track => track.cueTrack).length, 1);
  await assertSegment(library, loc(cue, 1), {path: path.join(nested, 'nested.wav'), startNs: 0, stopNs: -1});

  const linkName = path.join(directory, 'linked');
  await fs.symlink(external, linkName, process.platform === 'win32' ? 'junction' : 'dir');
  await write('linked/linked.wav');
  await assert.rejects(local(cue, {authorizationRoot: directory}), /must not contain links/u);
  await assert.rejects(library.resolveGStreamerLocation(loc(cue, 1)), receipt('cue-files-unavailable'));
});

test('CUE resolution discards the segment when its published record is removed', async t => {
  const {cue, a, open} = await fixture(t);
  let pauseInspection = false, releaseInspection, inspectionStarted;
  const release = new Promise(resolve => {releaseInspection = resolve;});
  const reached = new Promise(resolve => {inspectionStarted = resolve;});
  const library = await open({gstreamerCue: true, fileSystem: {...fs, async lstat(file, options) {
    if (file === a && pauseInspection) {
      pauseInspection = false;
      inspectionStarted();
      await release;
    }
    return fs.lstat(file, options);
  }}});
  await library.importFiles([cue]);
  pauseInspection = true;
  const result = assert.rejects(library.resolveGStreamerLocation(loc(cue, 1)), receipt('record-changed'));
  try {
    await reached;
    await library.remove([trackId(cue, 1)]);
  } finally {releaseInspection();}
  await result;
});

test('a real FLAC CUESHEET imports in sheet order with sample offsets, gaps, and lead-out', async t => {
  const {file, open} = await binaryFixture(t);
  const library = await open({gstreamerCue: true});
  const snapshot = await library.importFiles([file], {createPlaylist: true});
  const ranges = [[1, 113, 12500], [3, 12500, 25555], [7, 25555, 30001], [11, 31999, 47999]];
  const ids = ranges.map(([number]) => trackId(file, number));
  assert.deepEqual(snapshot.tracks.map(track => track.id), ids);
  assert.deepEqual(snapshot.playlists[0].trackIds, ids);
  assert.deepEqual(snapshot.importSelection.locations, ranges.map(([number]) => loc(file, number)));
  assert(snapshot.tracks.every(track => track.valid && track.supported && track.cueTrack && track.sampleRate === 48000));
  assert(snapshot.tracks.every(track => track.album === 'Fixture Album' && track.artist === 'Fixture Artist'));
  assert.deepEqual(snapshot.tracks.map(track => track.title), ['Track 01', 'Track 03', 'Track 07', 'Track 11']);
  for (const [number, start, end] of ranges) {
    await assertSegment(library, loc(file, number), {path: file, startNs: samplesNs(start, Math.ceil), stopNs: samplesNs(end)});
    assert.equal(library.getTrack(trackId(file, number)).duration, (end - start) / 48000);
  }
  await assert.rejects(library.resolveGStreamerLocation(loc(file, 0)), receipt('unknown-location'));
  await assert.rejects(library.resolveGStreamerLocation(loc(file, 8)), receipt('unknown-location'));

  await library.close();
  const reopened = await open({gstreamerCue: true});
  assert.deepEqual(reopened.list().tracks.map(track => track.id), ids);
  assert.deepEqual(reopened.list().playlists[0].trackIds, ids);
  await assertSegment(reopened, loc(file, 11), {path: file, startNs: samplesNs(31999, Math.ceil), stopNs: samplesNs(47999)});
});

test('refresh splits a previously added file and preserves the saved whole-file location', async t => {
  const {file, folder, open} = await binaryFixture(t);
  const legacy = await open();
  await legacy.importFiles([file], {createPlaylist: true});
  await legacy.close();
  const library = await open({gstreamerCue: true});
  assert.deepEqual(library.list().folders, []);
  const refreshed = await library.refresh(), whole = trackId(file, 0);
  const ids = [1, 3, 7, 11].map(number => trackId(file, number));
  assert.deepEqual(refreshed.tracks.filter(track => track.cueTrack).map(track => track.id), ids);
  assert.deepEqual(refreshed.playlists[0].trackIds, [whole]);
  await assertSegment(library, loc(file, 0), {path: file, startNs: 0, stopNs: -1});
  const indexed = await library.importFolder(folder, {createPlaylist: true});
  assert.deepEqual(indexed.playlists[1].trackIds, ids);
  assert.deepEqual(indexed.importSelection.locations, [1, 3, 7, 11].map(number => loc(file, number)));
  await library.remove([ids[1]]);
  assert.deepEqual((await library.refresh()).tracks.filter(track => track.cueTrack).map(track => track.id), [ids[0], ids[2], ids[3]]);
  assert.deepEqual((await library.importFiles([file], {createPlaylist: true})).importSelection.locations,
    [1, 3, 7, 11].map(number => loc(file, number)));
});

test('old embedded playlist locations retain opaque IDs and cannot collide with a different cue track', async t => {
  const {file, open} = await binaryFixture(t);
  const legacy = await open();
  const first = {...loc(file, 7), trackNumber: 3, title: 'Saved version'};
  const last = {...loc(file, 51), trackNumber: 11, title: 'Saved closing track'};
  await legacy.importFoobar({playlists: [{id: 'legacy-opaque-cue', items: [last, first, first]}]});
  const oldOrder = [51, 7, 7].map(number => trackId(file, number));
  await legacy.close();

  const library = await open({gstreamerCue: true});
  await assertSegment(library, loc(file, 7), {path: file, startNs: samplesNs(12500, Math.ceil), stopNs: samplesNs(25555)});
  const snapshot = await library.importFiles([file], {createPlaylist: true});
  const locations = [1, 7, 263, 51].map(number => loc(file, number));
  assert.deepEqual(snapshot.importSelection.locations, locations);
  assert.deepEqual(snapshot.playlists[0].trackIds, oldOrder);
  assert.equal(library.getTrack(trackId(file, 7)).title, 'Saved version');
  assert.equal(library.getTrack(trackId(file, 7)).duration, 13055 / 48000);
  await assertSegment(library, loc(file, 263), {path: file, startNs: samplesNs(25555, Math.ceil), stopNs: samplesNs(30001)});
  await library.close();
  const reopened = await open({gstreamerCue: true});
  const refreshed = await reopened.refresh();
  assert.deepEqual(refreshed.playlists[0].trackIds, oldOrder);
  assert.deepEqual((await reopened.importFiles([file], {createPlaylist: true})).importSelection.locations, locations);
  await reopened.remove([trackId(file, 263)]);
  const without = await reopened.refresh();
  assert(!without.tracks.some(track => track.cueTrack && track.trackNumber === 7));
});

test('mixed Vorbis text and binary sheets preserve old text selections and use binary timing for fresh items', async t => {
  const {file, flac, open} = await binaryFixture(t);
  const text = 'FILE "elsewhere.flac" WAVE\nTRACK 03 AUDIO\nTITLE "Third"\nINDEX 01 00:00:30\nTRACK 09 AUDIO\nINDEX 01 00:00:60\n';
  const textOnly = flacWithCueTag(text);
  const comment = textOnly.subarray(46);
  await fs.writeFile(file, rewriteFlacMetadata(flac, blocks => blocks.map(block => block.type === 4 ? {type: 4, data: comment} : block)));

  const legacy = await open();
  await legacy.importFoobar({tracks: [loc(file, 3), loc(file, 9)]});
  await legacy.close();

  const library = await open({gstreamerCue: true});
  const verifyOld = async () => {
    await assertSegment(library, loc(file, 3), {path: file, startNs: 400000000, stopNs: 800000000});
    await assertSegment(library, loc(file, 9), {path: file, startNs: 800000000, stopNs: -1});
  };
  await verifyOld();
  const snapshot = await library.importFiles([file], {createPlaylist: true});
  assert.deepEqual(snapshot.importSelection.locations, [1, 259, 7, 11].map(number => loc(file, number)));
  assert.equal(library.getTrack(trackId(file, 259)).title, 'Third');
  await assertSegment(library, loc(file, 259), {path: file, startNs: samplesNs(12500, Math.ceil), stopNs: samplesNs(25555)});
  await library.refresh();
  await verifyOld();
});

test('invalid and replaced binary cues cannot turn saved subsongs into whole-file playback', async t => {
  const {file, folder, flac, open} = await binaryFixture(t);
  const library = await open({gstreamerCue: true});
  const original = await library.importFolder(folder, {createPlaylist: true});
  const id = trackId(file, 3);
  const invalid = rewriteFlacMetadata(flac, blocks => {
    const cue = blocks.find(block => block.type === 5);
    cue.data.writeBigUInt64BE(1n << 63n, cue.data.length - 36);
    return blocks;
  });
  await fs.writeFile(file, invalid);
  await assert.rejects(library.resolveGStreamerLocation(loc(file, 3)), receipt('cue-references-changed'));
  const refreshed = await library.refresh();
  assert.equal(library.getTrack(id).supported, false);
  assert.equal(library.getTrack(trackId(file, 0)), null);
  assert.deepEqual(refreshed.playlists[0].items, original.playlists[0].items);
  assert.deepEqual(refreshed.playlists[0].trackIds, [], 'invalid CUE occurrences stay ordered but cannot enter the playable projection');
  await assert.rejects(library.resolveGStreamerLocation(loc(file, 3)), receipt('unverified-cue'));

  const duplicate = path.join(folder, 'duplicate.flac');
  await fs.writeFile(duplicate, rewriteFlacMetadata(flac, blocks => [...blocks, blocks.find(block => block.type === 5)]));
  assert.deepEqual((await library.importFiles([duplicate], {createPlaylist: true})).importSelection.locations, [loc(duplicate, 0)]);

  const truncated = path.join(folder, 'truncated.flac');
  let frameStart = 4;
  rewriteFlacMetadata(flac, blocks => {
    frameStart += blocks.reduce((offset, block) => offset + 4 + block.data.length, 0);
    return blocks;
  });
  await fs.writeFile(truncated, flac.subarray(0, frameStart));
  assert.deepEqual((await library.importFiles([truncated])).tracks.filter(track => track.path === truncated).map(track => track.subsong), [0]);

  await fs.writeFile(file, flac);
  assert.equal((await library.refresh()).tracks.find(track => track.id === id).supported, true);
  await assertSegment(library, loc(file, 3), {path: file, startNs: samplesNs(12500, Math.ceil), stopNs: samplesNs(25555)});
});
