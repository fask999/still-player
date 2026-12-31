'use strict';

const {parentPort, workerData} = require('node:worker_threads');
const {DatabaseSync} = require('node:sqlite');
const path = require('node:path');
const {createMediaFileReader} = require('./media-file-safety');
const {queryQuality} = require('./quality-query');
const {VERSION, canonicalResultJson} = require('./hifi-analysis');
const {
  SEAL_VERSION, SEAL_ALGORITHM, createSealKeyManager, canonicalRequestJson,
  buildSealPayload, computeSealMac
} = require('./trusted-loudness-cache');

const {snapshot} = require('./hifi-report');
const {ALGORITHM_VERSION, DEFAULT_WAVEFORM_BUDGET_BYTES, MAX_WAVEFORM_BUDGET_BYTES,
  validateWaveformPayload, waveformCacheKey} = require('./waveform-spine');
const WAVEFORM_COLUMNS = [
  ['cache_key', 'TEXT'], ['asset_id', 'TEXT'], ['identity_hash', 'TEXT'], ['range_hash', 'TEXT'],
  ['sample_rate', 'INTEGER'], ['channels', 'INTEGER'], ['algorithm_version', 'TEXT'], ['bins', 'INTEGER'],
  ['data', 'BLOB'], ['sha256', 'TEXT'], ['byte_size', 'INTEGER'], ['last_used_at', 'TEXT']
];
let waveformValid = false, lastUse = 0;
function initializeWaveform() {
  const columns = WAVEFORM_COLUMNS.map(([name, type], i) => `${name} ${type} ${i ? 'NOT NULL' : 'PRIMARY KEY'}`);
  db.exec(`CREATE TABLE IF NOT EXISTS waveform_spine(${columns.join(', ')}) STRICT`);
  const table = db.prepare("PRAGMA main.table_list('waveform_spine')").get();
  if (table?.type !== 'table' || table.strict !== 1 || table.wr !== 0) return false;
  const info = db.prepare("PRAGMA main.table_xinfo('waveform_spine')").all();
  if (info.length !== columns.length || info.some((col, i) => col.name !== WAVEFORM_COLUMNS[i][0] ||
      col.type !== WAVEFORM_COLUMNS[i][1] || col.pk !== Number(i === 0) || col.notnull !== 1 || col.hidden || col.dflt_value !== null)) return false;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name='waveform_spine'").get()) return false;
  db.exec('CREATE INDEX IF NOT EXISTS waveform_source ON waveform_spine(identity_hash,range_hash,algorithm_version)');
  return true;
}
function timestamp() {
  lastUse = Math.max(Date.now(), lastUse + 1);
  return new Date(lastUse).toISOString();
}
function validWaveform(row) {
  const {identityHash, rangeHash, sampleRate, channels, algorithmVersion, bins, cacheKey} = row;
  return HEX_64.test(identityHash) && HEX_64.test(rangeHash) && algorithmVersion === ALGORITHM_VERSION &&
    Number.isInteger(sampleRate) && sampleRate >= 8000 && sampleRate <= 768000 && Number.isInteger(channels) && channels >= 1 && channels <= 8 &&
    cacheKey === waveformCacheKey(identityHash, rangeHash, sampleRate, channels, algorithmVersion, bins) && validateWaveformPayload(row);
}
function waveformGet({cacheKey = null, identityHash = null, rangeHash = null, sampleRate = null, channels = null}) {
  if (!waveformValid) return null;
  const filter = cacheKey ? 'cache_key=?' : 'identity_hash=? AND range_hash=? AND algorithm_version=?';
  const args = cacheKey ? [cacheKey] : [identityHash, rangeHash, ALGORITHM_VERSION];
  const row = db.prepare(`SELECT cache_key AS cacheKey, identity_hash AS identityHash, range_hash AS rangeHash,
    sample_rate AS sampleRate, channels, algorithm_version AS algorithmVersion, bins, data, sha256 FROM waveform_spine
    WHERE ${filter} AND length(data)=byte_size AND byte_size BETWEEN 12 AND 12288
    AND (? IS NULL OR sample_rate=?) AND (? IS NULL OR channels=?) ORDER BY last_used_at DESC LIMIT 1`)
    .get(...args, sampleRate, sampleRate, channels, channels);
  if (!row) return null;
  row.data = Buffer.from(row.data);
  if (!validWaveform(row)) return null;
  db.prepare('UPDATE waveform_spine SET last_used_at=? WHERE cache_key=?').run(timestamp(), row.cacheKey);
  return row;
}
function waveformPut({row, maxBudgetBytes, cancelled}) {
  if (!waveformValid || !Number.isSafeInteger(maxBudgetBytes ?? DEFAULT_WAVEFORM_BUDGET_BYTES)) return null;
  const budget = Math.min(maxBudgetBytes ?? DEFAULT_WAVEFORM_BUDGET_BYTES, MAX_WAVEFORM_BUDGET_BYTES);
  row.data = Buffer.from(row.data);
  if (!validWaveform(row) || row.data.length > budget || !row.assetId) return null;
  transaction(() => {
    if (cancelled && Atomics.load(cancelled, 0)) throw new Error('Cancelled');
    db.prepare('INSERT OR REPLACE INTO waveform_spine VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(row.cacheKey, row.assetId,
      row.identityHash, row.rangeHash, row.sampleRate, row.channels, row.algorithmVersion, row.bins, row.data,
      row.sha256, row.data.length, timestamp());
    let excess = db.prepare('SELECT sum(length(data)) AS bytes FROM waveform_spine').get().bytes - budget;
    if (excess > 0) {
      const remove = db.prepare('DELETE FROM waveform_spine WHERE cache_key=?');
      const oldest = db.prepare('SELECT cache_key, length(data) AS bytes FROM waveform_spine ORDER BY last_used_at ASC, cache_key ASC LIMIT 128');
      while (excess > 0) for (const victim of oldest.all()) {
        remove.run(victim.cache_key);
        excess -= victim.bytes;
        if (excess <= 0) break;
      }
    }
    if (cancelled && Atomics.load(cancelled, 0)) throw new Error('Cancelled');
  });
  return true;
}
const SEAL_TABLE_SQL = `CREATE TABLE analysis_seal(kind TEXT NOT NULL, request_key TEXT NOT NULL,
  seal_version INTEGER NOT NULL, algorithm TEXT NOT NULL, key_id TEXT NOT NULL,
  request_json TEXT NOT NULL, mac_hex TEXT NOT NULL, sealed_at TEXT NOT NULL,
  PRIMARY KEY(kind, request_key)) STRICT;`;
