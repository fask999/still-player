'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {parseCue, cueTracks} = require('../src/main/cue-import');
const {readFlacCuesheet} = require('../src/main/flac-cuesheet');
const pre = require('../src/main/pre-emphasis');
const {createLibraryService} = require('../src/main/library');
const {createLibraryRelocate} = require('../src/main/library-relocate');
const {newAssetId} = require('../src/main/edition-overrides');
const {createHandlers, RECOVERY_READ_CHANNELS} = require('../src/main/ipc-handlers');
const {SMOKE_READ_CHANNELS} = require('../src/main/smoke');

const channel = 'library:setPreEmphasisOverride';
const tag = value => ({vorbis: [{id: 'PRE_EMPHASIS', value}]});
const metadataParser = file => ({common: {}, native: tag('yes'), format: {duration: 60,
  sampleRate: file.endsWith('.dsf') ? 2822400 : 44100, codec: file.endsWith('.dsf') ? 'DSD' : 'PCM'}});
const payload = (library, row, mode = 'apply') => ({expectedRevision: library.list().revision, items: [{assetId: row.assetId, mode}]});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'still-pre-'));
  const dataDir = path.join(dir, 'data'), root = path.join(dir, 'original'), target = path.join(dir, 'moved');
  const database = path.join(dataDir, 'library.json'), services = [];
  t.after(async () => {
    for (const service of services) await service.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  for (const folder of [dataDir, root, target]) await fs.mkdir(folder);
  async function open(options) {
    const service = createLibraryService({dataDir, gstreamerCue: true, metadataParser, ...options});
    services.push(service);
    await service.initialize();
    return service;
  }
  return {root, target, database, open, read: async () => JSON.parse(await fs.readFile(database, 'utf8'))};
}

function handlers(t, library, options) {
  const result = createHandlers({library, settings: {get: () => ({})}, decorateTrack: row => row, ...options});
  t.after(() => result.closePlaybackContext());
  return result[channel];
}

test('TRACK-local complete FLAGS tokens, malformed flags, comments and physical pregap ownership', () => {
  for (const [directive, expected] of [['FLAGS PRE', true], ['fLaGs dCp pRe 4ch scms', true], ['FLAGS DCP PRE', true],
    ['FLAGS 4CH SCMS', false], ['REM PRE', false], ['TITLE "FLAGS PRE"', false], ['FLAGS PRETTY', false], ['FLAGS PRE BAD', false]]) {
    const {tracks} = parseCue(`FLAGS PRE\nFILE "a.wav" WAVE\nFLAGS PRE\nTRACK 01 AUDIO\n${directive}\nINDEX 01 00:00:00`);
    assert.equal(tracks[0].preEmphasis, expected, directive);
    if (/PRETTY|BAD/u.test(directive)) assert.equal(tracks[0].flagsWarning, 'unknown-flag');
  }
  const parsed = parseCue('FILE "a.wav" WAVE\nTRACK 01 AUDIO\nFLAGS PRE\nINDEX 01 00:00:00\n' +
    'TRACK 02 AUDIO\nINDEX 00 00:01:00\nINDEX 01 00:02:00\nFILE "b.wav" WAVE\n' +
    'TRACK 03 AUDIO\nFLAGS PRE\nINDEX 00 00:00:00\nINDEX 01 00:01:00');
  const tracks = cueTracks(parsed, file => path.resolve(file));
  assert.deepEqual(tracks.map(row => row.preEmphasisBoundaryAmbiguous), [true, false, false]);
  assert.deepEqual(tracks.map(row => row.stopNs), [2000000000, -1, -1]);
});

// A minimal metadata-only test container with two one-second programs and a lead-out.
function flac({first = 0x40, second = 0, cd = true, rate = 44100} = {}) {
  const head = Buffer.alloc(46), sheet = Buffer.alloc(396 + 48 * 2 + 36);
  head.write('fLaC');
  head[7] = 34;
  head.writeBigUInt64BE((BigInt(rate) << 44n) | BigInt(2 * rate), 18);
  head[42] = 0x85;
  head.writeUIntBE(sheet.length, 43, 3);
  sheet.writeBigUInt64BE(88200n, 128);
  sheet[136] = cd ? 128 : 0;
  sheet[395] = 3;
  for (const [order, flags] of [first, second, 0].entries()) {
    const start = 396 + 48 * order;
    sheet.writeBigUInt64BE(BigInt(order * rate), start);
    sheet[start + 8] = order === 2 ? cd ? 170 : 255 : order + 1;
    sheet[start + 21] = flags;
    if (order < 2) sheet[start + 35] = sheet[start + 44] = 1;
  }
  return Buffer.concat([head, sheet, Buffer.from([255, 248])]);
}

function decode(bytes) {
  return readFlacCuesheet({read(buffer, offset, length, position) {
    return {bytesRead: bytes.copy(buffer, offset, position, position + length)};
  }}, bytes.length);
}

test('FLAC pre bit is independent of data track, reserved bits, rate and CD validation', async () => {
  const [one, two] = await decode(flac());
  assert.deepEqual([one.preEmphasis, two.preEmphasis, one.nonStandardCd], [true, false, false]);
  const audio = await decode(flac({second: 0xc0}));
  assert.equal(audio.length, 1);
  assert.equal(audio[0].stopSample, 44100);
  assert.equal(audio[0].reachesEnd, false);
  assert.deepEqual([one.reachesEnd, two.reachesEnd], [false, true]);
  const unknownTotal = flac();
  unknownTotal.writeBigUInt64BE(44100n << 44n, 18);
  assert.equal((await decode(unknownTotal))[1].reachesEnd, false);
  for (const options of [{first: 1}, {second: 0x3f}, {rate: 48000}]) await assert.rejects(decode(flac(options)), {code: 'ERR_FLAC_CUESHEET'});
  const [other] = await decode(flac({cd: false, rate: 48000}));
  assert.equal(other.nonStandardCd, true);
  assert.equal(other.preEmphasis, true);
});

test('only explicit format/key/value combinations count and weak evidence cannot override structure', () => {
  for (const [format, prefix] of [['vorbis', ''], ['APEv2', ''], ['ID3v2.4', 'TXXX:']]) {
    for (const name of ['PRE_EMPHASIS', 'PRE-EMPHASIS', 'PREEMPHASIS', 'EMPHASIS']) {
      for (const [values, result] of [[[true, 1, 'yes', 'TRUE', '50/15', '50/15us'], true], [[0, false, 'NO', 'none', 'false'], false], [['pre', 'maybe'], null]]) {
        for (const value of values) assert.equal(pre.extractPreEmphasisTag({[format]: [{id: prefix + name, value}]}), result);
      }
    }
  }
  for (const format of ['ID3v2.4', 'unknown']) assert.equal(pre.extractPreEmphasisTag({[format]: tag('yes').vorbis}), null);
  assert.equal(pre.extractPreEmphasisTag({vorbis: [{id: 'COMMENT', value: 'PRE'}]}), null);
  for (const [source, status] of [[{cueFlags: true, flacCuesheet: false}, 'conflict'], [{flacCuesheet: true, tag: false}, 'conflict'],
    [{boundaryAmbiguous: true}, 'conflict'], [{cueFlags: true}, 'detected'], [{tag: true}, 'tag-hint'], [{tag: false}, 'none']]) {
    assert.equal(pre.evaluatePreEmphasis(source).status, status);
  }
});

test('embedded programs retain the individual bit and negative tag conflict without touching audio', async t => {
  const {root, open} = await fixture(t), file = path.join(root, 'album.flac'), bytes = flac();
  const library = await open({metadataParser: name => ({...metadataParser(name), native: tag('no')})});
  await fs.writeFile(file, bytes);
  await library.importFiles([file]);
  const [one, two] = library.list().tracks;
  assert.deepEqual(one.preEmphasis.sources, {cueFlags: null, flacCuesheet: true, tag: false});
  assert.equal(one.preEmphasis.status, 'conflict');
  assert.equal(two.preEmphasis.status, 'none');
  assert.equal(two.preEmphasis.sources.flacCuesheet, false);
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('an audio program ending at a data track is not the open-ended external CUE program', async t => {
  const {root, open} = await fixture(t), library = await open();
  const cue = path.join(root, 'disc.cue');
  await fs.writeFile(path.join(root, 'disc.flac'), flac({first: 0x40, second: 0x80}));
  await fs.writeFile(cue, 'FILE "disc.flac" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\n');
  await library.importFiles([cue]);
  const [row] = library.list().tracks;
  assert.deepEqual(row.preEmphasis.sources, {cueFlags: false, flacCuesheet: null, tag: null});
  assert.equal(row.preEmphasis.status, 'none');
});

test('binary and external evidence merge by physical interval; CUE and source bytes stay unchanged', async t => {
  const {root, open} = await fixture(t), library = await open();
  const audio = path.join(root, 'disc.flac'), cue = path.join(root, 'disc.cue'), bytes = flac();
  const text = 'FILE "disc.flac" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nINDEX 01 00:01:00\n';
  await fs.writeFile(audio, bytes);
  await fs.writeFile(cue, text);
  await library.importFiles([cue]);
  const [one, two] = library.list().tracks;
  assert.deepEqual(one.preEmphasis.sources, {cueFlags: false, flacCuesheet: true, tag: null});
  assert.equal(one.preEmphasis.status, 'conflict');
  assert.equal(two.preEmphasis.status, 'none');
  assert.equal(two.preEmphasis.sources.flacCuesheet, false, 'the real final program must merge');
  await library.setPreEmphasisOverride(payload(library, one));
  assert.equal(library.getTrack(one.id).preEmphasis.override, 'apply');
  assert.deepEqual(await fs.readFile(audio), bytes);
  assert.equal(await fs.readFile(cue, 'utf8'), text);
  await fs.writeFile(cue, text.replace('00:01:00', '00:01:01'));
  await library.importFiles([cue]);
  assert.equal(library.getTrack(one.id).preEmphasis.override, null);
  assert.equal(library.getTrack(one.id).preEmphasis.overrideStale, true);
});

async function assertRetired(library, row, read) {
  const current = library.getTrack(row.id);
  assert.equal(current.supported, false);
  assert.equal(current.preEmphasis.override, null);
  assert.equal(current.preEmphasis.overrideStale, true);
  assert.equal((await read()).preEmphasisOverrides.some(item => item.assetId === row.assetId), false);
}

test('removing a confirmed second program from an external CUE permanently retires its binding', async t => {
  const {root, open, read} = await fixture(t), library = await open();
  const cue = path.join(root, 'disc.cue'), first = 'FILE "disc.wav" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\n';
  await fs.writeFile(path.join(root, 'disc.wav'), 'audio');
  await fs.writeFile(cue, first + 'TRACK 02 AUDIO\nFLAGS PRE\nINDEX 01 00:01:00\n');
  await library.importFiles([cue]);
  const second = library.list().tracks.find(row => row.subsong === 2);
  await library.setPreEmphasisOverride(payload(library, second));
  assert.equal(library.getTrack(second.id).preEmphasis.override, 'apply');
  await fs.writeFile(cue, first);
  await library.refresh();
  await assertRetired(library, second, read);
  await assertRetired(await open(), second, read);
});

test('failure to commit a CUE removal rolls back both the track and its confirmation', async t => {
  const {root, database, open, read} = await fixture(t);
  let fail = false;
  const library = await open({fileSystem: {...fs, async rename(from, to) {
    if (fail && to === database) throw Object.assign(new Error('injected database rename failure'), {code: 'EIO'});
    return fs.rename(from, to);
  }}});
  const cue = path.join(root, 'disc.cue'), first = 'FILE "disc.wav" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\n';
  await fs.writeFile(path.join(root, 'disc.wav'), 'audio');
  await fs.writeFile(cue, first + 'TRACK 02 AUDIO\nFLAGS PRE\nINDEX 01 00:01:00\n');
  await library.importFiles([cue]);
  const second = library.list().tracks.find(row => row.subsong === 2);
  await library.setPreEmphasisOverride(payload(library, second));
  const saved = await read();
  await fs.writeFile(cue, first);
  fail = true;
  await assert.rejects(library.refresh());
  assert.equal(library.getTrack(second.id).supported, true);
  assert.equal(library.getTrack(second.id).preEmphasis.override, 'apply');
  assert.deepEqual(await read(), saved);
});

test('a FLAC without its former CUESHEET retires the confirmed embedded program', async t => {
  const {root, open, read} = await fixture(t), library = await open();
  const file = path.join(root, 'disc.flac'), original = flac();
  await fs.writeFile(file, original);
  await library.importFiles([file]);
  const [one] = library.list().tracks;
  await library.setPreEmphasisOverride(payload(library, one));
  assert.equal(library.getTrack(one.id).preEmphasis.override, 'apply');
  const plain = Buffer.concat([original.subarray(0, 42), original.subarray(-2)]);
  plain[4] = 0x80; // STREAMINFO is now the last metadata block.
  assert.equal(await decode(plain), null);
  await fs.writeFile(file, plain);
  await library.refresh();
  await assertRetired(library, one, read);
  await assertRetired(await open(), one, read);
});

test('an offline FLAC keeps its confirmation until its structure can be checked again', async t => {
  const {root, open, read} = await fixture(t), library = await open();
  const file = path.join(root, 'disc.flac');
  await fs.writeFile(file, flac());
  await library.importFiles([file]);
  const [one] = library.list().tracks;
  await library.setPreEmphasisOverride(payload(library, one));
  const saved = (await read()).preEmphasisOverrides;
  await fs.rename(file, file + '.offline');
  await library.refresh();
  assert.equal(library.getTrack(one.id).valid, false);
  assert.deepEqual((await read()).preEmphasisOverrides, saved);
  await fs.rename(file + '.offline', file);
  await library.refresh();
  assert.equal(library.getTrack(one.id).preEmphasis.override, 'apply');
});

test('new conflicts, changed asset, digest or interval require explicit reconfirmation', () => {
  const row = {assetId: newAssetId(), subsong: 1, _sourceIdentity: 'w', _contentProof: {sha256: 'a'.repeat(64), witness: 'w'},
    _analysisRange: {startNs: 0, stopNs: 100}, _preEvidence: {cueFlags: true}};
  const saved = pre.confirm(row, 'apply'), disputed = {...row, _preEvidence: {cueFlags: true, flacCuesheet: false}};
  const unmarked = {...row, _preEvidence: {cueFlags: false}};
  assert.equal(pre.projectPreEmphasis(row, pre.confirm(unmarked, 'apply')).overrideStale, true);
  assert.equal(pre.projectPreEmphasis({...row, valid: false}, saved).override, 'apply');
  for (const changed of [disputed, unmarked, {...row, supported: false}, {...row, _cueValidationError: 'missing track'}, {...row, assetId: newAssetId()}, {...row, _contentProof: {...row._contentProof, sha256: 'b'.repeat(64)}},
    {...row, _analysisRange: {startNs: 0, stopNs: 200}}]) {
    const projection = pre.projectPreEmphasis(changed, saved);
    assert.equal(projection.override, null);
    assert.equal(projection.overrideStale, true);
  }
  assert.equal(pre.projectPreEmphasis(disputed, pre.confirm(disputed, 'apply')).override, 'apply');
});

test('IPC publishes a committed delta, persists per asset across editions, rejects stale or invalid writes, and supports unset', async t => {
  const {root, open, read} = await fixture(t), deltas = [];
  const library = await open({returnDeltas: true, onDelta: delta => deltas.push(delta)}), send = handlers(t, library);
  const files = ['a.wav', 'b.dsf'].map(name => path.join(root, name));
  for (const file of files) await fs.writeFile(file, 'untouched');
  await library.importFiles(files);
  const [one, two] = library.list().tracks;
  assert.equal(one.preEmphasis.status, 'tag-hint');
  assert.equal(two.preEmphasis.nonStandardCd, true);
  const input = payload(library, one), item = input.items[0];
  for (const invalid of [[], [item, item], Array(101).fill(item), [{...item, path: files[0]}], [{...item, mode: 'auto'}], [{assetId: 'bad', mode: 'apply'}]]) {
    await assert.rejects(send({...input, items: invalid}), {code: 'ERR_STILL_BAD_INPUT'});
  }
  await assert.rejects(send({...input, path: files[0]}), {code: 'ERR_STILL_BAD_INPUT'});
  const getter = Object.defineProperty({...item}, 'mode', {get: () => { throw new Error('unexpected getter'); }});
  await assert.rejects(send({...input, items: [getter]}), {code: 'ERR_STILL_BAD_INPUT'});
  await assert.rejects(send({...input, items: [item, {...item, assetId: newAssetId()}]}), {code: 'ERR_PRE_CONFLICT'});
  assert.equal(library.getTrack(one.id).preEmphasis.override, null);
  const result = await send(input);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.revision, deltas.at(-1).revision);
  assert.equal(result.library.tracks[0].preEmphasis.override, 'apply');
  assert.equal(result.library.tracks[0]._contentProof, undefined);
  await assert.rejects(send(input), {code: 'ERR_STILL_REVISION'});
  await library.updateOverride({expectedRevision: result.revision, action: 'split', assetIds: [one.assetId], shortLabel: 'One'});
  assert.equal(library.getTrack(two.id).preEmphasis.override, null);
  const stored = await read();
  assert.equal(stored.version, 3);
  assert.equal(stored.metadataVersion, 4);
  assert.equal(stored.preEmphasisOverrides.length, 1);
  const reopened = await open();
  assert.equal(reopened.getTrack(one.id).preEmphasis.override, 'apply');
  await reopened.setPreEmphasisOverride(payload(reopened, one, 'already-deemphasized'));
  assert.equal(reopened.getTrack(one.id).preEmphasis.override, 'already-deemphasized');
  await reopened.setPreEmphasisOverride(payload(reopened, one, 'unset'));
  assert.equal((await read()).preEmphasisOverrides.length, 0);
  await reopened.setPreEmphasisOverride(payload(reopened, one));
  await fs.writeFile(one.path, 'changed content');
  await reopened.importFiles([one.path]);
  assert.equal(reopened.getTrack(one.id).preEmphasis.override, null);
  assert.equal(reopened.getTrack(one.id).preEmphasis.overrideStale, true);
});

for (const manual of [false, true]) test(`relocation ${manual ? 'without proof drops' : 'with full proof preserves'} confirmation`, async t => {
  const {root, target, database, open, read} = await fixture(t);
  const file = path.join(root, 'song.wav'), seed = await open();
  await fs.writeFile(file, 'same audio');
  await seed.importFolder(root);
  const [track] = seed.list().tracks;
  await seed.setPreEmphasisOverride(payload(seed, track));
  await fs.rename(file, path.join(target, 'song.wav'));
  if (manual) {
    const db = await read();
    delete db.tracks[0]._contentProof;
    db.tracks[0]._legacyAsset = true;
    await fs.writeFile(database, JSON.stringify(db));
  }
  const library = await open(), owner = {}, {revision: expectedRevision, roots} = library.list();
  const relocate = createLibraryRelocate({getRoot: library.rootSource, scan: library.scanFolder, apply: library.applyRelocation,
    currentRevision: () => library.list().revision, allowed: () => true, chooseRoot: () => target});
  const preview = await relocate.preview({action: 'start', requestId: 'pre', rootRef: roots[0].rootRef, expectedRevision}, owner);
  const [{candidateId, proofLevel}] = preview.items;
  assert.equal(proofLevel, manual ? 'manual' : 'verified');
  await relocate.submit({token: preview.token, expectedRevision, choices: [{candidateId, ...(manual ? {confirmUnproven: true} : {})}]}, owner);
  const [moved] = library.list().tracks;
  assert.equal(moved.assetId, track.assetId);
  assert.equal(moved.preEmphasis.override, manual ? null : 'apply');
  assert.equal(moved.preEmphasis.overrideStale, manual);
});

test('restricted contexts reject before any write and the channel is never read-only', async t => {
  assert.equal(SMOKE_READ_CHANNELS.size, 23);
  assert.equal(RECOVERY_READ_CHANNELS.size, 24);
  assert.equal(SMOKE_READ_CHANNELS.has(channel), false);
  assert.equal(RECOVERY_READ_CHANNELS.has(channel), false);
  let calls = 0;
  const library = {getStatus: () => ({}), setPreEmphasisOverride: () => {calls++;}};
  const input = {expectedRevision: 0, items: [{assetId: newAssetId(), mode: 'apply'}]};
  for (const key of ['smoke', 'smokeMode', 'readOnly', 'recovery', 'recovered', 'shuttingDown', 'shutdown', 'fatal', 'restricted', 'closing', 'closed']) {
    const send = handlers(t, library, {getRuntimeState: () => ({[key]: true})});
    await assert.rejects(async () => send(input));
  }
  for (const options of [{persistUIState: false}, {library: {...library, getStatus: () => ({recovered: true})}}]) {
    await assert.rejects(async () => handlers(t, library, options)(input));
  }
  assert.equal(calls, 0);
});

test('a failed atomic replacement cannot publish or persist partial confirmations', async t => {
  const {root, database, open, read} = await fixture(t), file = path.join(root, 'song.wav');
  let fail = false;
  const deltas = [], library = await open({onDelta: delta => deltas.push(delta), fileSystem: {...fs, async rename(from, to) {
    if (fail && to === database) throw Object.assign(new Error('injected database rename failure'), {code: 'EIO'});
    return fs.rename(from, to);
  }}});
  await fs.writeFile(file, 'audio');
  await library.importFiles([file]);
  const [row] = library.list().tracks, input = payload(library, row);
  fail = true;
  await assert.rejects(library.setPreEmphasisOverride(input));
  assert.equal(library.list().revision, input.expectedRevision);
  assert.equal(library.getTrack(row.id).preEmphasis.override, null);
  assert.equal((await read()).preEmphasisOverrides.length, 0);
  assert.equal(deltas.some(delta => delta.tracks.some(item => item.preEmphasis.override)), false);
});

async function confirmedConflict(t) {
  const {root, open, read} = await fixture(t), library = await open();
  const audio = path.join(root, 'disc.flac'), cue = path.join(root, 'disc.cue');
  await fs.writeFile(audio, flac());
  await fs.writeFile(cue, 'FILE "disc.flac" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nINDEX 01 00:01:00\n');
  await library.importFiles([cue]);
  const [one] = library.list().tracks;
  assert.equal(one.preEmphasis.status, 'conflict');
  await library.setPreEmphasisOverride(payload(library, one, 'already-deemphasized'));
  const saved = (await read()).preEmphasisOverrides;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].mode, 'already-deemphasized');
  await library.close();
  return {audio, open, read, saved, id: one.id};
}

