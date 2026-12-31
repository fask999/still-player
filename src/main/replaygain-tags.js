'use strict';

const MIN_GAIN_DB = -30;
const MAX_GAIN_DB = 30;
const MAX_PEAK = 4.0;
const MAX_NATIVE_TAGS = 2048;

function parseGainDb(raw) {
  if (raw == null) return null;
  let value = raw;
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (Number.isFinite(value.dB)) value = value.dB;
    else if (typeof value.text === 'string') value = value.text;
    else return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= MIN_GAIN_DB && value <= MAX_GAIN_DB ? value : null;
  }
  if (typeof value !== 'string' || value.length > 64) return null;
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*(?:db)?\s*$/iu.exec(value);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= MIN_GAIN_DB && parsed <= MAX_GAIN_DB ? parsed : null;
}

function parsePeak(raw) {
  if (raw == null) return null;
  let value = raw;
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (Number.isFinite(value.ratio)) value = value.ratio;
    else if (typeof value.text === 'string') value = value.text;
    else return null;
  }
  const parsed = typeof value === 'number' ? value : (typeof value === 'string' && value.length <= 64 ? Number(value.trim()) : NaN);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_PEAK ? parsed : null;
}

function parseR128GainDb(raw) {
  if (raw == null) return null;
  const str = typeof raw === 'number' ? String(raw) : (typeof raw === 'string' && raw.length <= 32 ? raw.trim() : '');
  if (!/^[+-]?\d+$/u.test(str)) return null;
  const q78 = Number(str);
  if (!Number.isSafeInteger(q78) || q78 < -32768 || q78 > 32767) return null;
  const db = q78 / 256;
  return Number.isFinite(db) && db >= MIN_GAIN_DB && db <= MAX_GAIN_DB ? Math.round(db * 1000) / 1000 : null;
}

function normalizeTagKey(id) {
  if (typeof id !== 'string') return '';
  return id.trim().replace(/^TXXX:/iu, '').replace(/^----:com\.apple\.iTunes:/iu, '').toUpperCase();
}

// Pure read-only ReplayGain / R128 metadata extractor.
// Never writes tags and never feeds playback gain or peakGuard.
function extractReplayGainTags(metadata) {
  if (!metadata || typeof metadata !== 'object') return null;
  const common = metadata.common && typeof metadata.common === 'object' ? metadata.common : {};
  let trackGainDb = parseGainDb(common.replaygain_track_gain);
  let trackPeak = parsePeak(common.replaygain_track_peak);
  let albumGainDb = parseGainDb(common.replaygain_album_gain);
  let albumPeak = parsePeak(common.replaygain_album_peak);
  let r128TrackGainDb = null;
  let r128AlbumGainDb = null;
  let hasRgSource = trackGainDb !== null || trackPeak !== null || albumGainDb !== null || albumPeak !== null;
  let hasR128Source = false;

  if (metadata.native && typeof metadata.native === 'object') {
    let seen = 0;
    for (const tags of Object.values(metadata.native)) {
      if (!Array.isArray(tags)) continue;
      for (const tag of tags) {
        if (++seen > MAX_NATIVE_TAGS) break;
        if (!tag || typeof tag !== 'object') continue;
        const key = normalizeTagKey(tag.id);
        if (!key) continue;
        if (key === 'REPLAYGAIN_TRACK_GAIN' && trackGainDb === null) {
          const v = parseGainDb(tag.value);
          if (v !== null) { trackGainDb = v; hasRgSource = true; }
        } else if (key === 'REPLAYGAIN_TRACK_PEAK' && trackPeak === null) {
          const v = parsePeak(tag.value);
          if (v !== null) { trackPeak = v; hasRgSource = true; }
        } else if (key === 'REPLAYGAIN_ALBUM_GAIN' && albumGainDb === null) {
          const v = parseGainDb(tag.value);
          if (v !== null) { albumGainDb = v; hasRgSource = true; }
        } else if (key === 'REPLAYGAIN_ALBUM_PEAK' && albumPeak === null) {
          const v = parsePeak(tag.value);
          if (v !== null) { albumPeak = v; hasRgSource = true; }
        } else if (key === 'R128_TRACK_GAIN' && r128TrackGainDb === null) {
          const v = parseR128GainDb(tag.value);
          if (v !== null) { r128TrackGainDb = v; hasR128Source = true; }
        } else if (key === 'R128_ALBUM_GAIN' && r128AlbumGainDb === null) {
          const v = parseR128GainDb(tag.value);
          if (v !== null) { r128AlbumGainDb = v; hasR128Source = true; }
        }
      }
      if (seen > MAX_NATIVE_TAGS) break;
    }
  }

  if (!hasRgSource && !hasR128Source) return null;
  const source = hasRgSource && hasR128Source ? 'mixed' : (hasR128Source ? 'r128-tag' : 'replaygain-tag');
  return Object.freeze({
    source,
    scope: 'track',
    readOnlyReference: true,
    trackGainDb,
    trackPeak,
    albumGainDb,
    albumPeak,
    r128TrackGainDb,
    r128AlbumGainDb
  });
}

