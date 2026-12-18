'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {createLibraryService} = require('../src/main/library');
const {createAnalysisStore} = require('../src/main/analysis-store');
const {createHifiAnalysis} = require('../src/main/hifi-analysis');
const {createHandlers} = require('../src/main/ipc-handlers');
const {emptyQuality} = require('../src/main/quality-query');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'still-quality-'));
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup) await close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  t.cleanupSession = close => cleanup.push(close);
  return dir;
}
function png(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20);
  return bytes;
}
async function session(t, dataDir, {scan, metadataParser, coverTransform, record} = {}) {
  const analysisStore = createAnalysisStore({dataDir, record});
  const library = createLibraryService({dataDir, gstreamerCue: true, analysisStore, coverTransform,
    metadataParser: metadataParser || (() => ({common: {album: 'Test'}}))});
  const hifiAnalysis = createHifiAnalysis({executable: process.execPath, analysisStore, scan});
  const handlers = createHandlers({library, analysisStore, hifiAnalysis, localEngine: {capabilities: () => ({hifiAnalysis: 1})}});
  async function close() {handlers.closePlaybackContext(); await library.close(); await analysisStore.close();}
  t.cleanupSession(close);
  await library.initialize();
  return {library, handlers, analysisStore, hifiAnalysis, close};
}

test('offline IPC persists track, ordered album and compare; restart reads history without scans, member and file changes mark it stale', async t => {
  const dataDir = await directory(t);
  const scan = async (_, request) => {
    const track = {integratedLufs: -19, truePeakDbtp: -2};
    if (request.job === 'compare') return {a: {}, b: {}, status: 'equal'};
    return request.job === 'album' ? {tracks: [track, track], integratedLufs: -17, truePeakDbtp: -1} : track;
  };
  const first = await session(t, dataDir, {scan});
  const files = ['a.wav', 'b.wav', 'c.wav'].map(name => path.join(dataDir, name));
  for (const file of files) await fs.writeFile(file, 'test');
  const {tracks: [a, b]} = await first.library.importFiles(files.slice(0, 2));
  const source = {kind: 'track', id: a.id};
  await first.handlers['hifi:analyze']({source});
  await first.handlers['hifi:album']({trackId: a.id});
  await first.handlers['hifi:compare']({a: source, b: {kind: 'track', id: b.id}});
  await first.close();
  const db = new DatabaseSync(path.join(dataDir, 'analysis.sqlite'));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('SELECT count(*) n FROM analysis_result').get().n, 3);
  assert.equal(db.prepare('SELECT count(*) n FROM analysis_member').get().n, 5);
  db.close();
  const next = await session(t, dataDir, {scan: () => assert.fail('history must not scan')});
  const history = () => next.handlers['hifi:analyze']({source, historyOnly: true});
  const album = () => next.handlers['hifi:album']({trackId: a.id, historyOnly: true});
  assert.equal((await album()).integratedLufs, -17);
  assert.equal((await album()).stale, false);
  const row = await history();
  assert.equal(row.stale, false); assert.equal(row.fromPersistedCache, true);
  assert.ok(Date.parse(row.measuredAt));
  const quality = await next.handlers['library:quality']({scope: 'tracks', filter: 'measured', sort: 'truePeak'});
  assert.equal(quality.total, 2);
  assert.equal(quality.items[0].lufs, -19);
  assert.equal(quality.items[0].truePeak, -2);
  assert.equal(quality.items[0].stale, false);
  await next.library.importFiles([files[2]]);
  assert.equal((await album()).stale, true);
  assert.equal((await history()).stale, false);
  await fs.appendFile(files[0], 'changed');
  assert.equal((await history()).stale, true);
  await next.library.refresh();
  const updated = await next.handlers['library:quality']({filter: 'measured'});
  assert.equal(updated.total, 1); assert.equal(updated.items[0].stale, true);
});

test('CUE time changes invalidate history even though the underlying audio identity stays unchanged', async t => {
  const dataDir = await directory(t);
  const {library, handlers} = await session(t, dataDir, {scan: async () => ({integratedLufs: -12, truePeakDbtp: -4})});
  const cue = path.join(dataDir, 'sheet.cue');
  const write = time => fs.writeFile(cue, `FILE "audio.wav" WAVE\n TRACK 01 AUDIO\n INDEX 01 00:00:00\n TRACK 02 AUDIO\n INDEX 01 00:0${time}:00\n`);
  await fs.writeFile(path.join(dataDir, 'audio.wav'), 'unchanged');
  await write(1);
  const {tracks: [track]} = await library.importFiles([cue]);
  const source = {kind: 'track', id: track.id};
  await handlers['hifi:analyze']({source});
  const history = () => handlers['hifi:analyze']({source, historyOnly: true});
  assert.equal((await history()).stale, false);
  await write(2);
  await library.refresh();
  assert.equal((await history()).stale, true);
  assert.equal((await handlers['library:quality']({filter: 'measured'})).items[0].stale, true);
});

