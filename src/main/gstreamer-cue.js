'use strict';

const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const {createCueReader, cueTracks, decodeCue, localMediaPath, parseCue, CUE_LIMITS} = require('./cue-import');
const {readFlacCuesheet} = require('./flac-cuesheet');
const {createMediaFileReader, isWithin, normalized} = require('./media-file-safety');
const {workTags} = require('./edition');

const CUE_REVALIDATION = 'STILL_CUE_PLAYBACK_REVALIDATION_REQUIRED';
const ALLOCATION_LIMIT = 16 * 1024 * 1024;
const NS_PER_SECOND = 1e9;
const NS_PER_SECOND_BIG = 1_000_000_000n;
const HALF_SECOND_NS_BIG = 500_000_000n;

function roundedFrameFromNs(ns, sampleRate) {
  return Number((BigInt(ns) * BigInt(sampleRate) + HALF_SECOND_NS_BIG) / NS_PER_SECOND_BIG);
}

function deriveCueSampleRange({startFrame, stopFrame = null, startNs, stopNs = -1, sampleRate, totalFrames = null} = {}) {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) return null;
  if (!Number.isSafeInteger(startFrame) || startFrame < 0) return null;
  const srBig = BigInt(sampleRate);
  const startBig = BigInt(startFrame);
  if ((startBig * srBig) % 75n !== 0n) return null;
  const startSampleBig = (startBig * srBig) / 75n;
  let stopSampleBig;
  if (stopFrame !== null && stopFrame !== undefined) {
    if (!Number.isSafeInteger(stopFrame) || stopFrame <= startFrame) return null;
    const stopBig = BigInt(stopFrame);
    if ((stopBig * srBig) % 75n !== 0n) return null;
    stopSampleBig = (stopBig * srBig) / 75n;
    if (Number.isSafeInteger(totalFrames) && totalFrames > 0 && stopSampleBig > BigInt(totalFrames)) {
      return null;
    }
  } else {
    if (!Number.isSafeInteger(totalFrames) || totalFrames <= 0) return null;
    stopSampleBig = BigInt(totalFrames);
  }
  if (stopSampleBig <= startSampleBig) return null;
  const startSample = Number(startSampleBig);
  const stopSample = Number(stopSampleBig);
  if (!Number.isSafeInteger(startSample) || !Number.isSafeInteger(stopSample)) return null;
  if (Number.isSafeInteger(startNs) && startNs >= 0 && roundedFrameFromNs(startNs, sampleRate) !== startSample) {
    return null;
  }
  if (Number.isSafeInteger(stopNs) && stopNs >= 0 && roundedFrameFromNs(stopNs, sampleRate) !== stopSample) {
    return null;
  }
  return Object.freeze({startSample, stopSample, sampleRate});
}

function cueFailure(reason, cause) {
  return Object.assign(new Error('无法核验 CUE 分轨信息，请刷新或重新导入所选曲目。', {cause}), {code: CUE_REVALIDATION, reason});
}

function withinExact(root, file) {
  return isWithin(root, file);
}

function validateCueAuthorization(prepared, authorizationRoot) {
  const {path: cue, references, authorizationRoot: root} = prepared.request;
  if (!withinExact(root, cue) || references.some(file => !withinExact(root, file) ||
    (!authorizationRoot && normalized(path.dirname(file)) !== normalized(path.dirname(cue))))) throw cueFailure('authorization-mismatch');
}

function matchCueTrack(prepared, record) {
  const sheet = prepared.request.path;
  const cueIdentity = record.path === sheet;
  const matchesPath = track => track && (cueIdentity || track.path === record.path);
  const candidates = prepared.tracks.filter(matchesPath);
  const sameSnapshot = record._cueVerified === true && record._cueContentHash === prepared.request.contentHash;
  if (sameSnapshot && Number.isSafeInteger(record._cueOrder)) {
    // foobar's discovery order was the CUE playlist order. Keep arbitrary
    // verified legacy subsong identifiers bound to that same sheet revision.
    const ordered = prepared.tracks[record._cueOrder];
    return matchesPath(ordered) && (record._cueTrackNumber === undefined || record._cueTrackNumber === ordered.number) ? ordered : null;
  }
  if (record._cueVerified === true || record._cueContentHash) {
    // Subsong IDs discovered by another backend can be opaque. On a changed
    // sheet, only a saved CUE track number can reestablish that association.
    const trackNumber = record._cueTrackNumber ?? record._cueMetadata?.trackNumber ?? record._foobarMetadata?.trackNumber;
    return Number.isSafeInteger(trackNumber) ? candidates.find(track => track.number === trackNumber) || null : null;
  }
  if (record.subsong === 0) return !cueIdentity && candidates.length === 1 ? candidates[0] : null;
  return candidates.find(track => track.number === record.subsong) || null;
}

