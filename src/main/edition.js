'use strict';

const path = require('node:path');
const {createHash} = require('node:crypto');
const {overrideMembers} = require('./edition-overrides');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const clean = value => typeof value === 'string' ? value.normalize('NFC').replace(/\s+/gu, ' ').trim() : '';
const normalize = value => clean(value).toLowerCase();
const canonical = value => process.platform === 'win32' ? value.toLowerCase() : value;
const nativeNames = new Map([
  ['musicbrainzalbumid', 'musicbrainzReleaseId'], ['musicbrainzreleaseid', 'musicbrainzReleaseId'],
  ['label', 'recordLabel'], ['recordlabel', 'recordLabel'], ['tpub', 'recordLabel'], ['publisher', 'recordLabel'],
  ['catalognumber', 'catalogNumber'], ['catalogno', 'catalogNumber'], ['catalogid', 'catalogNumber'],
  ['releasecountry', 'releaseCountry'], ['musicbrainzalbumreleasecountry', 'releaseCountry']
]);

function releaseTags({common = {}, native = {}}) {
  const result = {musicbrainzReleaseId: '', recordLabel: '', catalogNumber: '', releaseCountry: ''};
  function take(field, values) {
    if (!field || result[field]) return;
    for (const item of Array.isArray(values) ? values : [values]) {
      const value = clean(item);
      if (!value || value.length > 512 || /\p{Cc}/u.test(value)) continue;
      if (field === 'musicbrainzReleaseId' && !uuid.test(value)) continue;
      result[field] = field === 'musicbrainzReleaseId' ? value.toLowerCase() : value;
      break;
    }
  }
  for (const field of ['musicbrainz_albumid', 'musicbrainz_releaseid', 'musicbrainzReleaseId']) take('musicbrainzReleaseId', common[field]);
  take('recordLabel', common.label || common.recordLabel);
  take('catalogNumber', common.catalognumber || common.catalogNumber);
  take('releaseCountry', common.releasecountry || common.releaseCountry);
  for (const tags of Object.values(native || {})) {
    if (!Array.isArray(tags)) continue;
    for (const tag of tags) {
      const id = normalize(tag?.id).replace(/^(?:txxx:|----:com\.apple\.itunes:|wm\/|track:)/u, '').replace(/[ _/-]/gu, '');
      take(nativeNames.get(id), tag?.value);
    }
  }
  return result;
}

function display(members) {
  const result = {label: '', country: '', catalogNumber: ''};
  for (const [key, field] of [['label', 'recordLabel'], ['country', 'releaseCountry'], ['catalogNumber', 'catalogNumber']]) {
    for (const track of members) {
      const value = clean(track[field]);
      if (!value) continue;
      if (result[key] && normalize(result[key]) !== normalize(value)) return null;
      if (!result[key] || value < result[key]) result[key] = value;
    }
  }
  return Object.values(result).some(Boolean) ? result : null;
}

function group(map, key, create) {
  if (!map.has(key)) map.set(key, create());
  return map.get(key);
}

