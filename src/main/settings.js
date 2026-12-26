'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {createMediaFileReader} = require('./media-file-safety');
const {normalizeMusicBrainzContact} = require('./metadata-covers');
const {DESKTOP_DEFAULTS, HOTKEY_ACTIONS, mergeDesktopPreferences, validateDesktopPreference, validateDesktopPreferences} = require('./desktop-preferences');
const MAX_SETTINGS_BYTES = 256 * 1024;
const MAX_INVALID_BACKUPS = 3;

const DEFAULTS = Object.freeze({
  lyrics: Object.freeze({fontSize: 30, lineHeight: 1.75, translationSize: 18,
    showOriginal: true, showTranslation: true, onlineEnabled: true, cacheEnabled: true, preferredSource: 'lrclib'}),
  appearance: Object.freeze({reducedMotion: false, localView: 'albums', accentColor: '#A8B9FF', accentMode: 'none', theme: 'obsidian', showAudioSpecs: true, showWaveformSpine: false}),
  onlineCovers: Object.freeze({musicBrainzContact: ''}),
  library: Object.freeze({watchFolders: false}),
  desktop: DESKTOP_DEFAULTS
});
const RULES = {
  lyrics: {fontSize: [14, 72], lineHeight: [1, 3], translationSize: [10, 48],
    showOriginal: 'boolean', showTranslation: 'boolean', onlineEnabled: 'boolean', cacheEnabled: 'boolean', preferredSource: ['lrclib']},
  appearance: {reducedMotion: 'boolean', localView: ['library', 'albums', 'artists', 'playlists'], accentColor: 'hexColor', accentMode: ['none', 'color'], theme: ['obsidian', 'warm-studio', 'paper-light'], showAudioSpecs: 'boolean', showWaveformSpine: 'boolean'},
  library: {watchFolders: 'boolean'},
  onlineCovers: {musicBrainzContact: 'musicBrainzContact'}
};
const clone = value => JSON.parse(JSON.stringify(value));
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function parseSettingValue(rule, value) {
  const contact = rule === 'musicBrainzContact' ? normalizeMusicBrainzContact(value) : '';
  const valid = rule === 'musicBrainzContact' ? value === '' || Boolean(contact) : rule === 'hexColor' ? typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value) : typeof rule === 'string' ? typeof value === rule :
    typeof rule[0] === 'number' ? typeof value === 'number' && Number.isFinite(value) && value >= rule[0] && value <= rule[1] : rule.includes(value);
  if (!valid) return {valid: false, value: undefined};
  return {valid: true, value: rule === 'musicBrainzContact' ? contact : rule === 'hexColor' ? value.toUpperCase() : value};
}
function mergeSettings(current, patch) {
  if (!isRecord(patch)) throw new Error('Settings patch must be an object');
  const result = clone(current);
  for (const [section, values] of Object.entries(patch)) {
    if (section === 'desktop') {
      result.desktop = mergeDesktopPreferences(result.desktop, values);
      continue;
    }
    if (!Object.hasOwn(RULES, section) || !isRecord(values)) throw new Error(`Unknown settings section: ${section}`);
    result[section] ||= clone(DEFAULTS[section]);
    for (const [key, value] of Object.entries(values)) {
      const rule = RULES[section][key];
      if (!Object.hasOwn(RULES[section], key)) throw new Error(`Unknown setting: ${section}.${key}`);
      const parsed = parseSettingValue(rule, value);
      if (!parsed.valid) throw new Error(`Invalid setting: ${section}.${key}`);
      result[section][key] = parsed.value;
    }
  }
  if (!result.lyrics.showOriginal && !result.lyrics.showTranslation) throw new Error('Keep original lyrics or translation visible');
  return result;
}
function loadSettings(raw) {
  if (!isRecord(raw)) throw new Error('Settings root must be an object');
  const result = clone(DEFAULTS);
  for (const [section, values] of Object.entries(raw)) {
    if (!isRecord(values)) continue;
    if (section === 'desktop') {
      const seenHotkeys = new Set();
      const hotkeyKeys = new Set(Object.values(HOTKEY_ACTIONS));
      for (const [key, value] of Object.entries(values)) {
        try {
          const normalized = validateDesktopPreference(key, value);
          if (hotkeyKeys.has(key) && normalized) {
            if (seenHotkeys.has(normalized)) continue;
            seenHotkeys.add(normalized);
          }
          result.desktop[key] = normalized;
        } catch {}
      }
      continue;
    }
    if (!Object.hasOwn(RULES, section)) continue;
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(RULES[section], key)) continue;
      const parsed = parseSettingValue(RULES[section][key], value);
      if (parsed.valid) result[section][key] = parsed.value;
    }
  }
  if (!result.lyrics.showOriginal && !result.lyrics.showTranslation) result.lyrics.showOriginal = true;
  return result;
}
function createSettingsService({dataDir, persistUIState = true}) {
  const file = path.join(dataDir, 'settings.json');
  const reader = createMediaFileReader();
  let value = clone(DEFAULTS);
  let pending = Promise.resolve();
  let closed = false;
  let readOnly = !persistUIState;
  async function pruneInvalidBackups() {
    try {
      const entries = (await fs.readdir(dataDir))
        .filter(name => /^settings\.json\.invalid-\d+$/.test(name))
        .sort();
      while (entries.length > MAX_INVALID_BACKUPS) {
        await fs.unlink(path.join(dataDir, entries.shift())).catch(() => {});
      }
    } catch {}
  }
  return {
    async initialize() {
      if (persistUIState) await fs.mkdir(dataDir, {recursive: true});
      try {
        const {bytes} = await reader.read(file, {maxBytes: MAX_SETTINGS_BYTES});
        value = loadSettings(JSON.parse(bytes.toString('utf8')));
      } catch (error) {
        if (persistUIState && error.code !== 'ENOENT') {
          // Retain an unreadable file for inspection; if backup fails, enter read-only mode so it is never overwritten.
          try {
            const backup = `${file}.invalid-${Date.now()}`;
            await fs.copyFile(file, backup);
            await pruneInvalidBackups();
          } catch {
            readOnly = true;
          }
        }
      }
      return clone(value);
    },
    get() { return clone(value); },
    update(patch) {
      if (closed) return Promise.reject(new Error('Settings service has been closed'));
      if (readOnly) return Promise.reject(new Error('Settings file is read-only after a backup failure'));
      // A caller cannot change a queued patch while another disk write is pending.
      try {
        if (!isRecord(patch)) throw new Error('Settings patch sections must be objects');
        if (Object.hasOwn(patch, 'desktop')) validateDesktopPreferences(Object.getOwnPropertyDescriptor(patch, 'desktop')?.value, {partial: true});
        if (Object.values(patch).some(section => !isRecord(section))) throw new Error('Settings patch sections must be objects');
        patch = structuredClone(patch);
      }
      catch (error) { return Promise.reject(error); }
      const operation = pending.then(async () => {
        const next = mergeSettings(value, patch);
        const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        let handle;
        try {
          handle = await fs.open(temp, 'wx');
          await handle.writeFile(JSON.stringify(next, null, 2), 'utf8');
          await handle.sync();
          await handle.close(); handle = null;
          await fs.rename(temp, file);
        } finally {await handle?.close().catch(() => {}); await fs.unlink(temp).catch(() => {});}
        value = next;
        return clone(value);
      });
      pending = operation.catch(() => {});
      return operation;
    },
    async close() { closed = true; await pending; }
  };
}
module.exports = {DEFAULTS, mergeSettings, loadSettings, createSettingsService};
