'use strict';

const fs = require('node:fs/promises');
const {constants} = require('node:fs');
const path = require('node:path');
const {createHash, createHmac, randomBytes, timingSafeEqual} = require('node:crypto');
const {createMediaFileReader} = require('./media-file-safety');
const {
  VERSION, DEFAULT_OFFSET, digest, canonicalProfileHash, canonicalRangeHash,
  buildCanonicalAnalysisRequest, inspectHelperIdentity, computeAnalysisRequestKey
} = require('./hifi-analysis');
const {pcmMeasurementProfile, projectPcmMeasurement, resolvePcmPolicy} = require('./hifi-pcm-policy');
const {checkSerializedCheckpointBudget} = require('./filter-checkpoint-budget');

const SEAL_VERSION = 1;
const SEAL_ALGORITHM = 'hmac-sha256';
const KEY_FILE_NAME = 'analysis-seal.key';
const KEY_FILE_VERSION = 1;
const KEY_BYTES = 32;
const MAX_KEY_FILE_BYTES = 4096;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_16 = /^[0-9a-f]{16}$/;
const KEY_FIELDS = new Set(['version', 'keyId', 'key']);

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validNonNegativeInt = value => Number.isSafeInteger(value) && value >= 0;
const validTrackId = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 512;

function deriveKeyId(key) {
  return createHash('sha256').update('still-analysis-seal-key-id-v1\0').update(key).digest('hex').slice(0, 16);
}