const EXPECTED_SEAL_COLUMNS = [
  ['kind', 'TEXT', 1, 1],
  ['request_key', 'TEXT', 1, 2],
  ['seal_version', 'INTEGER', 1, 0],
  ['algorithm', 'TEXT', 1, 0],
  ['key_id', 'TEXT', 1, 0],
  ['request_json', 'TEXT', 1, 0],
  ['mac_hex', 'TEXT', 1, 0],
  ['sealed_at', 'TEXT', 1, 0]
];
const HEX_64 = /^[0-9a-f]{64}$/;

let db;
let sealEnabled = false;
let sealTableValid = false;
let confirmedRevision = null;
let keyManager = null;

function validateSealTable() {
  const schema = db.prepare("SELECT type FROM sqlite_schema WHERE name='analysis_seal'").get();
  if (!schema) return 'missing';
  if (schema.type !== 'table') return 'invalid';
  const tableInfo = db.prepare("PRAGMA table_info('analysis_seal')").all();
  if (tableInfo.length !== EXPECTED_SEAL_COLUMNS.length) return 'invalid';
  for (let i = 0; i < EXPECTED_SEAL_COLUMNS.length; i++) {
    const [name, type, notnull, pk] = EXPECTED_SEAL_COLUMNS[i];
    const col = tableInfo[i];
    if (!col || col.name !== name || String(col.type).toUpperCase() !== type || col.notnull !== notnull || col.pk !== pk) {
      return 'invalid';
    }
  }
  const tableList = db.prepare("PRAGMA table_list('analysis_seal')").all();
  const meta = tableList.find(row => row.name === 'analysis_seal');
  if (!meta || meta.strict !== 1) return 'invalid';
  return 'valid';
}

