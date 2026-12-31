'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {summarizePeqCompatibility} = require('./peq-math');

const MAX_PEQ_PRESETS = 64;
const MAX_PEQ_FILE_BYTES = 256 * 1024;
const PEQ_TYPES = new Set(['PK', 'LS', 'HS']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, low, high) => Number.isFinite(value) && value >= low && value <= high;
const CONTROL = /[\x00-\x1f\x7f\ufffd]/u;

function peqError(code, message) {
  return Object.assign(new Error(message), {code});
}

function validWasapiDevice(value) {
  return typeof value === 'string' && value.startsWith('wasapi:') && value.length > 7 &&
    Buffer.byteLength(value) <= 1024 && !CONTROL.test(value) &&
    Buffer.from(value, 'utf8').toString('utf8') === value;
}

function validShortName(value, {required = false, max = 64} = {}) {
  if (value == null || value === '') return !required;
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= max && !CONTROL.test(value);
}

function validatePeqPreset(preset) {
  if (!record(preset)) throw peqError('ERR_PEQ_INVALID', 'PEQ 预设格式无效。');
  const name = preset.name;
  if (!validShortName(name, {required: true, max: 64}))
    throw peqError('ERR_PEQ_INVALID', 'PEQ 预设名称无效。');
  if (!bounded(preset.preampDb, -24, 0))
    throw peqError('ERR_PEQ_INVALID', 'PEQ 前级必须在 -24 到 0 dB 之间。');
  if (!Array.isArray(preset.bands) || preset.bands.length < 1 || preset.bands.length > 10)
    throw peqError('ERR_PEQ_INVALID', 'PEQ 预设必须包含 1 到 10 段滤波。');
  const bands = preset.bands.map(band => {
    if (!record(band) || !PEQ_TYPES.has(band.type) || !bounded(band.fc, 20, 20000) ||
        !bounded(band.gainDb, -12, 12) || !bounded(band.q, 0.25, 10))
      throw peqError('ERR_PEQ_INVALID', 'PEQ 滤波段参数越界或类型无效。');
    return {type: band.type, fc: band.fc, gainDb: band.gainDb, q: band.q};
  });
  const id = typeof preset.id === 'string' && /^[a-z0-9_-]{8,64}$/i.test(preset.id) ? preset.id : null;
  return {id, name, preampDb: preset.preampDb, bands};
}

function validatePeqBinding(binding) {
  if (!record(binding)) throw peqError('ERR_PEQ_INVALID', 'PEQ 设备绑定格式无效。');
  if (!validWasapiDevice(binding.deviceId))
    throw peqError('ERR_PEQ_INVALID', 'PEQ 必须绑定具体的 WASAPI 独占设备。');
  const enabled = binding.enabled === true;
  if (!validShortName(binding.profileName, {required: enabled, max: 64}))
    throw peqError('ERR_PEQ_INVALID', '启用 PEQ 时必须提供有效的监听方案短名。');
  if (binding.presetId != null && (typeof binding.presetId !== 'string' || !binding.presetId))
    throw peqError('ERR_PEQ_INVALID', 'PEQ 绑定的预设标识无效。');
  return {
    deviceId: binding.deviceId,
    profileName: typeof binding.profileName === 'string' ? binding.profileName : '',
    presetId: binding.presetId ?? null,
    enabled
  };
}

function emptyStore() {
  return {version: 1, enabled: false, presets: [], bindings: []};
}

function serializeStore(store) {
  const text = JSON.stringify(store) + '\n';
  if (Buffer.byteLength(text) > MAX_PEQ_FILE_BYTES)
    throw peqError('ERR_PEQ_LIMIT', 'PEQ 预设文件超过 256 KiB 上限。');
  return text;
}

async function defaultWritePreference(file, value, beforeRename) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    await fs.mkdir(path.dirname(file), {recursive: true});
    handle = await fs.open(temp, 'wx');
    await handle.writeFile(typeof value === 'string' ? value : JSON.stringify(value) + '\n', 'utf8');
    await handle.sync();
    await handle.close(); handle = null;
    beforeRename?.();
    await fs.rename(temp, file);
  } finally {
    await handle?.close().catch(() => {});
    await fs.unlink(temp).catch(() => {});
  }
}