function assertPending(db, id, saved) {
  const row = db.tracks.find(track => track.id === id);
  assert.equal(row._metadataVersion, 3);
  assert.equal(row._preEvidence.unverified, true);
  assert.equal(row._preEvidence.flacCuesheet, true);
  assert.deepEqual(db.preEmphasisOverrides, saved);
  // Legacy disabled scans wrote a null bit and v3 without the explicit marker.
  const old = {...row, _preEvidence: {cueFlags: false, flacCuesheet: null}};
  const pending = pre.projectPreEmphasis(old, saved[0]);
  assert.equal(pending.override, null);
  assert.equal(pending.overrideStale, false);
  assert.equal(pre.projectPreEmphasis({...old, supported: false}, saved[0]).overrideStale, true);
  assert.equal(pre.projectPreEmphasis({...old, _metadataVersion: 4}, saved[0]).overrideStale, true);
}

function assertReverified(library, id, db, saved) {
  const result = library.getTrack(id).preEmphasis;
  assert.equal(result.status, 'conflict');
  assert.equal(result.override, 'already-deemphasized');
  assert.equal(result.overrideStale, false);
  assert.deepEqual(db.preEmphasisOverrides, saved);
  const row = db.tracks.find(track => track.id === id);
  assert.equal(row._metadataVersion, 4);
  assert.notEqual(row._preEvidence.unverified, true);
}

