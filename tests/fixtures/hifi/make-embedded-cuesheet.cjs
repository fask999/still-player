'use strict';

const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const rate = 48000;
const wave = Buffer.alloc(44 + rate * 2);
wave.write('RIFF', 0);
wave.writeUInt32LE(wave.length - 8, 4);
wave.write('WAVEfmt ', 8);
wave.writeUInt32LE(16, 16);
wave.writeUInt16LE(1, 20);
wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(rate, 24);
wave.writeUInt32LE(rate * 2, 28);
wave.writeUInt16LE(2, 32);
wave.writeUInt16LE(16, 34);
wave.write('data', 36);
wave.writeUInt32LE(rate * 2, 40);
for (let frame = 0; frame < rate; frame++) {
  const frequency = frame < 12500 ? 300 : frame < 25555 ? 900 : frame < 31999 ? 1800 : 2400;
  wave.writeInt16LE(Math.round(15000 * Math.sin(2 * Math.PI * frequency * frame / rate)), 44 + frame * 2);
}

const [flacTool, directory] = process.argv.slice(2);
assert(path.isAbsolute(flacTool) && path.isAbsolute(directory), 'Supply absolute FLAC encoder and new scratch paths');
fs.mkdirSync(directory);
const wavFile = path.join(directory, 'source.wav'), encodeFile = path.join(directory, 'source.flac');
fs.writeFileSync(wavFile, wave);
execFileSync(flacTool, ['--force', '--no-padding', '--no-seektable', '--silent', '--tag=ALBUM=Fixture Album', '--tag=ARTIST=Fixture Artist', '-o', encodeFile, wavFile]);
const flac = fs.readFileSync(encodeFile);
assert.equal(flac.toString('ascii', 0, 4), 'fLaC');

const cuesheetHeader = Buffer.alloc(396);
const tracks = [
  [1, 0, [[0, 0], [1, 113]]],
  [3, 11999, [[0, 0], [1, 501]]],
  [7, 25555, [[1, 0]]],
  [8, 30001, [[1, 0]], true],
  [11, 31999, [[1, 0]]],
  [255, 47999, []],
];
cuesheetHeader[395] = tracks.length;
const body = Buffer.concat([cuesheetHeader, ...tracks.flatMap(([number, offset, indexes, data]) => {
  const track = Buffer.alloc(36);
  track.writeBigUInt64BE(BigInt(offset));
  track[8] = number;
  if (data) track[21] = 0x80;
  track[35] = indexes.length;
  return [track, ...indexes.map(([indexNumber, relative]) => {
    const index = Buffer.alloc(12);
    index.writeBigUInt64BE(BigInt(relative));
    index[8] = indexNumber;
    return index;
  })];
})]);
const header = Buffer.alloc(4);
header[0] = 0x85;
header.writeUIntBE(body.length, 1, 3);
let cursor = 4;
while (!(flac[cursor] & 0x80)) cursor += 4 + flac.readUIntBE(cursor + 1, 3);
flac[cursor] &= 0x7f;
cursor += 4 + flac.readUIntBE(cursor + 1, 3);
const fixture = path.join(directory, 'embedded-cuesheet.flac');
fs.writeFileSync(fixture, Buffer.concat([flac.subarray(0, cursor), header, body, flac.subarray(cursor)]));
execFileSync(flacTool, ['--test', '--silent', fixture]);
