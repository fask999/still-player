'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const {TextDecoder} = require('node:util');
const {createMediaFileReader, isWithin, normalized} = require('./media-file-safety');

const CUE_LIMITS = Object.freeze({maxBytes: 1024 * 1024, maxTracks: 99, maxReferences: 32, maxLineLength: 8192});
const REFERENCE_EXTENSIONS = new Set(['.wav', '.wave', '.flac', '.ape', '.wv', '.aif', '.aiff', '.mp3', '.m4a', '.aac', '.ogg', '.opus', '.tta', '.tak', '.dff', '.dsf']);
const CUE_COMMANDS = new Set(['REM', 'CATALOG', 'FILE', 'FLAGS', 'INDEX', 'ISRC', 'PERFORMER', 'POSTGAP', 'PREGAP', 'SONGWRITER', 'TITLE', 'TRACK']);
const NS_PER_SECOND = 1000000000n;
function invalid(message) {return Object.assign(new Error(message), {code: 'ERR_CUE_IMPORT'});}
function decodeCue(bytes) {
  let encoding = 'utf-8', offset = 0;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {encoding = 'utf-16le'; offset = 2;}
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) {encoding = 'utf-16be'; offset = 2;}
  else if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) offset = 3;
  let text;
  try {text = new TextDecoder(encoding, {fatal: true}).decode(bytes.subarray(offset));}
  catch {
    if (encoding !== 'utf-8' || offset) throw invalid('CUE text has invalid encoded bytes.');
    const candidates = ['gb18030', 'shift_jis', 'windows-1252'];
    let decoded = null;
    for (const candidate of candidates) {
      try {
        const value = new TextDecoder(candidate, {fatal: true}).decode(bytes);
        if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/u.test(value)) {
          decoded = {text: value, encoding: candidate};
          break;
        }
      } catch {}
    }
    if (!decoded) throw invalid('CUE text is not valid UTF-8, BOM UTF-16, GB18030, Shift-JIS or Windows-1252.');
    text = decoded.text;
    encoding = decoded.encoding;
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/u.test(text)) throw invalid('CUE text contains control characters.');
  return {text, encoding};
}

function indexFrames(value) {
  const match = /^(\d{2,5}):([0-5]\d):([0-7]\d)$/u.exec(value);
  if (!match || Number(match[3]) >= 75) throw invalid('CUE INDEX requires valid CD minutes, seconds and frames.');
  return Number(match[1]) * 4500 + Number(match[2]) * 75 + Number(match[3]);
}

function frameTime(frames) {
  return Number(BigInt(frames) * NS_PER_SECOND / 75n);
}