function toSegment({path, startNs, stopNs, startSample, stopSample, sampleRate, startFrame, stopFrame, totalFrames}, witness) {
  const segment = {path, startNs, stopNs, witness};
  if (Number.isSafeInteger(startSample) && Number.isSafeInteger(stopSample) && Number.isSafeInteger(sampleRate) && sampleRate > 0) {
    Object.defineProperty(segment, 'sampleRange', {
      value: Object.freeze({startSample, stopSample, sampleRate}),
      enumerable: false
    });
    Object.defineProperty(segment, 'sampleRangeOrigin', {value: 'binary-cuesheet', enumerable: false});
  } else if (Number.isSafeInteger(startFrame) && Number.isSafeInteger(sampleRate) && sampleRate > 0) {
    const derived = deriveCueSampleRange({startFrame, stopFrame, startNs, stopNs, sampleRate, totalFrames});
    if (derived) {
      Object.defineProperty(segment, 'sampleRange', {value: derived, enumerable: false});
      Object.defineProperty(segment, 'sampleRangeOrigin', {value: 'text-cue', enumerable: false});
    }
  }
  return segment;
}

function cueMetadata(prepared, track, sourceDuration) {
  const {album} = prepared, {metadata, number, startNs, stopNs} = track;
  const end = stopNs === -1 ? sourceDuration : stopNs / NS_PER_SECOND;
  const duration = Number.isFinite(end) && end > startNs / NS_PER_SECOND ? end - startNs / NS_PER_SECOND : undefined;
  return {title: metadata.TITLE || `Track ${String(number).padStart(2, '0')}`, artist: metadata.PERFORMER || album.PERFORMER,
    album: album.TITLE, albumArtist: album.PERFORMER, genre: metadata.GENRE || album.GENRE, year: metadata.DATE || album.DATE,
    discNumber: metadata.DISCNUMBER || album.DISCNUMBER, trackNumber: number, duration,
    ...(metadata.workTags ? workTags({cue: metadata.workTags}) : {})};
}

function textCueMetadata(metadata) {
  const sheets = new Set();
  for (const tags of Object.values(metadata.native || {})) {
    for (const {id, value} of tags) {
      if (/^(?:TXXX:)?CUESHEET$/iu.test(id) && typeof value === 'string') sheets.add(value);
    }
  }
  if (sheets.size !== 1) throw cueFailure('embedded-cue-not-unique');
  const text = [...sheets][0];
  if (Buffer.byteLength(text) > CUE_LIMITS.maxBytes) throw cueFailure('embedded-cue-too-large');
  const parsed = parseCue(decodeCue(Buffer.from(text)).text);
  // Embedded FILE names describe the current audio and confer no authority to
  // open a sidecar or another backing file.
  if (parsed.references.length !== 1) throw cueFailure('embedded-cue-multiple-files');
  return parsed;
}

function describeEmbeddedFlac(tracks, metadata) {
  const common = metadata.common || {};
  let text;
  try { text = textCueMetadata(metadata); } catch { /* Optional names can be absent or invalid. */ }
  const names = new Map(text?.tracks.map(track => [track.number, track.metadata]));
  return tracks.map(track => {
    const description = cueMetadata({album: text?.album || {}}, {...track, metadata: names.get(track.number) || {}});
    return {...description, duration: track.duration, artist: description.artist || common.artist || common.artists,
      album: description.album || common.album, albumArtist: description.albumArtist || common.albumartist,
      genre: description.genre || common.genre, year: description.year || common.year, discNumber: description.discNumber || common.disk?.no};
  });
}

function embeddedFlacTrackNumber(record) {
  if (record._embeddedCueWitness) return record._cueTrackNumber;
  // Old foobar2000 IDs could be opaque. Prefer the track number captured with
  // that ID and use the legacy numeric convention when no number was stored.
  const savedNumber = record._foobarMetadata?.trackNumber ?? record.trackNumber;
  return Number.isSafeInteger(savedNumber) && savedNumber > 0 ? savedNumber : record.subsong;
}

function exactFile(a, b) {
  return b.isFile() && b.nlink === 1n && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
}

