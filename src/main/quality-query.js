'use strict';

const DR_METRIC_ID = 'still-dr-3s-p95-p10-v1';
const defaults = {scope: 'editions', filter: 'all', sort: 'default', cursor: 0, limit: 50};
const filters = {
  all: '1',
  issues: '(flags.missingCover OR flags.smallCover OR flags.missingYear)',
  'missing-cover': 'flags.missingCover',
  'small-cover': 'flags.smallCover',
  'missing-year': 'flags.missingYear',
  measured: 'flags.measured',
  'clipping-risk': '(extra.clippingRisk = 1)',
  'pre-emphasis': '(extra.prePending = 1)'
};
const orders = {
  default: 'c.position',
  album: 'c.album COLLATE NOCASE, c.position',
  lufs: 'q.lufs ASC NULLS LAST, c.position',
  truePeak: 'q.true_peak DESC NULLS LAST, c.position',
  dr: 'q.dr_score DESC NULLS LAST, c.position'
};

function qualityInput(value = {}) {
  const fail = () => {throw new TypeError('成色筛查参数无效。');};
  if (!value || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) fail();
  const params = {...defaults};
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(defaults, key) || !Object.hasOwn(field, 'value') || typeof field.value !== typeof defaults[key]) fail();
    params[key] = field.value;
  }
  const {scope, filter, sort, cursor, limit} = params;
  if (!['editions', 'tracks'].includes(scope) || !Object.hasOwn(filters, filter) || !Object.hasOwn(orders, sort) ||
      !Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail();
  return params;
}

function emptyQuality() {
  return {items: [], total: 0, nextCursor: null, metricId: DR_METRIC_ID,
    summary: {missingCover: 0, smallCover: 0, missingYear: 0, measured: 0, clippingRisk: 0, preEmphasisPending: 0}};
}

