'use strict';

const RECOVERY_ACTIONS = Object.freeze([
  'restart-filtered',
  'resume-same-rate',
  'resume-bypass-filters',
  'keep-paused'
]);
const RECOVERY_ACTION_SET = new Set(RECOVERY_ACTIONS);

function buildPausedRecoveryOptions({
  pcmPolicy = null,
  supportedRates = null,
  reason = 'cross-rate',
  albumLoudnessBypassed = false
} = {}) {
  const sourceRate = pcmPolicy?.rate?.sourceRate ?? null;
  const crossRate = pcmPolicy?.rate?.quality != null;
  const supportsSameRate = Boolean(
    crossRate &&
    Number.isInteger(sourceRate) && sourceRate > 0 &&
    (!Array.isArray(supportedRates) || supportedRates.includes(sourceRate))
  );
  const options = [];
  options.push(Object.freeze({
    id: 'restart-filtered',
    label: '从当前曲目开头保留原处理重播',
    detail: '保留当前采样率、去加重与 PEQ 设定，从本曲起点重新开流。'
  }));
  if (supportsSameRate) {
    const albumNote = albumLoudnessBypassed ? '（同时临时关闭专辑响度归一化）' : '';
    options.push(Object.freeze({
      id: 'resume-same-rate',
      label: `本次按源率 (${(sourceRate / 1000).toFixed(1)} kHz) 继续`,
      detail: `仅本次关闭重采样${albumNote}，按源采样率重新核验峰值与检查点后从暂停位置继续，不改已保存偏好。`
    }));
  }
  options.push(Object.freeze({
    id: 'resume-bypass-filters',
    label: '本次旁路去加重与 PEQ 继续',
    detail: '仅本次从暂停位置直通继续播放，信号路径将标注已旁路；切歌自动恢复原设定。'
  }));
  options.push(Object.freeze({
    id: 'keep-paused',
    label: '保持暂停',
    detail: reason === 'cross-rate'
      ? '保留当前暂停位置与已释放的独占设备状态。'
      : '保留当前暂停位置与已释放状态，待稍后处理。'
  }));
  return Object.freeze(options);
}

function sanitizeRecoveryOptions(list) {
  if (!Array.isArray(list)) return null;
  const cleaned = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.id !== 'string' || !RECOVERY_ACTION_SET.has(item.id)) continue;
    if (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 160) continue;
    const entry = {id: item.id, label: item.label.trim()};
    if (typeof item.detail === 'string' && item.detail.trim()) entry.detail = item.detail.trim().slice(0, 320);
    cleaned.push(entry);
  }
  return cleaned.length ? cleaned : null;
}

function validateRecoverPausedPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('恢复参数必须为对象。'), {code: 'ERR_STILL_BAD_INPUT'});
  }
  const keys = Reflect.ownKeys(payload);
  if (keys.some(key => !['action', 'generation', 'holdGeneration'].includes(key))) {
    throw Object.assign(new Error('恢复参数包含不支持的字段。'), {code: 'ERR_STILL_BAD_INPUT'});
  }
  const action = Object.getOwnPropertyDescriptor(payload, 'action')?.value;
  if (typeof action !== 'string' || !RECOVERY_ACTION_SET.has(action)) {
    throw Object.assign(new Error('恢复动作无效。'), {code: 'ERR_STILL_BAD_INPUT'});
  }
  const result = {action};
  if (Object.hasOwn(payload, 'generation')) {
    const generation = Object.getOwnPropertyDescriptor(payload, 'generation')?.value;
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw Object.assign(new Error('播放代次参数无效。'), {code: 'ERR_STILL_BAD_INPUT'});
    }
    result.generation = generation;
  }
  if (Object.hasOwn(payload, 'holdGeneration')) {
    const holdGeneration = Object.getOwnPropertyDescriptor(payload, 'holdGeneration')?.value;
    if (!Number.isSafeInteger(holdGeneration) || holdGeneration < 1) {
      throw Object.assign(new Error('暂停代次参数无效。'), {code: 'ERR_STILL_BAD_INPUT'});
    }
    result.holdGeneration = holdGeneration;
  }
  return result;
}

module.exports = {
  RECOVERY_ACTIONS,
  buildPausedRecoveryOptions,
  sanitizeRecoveryOptions,
  validateRecoverPausedPayload
};