function createGStreamerCueResolver({fileSystem = fs, inspectCue = createCueReader({fileSystem}), audioExtensions} = {}) {
  const reader = createMediaFileReader({fileSystem});
  const binaryCache = new Map(), textCache = new Map();

  async function recheck(witness) {
    if ((await reader.inspect(witness.path)).identity !== witness.identity) throw cueFailure('cue-references-changed');
  }

  async function readStableMedia(before, useFile) {
    const size = Number(before.stat.size);
    if (!Number.isSafeInteger(size)) throw cueFailure('invalid-audio-size');
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    const handle = await fileSystem.open(before.path, flags);
    try {
      if (!exactFile(before.stat, await handle.stat({bigint: true}))) throw cueFailure('cue-references-changed');
      const result = await useFile(handle, size);
      if (!exactFile(before.stat, await handle.stat({bigint: true}))) throw cueFailure('cue-references-changed');
      await recheck(before);
      return result;
    } finally {await handle.close();}
  }

  async function readAudioMetadata(filename, options = {}, witness) {
    const before = witness || await reader.inspect(filename);
    const [{parseFromTokenizer, selectCover}, {FileTokenizer}] = await Promise.all([import('music-metadata'), import('strtok3')]);
    return readStableMedia(before, async (handle, size) => {
      const tokenizer = new FileTokenizer(handle, {fileInfo: {path: before.path, size}, maxBufferSize: ALLOCATION_LIMIT});
      const metadata = await parseFromTokenizer(tokenizer, {maxMemoryAllocation: ALLOCATION_LIMIT, ...options});
      return {metadata, selectCover};
    });
  }

  function mediaCache(cache, witness, read) {
    const key = JSON.stringify([witness.path, witness.identity]);
    if (!cache.has(key)) {
      const result = read(witness).catch(error => {if (cache.get(key) === result) cache.delete(key); throw error;});
      cache.set(key, result);
      if (cache.size > 8) cache.delete(cache.keys().next().value);
    }
    return cache.get(key);
  }

  async function readTextTracks(witness) {
    const {tracks, error} = await mediaCache(textCache, witness, async current => {
      const {metadata} = await readAudioMetadata(current.path, {skipCovers: true}, current);
      try {
        const sr = Number.isInteger(metadata?.format?.sampleRate) ? metadata.format.sampleRate : null;
        const totalFrames = Number.isSafeInteger(metadata?.format?.numberOfSamples) ? metadata.format.numberOfSamples : null;
        const parsedTracks = cueTracks(textCueMetadata(metadata), () => current.path).map(item => ({
          ...item,
          ...(sr ? {sampleRate: sr} : {}),
          ...(totalFrames ? {totalFrames} : {})
        }));
        return {tracks: parsedTracks};
      }
      catch (error) { return {error}; }
    });
    await recheck(witness);
    if (error) throw error;
    return tracks;
  }

  async function inspectEmbeddedFlac(filename, witness) {
    if (!localMediaPath(filename) || path.resolve(filename) !== filename || path.extname(filename).toLowerCase() !== '.flac') {
      throw cueFailure('invalid-location');
    }
    const before = witness || await reader.inspect(filename);
    let tracks;
    try { tracks = await mediaCache(binaryCache, before, item => readStableMedia(item, readFlacCuesheet)); }
    catch (cause) {
      if (cause?.code === 'ERR_FLAC_CUESHEET') throw cueFailure('embedded-cue-invalid', cause);
      throw cause;
    }
    await recheck(before);
    return tracks && {tracks, witness: before.identity, recheck: () => recheck(before),
      legacyTextTrackNumbers: async () => {
        try { return new Set((await readTextTracks(before)).map(track => track.number)); }
        catch { await recheck(before); return new Set(); }
      }};
  }

  async function resolveEmbedded(location, record, extension) {
    const witness = await reader.inspect(location.path);
    if (record._embeddedCueWitness && record._embeddedCueWitness !== witness.identity) throw cueFailure('cue-references-changed');
    let textFailure;
    if (!record._embeddedCueWitness) {
      // A previously saved item may already select a Vorbis-text range with
      // this ID, even when the same FLAC also carries a different binary cue.
      try {
        const track = (await readTextTracks(witness)).find(item => item.number === location.subsong);
        if (track) return toSegment(track, witness.identity);
        textFailure = cueFailure('selection-not-in-cue');
      } catch (error) { textFailure = error; }
    }
    let binary;
    if (extension === '.flac') {
      try { binary = await inspectEmbeddedFlac(witness.path, witness); }
      catch (error) {
        if (record._embeddedCueWitness || error?.reason !== 'embedded-cue-invalid') throw error;
      }
    }
    if (!binary) throw textFailure || cueFailure('embedded-cue-invalid');
    if (!record._embeddedCueWitness && record._sourceIdentity && record._sourceIdentity !== witness.identity) {
      throw cueFailure('cue-references-changed');
    }
    const number = embeddedFlacTrackNumber(record);
    const track = binary.tracks.find(item => item.number === number);
    await recheck(witness);
    if (!track) throw cueFailure('selection-not-in-cue');
    return toSegment({...track, path: witness.path}, witness.identity);
  }

  function externalCueRoot(cuePath, record, folders) {
    if (!localMediaPath(cuePath) || path.resolve(cuePath) !== cuePath || path.extname(cuePath).toLowerCase() !== '.cue') {
      throw cueFailure('invalid-cue-snapshot');
    }
    const root = record._cueAuthorizationRoot;
    const normalizedRoot = typeof root === 'string' && root ? normalized(root) : '';
    if (root !== undefined && root !== '' && (!localMediaPath(root) || path.resolve(root) !== root ||
        !folders.some(folder => normalized(folder) === normalizedRoot) || !withinExact(root, cuePath))) {
      throw cueFailure('authorization-mismatch');
    }
    return root;
  }

  function externalSegment(prepared, record, root) {
    if (record._cueVerified === true) {
      if (root !== '' && typeof root !== 'string') throw cueFailure('invalid-cue-snapshot');
      if (record._cueContentHash !== prepared.request.contentHash) throw cueFailure('cue-content-changed');
      if (record._cueSafetyHash !== prepared.safetyHash) throw cueFailure('cue-references-changed');
      if (record._cueTrackCount !== prepared.request.trackCount) throw cueFailure('cue-track-count-changed');
    }
    const track = matchCueTrack(prepared, record);
    if (!track) throw cueFailure('selection-not-in-cue');
    const witness = prepared.referenceIdentity(track.path);
    if (!witness) throw cueFailure('cue-references-changed');
    const sampleRate = Number.isSafeInteger(record?.sampleRate) && record.sampleRate > 0 ? record.sampleRate : undefined;
    const totalFrames = Number.isSafeInteger(record?._sourceTotalFrames) && record._sourceTotalFrames > 0
      ? record._sourceTotalFrames : undefined;
    return toSegment({...track, ...(sampleRate ? {sampleRate} : {}), ...(totalFrames ? {totalFrames} : {})}, witness);
  }

  async function resolveExternal(cuePath, record, folders) {
    const root = externalCueRoot(cuePath, record, folders);
    const prepared = await inspectCue(cuePath, {authorizationRoot: root || undefined});
    validateCueAuthorization(prepared, root);
    const segment = externalSegment(prepared, record, root);
    await prepared.recheck();
    return segment;
  }

  async function resolveExternalBatch(cuePath, records, folders) {
    const root = externalCueRoot(cuePath, records[0], folders);
    const prepared = await inspectCue(cuePath, {authorizationRoot: root || undefined});
    validateCueAuthorization(prepared, root);
    const segments = [];
    for (const record of records) {
      if (record._cueAuthorizationRoot !== root) break;
      try {segments.push(externalSegment(prepared, record, root));}
      catch {break;}
    }
    await prepared.recheck();
    return segments;
  }

  async function resolve(location, {record, folders = []} = {}) {
    const {path: file, subsong} = location;
    if (!localMediaPath(file) || path.resolve(file) !== file) throw cueFailure('invalid-location');
    const extension = path.extname(file).toLowerCase(), cueLocation = extension === '.cue';
    const cuePath = record?._cuePath || (cueLocation ? file : '');
    if (!cueLocation && !audioExtensions?.has(extension)) throw cueFailure('unsupported-container');
    if (!record || record.subsong !== subsong || record._cueValidationError || record._fileValid !== true || record.supported !== true) {
      throw cueFailure('unverified-cue');
    }
    if (!cuePath && !cueLocation && subsong === 0) {
      if (record.source === 'cue' || record._cueVerified === true || record._cueMetadata || record._embeddedCueWitness) throw cueFailure('invalid-cue-snapshot');
      const {identity} = await reader.inspect(file);
      return toSegment({path: file, startNs: 0, stopNs: -1}, identity);
    }
    if (record.path !== file) throw cueFailure('unverified-cue');
    if (cueLocation && cuePath !== file) throw cueFailure('invalid-cue-snapshot');
    try {
      if (record._embeddedCueWitness) {
        if (cuePath || extension !== '.flac' || subsong <= 0 || !Number.isSafeInteger(record._cueTrackNumber) ||
            record._cueTrackNumber < 1 || record._cueTrackNumber > 254) throw cueFailure('invalid-cue-snapshot');
        return await resolveEmbedded(location, record, extension);
      }
      if (cuePath) return await resolveExternal(cuePath, record, folders);
      if (record.source === 'foobar2000' && subsong > 0 && !record._cueVerified) return await resolveEmbedded(location, record, extension);
      throw cueFailure('unverified-cue');
    } catch (cause) {
      if (cause?.code === CUE_REVALIDATION) throw cause;
      throw cueFailure('cue-files-unavailable', cause);
    }
  }

  return {resolve, resolveExternalBatch, readAudioMetadata, inspectEmbeddedFlac};
}

module.exports = {createGStreamerCueResolver, matchCueTrack, cueMetadata, validateCueAuthorization, describeEmbeddedFlac, embeddedFlacTrackNumber, deriveCueSampleRange};
