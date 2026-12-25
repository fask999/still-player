'use strict';

const defaults = {scope: 'editions', filter: 'all', sort: 'default', cursor: 0, limit: 50};
const filters = {all: '1', issues: '(missingCover OR smallCover OR missingYear)', 'missing-cover': 'missingCover',
  'small-cover': 'smallCover', 'missing-year': 'missingYear', measured: 'measured'};
const orders = {default: 'position', album: 'album COLLATE NOCASE, position', lufs: 'lufs ASC NULLS LAST, position',
  truePeak: 'truePeak DESC NULLS LAST, position'};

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
  return {items: [], total: 0, nextCursor: null, summary: {missingCover: 0, smallCover: 0, missingYear: 0, measured: 0}};
}

// The worker owns both the SQLite connection and the private, current library
// projection. No filename, artwork lookup, decoder or network access here.
function queryQuality(db, params, isStale) {
  const {scope, filter, sort, cursor, limit} = qualityInput(params);
  const editions = scope === 'editions';
  const view = editions ? 'quality_edition' : 'quality_track_flags';
  const summary = db.prepare(`SELECT coalesce(sum(missingCover),0) missingCover, coalesce(sum(smallCover),0) smallCover,
    coalesce(sum(missingYear),0) missingYear, coalesce(sum(measured),0) measured, count(*) FILTER (WHERE ${filters[filter]}) total FROM ${view}`).get();
  const {total} = summary;
  delete summary.total;
  const rows = db.prepare(`SELECT q.track_id AS trackId, q.edition_key AS editionKey, c.position, q.lufs, q.true_peak AS truePeak, q.dr_score AS drScore, q.plr, r.algorithm_version AS algorithmVersion,
    q.cover_width AS coverWidth, q.cover_height AS coverHeight, q.year, q.analysis_key, r.kind, r.measured_at AS measuredAt,
    c.title, c.album, c.artist, c.coverUrl, c.coverThumbnailUrl, c.isDsd, flags.missingCover, flags.smallCover, flags.missingYear
    FROM ${view} flags JOIN quality_track q ON q.track_id = flags.track_id JOIN current_track c USING(track_id)
    LEFT JOIN analysis_result r ON r.kind = q.analysis_kind AND r.request_key = q.analysis_key
    WHERE ${filters[filter]} ORDER BY ${orders[sort]} LIMIT ? OFFSET ?`).all(limit, cursor);
  const items = rows.map(({kind, analysis_key, missingCover, smallCover, missingYear, ...row}) => {
    const issues = [];
    if (missingCover) issues.push('missing-cover');
    if (smallCover) issues.push('small-cover');
    if (missingYear) issues.push('missing-year');
    delete row.position;
    return {...row, isDsd: Boolean(row.isDsd), issues, sampleTrackId: row.trackId,
      fromPersistedCache: Boolean(kind), stale: Boolean(kind && (row.algorithmVersion !== 'still-pcm-analysis-v2' || isStale(kind, analysis_key, row.trackId)))};
  });
  return {items, total, nextCursor: cursor + items.length < total ? cursor + items.length : null, summary};
}

module.exports = {qualityInput, emptyQuality, queryQuality};
