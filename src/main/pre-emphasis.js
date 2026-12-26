'use strict';

const {createHash} = require('node:crypto');
const {badInput, failure, fields, isAssetId, isRevision} = require('./edition-overrides');
const {rangeKey} = require('./library-relocate');

const enabled = () => process.env.STILL_PRE_METADATA !== '0';
const conflict = () => failure('ERR_PRE_CONFLICT', '无法核验当前曲目，请刷新曲库后重新确认。');
const booleanOrNull = value => typeof value === 'boolean' ? value : null;
const modes = new Set(['apply', 'already-deemphasized']);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

function extractPreEmphasisTag(native) {
  const seen = new Set();
  for (const [format, tags] of Object.entries(native || {})) {
    const id3 = /^ID3v2\.[34]$/iu.test(format);
    if (!Array.isArray(tags) || (!id3 && !/^(vorbis|APEv2)$/iu.test(format))) continue;
    for (const tag of tags) {
      if (typeof tag?.id !== 'string' || (id3 && !/^TXXX:/iu.test(tag.id))) continue;
      const key = id3 ? tag.id.slice(5) : tag.id;
      if (!/^(PRE[_-]?)?EMPHASIS$/iu.test(key)) continue;
      for (const raw of Array.isArray(tag.value) ? tag.value : [tag.value]) {
        if (!['string', 'number', 'boolean'].includes(typeof raw)) continue;
        const text = String(raw).trim();
        if (/^(1|true|yes|50\/15(us)?)$/iu.test(text)) seen.add(true);
        if (/^(0|false|no|none)$/iu.test(text)) seen.add(false);
      }
    }
  }
  return seen.size === 1 ? [...seen][0] : null;
}

function evidence(input = {}) {
  return {cueFlags: booleanOrNull(input.cueFlags), flacCuesheet: booleanOrNull(input.flacCuesheet), tag: booleanOrNull(input.tag),
    boundaryAmbiguous: input.boundaryAmbiguous === true, nonStandardCd: input.nonStandardCd === true,
    ...(input.unverified === true ? {unverified: true} : {})};
}

function evaluatePreEmphasis(input) {
  const {cueFlags, flacCuesheet, tag, boundaryAmbiguous, nonStandardCd} = evidence(input);
  const positive = cueFlags || flacCuesheet;
  const disagreement = cueFlags !== null && flacCuesheet !== null && cueFlags !== flacCuesheet;
  const status = disagreement || boundaryAmbiguous || (positive && tag === false) ? 'conflict' :
    positive ? 'detected' : tag ? 'tag-hint' : 'none';
  return {status, sources: {cueFlags, flacCuesheet, tag}, override: null, overrideStale: false, boundaryAmbiguous, nonStandardCd};
}

function trackEvidence(row) {
  const source = evidence(row._preEvidence);
  if (row._cuePath) source.tag = null;
  if ((row.sampleRate && row.sampleRate !== 44100) || /DSD/iu.test(row.codec) || /\.(dsf|dff)$/iu.test(row.path)) source.nonStandardCd = true;
  return evaluatePreEmphasis(source);
}

function binding(row) {
  // A temporarily offline source can retain its proof, but an invalidated
  // selection cannot be authenticated by the previous file's digest.
  if (row.supported === false || row._cueValidationError) return null;
  const proof = row._contentProof, range = rangeKey(row);
  if (!range || !row._sourceIdentity || !digest(proof?.sha256) || proof.witness !== row._sourceIdentity) return null;
  return {assetId: row.assetId, contentDigest: proof.sha256, rangeHash: createHash('sha256')
    .update(JSON.stringify([range, row.subsong, row._cueTrackNumber])).digest('hex')};
}

function pendingEvidence(row) {
  // Earlier disabled scans marked external FLAC rows v3 without persisting
  // a distinct flag. Their missing evidence is not a verified negative.
  return row._preEvidence?.unverified === true ||
    (row._metadataVersion === 3 && Boolean(row._cuePath) && /\.flac$/iu.test(row._physicalPath));
}

function projectPreEmphasis(row, saved) {
  const result = trackEvidence(row);
  result.overrideStale = row._preStale === true;
  if (saved) {
    const current = binding(row);
    const bound = current && saved.assetId === current.assetId && saved.contentDigest === current.contentDigest &&
      saved.rangeHash === current.rangeHash;
    // Keep an authenticated choice dormant until all evidence was checked.
    // Never defer a proven asset/range change or invalidated selection.
    const pending = pendingEvidence(row);
    result.overrideStale = !bound || (!pending && saved.evidenceStatus !== result.status);
    if (!pending && !result.overrideStale) result.override = saved.mode;
  }
  return result;
}

function confirm(row, mode) {
  const key = binding(row);
  if (!key || pendingEvidence(row) || !modes.has(mode)) throw conflict();
  return {...key, mode, confirmedAt: Date.now(), evidenceStatus: trackEvidence(row).status};
}

function restoreOverrides(items) {
  const saved = new Map();
  if (!Array.isArray(items)) return saved;
  for (const item of items) {
    if (!isAssetId(item?.assetId) || !modes.has(item.mode) || !digest(item.contentDigest) || !digest(item.rangeHash) ||
        !isRevision(item.confirmedAt) || !['detected', 'tag-hint', 'conflict', 'none'].includes(item.evidenceStatus)) continue;
    const {assetId, mode, contentDigest, rangeHash, confirmedAt, evidenceStatus} = item;
    saved.set(assetId, {assetId, mode, contentDigest, rangeHash, confirmedAt, evidenceStatus});
  }
  return saved;
}

function dataFields(value, names) {
  fields(value, names);
  if (Reflect.ownKeys(value).length !== names.length || names.some(name => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, name), 'value'))) throw badInput();
  return value;
}

function validateInput(input) {
  const {items, expectedRevision} = dataFields(input, ['items', 'expectedRevision']);
  if (!isRevision(expectedRevision) || !Array.isArray(items) || !items.length || items.length > 100 ||
      Reflect.ownKeys(items).length !== items.length + 1) throw badInput();
  const seen = new Set(), selections = [];
  for (let index = 0; index < items.length; index++) {
    const item = Object.getOwnPropertyDescriptor(items, index)?.value;
    const {assetId, mode} = dataFields(item, ['assetId', 'mode']);
    if (!isAssetId(assetId) || seen.has(assetId) || (!modes.has(mode) && mode !== 'unset')) throw badInput();
    seen.add(assetId);
    selections.push({assetId, mode});
  }
  return {expectedRevision, items: selections};
}

module.exports = {enabled, conflict, extractPreEmphasisTag, evidence, evaluatePreEmphasis, projectPreEmphasis, confirm, restoreOverrides, validateInput};
