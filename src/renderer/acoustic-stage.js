'use strict';

(() => {
  const BANDS = 48;
  // Exact analytic critically-damped 2nd-order spring frequencies (rad/s)
  // Smooths 20Hz native FFT packets into C1/C2 continuous motion at 60-240Hz rAF.
  const OMEGA_UP = 18.0;
  const OMEGA_DOWN = 10.5;
  const PEAK_GRAVITY = 0.000011;
  const EPSILON = 0.0004;

  function extractAmbientRgbFromImage(image) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 20;
      canvas.height = 20;
      const ctx = canvas.getContext?.('2d');
      if (!ctx || typeof ctx.drawImage !== 'function' || typeof ctx.getImageData !== 'function') return null;
      ctx.drawImage(image, 0, 0, 20, 20);
      const data = ctx.getImageData(0, 0, 20, 20).data;
      let rSum = 0, gSum = 0, bSum = 0, weightSum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const sat = max > 0 ? (max - min) / max : 0;
        const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        if (luma < 0.08 || luma > 0.94) continue;
        const w = 0.25 + sat * 1.6;
        rSum += r * w;
        gSum += g * w;
        bSum += b * w;
        weightSum += w;
      }
      if (!(weightSum > 0)) return null;
      const r = Math.round(Math.min(240, (rSum / weightSum) * 0.8 + 48));
      const g = Math.round(Math.min(240, (gSum / weightSum) * 0.8 + 48));
      const b = Math.round(Math.min(240, (bSum / weightSum) * 0.8 + 56));
      return `${r}, ${g}, ${b}`;
    } catch {
      return null;
    }
  }

  function catmullRom(p0, p1, p2, p3, t) {
    const t2 = t * t, t3 = t2 * t;
    const v = 0.5 * (
      (2 * p1) +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3
    );
    return Math.max(0, Math.min(1, v));
  }

  function sampleBandCurve(arr, frac) {
    const pos = Math.max(0, Math.min(BANDS - 1, frac * (BANDS - 1)));
    const i1 = Math.floor(pos);
    const t = pos - i1;
    const i0 = Math.max(0, i1 - 1);
    const i2 = Math.min(BANDS - 1, i1 + 1);
    const i3 = Math.min(BANDS - 1, i1 + 2);
    return catmullRom(arr[i0], arr[i1], arr[i2], arr[i3], t);
  }

  function spatialSmooth5(src, dst) {
    for (let i = 0; i < BANDS; i++) {
      const a = src[Math.max(0, i - 2)];
      const b = src[Math.max(0, i - 1)];
      const c = src[i];
      const d = src[Math.min(BANDS - 1, i + 1)];
      const e = src[Math.min(BANDS - 1, i + 2)];
      dst[i] = a * 0.06 + b * 0.22 + c * 0.44 + d * 0.22 + e * 0.06;
    }
  }

  function createAcousticStage({app}) {
    const {$, node} = app;
    const lifecycle = typeof AbortController === 'function' ? new AbortController() : null;
    let active = false;
    let canvas = null;
    let ctx = null;
    let resizeObserver = null;
    const targets = new Float32Array(BANDS);
    const pos = new Float32Array(BANDS);
    const vel = new Float32Array(BANDS);
    const peaks = new Float32Array(BANDS);
    const peakVel = new Float32Array(BANDS);
    const visual = new Float32Array(BANDS);
    const peakVisual = new Float32Array(BANDS);
    let rafId = null;
    let lastFrameAt = 0;
    let lastAmbientUrl = '';
    let ambientToken = 0;
    let cachedCssW = 0;
    let cachedCssH = 0;
    let cachedDpr = 1;
    let gradCache = null;

    function updateAmbientFromCover(url) {
      if (!url || !app.isSafeCoverUrl?.(url)) {
        lastAmbientUrl = '';
        document.body.style.removeProperty('--cover-ambient-rgb');
        return;
      }
      if (url === lastAmbientUrl) return;
      lastAmbientUrl = url;
      const token = ++ambientToken;
      if (typeof document.createElement !== 'function') return;
      const img = document.createElement('img');
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.addEventListener('load', () => {
        if (token !== ambientToken) return;
        const rgb = extractAmbientRgbFromImage(img);
        img.removeAttribute?.('src');
        if (rgb) document.body.style.setProperty('--cover-ambient-rgb', rgb);
        else document.body.style.removeProperty('--cover-ambient-rgb');
      }, {once: true});
      img.addEventListener('error', () => {
        if (token === ambientToken) {
          lastAmbientUrl = '';
          document.body.style.removeProperty('--cover-ambient-rgb');
        }
      }, {once: true});
      img.src = url;
    }

    function measureCanvas() {
      if (!canvas) return false;
      const rect = canvas.getBoundingClientRect?.();
      const w = Number(rect?.width) || canvas.clientWidth || 0;
      const h = Number(rect?.height) || canvas.clientHeight || 0;
      if (!(w > 0) || !(h > 0)) return false;
      const dpr = Math.max(1, Math.min(3, Number(window.devicePixelRatio) || 1));
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (canvas.width !== pw || canvas.height !== ph || cachedCssW !== w || cachedCssH !== h || cachedDpr !== dpr) {
        canvas.width = pw;
        canvas.height = ph;
        cachedCssW = w;
        cachedCssH = h;
        cachedDpr = dpr;
        gradCache = null;
      }
      return true;
    }

    function sizeCanvas() {
      if (!canvas) return false;
      if (cachedCssW > 0 && cachedCssH > 0 && canvas.width > 0 && canvas.height > 0) return true;
      return measureCanvas();
    }

    function isLightSurface() {
      return document.body?.dataset?.theme === 'paper-light' && !document.body?.classList?.contains?.('listening');
    }

    function readAccentRgb(isLight) {
      if (isLight) {
        const computed = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(document.body)?.getPropertyValue?.('--accent-readable-rgb')?.trim() : '';
        return document.body.style.getPropertyValue('--accent-readable-rgb').trim() || computed || '59, 86, 194';
      }
      return document.body.style.getPropertyValue('--cover-ambient-rgb').trim()
        || document.body.style.getPropertyValue('--accent-readable-rgb').trim()
        || '168, 185, 255';
    }

    function stepPhysics(dtMs) {
      if (app.isMotionReduced?.()) {
        for (let i = 0; i < BANDS; i++) {
          pos[i] = targets[i];
          vel[i] = 0;
          peaks[i] = targets[i];
          peakVel[i] = 0;
        }
        return false;
      }
      const clampedMs = Math.max(1, Math.min(50, dtMs));
      const dt = clampedMs / 1000;
      let moving = false;
      for (let i = 0; i < BANDS; i++) {
        const tgt = targets[i];
        const cur = pos[i];
        const v0 = vel[i];
        const x0 = cur - tgt;
        const omega = tgt >= cur ? OMEGA_UP : OMEGA_DOWN;
        const exp = Math.exp(-omega * dt);
        const c2 = v0 + omega * x0;
        let next = tgt + (x0 + c2 * dt) * exp;
        let nextVel = (v0 - omega * c2 * dt) * exp;

        if (next <= 0) {
          next = 0;
          nextVel = 0;
        } else if (next >= 1) {
          next = 1;
          nextVel = 0;
        } else if (Math.abs(next - tgt) < EPSILON && Math.abs(nextVel) < 0.008) {
          next = tgt;
          nextVel = 0;
        }
        pos[i] = next;
        vel[i] = nextVel;
        if (next > EPSILON || Math.abs(next - tgt) >= EPSILON || Math.abs(nextVel) >= 0.008) moving = true;

        if (next >= peaks[i]) {
          peaks[i] = next;
          peakVel[i] = 0;
        } else if (peaks[i] > 0.002) {
          peakVel[i] += PEAK_GRAVITY * clampedMs;
          peaks[i] = Math.max(next, peaks[i] - peakVel[i] * clampedMs);
          moving = true;
        } else {
          peaks[i] = 0;
          peakVel[i] = 0;
        }
      }
      return moving;
    }

    function addRoundedTopBarPath(c, x, y, w, h, r) {
      const rad = Math.max(0, Math.min(r, w / 2, h));
      if (typeof c.roundRect === 'function') {
        c.roundRect(x, y, w, h, [rad, rad, 0.5, 0.5]);
      } else {
        c.rect(x, y, w, h);
      }
    }

    function getGradients(c, padX, padTop, plotW, plotH, accentRgb, isLight) {
      if (gradCache && gradCache.accentRgb === accentRgb && gradCache.plotW === plotW && gradCache.plotH === plotH && gradCache.isLight === isLight) {
        return gradCache;
      }
      if (typeof c.createLinearGradient !== 'function') {
        gradCache = {accentRgb, plotW, plotH, isLight, glow: null, vertical: `rgba(${accentRgb}, 0.9)`, crest: isLight ? `rgba(${accentRgb}, 0.92)` : 'rgba(255, 255, 255, 0.82)'};
        return gradCache;
      }
      const glow = c.createLinearGradient(0, padTop, 0, padTop + plotH);
      glow.addColorStop(0, `rgba(${accentRgb}, ${isLight ? 0.2 : 0.26})`);
      glow.addColorStop(0.5, `rgba(${accentRgb}, ${isLight ? 0.08 : 0.1})`);
      glow.addColorStop(1, `rgba(${accentRgb}, 0.0)`);
      const vertical = c.createLinearGradient(0, padTop, 0, padTop + plotH);
      vertical.addColorStop(0, isLight ? `rgba(${accentRgb}, 0.95)` : 'rgba(255, 255, 255, 0.96)');
      vertical.addColorStop(0.22, `rgba(${accentRgb}, ${isLight ? 0.86 : 0.92})`);
      vertical.addColorStop(0.62, `rgba(${accentRgb}, ${isLight ? 0.45 : 0.48})`);
      vertical.addColorStop(1, `rgba(${accentRgb}, ${isLight ? 0.12 : 0.1})`);
      const crest = c.createLinearGradient(padX, 0, padX + plotW, 0);
      crest.addColorStop(0, `rgba(${accentRgb}, ${isLight ? 0.72 : 0.65})`);
      crest.addColorStop(0.35, isLight ? 'rgba(23, 25, 31, 0.84)' : 'rgba(255, 255, 255, 0.9)');
      crest.addColorStop(0.7, `rgba(${accentRgb}, 0.92)`);
      crest.addColorStop(1, isLight ? `rgba(${accentRgb}, 0.72)` : 'rgba(220, 232, 255, 0.68)');
      gradCache = {accentRgb, plotW, plotH, isLight, glow, vertical, crest};
      return gradCache;
    }

    function paint() {
      if (!active || !canvas || document.hidden) return;
      if (!sizeCanvas()) return;
      ctx = ctx || canvas.getContext?.('2d');
      if (!ctx) return;
      const dpr = cachedDpr;
      const width = cachedCssW || (canvas.width / dpr);
      const height = cachedCssH || (canvas.height / dpr);
      const padX = 14, padTop = 18, padBottom = 24;
      const plotW = Math.max(20, width - padX * 2);
      const plotH = Math.max(20, height - padTop - padBottom);
      const isLight = isLightSurface();
      const accentRgb = readAccentRgb(isLight);
      const grads = getGradients(ctx, padX, padTop, plotW, plotH, accentRgb, isLight);

      spatialSmooth5(pos, visual);
      spatialSmooth5(peaks, peakVisual);

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // Minimal hairline grid references
      ctx.strokeStyle = isLight ? 'rgba(20, 24, 34, 0.08)' : 'rgba(255, 255, 255, 0.048)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const frac of [0.25, 0.5, 0.75]) {
        const y = padTop + frac * plotH;
        ctx.moveTo(padX, y);
        ctx.lineTo(padX + plotW, y);
      }
      ctx.stroke();

      // 1. 10x high-density continuous ambient spline glow (~1 sample/px, up to 480 samples)
      const curveSamples = Math.max(240, Math.min(480, Math.round(plotW)));
      if (grads.glow) {
        ctx.beginPath();
        ctx.moveTo(padX, padTop + plotH);
        for (let s = 0; s <= curveSamples; s++) {
          const frac = s / curveSamples;
          const v = sampleBandCurve(visual, frac);
          ctx.lineTo(padX + frac * plotW, padTop + (1 - v) * plotH);
        }
        ctx.lineTo(padX + plotW, padTop + plotH);
        ctx.closePath();
        ctx.fillStyle = grads.glow;
        ctx.fill();
      }

      // 2. Ultra-dense high-resolution smooth gradient filaments batched into a single path fill
      const filamentCount = Math.max(120, Math.min(360, Math.round(plotW / 2.2)));
      const pitch = plotW / filamentCount;
      const barW = Math.max(1.1, Math.min(1.85, pitch * 0.6));
      const offsetX = padX + (pitch - barW) * 0.5;

      ctx.fillStyle = grads.vertical;
      ctx.beginPath();
      let anyBar = false;
      for (let i = 0; i < filamentCount; i++) {
        const frac = filamentCount > 1 ? i / (filamentCount - 1) : 0;
        const v = sampleBandCurve(visual, frac);
        const h = v * plotH;
        if (h > 0.5) {
          addRoundedTopBarPath(ctx, offsetX + i * pitch, padTop + plotH - h, barW, h, barW * 0.5);
          anyBar = true;
        }
      }
      if (anyBar) ctx.fill();

      // 3. Continuous luminous crest stroke across the full 10x spline curve
      ctx.beginPath();
      let crestEnergy = 0;
      for (let s = 0; s <= curveSamples; s++) {
        const frac = s / curveSamples;
        const v = sampleBandCurve(visual, frac);
        if (v > crestEnergy) crestEnergy = v;
        const x = padX + frac * plotW;
        const y = padTop + (1 - v) * plotH;
        if (s === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      if (crestEnergy > 0.008) {
        ctx.lineWidth = 1.5;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = grads.crest;
        ctx.stroke();
      }

      // 4. Gossamer floating peak-hold continuous spline ribbon
      let peakEnergy = 0;
      ctx.beginPath();
      for (let s = 0; s <= curveSamples; s++) {
        const frac = s / curveSamples;
        const p = sampleBandCurve(peakVisual, frac);
        if (p > peakEnergy) peakEnergy = p;
        const x = padX + frac * plotW;
        const y = padTop + (1 - p) * plotH - 2.5;
        if (s === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      if (peakEnergy > 0.025) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = isLight ? 'rgba(20, 24, 34, 0.28)' : 'rgba(255, 255, 255, 0.36)';
        ctx.stroke();
      }

      // Subtle frequency anchor ticks
      ctx.font = '10px "Cascadia Mono", Consolas, monospace';
      ctx.fillStyle = isLight ? 'rgba(28, 32, 42, 0.56)' : 'rgba(206, 214, 228, 0.42)';
      for (const [frac, label] of [[0.03, '60Hz'], [0.25, '250Hz'], [0.49, '1kHz'], [0.74, '4kHz'], [0.94, '16kHz']]) {
        ctx.fillText(label, padX + frac * plotW - 12, height - 6);
      }
      ctx.restore();
    }

    function cancelLoop() {
      if (rafId !== null) {
        if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastFrameAt = 0;
    }

    function scheduleLoop() {
      if (!active || document.hidden || rafId !== null || typeof window.requestAnimationFrame !== 'function') return;
      if (app.isMotionReduced?.()) {
        stepPhysics(16);
        paint();
        return;
      }
      rafId = window.requestAnimationFrame(ts => {
        rafId = null;
        if (!active || document.hidden) return;
        const nowTs = Number.isFinite(ts) ? ts : (window.performance?.now?.() || Date.now());
        const dt = lastFrameAt ? nowTs - lastFrameAt : 16;
        lastFrameAt = nowTs;
        const moving = stepPhysics(dt);
        paint();
        if (moving) scheduleLoop();
      });
    }

    document.addEventListener?.('visibilitychange', () => {
      if (document.hidden) cancelLoop();
      else if (active) { measureCanvas(); paint(); scheduleLoop(); }
    }, lifecycle ? {signal: lifecycle.signal} : undefined);

    function mount() {
      const host = $('cabinAcousticBody');
      if (!host) return;
      if (!canvas || !host.contains(canvas)) {
        resizeObserver?.disconnect();
        resizeObserver = null;
        cachedCssW = 0; cachedCssH = 0; gradCache = null;
        host.replaceChildren();
        const wrap = node('div', 'acoustic-stage-wrap');
        const box = node('div', 'acoustic-stage-canvas-box');
        canvas = document.createElement('canvas');
        canvas.className = 'acoustic-stage-canvas';
        canvas.setAttribute('aria-label', '48 段频谱');
        box.append(canvas);
        wrap.append(box);
        host.append(wrap);
        ctx = null;

        if (typeof window.ResizeObserver === 'function') {
          resizeObserver = new window.ResizeObserver(() => {
            measureCanvas();
            if (active) paint();
          });
          resizeObserver.observe(box);
        }
      }
      active = true;
      measureCanvas();
      stepPhysics(16);
      paint();
      scheduleLoop();
    }

    function unmount() {
      active = false;
      cancelLoop();
      pos.fill(0);
      vel.fill(0);
      peaks.fill(0);
      peakVel.fill(0);
    }

    function onSpectrumLevels(levels) {
      if (Array.isArray(levels) && levels.length === BANDS) {
        for (let i = 0; i < BANDS; i++) {
          targets[i] = Math.max(0, Math.min(1, Number(levels[i]) || 0));
        }
      } else {
        targets.fill(0);
      }
      if (active) {
        if (app.isMotionReduced?.()) {
          cancelLoop();
          stepPhysics(16);
          paint();
        } else if (typeof window.requestAnimationFrame === 'function') {
          scheduleLoop();
        } else {
          stepPhysics(16);
          paint();
        }
      }
    }

    function playerChanged() {
      const player = app.state.player;
      const track = app.getTrack(player.currentTrackId) || player.currentTrack || null;
      updateAmbientFromCover(app.coverUrl(track, 'thumbnail'));
    }

    function dispose() {
      unmount();
      resizeObserver?.disconnect();
      resizeObserver = null;
      canvas = null;
      ctx = null;
      lifecycle?.abort();
    }

    return Object.freeze({mount, unmount, onSpectrumLevels, playerChanged, dispose});
  }

  if (typeof window !== 'undefined') {
    (window.StillModules ||= []).push({name: 'acousticStage', create: createAcousticStage});
  }
})();