test('failed second file verification leaves no persisted measurement', async t => {
  const dataDir = await directory(t), file = path.join(dataDir, 'changing.wav');
  await fs.writeFile(file, 'before');
  const {library, handlers} = await session(t, dataDir, {scan: async () => {
    await fs.appendFile(file, 'after');
    return {integratedLufs: -12};
  }});
  const {tracks: [track]} = await library.importFiles([file]);
  const source = {kind: 'track', id: track.id};
  await assert.rejects(handlers['hifi:analyze']({source}), {code: 'ERR_HIFI_FILE_CHANGED'});
  assert.equal(await handlers['hifi:analyze']({source, historyOnly: true}), null);
});

test('quality uses original embedded and sidecar pixels, not variants; scopes, issues, pagination and whitelist', async t => {
  const dataDir = await directory(t);
  const {handlers, library} = await session(t, dataDir, {coverTransform: (_, {maxEdge}) => png(maxEdge, maxEdge),
    metadataParser: file => ({common: file.endsWith('a.wav') ? {album: 'Alpha', year: 1982, picture: [{data: png(1200, 600)}]} : {album: 'Beta'}})});
  const files = ['a.wav', 'small/b.wav', 'c.dsf'].map(file => path.join(dataDir, file));
  await fs.mkdir(path.join(dataDir, 'small'));
  await fs.writeFile(path.join(dataDir, 'small', 'cover.png'), png(1000, 499));
  for (const file of files) await fs.writeFile(file, 'audio');
  await library.importFiles(files);
  const query = handlers['library:quality'];
  const page = await query({scope: 'tracks', limit: 1, sort: 'album'});
  assert.equal(page.total, 3); assert.equal(page.nextCursor, 1);
  assert.deepEqual(page.summary, {missingCover: 1, smallCover: 1, missingYear: 2, measured: 0});
  assert.equal(page.items[0].coverWidth, 1200); assert.equal(page.items[0].coverHeight, 600);
  assert.notEqual(page.items[0].coverUrl, page.items[0].coverThumbnailUrl);
  assert.deepEqual(page.items[0].issues, []);
  const rest = await query({scope: 'tracks', cursor: page.nextCursor});
  assert.equal(rest.nextCursor, null);
  assert.equal(rest.items[1].isDsd, true);
  assert.equal(rest.items[1].coverWidth, null);
  assert.equal((await query({filter: 'small-cover'})).items[0].coverHeight, 499);
  assert.equal((await query({filter: 'issues'})).total, 2);
  for (const p of [{limit: 0}, {limit: 201}, {limit: 1.5}, {cursor: -1}, {sort: 'sql'}, {scope: 'other'}, {filter: 'all OR 1'}, {path: 'x'}]) assert.throws(() => query(p));
});

test('corrupt or locked SQLite remains in place and never prevents in-memory library updates', async t => {
  for (const corrupt of [true, false]) {
    const dir = await directory(t), file = path.join(dir, 'analysis.sqlite'), events = [];
    let db;
    if (corrupt) await fs.writeFile(file, 'do not delete');
    else {
      db = new DatabaseSync(file);
      db.exec('CREATE TABLE retained(id INTEGER); BEGIN EXCLUSIVE;');
    }
    const {handlers, library, close} = await session(t, dir, {record: event => events.push(event)});
    assert.deepEqual(await handlers['library:quality']({}), emptyQuality());
    assert.equal((await library.createPlaylist('x')).playlists.length, 1);
    assert.deepEqual(events, ['analysis-store-disabled']);
    await close();
    if (corrupt) assert.equal(await fs.readFile(file, 'utf8'), 'do not delete');
    else {db.exec('ROLLBACK; SELECT * FROM retained;'); db.close();}
  }
});

test('smoke only allows empty validated quality queries, never opens SQLite or WAL', async t => {
  const dataDir = await directory(t);
  assert.equal(SMOKE_READ_CHANNELS.has('library:quality'), true);
  const store = createAnalysisStore({dataDir, persistUIState: false});
  await store.project(new Map());
  const library = createLibraryService({dataDir, analysisStore: store, persistUIState: false});
  await library.initialize();
  await assert.rejects(library.createPlaylist('test'));
  await assert.rejects(library.reset());
  await library.close();
  const handlers = createHandlers({library, analysisStore: store, persistUIState: false});
  assert.deepEqual(await handlers['library:quality']({}), emptyQuality());
  assert.throws(() => handlers['library:quality']({bad: true}));
  handlers.closePlaybackContext();
  await store.close();
  assert.deepEqual(await fs.readdir(dataDir), []);
});
