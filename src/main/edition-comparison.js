'use strict';

const {DR_METRIC_ID} = require('./quality-query');
const {compareAuthoritativeTrackOrder} = require('./listening-unit');
const {classifyMeasurementValidity} = require('./measurement-validity');

const MAX_COMPARISON_MEMBERS = 100;
const EDITION_COMPARISON_VERSION = 'still-edition-comparison-v1';

function validEditionKey(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function validateEditionComparisonInput(value) {
  const fail = () => { throw new TypeError('发行版本对照参数无效。'); };
  if (!value || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) fail();
  const allowed = new Set(['scope', 'leftEditionKey', 'rightEditionKey', 'cursor', 'limit', 'libraryRevision']);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !allowed.has(key) || !desc || !Object.hasOwn(desc, 'value')) fail();
  }
  if (value.scope !== 'edition-comparison') fail();
  if (!validEditionKey(value.leftEditionKey) || !validEditionKey(value.rightEditionKey)) fail();
  const leftEditionKey = value.leftEditionKey.trim();
  const rightEditionKey = value.rightEditionKey.trim();
  if (leftEditionKey === rightEditionKey) throw new TypeError('请选择两个不同的发行版本进行对照。');
  const cursor = value.cursor === undefined ? 0 : value.cursor;
  const limit = value.limit === undefined ? MAX_COMPARISON_MEMBERS : value.limit;
  if (!Number.isSafeInteger(cursor) || cursor < 0) fail();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_COMPARISON_MEMBERS) fail();
  const libraryRevision = value.libraryRevision === undefined ? null : value.libraryRevision;
  if (libraryRevision !== null && (!Number.isSafeInteger(libraryRevision) || libraryRevision < 0)) fail();
  return {scope: 'edition-comparison', leftEditionKey, rightEditionKey, cursor, limit, libraryRevision};
}

