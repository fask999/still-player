'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createResumeBookmark} = require('../src/main/resume-bookmark');
const {createGStreamerService} = require('../src/main/gstreamer');
const {createLyricsService} = require('../src/main/lyrics');
const {createSettingsService} = require('../src/main/settings');
const {createHandlers} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');

async function fixture(t, persistUIState = true) {
  const dataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-resume-'));
  t.after(() => fs.rm(dataDir, {recursive: true, force: true}));
  const track = {id: 'track_1', path: path.join(dataDir, 'record.cue'), subsong: 1, title: 'Title', artist: 'Artist',
    album: 'Album', coverUrl: 'still-cover://art/test.png', duration: 90};
  const segment = {path: path.join(dataDir, 'record.flac'), startNs: 10e9, stopNs: 100e9, witness: '1:2:3:4:5'};
  const library = {getTrack: id => id === track.id ? track : null, resolveGStreamerLocation: () => segment,
    list: () => ({tracks: [track]}), remove: () => ({tracks: []})};
  const file = path.join(dataDir, 'resume-bookmark.json'), errors = [];
  let time = 0;
  const create = () => createResumeBookmark({dataDir, now: () => time, persistUIState, onError: code => errors.push(code)});
  const service = create();
  const observe = (position, reason, patch) => service.observe({source: 'local', state: 'playing', track, segment, position, duration: 90, ...patch}, reason);
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
  const settings = createSettingsService({dataDir, persistUIState});
  const handlers = engine => createHandlers({localEngine: engine, library, settings, resumeBookmark: service, persistUIState});
  return {service, settings, handlers, observe, read, create, tick: ms => {time += ms;}, file, track, library, segment, dataDir, errors};
}

test('30s / 1s progress thresholds; forced snapshots serialize and never use a stopped zero', async t => {
  const {tick, observe, file, read, service, dataDir} = await fixture(t);
  await observe(1);
  tick(29999); await observe(30);
  await assert.rejects(fs.access(file), {code: 'ENOENT'});
  tick(1); await observe(31);
  assert.equal((await read()).positionMs, 31000);
  tick(30000); await observe(31.999);
  assert.equal((await read()).revision, 1);
  tick(30000); await observe(32);
  assert.equal((await read()).revision, 2);
  await observe(32.5, 'pause', {state: 'paused'});
  assert.equal((await read()).reason, 'pause');
  await Promise.all([observe(33, 'stop'), observe(34, 'sleep-timer'), observe(35.125, 'quit')]);
  await observe(0, 'quit', {state: 'stopped'});
  await observe(0, 'quit', {source: null});
  await observe(90, 'quit');
  const row = await read();
  assert.deepEqual([row.revision, row.positionMs, row.reason], [6, 35125, 'quit']);
  assert.equal(Object.hasOwn(row, 'path'), false);
  assert.deepEqual(await fs.readdir(dataDir), ['resume-bookmark.json']);
  await service.clear();
  await assert.rejects(fs.access(file), {code: 'ENOENT'});
});

test('bootstrap shows a validated bookmark without starting a helper; stale revisions, changed ranges and removed targets cannot play', async t => {
  const {service, observe, library, handlers, track, segment, dataDir} = await fixture(t);
  segment.sampleRange = {sampleRate: 48000, startSample: 480000, stopSample: 4800000};
  await observe(54, 'pause');
  const commands = [];
  const local = createGStreamerService({dataDir, resumeBookmark: service, resolveLocation: () => segment, spawnImpl() {commands.push('spawn'); throw Error();}});
  t.after(() => local.close());
  const ipc = handlers(local);
  const boot = await ipc['app:bootstrap']();
  assert.equal(boot.player.source, null);
  assert.equal(boot.player.state, 'stopped');
  assert.equal(boot.player.currentTrack, null);
  assert.deepEqual(boot.resumeBookmark, {revision: 1, trackId: track.id, subsong: 1, title: 'Title', artist: 'Artist', album: 'Album',
    position: 54, duration: 90, savedAt: 0, reason: 'pause', coverUrl: track.coverUrl, coverThumbnailUrl: null});
  const resume = bookmarkRevision => ipc['player:resumeBookmark']({bookmarkRevision});
  await assert.rejects(resume(2), {code: 'STILL_BOOKMARK_CHANGED'});
  segment.witness = '1:2:3:4:6';
  await assert.rejects(resume(1), {code: 'STILL_BOOKMARK_CHANGED'});
  segment.witness = '1:2:3:4:5'; segment.startNs++;
  await assert.rejects(resume(1), {code: 'STILL_BOOKMARK_CHANGED'});
  segment.startNs--; segment.sampleRange.stopSample--;
  await assert.rejects(resume(1), {code: 'STILL_BOOKMARK_CHANGED'});
  segment.sampleRange.stopSample++; track.duration = 54;
  await assert.rejects(resume(1), {code: 'STILL_BOOKMARK_CHANGED'});
  track.duration = 90;
  await ipc['library:remove']({ids: [track.id]});
  assert.equal(await service.view(library), null);
  assert.deepEqual(commands, []);
});

test('corruption is kept byte-for-byte and failed replacement cannot advance revision', async t => {
  const {observe, create, file, errors, read, library} = await fixture(t);
  await observe(3, 'stop');
  await fs.rename(file, file + '.saved'); await fs.mkdir(file);
  await observe(4, 'stop');
  assert.deepEqual(errors, ['STILL_BOOKMARK_WRITE_FAILED']);
  await fs.rmdir(file);
  await fs.rename(file + '.saved', file);
  await observe(5, 'stop');
  assert.equal((await read()).revision, 2);
  await fs.writeFile(file, '{bad');
  const protectedService = create();
  assert.equal(await protectedService.view(library), null);
  assert.deepEqual(await protectedService.migrationSnapshot(), {state: 'disabled', bookmark: null});
  await protectedService.clear();
  assert.equal(await fs.readFile(file, 'utf8'), '{bad');
  assert.equal(errors.at(-1), 'STILL_BOOKMARK_INVALID');
});

