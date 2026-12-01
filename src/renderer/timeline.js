'use strict';
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.StillModules ||= []).push({name: 'timeline', create: () => api});
})(typeof globalThis === 'object' ? globalThis : this, function () {
  function effectiveTime(positionSeconds, offsetMs) {
    const audio = Number.isFinite(Number(positionSeconds)) ? Number(positionSeconds) * 1000 : 0;
    const offset = Number.isFinite(Number(offsetMs)) ? Number(offsetMs) : 0;
    return audio - offset;
  }
  const lineIndexCache = new WeakMap();
  function parseTimestamp(raw) {
    if (raw == null || (typeof raw === 'string' && !raw.trim())) return NaN;
    return Number(raw);
  }
  function isLineActive(line, now) {
    const end = parseTimestamp(line?.endMs);
    return !Number.isFinite(end) || now < end;
  }
  function getLineIndexMeta(lines) {
    let meta = lineIndexCache.get(lines);
    if (meta && meta.length === lines.length) return meta;
    const starts = [], indices = [], prefixMaxEnd = [];
    let sorted = true, prev = -Infinity, maxEnd = -Infinity;
    for (let i = 0; i < lines.length; i++) {
      const start = parseTimestamp(lines[i]?.startMs);
      if (!Number.isFinite(start)) continue;
      if (start < prev) sorted = false;
      prev = start;
      const endVal = parseTimestamp(lines[i]?.endMs);
      const effectiveEnd = Number.isFinite(endVal) ? endVal : Infinity;
      maxEnd = Math.max(maxEnd, effectiveEnd);
      starts.push(start);
      indices.push(i);
      prefixMaxEnd.push(maxEnd);
    }
    meta = {length: lines.length, sorted, starts, indices, prefixMaxEnd};
    lineIndexCache.set(lines, meta);
    return meta;
  }
  function lineIndex(lines, positionSeconds, offsetMs) {
    if (!Array.isArray(lines) || !lines.length) return -1;
    const now = effectiveTime(positionSeconds, offsetMs);
    const meta = lines.length > 16 ? getLineIndexMeta(lines) : null;
    if (meta?.sorted) {
      const {starts, indices, prefixMaxEnd} = meta;
      let lo = 0, hi = starts.length - 1, ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= now) { ans = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      if (ans < 0) return -1;
      if (isLineActive(lines[indices[ans]], now)) return indices[ans];
      for (let k = ans - 1; k >= 0 && prefixMaxEnd[k] > now; k--) {
        if (isLineActive(lines[indices[k]], now)) return indices[k];
      }
      return -1;
    } else {
      let found = -1, bestStart = -Infinity;
      for (let i = 0; i < lines.length; i++) {
        const start = parseTimestamp(lines[i]?.startMs);
        if (Number.isFinite(start) && start <= now && isLineActive(lines[i], now) && (found < 0 || start >= bestStart)) { found = i; bestStart = start; }
      }
      return found;
    }
  }
  function wordProgress(word, positionSeconds, offsetMs) {
    const start = Number(word?.startMs), end = Number(word?.endMs);
    if (word?.startMs == null || word?.endMs == null || (typeof word.startMs === 'string' && !word.startMs.trim()) || (typeof word.endMs === 'string' && !word.endMs.trim()) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    return Math.max(0, Math.min(1, (effectiveTime(positionSeconds, offsetMs) - start) / (end - start)));
  }
  function seekPosition(line, offsetMs) {
    const start = Number(line?.startMs), offset = Number(offsetMs);
    if (line?.startMs == null || (typeof line.startMs === 'string' && !line.startMs.trim()) || !Number.isFinite(start)) return null;
    return Math.max(0, (start + (Number.isFinite(offset) ? offset : 0)) / 1000);
  }
  return {effectiveTime, lineIndex, wordProgress, seekPosition};
});