// A disc tag alone on every file in an independent edition is not enough to
// collapse sibling folders. Require distinct, non-overlapping disc numbers.
function editionAssignments(tracks, overrides = []) {
  const manual = overrideMembers(overrides);
  const siblings = new Map(), buckets = new Map(), assignments = new Map();
  for (const track of tracks) {
    const album = normalize(track.album), artist = normalize(track.albumArtist) || normalize(track.artist);
    const cue = (typeof track._cuePath === 'string' && track._cuePath) || (track._embeddedCueWitness || /\.cue$/iu.test(track.path) ? track.path : '');
    const dir = canonical(path.dirname(cue || track.path)), parent = path.dirname(dir);
    const family = group(siblings, JSON.stringify([album, artist, parent]), () => new Map());
    const folder = group(family, dir, () => ({dir, parent, album, artist, discs: new Set(), sources: new Map()}));
    if (Number.isInteger(track.discNumber) && track.discNumber > 0) folder.discs.add(track.discNumber);
    group(folder.sources, canonical(cue), () => []).push(track);
  }
  for (const family of siblings.values()) {
    const counts = new Map();
    for (const {discs} of family.values()) for (const number of discs) counts.set(number, (counts.get(number) || 0) + 1);
    const unique = [...family.values()].filter(({discs}) => discs.size === 1 && counts.get([...discs][0]) === 1);
    const tagged = new Set(unique.length > 1 ? unique : []);
    for (const folder of family.values()) {
      const {album, artist, dir, parent, sources} = folder;
      const fold = tagged.has(folder) || /^(?:cd|disc)\s*0*[1-9]\d*$/iu.test(path.basename(dir));
      for (const [cue, members] of sources) {
        const source = cue && fold && sources.size - Number(sources.has('')) === 1 ? 'disc-cue' : cue;
        const base = [fold ? parent : dir, source];
        const bucket = group(buckets, JSON.stringify([album, artist, base]), () => ({album, artist, base, tracks: []}));
        for (const member of members) bucket.tracks.push(member);
      }
    }
  }
  for (const {album, artist, base, tracks: candidates} of buckets.values()) {
    let type = 'directory', groups = new Map([['', candidates]]);
    for (const [name, marker] of [
      ['release', t => uuid.test(t.musicbrainzReleaseId) ? normalize(t.musicbrainzReleaseId) : ''],
      ['catalog', t => normalize(t.catalogNumber)],
      ['label-country', t => normalize(t.recordLabel) && normalize(t.releaseCountry) ? JSON.stringify([normalize(t.recordLabel), normalize(t.releaseCountry)]) : '']
    ]) {
      const marked = new Map();
      for (const track of candidates) group(marked, marker(track), () => []).push(track);
      if (marked.size - Number(marked.has('')) > 1) {type = name; groups = marked; break;}
    }
    for (const [mark, members] of groups) {
      const evidence = JSON.stringify([album, artist, type, [...base, mark]]);
      const editionKey = `ed1_${createHash('sha256').update(evidence).digest('hex')}`;
      const editionDisplay = display(members), editionAmbiguous = type !== 'directory' && !mark;
      for (const member of members) {
        const override = manual.get(member.assetId);
        assignments.set(member.id, {autoEditionKey: editionKey, editionKey: override?.editionId || editionKey, editionDisplay,
          editionShortLabel: override?.shortLabel ?? null, editionOrphan: Boolean(override && (!member.valid || !member.supported)),
          editionAmbiguous: !override && editionAmbiguous});
      }
    }
  }
  return assignments;
}

const movementTags = [['work', ['WORK']], ['movementName', ['MOVEMENT', 'MOVEMENTNAME']],
  ['movementNumber', ['MOVEMENTNUMBER']], ['movementTotal', ['MOVEMENTTOTAL', 'MOVEMENTCOUNT']], ['workComposer', ['COMPOSER']]];
const mp4Work = new Map([['©wrk', 'work'], ['©mvn', 'movementName'], ['©mvi', 'movementNumber'],
  ['©mvc', 'movementTotal'], ['©wrt', 'workComposer']]);
const id3Work = new Map([['MVNM', 'movementName'], ['MVIN', 'movementNumber'], ['TCOM', 'workComposer'],
  ...movementTags.flatMap(([field, ids]) => ids.map(id => [`TXXX:${id}`, field]))]);
const commentWork = new Map(movementTags.flatMap(([field, ids]) => ids.map(id => [id, field])));

function workValue(field, value) {
  if (field === 'movementNumber' || field === 'movementTotal') {
    if (typeof value === 'string' && /^[1-9]\d*$/u.test(value.trim())) value = Number(value);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  return clean(typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ') : '').slice(0, 512) || null;
}

function workTags(native, stored) {
  const result = Object.fromEntries(movementTags.map(([field]) => [field, null]));
  const observations = new Map();
  function take(field, value) {
    if (field) group(observations, field, () => new Set()).add(workValue(field, value));
  }
  if (stored) for (const field of Object.keys(result)) take(field, stored[field]);
  for (const [format, tags] of Object.entries(native || {})) {
    const mapping = /^(?:vorbis|apev2|cue)$/iu.test(format) ? commentWork :
      /^ID3v2\.[234]$/iu.test(format) ? id3Work : /^(?:iTunes|MP4)$/iu.test(format) ? mp4Work : null;
    if (!mapping || !Array.isArray(tags)) continue;
    for (const {id, value} of tags) {
      if (typeof id !== 'string') continue;
      const key = mapping === mp4Work ? id : id.toUpperCase().replace(/[ _-]/gu, '');
      if (key === 'MVIN' && typeof value === 'string' && /^\d+\/\d+$/u.test(value)) {
        const [number, total] = value.split('/');
        take('movementNumber', number);
        take('movementTotal', total);
      } else take(mapping.get(key), value);
    }
  }
  if (observations.get('work')?.size !== 1 || ![...observations.get('work')][0]) return result;
  for (const [field, values] of observations) if (values.size === 1) [result[field]] = values;
  if (result.movementTotal && result.movementNumber > result.movementTotal) {
    result.movementNumber = null;
    result.movementTotal = null;
  }
  return result;
}

module.exports = {releaseTags, editionAssignments, workTags};