function parseCue(text) {
  if (Buffer.byteLength(text) > CUE_LIMITS.maxBytes * 2) throw invalid('CUE text exceeds the allowed length.');
  const references = [], tracks = [], album = {};
  const lastFrameByReference = new Map();
  let currentReference, currentTrack, lastTrack = 0, hasTracks = false;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (line.length > CUE_LIMITS.maxLineLength) throw invalid('CUE line exceeds the allowed length.');
    if (!line.trim()) continue;
    const [, commandText, value] = /^\s*([A-Za-z]+)(?:\s+(.*?))?\s*$/u.exec(line) || [];
    const command = commandText?.toUpperCase();
    if (!CUE_COMMANDS.has(command)) throw invalid('CUE contains an unsupported directive or external file reference.');
    if (command === 'FILE') {
      const match = /^\s*FILE\s+(?:"([^"\r\n]+)"|([^\s"]+))\s+(?:WAVE|MP3|AIFF|FLAC)\s*$/iu.exec(line);
      if (!match) throw invalid('CUE FILE syntax or media type is unsupported.');
      const reference = match[1] || match[2];
      if (reference.length > 4096 || /[<>|?*\u0000-\u001f]/u.test(reference) || reference.split(/[\\/]/u).includes('..')) throw invalid('CUE FILE traversal or invalid filename is not allowed.');
      if (!REFERENCE_EXTENSIONS.has(path.extname(reference).toLowerCase())) throw invalid('CUE FILE must refer to a supported audio file.');
      if (!references.includes(reference)) references.push(reference);
      if (references.length > CUE_LIMITS.maxReferences) throw invalid('CUE has too many FILE references.');
      currentReference = reference;
      currentTrack = null;
    } else if (command === 'TRACK') {
      const match = /^\s*TRACK\s+(\d{1,2})\s+AUDIO\s*$/iu.exec(line), number = match && Number(match[1]);
      if (!currentReference || !number || number <= lastTrack) throw invalid('CUE requires ordered unique AUDIO tracks after FILE.');
      currentTrack = {number, reference: currentReference, metadata: {}, lastIndex: -1, preEmphasis: false};
      tracks.push(currentTrack);
      lastTrack = number;
      hasTracks = true;
      if (tracks.length > CUE_LIMITS.maxTracks) throw invalid('CUE has too many tracks.');
    } else if (command === 'FLAGS') {
      if (!currentTrack) continue;
      const tokens = (value || '').trim().toUpperCase().split(/\s+/u);
      if (tokens.some(token => !['DCP', '4CH', 'PRE', 'SCMS'].includes(token))) {
        currentTrack.flagsWarning = 'unknown-flag';
        currentTrack.preEmphasis = false;
      } else if (!currentTrack.flagsWarning && tokens.includes('PRE')) currentTrack.preEmphasis = true;
    } else if (command === 'INDEX') {
      const match = /^(\d{2})\s+(\d+:\d{2}:\d{2})$/u.exec(value || '');
      if (!currentTrack || !match || Number(match[1]) <= currentTrack.lastIndex) throw invalid('CUE INDEX entries must be ordered and belong to an AUDIO TRACK.');
      const index = Number(match[1]), frames = indexFrames(match[2]);
      if (frames < (lastFrameByReference.get(currentReference) ?? 0)) throw invalid('CUE INDEX times must be ordered within each FILE.');
      currentTrack.lastIndex = index;
      lastFrameByReference.set(currentReference, frames);
      if (index === 0) currentTrack.pregapFrame = frames;
      if (index === 1) currentTrack.startFrame = frames;
    } else if (command === 'TITLE' || command === 'PERFORMER' || command === 'REM') {
      const target = currentTrack?.metadata || (!hasTracks ? album : null);
      if (!target) continue;
      const work = command === 'REM' && currentTrack &&
        /^(WORK|MOVEMENT|MOVEMENTNAME|MOVEMENTNUMBER|MOVEMENTTOTAL|MOVEMENTCOUNT|COMPOSER)\s+(.+)$/iu.exec(value || '');
      if (work) {
        target.workTags ||= [];
        target.workTags.push({id: work[1].toUpperCase(), value: work[2].replace(/^"(.*)"$/u, '$1').trim()});
        continue;
      }
      const rem = command === 'REM' && /^(DATE|GENRE|DISCNUMBER)\s+(.+)$/iu.exec(value || '');
      if (command === 'REM' && !rem) continue;
      const key = rem ? rem[1].toUpperCase() : command;
      target[key] = (rem ? rem[2] : value || '').replace(/^"(.*)"$/u, '$1').trim();
    }
  }
  if (!references.length || !tracks.length) throw invalid('CUE has no supported FILE/AUDIO TRACK entries.');
  if (tracks.some(track => track.startFrame === undefined)) throw invalid('Every CUE AUDIO TRACK requires INDEX 01.');
  const previous = new Map();
  for (const track of tracks) {
    const before = previous.get(track.reference);
    if (before && mixedPregap(before, track)) before.preEmphasisBoundaryAmbiguous = true;
    previous.set(track.reference, track);
  }
  return {references, trackCount: tracks.length, album, tracks};
}

function mixedPregap(before, next) {
  return next.pregapFrame < next.startFrame && before.preEmphasis !== next.preEmphasis;
}

function cueTracks(parsed, resolveReference) {
  const nextStarts = new Map(), tracks = [];
  for (let index = parsed.tracks.length - 1; index >= 0; index--) {
    const {number, reference, startFrame, metadata} = parsed.tracks[index];
    const file = resolveReference(reference), key = normalized(file);
    const next = nextStarts.get(key), stopFrame = next?.startFrame;
    if (stopFrame !== undefined && stopFrame <= startFrame) throw invalid('CUE INDEX 01 must increase between tracks in the same audio file.');
    const track = parsed.tracks[index];
    nextStarts.set(key, track);
    const pregapFrames = Number.isInteger(track.pregapFrame) && track.pregapFrame >= 0 && track.pregapFrame < startFrame
      ? startFrame - track.pregapFrame
      : null;
    tracks.push({number, path: file, startNs: frameTime(startFrame), stopNs: stopFrame === undefined ? -1 : frameTime(stopFrame),
      startFrame, stopFrame: stopFrame === undefined ? null : stopFrame, metadata,
      ...(pregapFrames !== null ? {pregapFrame: track.pregapFrame, pregapFrames} : {}),
      preEmphasis: track.preEmphasis, preEmphasisBoundaryAmbiguous: Boolean(next && mixedPregap(track, next)),
      ...(track.flagsWarning ? {flagsWarning: track.flagsWarning} : {})});
  }
  return tracks.reverse();
}

function localMediaPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\u0000-\u001f\u007f<>|?*]/u.test(value) ||
      value.split(/[\\/]/u).includes('..')) return false;
  if (process.platform !== 'win32') return true;
  if (!/^[A-Za-z]:[\\/]/u.test(value) || value.slice(2).includes(':')) return false;
  return !value.slice(3).split(/[\\/]/u).some(segment => /[. ]$/u.test(segment) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(segment));
}

function createCueReader({fileSystem} = {}) {
  const reader = createMediaFileReader({fileSystem});
  return async function inspectCue(cuePath, {authorizationRoot} = {}) {
    if (!localMediaPath(cuePath) || (authorizationRoot && !localMediaPath(authorizationRoot))) throw invalid('CUE requires local absolute paths.');
    const absolute = path.resolve(cuePath), directory = path.dirname(absolute), root = path.resolve(authorizationRoot || directory);
    if (!isWithin(root, absolute)) throw invalid('CUE is outside the explicitly authorized folder.');
    const content = await reader.read(absolute, {maxBytes: CUE_LIMITS.maxBytes});
    const {text, encoding} = decodeCue(content.bytes), parsed = parseCue(text);
    const resolvedReferences = new Map(), witnesses = new Map();
    for (const name of parsed.references) {
      // Reject drive-relative, device/ADS and foreign absolute syntax as well as
      // dot-dot. Absolute paths are admitted only inside the selected subtree.
      const windowsAbsolute = path.win32.isAbsolute(name);
      if ((/^[A-Za-z]:/u.test(name) && !windowsAbsolute) || /:/u.test(name.replace(/^[A-Za-z]:/u, '')) || (windowsAbsolute && !path.isAbsolute(name))) throw invalid('CUE FILE contains an unsupported absolute or device path.');
      const resolved = path.resolve(directory, name.replace(/[\\/]/gu, path.sep));
      if (!localMediaPath(resolved) || !isWithin(root, resolved) || (!authorizationRoot && normalized(path.dirname(resolved)) !== normalized(directory))) throw invalid('CUE FILE is outside the authorized directory.');
      const key = normalized(resolved), witness = await reader.inspect(resolved);
      if (witnesses.has(key) && witnesses.get(key).identity !== witness.identity) throw invalid('CUE FILE resolves to conflicting audio files.');
      if (!witnesses.has(key)) witnesses.set(key, witness);
      resolvedReferences.set(name, witnesses.get(key).path);
    }
    const references = [...witnesses.values()].map(item => item.path);
    const tracks = cueTracks(parsed, name => resolvedReferences.get(name));
    const contentHash = crypto.createHash('sha256').update(content.bytes).digest('hex');
    const request = {path: absolute, references, trackCount: parsed.trackCount, authorizationRoot: root, encoding, contentHash};
    const safetyHash = crypto.createHash('sha256').update(JSON.stringify([...witnesses].map(([name, item]) => [name, item.identity]))).digest('hex');
    const contentIdentity = content.identity;
    return {request, safetyHash, tracks, album: parsed.album,
      referenceIdentity: file => witnesses.get(normalized(file))?.identity, async recheck() {
      const current = await reader.read(absolute, {maxBytes: CUE_LIMITS.maxBytes});
      if (current.identity !== contentIdentity || crypto.createHash('sha256').update(current.bytes).digest('hex') !== contentHash) throw invalid('CUE changed during backend discovery.');
      for (const witness of witnesses.values()) if ((await reader.inspect(witness.path)).identity !== witness.identity) throw invalid('CUE reference changed during backend discovery.');
    }};
  };
}

function validateCueItems(result, request) {
  if (result?.verified !== true || !Array.isArray(result.items) || result.items.length !== request.trackCount) throw invalid('Backend did not verify every CUE track.');
  const allowed = new Set([request.path, ...request.references].map(normalized)), identities = new Set();
  return result.items.map(item => {
    if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path) || !allowed.has(normalized(item.path)) || !Number.isSafeInteger(item.subsong) || item.subsong < 0 || item.supported !== true) throw invalid('Backend returned an unverified CUE path or subsong.');
    const key = `${normalized(item.path)}\0${item.subsong}`;
    if (identities.has(key)) throw invalid('Backend returned duplicate CUE identities.');
    identities.add(key);
    return {...item, path: path.resolve(item.path)};
  });
}

module.exports = {createCueReader, validateCueItems, decodeCue, parseCue, cueTracks, localMediaPath, CUE_LIMITS};