for (const code of ['EBUSY', 'ENOENT']) {
  test(`bookmark open ${code} is unknown, blocks writes and retries without losing the saved revision`, async t => {
    const {dataDir, observe, track, segment, file, service} = await fixture(t);
    assert.deepEqual(await service.migrationSnapshot(), {state: 'none', bookmark: null});
    await observe(12, 'pause');
    const bytes = await fs.readFile(file);
    let failing = true;
    const other = createResumeBookmark({dataDir, persistUIState: true, fileSystem: {...fs, async open(name, flags) {
      if (failing && name === file && flags === 'r') throw Object.assign(new Error(code), {code});
      return fs.open(name, flags);
    }}});
    assert.deepEqual(await other.migrationSnapshot(), {state: 'unknown', bookmark: null});
    await other.clear();
    await other.observe({source: 'local', state: 'paused', track, segment, position: 30, duration: 90}, 'pause');
    assert.deepEqual(await other.migrate({id: 'blocked'}, {}), {done: false, migrated: false});
    assert.deepEqual(await fs.readFile(file), bytes);
    failing = false;
    assert.deepEqual(await other.migrationSnapshot(), {state: 'ready', bookmark: JSON.parse(bytes)});
  });
}

test('bookmark migration distinguishes CAS misses and prior-process idempotence from a new commit', async t => {
  const {observe, service, create, track, segment, read} = await fixture(t);
  await observe(12, 'pause');
  const old = await read(), record = {id: 'migration', old};
  const library = {verifyBookmarkMigration: () => ({track: {...track, id: 'moved'}, segment})};
  assert.deepEqual(await service.migrate({...record, old: {...old, revision: 0}}, library), {done: true, migrated: false});
  assert.deepEqual(await service.migrate(record, library), {done: true, migrated: true});
  assert.deepEqual(await create().migrate(record, library), {done: true, migrated: false});
});

for (const stage of ['create', 'write', 'sync', 'rename', 'readback']) {
  test(`bookmark keeps the disk and in-memory revisions consistent after ${stage} failure`, async t => {
    const {dataDir, track, segment, library, file} = await fixture(t);
    let inject = false, replaced = false, errors = 0;
    const fileSystem = {...fs,
      async open(name, flags) {
        if (inject && stage === 'create' && flags === 'wx') throw new Error('temporary create failed');
        if (inject && stage === 'readback' && replaced && name === file && flags === 'r') throw new Error('readback failed');
        const handle = await fs.open(name, flags);
        if (inject && stage === 'write' && flags === 'wx') {
          const write = handle.writeFile.bind(handle);
          handle.writeFile = async bytes => {
            await write(bytes.subarray(0, 4));
            throw new Error('partial write failed');
          };
        }
        if (inject && stage === 'sync' && flags === 'wx') {
          handle.sync = async () => {throw new Error('fsync failed');};
        }
        return handle;
      },
      async rename(from, to) {
        if (inject && stage === 'rename' && to === file) throw new Error('rename failed');
        await fs.rename(from, to);
        if (inject && to === file) replaced = true;
      },
    };
    const bookmark = createResumeBookmark({dataDir, persistUIState: true, fileSystem, onError: () => {errors++;}});
    const observe = position => bookmark.observe({source: 'local', state: 'paused', track, segment, position, duration: 90}, 'pause');
    await observe(4);
    inject = true;
    await observe(5);
    assert.equal(JSON.parse(await fs.readFile(file)).revision, stage === 'readback' ? 2 : 1);
    if (stage === 'readback') {
      assert.equal(await bookmark.view(library), null);
      assert.deepEqual(await bookmark.migrationSnapshot(), {state: 'unknown', bookmark: null});
      await observe(7);
      assert.equal(JSON.parse(await fs.readFile(file)).positionMs, 5000);
    }
    inject = false;
    await observe(8);
    const disk = JSON.parse(await fs.readFile(file));
    assert.equal(disk.revision, stage === 'readback' ? 3 : 2);
    assert.equal(disk.positionMs, 8000);
    assert.equal((await bookmark.view(library)).revision, disk.revision);
    assert.ok(errors > 0);
    assert.deepEqual(await fs.readdir(dataDir), ['resume-bookmark.json']);
  });
}

test('read-only smoke: no bookmark, settings, tray or helper side effects', async t => {
  const {settings, dataDir, service, observe, handlers, segment} = await fixture(t, false);
  await settings.initialize();
  const lyrics = createLyricsService({dataDir, persistUIState: false, getTrack: () => null});
  await lyrics.initialize(); await lyrics.close();
  const engine = createGStreamerService({dataDir, enabled: false, resumeBookmark: service, resolveLocation: () => segment, spawnImpl: assert.fail});
  const ipc = handlers(engine);
  await observe(5, 'pause');
  await service.clear();
  assert.equal((await ipc['app:bootstrap']()).resumeBookmark, null);
  for (const channel of ['player:endLatch', 'player:resumeBookmark']) assert.equal(SMOKE_READ_CHANNELS.has(channel), false);
  await assert.rejects(ipc['player:resumeBookmark']({bookmarkRevision: 1}));
  await assert.rejects(ipc['player:endLatch']({mode: 'track'}));
  await ipc['audio:outputs'](); await engine.close();
  await assert.rejects(settings.update({desktop: {closeToTray: true}}));
  assert.deepEqual(await fs.readdir(dataDir), []);
});
