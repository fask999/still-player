'use strict';

const {parentPort, workerData} = require('node:worker_threads');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {createMediaFileReader} = require('./media-file-safety');

const ENTRY_COLUMNS = [
  ['entry_id', 'TEXT', 1, 1],
  ['target_kind', 'TEXT', 1, 0],
  ['title_snapshot', 'TEXT', 1, 0],
  ['artist_snapshot', 'TEXT', 1, 0],
  ['album_snapshot', 'TEXT', 1, 0],
  ['edition_hint', 'TEXT', 0, 0],
  ['body', 'TEXT', 1, 0],
  ['revision', 'INTEGER', 1, 0],
  ['created_at', 'TEXT', 1, 0],
  ['updated_at', 'TEXT', 1, 0],
  ['playback_snapshot_json', 'TEXT', 0, 0]
];
const ASSET_COLUMNS = [
  ['entry_id', 'TEXT', 1, 1],
  ['ordinal', 'INTEGER', 1, 2],
  ['asset_id', 'TEXT', 1, 0]
];
const ANCHOR_COLUMNS = [
  ['entry_id', 'TEXT', 1, 1],
  ['asset_id', 'TEXT', 1, 0],
  ['subsong', 'INTEGER', 1, 0],
  ['source_kind', 'TEXT', 1, 0],
  ['position_ns', 'INTEGER', 1, 0],
  ['sample_rate', 'INTEGER', 0, 0],
  ['source_frame', 'INTEGER', 0, 0],
  ['identity_hash', 'TEXT', 1, 0],
  ['range_hash', 'TEXT', 1, 0],
  ['created_at', 'INTEGER', 1, 0]
];
const ANCHOR_SCHEMA = `
CREATE TABLE journal_anchor_v1(
  entry_id TEXT PRIMARY KEY NOT NULL,
  asset_id TEXT NOT NULL,
  subsong INTEGER NOT NULL CHECK(subsong >= 0),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('playhead','lyric','pcm-event')),
  position_ns INTEGER NOT NULL CHECK(position_ns >= 0),
  sample_rate INTEGER,
  source_frame INTEGER,
  identity_hash TEXT NOT NULL,
  range_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;`;
const SCHEMA = `
CREATE TABLE journal_entry(
  entry_id TEXT PRIMARY KEY NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('track','edition')),
  title_snapshot TEXT NOT NULL,
  artist_snapshot TEXT NOT NULL,
  album_snapshot TEXT NOT NULL,
  edition_hint TEXT,
  body TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  playback_snapshot_json TEXT
) STRICT;
CREATE TABLE journal_entry_asset(
  entry_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  asset_id TEXT NOT NULL,
  PRIMARY KEY(entry_id, ordinal)
) STRICT;
CREATE INDEX idx_journal_asset ON journal_entry_asset(asset_id, entry_id);`;

let db = null;
let state = 'missing';
let createdHere = false;
let anchorState = 'absent';

