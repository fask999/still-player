'use strict';

/* Code-native materials. The scene only displays library data; it never owns audio. */
(() => {
  const DEFAULT_ACCENT = '#A8B9FF';
  const PRESETS = [['月白', '#C7D1E1'], ['鸢尾', DEFAULT_ACCENT], ['冰川', '#83D7E8'], ['青瓷', '#92D5BC'], ['香槟', '#E5C49B'], ['珊瑚', '#F2A89D'], ['蔷薇', '#E3A7CB'], ['紫雾', '#C4AEF3']];
  const normalize = value => typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value) ? value.toUpperCase() : null;
  function layoutMode(width, height) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 'wide';
    return height >= width ? 'portrait' : width <= 720 ? 'compact' : 'wide';
  }
  const rgb = value => [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16));
  const hex = values => '#' + values.map(value => Math.round(value).toString(16).padStart(2, '0')).join('').toUpperCase();
  function luminance(value) {
    const linear = rgb(value).map(channel => { const c = channel / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
    return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
  }
  function contrast(first, second) { const a = luminance(first), b = luminance(second); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); }
  function deriveAccent(value, surface = 'dark') {
    const raw = normalize(value) || DEFAULT_ACCENT, components = rgb(raw);
    let readable = raw;
    if (surface === 'light') {
      for (let step = 1; contrast(readable, '#F4F2ED') < 4.5 && step <= 100; step++) readable = hex(components.map(c => c * (1 - step / 100)));
    } else {
      // Conservative upper bound for the composited dark glass surfaces.
      for (let step = 1; contrast(readable, '#465161') < 4.5 && step <= 100; step++) readable = hex(components.map(c => c + (255 - c) * step / 100));
    }
    const ink = surface === 'light'
      ? (contrast(readable, '#FFFFFF') >= 4.5 ? '#FFFFFF' : '#141822')
      : (contrast(raw, '#11151D') >= 4.5 ? '#11151D' : contrast(raw, '#FFFFFF') >= 4.5 ? '#FFFFFF' : '#000000');
    return {raw, readable, ink, rgb: components.join(', '), readableRgb: rgb(readable).join(', ')};
  }
  function createAccentController({initial = DEFAULT_ACCENT, initialMode = 'color', save, paint, onCommit = () => {}, onError = () => {}}) {
    let committed = normalize(initial) || DEFAULT_ACCENT, draft = committed, committedMode = initialMode === 'none' ? 'none' : 'color', draftMode = committedMode, sequence = 0, pending = null, running = null;
    function preview(value, mode = draftMode) { const color = normalize(value); if (!color || !['none', 'color'].includes(mode)) return false; sequence++; draft = color; draftMode = mode; paint(color, mode); return true; }
    async function drain() {
      if (running) return;
      while (pending) {
        const intent = pending; pending = null; running = intent;
        let result = null;
        try { result = await save(intent.color, intent.mode); } catch { /* Restore both confirmed appearance fields. */ }
        const color = normalize(result?.appearance?.accentColor);
        if (color) { committed = color; committedMode = result.appearance.accentMode === 'none' ? 'none' : 'color'; onCommit(color, result, committedMode); }
        if (intent.sequence === sequence) { draft = committed; draftMode = committedMode; paint(committed, committedMode); if (!color) onError(); }
        running = null;
      }
    }
    return {
      preview,
      commit(value, mode = draftMode) { if (!preview(value, mode)) return false; pending = {color: draft, mode: draftMode, sequence}; void drain(); return true; },
      commitMode(mode) { const color = (pending || running)?.color || committed; if (!preview(color, mode)) return false; pending = {color: draft, mode: draftMode, sequence}; void drain(); return true; },
      receive(value, mode = 'color') { const color = normalize(value) || DEFAULT_ACCENT; mode = mode === 'none' ? 'none' : 'color'; if (!running && !pending) { const editing = draft !== committed || draftMode !== committedMode; committed = color; committedMode = mode; if (!editing) { draft = color; draftMode = mode; paint(color, mode); } } },
      cancelPreview() { const intent = pending || running; sequence = intent ? intent.sequence : sequence + 1; draft = intent?.color || committed; draftMode = intent?.mode || committedMode; paint(draft, draftMode); },
      snapshot: () => ({committed, draft, busy: !!running || !!pending}),
      snapshotTheme: () => ({committed: {accentColor: committed, accentMode: committedMode}, draft: {accentColor: draft, accentMode: draftMode}, busy: !!running || !!pending})
    };
  }
  function createBackdropController({load, commit, clear, settle = () => {}}) {
    let revision = 0, desiredKey = '', desiredUrl = '', activeUrl = '', failedUrl = '', reduced = false;
    const pending = new Map();
    function decoded(url) {
      if (!pending.has(url)) {
        const task = Promise.resolve().then(() => load(url)); pending.set(url, task);
        task.then(() => { if (pending.get(url) === task) pending.delete(url); }, () => { if (pending.get(url) === task) pending.delete(url); });
      }
      return pending.get(url);
    }
    return {
      update({key = '', url = '', reducedMotion = false, retry = false}) {
        reduced = !!reducedMotion;
        if (reduced) settle();
        if (key === desiredKey && url === desiredUrl && !(retry && url && url === failedUrl)) return;
        desiredKey = key; desiredUrl = url;
        const token = ++revision; failedUrl = '';
        if (!url) { activeUrl = ''; clear({immediate: reduced}); return; }
        if (url === activeUrl) return;
        decoded(url).then(image => {
          if (token !== revision || key !== desiredKey || url !== desiredUrl) return;
          activeUrl = url; commit(image, {url, immediate: reduced});
        }, () => {
          if (token !== revision || key !== desiredKey || url !== desiredUrl) return;
          activeUrl = ''; failedUrl = url; clear({immediate: reduced});
        });
      },
      snapshot: () => ({key: desiredKey, desiredUrl, activeUrl, failedUrl, reducedMotion: reduced})
    };
  }
  function createSleeveGesture({commit, preview = () => {}, now = () => Date.now()}) {
    let active = null, suppressUntil = 0;
    const reset = suppress => { if (suppress) suppressUntil = now() + 400; active = null; preview(0, false); };
    return {
      start({pointerId, x, y, width, key, primary = true, button = 0}) {
        if (!primary || button !== 0 || !key || !(width > 0)) { reset(!!active); return false; }
        suppressUntil = 0; active = {pointerId, x, y, width, key, dx: 0, dy: 0, axis: null}; return true;
      },
      move({pointerId, x, y}) {
        if (!active || active.pointerId !== pointerId) return false;
        const dx = x - active.x, dy = y - active.y; active.dx = dx; active.dy = dy;
        if (!active.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= 9) {
          if (Math.abs(dy) > Math.abs(dx) * 1.15) active.axis = 'vertical';
          else if (Math.abs(dx) > Math.abs(dy) * 1.3) active.axis = 'horizontal';
        }
        if (active.axis !== 'horizontal') return false;
        preview(Math.max(-active.width * .22, Math.min(active.width * .22, dx)) * .65, true); return true;
      },
      end({pointerId, key}) {
        if (!active || active.pointerId !== pointerId) return false;
        const state = active, dragged = Math.max(Math.abs(state.dx), Math.abs(state.dy)) >= 9;
        const accepted = key === state.key && state.axis === 'horizontal' && Math.abs(state.dx) >= Math.max(48, state.width * .13) && Math.abs(state.dx) >= Math.abs(state.dy) * 1.3;
        reset(dragged);
        if (accepted) commit(state.dx < 0 ? 'next' : 'previous', state.key);
        return accepted;
      },
      cancel() { reset(!!active && Math.max(Math.abs(active.dx), Math.abs(active.dy)) >= 9); },
      cancelIfChanged(key) { if (active && active.key !== key) this.cancel(); },
      consumeClick(detail = 1) { if (detail > 0 && now() < suppressUntil) { suppressUntil = 0; return true; } return false; },
      snapshot: () => active && {...active}
    };
  }
  const SPECTRUM_BANDS = 48;
  const ZERO_LEVELS = Object.freeze(Array(SPECTRUM_BANDS).fill(0));
  const SPECTRUM_ATTACK_MS = 48, SPECTRUM_RELEASE_MS = 180, SPECTRUM_SNAP = .004;
  const SPECTRUM_FADE_MS = 80, SPECTRUM_GAP_MS = 100;
  function createSpectrumController({paint, now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout,
    requestFrame = callback => schedule(callback, 16), cancelFrame = cancel}) {
    let player = null, key = null, epoch = 0, stream = null, sequence = -1, deadline = 0, disposed = false;
    let target = null, shown = ZERO_LEVELS, expiry = null, animation = null, lastDrawAt = null, fadeAt = 0, flatAt = 0;
    const retired = new Set(), lifetimes = new Map();
    function identity(value) {
      const trackId = value?.currentTrackId || value?.currentTrack?.id;
      if (value?.source !== 'local' || value.available !== true || value.state !== 'playing' || value.volume === 0 ||
          typeof trackId !== 'string' || !trackId || !Number.isSafeInteger(value.generation) || value.generation < 0) return null;
      return JSON.stringify([trackId, value.generation]);
    }
    function setExpiry(at, time) {
      if (expiry) cancel(expiry.id);
      flatAt = at;
      const pending = {};
      expiry = pending;
      pending.id = schedule(() => { if (expiry === pending) resetDisplay(); }, at - time);
    }
    function cancelDrawing() {
      if (animation) cancelFrame(animation.id);
      animation = null;
      lastDrawAt = null;
    }
    function wake() {
      if (shown === ZERO_LEVELS && !target?.some(level => level > 0)) { cancelDrawing(); return; }
      if (animation) return;
      lastDrawAt ??= now();
      const pending = {};
      animation = pending;
      pending.id = requestFrame(() => {
        if (animation !== pending) return;
        animation = null;
        draw();
      });
    }
    function draw() {
      const time = now();
      if (time >= flatAt) { resetDisplay(); return; }
      let levels;
      if (time >= fadeAt) {
        const denom = flatAt - Math.max(lastDrawAt, fadeAt);
        const scale = denom > 0 ? Math.max(0, Math.min(1, (flatAt - time) / denom)) : 0;
        levels = shown.map(level => level * scale);
      } else {
        const elapsed = Math.max(0, time - lastDrawAt);
        const attack = 1 - Math.exp(-elapsed / SPECTRUM_ATTACK_MS);
        const release = 1 - Math.exp(-elapsed / SPECTRUM_RELEASE_MS);
        levels = shown.map((level, index) => {
          const end = target[index], delta = end - level;
          const next = level + delta * (delta > 0 ? attack : release);
          return Math.abs(end - next) <= SPECTRUM_SNAP ? end : next;
        });
      }
      lastDrawAt = time;
      if (levels.some((level, index) => level !== shown[index])) {
        shown = levels.some(level => level > 0) ? levels : ZERO_LEVELS;
        paint(shown === ZERO_LEVELS ? null : shown);
      }
      wake();
    }
    function releaseTarget() {
      const time = now();
      if (expiry && time >= flatAt) resetDisplay();
      if (!target) return false;
      if (shown === ZERO_LEVELS) { resetDisplay(); return false; }
      // A gap can shorten the existing horizon, but can never extend it.
      target = null;
      fadeAt = Math.min(fadeAt, time);
      setExpiry(Math.min(flatAt, time + SPECTRUM_GAP_MS), time);
      wake();
      return false;
    }
    function resetDisplay() {
      if (expiry) cancel(expiry.id);
      expiry = null;
      target = null;
      cancelDrawing();
      if (shown !== ZERO_LEVELS) { shown = ZERO_LEVELS; paint(null); }
    }
    return {
      updatePlayer(value) {
        if (disposed) return;
        const next = identity(value); player = value;
        if (next !== key) { resetDisplay(); key = next; epoch++; stream = null; sequence = -1; deadline = 0; retired.clear(); }
      },
      owner: () => epoch,
      eligible: () => key !== null,
      receive(frame, {owner, rttMs = 0} = {}) {
        if (!key || owner !== epoch) return false;
        if (frame?.available !== true || frame.status !== 'running') return releaseTarget();
        if (frame.source !== 'local' || frame.trackId !== (player.currentTrackId || player.currentTrack?.id) || frame.generation !== player.generation) return releaseTarget();
        const basic = frame.schemaVersion === 1 && frame.units === 'dBFS' && frame.floorDbfs === -100 && frame.ceilingDbfs === 0 && frame.calibration === 'rms-full-scale-1' && frame.fftSize === 4096 && frame.window === 'hann-periodic' && Number.isFinite(frame.analyzedSampleRate) && frame.analyzedSampleRate > 0 && Number.isInteger(frame.channels) && frame.channels > 0 && typeof frame.streamId === 'string' && /^[a-f0-9]{64}$/.test(frame.streamId) && Number.isSafeInteger(frame.sequence) && frame.sequence >= 0 && Number.isFinite(frame.ageMs) && frame.ageMs >= 0 && Number.isFinite(rttMs) && rttMs >= 0 && Array.isArray(frame.bands) && frame.bands.length === SPECTRUM_BANDS;
        if (!basic) return releaseTarget();
        if (retired.has(frame.streamId)) return false;
        const prior = lifetimes.get(frame.streamId);
        if (prior && frame.sequence <= prior.sequence) { if (stream === frame.streamId && now() >= prior.deadline) return releaseTarget(); return false; }
        let previousLow = -1;
        const levels = [];
        for (const band of frame.bands) {
          if (!band || !Number.isFinite(band.lowHz) || !Number.isFinite(band.highHz) || band.lowHz < 0 || band.highHz <= band.lowHz || band.lowHz <= previousLow || !Number.isFinite(band.dbfs) || typeof band.hasBins !== 'boolean') return releaseTarget();
          previousLow = band.lowHz;
          levels.push(band.hasBins ? Math.max(0, Math.min(1, (band.dbfs + 100) / 100)) : 0);
        }
        if (stream && stream !== frame.streamId) { retired.add(stream); while (retired.size > 32) retired.delete(retired.values().next().value); }
        stream = frame.streamId; sequence = frame.sequence;
        const remaining = 250 - frame.ageMs - rttMs, time = now();
        const sampleDeadline = time + Math.max(0, remaining);
        lifetimes.delete(stream); lifetimes.set(stream, {sequence, deadline: sampleDeadline}); while (lifetimes.size > 32) lifetimes.delete(lifetimes.keys().next().value);
        if (!(remaining > 0)) return releaseTarget();
        if (expiry && time >= flatAt) resetDisplay();
        deadline = sampleDeadline;
        target = levels;
        // Keep part of short-lived valid samples available for attack.
        fadeAt = deadline - Math.min(SPECTRUM_FADE_MS, remaining / 2);
        setExpiry(deadline, time);
        wake();
        return true;
      },
      dispose() {
        if (disposed) return;
        disposed = true; resetDisplay(); player = null; key = null; epoch++; retired.clear(); lifetimes.clear();
      },
      snapshot: () => ({eligible: key !== null, fresh: target !== null && now() < deadline, visible: shown !== ZERO_LEVELS, streamId: stream, sequence, deadline, owner: epoch})
    };
  }

  function contextNeighbors(player, context) {
    if (!context || context.status !== 'ready' || context.source !== player.source || player.source !== 'local' || !context.contextId || !Number.isInteger(context.currentIndex) || !Array.isArray(context.items)) return null;
    if (Number.isInteger(context.generation) && Number.isInteger(player.generation) && context.generation !== player.generation) return null;
    if (context.currentIndex < 0 || !context.items.every(item => item && Number.isInteger(item.index) && item.index >= 0 && typeof item.key === 'string' && item.key) || new Set(context.items.map(item => item.index)).size !== context.items.length || new Set(context.items.map(item => item.key)).size !== context.items.length) return null;
    const byIndex = new Map(context.items.map(item => [item.index, item]));
    if (!byIndex.has(context.currentIndex)) return null;
    const result = {contextId: context.contextId, currentIndex: context.currentIndex, canNavigate: context.capabilities?.predictNeighbors === true};
    for (const [side, offset] of [['previous', -1], ['next', 1], ['previousOuter', -2], ['nextOuter', 2]]) {
      const item = byIndex.get(context.currentIndex + offset);
      result[side] = item || null;
    }
    return result;
  }
  const WAVEFORM_MAX_BINS = 1024;
  const WAVEFORM_BYTES_PER_BIN = 12;
  const WAVEFORM_MAX_BYTES = 16384;
  const WAVEFORM_MAX_BASE64_CHARS = Math.ceil(WAVEFORM_MAX_BYTES / 3) * 4;
  const WAVEFORM_CACHE_MAX_ENTRIES = 3;
  const WAVEFORM_CACHE_MAX_BYTES = 49152;
  const WAVEFORM_POLL_DELAYS_MS = Object.freeze([180, 300, 500, 1000]);
  const WAVEFORM_MAX_PENDING_MS = 120000;
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  function sha256Hex(bytes) {
    const len = bytes.byteLength, bitLen = len * 8;
    const paddedLen = Math.ceil((len + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(paddedLen - 4, bitLen >>> 0, false);
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
        const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ ((~e) & g);
        const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
  }
  const WAVEFORM_ID_FIELDS = ['assetId', 'subsong', 'duration', 'sampleRate', 'bitsPerSample', 'channels', 'size', 'fileSize', 'mtime', 'mtimeMs', 'path'];
  function waveformTrackSignature(track) {
    if (!track || typeof track !== 'object') return '';
    return JSON.stringify(WAVEFORM_ID_FIELDS.map(f => {
      const v = track[f];
      return typeof v === 'number' ? (Number.isFinite(v) ? v : null) : (typeof v === 'string' || typeof v === 'boolean' ? v : null);
    }));
  }
  function waveformCacheKey(trackId, track) {
    if (typeof trackId !== 'string' || !trackId) return '';
    return `${trackId}\u0000${waveformTrackSignature(track)}`;
  }
  const B64_TABLE = new Int8Array(128).fill(-1);
  for (let i = 0; i < 64; i++) B64_TABLE['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.charCodeAt(i)] = i;
  function decodeBase64Strict(input, maxBytes = WAVEFORM_MAX_BYTES) {
    if (typeof input !== 'string' || input.length === 0 || (input.length & 3) !== 0 || input.length > Math.ceil(maxBytes / 3) * 4) return null;
    const len = input.length;
    let pad = 0;
    if (input.charCodeAt(len - 1) === 61) pad++;
    if (pad && input.charCodeAt(len - 2) === 61) pad++;
    const outLen = (len >> 2) * 3 - pad;
    if (outLen <= 0 || outLen > maxBytes) return null;
    const out = new Uint8Array(outLen);
    let o = 0;
    for (let i = 0; i < len; i += 4) {
      const c0 = input.charCodeAt(i), c1 = input.charCodeAt(i + 1);
      const c2 = input.charCodeAt(i + 2), c3 = input.charCodeAt(i + 3);
      if (c0 > 127 || c1 > 127 || c2 > 127 || c3 > 127) return null;
      const v0 = B64_TABLE[c0], v1 = B64_TABLE[c1];
      if (v0 < 0 || v1 < 0) return null;
      const isLast = i + 4 === len;
      const pad2 = isLast && pad === 2, pad1 = isLast && pad >= 1;
      const v2 = pad2 ? 0 : B64_TABLE[c2];
      const v3 = pad1 ? 0 : B64_TABLE[c3];
      if (v2 < 0 || v3 < 0) return null;
      if ((pad2 && (v1 & 0x0f) !== 0) || (pad1 && !pad2 && (v2 & 0x03) !== 0)) return null;
      const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      out[o++] = (triple >> 16) & 0xff;
      if (o < outLen) out[o++] = (triple >> 8) & 0xff;
      if (o < outLen) out[o++] = triple & 0xff;
    }
    return out;
  }
  function decodeWaveformSpine(payload) {
    if (!payload || typeof payload !== 'object' || payload.status !== 'ready') return null;
    const bins = payload.bins;
    if (!Number.isInteger(bins) || bins < 1 || bins > WAVEFORM_MAX_BINS) return null;
    const expectedBytes = bins * WAVEFORM_BYTES_PER_BIN;
    if (expectedBytes > WAVEFORM_MAX_BYTES) return null;
    if (typeof payload.dataBase64 !== 'string' || payload.dataBase64.length > WAVEFORM_MAX_BASE64_CHARS) return null;
    if (typeof payload.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(payload.sha256)) return null;
    const bytes = decodeBase64Strict(payload.dataBase64, expectedBytes);
    if (!bytes || bytes.byteLength !== expectedBytes) return null;
    if (sha256Hex(bytes) !== payload.sha256) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = new Float32Array(bins * 3);
    let maxAbs = 0;
    for (let i = 0; i < bins; i++) {
      const off = i * WAVEFORM_BYTES_PER_BIN;
      const min = view.getFloat32(off, true);
      const max = view.getFloat32(off + 4, true);
      const rms = view.getFloat32(off + 8, true);
      if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(rms) || min > max || rms < 0) return null;
      const base = i * 3;
      samples[base] = min;
      samples[base + 1] = max;
      samples[base + 2] = rms;
      const localMax = Math.max(Math.abs(min), Math.abs(max), rms);
      if (localMax > maxAbs) maxAbs = localMax;
    }
    return {
      bins,
      byteLength: expectedBytes,
      samples,
      maxAbs,
      hasSignal: maxAbs > 0,
      sha256: payload.sha256
    };
  }
  function isWaveformDsdTrack(track, player) {
    if (player?.dsdTransport) return true;
    const fmt = player?.signalPath?.source?.format;
    if (typeof fmt === 'string' && /^(?:dsd|dop)/i.test(fmt)) return true;
    if (typeof track?.codec === 'string' && /^(?:dsd|dsf|dff)/i.test(track.codec)) return true;
    if (typeof track?.path === 'string' && /\.(?:dsf|dff)$/i.test(track.path)) return true;
    return false;
  }
  function createWaveformSpineController({fetchWaveform, cancelWaveform = () => {}, onChange = () => {}, now = () => Date.now(),
    schedule = setTimeout, cancel = clearTimeout, maxEntries = WAVEFORM_CACHE_MAX_ENTRIES, maxBytes = WAVEFORM_CACHE_MAX_BYTES,
    pollDelaysMs = WAVEFORM_POLL_DELAYS_MS, pollMs, maxPendingMs = WAVEFORM_MAX_PENDING_MS} = {}) {
    const delays = Array.isArray(pollDelaysMs) && pollDelaysMs.length ? pollDelaysMs : (Number.isFinite(pollMs) && pollMs > 0 ? [pollMs] : WAVEFORM_POLL_DELAYS_MS);
    const cache = new Map();
    let cacheBytes = 0, enabled = false, restricted = false, activeTrackId = null, activeCacheKey = '', activeIsDsd = false;
    let status = 'off', reason = null, activeData = null, lastQueryKey = '', epoch = 0, inFlight = null, pendingRequestId = null;
    let pollTimer = null, deadlineTimer = null, pollAttempt = 0, pendingSince = null, manualPending = false, disposed = false;
    function emit() { if (!disposed) onChange(); }
    function clearPoll() { if (pollTimer !== null) { cancel(pollTimer); pollTimer = null; } }
    function clearDeadline() { if (deadlineTimer !== null) { cancel(deadlineTimer); deadlineTimer = null; } }
    function ensureDeadline() {
      if (deadlineTimer !== null || disposed) return;
      const remaining = pendingSince === null ? maxPendingMs : Math.max(1, maxPendingMs - Math.max(0, now() - pendingSince));
      deadlineTimer = schedule(() => {
        deadlineTimer = null;
        if (!disposed && pendingSince !== null) handlePendingTimeout();
      }, remaining);
    }
    function safeCancelBackend(requestId) {
      if (restricted || disposed || typeof cancelWaveform !== 'function') return;
      try {
        const arg = typeof requestId === 'string' && requestId ? {requestId} : {};
        Promise.resolve(cancelWaveform(arg)).catch(() => {});
      } catch {}
    }
    function cancelInFlight(notifyBackend) {
      clearPoll();
      clearDeadline();
      pollAttempt = 0;
      pendingSince = null;
      manualPending = false;
      const hadWork = Boolean(inFlight || pendingRequestId);
      const reqId = pendingRequestId || inFlight?.requestId || null;
      inFlight = null;
      pendingRequestId = null;
      epoch++;
      if (hadWork && notifyBackend && !restricted && !disposed) safeCancelBackend(reqId);
    }
    function handlePendingTimeout() {
      clearPoll();
      clearDeadline();
      const reqId = pendingRequestId || inFlight?.requestId || null;
      inFlight = null;
      pendingRequestId = null;
      pollAttempt = 0;
      pendingSince = null;
      manualPending = false;
      epoch++;
      if (reqId && !restricted && !disposed) safeCancelBackend(reqId);
      status = 'unavailable';
      reason = 'timeout';
      activeData = null;
      emit();
    }
    function deleteCacheKey(key) {
      const existing = cache.get(key);
      if (!existing) return false;
      cacheBytes -= existing.byteLength;
      cache.delete(key);
      return true;
    }
    function evictTrackId(trackId, keepKey = '') {
      let removed = false;
      for (const [key, entry] of [...cache.entries()]) {
        if (entry.trackId === trackId && key !== keepKey) {
          cacheBytes -= entry.byteLength;
          cache.delete(key);
          removed = true;
        }
      }
      return removed;
    }
    function touchCache(key) {
      const entry = cache.get(key);
      if (!entry) return null;
      cache.delete(key);
      entry.lastUsedAt = now();
      cache.set(key, entry);
      return entry;
    }
    function putCache(key, trackId, data) {
      if (!key || !trackId || !data || data.byteLength > maxBytes) return;
      evictTrackId(trackId);
      while (cache.size >= maxEntries || cacheBytes + data.byteLength > maxBytes) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cacheBytes -= cache.get(oldestKey).byteLength;
        cache.delete(oldestKey);
      }
      cache.set(key, {cacheKey: key, trackId, data, byteLength: data.byteLength, lastUsedAt: now()});
      cacheBytes += data.byteLength;
    }
    function schedulePoll(targetTrackId, targetCacheKey, callEpoch) {
      clearPoll();
      if (disposed || (!enabled && !manualPending) || restricted || activeTrackId !== targetTrackId || activeCacheKey !== targetCacheKey || callEpoch !== epoch) return;
      if (pendingSince === null) pendingSince = now();
      const elapsed = Math.max(0, now() - pendingSince);
      if (elapsed >= maxPendingMs) { handlePendingTimeout(); return; }
      const rawDelay = delays[Math.min(pollAttempt, delays.length - 1)];
      const nextDelay = Math.min(rawDelay, Math.max(1, maxPendingMs - elapsed));
      pollAttempt++;
      pollTimer = schedule(() => {
        pollTimer = null;
        if (disposed || (!enabled && !manualPending) || restricted || activeTrackId !== targetTrackId || activeCacheKey !== targetCacheKey || callEpoch !== epoch) return;
        if (pendingSince !== null && Math.max(0, now() - pendingSince) >= maxPendingMs) { handlePendingTimeout(); return; }
        dispatchFetch(targetTrackId, targetCacheKey, false, true);
      }, nextDelay);
    }
    function dispatchFetch(targetTrackId, targetCacheKey, allowCompute, isPoll) {
      if (disposed || !targetTrackId || typeof fetchWaveform !== 'function') return false;
      const requestCompute = Boolean(allowCompute && !restricted);
      if (!isPoll) { clearPoll(); clearDeadline(); pollAttempt = 0; pendingSince = null; }
      const callEpoch = ++epoch;
      const tracker = {epoch: callEpoch, trackId: targetTrackId, cacheKey: targetCacheKey, requestId: isPoll ? pendingRequestId : null};
      inFlight = tracker;
      let task;
      try { task = Promise.resolve(fetchWaveform({trackId: targetTrackId, requestCompute})); }
      catch {
        if (inFlight === tracker && callEpoch === epoch && !disposed) {
          clearDeadline();
          inFlight = null; pendingRequestId = null; pendingSince = null; pollAttempt = 0; manualPending = false;
          status = 'unavailable'; reason = 'error'; activeData = null; emit();
        }
        return false;
      }
      task.then(response => {
        const reqId = typeof response?.requestId === 'string' && response.requestId ? response.requestId : null;
        if (disposed || callEpoch !== epoch || inFlight !== tracker || activeTrackId !== targetTrackId || activeCacheKey !== targetCacheKey) {
          if (reqId && response?.status === 'pending' && !restricted && !disposed) safeCancelBackend(reqId);
          return;
        }
        inFlight = null;
        if (!response || typeof response !== 'object') {
          clearDeadline();
          pendingRequestId = null; pendingSince = null; pollAttempt = 0; manualPending = false;
          status = 'invalid'; reason = 'malformed'; activeData = null; emit(); return;
        }
        if (response.status === 'ready') {
          clearDeadline();
          pendingRequestId = null; pendingSince = null; pollAttempt = 0; manualPending = false;
          const decoded = decodeWaveformSpine(response);
          if (!decoded) {
            status = 'invalid'; reason = 'malformed'; activeData = null; emit(); return;
          }
          putCache(targetCacheKey, targetTrackId, decoded);
          if (enabled && !activeIsDsd) {
            activeData = decoded; status = 'ready'; reason = null;
          } else {
            activeData = null; status = activeIsDsd ? 'unsupported' : 'off'; reason = activeIsDsd ? 'dsd' : null;
          }
          emit();
          return;
        }
        if (response.status === 'pending') {
          pendingRequestId = reqId || tracker.requestId || pendingRequestId;
          if (pendingSince === null) pendingSince = now();
          if (Math.max(0, now() - pendingSince) >= maxPendingMs) { handlePendingTimeout(); return; }
          ensureDeadline();
          status = 'pending'; reason = null; activeData = null; emit();
          if ((enabled || manualPending) && !restricted) {
            schedulePoll(targetTrackId, targetCacheKey, epoch);
          }
          return;
        }
        clearDeadline();
        pendingRequestId = null; pendingSince = null; pollAttempt = 0; manualPending = false;
        if (response.status === 'unsupported') {
          status = 'unsupported'; reason = typeof response.reason === 'string' && response.reason ? response.reason : 'dsd'; activeData = null; emit(); return;
        }
        if (response.status === 'unavailable') {
          status = 'unavailable'; reason = typeof response.reason === 'string' && response.reason ? response.reason : 'unavailable'; activeData = null; emit(); return;
        }
        status = 'invalid'; reason = 'malformed'; activeData = null; emit();
      }, () => {
        if (disposed || callEpoch !== epoch || inFlight !== tracker) return;
        clearDeadline();
        inFlight = null; pendingRequestId = null; pendingSince = null; pollAttempt = 0; manualPending = false;
        status = 'unavailable'; reason = 'error'; activeData = null; emit();
      });
      return true;
    }
    function update({enabled: nextEnabled = false, restricted: nextRestricted = false, trackId = null, cacheKey, isDsd = false} = {}) {
      if (disposed) return;
      const prevRestricted = restricted, prevEnabled = enabled, prevTrackId = activeTrackId, prevCacheKey = activeCacheKey, prevIsDsd = activeIsDsd;
      const normTrackId = typeof trackId === 'string' && trackId ? trackId : null;
      const normCacheKey = normTrackId ? (typeof cacheKey === 'string' && cacheKey ? cacheKey : normTrackId) : '';
      enabled = Boolean(nextEnabled);
      restricted = Boolean(nextRestricted);
      activeTrackId = normTrackId;
      activeCacheKey = normCacheKey;
      activeIsDsd = Boolean(isDsd);
      const enteringRestricted = !prevRestricted && restricted;
      if (enteringRestricted) cancelInFlight(false);
      const sameIdentity = prevTrackId === activeTrackId && prevCacheKey === activeCacheKey && prevIsDsd === activeIsDsd;
      if (prevTrackId && prevTrackId === activeTrackId && (prevCacheKey !== activeCacheKey || activeIsDsd)) evictTrackId(prevTrackId, activeIsDsd ? '' : activeCacheKey);
      if (!enabled) {
        const keepManual = manualPending && !restricted && !enteringRestricted && !activeIsDsd && Boolean(activeTrackId) && sameIdentity && Boolean(inFlight || pendingRequestId || pollTimer !== null);
        if (keepManual) return;
        if (prevEnabled || inFlight || pendingRequestId || pollTimer !== null || manualPending) cancelInFlight(!prevRestricted && !restricted);
        const nextStatus = activeIsDsd && activeTrackId ? 'unsupported' : 'off';
        const nextReason = activeIsDsd && activeTrackId ? 'dsd' : null;
        const changed = activeData !== null || status !== nextStatus || reason !== nextReason || lastQueryKey !== '';
        activeData = null; status = nextStatus; reason = nextReason; lastQueryKey = '';
        if (changed) emit();
        return;
      }
      if (!activeTrackId) {
        if (inFlight || pendingRequestId || pollTimer !== null || manualPending) cancelInFlight(!prevRestricted && !restricted);
        const changed = activeData !== null || status !== 'idle' || reason !== null || lastQueryKey !== '';
        activeData = null; status = 'idle'; reason = null; lastQueryKey = '';
        if (changed) emit();
        return;
      }
      if (activeIsDsd) {
        if (inFlight || pendingRequestId || pollTimer !== null || manualPending) cancelInFlight(!prevRestricted && !restricted);
        const changed = activeData !== null || status !== 'unsupported' || reason !== 'dsd' || !sameIdentity;
        activeData = null; status = 'unsupported'; reason = 'dsd'; lastQueryKey = `${activeCacheKey}:${restricted ? 'r' : 'w'}:d`;
        if (changed) emit();
        return;
      }
      const queryKey = `${activeCacheKey}:${restricted ? 'r' : 'w'}:p`;
      const enabledChanged = !prevEnabled && enabled;
      if (sameIdentity && !enabledChanged && !enteringRestricted && prevRestricted === restricted && queryKey === lastQueryKey) return;
      if (enabledChanged && sameIdentity && !enteringRestricted && !restricted && manualPending && (inFlight || pendingRequestId || pollTimer !== null)) {
        lastQueryKey = queryKey;
        status = pendingRequestId ? 'pending' : 'loading';
        reason = null;
        emit();
        return;
      }
      if (!sameIdentity || enabledChanged || enteringRestricted || prevRestricted !== restricted) {
        if (inFlight || pendingRequestId || pollTimer !== null || manualPending) cancelInFlight(!prevRestricted && !restricted);
      }
      lastQueryKey = queryKey;
      const cached = touchCache(activeCacheKey);
      if (cached) {
        activeData = cached.data; status = 'ready'; reason = null; emit();
        return;
      }
      activeData = null;
      status = restricted ? 'unavailable' : 'loading';
      reason = null;
      emit();
      dispatchFetch(activeTrackId, activeCacheKey, !restricted, false);
    }
    function invalidate(predicate) {
      if (disposed) return false;
      let removedAny = false, removedActive = false;
      for (const [key, entry] of [...cache.entries()]) {
        if (!predicate || predicate(entry)) {
          if (key === activeCacheKey || entry.trackId === activeTrackId) removedActive = true;
          deleteCacheKey(key);
          removedAny = true;
        }
      }
      if (removedActive) {
        lastQueryKey = '';
        if (inFlight || pendingRequestId || pollTimer !== null || manualPending) cancelInFlight(!restricted);
        activeData = null;
        status = enabled ? 'idle' : 'off';
        reason = null;
        emit();
      }
      return removedAny;
    }
    function requestComputeCurrent() {
      if (disposed || restricted || !activeTrackId || activeIsDsd) return false;
      evictTrackId(activeTrackId);
      cancelInFlight(true);
      manualPending = true;
      lastQueryKey = `${activeCacheKey}:w:p`;
      status = 'loading'; reason = null; activeData = null;
      emit();
      return dispatchFetch(activeTrackId, activeCacheKey, true, false);
    }
    function dispose() {
      if (disposed) return;
      const notify = !restricted;
      disposed = true;
      clearPoll();
      clearDeadline();
      const hadWork = Boolean(inFlight || pendingRequestId);
      const reqId = pendingRequestId || inFlight?.requestId || null;
      inFlight = null;
      pendingRequestId = null;
      pendingSince = null;
      pollAttempt = 0;
      manualPending = false;
      epoch++;
      if (hadWork && notify && typeof cancelWaveform === 'function') {
        try {
          const arg = typeof reqId === 'string' && reqId ? {requestId: reqId} : {};
          Promise.resolve(cancelWaveform(arg)).catch(() => {});
        } catch {}
      }
      cache.clear();
      cacheBytes = 0;
      activeData = null;
      activeTrackId = null;
      activeCacheKey = '';
      lastQueryKey = '';
      status = 'off';
      reason = null;
    }
    return {
      update,
      invalidate,
      requestComputeCurrent,
      dispose,
      getActiveData: () => activeData,
      isReady: () => enabled && !activeIsDsd && status === 'ready' && activeData !== null,
      snapshot: () => ({enabled, restricted, trackId: activeTrackId, cacheKey: activeCacheKey, status, reason, cacheSize: cache.size, cacheBytes, hasData: activeData !== null, hasCached: Boolean(activeCacheKey && cache.has(activeCacheKey)), bins: activeData?.bins ?? 0, inFlight: inFlight !== null || pendingRequestId !== null, manualPending, pollScheduled: pollTimer !== null, epoch})
    };
  }
  const api = {DEFAULT_ACCENT, PRESETS, normalize, contrast, deriveAccent, createAccentController, createBackdropController, createSleeveGesture, createSpectrumController, decodeWaveformSpine, isWaveformDsdTrack, waveformTrackSignature, waveformCacheKey, createWaveformSpineController, contextNeighbors, layoutMode};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window === 'undefined' || !window.document) return;
  const helpers = api;
  (window.StillModules ||= []).push({name: 'glass', create({app: suppliedApp, extensions}) {
  const api = {...helpers};
  let accentController, appearanceControls = null, listeningSignature = '', playbackContext = null, playbackContextOwner = null, backdropController, backdropFront = 0, backdropOrder = 0, sleeveGesture, gestureBusy = false, spectrumController, spectrumTimer = null, spectrumInFlight = false, spectrumDisposed = false;
  let spectrumLevels = ZERO_LEVELS;
  let cachedAccentReadable = DEFAULT_ACCENT, cachedAccentReadableRgb = '168, 185, 255';
  let spectrumCanvas = null, spectrumCtx = null, spectrumResizeObserver = null;
  let spectrumCssWidth = 0, spectrumCssHeight = 0, spectrumDpr = 1;
  let spectrumGradients = null, spectrumProgress = 0, hasSpectrumProgress = false;
  let waveformController = null, waveformCanvas = null, waveformCtx = null, waveformResizeObserver = null;
  let waveformCssWidth = 0, waveformCssHeight = 0, waveformDpr = 1, waveformPalette = null;
  let motionTrack, motionPlaying, motionAvailable = false;
  const playbackMotions = new Map();
  const BACKDROP_CLEANUP_MS = 800;
  const layerCleanups = [null, null, null];
  const reducedMotionMedia = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const app = () => suppliedApp;
  const motionReduced = () => !!app().state.settings.appearance?.reducedMotion || !!reducedMotionMedia?.matches;
  function cancelPlaybackMotions() { for (const motion of playbackMotions.values()) motion.cancel(); playbackMotions.clear(); }
  function animatePlayback(slot, target, keyframes, duration) {
    playbackMotions.get(slot)?.cancel(); playbackMotions.delete(slot);
    if (motionReduced() || typeof target?.animate !== 'function') return;
    const motion = target.animate(keyframes, {duration, easing: 'cubic-bezier(.16, 1, .3, 1)'});
    playbackMotions.set(slot, motion);
    motion.finished.then(() => { if (playbackMotions.get(slot) === motion) playbackMotions.delete(slot); }, () => { if (playbackMotions.get(slot) === motion) playbackMotions.delete(slot); });
  }
  function isLightSurface() {
    return document.body?.dataset?.theme === 'paper-light' && !document.body.classList.contains('listening');
  }
  function paintAccent(value, mode = 'color') {
    const light = isLightSurface();
    const selected = normalize(value) || DEFAULT_ACCENT;
    const baseHex = mode === 'none' ? (light ? '#3B56C2' : '#C7CDD6') : selected;
    const color = deriveAccent(baseHex, light ? 'light' : 'dark'), style = document.body.style;
    const accentChanged = cachedAccentReadable !== color.readable || cachedAccentReadableRgb !== color.readableRgb;
    cachedAccentReadable = color.readable;
    cachedAccentReadableRgb = color.readableRgb;
    document.body.dataset.accentMode = mode;
    for (const [key, entry] of Object.entries({'--accent': color.raw, '--accent-rgb': color.rgb, '--accent-readable': color.readable, '--accent-readable-rgb': color.readableRgb, '--accent-ink': color.ink, '--amber': color.readable, '--amber-soft': color.readable})) style.setProperty(key, entry);
    if (appearanceControls) {
      appearanceControls.body?.classList.toggle('is-cover-mode', mode === 'none');
      appearanceControls.picker.value = selected;
      if (!appearanceControls.textEditing) appearanceControls.text.value = selected;
      for (const swatch of appearanceControls.swatches) swatch.setAttribute('aria-pressed', String(mode === 'color' && swatch.dataset.color === selected));
      for (const control of appearanceControls.modes) control.setAttribute('aria-pressed', String(control.dataset.mode === mode));
    }
    if (accentChanged) {
      spectrumGradients = null;
      waveformPalette = null;
      if (isWaveformSpineActive()) renderWaveformCanvas();
      else if (spectrumLevels !== ZERO_LEVELS) renderSpectrumCanvas();
    }
  }
  function controller() {
    if (!accentController) accentController = createAccentController({
      initial: app().state.settings.appearance?.accentColor,
      initialMode: app().state.settings.appearance?.accentMode ?? 'none',
      paint: paintAccent,
      save: (color, mode) => app().invoke('settings:update', {patch: {appearance: {accentColor: color, accentMode: mode}}}, {quiet: true}),
      onCommit: (color, _result, mode) => { app().actions.acceptAppearance({accentColor: color, accentMode: mode}); },
      onError: () => app().notify('外观未保存，已恢复上一次设置。')
    });
    return accentController;
  }
  function cancelLayerCleanup(index) {
    const pending = layerCleanups[index];
    if (!pending) return;
    layerCleanups[index] = null;
    pending.layer?.removeEventListener('transitionend', pending.onEnd);
    clearTimeout(pending.timer);
  }
  function cancelBackdropCleanups() {
    for (let index = 0; index < layerCleanups.length; index++) cancelLayerCleanup(index);
  }
  function backdrop() {
    if (backdropController) return backdropController;
    const layers = [app().$('coverBackdropA'), app().$('coverBackdropB'), app().$('coverBackdropC')];
    const opacity = (layer, value, immediate) => { layer.style.transition = immediate ? 'none' : ''; layer.style.opacity = String(value); layer.classList.toggle('is-active', value > 0); };
    const scheduleLayerCleanup = (index, shouldClear) => {
      cancelLayerCleanup(index);
      const layer = layers[index];
      if (!layer?.childNodes?.length) return;
      const finish = () => {
        cancelLayerCleanup(index);
        if (shouldClear()) layer.replaceChildren();
      };
      const onEnd = event => {
        if (event.target !== layer || event.propertyName !== 'opacity') return;
        finish();
      };
      const timer = setTimeout(finish, BACKDROP_CLEANUP_MS);
      layerCleanups[index] = {layer, onEnd, timer};
      layer.addEventListener('transitionend', onEnd);
    };
    function preblurBackdrop(image) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 160;
        const ctx = canvas.getContext?.('2d');
        if (!ctx || typeof ctx.drawImage !== 'function') return image;
        const natW = Number(image.naturalWidth) || 0, natH = Number(image.naturalHeight) || 0;
        ctx.fillStyle = '#0e1015';
        ctx.fillRect?.(0, 0, 160, 160);
        ctx.filter = 'blur(12px)';
        if (natW > 0 && natH > 0) {
          const crop = Math.min(natW, natH);
          ctx.drawImage(image, (natW - crop) * 0.5, (natH - crop) * 0.44, crop, crop, -16, -16, 192, 192);
        } else {
          ctx.drawImage(image, -16, -16, 192, 192);
        }
        ctx.filter = 'none';
        canvas.className = 'backdrop-image backdrop-preblurred';
        canvas.setAttribute?.('aria-hidden', 'true');
        image.removeAttribute?.('src');
        return canvas;
      } catch {
        return image;
      }
    }
    backdropController = createBackdropController({
      load: url => new Promise((resolve, reject) => {
        const image = document.createElement('img'); image.className = 'backdrop-image'; image.alt = ''; image.decoding = 'async';
        image.addEventListener('load', () => { Promise.resolve().then(() => typeof image.decode === 'function' ? image.decode() : undefined).then(() => resolve(preblurBackdrop(image)), reject); }, {once: true});
        image.addEventListener('error', () => reject(new Error('Artwork unavailable')), {once: true}); image.src = url;
      }),
      commit: (image, {immediate}) => {
        // Preserve the most visible artwork during interrupted crossfades. A
        // third bounded layer gives a fresh image room to arrive while the two
        // preceding layers finish fading; reuse the least visible older layer.
        const next = layers.map((layer, index) => ({index, visible: Number.parseFloat(window.getComputedStyle?.(layer)?.opacity ?? layer.style.opacity) || 0}))
          .filter(item => item.index !== backdropFront).sort((a, b) => a.visible - b.visible)[0].index;
        const layer = layers[next];
        cancelLayerCleanup(next);
        backdropOrder = (backdropOrder % 900) + 1;
        layers.forEach((other, index) => {
          if (index === next) other.style.zIndex = '3';
          else if (index === backdropFront) other.style.zIndex = '2';
          else other.style.zIndex = '1';
        });
        opacity(layer, 0, true); layer.replaceChildren(image);
        // Commit the decoded image while invisible, then crossfade only opacity.
        void layer.offsetWidth;
        opacity(layer, 1, immediate);
        layers.forEach((older, index) => {
          if (index === next) return;
          opacity(older, 0, immediate);
          if (immediate) { cancelLayerCleanup(index); older.replaceChildren(); }
          else scheduleLayerCleanup(index, () => backdropFront !== index && !older.classList.contains('is-active'));
        });
        backdropFront = next;
        document.body.classList.add('has-cover-backdrop');
      },
      clear: ({immediate}) => {
        layers.forEach((layer, index) => {
          opacity(layer, 0, immediate);
          if (immediate) { cancelLayerCleanup(index); layer.replaceChildren(); }
          else scheduleLayerCleanup(index, () => !document.body.classList.contains('has-cover-backdrop') && !layer.classList.contains('is-active'));
        });
        document.body.classList.remove('has-cover-backdrop');
      },
      settle: () => {
        layers.forEach((layer, index) => {
          cancelLayerCleanup(index);
          const keep = index === backdropFront && document.body.classList.contains('has-cover-backdrop');
          opacity(layer, keep ? 1 : 0, true);
          if (!keep) layer.replaceChildren();
        });
      }
    });
    return backdropController;
  }
  api.updateBackdrop = (track, retry = false) => {
    if (!app().state.immersive) {
      if (backdropController) backdropController.update({key: '', url: '', reducedMotion: true});
      else document.body.classList.remove('has-cover-backdrop');
      return;
    }
    const player = app().state.player;
    const current = track || player.currentTrack || app().getTrack(player.currentTrackId);
    const source = player.source || player.lastSource || '';
    const key = current ? `${source}:${current.id || player.currentTrackId || ''}:${player.generation ?? ''}` : '';
    const selectedCover = app().coverUrl(current, 'large');
    const url = app().isSafeCoverUrl?.(selectedCover) ? selectedCover : '';
    backdrop().update({key, url, retry, reducedMotion: motionReduced()});
  };
  api.retryArtwork = () => { api.updateBackdrop(undefined, true); app().retryVisibleArtwork(); };
  api.refreshTheme = () => {
    const draft = controller().snapshotTheme().draft;
    paintAccent(draft.accentColor, draft.accentMode);
    waveformPalette = null;
    if (isWaveformSpineActive()) renderWaveformCanvas();
  };
  api.settingsChanged = settings => {
    const theme = ['obsidian', 'warm-studio', 'paper-light'].includes(settings.appearance?.theme) ? settings.appearance.theme : 'obsidian';
    document.body.dataset.theme = theme;
    controller().receive(settings.appearance?.accentColor, settings.appearance?.accentMode ?? 'none');
    api.refreshTheme();
    if (motionReduced()) cancelPlaybackMotions();
    syncWaveformSpine();
    syncSpectrum();
    api.updateBackdrop();
  };
  api.onSettingsChanged = settings => api.settingsChanged(settings);
  api.playerChanged = player => {
    sleeveGesture?.cancelIfChanged(gestureKey());
    syncWaveformSpine();
    syncSpectrum();
    api.updateBackdrop();
    extensions.acousticStage?.playerChanged?.(player);
    extensions.drawer?.playerChanged?.(player);
    document.body.classList.toggle('is-playing', player.state === 'playing' && player.available === true);
    document.body.classList.toggle('has-listening-track', !!(player.currentTrackId || player.currentTrack) && ['playing', 'paused'].includes(player.state));
    const id = player.currentTrackId || player.currentTrack?.id || '', source = player.source || player.lastSource || '';
    const trackKey = id ? `${source}:${id}` : '', playing = player.available === true && player.state === 'playing';
    if (motionTrack !== undefined && trackKey && trackKey !== motionTrack) {
      const arrival = [{opacity: .55, transform: 'translateY(4px)'}, {opacity: 1, transform: 'none'}];
      animatePlayback('copy', app().$('nowTitle').parentElement, arrival, 240);
      animatePlayback('cover', app().$('miniCover').firstElementChild, [{opacity: .6, transform: 'scale(.95)'}, {opacity: 1, transform: 'none'}], 260);
    }
    if (motionAvailable && player.available === true && playing !== motionPlaying) {
      animatePlayback('toggle', app().$('toggleIcon').parentElement, [{opacity: .62, transform: 'scale(.84)'}, {opacity: 1, transform: 'none'}], 200);
    }
    motionTrack = trackKey; motionPlaying = playing; motionAvailable = player.available === true;
    app().$('listeningState').textContent = player.state === 'playing' ? '正在聆听 · NOW PLAYING' : player.state === 'paused' ? '已暂停 · PAUSED' : player.state === 'stopped' ? '已停止 · STOPPED' : '尚未播放';
  };
  api.renderListening = track => {
    api.updateBackdrop(track);
    const {node, button, cover, clean, $, state} = app(), root = $('sleeveNeighbors');
    const key = gestureKey(), context = playbackContextOwner === key ? contextNeighbors(state.player, playbackContext) : null, available = state.player.available === true;
    const signature = JSON.stringify([state.player.source, state.player.currentTrackId, available, $('previous').disabled, $('next').disabled, context?.contextId, context?.currentIndex, context?.canNavigate,
      ['previous', 'next', 'previousOuter', 'nextOuter'].map(side => { const item = context?.[side]; return item ? [item.key, app().coverUrl(item, 'large'), item.title] : null; })]);
    $('listeningContext').textContent = '';
    if (signature === listeningSignature) return;
    sleeveGesture?.cancel();
    listeningSignature = signature; app().clearContent(root);
    if (!context) return;
    for (const side of ['previousOuter', 'nextOuter', 'previous', 'next']) {
      const neighbor = context[side];
      if (!neighbor) continue;
      const title = clean(neighbor.title, '未知标题'), direction = side.startsWith('previous') ? 'previous' : 'next', outer = side.endsWith('Outer'), interactive = !outer && context.canNavigate && neighbor.playable === true;
      const className = `sleeve-neighbor sleeve-${direction}${outer ? ' sleeve-outer' : ''}`;
      const card = !interactive ? node('div', className) : button('', className, () => {
        const latest = contextNeighbors(state.player, playbackContext);
        if (!state.immersive || !key || key !== gestureKey() || app().isPlaybackPending() || !latest?.canNavigate || latest.contextId !== context.contextId || latest.currentIndex !== context.currentIndex || latest[side]?.key !== neighbor.key || latest[side]?.playable !== true || $(direction).disabled) return;
        return app().commandTransport(direction);
      });
      if (outer) card.setAttribute('aria-hidden', 'true');
      else if (interactive) { card.disabled = !available || !key || $(direction).disabled; card.setAttribute('aria-label', `播放${direction === 'previous' ? '上一首' : '下一首'} ${title}`); }
      else { card.setAttribute('role', 'group'); card.setAttribute('aria-label', `列表相邻曲目 ${title}`); }
      card.title = title;
      const image = node('span', 'sleeve-image'), label = node('span', 'sleeve-label');
      cover(image, app().coverUrl(neighbor, 'large'), 'album');
      label.append(node('span', '', title));
      card.append(image, label); root.append(card);
    }
  };
  api.contextChanged = context => { playbackContext = context; playbackContextOwner = context ? gestureKey() : null; if (app().state.immersive) api.renderListening(app().state.player.currentTrack); };
  api.controlsChanged = () => { syncWaveformSpine(); syncSpectrum(); if (app().state.immersive) api.renderListening(app().state.player.currentTrack); };
  function syncSpectrumCanvasSize(fallbackRect = null) {
    if (spectrumDisposed || !spectrumCanvas) return false;
    const waveSeek = app().$('waveSeek');
    if (!waveSeek) return false;
    const rect = waveSeek.getBoundingClientRect?.();
    let cssWidth = Number(rect?.width);
    let cssHeight = Number(rect?.height);
    if (!(cssWidth > 0) || !(cssHeight > 0)) {
      cssWidth = Number(fallbackRect?.width) || Number(waveSeek.clientWidth) || Number(waveSeek.offsetWidth) || 0;
      cssHeight = Number(fallbackRect?.height) || Number(waveSeek.clientHeight) || Number(waveSeek.offsetHeight) || 0;
    }
    if (!(cssWidth > 0) || !(cssHeight > 0)) {
      spectrumCssWidth = 0;
      spectrumCssHeight = 0;
      return false;
    }
    const rawDpr = Number(window.devicePixelRatio);
    const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.max(1, Math.min(4, rawDpr)) : 1;
    const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
    const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
    if (spectrumCanvas.width !== pixelWidth || spectrumCanvas.height !== pixelHeight || spectrumDpr !== dpr || spectrumCssWidth !== cssWidth || spectrumCssHeight !== cssHeight) {
      spectrumCanvas.width = pixelWidth;
      spectrumCanvas.height = pixelHeight;
      spectrumDpr = dpr;
      spectrumCssWidth = cssWidth;
      spectrumCssHeight = cssHeight;
      spectrumGradients = null;
    }
    return true;
  }
  function ensureSpectrumCanvas() {
    if (spectrumDisposed) return null;
    const waveSeek = app().$('waveSeek');
    if (!waveSeek) return null;
    if (!spectrumCanvas || spectrumCanvas.parentElement !== waveSeek) {
      const existing = waveSeek.querySelector?.('.spectrum-canvas') || null;
      spectrumCanvas = existing || document.createElement('canvas');
      spectrumCanvas.className = 'spectrum-canvas';
      spectrumCanvas.setAttribute?.('aria-hidden', 'true');
      spectrumCanvas.classList?.toggle('spectrum-empty', spectrumLevels === ZERO_LEVELS);
      if (!existing) waveSeek.append(spectrumCanvas);
      spectrumCtx = null;
      spectrumGradients = null;
    }
    if (!spectrumResizeObserver && typeof window.ResizeObserver === 'function') {
      spectrumResizeObserver = new window.ResizeObserver(entries => {
        if (spectrumDisposed) return;
        if (syncSpectrumCanvasSize(entries?.[0]?.contentRect) && spectrumLevels !== ZERO_LEVELS) renderSpectrumCanvas();
      });
      spectrumResizeObserver.observe(waveSeek);
    }
    syncSpectrumCanvasSize();
    return spectrumCanvas;
  }
  function currentSpectrumProgress() {
    if (hasSpectrumProgress) return spectrumProgress;
    const seek = app().$('seek');
    const min = Number(seek?.min) || 0, max = Number(seek?.max), val = Number(seek?.value);
    if (!Number.isFinite(max) || !Number.isFinite(val) || max <= min) return 0;
    return Math.max(0, Math.min(1, (val - min) / (max - min)));
  }
  const spectrumSmoothBuf = new Float32Array(SPECTRUM_BANDS);
  function getSpectrumGradients(ctx, height, spectrumMaxHeight) {
    const light = isLightSurface();
    if (spectrumGradients && spectrumGradients.height === height && spectrumGradients.spectrumMaxHeight === spectrumMaxHeight &&
        spectrumGradients.accent === cachedAccentReadable && spectrumGradients.accentRgb === cachedAccentReadableRgb &&
        spectrumGradients.light === light) {
      return spectrumGradients;
    }
    const top = (height - spectrumMaxHeight) / 2, bottom = top + spectrumMaxHeight;
    let played = cachedAccentReadable, unplayed = light ? 'rgba(20, 24, 34, 0.24)' : 'rgba(255, 254, 250, 0.44)';
    if (typeof ctx.createLinearGradient === 'function') {
      const playedGrad = ctx.createLinearGradient(0, top, 0, bottom);
      if (light) {
        playedGrad.addColorStop(0, `rgba(${cachedAccentReadableRgb}, 0.42)`);
        playedGrad.addColorStop(0.5, cachedAccentReadable);
        playedGrad.addColorStop(1, `rgba(${cachedAccentReadableRgb}, 0.42)`);
      } else {
        playedGrad.addColorStop(0, `rgba(${cachedAccentReadableRgb}, 0.28)`);
        playedGrad.addColorStop(0.32, cachedAccentReadable);
        playedGrad.addColorStop(0.5, '#FFFFFF');
        playedGrad.addColorStop(0.68, cachedAccentReadable);
        playedGrad.addColorStop(1, `rgba(${cachedAccentReadableRgb}, 0.28)`);
      }
      played = playedGrad;
      const unplayedGrad = ctx.createLinearGradient(0, top, 0, bottom);
      if (light) {
        unplayedGrad.addColorStop(0, 'rgba(20, 24, 34, 0.12)');
        unplayedGrad.addColorStop(0.5, 'rgba(20, 24, 34, 0.34)');
        unplayedGrad.addColorStop(1, 'rgba(20, 24, 34, 0.12)');
      } else {
        unplayedGrad.addColorStop(0, 'rgba(210, 222, 242, 0.10)');
        unplayedGrad.addColorStop(0.5, 'rgba(246, 249, 255, 0.42)');
        unplayedGrad.addColorStop(1, 'rgba(210, 222, 242, 0.10)');
      }
      unplayed = unplayedGrad;
    }
    spectrumGradients = {played, unplayed, height, spectrumMaxHeight, accent: cachedAccentReadable, accentRgb: cachedAccentReadableRgb, light};
    return spectrumGradients;
  }
  function addRoundedBar(ctx, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    if (typeof ctx.roundRect === 'function') { ctx.roundRect(x, y, w, h, radius); return; }
    if (radius <= 0 && typeof ctx.rect === 'function') { ctx.rect(x, y, w, h); return; }
    if (typeof ctx.moveTo === 'function' && typeof ctx.lineTo === 'function' && typeof ctx.arcTo === 'function') {
      ctx.moveTo(x + radius, y);
      ctx.lineTo(x + w - radius, y);
      ctx.arcTo(x + w, y, x + w, y + radius, radius);
      ctx.lineTo(x + w, y + h - radius);
      ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
      ctx.lineTo(x + radius, y + h);
      ctx.arcTo(x, y + h, x, y + h - radius, radius);
      ctx.lineTo(x, y + radius);
      ctx.arcTo(x, y, x + radius, y, radius);
      ctx.closePath?.();
      return;
    }
    ctx.rect?.(x, y, w, h);
  }
  function sampleSpectrumSmooth(levels, frac) {
    const pos = Math.max(0, Math.min(SPECTRUM_BANDS - 1, frac * (SPECTRUM_BANDS - 1)));
    const i1 = Math.floor(pos), t = pos - i1;
    const p0 = Math.max(0, Math.min(1, Number(levels[Math.max(0, i1 - 1)]) || 0));
    const p1 = Math.max(0, Math.min(1, Number(levels[i1]) || 0));
    const p2 = Math.max(0, Math.min(1, Number(levels[Math.min(SPECTRUM_BANDS - 1, i1 + 1)]) || 0));
    const p3 = Math.max(0, Math.min(1, Number(levels[Math.min(SPECTRUM_BANDS - 1, i1 + 2)]) || 0));
    const t2 = t * t, t3 = t2 * t;
    return Math.max(0, Math.min(1, 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)));
  }
  function traceSpectrumBars(ctx, levels, width, height, spectrumMaxHeight) {
    const dense = width > 360;
    const count = dense ? Math.min(320, Math.max(SPECTRUM_BANDS, Math.round(width / 2.4))) : SPECTRUM_BANDS;
    const pitch = count > 1 ? width / count : width;
    const barWidth = dense ? Math.max(1.2, Math.min(2.0, pitch * 0.56)) : Math.max(1, Math.min(5, (width - count * 2) / count));
    const step = count > 1 ? Math.max(barWidth, (width - barWidth) / (count - 1)) : 0;
    const startX = Math.max(0, (width - (barWidth + step * (count - 1))) / 2);
    const centerY = height / 2;
    let source = levels;
    if (dense) {
      const smoothed = spectrumSmoothBuf;
      for (let i = 0; i < SPECTRUM_BANDS; i++) {
        const l = Math.max(0, Math.min(1, Number(levels[Math.max(0, i - 1)]) || 0));
        const c = Math.max(0, Math.min(1, Number(levels[i]) || 0));
        const r = Math.max(0, Math.min(1, Number(levels[Math.min(SPECTRUM_BANDS - 1, i + 1)]) || 0));
        smoothed[i] = l * 0.2 + c * 0.6 + r * 0.2;
      }
      source = smoothed;
    }
    let drawn = false;
    for (let i = 0; i < count; i++) {
      const level = dense
        ? sampleSpectrumSmooth(source, count > 1 ? i / (count - 1) : 0)
        : Math.max(0, Math.min(1, Number(levels[i]) || 0));
      if (!(level > 0)) continue;
      const barHeight = level * spectrumMaxHeight;
      if (!(barHeight > 0)) continue;
      const x = startX + i * step;
      const y = centerY - barHeight / 2;
      addRoundedBar(ctx, x, y, barWidth, barHeight, Math.min(barWidth / 2, barHeight / 2, 3));
      drawn = true;
    }
    return drawn;
  }
  function clearSpectrumCanvas() {
    if (!spectrumCanvas) return;
    const ctx = spectrumCtx || spectrumCanvas.getContext?.('2d') || null;
    if (!ctx) return;
    spectrumCtx = ctx;
    ctx.clearRect?.(0, 0, spectrumCanvas.width || 0, spectrumCanvas.height || 0);
  }
  function renderSpectrumCanvas() {
    if (spectrumDisposed || !spectrumCanvas) return;
    if (!(spectrumCssWidth > 0) || !(spectrumCssHeight > 0)) {
      if (!syncSpectrumCanvasSize()) return;
    }
    const ctx = spectrumCtx || spectrumCanvas.getContext?.('2d') || null;
    if (!ctx) return;
    spectrumCtx = ctx;
    ctx.clearRect(0, 0, spectrumCanvas.width, spectrumCanvas.height);
    if (spectrumLevels === ZERO_LEVELS) return;
    const width = spectrumCssWidth, height = spectrumCssHeight, dpr = spectrumDpr;
    const spectrumMaxHeight = Math.min(height, height <= 44 ? 30 : 34);
    const gradients = getSpectrumGradients(ctx, height, spectrumMaxHeight);
    const splitX = width * currentSpectrumProgress();
    ctx.save();
    ctx.scale(dpr, dpr);
    if (splitX <= 0) {
      ctx.beginPath();
      if (traceSpectrumBars(ctx, spectrumLevels, width, height, spectrumMaxHeight)) {
        ctx.fillStyle = gradients.unplayed;
        ctx.fill();
      }
    } else if (splitX >= width) {
      ctx.beginPath();
      if (traceSpectrumBars(ctx, spectrumLevels, width, height, spectrumMaxHeight)) {
        ctx.fillStyle = gradients.played;
        ctx.fill();
      }
    } else {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, height);
      ctx.clip();
      ctx.beginPath();
      if (traceSpectrumBars(ctx, spectrumLevels, width, height, spectrumMaxHeight)) {
        ctx.fillStyle = gradients.played;
        ctx.fill();
      }
      ctx.restore();
      ctx.save();
      ctx.beginPath();
      ctx.rect(splitX, 0, width - splitX, height);
      ctx.clip();
      ctx.beginPath();
      if (traceSpectrumBars(ctx, spectrumLevels, width, height, spectrumMaxHeight)) {
        ctx.fillStyle = gradients.unplayed;
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.restore();
  }
  function paintSpectrum(levels) {
    const {$} = app(), next = levels || ZERO_LEVELS;
    const changedVisibility = (spectrumLevels === ZERO_LEVELS) !== (next === ZERO_LEVELS);
    const targets = [$('footerWave'), $('footerWavePlayed')];
    if (levels && !spectrumDisposed) ensureSpectrumCanvas();
    if (changedVisibility) {
      for (const target of targets) target?.classList.toggle('spectrum-empty', !levels);
      spectrumCanvas?.classList.toggle('spectrum-empty', !levels);
    }
    spectrumLevels = next;
    extensions.acousticStage?.onSpectrumLevels?.(next === ZERO_LEVELS ? null : next);
    if (spectrumDisposed) return;
    if (next === ZERO_LEVELS) { clearSpectrumCanvas(); return; }
    renderSpectrumCanvas();
  }
  function isWaveformRestricted() {
    const s = app().state;
    return s?.capabilities?.persistUIState === false || s?.library?.status?.readOnly === true || s?.library?.status?.recovered === true || s?.player?.readOnly === true;
  }
  function isWaveformSpineEnabled() {
    return app().state.settings?.appearance?.showWaveformSpine === true;
  }
  function isWaveformSpineActive() {
    return !spectrumDisposed && isWaveformSpineEnabled() && Boolean(waveformController?.isReady());
  }
  function syncWaveformCanvasSize(fallbackRect = null) {
    if (spectrumDisposed || !waveformCanvas) return false;
    const waveSeek = app().$('waveSeek');
    if (!waveSeek) return false;
    const rect = waveSeek.getBoundingClientRect?.();
    let cssWidth = Number(rect?.width), cssHeight = Number(rect?.height);
    if (!(cssWidth > 0) || !(cssHeight > 0)) {
      cssWidth = Number(fallbackRect?.width) || Number(waveSeek.clientWidth) || Number(waveSeek.offsetWidth) || 0;
      cssHeight = Number(fallbackRect?.height) || Number(waveSeek.clientHeight) || Number(waveSeek.offsetHeight) || 0;
    }
    if (!(cssWidth > 0) || !(cssHeight > 0)) { waveformCssWidth = 0; waveformCssHeight = 0; return false; }
    const rawDpr = Number(window.devicePixelRatio);
    const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.max(1, Math.min(4, rawDpr)) : 1;
    const pixelWidth = Math.max(1, Math.round(cssWidth * dpr)), pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
    if (waveformCanvas.width !== pixelWidth || waveformCanvas.height !== pixelHeight || waveformDpr !== dpr || waveformCssWidth !== cssWidth || waveformCssHeight !== cssHeight) {
      waveformCanvas.width = pixelWidth;
      waveformCanvas.height = pixelHeight;
      waveformDpr = dpr;
      waveformCssWidth = cssWidth;
      waveformCssHeight = cssHeight;
    }
    return true;
  }
  function ensureWaveformCanvas() {
    if (spectrumDisposed) return null;
    const waveSeek = app().$('waveSeek');
    if (!waveSeek) return null;
    if (!waveformCanvas || waveformCanvas.parentElement !== waveSeek) {
      const existing = waveSeek.querySelector?.('.waveform-spine-canvas') || null;
      waveformCanvas = existing || document.createElement('canvas');
      waveformCanvas.className = 'waveform-spine-canvas spectrum-empty';
      waveformCanvas.setAttribute?.('aria-hidden', 'true');
      waveformCanvas.dataset.source = 'pcm-source';
      const abOverlay = waveSeek.querySelector?.('#abLoopOverlay') || null;
      if (abOverlay && abOverlay.parentElement === waveSeek && typeof waveSeek.insertBefore === 'function') {
        if (!existing) waveSeek.insertBefore(waveformCanvas, abOverlay);
      } else if (!existing) {
        waveSeek.append(waveformCanvas);
      }
      waveformCtx = null;
    } else {
      const abOverlay = waveSeek.querySelector?.('#abLoopOverlay') || null;
      if (abOverlay && abOverlay.parentElement === waveSeek && typeof waveSeek.insertBefore === 'function') {
        const kids = waveSeek.children || [];
        let wIdx = -1, aIdx = -1;
        for (let i = 0; i < kids.length; i++) {
          if (kids[i] === waveformCanvas) wIdx = i;
          if (kids[i] === abOverlay) aIdx = i;
        }
        if (wIdx > aIdx && aIdx >= 0) waveSeek.insertBefore(waveformCanvas, abOverlay);
      }
    }
    if (!waveformResizeObserver && typeof window.ResizeObserver === 'function') {
      waveformResizeObserver = new window.ResizeObserver(entries => {
        if (spectrumDisposed) return;
        if (syncWaveformCanvasSize(entries?.[0]?.contentRect) && isWaveformSpineActive()) renderWaveformCanvas();
      });
      waveformResizeObserver.observe(waveSeek);
    }
    syncWaveformCanvasSize();
    return waveformCanvas;
  }
  function getWaveformPalette() {
    const theme = document.body?.dataset?.theme || 'obsidian';
    const light = isLightSurface();
    if (waveformPalette && waveformPalette.theme === theme && waveformPalette.light === light &&
        waveformPalette.accent === cachedAccentReadable && waveformPalette.accentRgb === cachedAccentReadableRgb) {
      return waveformPalette;
    }
    const styles = window.getComputedStyle?.(document.body);
    const accentVar = styles?.getPropertyValue?.('--accent-readable')?.trim();
    const accent = accentVar || cachedAccentReadable;
    const accentRgbVar = styles?.getPropertyValue?.('--accent-readable-rgb')?.trim();
    const accentRgb = accentRgbVar || cachedAccentReadableRgb;
    const warm = theme === 'warm-studio';
    waveformPalette = light ? {
      theme, light, accent, accentRgb,
      playedPeak: `rgba(${accentRgb}, 0.36)`,
      playedRms: accent,
      unplayedPeak: 'rgba(23, 25, 31, 0.20)',
      unplayedRms: 'rgba(23, 25, 31, 0.48)',
      baseline: 'rgba(23, 25, 31, 0.18)'
    } : {
      theme, light, accent, accentRgb,
      playedPeak: `rgba(${accentRgb}, 0.44)`,
      playedRms: accent,
      unplayedPeak: warm ? 'rgba(246, 242, 234, 0.24)' : 'rgba(214, 219, 229, 0.24)',
      unplayedRms: warm ? 'rgba(246, 242, 234, 0.56)' : 'rgba(214, 219, 229, 0.54)',
      baseline: warm ? 'rgba(246, 242, 234, 0.22)' : 'rgba(214, 219, 229, 0.22)'
    };
    return waveformPalette;
  }
  function setBaselineBarsHidden(hidden) {
    const {$} = app();
    const footerWave = $('footerWave'), footerWavePlayed = $('footerWavePlayed');
    if (footerWave?.style) footerWave.style.opacity = hidden ? '0' : '';
    if (footerWavePlayed?.style) footerWavePlayed.style.opacity = hidden ? '0' : '';
  }
  function clearWaveformCanvas() {
    if (!waveformCanvas) return;
    waveformCanvas.classList?.add('spectrum-empty');
    if (waveformCanvas.dataset) {
      waveformCanvas.dataset.active = 'false';
      delete waveformCanvas.dataset.bins;
      delete waveformCanvas.dataset.maxAbs;
    }
    const ctx = waveformCtx || waveformCanvas.getContext?.('2d') || null;
    if (!ctx) return;
    waveformCtx = ctx;
    ctx.clearRect?.(0, 0, waveformCanvas.width || 0, waveformCanvas.height || 0);
  }
  function drawWaveformPass(ctx, data, width, height, layer, color) {
    const {bins, samples, maxAbs} = data;
    const scale = maxAbs > 1 ? maxAbs : 1;
    const centerY = height / 2;
    const halfH = Math.max(1, (Math.min(height, height <= 44 ? 30 : 34)) / 2);
    const maxCols = Math.max(1, Math.min(bins, Math.floor(width)));
    const pitch = width / maxCols;
    const barW = Math.max(1, pitch > 2 ? pitch * 0.78 : pitch);
    ctx.fillStyle = color;
    for (let col = 0; col < maxCols; col++) {
      const start = Math.floor((col * bins) / maxCols);
      const end = Math.max(start + 1, Math.floor(((col + 1) * bins) / maxCols));
      let minV = samples[start * 3], maxV = samples[start * 3 + 1], rmsV = samples[start * 3 + 2];
      for (let b = start + 1; b < end; b++) {
        const base = b * 3;
        if (samples[base] < minV) minV = samples[base];
        if (samples[base + 1] > maxV) maxV = samples[base + 1];
        if (samples[base + 2] > rmsV) rmsV = samples[base + 2];
      }
      if (layer === 'peak') {
        if (minV === 0 && maxV === 0) continue;
        const top = centerY - (maxV / scale) * halfH;
        const bot = centerY - (minV / scale) * halfH;
        const h = Math.max(1, bot - top);
        const y = h === 1 ? (top + bot) / 2 - 0.5 : top;
        ctx.fillRect?.(col * pitch, y, barW, h);
      } else {
        if (!(rmsV > 0)) continue;
        const half = Math.max(0.5, (rmsV / scale) * halfH);
        ctx.fillRect?.(col * pitch, centerY - half, barW, Math.max(1, half * 2));
      }
    }
  }
  function renderWaveformCanvas() {
    if (spectrumDisposed || !isWaveformSpineActive()) return;
    const data = waveformController?.getActiveData();
    if (!data) return;
    const canvas = ensureWaveformCanvas();
    if (!canvas) return;
    if (!(waveformCssWidth > 0) || !(waveformCssHeight > 0)) {
      if (!syncWaveformCanvasSize()) return;
    }
    const ctx = waveformCtx || canvas.getContext?.('2d') || null;
    if (!ctx) return;
    waveformCtx = ctx;
    const width = waveformCssWidth, height = waveformCssHeight, dpr = waveformDpr;
    const palette = getWaveformPalette();
    const splitX = width * currentSpectrumProgress();
    canvas.classList?.remove('spectrum-empty');
    if (canvas.dataset) {
      canvas.dataset.active = 'true';
      canvas.dataset.bins = String(data.bins);
      canvas.dataset.maxAbs = String(data.maxAbs);
      canvas.dataset.source = 'pcm-source';
    }
    ctx.clearRect?.(0, 0, canvas.width, canvas.height);
    ctx.save?.();
    ctx.scale?.(dpr, dpr);
    ctx.fillStyle = palette.baseline;
    ctx.fillRect?.(0, height / 2 - 0.5, width, 1);
    const drawSegment = (x0, segW, peakColor, rmsColor) => {
      if (!(segW > 0)) return;
      ctx.save?.();
      ctx.beginPath?.();
      ctx.rect?.(x0, 0, segW, height);
      ctx.clip?.();
      drawWaveformPass(ctx, data, width, height, 'peak', peakColor);
      drawWaveformPass(ctx, data, width, height, 'rms', rmsColor);
      ctx.restore?.();
    };
    if (splitX <= 0) {
      drawSegment(0, width, palette.unplayedPeak, palette.unplayedRms);
    } else if (splitX >= width) {
      drawSegment(0, width, palette.playedPeak, palette.playedRms);
    } else {
      drawSegment(0, splitX, palette.playedPeak, palette.playedRms);
      drawSegment(splitX, width - splitX, palette.unplayedPeak, palette.unplayedRms);
    }
    ctx.restore?.();
  }
  function paintWaveformSpine() {
    if (spectrumDisposed) return;
    const active = isWaveformSpineActive();
    if (active) {
      spectrum().updatePlayer(null);
      cancelSpectrumPoll();
      paintSpectrum(null);
      setBaselineBarsHidden(true);
      renderWaveformCanvas();
    } else {
      clearWaveformCanvas();
      setBaselineBarsHidden(false);
      syncSpectrum();
    }
  }
  function ensureWaveformController() {
    if (!waveformController) waveformController = createWaveformSpineController({
      fetchWaveform: payload => app().invoke('hifi:getWaveform', payload, {quiet: true}),
      cancelWaveform: payload => {
        if (isWaveformRestricted()) return;
        return app().invoke('hifi:cancelWaveform', payload, {quiet: true});
      },
      now: () => window.performance?.now?.() ?? Date.now(),
      onChange: paintWaveformSpine
    });
    return waveformController;
  }
  function mergeWaveformTrack(libTrack, playerTrack) {
    if (!libTrack && !playerTrack) return null;
    const merged = {...(playerTrack || {}), ...(libTrack || {})};
    for (const f of WAVEFORM_ID_FIELDS) {
      if (libTrack && libTrack[f] !== undefined) merged[f] = libTrack[f];
      else if (playerTrack && playerTrack[f] !== undefined) merged[f] = playerTrack[f];
    }
    return merged;
  }
  function currentWaveformTrackInfo() {
    const player = app().state.player;
    const trackId = player?.source === 'local' ? (player.currentTrackId || player.currentTrack?.id || null) : null;
    if (typeof trackId !== 'string' || !trackId) return {trackId: null, cacheKey: '', isDsd: false};
    const libTrack = app().getTrack(trackId) || null;
    const playerTrack = player.currentTrack?.id === trackId ? player.currentTrack : null;
    const track = mergeWaveformTrack(libTrack, playerTrack);
    return {
      trackId,
      cacheKey: waveformCacheKey(trackId, track),
      isDsd: isWaveformDsdTrack(track, player)
    };
  }
  function syncWaveformSpine() {
    if (spectrumDisposed) return;
    const {trackId, cacheKey, isDsd} = currentWaveformTrackInfo();
    ensureWaveformController().update({
      enabled: isWaveformSpineEnabled(),
      restricted: isWaveformRestricted(),
      trackId,
      cacheKey,
      isDsd
    });
  }
  function invalidateWaveformSpine(changedTrackIds) {
    if (spectrumDisposed || !waveformController) return false;
    if (changedTrackIds === undefined) return waveformController.invalidate();
    const idSet = new Set(Array.isArray(changedTrackIds) ? changedTrackIds : []);
    if (!idSet.size) return false;
    return waveformController.invalidate(entry => idSet.has(entry.trackId));
  }
  function libraryChanged(library, change) {
    if (spectrumDisposed) return;
    const tracks = Array.isArray(library?.tracks) ? library.tracks : [];
    const byId = new Map(tracks.map(track => [track.id, track]));
    const changedIds = new Set(Array.isArray(change?.changedTrackIds) ? change.changedTrackIds : []);
    if (waveformController) {
      waveformController.invalidate(entry => {
        if (!change?.full && !change?.structural && !changedIds.has(entry.trackId)) return false;
        const latest = byId.get(entry.trackId);
        if (!latest) return true;
        if (!change?.full && changedIds.has(entry.trackId) && change?.structural === true) return true;
        return waveformCacheKey(entry.trackId, latest) !== entry.cacheKey;
      });
    }
    syncWaveformSpine();
  }
  api.syncWaveformSpine = syncWaveformSpine;
  api.invalidateWaveformSpine = invalidateWaveformSpine;
  api.libraryChanged = libraryChanged;
  api.isWaveformSpineEnabled = isWaveformSpineEnabled;
  api.getWaveformSpineState = () => {
    const info = currentWaveformTrackInfo();
    const snap = waveformController?.snapshot() || {
      enabled: isWaveformSpineEnabled(), restricted: isWaveformRestricted(),
      trackId: info.trackId, cacheKey: info.cacheKey, status: isWaveformSpineEnabled() ? 'idle' : 'off',
      reason: null, cacheSize: 0, cacheBytes: 0, hasData: false, hasCached: false, bins: 0, inFlight: false, manualPending: false, pollScheduled: false, epoch: 0
    };
    return {
      ...snap,
      enabled: isWaveformSpineEnabled(),
      restricted: isWaveformRestricted(),
      trackId: info.trackId,
      cacheKey: info.cacheKey,
      status: info.isDsd && info.trackId ? 'unsupported' : snap.status,
      reason: info.isDsd && info.trackId ? 'dsd' : snap.reason,
      active: isWaveformSpineActive()
    };
  };
  api.toggleWaveformSpine = async next => {
    if (spectrumDisposed || isWaveformRestricted()) {
      if (isWaveformRestricted()) app().notify('当前处于受限只读状态，无法修改波形书脊设置。');
      return false;
    }
    const target = typeof next === 'boolean' ? next : !isWaveformSpineEnabled();
    const result = await app().invoke('settings:update', {patch: {appearance: {showWaveformSpine: target}}}, {quiet: true});
    if (result?.appearance && typeof result.appearance.showWaveformSpine === 'boolean') {
      app().applySettings?.(result);
      return true;
    }
    app().notify('波形书脊设置未保存。');
    return false;
  };
  api.requestCurrentWaveformSpine = () => {
    if (spectrumDisposed || isWaveformRestricted()) {
      if (isWaveformRestricted()) app().notify('当前处于受限只读状态，无法按需生成波形书脊。');
      return false;
    }
    const {trackId, isDsd} = currentWaveformTrackInfo();
    if (!trackId) { app().notify('当前没有可生成波形书脊的曲目。'); return false; }
    if (isDsd) { app().notify('DSD 曲目不支持源 PCM 波形书脊。'); return false; }
    return ensureWaveformController().requestComputeCurrent();
  };
  api.seekProgressChanged = fraction => {
    const numeric = Number(fraction);
    const clamped = Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric)) : 0;
    const changed = !hasSpectrumProgress || clamped !== spectrumProgress;
    hasSpectrumProgress = true;
    spectrumProgress = clamped;
    if (changed && !spectrumDisposed) {
      if (isWaveformSpineActive()) renderWaveformCanvas();
      else if (spectrumLevels !== ZERO_LEVELS) renderSpectrumCanvas();
    }
  };
  function spectrum() {
    if (!spectrumController) spectrumController = createSpectrumController({paint: paintSpectrum, now: () => window.performance.now(),
      requestFrame: callback => window.requestAnimationFrame(callback), cancelFrame: frame => window.cancelAnimationFrame(frame)});
    return spectrumController;
  }
  function spectrumAllowed() {
    const state = app().state, player = state.player;
    return !spectrumDisposed && !isWaveformSpineActive() && document.hidden !== true && !motionReduced() && state.capabilities.spectrum === true && state.sources.local?.status !== 'standby' && state.sources.local?.available !== false && player.source === 'local' && player.available === true && player.state === 'playing';
  }
  function cancelSpectrumPoll() { if (spectrumTimer !== null) clearTimeout(spectrumTimer); spectrumTimer = null; }
  function syncSpectrum() {
    if (spectrumDisposed) return;
    spectrum().updatePlayer(spectrumAllowed() ? app().state.player : null);
    if (!spectrum().eligible()) { cancelSpectrumPoll(); return; }
    if (!spectrumInFlight && spectrumTimer === null) spectrumTimer = setTimeout(pollSpectrum, 0);
  }
  async function pollSpectrum() {
    spectrumTimer = null;
    if (spectrumInFlight || !spectrumAllowed() || !spectrum().eligible()) return;
    spectrumInFlight = true;
    const owner = spectrum().owner(), started = window.performance.now();
    try {
      const frame = await app().invoke('player:spectrum', {}, {quiet: true});
      if (spectrumAllowed()) spectrum().receive(frame, {owner, rttMs: Math.max(0, window.performance.now() - started)});
    } finally {
      spectrumInFlight = false;
      if (spectrumAllowed() && spectrum().eligible() && spectrumTimer === null) spectrumTimer = setTimeout(pollSpectrum, Math.max(0, 33 - (window.performance.now() - started)));
    }
  }
  api.openAppearance = (options = {}) => {
    const {node, button, openDialog, state, notify} = app(), c = controller(), body = node('div', 'appearance-settings');
    const swatches = [], modes = [], palette = node('div', 'accent-presets'), modeRow = node('div', 'appearance-modes'), canSave = state.capabilities.persistUIState === true;
    body.classList.toggle('is-cover-mode', c.snapshotTheme().draft.accentMode === 'none');
    for (const [mode, label] of [['none', '封面原色'], ['color', '主题色']]) {
      const control = button(label, 'button appearance-mode', () => { if (appearanceControls) appearanceControls.textEditing = false; c.commitMode(mode); });
      control.dataset.mode = mode; control.disabled = !canSave; control.setAttribute('aria-pressed', String(c.snapshotTheme().draft.accentMode === mode)); modes.push(control); modeRow.append(control);
    }
    body.append(modeRow);
    const picker = node('input', 'accent-picker'), text = node('input', 'accent-text');
    picker.type = 'color'; picker.value = c.snapshot().draft; picker.setAttribute('aria-label', '自定义强调色'); picker.disabled = !canSave;
    text.type = 'text'; text.maxLength = 7; text.value = c.snapshot().draft; text.setAttribute('aria-label', '十六进制强调色'); text.placeholder = '#A8B9FF'; text.spellcheck = false; text.disabled = !canSave;
    for (const [name, value] of PRESETS) {
      const swatch = button(name, 'accent-swatch', () => { if (appearanceControls) appearanceControls.textEditing = false; text.removeAttribute('aria-invalid'); c.commit(value, 'color'); }); swatch.dataset.color = value; swatch.style.setProperty('--swatch', value); swatch.setAttribute('aria-label', `${name} ${value}`); swatch.setAttribute('aria-pressed', String(c.snapshotTheme().draft.accentMode === 'color' && c.snapshot().draft === value)); swatch.disabled = !canSave; swatches.push(swatch); palette.append(swatch);
    }
    picker.addEventListener('input', () => { if (canSave) { if (appearanceControls) appearanceControls.textEditing = false; c.preview(picker.value, 'color'); text.value = picker.value.toUpperCase(); } });
    picker.addEventListener('change', () => { if (canSave) c.commit(picker.value, 'color'); });
    text.addEventListener('input', () => { if (appearanceControls) appearanceControls.textEditing = true; if (canSave) c.preview(text.value, 'color'); });
    const commitText = () => {
      if (!canSave) return;
      if (!normalize(text.value)) { text.setAttribute('aria-invalid', 'true'); notify('请输入完整的六位十六进制颜色，例如 #A8B9FF。'); return; }
      text.removeAttribute('aria-invalid'); if (appearanceControls) appearanceControls.textEditing = false; c.commit(text.value, 'color');
    };
    text.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); commitText(); } });
    const row = node('div', 'custom-accent'); row.append(picker, text, button('应用', 'button', commitText));
    row.children[2].disabled = !canSave;
    body.append(palette, row); openDialog('外观', body, options);
    appearanceControls = {body, picker, text, swatches, modes, textEditing: false};
  };
  api.dialogChanging = () => { if (appearanceControls) { appearanceControls = null; accentController?.cancelPreview(); } };
  api.updateLayout = () => {
    sleeveGesture?.cancel();
    document.body.dataset.layout = layoutMode(window.innerWidth, window.innerHeight);
    if (syncSpectrumCanvasSize() && !isWaveformSpineActive() && spectrumLevels !== ZERO_LEVELS) renderSpectrumCanvas();
    if (syncWaveformCanvasSize() && isWaveformSpineActive()) renderWaveformCanvas();
    extensions.features?.layoutChanged();
  };
  api.diagnosticsLayout = () => {
    const width = window.innerWidth, height = window.innerHeight, devicePixelRatio = window.devicePixelRatio;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 32768 || height > 32768 || !Number.isFinite(devicePixelRatio) || devicePixelRatio < .25 || devicePixelRatio > 16) return null;
    const appReducedMotion = !!app().state.settings.appearance?.reducedMotion;
    const systemReducedMotion = !!reducedMotionMedia?.matches;
    return {width, height, devicePixelRatio,
      horizontalOverflow: Math.max(Number(document.documentElement?.scrollWidth) || 0, Number(document.body.scrollWidth) || 0) > width + 1,
      appReducedMotion, systemReducedMotion, effectiveReducedMotion: appReducedMotion || systemReducedMotion,
      accentColor: controller().snapshot().draft};
  };
  let initialized = false, glassCleanup = null;
  api.dispose = () => {
    if (spectrumDisposed) return;
    spectrumDisposed = true;
    glassCleanup?.(); glassCleanup = null;
    cancelBackdropCleanups();
    sleeveGesture?.cancel();
    cancelPlaybackMotions(); cancelSpectrumPoll(); spectrumController?.dispose();
    waveformController?.dispose(); waveformController = null;
    waveformResizeObserver?.disconnect(); waveformResizeObserver = null;
    clearWaveformCanvas();
    setBaselineBarsHidden(false);
    waveformCanvas?.remove?.();
    waveformCanvas = null;
    waveformCtx = null;
    waveformPalette = null;
    waveformCssWidth = 0;
    waveformCssHeight = 0;
    waveformDpr = 1;
    spectrumResizeObserver?.disconnect(); spectrumResizeObserver = null;
    clearSpectrumCanvas();
    spectrumCanvas?.remove?.();
    spectrumCanvas = null;
    spectrumCtx = null;
    spectrumGradients = null;
    spectrumCssWidth = 0;
    spectrumCssHeight = 0;
    spectrumDpr = 1;
    spectrumProgress = 0;
    hasSpectrumProgress = false;
    spectrumLevels = ZERO_LEVELS;
  };
  api.init = () => {
    if (initialized) return; initialized = true;
    const onDialogClose = () => api.dialogChanging();
    const onWindowBlur = () => sleeveGesture?.cancel();
    const motionPreferenceChanged = () => { if (motionReduced()) cancelPlaybackMotions(); syncSpectrum(); api.updateBackdrop(); };
    const onVisibilityChange = () => { syncWaveformSpine(); syncSpectrum(); };
    app().$('dialog')?.addEventListener('close', onDialogClose);
    api.updateLayout(); window.addEventListener?.('resize', api.updateLayout);
    app().$('footerWave').classList.add('spectrum-empty'); app().$('footerWavePlayed').classList.add('spectrum-empty');
    reducedMotionMedia?.addEventListener?.('change', motionPreferenceChanged);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener?.('blur', onWindowBlur);
    const deck = app().$('listeningDeck');
    const listeningSearch = app().$('listeningSearch');
    sleeveGesture = createSleeveGesture({
      preview: (offset, dragging) => { deck.style.setProperty('--sleeve-drag', `${offset}px`); deck.classList.toggle('sleeve-dragging', dragging); },
      commit: (direction, key) => {
        if (gestureBusy || app().isPlaybackPending() || key !== gestureKey() || app().$(direction).disabled || !app().state.immersive) return;
        gestureBusy = true; deck.setAttribute('aria-busy', 'true');
        Promise.resolve(app().commandTransport(direction)).finally(() => { gestureBusy = false; deck.removeAttribute('aria-busy'); });
      }
    });
    const onDeckDragStart = event => event.preventDefault();
    const onDeckPointerDown = event => {
      if (gestureBusy || app().isPlaybackPending() || !app().state.immersive) return;
      sleeveGesture.start({pointerId: event.pointerId, x: event.clientX, y: event.clientY, width: deck.getBoundingClientRect().width, key: gestureKey(), primary: event.isPrimary !== false, button: event.button || 0});
    };
    const onDeckPointerMove = event => {
      if (sleeveGesture.move({pointerId: event.pointerId, x: event.clientX, y: event.clientY})) {
        event.preventDefault(); if (!deck.hasPointerCapture?.(event.pointerId)) deck.setPointerCapture?.(event.pointerId);
      }
    };
    const onDeckPointerUp = event => {
      sleeveGesture.end({pointerId: event.pointerId, key: gestureKey()});
      if (deck.hasPointerCapture?.(event.pointerId)) deck.releasePointerCapture(event.pointerId);
    };
    const onDeckPointerCancel = () => sleeveGesture.cancel();
    const onDeckLostPointerCapture = () => sleeveGesture.cancel();
    const onDeckClick = event => { if (sleeveGesture.consumeClick(event.detail)) { event.preventDefault(); event.stopImmediatePropagation(); } };
    const onListeningSearchClick = () => {
      extensions.features?.leaveImmersive();
      app().$('search').focus();
    };
    deck?.addEventListener('dragstart', onDeckDragStart);
    deck?.addEventListener('pointerdown', onDeckPointerDown);
    deck?.addEventListener('pointermove', onDeckPointerMove);
    deck?.addEventListener('pointerup', onDeckPointerUp);
    deck?.addEventListener('pointercancel', onDeckPointerCancel);
    deck?.addEventListener('lostpointercapture', onDeckLostPointerCapture);
    deck?.addEventListener('click', onDeckClick, true);
    listeningSearch?.addEventListener('click', onListeningSearchClick);
    glassCleanup = () => {
      app().$('dialog')?.removeEventListener('close', onDialogClose);
      window.removeEventListener?.('resize', api.updateLayout);
      window.removeEventListener?.('blur', onWindowBlur);
      document.removeEventListener?.('visibilitychange', onVisibilityChange);
      reducedMotionMedia?.removeEventListener?.('change', motionPreferenceChanged);
      deck?.removeEventListener('dragstart', onDeckDragStart);
      deck?.removeEventListener('pointerdown', onDeckPointerDown);
      deck?.removeEventListener('pointermove', onDeckPointerMove);
      deck?.removeEventListener('pointerup', onDeckPointerUp);
      deck?.removeEventListener('pointercancel', onDeckPointerCancel);
      deck?.removeEventListener('lostpointercapture', onDeckLostPointerCapture);
      deck?.removeEventListener('click', onDeckClick, true);
      listeningSearch?.removeEventListener('click', onListeningSearchClick);
    };
  };
  function gestureKey() {
    const player = app().state.player, id = player.currentTrackId || player.currentTrack?.id;
    return player.source === 'local' && player.available === true && ['playing', 'paused'].includes(player.state) && typeof id === 'string' && id ? `${player.source}:${id}:${player.generation ?? ''}` : null;
  }
  return Object.freeze(api);
  }});
})();
