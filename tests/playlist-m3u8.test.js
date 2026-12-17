'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createLibraryService, trackId} = require('../src/main/library');
const {readM3U8, writeM3U8} = require('../src/main/playlist-m3u8');
const {createHandlers, invokeSafely} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-playlist-'));
  const file = name => path.join(root, name);
  const services = [];
  t.after(async () => {
    for (const service of services) await service.close();
    await fs.rm(root, {recursive: true, force: true});
  });
  async function open(options) {
    const library = createLibraryService({dataDir: file('data'), gstreamerCue: true,
      metadataParser: () => ({format: {duration: 20}, common: {title: 'Test\n#EXTINF'}}), ...options});
    services.push(library);
    await library.initialize();
    return library;
  }
  return {root, file, open};
}

test('native-dialog BOM/CRLF import, duplicates, relative missing rows, CUE subsongs, restart, atomic export and exact reconnect', async t => {
  const {file, open} = await fixture(t);
  const input = file('合辑.m3u'), output = file('导出.m3u8'), song = file('曲目.wav'), cue = file('parts.cue');
  const sheet = 'FILE "曲目.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 00:01:00\n';
  await fs.writeFile(song, 'audio'); await fs.writeFile(cue, sheet);
  await fs.writeFile(file('later.wav'), 'unindexed');
  await fs.writeFile(input, '\uFEFF#EXTM3U\r\n#EXTINF:5,曲目\r\n曲目.wav\r\nlater.wav\r\n曲目.wav\r\n#STILL-SUBSONG:2\r\nparts.cue\r\n#STILL-SUBSONG:1\r\nother.cue\r\n');
  const dialog = {
    showOpenDialog: async (_, options) => {
      assert.deepEqual(options.filters[0].extensions, ['m3u8', 'm3u']);
      return {filePaths: [input]};
    },
    showSaveDialog: async (_, options) => {
      assert.equal(options.defaultPath, '合辑.m3u8');
      return {filePath: output};
    }
  };
  const first = await open({returnDeltas: true});
  await first.importFiles([song, cue]);
  const handlers = createHandlers({library: first, dialog, window: () => null});
  t.after(() => handlers.closePlaybackContext());
  const imported = await handlers['playlist:importM3U8']({});
  assert.deepEqual(imported.summary, {matched: 3, missing: 2, skipped: 0, total: 5});
  assert.equal(imported.library.tracks.length, 3);
  const id = imported.playlist.id, one = trackId(song), two = trackId(cue, 2);
  assert.deepEqual(imported.playlist.trackIds, [one, one, two]);
  assert.deepEqual(imported.playlist.items, [{kind: 'track', trackId: one}, {kind: 'missing', original: 'later.wav'},
    {kind: 'track', trackId: one}, {kind: 'track', trackId: two}, {kind: 'missing', original: 'other.cue'}]);
  assert.equal(imported.playlist._items, undefined);
  await first.close();
  const second = await open();
  assert.deepEqual(second.list().playlists[0], imported.playlist);
  const next = createHandlers({library: second, dialog, window: () => null});
  t.after(() => next.closePlaybackContext());
  await fs.writeFile(output, 'old');
  assert.deepEqual(await next['playlist:exportM3U8']({playlistId: id}), {saved: true, filePath: output, exportedCount: 5, missingCount: 2});
  const text = await fs.readFile(output, 'utf8');
  assert.ok(text.startsWith('#EXTM3U\n#EXTINF:'));
  assert.match(text, /#STILL-SUBSONG:2\n/u);
  assert.match(text, /#STILL-SUBSONG:1\nother\.cue\n/u);
  assert.deepEqual((await second.importM3U8(output)).playlist.items, imported.playlist.items);
  await second.movePlaylistItem(id, 1, 3);
  await second.removePlaylistItem(id, 0);
  await second.addPlaylistTracks(id, [trackId(cue, 1)]);
  const list = () => second.list().playlists[0];
  assert.deepEqual(list().trackIds, [one, two, trackId(cue, 1)]);
  assert.equal(list().items[2].original, 'later.wav');
  await fs.mkdir(file('unrelated'));
  await fs.writeFile(file('unrelated/later.wav'), 'unrelated');
  await second.importFiles([file('unrelated/later.wav')]);
  assert.equal(list().items[2].kind, 'missing');
  await fs.writeFile(file('other.cue'), sheet);
  await second.importFiles([file('later.wav'), file('other.cue')]);
  assert.deepEqual(list().trackIds, [one, two, trackId(file('later.wav')), trackId(file('other.cue'), 1), trackId(cue, 1)]);
  assert.equal(await fs.readFile(song, 'utf8'), 'audio');
  assert.equal(await fs.readFile(cue, 'utf8'), sheet);
});

test('invalid UTF-8, network, UNC, devices, controls, malformed subsongs and admission limits fail the whole import', async t => {
  const {open, file} = await fixture(t);
  const library = await open();
  for (const content of [Buffer.from([0xc3, 0x28]), 'https://example.test/music', 'file:///music', '\\\\server\\share\\song', '//server/share',
    '\\\\?\\C:\\song', '\\\\.\\pipe\\test', 'x\0y', 'path\tname.wav', '#STILL-SUBSONG:-1\nx', '#STILL-SUBSONG:2',
    'x'.repeat(32769), 'x.wav\n'.repeat(20001)]) {
    await fs.writeFile(file('bad.m3u8'), content);
    await assert.rejects(library.importM3U8(file('bad.m3u8')), {code: 'ERR_M3U8_INVALID'});
  }
  assert.equal(library.list().playlists.length, 0);
  await fs.truncate(file('bad.m3u8'), 16 * 1024 * 1024 + 1);
  await assert.rejects(readM3U8(file('bad.m3u8')), {code: 'ERR_MEDIA_TOO_LARGE'});
});

test('links, non-playlist targets and failed rename never modify sources or leave temporary output', async t => {
  const {root, file} = await fixture(t);
  await fs.mkdir(file('real'));
  await fs.symlink(file('real'), file('alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(file('real/a.m3u8'), 'music.wav');
  await fs.writeFile(file('list.m3u8'), 'alias/song.wav');
  await assert.rejects(readM3U8(file('alias/a.m3u8')));
  await assert.rejects(readM3U8(file('list.m3u8')));
  await assert.rejects(writeM3U8(file('alias/out.m3u8'), [], new Map()));
  await fs.writeFile(file('audio.wav'), 'audio');
  await fs.link(file('audio.wav'), file('hard.m3u8'));
  await fs.mkdir(file('folder.m3u8'));
  for (const target of ['hard.m3u8', 'audio.wav', 'test.cue', 'test.m3u', 'folder.m3u8']) await assert.rejects(writeM3U8(file(target), [], new Map()));
  const target = file('real/a.m3u8');
  await assert.rejects(writeM3U8(target, [], new Map(), {fileSystem: {...fs, rename: async () => {throw new Error('fault');}}}), /fault/u);
  assert.deepEqual(await fs.readdir(path.join(root, 'real')), ['a.m3u8']);
  assert.equal(await fs.readFile(target, 'utf8'), 'music.wav');
  assert.equal(await fs.readFile(file('audio.wav'), 'utf8'), 'audio');
});

test('M3U8 IPC disallows supplied paths, smoke and read-only operations before any picker', async t => {
  const {open} = await fixture(t), library = await open();
  let calls = 0;
  const dialog = {showOpenDialog: () => {calls++;}, showSaveDialog: () => {calls++;}};
  for (const options of [{persistUIState: false}, {getRuntimeState: () => ({readOnly: true})}, {}]) {
    const handlers = createHandlers({library, dialog, window: () => null, ...options});
    const extra = Object.keys(options).length ? {} : {path: 'forbidden'};
    for (const [channel, payload] of [['playlist:importM3U8', extra], ['playlist:exportM3U8', {playlistId: 'test', ...extra}]]) {
      assert.equal(SMOKE_READ_CHANNELS.has(channel), false);
      assert.equal((await invokeSafely(handlers[channel], payload)).ok, false);
    }
    handlers.closePlaybackContext();
  }
  assert.equal(calls, 0);
});
