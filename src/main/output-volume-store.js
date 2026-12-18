'use strict';

const path = require('node:path');
const {createMediaFileReader} = require('./media-file-safety');
const {validOutputId, validVolume} = require('./gstreamer-protocol');
const {errorWith} = require('./transport-primitives');

const DEFAULT_VOLUME = 0.2;
const initial = Object.freeze({volume: DEFAULT_VOLUME, limit: 1});
const validLimit = value => validVolume(value) && value >= 0.05;
const validProfile = value => validVolume(value?.volume) && validLimit(value.limit);

// All mutations (including legacy binding) run in the engine's transport lane.
function createOutputVolumeStore({dataDir, persist, writePreference, report}) {
  const file = path.join(dataDir, 'gstreamer-volume.json');
  const profiles = new Map();
  let legacy, dirtyMigration = false;
  const get = id => profiles.get(id) || initial;
  async function load() {
    if (!persist) return;
    try {
      const {bytes} = await createMediaFileReader().read(file, {maxBytes: 4 * 1024 * 1024});
      const raw = JSON.parse(bytes.toString('utf8'));
      if (raw?.version === 1 && validVolume(raw.volume)) {legacy = raw.volume; return;}
      if (raw?.version !== 2 || !validProfile(raw.default) || !Array.isArray(raw.devices)) throw new TypeError();
      const seen = new Set(['default']);
      for (const row of raw.devices) {
        if (!validProfile(row) || !validOutputId(row.id) || seen.has(row.id)) throw new TypeError();
        seen.add(row.id);
      }
      profiles.set('default', {volume: raw.default.volume, limit: raw.default.limit});
      for (const {id, volume, limit} of raw.devices) profiles.set(id, {volume, limit});
    } catch (error) {
      if (error.code !== 'ENOENT') report({kind: 'gstreamer-error', code: 'STILL_VOLUME_PREFERENCE_INVALID', message: '无法读取已保存的本地播放音量。'});
    }
  }
  async function save() {
    if (!persist) return;
    const devices = [];
    for (const [id, profile] of profiles) if (id !== 'default') devices.push({id, ...profile});
    try {
      await writePreference(file, {version: 2, default: get('default'), devices});
      dirtyMigration = false;
    } catch {
      const error = errorWith('STILL_VOLUME_PREFERENCE_WRITE_FAILED', '无法保存本地播放音量。');
      report({kind: 'gstreamer-error', code: error.code, message: error.message});
      throw error;
    }
  }
  return {
    load, get,
    get pendingMigration() {return legacy !== undefined || dirtyMigration;},
    async migrate(confirmedId) {
      if (legacy !== undefined) {
        if (confirmedId) profiles.set(confirmedId, {volume: legacy, limit: 1});
        legacy = undefined; dirtyMigration = true;
      }
      // Never leave a v1 value on disk when committing a different endpoint.
      if (dirtyMigration) await save();
    },
    async set(id, volume, limit) {
      if (!validOutputId(id) || !validVolume(volume) || !validLimit(limit)) throw new TypeError('设备音量配置无效。');
      if (legacy !== undefined) {legacy = undefined; dirtyMigration = true;}
      // A failed disk write must not undo an acknowledged attenuation.
      profiles.set(id, {volume, limit});
      await save();
    }
  };
}

module.exports = {createOutputVolumeStore, DEFAULT_VOLUME, validLimit};