// For CUE subsongs, ONLY album-level tags from the verified physical backing FILE
// may be inherited as read-only references; track-level tags are strictly dropped.
function filterAlbumOnlyReplayGain(rg) {
  if (!rg || typeof rg !== 'object') return null;
  const albumGainDb = parseGainDb(rg.albumGainDb);
  const albumPeak = parsePeak(rg.albumPeak);
  const r128AlbumGainDb = typeof rg.r128AlbumGainDb === 'number' && Number.isFinite(rg.r128AlbumGainDb) &&
    rg.r128AlbumGainDb >= MIN_GAIN_DB && rg.r128AlbumGainDb <= MAX_GAIN_DB ? rg.r128AlbumGainDb : null;
  const hasRg = albumGainDb !== null || albumPeak !== null;
  const hasR128 = r128AlbumGainDb !== null;
  if (!hasRg && !hasR128) return null;
  const source = hasRg && hasR128 ? 'mixed' : (hasR128 ? 'r128-tag' : 'replaygain-tag');
  return Object.freeze({
    source,
    scope: 'backing-file-album',
    readOnlyReference: true,
    trackGainDb: null,
    trackPeak: null,
    albumGainDb,
    albumPeak,
    r128TrackGainDb: null,
    r128AlbumGainDb
  });
}

function sanitizeStoredReplayGain(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const scope = raw.scope === 'backing-file-album' ? 'backing-file-album' : 'track';
  const trackGainDb = scope === 'backing-file-album' ? null : parseGainDb(raw.trackGainDb);
  const trackPeak = scope === 'backing-file-album' ? null : parsePeak(raw.trackPeak);
  const albumGainDb = parseGainDb(raw.albumGainDb);
  const albumPeak = parsePeak(raw.albumPeak);
  const validDb = v => typeof v === 'number' && Number.isFinite(v) && v >= MIN_GAIN_DB && v <= MAX_GAIN_DB ? v : null;
  const r128TrackGainDb = scope === 'backing-file-album' ? null : validDb(raw.r128TrackGainDb);
  const r128AlbumGainDb = validDb(raw.r128AlbumGainDb);
  const hasRg = trackGainDb !== null || trackPeak !== null || albumGainDb !== null || albumPeak !== null;
  const hasR128 = r128TrackGainDb !== null || r128AlbumGainDb !== null;
  if (!hasRg && !hasR128) return null;
  const source = hasRg && hasR128 ? 'mixed' : (hasR128 ? 'r128-tag' : 'replaygain-tag');
  return Object.freeze({
    source,
    scope,
    readOnlyReference: true,
    trackGainDb,
    trackPeak,
    albumGainDb,
    albumPeak,
    r128TrackGainDb,
    r128AlbumGainDb
  });
}

module.exports = {
  MIN_GAIN_DB,
  MAX_GAIN_DB,
  MAX_PEAK,
  parseGainDb,
  parsePeak,
  parseR128GainDb,
  extractReplayGainTags,
  filterAlbumOnlyReplayGain,
  sanitizeStoredReplayGain
};
