'use strict';

const HEADER_BYTES = 396;
const TRACK_BYTES = 36;
const INDEX_BYTES = 12;
const MAX_CUESHEET_BYTES = HEADER_BYTES + 255 * TRACK_BYTES + 254 * 255 * INDEX_BYTES;
const MAX_METADATA_BLOCKS = 4096;
const CD_FRAME_SAMPLES = 588n;
const NS_PER_SECOND = 1000000000n;
const MAX_WIRE_NS = BigInt(Number.MAX_SAFE_INTEGER);

function invalid() {
  return Object.assign(new Error('Invalid FLAC cuesheet or metadata block.'), {code: 'ERR_FLAC_CUESHEET'});
}

async function readExact(handle, fileSize, start, length) {
  if (start + length > fileSize) throw invalid();
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const {bytesRead} = await handle.read(bytes, offset, length - offset, start + offset);
    if (!bytesRead) throw invalid();
    offset += bytesRead;
  }
  return bytes;
}

function zero(bytes, start, end) {
  return bytes.subarray(start, end).every(byte => byte === 0);
}

// RFC 9639, §§8.2 and 8.7. Track offsets refer to their first index;
// INDEX 01 is the start of the program, after INDEX 00 when one is present.
function parseCuesheet(bytes, streamInfo) {
  const rate = streamInfo.readUIntBE(10, 3) >>> 4;
  const total = streamInfo.readBigUInt64BE(10) & ((1n << 36n) - 1n);
  const cd = Boolean(bytes[136] & 0x80), count = bytes[395];
  const leadIn = bytes.readBigUInt64BE(128), leadOutNumber = cd ? 170 : 255;
  if (!rate || !count || (bytes[136] & 0x7f) || !zero(bytes, 137, 395) ||
      (cd && (rate !== 44100 || count > 100 || leadIn < 88200n || leadIn % CD_FRAME_SAMPLES))) throw invalid();

  const records = [], numbers = new Set();
  let cursor = HEADER_BYTES;
  for (let order = 0; order < count; order++) {
    if (cursor + TRACK_BYTES > bytes.length) throw invalid();
    const offset = bytes.readBigUInt64BE(cursor);
    const number = bytes[cursor + 8], flags = bytes[cursor + 21], indexCount = bytes[cursor + 35];
    const leadOut = order === count - 1, audio = (flags & 0x80) === 0;
    if (!number || numbers.has(number) || (flags & 0x3f) || !zero(bytes, cursor + 22, cursor + 35) ||
        (order > 0 && offset <= records[order - 1].lastIndex) || (total && offset > total) ||
        (cd && (offset % CD_FRAME_SAMPLES || indexCount > 100)) ||
        (leadOut ? number !== leadOutNumber || indexCount !== 0 :
          number === leadOutNumber || (cd && number > 99) || !indexCount)) throw invalid();
    numbers.add(number);
    cursor += TRACK_BYTES;

    let start, lastIndex = offset, lastNumber;
    for (let index = 0; index < indexCount; index++) {
      if (cursor + INDEX_BYTES > bytes.length) throw invalid();
      const relative = bytes.readBigUInt64BE(cursor), indexNumber = bytes[cursor + 8];
      const absolute = offset + relative;
      if (index === 0 ? relative !== 0n || indexNumber > 1 : absolute < lastIndex || indexNumber !== lastNumber + 1) throw invalid();
      if ((total && absolute >= total) || (cd && relative % CD_FRAME_SAMPLES) || !zero(bytes, cursor + 9, cursor + 12)) throw invalid();
      if (indexNumber === 1) start = absolute;
      lastIndex = absolute;
      lastNumber = indexNumber;
      cursor += INDEX_BYTES;
    }
    if (!leadOut && audio && start === undefined) throw invalid();
    records.push({number, offset, start, lastIndex, audio: audio && !leadOut, preEmphasis: Boolean(flags & 0x40)});
  }
  const sampleRate = BigInt(rate);
  const floorTime = samples => samples * NS_PER_SECOND / sampleRate;
  const ceilTime = samples => (samples * NS_PER_SECOND + sampleRate - 1n) / sampleRate;
  if (cursor !== bytes.length || floorTime(records.at(-1).offset) > MAX_WIRE_NS) throw invalid();

  const tracks = [];
  for (let index = 0; index < records.length - 1; index++) {
    const {number, start, audio, preEmphasis} = records[index];
    if (!audio) continue;
    const next = records[index + 1];
    // As for a text CUE, the next audio track's pregap belongs to the
    // previous track. The lead-out or a data track ends the playable range.
    const stop = next.audio ? next.start : next.offset;
    // GStreamer's accurate FLAC seek can include the preceding sample when
    // the start falls below the exact timestamp. Its stop is exclusive and
    // rounding upward can include the next track's first sample.
    tracks.push({number, startNs: Number(ceilTime(start)), stopNs: Number(floorTime(stop)), duration: Number(stop - start) / rate,
      startSample: Number(start), stopSample: Number(stop), sampleRate: rate, preEmphasis, nonStandardCd: !cd || rate !== 44100,
      reachesEnd: Boolean(total && stop === total),
      preEmphasisBoundaryAmbiguous: next.audio && next.start > next.offset && preEmphasis !== next.preEmphasis});
  }
  return tracks;
}

async function readFlacCuesheet(handle, fileSize) {
  if (fileSize < 4 || (await readExact(handle, fileSize, 0, 4)).readUInt32BE() !== 0x664c6143) return null;
  let streamInfo, cuesheet, cursor = 4;
  for (let index = 0; index < MAX_METADATA_BLOCKS; index++) {
    const header = await readExact(handle, fileSize, cursor, 4);
    const type = header[0] & 0x7f, length = header.readUIntBE(1, 3);
    cursor += header.length;
    if (cursor + length > fileSize || type === 127 || (index === 0 && type !== 0)) throw invalid();
    if (type === 0) {
      if (streamInfo || length !== 34) throw invalid();
      streamInfo = await readExact(handle, fileSize, cursor, length);
    } else if (type === 5) {
      if (cuesheet || length < HEADER_BYTES + TRACK_BYTES || length > MAX_CUESHEET_BYTES) throw invalid();
      cuesheet = await readExact(handle, fileSize, cursor, length);
    }
    cursor += length;
    if (header[0] & 0x80) {
      if (!cuesheet) return null;
      const frame = await readExact(handle, fileSize, cursor, 2);
      if ((frame.readUInt16BE() & 0xfffe) !== 0xfff8) throw invalid();
      return parseCuesheet(cuesheet, streamInfo);
    }
  }
  throw invalid();
}

module.exports = {readFlacCuesheet};
