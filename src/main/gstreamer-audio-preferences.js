'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {createMediaFileReader} = require('./media-file-safety');
const {normalizePcmPreferences} = require('./hifi-pcm-policy');

const validPrecisionPolicy = value => value === 'preserve' || value === 'compatible';
const validDsdMode = value => ['off', 'dop', 'asio-native'].includes(value);
const validDeemphasisPolicy = value => value === 'detect-only' || value === 'confirmed-apply';

function decodeDsdProofs(value) {
  if (value?.version !== 1 || !Array.isArray(value.routes) || value.routes.length > 64)
    throw new TypeError('Invalid verified DSD routes.');
  const endpoints = new Map();
  for (const route of value.routes) {
    const {deviceId, mode, bitRate, containerBits, driver, clsid} = route;
    if (typeof deviceId !== 'string' || !/^wasapi:[^\x00-\x1f]{1,4000}$/u.test(deviceId) ||
        !validDsdMode(mode) || mode === 'off') throw new TypeError('Invalid verified DSD endpoint.');
    if (mode === 'dop' && (![2822400, 5644800, 11289600, 22579200].includes(bitRate) ||
        ![24, 32].includes(containerBits) || !['event', 'push'].includes(route.wasapiMode)))
      throw new TypeError('Invalid verified DoP carrier.');
    if (mode === 'asio-native' && (typeof driver !== 'string' || !/^[^\\/\x00-\x1f]{1,127}$/u.test(driver) ||
        /^(?:dsdtranscoder|asio4all|flexasio)(?:\b|$)/iu.test(driver) ||
        typeof clsid !== 'string' || !/^\{[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}$/iu.test(clsid)))
      throw new TypeError('Invalid verified native DSD driver.');
    const endpoint = endpoints.get(deviceId) || new Map();
    if (endpoint.has(mode)) throw new TypeError('Duplicate verified DSD route.');
    endpoint.set(mode, Object.freeze(mode === 'dop'
      ? {mode, bitRate, containerBits, wasapiMode: route.wasapiMode}
      : {mode, driver, clsid}));
    endpoints.set(deviceId, endpoint);
  }
  return endpoints;
}

function createGStreamerAudioPreferences({dataDir, persist, writePreference, onInvalid}) {
  const file = path.join(dataDir, 'gstreamer-audio-preferences.json');
  const verifiedFile = path.join(dataDir, 'gstreamer-dsd-endpoints.json');
  let saved = {version: 1, precisionPolicy: 'preserve', pcm: normalizePcmPreferences(), dsdMode: 'off', deemphasisPolicy: 'detect-only'};
  let proofs = new Map(), loading, extended = new Set();

  async function update(patch, check) {
    const next = {...saved, ...patch};
    const fields = new Set([...extended, ...Object.keys(patch)]);
    if (persist) {
      const stored = {version: 1, precisionPolicy: next.precisionPolicy};
      for (const key of ['pcm', 'dsdMode', 'dsdDeviceId', 'deemphasisPolicy']) if (fields.has(key)) stored[key] = next[key];
      await writePreference(file, stored, check);
    }
    saved = next;
    extended = fields;
  }

  return {
    get precisionPolicy() {return saved.precisionPolicy;},
    get pcm() {return structuredClone(saved.pcm);},
    get deemphasisPolicy() {return saved.deemphasisPolicy === 'confirmed-apply' ? 'confirmed-apply' : 'detect-only';},
    dsdModeFor(deviceId) {return saved.dsdDeviceId === deviceId ? saved.dsdMode : 'off';},
    dsdModes(deviceId) {return [...(proofs.get(deviceId)?.keys() || [])];},
    dsdRoute(deviceId) {return proofs.get(deviceId)?.get(this.dsdModeFor(deviceId)) ?? null;},
    load() {
      if (!persist) return Promise.resolve();
      loading ||= (async () => {
        try {
          const value = JSON.parse(await fs.readFile(file, 'utf8'));
          if (value?.version !== 1 || !validPrecisionPolicy(value.precisionPolicy))
            throw new TypeError('Invalid audio preferences.');
          const dsdMode = value.dsdMode ?? 'off';
          if (!validDsdMode(dsdMode)) throw new TypeError('Invalid DSD preference.');
          // Never transfer a full-scale opt-in to another DAC or an unbound legacy route.
          const dsdDeviceId = typeof value.dsdDeviceId === 'string' ? value.dsdDeviceId : null;
          const deemphasisPolicy = value.deemphasisPolicy ?? 'detect-only';
          if (!validDeemphasisPolicy(deemphasisPolicy)) throw new TypeError('Invalid deemphasis policy.');
          saved = {version: 1, precisionPolicy: value.precisionPolicy, pcm: normalizePcmPreferences(value.pcm), dsdMode, dsdDeviceId, deemphasisPolicy};
          extended = new Set(['pcm', 'dsdMode', 'dsdDeviceId', 'deemphasisPolicy'].filter(key => Object.hasOwn(value, key)));
        } catch (error) {
          if (error.code !== 'ENOENT') onInvalid();
        }
        try {
          const {bytes} = await createMediaFileReader().read(verifiedFile, {maxBytes: 64 * 1024});
          proofs = decodeDsdProofs(JSON.parse(bytes.toString('utf8')));
        } catch (error) {
          if (error.code !== 'ENOENT') onInvalid();
        }
      })();
      return loading;
    },
    async setPrecisionPolicy(value, check) {
      if (!validPrecisionPolicy(value)) throw new TypeError('WASAPI 有效位策略无效。');
      await update({precisionPolicy: value}, check);
    },
    setPcm(value, check) {return update({pcm: normalizePcmPreferences(value)}, check);},
    async setDsdMode(value, deviceId, check) {
      if (!validDsdMode(value) || (value !== 'off' && !proofs.get(deviceId)?.has(value)))
        throw Object.assign(new Error('当前输出没有已核验的所选 DSD 路线。'), {code: 'DSD_ROUTE_UNVERIFIED'});
      await update({dsdMode: value, dsdDeviceId: value === 'off' ? null : deviceId}, check);
    },
    async setDeemphasisPolicy(value, check) {
      if (!validDeemphasisPolicy(value)) throw new TypeError('去加重策略无效。');
      await update({deemphasisPolicy: value}, check);
    }
  };
}

module.exports = {createGStreamerAudioPreferences, validPrecisionPolicy, validDsdMode, validDeemphasisPolicy};