function backfill() {
  const matches = db.prepare(`SELECT r.kind, r.result_json, m.ordinal FROM analysis_result r
    JOIN analysis_member m USING(kind,request_key) WHERE r.request_key=? AND m.track_id=? AND r.kind IN ('track','album') LIMIT 2`);
  const update = db.prepare(`UPDATE quality_track SET analysis_kind=?, analysis_key=?, lufs=?, true_peak=?, dr_score=?, plr=? WHERE track_id=?`);
  for (const {track_id, analysis_key} of db.prepare('SELECT track_id,analysis_key FROM quality_track').all()) {
    const rows = matches.all(analysis_key, track_id);
    let member;
    if (rows.length === 1) {
      const {kind, result_json, ordinal} = rows[0];
      try {
        const row = JSON.parse(result_json);
        member = kind === 'track' ? (ordinal === 0 ? row : null) : row?.tracks?.[ordinal];
      } catch {}
    }
    if (!member || typeof member !== 'object' || Array.isArray(member)) update.run(null, null, null, null, null, null, track_id);
    else update.run(rows[0].kind, analysis_key, finite(member.integratedLufs), finite(member.truePeakDbtp), finite(member.drScore), finite(member.plr), track_id);
  }
}
function transaction(work) {
  db.exec('BEGIN IMMEDIATE');
  try {work(); db.exec('COMMIT');}
  catch (error) {try {db.exec('ROLLBACK');} catch {} throw error;}
}

async function initialize(file, options = {}) {
  sealEnabled = options.sealEnabled !== false;
  sealTableValid = false;
  confirmedRevision = null;
  keyManager = sealEnabled ? createSealKeyManager({dataDir: options.dataDir || path.dirname(file)}) : null;
  const reader = createMediaFileReader();
  await reader.assertDirectory(path.dirname(file));
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {await reader.inspect(file + suffix);} catch (error) {if (error.code !== 'ENOENT') throw error;}
  }
  db = new DatabaseSync(file, {allowExtension: false});
  db.exec('PRAGMA busy_timeout=300; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (![0, 1, 2].includes(version) || db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok' ||
      (!version && db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())) throw new Error('Invalid analysis database');
  if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') throw new Error('WAL unavailable');
  if (version < 2) transaction(() => {
    if (!version) db.exec(`
    CREATE TABLE analysis_result(kind TEXT, request_key TEXT, algorithm_version TEXT, helper_identity TEXT,
      profile_hash TEXT, result_json TEXT, measured_at TEXT, PRIMARY KEY(kind, request_key)) STRICT;
    CREATE TABLE analysis_member(kind TEXT, request_key TEXT, ordinal INTEGER, track_id TEXT, identity_hash TEXT,
      range_hash TEXT, target_rate INTEGER, PRIMARY KEY(kind, request_key, ordinal)) STRICT;
    CREATE TABLE quality_track(track_id TEXT PRIMARY KEY, edition_key TEXT, identity_hash TEXT, cover_width INTEGER,
      cover_height INTEGER, has_cover INTEGER, year INTEGER, lufs REAL, true_peak REAL, analysis_key TEXT, updated_at TEXT,
      analysis_kind TEXT, dr_score REAL, plr REAL) STRICT;`);
    else {
      db.exec(`DROP VIEW IF EXISTS quality_edition; DROP VIEW IF EXISTS quality_track_flags;
        DROP INDEX IF EXISTS track_edition; DROP INDEX IF EXISTS result_by_key; DROP INDEX IF EXISTS member_track;
        ALTER TABLE quality_track ADD COLUMN analysis_kind TEXT;
        ALTER TABLE quality_track ADD COLUMN dr_score REAL;
        ALTER TABLE quality_track ADD COLUMN plr REAL;`);
      backfill();
    }
    db.exec(`CREATE INDEX member_track ON analysis_member(track_id, kind);
    CREATE INDEX track_edition ON quality_track(edition_key);
    CREATE INDEX result_by_key ON analysis_result(request_key);
    CREATE VIEW quality_track_flags AS SELECT track_id, edition_key, NOT has_cover AS missingCover,
      (has_cover AND coalesce(min(cover_width, cover_height) < 500, 0)) AS smallCover,
      (year IS NULL) AS missingYear, EXISTS(SELECT 1 FROM analysis_result r WHERE r.kind=quality_track.analysis_kind
        AND r.request_key=quality_track.analysis_key AND r.algorithm_version='${VERSION}') AS measured FROM quality_track;
    CREATE VIEW quality_edition AS SELECT * FROM (
      SELECT track_id, edition_key, max(missingCover) OVER ed AS missingCover, max(smallCover) OVER ed AS smallCover,
        max(missingYear) OVER ed AS missingYear, max(measured) OVER ed AS measured,
        row_number() OVER (PARTITION BY edition_key ORDER BY measured DESC, track_id) AS rank
      FROM quality_track_flags WINDOW ed AS (PARTITION BY edition_key)
    ) WHERE rank=1;
    PRAGMA user_version=2;`);
  });
  // Optional strict seal table stays at PRAGMA user_version=2; historical
  // analysis_result rows are never backfilled with seals.
  if (sealEnabled) {
    const state = validateSealTable();
    if (state === 'missing') {
      transaction(() => db.exec(SEAL_TABLE_SQL));
      sealTableValid = validateSealTable() === 'valid';
    } else {
      sealTableValid = state === 'valid';
    }
  }
  if (process.env.STILL_WAVEFORM_SPINE !== '0') {
    try {waveformValid = initializeWaveform();} catch {waveformValid = false;}
  }
  // Descriptive text and URLs only come from this process's library, never
  // from persisted JSON. The current projection lives solely in memory.
  db.exec(`CREATE TEMP TABLE current_track(track_id TEXT PRIMARY KEY, position INTEGER, title TEXT, artist TEXT, album TEXT,
    coverUrl TEXT, coverThumbnailUrl TEXT, isDsd INTEGER, range_hash TEXT, disc INTEGER, number INTEGER, playable INTEGER, pre_pending INTEGER) STRICT;`);
}

