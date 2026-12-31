'use strict';
const {contextBridge, ipcRenderer, webUtils} = require('electron');
const channels = new Set([
  'app:bootstrap', 'app:openDataFolder', 'app:restoreInfo', 'app:exportDiagnostics',
  'app:safeOwnedExitStatus', 'app:safeOwnedExit',
  'desktop:status', 'desktop:sleepTimer:set', 'desktop:sleepTimer:cancel',
  'source:status', 'backend:retry',
  'library:list', 'library:quality', 'library:continuityPreview', 'library:requestCovers', 'library:import', 'library:refresh', 'library:remove', 'library:reveal',
  'library:watchStatus', 'library:relocatePreview', 'library:relocateApply', 'edition:listOverrides', 'edition:updateOverride', 'library:setPreEmphasisOverride',
  'journal:list', 'journal:save', 'journal:delete', 'journal:export', 'journal:mark', 'journal:replay',
  'playlist:importM3U8', 'playlist:exportM3U8', 'playlist:create', 'playlist:rename', 'playlist:delete', 'playlist:addTracks', 'playlist:removeItem', 'playlist:moveItem',
  'player:resumeBookmark', 'player:endLatch', 'player:abLoop', 'player:recoverPaused',
  'player:state', 'player:context', 'player:spectrum', 'player:play', 'player:toggle', 'player:pause', 'player:stop', 'player:next', 'player:previous', 'player:seek', 'player:volume', 'player:order',
  'queue:list', 'queue:add', 'queue:remove', 'queue:clear', 'audio:outputs', 'audio:select', 'audio:details', 'audio:precisionPolicy',
  'audio:preferences', 'audio:peqList', 'audio:peqSave', 'audio:peqImportFile',
  'hifi:choose', 'hifi:analyze', 'hifi:album', 'hifi:compare', 'hifi:cancelAnalysis', 'hifi:exportReport',
  'hifi:getWaveform', 'hifi:cancelWaveform', 'hifi:batchStart', 'hifi:batchState', 'hifi:batchCancel',
  'hifi:abxState', 'hifi:abxStart', 'hifi:abxPreview', 'hifi:abxAnswer', 'hifi:abxPause', 'hifi:abxFinish', 'hifi:abxCancel',
  'settings:get', 'settings:update', 'lyrics:resolve', 'lyrics:search', 'lyrics:preview', 'lyrics:bind', 'lyrics:import', 'lyrics:offset', 'lyrics:unbind'
]);
const events = new Set(['player', 'library', 'settings', 'source', 'error', 'desktop', 'cue-discovery']);
function unwrapIpcResponse(response) {
  if (!response || response.ok !== true) {
    if (response?.code === 'ERR_PCM_COMBINATION_UNVERIFIED') {
      return {
        ok: false,
        code: response.code,
        error: response.error || 'Application command failed',
        choices: Array.isArray(response.choices)
          ? response.choices.map(item => ({
              id: item.id,
              label: item.label,
              ...(typeof item.detail === 'string' ? {detail: item.detail} : {})
            }))
          : [],
        ...(Number.isSafeInteger(response.generation) && response.generation >= 0
          ? {generation: response.generation}
          : {})
      };
    }
    if (response?.code === 'PCM_SEEK_REOPEN_REQUIRED' && Array.isArray(response?.recoveryOptions) && response.recoveryOptions.length) {
      return {
        ok: false,
        code: response.code,
        error: response.error || 'Application command failed',
        recoveryOptions: response.recoveryOptions
          .filter(item => item && typeof item.id === 'string' && typeof item.label === 'string')
          .map(item => ({
            id: item.id,
            label: item.label,
            ...(typeof item.detail === 'string' ? {detail: item.detail} : {})
          })),
        ...(Number.isSafeInteger(response.holdGeneration) && response.holdGeneration >= 1
          ? {holdGeneration: response.holdGeneration}
          : {}),
        ...(Number.isSafeInteger(response.generation) && response.generation >= 0
          ? {generation: response.generation}
          : {})
      };
    }
    const error = new Error(response?.error || 'Application command failed');
    if (typeof response?.code === 'string' && response.code) error.code = response.code;
    throw error;
  }
  return response.value;
}
contextBridge.exposeInMainWorld('still', Object.freeze({
  async invoke(channel, payload = {}) {
    if (!channels.has(channel)) throw new Error('Unknown application command');
    return unwrapIpcResponse(await ipcRenderer.invoke(channel, payload));
  },
  async importDroppedFiles(files) {
    if (typeof webUtils?.getPathForFile !== 'function') {
      throw new Error('当前运行环境不支持拖放文件导入。');
    }
    const list = Array.isArray(files)
      ? files
      : (files && typeof files.length === 'number' ? Array.from(files) : []);
    if (list.length > 5000) throw new Error('单次拖放导入的文件数量过多。');
    const paths = [];
    for (const file of list) {
      if (!file || typeof file !== 'object') continue;
      let filePath = '';
      try { filePath = webUtils.getPathForFile(file); } catch { filePath = ''; }
      if (typeof filePath === 'string' && filePath.trim()) paths.push(filePath);
    }
    if (!paths.length) throw new Error('未检测到可导入的本地文件。');
    return unwrapIpcResponse(await ipcRenderer.invoke('library:importDropped', {paths}));
  },
  on(channel, callback) {
    if (!events.has(channel) || typeof callback !== 'function') throw new Error('Invalid application event');
    const listener = (_event, value) => callback(value);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
}));