function sameStatIdentity(a, b) {
  return a !== null && b !== null &&
    typeof a.dev === 'bigint' && typeof b.dev === 'bigint' &&
    a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function isRegularSingleLink(stat) {
  return Boolean(stat && !stat.isSymbolicLink() && stat.isFile() && (stat.nlink === 1 || stat.nlink === 1n));
}

function hasSafePosixMode(stat, platform) {
  if (platform === 'win32') return true;
  if (typeof stat.mode !== 'bigint' && typeof stat.mode !== 'number') return false;
  return (BigInt(stat.mode) & 0o077n) === 0n;
}

function parseKeyBytes(bytes) {
  let parsed;
  try {parsed = JSON.parse(bytes.toString('utf8'));} catch {return null;}
  if (!isPlainObject(parsed)) return null;
  const keys = Reflect.ownKeys(parsed);
  if (keys.length !== 3 || keys.some(key => !KEY_FIELDS.has(key) || !('value' in Object.getOwnPropertyDescriptor(parsed, key)))) {
    return null;
  }
  if (parsed.version !== KEY_FILE_VERSION || typeof parsed.keyId !== 'string' || !HEX_16.test(parsed.keyId) ||
      typeof parsed.key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/u.test(parsed.key)) return null;
  const key = Buffer.from(parsed.key, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== parsed.key) return null;
  if (deriveKeyId(key) !== parsed.keyId) return null;
  return {keyId: parsed.keyId, key};
}

function createSealKeyManager({dataDir, fileSystem = fs, platform = process.platform} = {}) {
  const reader = createMediaFileReader({fileSystem});
  const keyFile = dataDir ? path.join(path.resolve(dataDir), KEY_FILE_NAME) : null;

  async function readExisting() {
    if (!keyFile) return {status: 'invalid'};
    try {
      await reader.assertDirectory(path.dirname(keyFile));
    } catch (error) {
      return {status: error?.code === 'ENOENT' ? 'missing' : 'invalid'};
    }
    let before;
    try {
      before = await reader.inspect(keyFile);
    } catch (error) {
      return {status: error?.code === 'ENOENT' ? 'missing' : 'invalid'};
    }
    if (!hasSafePosixMode(before.stat, platform) || before.stat.size < 1n || before.stat.size > BigInt(MAX_KEY_FILE_BYTES)) {
      return {status: 'invalid'};
    }
    let handle;
    try {
      handle = await fileSystem.open(before.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      const opened = await handle.stat({bigint: true});
      if (!isRegularSingleLink(opened) || !hasSafePosixMode(opened, platform) || !sameStatIdentity(opened, before.stat)) {
        return {status: 'invalid'};
      }
      const size = Number(opened.size);
      const buffer = Buffer.alloc(size + 1);
      let length = 0;
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, length);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      const after = await handle.stat({bigint: true});
      const named = await reader.inspect(before.path);
      if (!isRegularSingleLink(after) || !hasSafePosixMode(after, platform) ||
          !sameStatIdentity(after, before.stat) || !sameStatIdentity(named.stat, before.stat) ||
          BigInt(length) !== after.size) {
        return {status: 'invalid'};
      }
      const parsed = parseKeyBytes(buffer.subarray(0, length));
      return parsed ? {status: 'ok', ...parsed} : {status: 'invalid'};
    } catch (error) {
      return {status: error?.code === 'ENOENT' ? 'missing' : 'invalid'};
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function loadExisting() {
    const result = await readExisting();
    return result.status === 'ok' ? {keyId: result.keyId, key: result.key} : null;
  }

  async function loadOrCreate() {
    if (!keyFile) return null;
    const existing = await readExisting();
    if (existing.status === 'ok') return {keyId: existing.keyId, key: existing.key};
    if (existing.status === 'invalid') return null;

    const dir = path.dirname(keyFile);
    try {
      await fileSystem.mkdir(dir, {recursive: true});
      await reader.assertDirectory(dir);
    } catch {
      return null;
    }

    const key = randomBytes(KEY_BYTES);
    const keyId = deriveKeyId(key);
    const payload = Buffer.from(JSON.stringify({version: KEY_FILE_VERSION, keyId, key: key.toString('base64')}) + '\n', 'utf8');
    let handle;
    let createdStat = null;
    try {
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
      handle = await fileSystem.open(keyFile, flags, 0o600);
      const created = await handle.stat({bigint: true});
      if (!isRegularSingleLink(created) || !hasSafePosixMode(created, platform)) return null;
      createdStat = created;
      for (let pos = 0; pos < payload.length;) {
        const {bytesWritten} = await handle.write(payload, pos, payload.length - pos, pos);
        if (!bytesWritten) throw new Error('Key write incomplete');
        pos += bytesWritten;
      }
      await handle.sync();
      if (platform !== 'win32' && typeof handle.chmod === 'function') await handle.chmod(0o600);
      const finalStat = await handle.stat({bigint: true});
      if (!isRegularSingleLink(finalStat) || !hasSafePosixMode(finalStat, platform)) return null;
      await handle.close();
      handle = null;
      const verified = await reader.inspect(keyFile);
      if (!hasSafePosixMode(verified.stat, platform) || verified.stat.dev !== finalStat.dev || verified.stat.ino !== finalStat.ino) {
        return null;
      }
      createdStat = null;
      return {keyId, key};
    } catch (error) {
      if (error?.code === 'EEXIST') return loadExisting();
      return null;
    } finally {
      await handle?.close().catch(() => {});
      if (createdStat) {
        try {
          const current = await fileSystem.lstat(keyFile, {bigint: true});
          if (isRegularSingleLink(current) && current.dev === createdStat.dev && current.ino === createdStat.ino) {
            await fileSystem.unlink(keyFile);
          }
        } catch {}
      }
    }
  }

  return {keyFile, loadExisting, loadOrCreate};
}

function canonicalRequestObject(kind, requestKey, request) {
  if (!['track', 'album'].includes(kind) || typeof requestKey !== 'string' || !HEX_64.test(requestKey) ||
      !isPlainObject(request) || request.job !== kind || !Array.isArray(request.segments) ||
      !request.segments.length || request.segments.length > 100 ||
      !Array.isArray(request.targetRates) || request.targetRates.length !== request.segments.length ||
      !validNonNegativeInt(request.maxOffsetFrames)) {
    return null;
  }
  return {
    kind,
    request_key: requestKey,
    segments: request.segments.map(segment => ({
      uri: segment.uri,
      witness: segment.witness,
      startNs: segment.startNs ?? 0,
      stopNs: segment.stopNs ?? -1,
      rangeWitness: segment.rangeWitness ?? null
    })),
    targetRates: request.targetRates.map(rate => rate ?? null),
    maxOffsetFrames: request.maxOffsetFrames
  };
}

function canonicalRequestJson(kind, requestKey, request) {
  const canonical = canonicalRequestObject(kind, requestKey, request);
  return canonical ? JSON.stringify(canonical) : null;
}

function buildSealPayload({sealVersion = SEAL_VERSION, keyId, kind, requestKey, request,
  algorithmVersion, helperIdentity, profileHash, members, resultJson}) {
  const canonicalRequest = canonicalRequestObject(kind, requestKey, request);
  if (!canonicalRequest || typeof keyId !== 'string' || !HEX_16.test(keyId) ||
      typeof algorithmVersion !== 'string' || !algorithmVersion ||
      typeof helperIdentity !== 'string' || !HEX_64.test(helperIdentity) ||
      typeof profileHash !== 'string' || !HEX_64.test(profileHash) ||
      !Array.isArray(members) || members.length !== canonicalRequest.segments.length ||
      typeof resultJson !== 'string') {
    return null;
  }
  const canonical = {
    sealVersion,
    keyId,
    request: canonicalRequest,
    algorithm_version: algorithmVersion,
    helper_identity: helperIdentity,
    profile_hash: profileHash,
    members: members.map((member, ordinal) => ({
      ordinal,
      track_id: member.track_id ?? member.id ?? null,
      identity_hash: member.identity_hash ?? member.identityHash,
      range_hash: member.range_hash ?? member.rangeHash,
      target_rate: (member.target_rate ?? member.targetRate) ?? null
    })),
    result_json: resultJson
  };
  return Buffer.from('still-analysis-seal-v1\0' + JSON.stringify(canonical), 'utf8');
}

function computeSealMac(key, payload) {
  return createHmac('sha256', key).update(payload).digest('hex');
}

function verifySealMac(key, payload, expectedHex) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES || !Buffer.isBuffer(payload) ||
      typeof expectedHex !== 'string' || !HEX_64.test(expectedHex)) {
    return false;
  }
  const actual = createHmac('sha256', key).update(payload).digest();
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function validateSealedResult({mode, parsed, membersLength, segment, sourceRate, sourceLayout, profile,
  orderedMembers, memberIndex}) {
  if (!isPlainObject(parsed) || Object.hasOwn(parsed, 'stft')) return null;
  if (parsed.algorithmVersion !== VERSION || parsed.measurement?.version !== VERSION) return null;
  if (mode === 'album') {
    if (parsed.measurement?.scope !== 'album' || !Array.isArray(parsed.tracks) ||
        parsed.tracks.length !== membersLength || !Array.isArray(parsed.measurement.profiles) ||
        parsed.measurement.profiles.length !== membersLength) return null;
    for (const track of parsed.tracks) {
      if (!isPlainObject(track) || Object.hasOwn(track, 'stft') ||
          track.measurement?.version !== VERSION || track.measurement?.scope !== 'track') return null;
    }
  } else if (parsed.measurement?.scope !== 'track') {
    return null;
  }
  return projectPcmMeasurement({
    mode,
    analysis: parsed,
    segment,
    sourceRate,
    profile,
    sourceLayout,
    orderedMembers,
    memberIndex
  });
}

const FILTER_DOMAIN = 'filtered-pcm-v2';

function validateFilteredSeal({key, payload, macHex, parsed, expected} = {}) {
  if (!Buffer.isBuffer(key) || !key.length) return {ok: false, reason: 'missing-key'};
  if (!verifySealMac(key, payload, macHex)) return {ok: false, reason: 'tampered'};
  if (!isPlainObject(parsed) || parsed.cacheDomain !== FILTER_DOMAIN || parsed.backSigned === true)
    return {ok: false, reason: 'wrong-domain'};
  if (typeof parsed.measurement?.profile === 'string' && parsed.measurement.profile.startsWith('gst-pcm-v1'))
    return {ok: false, reason: 'wrong-domain'};
  if (parsed.qualityTrack != null) return {ok: false, reason: 'quality-isolation'};
  if (!isPlainObject(expected)) return {ok: false, reason: 'request'};
  if (expected.requestKey && expected.requestKey !== parsed.requestKey) return {ok: false, reason: 'request-key'};
  if (expected.helperIdentity && expected.helperIdentity !== parsed.helperIdentity) return {ok: false, reason: 'helper'};
  if (expected.filterDigest && expected.filterDigest !== parsed.filterDigest) return {ok: false, reason: 'filter-spec'};
  if (expected.rangeHash && expected.rangeHash !== parsed.rangeHash) return {ok: false, reason: 'range'};
  if (expected.sourceRate && expected.sourceRate !== parsed.sourceRate) return {ok: false, reason: 'rate'};
  if (expected.outputRate && expected.outputRate !== parsed.outputRate) return {ok: false, reason: 'rate'};
  if (expected.layout && JSON.stringify(expected.layout) !== JSON.stringify(parsed.layout)) return {ok: false, reason: 'layout'};
  if (expected.boundaryPolicy && expected.boundaryPolicy !== parsed.boundaryPolicy) return {ok: false, reason: 'boundary'};
  return {ok: true, cacheDomain: FILTER_DOMAIN};
}

function createTrustedLoudnessCache({dataDir, analysisStore, executable, fileSystem = fs,
  platform = process.platform, enabled = true} = {}) {
  const keyManager = createSealKeyManager({dataDir, fileSystem, platform});

  async function read({mode, segment, sourceRate, sourceLayout, trackId, targetRate = null,
    orderedMembers, memberIndex = 0, expectedRevision, preferences, deviceId, endpoint} = {}) {
    if (!enabled || !analysisStore || typeof analysisStore.trustedRead !== 'function' || !executable || !dataDir) {
      return null;
    }
    if (preferences?.loudness?.mode === 'off') return null;
    if (mode !== 'track' && mode !== 'album') return null;
    if (!validNonNegativeInt(expectedRevision) || !validTrackId(trackId)) return null;
    if (!Number.isInteger(sourceRate) || sourceRate < 8000 || sourceRate > 768000) return null;

    try {
      let rawSegments, targetRates, expectedTrackIds, projectedMembers;
      if (mode === 'track') {
        rawSegments = [segment];
        targetRates = [targetRate ?? null];
        expectedTrackIds = [trackId];
      } else {
        if (!Array.isArray(orderedMembers) || !orderedMembers.length || orderedMembers.length > 100 ||
            !Number.isInteger(memberIndex) || memberIndex < 0 || memberIndex >= orderedMembers.length) return null;
        if (orderedMembers.some(member => !validTrackId(member?.trackId))) return null;
        if (orderedMembers[memberIndex].trackId !== trackId) return null;
        rawSegments = orderedMembers.map(member => member.segment);
        targetRates = orderedMembers.map(member => member.targetRate ?? null);
        expectedTrackIds = orderedMembers.map(member => member.trackId);
        projectedMembers = orderedMembers.map(member => ({
          segment: member.segment,
          sourceRate: member.sourceRate,
          profile: member.profile ?? pcmMeasurementProfile(member.targetRate ?? member.sourceRate),
          sourceLayout: member.sourceLayout
        }));
      }

      const request = buildCanonicalAnalysisRequest({
        job: mode,
        segments: rawSegments,
        targetRates,
        maxOffsetFrames: DEFAULT_OFFSET
      });
      const {helperFields, helperIdentity} = await inspectHelperIdentity(executable);
      const requestKey = computeAnalysisRequestKey(request, helperFields, VERSION);
      const profileHash = canonicalProfileHash(request);
      const expectedRequestJson = canonicalRequestJson(mode, requestKey, request);
      if (!expectedRequestJson) return null;

      const bundle = await analysisStore.trustedRead({kind: mode, requestKey, trackId, expectedRevision});
      if (!isPlainObject(bundle) || bundle.confirmedRevision !== expectedRevision) return null;
      const {resultRow, sealRow, members, current} = bundle;
      if (!isPlainObject(resultRow) || !isPlainObject(sealRow) || !Array.isArray(members) || !Array.isArray(current)) {
        return null;
      }

      if (resultRow.kind !== mode || resultRow.request_key !== requestKey ||
          resultRow.algorithm_version !== VERSION || resultRow.helper_identity !== helperIdentity ||
          resultRow.profile_hash !== profileHash || typeof resultRow.result_json !== 'string') {
        return null;
      }

      if (members.length !== request.segments.length || current.length !== members.length) return null;
      for (let i = 0; i < members.length; i++) {
        const expectedIdentityHash = digest(request.segments[i].witness);
        const expectedRangeHash = canonicalRangeHash(request.segments[i]);
        const member = members[i];
        const projected = current[i];
        if (member?.ordinal !== i || member.track_id !== expectedTrackIds[i] ||
            member.identity_hash !== expectedIdentityHash || member.range_hash !== expectedRangeHash ||
            (member.target_rate ?? null) !== (request.targetRates[i] ?? null)) {
          return null;
        }
        if (projected?.playable !== 1 || projected.track_id !== member.track_id ||
            !projected.identity_hash || projected.identity_hash !== member.identity_hash ||
            projected.range_hash !== member.range_hash) {
          return null;
        }
      }

      const keyMaterial = await keyManager.loadExisting();
      if (!keyMaterial) return null;

      if (sealRow.kind !== mode || sealRow.request_key !== requestKey ||
          sealRow.seal_version !== SEAL_VERSION || sealRow.algorithm !== SEAL_ALGORITHM ||
          sealRow.key_id !== keyMaterial.keyId || sealRow.request_json !== expectedRequestJson) {
        return null;
      }

      const payload = buildSealPayload({
        sealVersion: sealRow.seal_version,
        keyId: sealRow.key_id,
        kind: mode,
        requestKey,
        request,
        algorithmVersion: resultRow.algorithm_version,
        helperIdentity: resultRow.helper_identity,
        profileHash: resultRow.profile_hash,
        members,
        resultJson: resultRow.result_json
      });
      if (!payload || !verifySealMac(keyMaterial.key, payload, sealRow.mac_hex)) return null;

      let parsed;
      try {parsed = JSON.parse(resultRow.result_json);} catch {return null;}
      const expectedProfile = pcmMeasurementProfile((mode === 'track' ? targetRates[0] : targetRates[memberIndex]) ?? sourceRate);
      if (!expectedProfile) return null;

      const measurement = validateSealedResult({
        mode,
        parsed,
        membersLength: members.length,
        segment,
        sourceRate,
        sourceLayout,
        profile: expectedProfile,
        orderedMembers: projectedMembers,
        memberIndex
      });
      if (!measurement) return null;

      if (preferences && deviceId) {
        const policy = resolvePcmPolicy({
          preferences,
          deviceId,
          sourceRate,
          endpoint,
          measurement,
          sourceKey: measurement.sourceKey,
          albumKey: measurement.key
        });
        if (policy.errorCode || policy.loudness.status !== 'planned') return null;
      }

      return {measurement, analysis: parsed, source: 'verified-cache', requestKey, keyId: keyMaterial.keyId};
    } catch {
      return null;
    }
  }

  const filteredCacheFile = dataDir ? path.join(path.resolve(dataDir), 'filtered-pcm-v2-cache.json') : null;
  const MAX_FILTERED_ENTRIES = 64;
  const MAX_FILTERED_CACHE_BYTES = 8 * 1024 * 1024;
  const MAX_FILTERED_ENTRY_BYTES = 2 * 1024 * 1024;

  async function loadFilteredStore() {
    if (!filteredCacheFile) return {version: 1, domain: FILTER_DOMAIN, entries: []};
    try {
      const raw = await fileSystem.readFile(filteredCacheFile, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_FILTERED_CACHE_BYTES) return {version: 1, domain: FILTER_DOMAIN, entries: []};
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed) || parsed.version !== 1 || parsed.domain !== FILTER_DOMAIN || !Array.isArray(parsed.entries))
        return {version: 1, domain: FILTER_DOMAIN, entries: []};
      return parsed;
    } catch {
      return {version: 1, domain: FILTER_DOMAIN, entries: []};
    }
  }

  async function writeFiltered({requestKey, helperIdentity, filterDigest, rangeHash, sourceRate, outputRate,
    layout, boundaryPolicy = 'zero-pad-subrange', measurement, checkpoints = null} = {}) {
    if (process.env.STILL_FILTER_CACHE === '0' || !enabled || !filteredCacheFile || !HEX_64.test(requestKey || '') ||
        !isPlainObject(measurement) || measurement.cacheDomain !== FILTER_DOMAIN ||
        measurement.backSigned === true || measurement.qualityTrack != null) return false;
    if (typeof measurement.measurement?.profile === 'string' && measurement.measurement.profile.startsWith('gst-pcm-v1'))
      return false;
    try {
      const keyMaterial = await keyManager.loadOrCreate();
      if (!keyMaterial) return false;
      const body = {
        cacheDomain: FILTER_DOMAIN,
        requestKey,
        helperIdentity,
        filterDigest,
        rangeHash,
        sourceRate,
        outputRate,
        layout,
        boundaryPolicy,
        scope: measurement.scope ?? 'track',
        silent: measurement.silent === true,
        truePeak: measurement.truePeak,
        effectiveTruePeak: measurement.effectiveTruePeak,
        samplePeak: measurement.samplePeak,
        boundaryPeakBound: measurement.boundaryPeakBound,
        integratedLufs: measurement.integratedLufs ?? null,
        checkpoints: Array.isArray(checkpoints) ? checkpoints : null,
        checkpointsDroppedReason: null
      };
      const initialCheck = checkSerializedCheckpointBudget(body, MAX_FILTERED_ENTRY_BYTES);
      let resultJson = initialCheck.serialized;
      if (!initialCheck.ok) {
        body.checkpoints = null;
        body.checkpointsDroppedReason = initialCheck.checkpointsDroppedReason;
        const fallbackCheck = checkSerializedCheckpointBudget(body, MAX_FILTERED_ENTRY_BYTES);
        if (!fallbackCheck.ok) return false;
        resultJson = fallbackCheck.serialized;
      }
      const payload = Buffer.from(`still-filtered-pcm-v2\0${resultJson}`, 'utf8');
      const macHex = computeSealMac(keyMaterial.key, payload);
      const store = await loadFilteredStore();
      const filtered = store.entries.filter(item => isPlainObject(item) && item.requestKey !== requestKey);
      filtered.push({requestKey, sealVersion: SEAL_VERSION, keyId: keyMaterial.keyId, macHex, resultJson});
      while (filtered.length > MAX_FILTERED_ENTRIES) filtered.shift();
      let serialized = JSON.stringify({version: 1, domain: FILTER_DOMAIN, entries: filtered}) + '\n';
      while (filtered.length > 1 && Buffer.byteLength(serialized, 'utf8') > MAX_FILTERED_CACHE_BYTES) {
        filtered.shift();
        serialized = JSON.stringify({version: 1, domain: FILTER_DOMAIN, entries: filtered}) + '\n';
      }
      if (Buffer.byteLength(serialized, 'utf8') > MAX_FILTERED_CACHE_BYTES) return false;
      const dir = path.dirname(filteredCacheFile);
      await fileSystem.mkdir(dir, {recursive: true});
      const temp = `${filteredCacheFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      let handle;
      try {
        handle = await fileSystem.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
        await handle.writeFile(serialized, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await fileSystem.rename(temp, filteredCacheFile);
      } finally {
        await handle?.close().catch(() => {});
        await fileSystem.unlink(temp).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  async function readFiltered({requestKey, profile, cacheDomain = FILTER_DOMAIN,
    helperIdentity, filterDigest, rangeHash, sourceRate, outputRate, layout, boundaryPolicy = 'zero-pad-subrange'} = {}) {
    if (process.env.STILL_FILTER_CACHE === '0' || !enabled || !filteredCacheFile || cacheDomain !== FILTER_DOMAIN ||
        !HEX_64.test(requestKey || '')) return null;
    if (typeof profile === 'string' && profile.startsWith('gst-pcm-v1')) return null;
    try {
      const keyMaterial = await keyManager.loadExisting();
      if (!keyMaterial) return null;
      const store = await loadFilteredStore();
      const entry = store.entries.find(item => isPlainObject(item) && item.requestKey === requestKey);
      if (!entry || entry.sealVersion !== SEAL_VERSION || entry.keyId !== keyMaterial.keyId ||
          typeof entry.resultJson !== 'string' || typeof entry.macHex !== 'string') return null;
      let parsed;
      try { parsed = JSON.parse(entry.resultJson); } catch { return null; }
      const verdict = validateFilteredSeal({
        key: keyMaterial.key,
        payload: Buffer.from(`still-filtered-pcm-v2\0${entry.resultJson}`, 'utf8'),
        macHex: entry.macHex,
        parsed,
        expected: {requestKey, helperIdentity, filterDigest, rangeHash, sourceRate, outputRate, layout, boundaryPolicy}
      });
      if (!verdict.ok) return null;
      return {measurement: parsed, checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : null,
        checkpointsDroppedReason: typeof parsed.checkpointsDroppedReason === 'string' ? parsed.checkpointsDroppedReason : null,
        source: 'filtered-cache', cacheDomain: FILTER_DOMAIN};
    } catch {
      return null;
    }
  }

  return {read, readFiltered, writeFiltered, keyManager};
}

module.exports = {
  SEAL_VERSION, SEAL_ALGORITHM, KEY_FILE_NAME, KEY_FILE_VERSION, KEY_BYTES,
  deriveKeyId, createSealKeyManager, canonicalRequestObject, canonicalRequestJson,
  buildSealPayload, computeSealMac, verifySealMac, validateSealedResult, validateFilteredSeal,
  createTrustedLoudnessCache, FILTER_DOMAIN
};