function project({tracks, removed, replace, revision}) {
  transaction(() => {
    const current = db.prepare('INSERT OR REPLACE INTO current_track VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const quality = db.prepare(`INSERT INTO quality_track(track_id, edition_key, identity_hash, cover_width, cover_height, has_cover, year, updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(track_id) DO UPDATE SET edition_key=excluded.edition_key, identity_hash=excluded.identity_hash,
      cover_width=excluded.cover_width, cover_height=excluded.cover_height, has_cover=excluded.has_cover, year=excluded.year, updated_at=excluded.updated_at`);
    const now = new Date().toISOString();
    if (replace) db.exec('DELETE FROM current_track');
    const drop = db.prepare('DELETE FROM current_track WHERE track_id=?');
    for (const id of removed) drop.run(id);
    for (const t of tracks) {
      current.run(t.id, t.position, t.title, t.artist, t.album, t.coverUrl, t.coverThumbnailUrl, t.isDsd, t.rangeHash, t.disc, t.number, t.playable, Number(Boolean(t.prePending)));
      quality.run(t.id, t.editionKey, t.identityHash, t.coverWidth, t.coverHeight, Number(Boolean(t.coverUrl)), t.year, now);
    }
    if (replace || removed.length) db.exec('DELETE FROM quality_track WHERE track_id NOT IN (SELECT track_id FROM current_track)');
  });
  if (Number.isSafeInteger(revision) && revision >= 0) {
    if (replace || confirmedRevision === null || revision >= confirmedRevision) confirmedRevision = revision;
  } else {
    confirmedRevision = null;
  }
  return {confirmedRevision};
}

const finite = value => Number.isFinite(value) ? value : null;
async function save({kind, key, version, helperIdentity, profileHash, request, value, members, measuredAt}) {
  // A local file grants no authority to replace library membership or clobber
  // a sealed library entry.
  const hasLibraryMember = members.some(member => typeof member.id === 'string' && member.id.trim());
  if (!hasLibraryMember &&
      db.prepare("SELECT 1 FROM analysis_member WHERE kind=? AND request_key=? AND trim(track_id)<>'' LIMIT 1").get(kind, key)) {
    return true;
  }
  const resultJson = canonicalResultJson(value);
  let seal = null;
  if (sealEnabled && sealTableValid && keyManager && version === VERSION && (kind === 'track' || kind === 'album') && request) {
    const keyMaterial = await keyManager.loadOrCreate();
    if (keyMaterial) {
      const requestJson = canonicalRequestJson(kind, key, request);
      if (requestJson !== null) {
        const payload = buildSealPayload({
          sealVersion: SEAL_VERSION,
          keyId: keyMaterial.keyId,
          kind,
          requestKey: key,
          request,
          algorithmVersion: version,
          helperIdentity,
          profileHash,
          members,
          resultJson
        });
        if (payload) {
          seal = {
            sealVersion: SEAL_VERSION,
            algorithm: SEAL_ALGORITHM,
            keyId: keyMaterial.keyId,
            requestJson,
            macHex: computeSealMac(keyMaterial.key, payload),
            sealedAt: measuredAt
          };
        }
      }
    }
  }
  transaction(() => {
    db.prepare('INSERT OR REPLACE INTO analysis_result VALUES(?,?,?,?,?,?,?)').run(kind, key, version, helperIdentity, profileHash, resultJson, measuredAt);
    db.prepare('DELETE FROM analysis_member WHERE kind=? AND request_key=?').run(kind, key);
    const insert = db.prepare('INSERT INTO analysis_member VALUES(?,?,?,?,?,?,?)');
    const update = db.prepare('UPDATE quality_track SET lufs=?,true_peak=?,analysis_kind=?,dr_score=?,plr=?,analysis_key=?,updated_at=? WHERE track_id=?');
    for (const [ordinal, member] of members.entries()) {
      insert.run(kind, key, ordinal, member.id, member.identityHash, member.rangeHash, member.targetRate);
      // A comparison is not a loudness measurement. Never erase an existing
      // LUFS observation or apply the album-wide gain to its individual songs.
      const row = kind === 'track' ? value : kind === 'album' ? value.tracks?.[ordinal] : null;
      if (row && member.id) update.run(finite(row.integratedLufs), finite(row.truePeakDbtp), kind, finite(row.drScore), finite(row.plr), key, measuredAt, member.id);
    }
    if (sealEnabled && sealTableValid) {
      db.prepare('DELETE FROM analysis_seal WHERE kind=? AND request_key=?').run(kind, key);
      if (seal) {
        db.prepare('INSERT INTO analysis_seal VALUES(?,?,?,?,?,?,?,?)').run(
          kind, key, seal.sealVersion, seal.algorithm, seal.keyId, seal.requestJson, seal.macHex, seal.sealedAt
        );
      }
    }
  });
  return true;
}

function membersFor(kind, key) {
  return db.prepare('SELECT track_id AS id, identity_hash AS identityHash, range_hash AS rangeHash FROM analysis_member WHERE kind=? AND request_key=? ORDER BY ordinal LIMIT 101').all(kind, key);
}

function stale(kind, key, id) {
  const members = membersFor(kind, key);
  const current = db.prepare(`SELECT q.track_id, q.identity_hash, c.range_hash, c.playable FROM quality_track q JOIN current_track c USING(track_id)
    WHERE ${kind === 'track' ? 'q.track_id=?' : 'q.edition_key=(SELECT edition_key FROM quality_track WHERE track_id=?)'}
    ORDER BY c.disc, c.number, q.track_id LIMIT 101`).all(id);
  return !members.length || members.length >= 101 || current.length >= 101 || members.length !== current.length || members.some((member, index) => {
    const track = current[index];
    return !track.playable || track.track_id !== member.id || !track.identity_hash || track.identity_hash !== member.identityHash || track.range_hash !== member.rangeHash;
  });
}

function trustedRead({kind, requestKey, trackId, expectedRevision} = {}) {
  if (!sealEnabled || !sealTableValid) return null;
  if (!['track', 'album'].includes(kind) || typeof requestKey !== 'string' || !HEX_64.test(requestKey)) return null;
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return null;
  if (confirmedRevision === null || confirmedRevision !== expectedRevision) return null;
  if (typeof trackId !== 'string' || !trackId.trim()) return null;
  const resultRow = db.prepare(
    'SELECT kind, request_key, algorithm_version, helper_identity, profile_hash, result_json, measured_at FROM analysis_result WHERE kind=? AND request_key=?'
  ).get(kind, requestKey);
  if (!resultRow) return null;
  const sealRow = db.prepare(
    'SELECT kind, request_key, seal_version, algorithm, key_id, request_json, mac_hex, sealed_at FROM analysis_seal WHERE kind=? AND request_key=?'
  ).get(kind, requestKey);
  if (!sealRow) return null;
  const members = db.prepare(
    'SELECT ordinal, track_id, identity_hash, range_hash, target_rate FROM analysis_member WHERE kind=? AND request_key=? ORDER BY ordinal LIMIT 101'
  ).all(kind, requestKey);
  if (!members.length || members.length >= 101) return null;
  const current = db.prepare(`SELECT q.track_id, q.identity_hash, c.range_hash, c.playable FROM quality_track q JOIN current_track c USING(track_id)
    WHERE ${kind === 'track' ? 'q.track_id=?' : 'q.edition_key=(SELECT edition_key FROM quality_track WHERE track_id=?)'}
    ORDER BY c.disc, c.number, q.track_id LIMIT 101`).all(trackId);
  if (!current.length || current.length >= 101) return null;
  return {confirmedRevision, resultRow, sealRow, members, current};
}

function history({kind, id}) {
  const row = db.prepare(`SELECT r.request_key, r.algorithm_version, r.result_json, r.measured_at FROM analysis_result r JOIN analysis_member m USING(kind,request_key)
    WHERE m.track_id=? AND r.kind=? ORDER BY r.measured_at DESC LIMIT 1`).get(id, kind);
  if (!row) return null;
  let result;
  try {result = JSON.parse(row.result_json);} catch {return null;}
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const changed = stale(kind, row.request_key, id);
  const historical = row.algorithm_version !== VERSION || changed;
  const view = snapshot(kind, {...result, algorithmVersion: row.algorithm_version, historical, stale: changed, fromPersistedCache: true});
  return {...view, members: membersFor(kind, row.request_key), measuredAt: /^\d{4}-\d\d-\d\dT[\d:.]+Z$/u.test(row.measured_at) ? row.measured_at : null};
}

function editionMetrics({editionKeys}) {
  if (!Array.isArray(editionKeys) || !editionKeys.length || editionKeys.length > 4) return {tracks: {}, albums: {}};
  const tracksOut = {};
  const albumsOut = {};
  for (const rawKey of editionKeys) {
    if (typeof rawKey !== 'string' || !rawKey) continue;
    const rows = db.prepare(`
      SELECT q.track_id AS trackId, q.lufs, q.true_peak AS truePeak, q.dr_score AS drScore, q.plr,
        q.analysis_kind AS analysisKind, q.analysis_key AS analysisKey,
        r.algorithm_version AS algorithmVersion, r.result_json AS resultJson
      FROM quality_track q
      JOIN current_track c USING(track_id)
      LEFT JOIN analysis_result r ON r.kind = q.analysis_kind AND r.request_key = q.analysis_key
      WHERE q.edition_key = ?
      ORDER BY c.disc, c.number, q.track_id
      LIMIT 2000
    `).all(rawKey);
    for (const row of rows) {
      let clippedSamples = null;
      if (row.resultJson && row.analysisKind === 'track') {
        try {
          const parsed = JSON.parse(row.resultJson);
          if (Number.isSafeInteger(parsed?.clippedSamples) && parsed.clippedSamples >= 0) clippedSamples = parsed.clippedSamples;
        } catch {}
      } else if (row.resultJson && row.analysisKind === 'album') {
        const matches = db.prepare(
          'SELECT ordinal FROM analysis_member WHERE kind=? AND request_key=? AND track_id=?'
        ).all('album', row.analysisKey, row.trackId);
        if (matches.length === 1) {
          try {
            const parsed = JSON.parse(row.resultJson);
            const tClip = parsed?.tracks?.[matches[0].ordinal]?.clippedSamples;
            if (Number.isSafeInteger(tClip) && tClip >= 0) clippedSamples = tClip;
          } catch {}
        }
      }
      const hasRow = Boolean(row.analysisKind && row.analysisKey && row.algorithmVersion);
      const hasAnyScalar = row.lufs !== null || row.truePeak !== null || row.drScore !== null || row.plr !== null;
      const isStale = hasRow ? stale(row.analysisKind, row.analysisKey, row.trackId) : hasAnyScalar;
      const isHistorical = hasRow ? (row.algorithmVersion !== VERSION || isStale) : hasAnyScalar;
      tracksOut[row.trackId] = {
        lufs: hasRow ? row.lufs : null,
        truePeak: hasRow ? row.truePeak : null,
        drScore: hasRow ? row.drScore : null,
        plr: hasRow ? row.plr : null,
        clippedSamples: hasRow ? clippedSamples : null,
        algorithmVersion: hasRow ? row.algorithmVersion : null,
        stale: isStale,
        historical: isHistorical
      };
    }
    // Discover whole-album candidates independently from analysis_member + analysis_result
    // so subsequent individual track scans never erase a still-valid whole-album LUFS.
    const editionTotal = db.prepare(
      'SELECT count(*) AS n FROM quality_track q JOIN current_track c USING(track_id) WHERE q.edition_key = ?'
    ).get(rawKey)?.n ?? 0;
    const firstTrackId = rows[0]?.trackId || null;
    let albumInfo = null;
    if (firstTrackId && editionTotal > 0 && editionTotal < 101) {
      const candidates = db.prepare(`
        SELECT r.request_key AS requestKey, r.algorithm_version AS algorithmVersion, r.result_json AS resultJson
        FROM analysis_member m
        JOIN analysis_result r ON r.kind = m.kind AND r.request_key = m.request_key
        WHERE m.kind = 'album' AND m.track_id = ?
        ORDER BY r.measured_at DESC
        LIMIT 16
      `).all(firstTrackId);
      for (const cand of candidates) {
        const isStale = stale('album', cand.requestKey, firstTrackId);
        const memberCount = db.prepare(
          'SELECT count(*) AS n FROM analysis_member WHERE kind=? AND request_key=?'
        ).get('album', cand.requestKey)?.n ?? 0;
        let parsed = null;
        try { parsed = JSON.parse(cand.resultJson); } catch {}
        const integratedLufs = typeof parsed?.integratedLufs === 'number' && Number.isFinite(parsed.integratedLufs) ? parsed.integratedLufs : null;
        const complete = Boolean(memberCount === editionTotal && !isStale && cand.algorithmVersion === VERSION && integratedLufs !== null);
        const info = {
          complete,
          stale: isStale,
          historical: cand.algorithmVersion !== VERSION || isStale,
          integratedLufs
        };
        if (complete) { albumInfo = info; break; }
        if (!albumInfo) albumInfo = info;
      }
    }
    albumsOut[rawKey] = albumInfo;
  }
  return {tracks: tracksOut, albums: albumsOut};
}

function stop(error) {
  try {db?.close();} catch {}
  if (error) parentPort.postMessage({error: error.code || 'ERR_ANALYSIS_STORE'});
  parentPort.close();
}

let queue = Promise.resolve();
let stopping = false;

async function handleMessage({id, op, value}) {
  if (stopping) return;
  try {
    let result;
    switch (op) {
      case 'close': stopping = true; return stop();
      case 'quality': result = queryQuality(db, value, stale); break;
      case 'editionMetrics': result = editionMetrics(value); break;
      case 'history': result = history(value); break;
      case 'project': result = project(value); break;
      case 'save': result = await save(value); break;
      case 'trustedRead': result = trustedRead(value); break;
      case 'waveformGet': result = waveformGet(value); break;
      case 'waveformPut': result = waveformPut(value); break;
      default: return parentPort.postMessage({id, error: 'ERR_ANALYSIS_WORKER_OP', fatal: false});
    }
    parentPort.postMessage({id, result, waveformValid});
  } catch (error) {
    if (op === 'trustedRead' || op === 'waveformGet' || op === 'waveformPut') {
      parentPort.postMessage({id, result: null, waveformValid});
      return;
    }
    stop(error);
  }
}

initialize(workerData.file, {dataDir: workerData.dataDir, sealEnabled: workerData.sealEnabled !== false}).then(() => {
  parentPort.on('message', message => {
    queue = queue.then(() => handleMessage(message));
  });
}, stop);
