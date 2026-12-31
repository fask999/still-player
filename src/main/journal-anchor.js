'use strict';

const ANCHOR_SOURCE_KINDS = new Set(['playhead', 'lyric', 'pcm-event']);
const ALLOWED_PREROLL_MS = new Set([0, 2000, 5000]);
const MAX_POSITION_NS = 86400 * 7 * 1_000_000_000;
const HEX64 = /^[a-f0-9]{64}$/u;
const MARK_REF_RE = /^mark1_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function failBadInput(message = '手帐时间锚点参数无效。') {
  return Object.assign(new Error(message), {code: 'ERR_STILL_BAD_INPUT'});
}

function ownObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failBadInput();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw failBadInput();
  return value;
}

function checkFields(value, required, optional = []) {
  const obj = ownObject(value);
  const allowed = new Set([...required, ...optional]);
  for (const key of Reflect.ownKeys(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (typeof key !== 'string' || !allowed.has(key) || !desc || !Object.hasOwn(desc, 'value')) throw failBadInput();
  }
  for (const key of required) if (!Object.hasOwn(obj, key)) throw failBadInput();
  return obj;
}

function validTrackId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function isMarkRef(value) {
  return typeof value === 'string' && MARK_REF_RE.test(value);
}

function validateMarkPayload(payload) {
  const raw = ownObject(payload);
  const kind = raw.kind;
  if (!ANCHOR_SOURCE_KINDS.has(kind)) throw failBadInput();
  if (kind === 'playhead') {
    checkFields(raw, ['kind', 'trackId', 'generation', 'playbackOccurrence']);
  } else if (kind === 'lyric') {
    checkFields(raw, ['kind', 'trackId', 'generation', 'playbackOccurrence', 'lineIndex'], ['lyricsRevision']);
  } else {
    checkFields(raw, ['kind', 'trackId', 'generation', 'playbackOccurrence', 'eventIndex'], ['positionMs', 'measurementRef']);
  }
  if (!validTrackId(raw.trackId)) throw failBadInput();
  if (!Number.isSafeInteger(raw.generation) || raw.generation < 0) throw failBadInput();
  if (typeof raw.playbackOccurrence !== 'string' || !HEX64.test(raw.playbackOccurrence)) throw failBadInput();
  const out = {
    kind,
    trackId: raw.trackId.trim(),
    generation: raw.generation,
    playbackOccurrence: raw.playbackOccurrence
  };
  if (kind === 'lyric') {
    if (!Number.isSafeInteger(raw.lineIndex) || raw.lineIndex < 0 || raw.lineIndex > 50000) throw failBadInput();
    out.lineIndex = raw.lineIndex;
    if (raw.lyricsRevision !== undefined) {
      if (!Number.isSafeInteger(raw.lyricsRevision) || raw.lyricsRevision < 0) throw failBadInput();
      out.lyricsRevision = raw.lyricsRevision;
    }
  } else if (kind === 'pcm-event') {
    if (!Number.isSafeInteger(raw.eventIndex) || raw.eventIndex < 0 || raw.eventIndex > 127) throw failBadInput();
    out.eventIndex = raw.eventIndex;
    if (raw.positionMs !== undefined) {
      if (typeof raw.positionMs !== 'number' || !Number.isFinite(raw.positionMs) || raw.positionMs < 0 || raw.positionMs > 86400 * 7 * 1000) {
        throw failBadInput();
      }
      out.positionMs = Math.round(raw.positionMs);
    }
    if (raw.measurementRef !== undefined) {
      if (typeof raw.measurementRef !== 'string' || !raw.measurementRef.trim() || raw.measurementRef.length > 128) {
        throw failBadInput();
      }
      out.measurementRef = raw.measurementRef.trim();
    }
  }
  return Object.freeze(out);
}

function validateReplayPayload(payload) {
  const raw = checkFields(
    payload,
    ['entryId', 'expectedRevision', 'mode', 'preRollMs', 'generation', 'playbackOccurrence']
  );
  if (typeof raw.entryId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/u.test(raw.entryId)) throw failBadInput();
  if (!Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 1) throw failBadInput();
  if (raw.mode !== 'current-track') throw failBadInput();
  if (!ALLOWED_PREROLL_MS.has(raw.preRollMs)) throw failBadInput();
  if (!Number.isSafeInteger(raw.generation) || raw.generation < 0) throw failBadInput();
  if (typeof raw.playbackOccurrence !== 'string' || !HEX64.test(raw.playbackOccurrence)) throw failBadInput();
  return Object.freeze({
    entryId: raw.entryId,
    expectedRevision: raw.expectedRevision,
    mode: raw.mode,
    preRollMs: raw.preRollMs,
    generation: raw.generation,
    playbackOccurrence: raw.playbackOccurrence
  });
}

function computeReplayTargetSec(anchor, preRollMs = 0) {
  const posNs = Number.isSafeInteger(anchor?.positionNs) && anchor.positionNs >= 0 ? anchor.positionNs : 0;
  const roll = ALLOWED_PREROLL_MS.has(preRollMs) ? preRollMs : 0;
  const targetMs = Math.max(0, Math.round(posNs / 1_000_000) - roll);
  return Math.round(targetMs) / 1000;
}

function sanitizePublicAnchor(row) {
  if (!row || typeof row !== 'object') return null;
  if (!ANCHOR_SOURCE_KINDS.has(row.sourceKind)) return null;
  let positionMs;
  if (Number.isSafeInteger(row.positionNs) && row.positionNs >= 0 && row.positionNs <= MAX_POSITION_NS) {
    positionMs = Math.round(row.positionNs / 1_000_000);
  } else if (Number.isSafeInteger(row.positionMs) && row.positionMs >= 0 && row.positionMs <= Math.floor(MAX_POSITION_NS / 1_000_000)) {
    positionMs = row.positionMs;
  } else if (typeof row.positionSec === 'number' && Number.isFinite(row.positionSec) && row.positionSec >= 0 && row.positionSec <= 86400 * 7) {
    positionMs = Math.round(row.positionSec * 1000);
  } else {
    return null;
  }
  return Object.freeze({
    sourceKind: row.sourceKind,
    positionMs,
    positionSec: Math.round(positionMs) / 1000,
    sampleRate: Number.isSafeInteger(row.sampleRate) && row.sampleRate > 0 ? row.sampleRate : null,
    sourceFrame: Number.isSafeInteger(row.sourceFrame) && row.sourceFrame >= 0 ? row.sourceFrame : null,
    createdAt: Number.isSafeInteger(row.createdAt) && row.createdAt >= 0 ? row.createdAt : null
  });
}

module.exports = {
  ANCHOR_SOURCE_KINDS,
  ALLOWED_PREROLL_MS,
  MAX_POSITION_NS,
  isMarkRef,
  validateMarkPayload,
  validateReplayPayload,
  computeReplayTargetSec,
  sanitizePublicAnchor
};