test('disabled refresh preserves a confirmed conflict through restart and automatic backfill', {timeout: 10000}, async t => {
  const {open, read, saved, id} = await confirmedConflict(t), old = process.env.STILL_PRE_METADATA;
  try {
    process.env.STILL_PRE_METADATA = '0';
    const disabled = await open();
    await disabled.refresh();
    assert.equal(disabled.getTrack(id).preEmphasis, undefined);
    assertPending(await read(), id, saved);
    await disabled.close();
  } finally {
    if (old === undefined) delete process.env.STILL_PRE_METADATA;
    else process.env.STILL_PRE_METADATA = old;
  }
  const backfill = Promise.withResolvers();
  const restored = await open({backgroundProofs: true, onDelta(delta) {
    if (delta.tracks.some(track => track.id === id)) backfill.resolve();
  }});
  await backfill.promise;
  assertReverified(restored, id, await read(), saved);
});

test('one EBUSY cross-check suspends a confirmed conflict without deleting it; retry restores the same choice', async t => {
  const {audio, open, read, saved, id} = await confirmedConflict(t);
  let injected = false;
  const library = await open({fileSystem: {...fs, async open(file, ...args) {
    if (!injected && file === audio) {
      injected = true;
      throw Object.assign(new Error('injected busy FLAC'), {code: 'EBUSY'});
    }
    return fs.open(file, ...args);
  }}});
  await library.refresh();
  assert.equal(injected, true);
  assertPending(await read(), id, saved);
  const pending = library.getTrack(id).preEmphasis;
  assert.equal(pending.override, null);
  assert.equal(pending.overrideStale, false);
  await library.refresh();
  assertReverified(library, id, await read(), saved);
});

test('rollback switch hides projections, blocks writes and preserves persisted confirmations', async t => {
  const {root, open, read} = await fixture(t), file = path.join(root, 'song.wav'), library = await open();
  await fs.writeFile(file, 'unchanged');
  await library.importFiles([file]);
  const [row] = library.list().tracks;
  await library.setPreEmphasisOverride(payload(library, row));
  const before = (await read()).preEmphasisOverrides, old = process.env.STILL_PRE_METADATA;
  try {
    process.env.STILL_PRE_METADATA = '0';
    const disabled = await open();
    assert.equal(disabled.getTrack(row.id).preEmphasis, undefined);
    await assert.rejects(handlers(t, disabled)(payload(disabled, row, 'unset')), {code: 'ERR_PRE_CONFLICT'});
    await disabled.createPlaylist('Keep');
    assert.deepEqual((await read()).preEmphasisOverrides, before);
  } finally {
    if (old === undefined) delete process.env.STILL_PRE_METADATA;
    else process.env.STILL_PRE_METADATA = old;
  }
  assert.equal((await open()).getTrack(row.id).preEmphasis.override, 'apply');
});