function pairKeyForTrack(track) {
  const disc = Number.isInteger(track?.discNumber) && track.discNumber > 0 ? track.discNumber : 1;
  const num = Number.isInteger(track?.trackNumber) && track.trackNumber > 0
    ? track.trackNumber
    : (Number.isInteger(track?.subsong) && track.subsong > 0 ? track.subsong : null);
  if (num === null) return null;
  return `${disc}:${num}`;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function deltaIfBothCurrent(leftRow, rightRow, field) {
  if (!leftRow?.measuredCurrent || !rightRow?.measuredCurrent) return null;
  const a = finiteOrNull(leftRow[field]);
  const b = finiteOrNull(rightRow[field]);
  if (a === null || b === null) return null;
  return Math.round((b - a) * 1000) / 1000;
}

function projectMember(track, metrics, {storageUnavailable = false} = {}) {
  const validity = classifyMeasurementValidity(metrics, {storageUnavailable});
  const hasMetrics = Boolean(metrics && typeof metrics === 'object');
  const stale = Boolean(hasMetrics && metrics.stale === true);
  const measuredCurrent = validity.state === 'current';
  const measuredHistorical = validity.state === 'historical';
  const historical = measuredHistorical;
  const truePeak = finiteOrNull(metrics?.truePeak);
  const clippedSamples = Number.isSafeInteger(metrics?.clippedSamples) && metrics.clippedSamples >= 0 ? metrics.clippedSamples : null;
  const clippingRisk = Boolean((truePeak !== null && truePeak > 0) || (clippedSamples !== null && clippedSamples > 0));
  const preStatus = track?.preEmphasis?.status ?? null;
  const rg = track?.replayGain && typeof track.replayGain === 'object' ? {
    source: track.replayGain.source ?? null,
    scope: track.replayGain.scope ?? 'track',
    trackGainDb: finiteOrNull(track.replayGain.trackGainDb),
    albumGainDb: finiteOrNull(track.replayGain.albumGainDb),
    r128AlbumGainDb: finiteOrNull(track.replayGain.r128AlbumGainDb),
    readOnlyReference: true
  } : null;

  return Object.freeze({
    trackId: track.id,
    title: typeof track.title === 'string' ? track.title : '',
    discNumber: Number.isInteger(track.discNumber) && track.discNumber > 0 ? track.discNumber : 1,
    trackNumber: Number.isInteger(track.trackNumber) && track.trackNumber > 0 ? track.trackNumber : (Number.isInteger(track.subsong) && track.subsong > 0 ? track.subsong : null),
    duration: finiteOrNull(track.duration),
    sampleRate: Number.isInteger(track.sampleRate) && track.sampleRate > 0 ? track.sampleRate : null,
    bitsPerSample: Number.isInteger(track.bitsPerSample) && track.bitsPerSample > 0 ? track.bitsPerSample : null,
    channels: Number.isInteger(track.channels) && track.channels > 0 ? track.channels : null,
    codec: typeof track.codec === 'string' ? track.codec : null,
    measuredCurrent,
    measuredHistorical,
    validityState: validity.state,
    validityReason: validity.reason,
    stale,
    historical,
    lufs: finiteOrNull(metrics?.lufs),
    truePeak,
    drScore: finiteOrNull(metrics?.drScore),
    plr: finiteOrNull(metrics?.plr),
    clippedSamples,
    clippingRisk,
    preEmphasisStatus: preStatus,
    preEmphasisOverride: track?.preEmphasis?.override ?? null,
    replayGain: rg
  });
}

function summarizeEdition(editionKey, rawTracks, albumMeasurement, metricsMap, {storageUnavailable = false} = {}) {
  const ordered = (Array.isArray(rawTracks) ? rawTracks : []).slice().sort(compareAuthoritativeTrackOrder);
  const truncated = ordered.length > MAX_COMPARISON_MEMBERS;
  const members = ordered.map(track => projectMember(track, metricsMap.get(track.id) || null, {storageUnavailable}));

  let measuredCurrentCount = 0;
  let measuredHistoricalCount = 0;
  let unmeasuredCount = 0;
  let unavailableCount = 0;
  let clippingRiskCount = 0;
  let truePeakCoverage = 0;
  let clippingCoverage = 0;
  let drCoverage = 0;
  let preEmphasisCount = 0;
  let maxTruePeakDbtp = null;
  let minDrScore = null;
  let maxDrScore = null;
  const sampleRates = new Set();
  const channelCounts = new Set();

  for (const m of members) {
    if (m.validityState === 'current') measuredCurrentCount += 1;
    else if (m.validityState === 'historical') measuredHistoricalCount += 1;
    else if (m.validityState === 'unavailable') unavailableCount += 1;
    else unmeasuredCount += 1;
    if (m.preEmphasisStatus && m.preEmphasisStatus !== 'none') preEmphasisCount += 1;
    // v1.7 validity isolation: main summary peak, clipping risk, and DR range
    // ONLY aggregate current valid measurements — never historical/stale rows.
    if (m.measuredCurrent) {
      if (m.truePeak !== null) {
        truePeakCoverage += 1;
        maxTruePeakDbtp = maxTruePeakDbtp === null ? m.truePeak : Math.max(maxTruePeakDbtp, m.truePeak);
      }
      if (m.truePeak !== null || m.clippedSamples !== null) {
        clippingCoverage += 1;
        if (m.clippingRisk) clippingRiskCount += 1;
      }
      if (m.drScore !== null) {
        drCoverage += 1;
        minDrScore = minDrScore === null ? m.drScore : Math.min(minDrScore, m.drScore);
        maxDrScore = maxDrScore === null ? m.drScore : Math.max(maxDrScore, m.drScore);
      }
    }
    if (m.sampleRate !== null) sampleRates.add(m.sampleRate);
    if (m.channels !== null) channelCounts.add(m.channels);
  }

  // Whole-album integrated LUFS is ONLY reported from a verified, fresh, complete
  // analysis_kind='album' measurement — never as an arithmetic average of tracks.
  const completeAlbumMeasurement = Boolean(
    !storageUnavailable &&
    !truncated &&
    members.length > 0 &&
    albumMeasurement &&
    albumMeasurement.complete === true &&
    albumMeasurement.stale === false &&
    albumMeasurement.historical === false &&
    finiteOrNull(albumMeasurement.integratedLufs) !== null
  );
  const albumIntegratedLufs = completeAlbumMeasurement ? finiteOrNull(albumMeasurement.integratedLufs) : null;
  const first = ordered[0] || null;
  const coverageComplete = !storageUnavailable && ordered.length <= 2000;
  return {
    summary: Object.freeze({
      editionKey,
      album: typeof first?.album === 'string' ? first.album : '',
      artist: typeof first?.albumArtist === 'string' && first.albumArtist ? first.albumArtist : (typeof first?.artist === 'string' ? first.artist : ''),
      editionShortLabel: typeof first?.editionShortLabel === 'string' ? first.editionShortLabel : '',
      year: Number.isInteger(first?.year) && first.year > 0 ? first.year : null,
      totalTracks: ordered.length,
      displayedTracks: Math.min(members.length, MAX_COMPARISON_MEMBERS),
      truncated,
      coverageComplete,
      measuredCurrentCount,
      measuredHistoricalCount,
      unmeasuredCount,
      unavailableCount,
      coverage: Object.freeze({
        total: ordered.length,
        current: measuredCurrentCount,
        historical: measuredHistoricalCount,
        missing: unmeasuredCount,
        unavailable: unavailableCount
      }),
      truePeakCoverage,
      clippingCoverage,
      drCoverage,
      clippingRiskCount,
      preEmphasisCount,
      completeAlbumMeasurement,
      albumIntegratedLufs,
      maxTruePeakDbtp,
      minDrScore,
      maxDrScore,
      sampleRates: Object.freeze([...sampleRates].sort((a, b) => a - b)),
      channelCounts: Object.freeze([...channelCounts].sort((a, b) => a - b))
    }),
    members
  };
}

function buildEditionComparison({
  leftEditionKey,
  rightEditionKey,
  leftTracks = [],
  rightTracks = [],
  leftAlbumMeasurement = null,
  rightAlbumMeasurement = null,
  trackMetricsById = new Map(),
  cursor = 0,
  limit = MAX_COMPARISON_MEMBERS,
  storageStatus = 'ready',
  unavailableReason = null,
  evidenceState = 'current',
  retryRequired = false,
  libraryRevision = null
} = {}) {
  const storageUnavailable = storageStatus === 'unavailable' || storageStatus === 'read-only';
  const metricsMap = trackMetricsById instanceof Map
    ? trackMetricsById
    : new Map(Object.entries(trackMetricsById || {}));
  const left = summarizeEdition(leftEditionKey, leftTracks, leftAlbumMeasurement, metricsMap, {storageUnavailable});
  const right = summarizeEdition(rightEditionKey, rightTracks, rightAlbumMeasurement, metricsMap, {storageUnavailable});

  const leftCounts = new Map();
  for (const m of left.members) {
    const k = pairKeyForTrack(m);
    if (k) leftCounts.set(k, (leftCounts.get(k) || 0) + 1);
  }
  const rightCounts = new Map();
  for (const m of right.members) {
    const k = pairKeyForTrack(m);
    if (k) rightCounts.set(k, (rightCounts.get(k) || 0) + 1);
  }

  const rightUniqueByKey = new Map();
  for (const m of right.members) {
    const k = pairKeyForTrack(m);
    if (k && rightCounts.get(k) === 1) rightUniqueByKey.set(k, m);
  }

  const rows = [];
  const consumedRight = new Set();
  let matchedCount = 0;
  let ambiguousCount = 0;
  let leftOnlyCount = 0;
  let rightOnlyCount = 0;

  for (const lm of left.members) {
    const k = pairKeyForTrack(lm);
    if (!k || leftCounts.get(k) > 1 || (rightCounts.get(k) || 0) > 1) {
      ambiguousCount += 1;
      rows.push(Object.freeze({
        pairKey: k,
        matchStatus: 'ambiguous',
        left: lm,
        right: null,
        deltas: null
      }));
      continue;
    }
    const rm = rightUniqueByKey.get(k) || null;
    if (rm) {
      consumedRight.add(rm.trackId);
      matchedCount += 1;
      const durationDiffSec = lm.duration !== null && rm.duration !== null
        ? Math.round((rm.duration - lm.duration) * 100) / 100
        : null;
      rows.push(Object.freeze({
        pairKey: k,
        matchStatus: 'matched',
        durationWarning: durationDiffSec !== null && Math.abs(durationDiffSec) > 5,
        durationDiffSec,
        left: lm,
        right: rm,
        deltas: Object.freeze({
          lufs: deltaIfBothCurrent(lm, rm, 'lufs'),
          truePeak: deltaIfBothCurrent(lm, rm, 'truePeak'),
          drScore: deltaIfBothCurrent(lm, rm, 'drScore'),
          plr: deltaIfBothCurrent(lm, rm, 'plr')
        })
      }));
    } else {
      leftOnlyCount += 1;
      rows.push(Object.freeze({
        pairKey: k,
        matchStatus: 'left-only',
        left: lm,
        right: null,
        deltas: null
      }));
    }
  }

  for (const rm of right.members) {
    if (consumedRight.has(rm.trackId)) continue;
    const k = pairKeyForTrack(rm);
    if (!k || rightCounts.get(k) > 1 || (leftCounts.get(k) || 0) > 1) {
      ambiguousCount += 1;
      rows.push(Object.freeze({
        pairKey: k,
        matchStatus: 'ambiguous',
        left: null,
        right: rm,
        deltas: null
      }));
    } else {
      rightOnlyCount += 1;
      rows.push(Object.freeze({
        pairKey: k,
        matchStatus: 'right-only',
        left: null,
        right: rm,
        deltas: null
      }));
    }
  }

  const comparabilityNotes = [
    `动态跨度采用本应用自定义指标 (${DR_METRIC_ID})，非标准 TT DR meter。`,
    '仅呈现已落库客观测量与标签参考，不推断任一发行版本音质优劣；专辑响度仅在存在完整整碟测量时显示，绝不做逐轨算术平均。'
  ];
  if (JSON.stringify(left.summary.sampleRates) !== JSON.stringify(right.summary.sampleRates)) {
    comparabilityNotes.push('两个发行版本采样率存在差异，逐轨对照仅供参考，精确 PCM 对比须同采样率。');
  }
  if (JSON.stringify(left.summary.channelCounts) !== JSON.stringify(right.summary.channelCounts)) {
    comparabilityNotes.push('两个发行版本声道数存在差异，不可直接做同声道 PCM 差值比较。');
  }
  if (ambiguousCount > 0) {
    comparabilityNotes.push(`存在 ${ambiguousCount} 项碟号/曲号重复或缺失曲目，已标为待手工核对，未按数组下标强行配对。`);
  }

  const pageStart = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  const pageLimit = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, MAX_COMPARISON_MEMBERS) : MAX_COMPARISON_MEMBERS;
  const displayedRows = rows.slice(pageStart, pageStart + pageLimit);
  const nextCursor = pageStart + displayedRows.length < rows.length ? pageStart + displayedRows.length : null;
  const rowsTruncated = rows.length > displayedRows.length;
  if (rowsTruncated) {
    comparabilityNotes.push(`配对明细共 ${rows.length} 行，当前展示 ${pageStart + 1}–${pageStart + displayedRows.length} 行；未测覆盖统计与批量补测仍覆盖完整版本曲目。`);
  }
  if (storageUnavailable) {
    comparabilityNotes.push('测量数据库当前不可用，无法读取已有测量结果；原文件已保留，未将其统计为“未测量”。');
  }

  const albumLufsDelta = left.summary.albumIntegratedLufs !== null && right.summary.albumIntegratedLufs !== null
    ? Math.round((right.summary.albumIntegratedLufs - left.summary.albumIntegratedLufs) * 1000) / 1000
    : null;

  return Object.freeze({
    version: EDITION_COMPARISON_VERSION,
    scope: 'edition-comparison',
    readOnly: true,
    storageStatus,
    unavailableReason: storageUnavailable ? unavailableReason : null,
    evidenceState: evidenceState === 'stale' ? 'stale' : 'current',
    retryRequired: Boolean(retryRequired),
    libraryRevision,
    coverageComplete: left.summary.coverageComplete && right.summary.coverageComplete,
    metricId: DR_METRIC_ID,
    left: left.summary,
    right: right.summary,
    albumLufsDelta,
    pairing: Object.freeze({
      matchedCount,
      ambiguousCount,
      leftOnlyCount,
      rightOnlyCount,
      totalRows: rows.length,
      displayedRows: displayedRows.length,
      cursor: pageStart,
      limit: pageLimit,
      nextCursor,
      truncated: rowsTruncated
    }),
    rows: Object.freeze(displayedRows),
    comparabilityNotes: Object.freeze(comparabilityNotes)
  });
}

module.exports = {
  MAX_COMPARISON_MEMBERS,
  EDITION_COMPARISON_VERSION,
  validateEditionComparisonInput,
  buildEditionComparison
};