// The worker owns both the SQLite connection and the private, current library
// projection. No filename, artwork lookup, decoder or network access here.
function queryQuality(db, params, isStale) {
  const {scope, filter, sort, cursor, limit} = qualityInput(params);
  const editions = scope === 'editions';
  const view = editions ? 'quality_edition' : 'quality_track_flags';
  const hasMembersTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='analysis_member'").get()
  );
  // For analysis_kind='album', read the specific track's clippedSamples via unique
  // analysis_member.ordinal so album totals never contaminate clean sibling tracks.
  // Always guard json_extract with json_valid + numeric typeof so one malformed row
  // never crashes the analysis SQLite worker.
  const safeTrackClip = `CASE WHEN json_valid(ar.result_json) AND typeof(json_extract(ar.result_json, '$.clippedSamples')) IN ('integer', 'real') THEN json_extract(ar.result_json, '$.clippedSamples') ELSE 0 END`;
  const memberClipExpr = hasMembersTable
    ? `CASE
        WHEN qt.analysis_kind = 'track' THEN ${safeTrackClip}
        WHEN qt.analysis_kind = 'album' AND json_valid(ar.result_json) AND (
          SELECT count(*) FROM analysis_member am
          WHERE am.kind = qt.analysis_kind AND am.request_key = qt.analysis_key AND am.track_id = qt.track_id
        ) = 1 THEN CASE WHEN typeof(json_extract(ar.result_json, '$.tracks[' || (
          SELECT am.ordinal FROM analysis_member am
          WHERE am.kind = qt.analysis_kind AND am.request_key = qt.analysis_key AND am.track_id = qt.track_id
          LIMIT 1
        ) || '].clippedSamples')) IN ('integer', 'real') THEN json_extract(ar.result_json, '$.tracks[' || (
          SELECT am.ordinal FROM analysis_member am
          WHERE am.kind = qt.analysis_kind AND am.request_key = qt.analysis_key AND am.track_id = qt.track_id
          LIMIT 1
        ) || '].clippedSamples') ELSE 0 END
        ELSE 0
      END`
    : `CASE
        WHEN qt.analysis_kind = 'track' THEN ${safeTrackClip}
        ELSE 0
      END`;
  const trackClipExpr = `(CASE WHEN (qt.true_peak IS NOT NULL AND qt.true_peak > 0)
    OR (ar.result_json IS NOT NULL AND (${memberClipExpr}) > 0)
    THEN 1 ELSE 0 END)`;
  const validAlbumCte = editions && hasMembersTable
    ? `valid_albums AS (
        SELECT qt.edition_key,
          ar.request_key,
          ar.measured_at,
          json_extract(ar.result_json, '$.integratedLufs') AS integrated_lufs
        FROM analysis_result ar
        JOIN analysis_member am ON am.kind = 'album' AND am.request_key = ar.request_key
        JOIN quality_track qt ON qt.track_id = am.track_id
        JOIN current_track ct ON ct.track_id = am.track_id
        WHERE ar.kind = 'album'
          AND ar.algorithm_version = 'still-pcm-analysis-v2'
          AND json_valid(ar.result_json)
          AND typeof(json_extract(ar.result_json, '$.integratedLufs')) IN ('integer', 'real')
        GROUP BY qt.edition_key, ar.request_key
        HAVING count(*) < 101
          AND count(DISTINCT am.track_id) = count(*)
          AND count(*) = (SELECT count(*) FROM analysis_member am2 WHERE am2.kind = 'album' AND am2.request_key = ar.request_key)
          AND count(*) = (SELECT count(*) FROM quality_track qt2 JOIN current_track ct2 USING(track_id) WHERE qt2.edition_key = qt.edition_key)
          AND sum(CASE WHEN ct.playable = 1 AND qt.identity_hash IS NOT NULL AND qt.identity_hash <> '' AND qt.identity_hash = am.identity_hash AND ct.range_hash = am.range_hash THEN 1 ELSE 0 END) = count(*)
      ), `
    : '';
  const memberFreshExpr = hasMembersTable
    ? `(ar.algorithm_version = 'still-pcm-analysis-v2'
        AND (
          (qt.analysis_kind = 'track' AND EXISTS (
            SELECT 1 FROM analysis_member am_f
            WHERE am_f.kind = 'track' AND am_f.request_key = qt.analysis_key AND am_f.track_id = qt.track_id
              AND ct.playable = 1 AND qt.identity_hash IS NOT NULL AND qt.identity_hash <> ''
              AND qt.identity_hash = am_f.identity_hash AND ct.range_hash = am_f.range_hash
          ))
          OR (qt.analysis_kind = 'album' AND EXISTS (
            SELECT 1 FROM valid_albums va_f
            WHERE va_f.edition_key = qt.edition_key AND va_f.request_key = qt.analysis_key
          ))
        ))`
    : `(ar.algorithm_version = 'still-pcm-analysis-v2')`;
  const albumLufsExpr = hasMembersTable
    ? `(SELECT va.integrated_lufs FROM valid_albums va WHERE va.edition_key = qt.edition_key ORDER BY va.measured_at DESC LIMIT 1)`
    : `max(CASE WHEN qt.analysis_kind = 'album' AND ar.algorithm_version = 'still-pcm-analysis-v2'
        AND json_valid(ar.result_json) AND typeof(json_extract(ar.result_json, '$.integratedLufs')) IN ('integer', 'real')
        THEN json_extract(ar.result_json, '$.integratedLufs') ELSE NULL END)`;
  const albumKeyExpr = hasMembersTable
    ? `(SELECT va.request_key FROM valid_albums va WHERE va.edition_key = qt.edition_key ORDER BY va.measured_at DESC LIMIT 1)`
    : `NULL`;
  const extraCte = editions
    ? `WITH ${validAlbumCte}extra_flags AS (
        SELECT qt.edition_key AS join_key,
          max(CASE WHEN ${memberFreshExpr} THEN ${trackClipExpr} ELSE 0 END) AS clippingRisk,
          max(coalesce(ct.pre_pending, 0)) AS prePending,
          count(*) AS trackCount,
          sum(CASE WHEN ${memberFreshExpr} THEN 1 ELSE 0 END) AS measuredCount,
          sum(CASE WHEN (qt.analysis_key IS NOT NULL OR qt.lufs IS NOT NULL OR qt.true_peak IS NOT NULL OR qt.dr_score IS NOT NULL) AND NOT ${memberFreshExpr} THEN 1 ELSE 0 END) AS staleSiblingCount,
          max(CASE WHEN ${memberFreshExpr} THEN qt.true_peak ELSE NULL END) AS maxTruePeak,
          min(CASE WHEN ${memberFreshExpr} THEN qt.dr_score ELSE NULL END) AS minDrScore,
          ${albumLufsExpr} AS albumLufs,
          ${albumKeyExpr} AS albumKey
        FROM quality_track qt
        JOIN current_track ct ON ct.track_id = qt.track_id
        LEFT JOIN analysis_result ar ON ar.kind = qt.analysis_kind AND ar.request_key = qt.analysis_key
        GROUP BY qt.edition_key
      )`
    : `WITH extra_flags AS (
        SELECT qt.track_id AS join_key,
          ${trackClipExpr} AS clippingRisk,
          coalesce(ct.pre_pending, 0) AS prePending,
          1 AS trackCount,
          CASE WHEN ar.algorithm_version = 'still-pcm-analysis-v2' THEN 1 ELSE 0 END AS measuredCount,
          0 AS staleSiblingCount,
          qt.true_peak AS maxTruePeak,
          qt.dr_score AS minDrScore,
          qt.lufs AS albumLufs,
          NULL AS albumKey
        FROM quality_track qt
        JOIN current_track ct ON ct.track_id = qt.track_id
        LEFT JOIN analysis_result ar ON ar.kind = qt.analysis_kind AND ar.request_key = qt.analysis_key
      )`;
  const extraJoin = editions
    ? 'JOIN extra_flags extra ON extra.join_key = q.edition_key'
    : 'JOIN extra_flags extra ON extra.join_key = q.track_id';
  const editionOrderMap = {
    default: 'c.position',
    album: 'c.album COLLATE NOCASE, c.position',
    lufs: 'coalesce(extra.albumLufs, CASE WHEN extra.trackCount = 1 AND extra.measuredCount = 1 THEN q.lufs END) ASC NULLS LAST, c.position',
    truePeak: 'extra.maxTruePeak DESC NULLS LAST, c.position',
    dr: 'extra.minDrScore DESC NULLS LAST, c.position'
  };
  const orderSql = editions ? editionOrderMap[sort] : orders[sort];

  const summary = db.prepare(`${extraCte}
    SELECT coalesce(sum(flags.missingCover),0) missingCover, coalesce(sum(flags.smallCover),0) smallCover,
    coalesce(sum(flags.missingYear),0) missingYear, coalesce(sum(flags.measured),0) measured,
    coalesce(sum(extra.clippingRisk),0) clippingRisk,
    coalesce(sum(extra.prePending),0) preEmphasisPending,
    count(*) FILTER (WHERE ${filters[filter]}) total
    FROM ${view} flags JOIN quality_track q ON q.track_id = flags.track_id JOIN current_track c USING(track_id)
    ${extraJoin}`).get();
  const {total} = summary;
  delete summary.total;
  const rows = db.prepare(`${extraCte}
    SELECT q.track_id AS trackId, q.edition_key AS editionKey, c.position,
    ${editions
      ? 'coalesce(extra.albumLufs, CASE WHEN extra.trackCount = 1 AND extra.measuredCount = 1 THEN q.lufs END) AS lufs, extra.maxTruePeak AS truePeak, extra.minDrScore AS drScore'
      : 'q.lufs, q.true_peak AS truePeak, q.dr_score AS drScore'},
    q.lufs AS trackLufs, q.plr, r.algorithm_version AS algorithmVersion,
    q.cover_width AS coverWidth, q.cover_height AS coverHeight, q.year, q.analysis_key, r.kind, r.measured_at AS measuredAt,
    c.title, c.album, c.artist, c.coverUrl, c.coverThumbnailUrl, c.isDsd,
    extra.clippingRisk AS clippingRisk, extra.prePending AS prePending,
    extra.trackCount AS trackCount, extra.measuredCount AS measuredCount,
    extra.staleSiblingCount AS staleSiblingCount,
    extra.albumKey AS albumKey,
    flags.missingCover, flags.smallCover, flags.missingYear
    FROM ${view} flags JOIN quality_track q ON q.track_id = flags.track_id JOIN current_track c USING(track_id)
    ${extraJoin}
    LEFT JOIN analysis_result r ON r.kind = q.analysis_kind AND r.request_key = q.analysis_key
    WHERE ${filters[filter]} ORDER BY ${orderSql} LIMIT ? OFFSET ?`).all(limit, cursor);
  const items = rows.map(({kind, analysis_key, albumKey, trackLufs, staleSiblingCount, missingCover, smallCover, missingYear, clippingRisk, prePending, ...row}) => {
    const issues = [];
    if (missingCover) issues.push('missing-cover');
    if (smallCover) issues.push('small-cover');
    if (missingYear) issues.push('missing-year');
    if (clippingRisk) issues.push('clipping-risk');
    if (prePending) issues.push('pre-emphasis');
    delete row.position;
    let lufs = row.lufs;
    let plr = row.plr;
    const trackStale = Boolean(kind && (row.algorithmVersion !== 'still-pcm-analysis-v2' || isStale(kind, analysis_key, row.trackId)));
    let effectiveStale = trackStale;
    if (editions) {
      if (albumKey) {
        // Double-check exact member order freshness via isStale('album', ...).
        if (isStale('album', albumKey, row.trackId)) {
          lufs = row.trackCount === 1 && kind === 'track' && !trackStale ? trackLufs : null;
          effectiveStale = true;
        } else {
          effectiveStale = Boolean(staleSiblingCount > 0);
        }
      } else {
        if (!kind && (trackLufs !== null || row.measuredCount === 0)) {
          effectiveStale = Boolean(staleSiblingCount > 0);
        } else {
          effectiveStale = Boolean(trackStale || staleSiblingCount > 0);
        }
      }
      plr = lufs !== null && Number.isFinite(lufs) && row.truePeak !== null && Number.isFinite(row.truePeak)
        ? Math.round((row.truePeak - lufs) * 1000) / 1000
        : null;
    }
    return {...row, lufs, plr, isDsd: Boolean(row.isDsd), issues, sampleTrackId: row.trackId,
      fromPersistedCache: Boolean(kind || albumKey || (editions && row.measuredCount > 0)), stale: effectiveStale};
  });
  return {items, total, nextCursor: cursor + items.length < total ? cursor + items.length : null, metricId: DR_METRIC_ID, summary};
}

module.exports = {DR_METRIC_ID, qualityInput, emptyQuality, queryQuality};