function createPeqPresets({dataDir, persist = true, writePreference, onInvalid} = {}) {
  if (!dataDir) throw new TypeError('PEQ presets require a data directory.');
  const file = path.join(dataDir, 'gstreamer-peq-presets.json');
  const write = writePreference || defaultWritePreference;
  let saved = emptyStore();
  let loading = null;

  function snapshot() {
    return {
      enabled: saved.enabled === true,
      presets: saved.presets.map(preset => ({...preset, bands: preset.bands.map(band => ({...band}))})),
      bindings: saved.bindings.map(binding => ({...binding}))
    };
  }

  function activeBindingFor(deviceId, wasapi) {
    if (!saved.enabled || !wasapi || !validWasapiDevice(deviceId)) return null;
    const binding = saved.bindings.find(item => item.deviceId === deviceId && item.enabled === true);
    if (!binding || !binding.profileName || !binding.presetId) return null;
    const preset = saved.presets.find(item => item.id === binding.presetId);
    if (!preset) return null;
    return {
      presetId: preset.id,
      presetName: preset.name,
      profileName: binding.profileName,
      deviceId: binding.deviceId,
      bandCount: preset.bands.length,
      preampDb: preset.preampDb,
      bands: preset.bands.map(band => ({...band}))
    };
  }

  let mutationQueue = Promise.resolve();
  function serializeMutation(work) {
    const next = mutationQueue.then(async () => {
      if (loading) await loading;
      return work();
    });
    mutationQueue = next.catch(() => {});
    return next;
  }

  async function persistStore(next, check) {
    if (next.presets.length > MAX_PEQ_PRESETS)
      throw peqError('ERR_PEQ_LIMIT', 'PEQ 预设数量超过 64 个上限。');
    serializeStore(next);
    if (persist) await write(file, next, check);
    saved = next;
  }

  return {
    get enabled() {return saved.enabled === true;},
    snapshot,
    activeBindingFor,
    load() {
      loading ||= (async () => {
        if (!persist) return;
        try {
          const raw = await fs.readFile(file);
          if (raw.length > MAX_PEQ_FILE_BYTES) throw peqError('ERR_PEQ_LIMIT', 'PEQ 预设文件超过 256 KiB 上限。');
          const value = JSON.parse(raw.toString('utf8'));
          if (!record(value) || value.version !== 1 || !Array.isArray(value.presets) || !Array.isArray(value.bindings))
            throw new TypeError('Invalid PEQ store.');
          if (value.presets.length > MAX_PEQ_PRESETS)
            throw peqError('ERR_PEQ_LIMIT', 'PEQ 预设数量超过 64 个上限。');
          const presets = value.presets.map(item => {
            const preset = validatePeqPreset(item);
            if (!preset.id) throw peqError('ERR_PEQ_INVALID', 'PEQ 预设缺少标识。');
            return preset;
          });
          const bindings = value.bindings.map(validatePeqBinding);
          saved = {version: 1, enabled: value.enabled === true, presets, bindings};
          serializeStore(saved);
        } catch (error) {
          saved = emptyStore();
          if (error.code !== 'ENOENT') onInvalid?.(error);
        }
      })();
      return loading;
    },
    list({deviceId = null, wasapi = false, featureEnabled = true} = {}) {
      const activeBinding = featureEnabled ? activeBindingFor(deviceId, wasapi) : null;
      const bindings = {};
      for (const item of saved.bindings) {
        bindings[item.deviceId] = {enabled: item.enabled === true, presetId: item.presetId ?? null, profileName: item.profileName || ''};
      }
      return {
        enabled: featureEnabled === true,
        globalEnabled: saved.enabled === true,
        selectedDeviceId: typeof deviceId === 'string' ? deviceId : null,
        selectedDeviceWasapi: wasapi === true,
        presets: snapshot().presets.map(preset => ({
          ...preset,
          compatibility: summarizePeqCompatibility(preset.bands, preset.preampDb)
        })),
        bindings,
        activeBinding: activeBinding ? {
          presetId: activeBinding.presetId,
          presetName: activeBinding.presetName,
          profileName: activeBinding.profileName,
          deviceId: activeBinding.deviceId,
          bandCount: activeBinding.bandCount,
          preampDb: activeBinding.preampDb
        } : null
      };
    },
    async savePreset(input, check) {
      const preset = validatePeqPreset(input);
      return serializeMutation(async () => {
        const next = snapshot();
        const id = preset.id && next.presets.some(item => item.id === preset.id) ? preset.id : (preset.id || randomUUID());
        const stored = {...preset, id};
        const index = next.presets.findIndex(item => item.id === id);
        if (index >= 0) next.presets[index] = stored;
        else {
          if (next.presets.length >= MAX_PEQ_PRESETS)
            throw peqError('ERR_PEQ_LIMIT', 'PEQ 预设数量超过 64 个上限。');
          next.presets.push(stored);
        }
        await persistStore({version: 1, enabled: next.enabled, presets: next.presets, bindings: next.bindings}, check);
        return stored;
      });
    },
    async deletePreset(presetId, check) {
      if (typeof presetId !== 'string' || !presetId) throw peqError('ERR_PEQ_INVALID', '请指定要删除的 PEQ 预设。');
      return serializeMutation(async () => {
        const next = snapshot();
        const presets = next.presets.filter(item => item.id !== presetId);
        if (presets.length === next.presets.length) throw peqError('ERR_PEQ_INVALID', '找不到要删除的 PEQ 预设。');
        const bindings = next.bindings.map(binding => binding.presetId === presetId
          ? {...binding, presetId: null, enabled: false} : binding);
        await persistStore({version: 1, enabled: next.enabled && bindings.some(item => item.enabled), presets, bindings}, check);
        return {deleted: true, presetId};
      });
    },
    async bindDevice(input, check) {
      const binding = validatePeqBinding(input);
      return serializeMutation(async () => {
        if (binding.presetId && !saved.presets.some(item => item.id === binding.presetId))
          throw peqError('ERR_PEQ_INVALID', '绑定的 PEQ 预设不存在。');
        if (binding.enabled && !binding.presetId)
          throw peqError('ERR_PEQ_INVALID', '启用 PEQ 时必须选择预设。');
        const next = snapshot();
        const bindings = next.bindings.filter(item => item.deviceId !== binding.deviceId);
        bindings.push(binding);
        const enabled = input.poolEnabled === true || bindings.some(item => item.enabled);
        await persistStore({version: 1, enabled, presets: next.presets, bindings}, check);
        return binding;
      });
    },
    async setEnabled(enabled, check) {
      return serializeMutation(async () => {
        const next = snapshot();
        await persistStore({version: 1, enabled: enabled === true, presets: next.presets, bindings: next.bindings}, check);
      });
    }
  };
}

module.exports = {createPeqPresets, validatePeqPreset, validatePeqBinding, MAX_PEQ_PRESETS, MAX_PEQ_FILE_BYTES};