function fail(code, corrupted = false) {
  throw Object.assign(new Error(code), {code, corrupted});
}
function checkAnchorTable(database) {
  const table = database.prepare("PRAGMA main.table_list('journal_anchor_v1')").get();
  if (!table) return 'absent';
  if (table.type !== 'table' || table.strict !== 1 || table.wr !== 0) return 'corrupted';
  if (!columnsOk(database, 'journal_anchor_v1', ANCHOR_COLUMNS)) return 'corrupted';
  const sql = database.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='journal_anchor_v1'").get()?.sql || '';
  if (!/CHECK\s*\(\s*source_kind\s+IN\s*\(\s*'playhead'\s*,\s*'lyric'\s*,\s*'pcm-event'\s*\)\s*\)/iu.test(sql)) return 'corrupted';
  return 'ready';
}
function ensureAnchorTableWithBackup() {
  if (anchorState === 'ready') return;
  if (anchorState === 'corrupted') fail('ERR_JOURNAL_ANCHOR_UNAVAILABLE');
  if (state !== 'ready' || !workerData.write) fail('ERR_JOURNAL_UNAVAILABLE', state === 'corrupted');
  // Consistent SQLite backup (including WAL contents) before first anchor extension table creation.
  const backupFile = `${workerData.file}.pre-anchor-v1-${Date.now()}-${randomUUID().slice(0, 8)}.sqlite`;
  const escaped = backupFile.replace(/'/gu, "''");
  try {
    db.exec(`VACUUM INTO '${escaped}'`);
  } catch {
    fail('ERR_JOURNAL_BACKUP_FAILED');
  }
  try {
    transaction(() => {
      db.exec(ANCHOR_SCHEMA);
    });
    if (checkAnchorTable(db) !== 'ready' || db.prepare('PRAGMA user_version').get().user_version !== 1) {
      anchorState = 'corrupted';
      fail('ERR_JOURNAL_ANCHOR_UNAVAILABLE');
    }
    anchorState = 'ready';
  } catch (error) {
    anchorState = checkAnchorTable(db);
    throw error;
  }
}
function transaction(work) {
  db.exec('BEGIN IMMEDIATE');
  try {work(); db.exec('COMMIT');}
  catch (error) {
    try {db.exec('ROLLBACK');} catch {}
    throw error;
  }
}
function columnsOk(database, table, expected) {
  const info = database.prepare(`PRAGMA main.table_xinfo('${table}')`).all();
  return info.length === expected.length && info.every((col, index) => col.name === expected[index][0] &&
    String(col.type).toUpperCase() === expected[index][1] && col.notnull === expected[index][2] &&
    col.pk === expected[index][3] && !col.hidden && col.dflt_value == null);
}
function schemaOk(database) {
  for (const name of ['journal_entry', 'journal_entry_asset']) {
    const table = database.prepare(`PRAGMA main.table_list('${name}')`).get();
    if (table?.type !== 'table' || table.strict !== 1 || table.wr !== 0) return false;
  }
  if (!columnsOk(database, 'journal_entry', ENTRY_COLUMNS) || !columnsOk(database, 'journal_entry_asset', ASSET_COLUMNS)) return false;
  const entrySql = database.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='journal_entry'").get()?.sql || '';
  if (!/CHECK\s*\(\s*target_kind\s+IN\s*\(\s*'track'\s*,\s*'edition'\s*\)\s*\)/iu.test(entrySql)) return false;
  const index = database.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='idx_journal_asset'").get()?.sql || '';
  if (!/ON\s+journal_entry_asset\s*\(\s*asset_id\s*,\s*entry_id\s*\)/iu.test(index)) return false;
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger'").get()) return false;
  return true;
}
function parseSnapshot(text) {
  if (text == null) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {return null;}
}
function assetMap() {
  const map = new Map();
  for (const row of db.prepare('SELECT entry_id, asset_id FROM journal_entry_asset ORDER BY entry_id, ordinal').all()) {
    if (!map.has(row.entry_id)) map.set(row.entry_id, []);
    map.get(row.entry_id).push(row.asset_id);
  }
  return map;
}
function metadata() {
  const assets = assetMap();
  return db.prepare(`SELECT entry_id AS entryId, target_kind AS targetKind, title_snapshot AS titleSnapshot,
    artist_snapshot AS artistSnapshot, album_snapshot AS albumSnapshot, edition_hint AS editionHint,
    revision, created_at AS createdAt, updated_at AS updatedAt FROM journal_entry`).all().map(row => ({
    ...row, assetIds: assets.get(row.entryId) || [], editionHint: row.editionHint ?? null
  }));
}
function readAnchorForEntry(entryId) {
  if (anchorState !== 'ready') return null;
  const row = db.prepare(`SELECT entry_id AS entryId, asset_id AS assetId, subsong, source_kind AS sourceKind,
    position_ns AS positionNs, sample_rate AS sampleRate, source_frame AS sourceFrame,
    identity_hash AS identityHash, range_hash AS rangeHash, created_at AS createdAt
    FROM journal_anchor_v1 WHERE entry_id=?`).get(entryId);
  return row || null;
}
function withBody(row) {
  const extra = db.prepare('SELECT body, playback_snapshot_json AS playbackSnapshotJson FROM journal_entry WHERE entry_id=?').get(row.entryId);
  const anchor = readAnchorForEntry(row.entryId);
  return {
    ...row,
    body: extra?.body ?? '',
    playbackSnapshot: parseSnapshot(extra?.playbackSnapshotJson),
    ...(anchor ? {anchor: {sourceKind: anchor.sourceKind, positionNs: anchor.positionNs, sampleRate: anchor.sampleRate, sourceFrame: anchor.sourceFrame, createdAt: anchor.createdAt}} : {})
  };
}
function getAnchor(value) {
  if (state === 'corrupted') return {corrupted: true, anchor: null};
  if (state !== 'ready') return {missing: true, anchor: null};
  if (anchorState !== 'ready') return {anchor: null, anchorCorrupted: anchorState === 'corrupted'};
  // Join journal_entry so orphan rows left by older versions can never be resurrected.
  const row = db.prepare(`SELECT e.entry_id AS entryId, e.revision, e.playback_snapshot_json AS playbackSnapshotJson,
    a.asset_id AS assetId, a.subsong, a.source_kind AS sourceKind, a.position_ns AS positionNs,
    a.sample_rate AS sampleRate, a.source_frame AS sourceFrame,
    a.identity_hash AS identityHash, a.range_hash AS rangeHash, a.created_at AS createdAt
    FROM journal_entry e
    JOIN journal_anchor_v1 a ON a.entry_id = e.entry_id
    WHERE e.entry_id = ?`).get(value?.entryId);
  if (!row) return {anchor: null};
  return {
    anchor: {
      entryId: row.entryId,
      revision: row.revision,
      assetId: row.assetId,
      subsong: row.subsong,
      sourceKind: row.sourceKind,
      positionNs: row.positionNs,
      sampleRate: row.sampleRate,
      sourceFrame: row.sourceFrame,
      identityHash: row.identityHash,
      rangeHash: row.rangeHash,
      createdAt: row.createdAt,
      playbackSnapshot: parseSnapshot(row.playbackSnapshotJson)
    }
  };
}
function decodeCursor(cursor) {
  if (cursor == null) return null;
  let value;
  try {value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));}
  catch {fail('ERR_STILL_BAD_INPUT');}
  if (!value || typeof value.u !== 'string' || typeof value.i !== 'string' || value.u.length > 40 || value.i.length > 80) fail('ERR_STILL_BAD_INPUT');
  return value;
}
function encodeCursor(row) {
  return Buffer.from(JSON.stringify({u: row.updatedAt, i: row.entryId})).toString('base64url');
}
function escapeSqlLike(text) {
  return String(text).replace(/[\\%_]/gu, ch => `\\${ch}`);
}
function matchingEntryIdsFromSql(query) {
  const hasKeyword = typeof query.query === 'string' && query.query.trim().length > 0;
  const hasEditionHint = typeof query.editionHint === 'string' && query.editionHint.trim().length > 0;
  const hasAnyAssets = Array.isArray(query.anyAssetIds);
  if (!hasKeyword && !hasEditionHint && !hasAnyAssets) return null;
  if (hasAnyAssets && query.anyAssetIds.length === 0) return new Set();
  const clauses = [];
  const params = [];
  if (hasKeyword) {
    const pattern = `%${escapeSqlLike(query.query.trim())}%`;
    clauses.push(`(title_snapshot LIKE ? ESCAPE '\\' COLLATE NOCASE OR artist_snapshot LIKE ? ESCAPE '\\' COLLATE NOCASE OR album_snapshot LIKE ? ESCAPE '\\' COLLATE NOCASE OR body LIKE ? ESCAPE '\\' COLLATE NOCASE)`);
    params.push(pattern, pattern, pattern, pattern);
  }
  if (hasEditionHint) {
    clauses.push('edition_hint = ?');
    params.push(query.editionHint.trim());
  }
  if (hasAnyAssets) {
    const bounded = query.anyAssetIds.slice(0, 500);
    const placeholders = bounded.map(() => '?').join(', ');
    clauses.push(`EXISTS (SELECT 1 FROM journal_entry_asset a WHERE a.entry_id = journal_entry.entry_id AND a.asset_id IN (${placeholders}))`);
    params.push(...bounded);
  }
  const rows = db.prepare(`SELECT entry_id FROM journal_entry WHERE ${clauses.join(' AND ')}`).all(...params);
  return new Set(rows.map(r => r.entry_id));
}
function matches(row, query, live, sqlMatchedIds = null) {
  if (sqlMatchedIds && !sqlMatchedIds.has(row.entryId)) return false;
  if (query.entryId && row.entryId !== query.entryId) return false;
  if (query.assetId && !row.assetIds.includes(query.assetId)) return false;
  if (Array.isArray(query.anyAssetIds) && !row.assetIds.some(id => query.anyAssetIds.includes(id))) return false;
  if (query.orphanedOnly === true && row.assetIds.some(id => live.has(id))) return false;
  return true;
}
function list(query) {
  if (state === 'corrupted') return {corrupted: true, items: [], total: 0, nextCursor: null};
  if (state !== 'ready') return {missing: true, items: [], total: 0, nextCursor: null};
  const limit = query.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('ERR_STILL_BAD_INPUT');
  const cursor = decodeCursor(query.cursor);
  const live = new Set(Array.isArray(query.liveAssetIds) ? query.liveAssetIds : []);
  const sqlMatchedIds = matchingEntryIdsFromSql(query);
  const matched = metadata().filter(row => matches(row, query, live, sqlMatchedIds)).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt) || b.entryId.localeCompare(a.entryId));
  const start = cursor ? matched.findIndex(row => row.updatedAt < cursor.u || (row.updatedAt === cursor.u && row.entryId < cursor.i)) : 0;
  const page = matched.slice(start < 0 ? matched.length : start, (start < 0 ? matched.length : start) + limit);
  return {items: page.map(withBody), total: matched.length, nextCursor: start >= 0 && start + limit < matched.length ? encodeCursor(page.at(-1)) : null, anchorCorrupted: anchorState === 'corrupted'};
}
function collect(query) {
  if (state === 'corrupted') return {corrupted: true, entries: []};
  if (state !== 'ready') return {missing: true, entries: []};
  const live = new Set(Array.isArray(query.liveAssetIds) ? query.liveAssetIds : []);
  const sqlMatchedIds = matchingEntryIdsFromSql(query);
  return {entries: metadata().filter(row => matches(row, query, live, sqlMatchedIds)).map(withBody)};
}
function totals() {
  return db.prepare('SELECT count(*) AS n, coalesce(sum(length(CAST(body AS BLOB))), 0) AS bytes FROM journal_entry').get();
}
function insert(value) {
  if (state !== 'ready' || !workerData.write) fail('ERR_JOURNAL_UNAVAILABLE', state === 'corrupted');
  const count = Array.isArray(value.assetIds) ? value.assetIds.length : 0;
  if (!Array.isArray(value.assetIds) || new Set(value.assetIds).size !== count || count < 1 || count > 100 ||
      (value.targetKind === 'track' && count !== 1)) fail(count > 100 ? 'ERR_JOURNAL_LIMIT' : 'ERR_STILL_BAD_INPUT');
  const entryId = `jen1_${randomUUID()}`;
  const snapshot = value.playbackSnapshot == null ? null : JSON.stringify(value.playbackSnapshot);
  const bodyBytes = Buffer.byteLength(value.body, 'utf8');
  const anchor = value.anchor && typeof value.anchor === 'object' ? value.anchor : null;
  if (anchor) {
    if (value.targetKind !== 'track' || anchor.assetId !== value.assetIds[0]) fail('ERR_STILL_BAD_INPUT');
    ensureAnchorTableWithBackup();
  }
  transaction(() => {
    const used = totals();
    if (used.n >= workerData.maxEntries || used.bytes + bodyBytes > workerData.maxTotalBytes) fail('ERR_JOURNAL_LIMIT');
    db.prepare(`INSERT INTO journal_entry(entry_id, target_kind, title_snapshot, artist_snapshot, album_snapshot,
      edition_hint, body, revision, created_at, updated_at, playback_snapshot_json) VALUES(?,?,?,?,?,?,?,1,?,?,?)`).run(
      entryId, value.targetKind, value.titleSnapshot, value.artistSnapshot, value.albumSnapshot, value.editionHint,
      value.body, value.at, value.at, snapshot);
    const add = db.prepare('INSERT INTO journal_entry_asset(entry_id, ordinal, asset_id) VALUES(?,?,?)');
    value.assetIds.forEach((assetId, ordinal) => add.run(entryId, ordinal, assetId));
    if (anchor) {
      db.prepare(`INSERT INTO journal_anchor_v1(entry_id, asset_id, subsong, source_kind, position_ns, sample_rate,
        source_frame, identity_hash, range_hash, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
        entryId, anchor.assetId, anchor.subsong, anchor.sourceKind, anchor.positionNs,
        anchor.sampleRate ?? null, anchor.sourceFrame ?? null, anchor.identityHash, anchor.rangeHash, anchor.createdAt);
    }
  });
  return withBody(metadata().find(row => row.entryId === entryId));
}
function update(value) {
  if (state !== 'ready' || !workerData.write) fail('ERR_JOURNAL_UNAVAILABLE', state === 'corrupted');
  const current = db.prepare('SELECT target_kind, revision, length(CAST(body AS BLOB)) AS bytes FROM journal_entry WHERE entry_id=?').get(value.entryId);
  if (!current) fail('ERR_JOURNAL_NOT_FOUND');
  if (current.target_kind !== value.targetKind) fail('ERR_STILL_BAD_INPUT');
  if (current.revision !== value.expectedRevision) fail('ERR_JOURNAL_REVISION');
  const bodyBytes = Buffer.byteLength(value.body, 'utf8');
  transaction(() => {
    const used = totals();
    if (used.bytes - current.bytes + bodyBytes > workerData.maxTotalBytes) fail('ERR_JOURNAL_LIMIT');
    const changed = db.prepare('UPDATE journal_entry SET body=?, updated_at=?, revision=revision+1 WHERE entry_id=? AND revision=?')
      .run(value.body, value.at, value.entryId, value.expectedRevision);
    if (changed.changes !== 1) fail('ERR_JOURNAL_REVISION');
  });
  return withBody(metadata().find(row => row.entryId === value.entryId));
}
function remove(value) {
  if (state !== 'ready' || !workerData.write) fail('ERR_JOURNAL_UNAVAILABLE', state === 'corrupted');
  const current = db.prepare('SELECT revision FROM journal_entry WHERE entry_id=?').get(value.entryId);
  if (!current) fail('ERR_JOURNAL_NOT_FOUND');
  if (current.revision !== value.expectedRevision) fail('ERR_JOURNAL_REVISION');
  transaction(() => {
    const changed = db.prepare('DELETE FROM journal_entry WHERE entry_id=? AND revision=?').run(value.entryId, value.expectedRevision);
    if (changed.changes !== 1) fail('ERR_JOURNAL_REVISION');
    db.prepare('DELETE FROM journal_entry_asset WHERE entry_id=?').run(value.entryId);
    if (anchorState === 'ready') db.prepare('DELETE FROM journal_anchor_v1 WHERE entry_id=?').run(value.entryId);
  });
  return {deleted: true, entryId: value.entryId};
}
async function discardEmptyCreate(file) {
  if (!createdHere) return;
  let probe;
  try {
    probe = new DatabaseSync(file, {readOnly: true, allowExtension: false});
    const version = probe.prepare('PRAGMA user_version').get().user_version;
    const tables = probe.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
    probe.close();
    probe = null;
    if (version !== 0 || tables !== 0) return;
    await fs.rm(file, {force: true});
    for (const suffix of ['-wal', '-shm', '-journal']) await fs.rm(file + suffix, {force: true});
    createdHere = false;
  } catch {
    try {probe?.close();} catch {}
  }
}
async function openDatabase() {
  const file = workerData.file;
  const reader = createMediaFileReader();
  await reader.assertDirectory(path.dirname(file));
  let stat = null;
  try {stat = await fs.lstat(file);}
  catch (error) {if (error.code !== 'ENOENT') throw error;}
  if (stat?.isSymbolicLink() || (stat && !stat.isFile())) {state = 'corrupted'; return;}
  if (!stat) {
    if (!workerData.write || workerData.allowCreate !== true) {state = 'missing'; return;}
    db = new DatabaseSync(file, {allowExtension: false});
    createdHere = true;
    try {
      db.exec('PRAGMA busy_timeout=300; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
      if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') fail('ERR_JOURNAL_UNAVAILABLE');
      transaction(() => {db.exec(SCHEMA); db.exec('PRAGMA user_version=1');});
      if (db.prepare('PRAGMA user_version').get().user_version !== 1 || !schemaOk(db) ||
          db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') fail('ERR_JOURNAL_UNAVAILABLE');
      createdHere = false;
      state = 'ready';
    } catch (error) {
      try {db.close();} catch {}
      db = null;
      await discardEmptyCreate(file);
      throw error;
    }
    return;
  }
  let probe;
  try {
    probe = new DatabaseSync(file, {readOnly: true, allowExtension: false});
    probe.exec('PRAGMA busy_timeout=300; PRAGMA trusted_schema=OFF');
    const version = probe.prepare('PRAGMA user_version').get().user_version;
    const check = probe.prepare('PRAGMA quick_check(1)').get().quick_check;
    const ok = version === 1 && check === 'ok' && schemaOk(probe);
    probe.close();
    probe = null;
    if (!ok) {state = 'corrupted'; return;}
  } catch {
    try {probe?.close();} catch {}
    state = 'corrupted';
    return;
  }
  if (!workerData.write) {
    db = new DatabaseSync(file, {readOnly: true, allowExtension: false});
    db.exec('PRAGMA busy_timeout=300; PRAGMA trusted_schema=OFF');
    anchorState = checkAnchorTable(db);
    state = 'ready';
    return;
  }
  db = new DatabaseSync(file, {allowExtension: false});
  db.exec('PRAGMA busy_timeout=300; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
  if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') fail('ERR_JOURNAL_UNAVAILABLE');
  anchorState = checkAnchorTable(db);
  state = 'ready';
}
function stop() {
  try {db?.close();} catch {}
  db = null;
  parentPort.close();
}
async function handle({id, op, value}) {
  if (op === 'close') return stop();
  try {
    let result;
    if (op === 'list') result = list(value || {});
    else if (op === 'collect') result = collect(value || {});
    else if (op === 'getAnchor') result = getAnchor(value || {});
    else if (op === 'insert') result = insert(value || {});
    else if (op === 'update') result = update(value || {});
    else if (op === 'delete') result = remove(value || {});
    else fail('ERR_STILL_BAD_INPUT');
    parentPort.postMessage({id, result});
  } catch (error) {
    parentPort.postMessage({id, error: error.code || 'ERR_JOURNAL_UNAVAILABLE', fatal: false, corrupted: error.corrupted === true || state === 'corrupted'});
  }
}
let queue = Promise.resolve();
openDatabase().then(() => {
  parentPort.on('message', message => {queue = queue.then(() => handle(message));});
}, error => {
  parentPort.postMessage({error: error.code || 'ERR_JOURNAL_UNAVAILABLE', fatal: true, corrupted: state === 'corrupted'});
  stop();
});
