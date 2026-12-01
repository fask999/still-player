'use strict';
const {contextBridge, ipcRenderer} = require('electron');
const channels = new Set([
  'app:bootstrap', 'app:openDataFolder', 'app:restoreInfo', 'app:exportDiagnostics',
  'app:safeOwnedExitStatus', 'app:safeOwnedExit',
  'backend:setupStatus', 'backend:setupBegin', 'backend:setupComplete', 'backend:setupCancel',
  'desktop:status', 'desktop:sleepTimer:set', 'desktop:sleepTimer:cancel',
  'dac:list', 'dac:prepare', 'dac:confirm', 'dac:revoke',
  'source:status', 'backend:retry',
  'library:list', 'library:import', 'library:refresh', 'library:remove', 'library:reveal',
  'playlist:create', 'playlist:rename', 'playlist:delete', 'playlist:addTracks', 'playlist:removeItem', 'playlist:moveItem',
  'player:state', 'player:context', 'player:spectrum', 'player:play', 'player:toggle', 'player:pause', 'player:stop', 'player:next', 'player:previous', 'player:seek', 'player:volume', 'player:order',
  'queue:list', 'queue:add', 'queue:remove', 'queue:clear', 'audio:outputs', 'audio:select', 'audio:details', 'audio:precisionPolicy',
  'audio:preferences', 'hifi:choose', 'hifi:analyze', 'hifi:album', 'hifi:compare', 'hifi:cancelAnalysis',
  'hifi:abxState', 'hifi:abxStart', 'hifi:abxPreview', 'hifi:abxAnswer', 'hifi:abxPause', 'hifi:abxFinish', 'hifi:abxCancel',
  'settings:get', 'settings:update', 'lyrics:resolve', 'lyrics:search', 'lyrics:preview', 'lyrics:bind', 'lyrics:import', 'lyrics:offset', 'lyrics:unbind'
]);
const events = new Set(['player', 'library', 'settings', 'source', 'error', 'backend-setup', 'desktop', 'cue-discovery']);
contextBridge.exposeInMainWorld('still', Object.freeze({
  async invoke(channel, payload = {}) {
    if (!channels.has(channel)) throw new Error('Unknown application command');
    const response = await ipcRenderer.invoke(channel, payload);
    if (!response || response.ok !== true) {
      const error = new Error(response?.error || 'Application command failed');
      if (typeof response?.code === 'string' && response.code) error.code = response.code;
      throw error;
    }
    return response.value;
  },
  on(channel, callback) {
    if (!events.has(channel) || typeof callback !== 'function') throw new Error('Invalid application event');
    const listener = (_event, value) => callback(value);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
}));
