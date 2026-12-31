'use strict';

(() => {
  function parseFiniteMetric(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return NaN;
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
  }

  const fmtDb = (val, unit) => Number.isFinite(val) ? `${val.toFixed(2)} ${unit}` : '未知';
  const fmtScalarDb = val => Number.isFinite(val) ? `${val.toFixed(2)} dB` : '—';
  const CURRENT_ANALYSIS_VERSION = 'still-pcm-analysis-v2';
  const DR_CUSTOM_LABEL = '本应用自定义动态跨度（3s P95–P10，非标准 TT DR）';
  const DEFAULT_COMPARE_MAX_OFFSET = 4096;
  const DEFAULT_ABX_MAX_OFFSET = 16384;
  const MAX_OFFSET_FRAMES = 16384;
  const MEASUREMENT_REF_RE = /^ref1_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
  const STFT_RULE_LABELS = Object.freeze({
    'channel-mean-power-max-per-bucket': '声道平均功率后按时间桶取最大值'
  });

  function readChartPalette() {
    const body = document.body;
    const theme = body?.dataset?.theme || 'obsidian';
    const isLight = theme === 'paper-light' && !body?.classList?.contains?.('listening');
    const computed = typeof window.getComputedStyle === 'function' && body ? window.getComputedStyle(body) : null;
    const readVar = name => (body?.style?.getPropertyValue?.(name) || computed?.getPropertyValue?.(name) || '').trim();
    const surfaceCanvas = readVar('--surface-canvas') || (isLight ? '#f4f2ed' : theme === 'warm-studio' ? '#121110' : '#0b0d11');
    const accent = readVar('--accent-readable') || (isLight ? '#3B56C2' : '#A8B9FF');
    const accentRgb = readVar('--accent-readable-rgb') || (isLight ? '59, 86, 194' : '168, 185, 255');
    const inkPrimary = readVar('--ink-primary') || (isLight ? 'rgba(23, 25, 31, 0.94)' : 'rgba(236, 240, 248, 0.92)');
    const inkSecondary = readVar('--ink-secondary') || (isLight ? 'rgba(28, 32, 42, 0.78)' : 'rgba(214, 219, 229, 0.78)');
    return {theme, isLight, surfaceCanvas, accent, accentRgb, inkPrimary, inkSecondary};
  }

  function parseRgbTuple(rgbText, fallback) {
    const parts = String(rgbText || '').split(',').map(part => Number(part.trim()));
    if (parts.length === 3 && parts.every(n => Number.isFinite(n) && n >= 0 && n <= 255)) {
      return parts.map(n => Math.round(n));
    }
    return fallback;
  }

  function stftColorChannels(norm, palette) {
    const t = Math.max(0, Math.min(1, Number.isFinite(norm) ? norm : 0));
    const accent = parseRgbTuple(palette.accentRgb, palette.isLight ? [59, 86, 194] : [168, 185, 255]);
    if (palette.isLight) {
      if (t < 0.55) {
        const k = t / 0.55;
        return [
          Math.round(240 + (accent[0] - 240) * k),
          Math.round(237 + (accent[1] - 237) * k),
          Math.round(230 + (accent[2] - 230) * k)
        ];
      }
      const k = (t - 0.55) / 0.45;
      return [
        Math.round(accent[0] + (23 - accent[0]) * k),
        Math.round(accent[1] + (28 - accent[1]) * k),
        Math.round(accent[2] + (68 - accent[2]) * k)
      ];
    }
    const base = palette.theme === 'warm-studio' ? [22, 19, 17] : [12, 15, 22];
    const peak = palette.theme === 'warm-studio' ? [246, 222, 180] : [245, 248, 255];
    if (t < 0.65) {
      const k = t / 0.65;
      return [
        Math.round(base[0] + (accent[0] - base[0]) * k),
        Math.round(base[1] + (accent[1] - base[1]) * k),
        Math.round(base[2] + (accent[2] - base[2]) * k)
      ];
    }
    const k = (t - 0.65) / 0.35;
    return [
      Math.round(accent[0] + (peak[0] - accent[0]) * k),
      Math.round(accent[1] + (peak[1] - accent[1]) * k),
      Math.round(accent[2] + (peak[2] - accent[2]) * k)
    ];
  }

  function isValidStft(stft) {
    if (!stft || typeof stft !== 'object') return false;
    const bands = Number(stft.freqBands);
    const buckets = Number(stft.timeBuckets);
    const values = stft.values;
    if (!Number.isSafeInteger(bands) || bands < 1 || !Number.isSafeInteger(buckets) || buckets < 1) return false;
    if (!values || typeof values.length !== 'number' || values.length < bands * buckets) return false;
    return true;
  }

  function formatHzShort(hz) {
    const num = Number(hz);
    if (!Number.isFinite(num) || num < 0) return '—';
    return num >= 1000 ? `${(num / 1000).toFixed(num % 1000 === 0 ? 0 : 1)}k` : `${Math.round(num)}`;
  }

  function formatStftSummary(stft) {
    const win = Number.isFinite(Number(stft.windowFrames)) ? Number(stft.windowFrames) : 2048;
    const hop = Number.isFinite(Number(stft.hopFrames)) ? Number(stft.hopFrames) : 512;
    const nyquist = Number.isFinite(Number(stft.nyquistHz))
      ? Number(stft.nyquistHz)
      : (Array.isArray(stft.freqBoundsHz) && stft.freqBoundsHz.length ? Number(stft.freqBoundsHz.at(-1)?.[1]) : NaN);
    const freqRange = Number.isFinite(nyquist) ? `0–${Math.round(nyquist)} Hz` : '未知';
    const minDb = Number.isFinite(Number(stft.scaleRangeDb?.[0])) ? Number(stft.scaleRangeDb[0]) : -120;
    const maxDb = Number.isFinite(Number(stft.scaleRangeDb?.[1])) ? Number(stft.scaleRangeDb[1]) : 0;
    const unit = typeof stft.unit === 'string' && stft.unit.trim() ? stft.unit.trim() : 'dBFS';
    const rawRule = typeof stft.aggregationRule === 'string' && stft.aggregationRule.trim() ? stft.aggregationRule.trim() : 'channel-mean-power-max-per-bucket';
    const ruleLabel = STFT_RULE_LABELS[rawRule] ? `${STFT_RULE_LABELS[rawRule]} (${rawRule})` : rawRule;
    const endSec = Array.isArray(stft.timeBoundsSec) && stft.timeBoundsSec.length ? Number(stft.timeBoundsSec.at(-1)?.[1]) : NaN;
    const timeText = Number.isFinite(endSec) ? ` · 时长 0–${endSec.toFixed(2)} s` : '';
    return `STFT 频谱摘要：窗长 ${win} · 步长 ${hop} · 频率范围 ${freqRange} · 频带 ${stft.freqBands} × 时间桶 ${stft.timeBuckets}${timeText} · 单位 ${unit} · 固定标尺 [${minDb}, ${maxDb}] ${unit} · 聚合规则：${ruleLabel}`;
  }

  function drawBandEnergyChart(canvas, bands) {
    if (!canvas || !Array.isArray(bands) || !bands.length) return;
    const rect = canvas.getBoundingClientRect?.();
    const cssW = Number(rect?.width) || canvas.clientWidth || 560;
    const cssH = Number(rect?.height) || canvas.clientHeight || 220;
    const dpr = Math.max(1, Math.min(3, Number(window.devicePixelRatio) || 1));
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    const palette = readChartPalette();
    const {isLight, surfaceCanvas, accent, accentRgb, inkPrimary, inkSecondary} = palette;
    const padL = 44, padR = 16, padT = 22, padB = 34;
    const plotW = Math.max(40, cssW - padL - padR);
    const plotH = Math.max(40, cssH - padT - padB);
    const maxFrac = Math.max(0.05, ...bands.map(b => Number(b.fraction) || 0));

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = surfaceCanvas;
    ctx.fillRect(0, 0, cssW, cssH);

    // Horizontal grid
    ctx.strokeStyle = isLight ? 'rgba(20, 24, 34, 0.14)' : 'rgba(155, 165, 182, 0.16)';
    ctx.lineWidth = 1;
    ctx.font = '10.5px "Cascadia Mono", Consolas, monospace';
    ctx.fillStyle = inkSecondary;
    ctx.textAlign = 'left';
    for (let i = 0; i <= 4; i++) {
      const ratio = i / 4;
      const y = padT + (1 - ratio) * plotH;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillText(`${(maxFrac * ratio * 100).toFixed(0)}%`, 6, y + 3);
    }

    const step = plotW / bands.length;
    const barW = Math.max(14, Math.min(54, step * 0.62));
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, accent);
    grad.addColorStop(1, `rgba(${accentRgb}, 0.22)`);

    bands.forEach((band, idx) => {
      const frac = Math.max(0, Number(band.fraction) || 0);
      const h = (frac / maxFrac) * plotH;
      const cx = padL + (idx + 0.5) * step;
      const x = cx - barW / 2;
      const y = padT + plotH - h;
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, barW, Math.max(2, h));

      // Value label above bar
      ctx.fillStyle = inkPrimary;
      ctx.textAlign = 'center';
      ctx.fillText(`${(frac * 100).toFixed(1)}%`, cx, Math.max(12, y - 6));

      // Band frequency label below bar
      ctx.fillStyle = inkSecondary;
      const lo = formatHzShort(band.minHz);
      const hi = formatHzShort(band.maxHz);
      ctx.fillText(`${lo}–${hi}`, cx, cssH - 12);
    });
    ctx.restore();
  }

  function drawStftSpectrogram(canvas, stft) {
    if (!canvas || !isValidStft(stft)) return;
    const rect = canvas.getBoundingClientRect?.();
    const cssW = Number(rect?.width) || canvas.clientWidth || 560;
    const cssH = Number(rect?.height) || canvas.clientHeight || 220;
    const dpr = Math.max(1, Math.min(3, Number(window.devicePixelRatio) || 1));
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    const palette = readChartPalette();
    const {isLight, surfaceCanvas, inkPrimary, inkSecondary} = palette;
    const padL = 48, padR = 56, padT = 18, padB = 30;
    const plotW = Math.max(40, cssW - padL - padR);
    const plotH = Math.max(40, cssH - padT - padB);
    const minDb = Number.isFinite(Number(stft.scaleRangeDb?.[0])) ? Number(stft.scaleRangeDb[0]) : -120;
    const maxDb = Number.isFinite(Number(stft.scaleRangeDb?.[1])) ? Number(stft.scaleRangeDb[1]) : 0;
    const spanDb = Math.max(1, maxDb - minDb);
    const freqBands = stft.freqBands;
    const timeBuckets = stft.timeBuckets;
    const values = stft.values;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = surfaceCanvas;
    ctx.fillRect(0, 0, cssW, cssH);

    let drewImage = false;
    if (typeof ctx.drawImage === 'function' && typeof document.createElement === 'function') {
      const off = document.createElement('canvas');
      off.width = timeBuckets;
      off.height = freqBands;
      const offCtx = off.getContext?.('2d');
      if (typeof offCtx?.createImageData === 'function' && typeof offCtx?.putImageData === 'function') {
        const image = offCtx.createImageData(timeBuckets, freqBands);
        const pixels = image.data;
        for (let t = 0; t < timeBuckets; t++) {
          for (let f = 0; f < freqBands; f++) {
            const db = Number(values[t * freqBands + f]);
            const norm = Number.isFinite(db) ? (db - minDb) / spanDb : 0;
            const [r, g, b] = stftColorChannels(norm, palette);
            const row = freqBands - 1 - f;
            const pos = (row * timeBuckets + t) * 4;
            pixels[pos] = r;
            pixels[pos + 1] = g;
            pixels[pos + 2] = b;
            pixels[pos + 3] = 255;
          }
        }
        offCtx.putImageData(image, 0, 0);
        if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = false;
        ctx.drawImage(off, padL, padT, plotW, plotH);
        drewImage = true;
      }
    }

    if (!drewImage) {
      const cols = Math.min(timeBuckets, Math.max(1, Math.min(48, Math.floor(plotW / 6))));
      const rows = Math.min(freqBands, Math.max(1, Math.min(24, Math.floor(plotH / 6))));
      const cellW = plotW / cols;
      const cellH = plotH / rows;
      for (let c = 0; c < cols; c++) {
        const t0 = Math.floor(c * timeBuckets / cols);
        const t1 = Math.max(t0 + 1, Math.floor((c + 1) * timeBuckets / cols));
        for (let r = 0; r < rows; r++) {
          const f0 = Math.floor(r * freqBands / rows);
          const f1 = Math.max(f0 + 1, Math.floor((r + 1) * freqBands / rows));
          let peak = minDb;
          for (let t = t0; t < t1; t++) {
            for (let f = f0; f < f1; f++) {
              const db = Number(values[t * freqBands + f]);
              if (Number.isFinite(db) && db > peak) peak = db;
            }
          }
          const [cr, cg, cb] = stftColorChannels((peak - minDb) / spanDb, palette);
          ctx.fillStyle = `rgb(${cr}, ${cg}, ${cb})`;
          const y = padT + plotH - (r + 1) * cellH;
          ctx.fillRect(padL + c * cellW, y, cellW, cellH);
        }
      }
    }

    // Plot border
    ctx.strokeStyle = isLight ? 'rgba(20, 24, 34, 0.24)' : 'rgba(214, 219, 229, 0.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, padT);
    ctx.lineTo(padL, padT + plotH);
    ctx.lineTo(padL + plotW, padT + plotH);
    ctx.stroke();

    // Frequency axis labels
    const nyquist = Number.isFinite(Number(stft.nyquistHz))
      ? Number(stft.nyquistHz)
      : (Array.isArray(stft.freqBoundsHz) && stft.freqBoundsHz.length ? Number(stft.freqBoundsHz.at(-1)?.[1]) : NaN);
    ctx.font = '10.5px "Cascadia Mono", Consolas, monospace';
    ctx.fillStyle = inkSecondary;
    ctx.textAlign = 'right';
    ctx.fillText(Number.isFinite(nyquist) ? `${formatHzShort(nyquist)}` : '—', padL - 6, padT + 8);
    ctx.fillText(Number.isFinite(nyquist) ? `${formatHzShort(nyquist / 2)}` : '—', padL - 6, padT + plotH / 2 + 3);
    ctx.fillText('0 Hz', padL - 6, padT + plotH);

    // Time axis labels
    const endSec = Array.isArray(stft.timeBoundsSec) && stft.timeBoundsSec.length ? Number(stft.timeBoundsSec.at(-1)?.[1]) : NaN;
    ctx.textAlign = 'left';
    ctx.fillText('0s', padL, cssH - 10);
    if (Number.isFinite(endSec) && endSec > 0) {
      ctx.textAlign = 'center';
      ctx.fillText(`${(endSec / 2).toFixed(1)}s`, padL + plotW / 2, cssH - 10);
      ctx.textAlign = 'right';
      ctx.fillText(`${endSec.toFixed(1)}s`, padL + plotW, cssH - 10);
    }

    // Colorbar legend (dBFS)
    const barX = padL + plotW + 10;
    const barW = 10;
    const barGrad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    for (const stop of [0, 0.35, 0.7, 1]) {
      const [cr, cg, cb] = stftColorChannels(1 - stop, palette);
      barGrad.addColorStop(stop, `rgb(${cr}, ${cg}, ${cb})`);
    }
    ctx.fillStyle = barGrad;
    ctx.fillRect(barX, padT, barW, plotH);
    ctx.fillStyle = inkPrimary;
    ctx.textAlign = 'left';
    ctx.fillText(`${maxDb}`, barX + barW + 5, padT + 8);
    ctx.fillStyle = inkSecondary;
    ctx.fillText(`${Math.round((maxDb + minDb) / 2)}`, barX + barW + 5, padT + plotH / 2 + 3);
    ctx.fillText(`${minDb}`, barX + barW + 5, padT + plotH);
    ctx.restore();
  }

  function sanitizeBlindMessage(errorText, fallback = '无法确认两段公平对齐。请检查同采样率、同声道布局且裁后重叠不少于 0.2 秒。') {
    const msg = typeof errorText === 'string' ? errorText.trim() : '';
    if (!msg) return fallback;
    if (/[a-z]:[\\/]|file:\/\/|\\\\|[0-9a-f]{32,}|offsetFrames|gainDb|commonTrimDb|\.tmp\b/iu.test(msg)) return fallback;
    return msg;
  }

  function parseOffsetFrames(rawValue) {
    const raw = String(rawValue ?? '').trim();
    if (!/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_OFFSET_FRAMES ? parsed : null;
  }

  function createHifiLab({app, extensions}) {
    const {$, node, button, clean, invoke, notify} = app;
    const tryInvoke = typeof app.tryInvoke === 'function'
      ? app.tryInvoke
      : async (channel, payload = {}) => {
        const value = await invoke(channel, payload, {quiet: true});
        return value == null ? {ok: false, error: '操作未完成，请稍后重试。', code: null, canceled: false} : {ok: true, value};
      };
    const lifecycle = typeof AbortController === 'function' ? new AbortController() : null;
    const opts = lifecycle ? {signal: lifecycle.signal} : undefined;

    const MIN_ABX_SECONDS = 0.2;
    const MAX_ABX_SECONDS = 10;

    let mounted = false;
    let mountGeneration = 0;
    let unsubscribeLibrary = null;
    let unsubscribeError = null;
    let activeTab = 'analyzer'; // 'analyzer' | 'compare' | 'abx'
    let outputsCache = null;
    let analysisRevision = 0;
    let historySelectionGen = 0;
    let trackHistoryRevision = 0;
    let albumHistoryRevision = 0;
    let trackHistoryLoadedFor = '';
    let albumHistoryLoadedFor = '';
    let analysisBusy = false;
    let analysisResult = null;
    let activeResultScope = null;
    let inFlightTaskScope = null;
    let trackHistoryResult = null;
    let albumHistoryResult = null;
    let compareResult = null;
    let selectedTrackId = '';
    let searchQuery = '';
    const samples = {a: null, b: null}; // {source, label, sampleRate, duration, totalFrames}
    let abx = null;
    let abxRequestedTrial = null;
    let abxPaused = false;
    let abxStarting = false;
    let abxBusy = false;
    let abxDisposed = false;
    let abxReleaseUnverified = false;
    let abxLastChoice = '';
    const isAbxLocked = () => Boolean(abxStarting || abx?.status === 'preparing' || abx?.status === 'active' || abx?.status === 'closing');
    let abxStartSec = 0;
    let abxEndSec = MAX_ABX_SECONDS;
    let abxOverlapSec = null;
    let abxRangeError = '';
    let abxTrials = 16;
    let abxLevelMatch = 'original';
    let abxMaxOffsetFrames = DEFAULT_ABX_MAX_OFFSET;
    let compareMaxOffsetFrames = DEFAULT_COMPARE_MAX_OFFSET;
    let compareOffsetError = '';
    let includeStft = false;
    let includeEvents = false;
    const expiredReportRefs = new Set();
    const reportFeedback = new Map();
    let activeCharts = [];
    let pendingChartFrame = null;
    let themeObserver = null;
    let chartResizeObserver = null;
    let dprMediaQuery = null;
    let dprHandler = null;

    const isStftSupported = () => app.state.capabilities?.stftEnabled !== false;
    const isAbxAlignmentSupported = () => app.state.capabilities?.abxAlignmentEnabled !== false;
    const isExportEnvironmentAllowed = () => {
      const caps = app.state.capabilities || {};
      const libStatus = app.state.library?.status || {};
      const player = app.state.player || {};
      if (caps.persistUIState === false || caps.reportExportEnabled === false) return false;
      if (caps.smoke === true || caps.smokeMode === true || caps.recovery === true || caps.recovered === true || caps.readOnly === true) return false;
      if (libStatus.readOnly === true || libStatus.recovered === true || player.readOnly === true) return false;
      return true;
    };
    const hasValidMeasurementRefValue = measurementRef => typeof measurementRef === 'string' &&
      MEASUREMENT_REF_RE.test(measurementRef) && !expiredReportRefs.has(measurementRef);

    function clearToastForBlindSession() {
      const toast = $('toast');
      if (!toast) return;
      // Drain queued app toasts through the app's own click handler so delayed
      // timers cannot re-surface earlier sample-selection messages during ABX.
      for (let i = 0; i < 6 && !toast.hidden && typeof toast.click === 'function'; i++) {
        toast.click();
      }
      toast.textContent = '';
      toast.hidden = true;
      if (toast.dataset) delete toast.dataset.tone;
    }

    function cancelPendingChartFrame() {
      if (pendingChartFrame !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pendingChartFrame);
        pendingChartFrame = null;
      }
    }

    function clearActiveCharts() {
      cancelPendingChartFrame();
      activeCharts = [];
      if (chartResizeObserver) {
        try { chartResizeObserver.disconnect(); } catch {}
      }
    }

    function detachDprListener() {
      if (dprMediaQuery && dprHandler) {
        try {
          if (typeof dprMediaQuery.removeEventListener === 'function') dprMediaQuery.removeEventListener('change', dprHandler);
          else if (typeof dprMediaQuery.removeListener === 'function') dprMediaQuery.removeListener(dprHandler);
        } catch {}
      }
      dprMediaQuery = null;
      dprHandler = null;
    }

    function teardownChartObservers() {
      clearActiveCharts();
      if (themeObserver) {
        try { themeObserver.disconnect(); } catch {}
        themeObserver = null;
      }
      chartResizeObserver = null;
      detachDprListener();
    }

    function redrawActiveCharts() {
      if (!mounted || (activeTab !== 'analyzer' && activeTab !== 'compare') || analysisBusy) return;
      activeCharts = activeCharts.filter(entry => entry.canvas && entry.canvas.isConnected !== false);
      if (!activeCharts.length) return;
      for (const entry of activeCharts) entry.redraw();
    }

    function scheduleChartRedraw() {
      if (!activeCharts.length) return;
      cancelPendingChartFrame();
      const paintAll = () => {
        pendingChartFrame = null;
        redrawActiveCharts();
      };
      if (typeof requestAnimationFrame === 'function') pendingChartFrame = requestAnimationFrame(paintAll);
      else paintAll();
    }

    function watchDpr() {
      detachDprListener();
      if (!mounted || !activeCharts.length || typeof window.matchMedia !== 'function') return;
      const dpr = Number(window.devicePixelRatio) || 1;
      const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
      if (!mq) return;
      dprMediaQuery = mq;
      dprHandler = () => {
        if (!mounted || !activeCharts.length) return;
        watchDpr();
        redrawActiveCharts();
      };
      try {
        if (typeof mq.addEventListener === 'function') mq.addEventListener('change', dprHandler);
        else if (typeof mq.addListener === 'function') mq.addListener(dprHandler);
      } catch {}
    }

    function syncChartObservers() {
      if (!mounted || !activeCharts.length) {
        teardownChartObservers();
        return;
      }
      if (!themeObserver && typeof MutationObserver === 'function' && document.body) {
        themeObserver = new MutationObserver(() => {
          if (mounted) redrawActiveCharts();
        });
        try {
          themeObserver.observe(document.body, {attributes: true, attributeFilter: ['data-theme', 'class']});
        } catch {}
      }
      if (typeof ResizeObserver === 'function') {
        if (!chartResizeObserver) {
          chartResizeObserver = new ResizeObserver(() => {
            if (mounted) redrawActiveCharts();
          });
        }
        for (const entry of activeCharts) {
          try { chartResizeObserver.observe(entry.canvas); } catch {}
        }
      }
      watchDpr();
    }

    function dropAnalysisStft() {
      if (analysisResult && Object.hasOwn(analysisResult, 'stft')) {
        const {stft: _stft, ...rest} = analysisResult;
        analysisResult = rest;
      }
    }

    const host = () => $('hifiLabView');
    const eligible = track => track?.id && track.supported !== false && track.valid !== false;

    function normalizeRate(value) {
      const rate = Number(value);
      return Number.isFinite(rate) && rate > 0 ? rate : null;
    }

    function setSample(side, {source, label, sampleRate = null, duration = 0, totalFrames = null}) {
      const rate = normalizeRate(sampleRate);
      const dur = Number(duration);
      const frames = Number(totalFrames);
      samples[side] = {
        source,
        label: clean(label, '未命名样本'),
        sampleRate: rate,
        duration: Number.isFinite(dur) && dur > 0 ? dur : 0,
        totalFrames: Number.isFinite(frames) && frames > 0 ? frames : null
      };
      compareResult = null;
      abxOverlapSec = null;
      abxRangeError = '';
      if (mounted) render();
    }

    async function ensureSampleRate(sample) {
      const existing = normalizeRate(sample?.sampleRate);
      if (existing) return existing;
      if (!sample?.source) return null;
      const analyzed = await invoke('hifi:analyze', {source: sample.source, probeOnly: true}, {quiet: true});
      const detected = normalizeRate(analyzed?.source?.rate);
      if (!detected) return null;
      sample.sampleRate = detected;
      const frames = Number(analyzed?.range?.frames ?? analyzed?.measurement?.frames);
      if (Number.isFinite(frames) && frames > 0) {
        sample.totalFrames = frames;
        sample.duration = frames / detected;
      }
      return detected;
    }

    async function refreshOutputs() {
      const prevSupported = outputsCache?.abxSupported;
      const res = await invoke('audio:outputs', {}, {quiet: true});
      if (res) outputsCache = res;
      if (mounted && (activeTab === 'abx' || prevSupported !== outputsCache?.abxSupported)) render();
    }

    async function syncAbxState() {
      // Read-only desktop smoke has no preview engine or ABX IPC permission.
      if (app.state.capabilities?.persistUIState === false || abxStarting || abxBusy) return;
      const current = await invoke('hifi:abxState', {}, {quiet: true});
      if (!current || abxStarting || abxBusy) return;
      const wasLocked = isAbxLocked();
      if (['preparing', 'active', 'closing'].includes(current.status)) {
        abx = current;
        abxReleaseUnverified = current.status === 'closing';
        activeTab = 'abx';
        if (mounted) render();
      } else if (['idle', 'aborted'].includes(current.status) && abx && ['preparing', 'active', 'closing'].includes(abx.status)) {
        abx = null;
        abxReleaseUnverified = false;
        abxRequestedTrial = null;
        abxPaused = false;
        abxLastChoice = '';
        if (mounted && (activeTab === 'abx' || wasLocked)) render();
      } else if (['finished', 'failed'].includes(current.status) && abx && ['preparing', 'active', 'closing'].includes(abx.status)) {
        abx = current;
        abxReleaseUnverified = false;
        if (mounted && (activeTab === 'abx' || wasLocked)) render();
      }
    }

    function onStillError(error) {
      if (mounted && error?.channel === 'hifi:abxPreview') {
        void syncAbxState();
      }
    }

    function historyKeys(trackId, includeAlbum = true) {
      if (!trackId) return {track: '', album: ''};
      const library = app.state.library;
      const tracks = library?.tracks ?? app.tracks();
      const selected = tracks.find(track => track.id === trackId);
      const albumKey = track => app.albumKey?.(track) || track.editionKey || `${track.album || ''}\u0000${track.albumArtist || track.artist || ''}`;
      const key = selected && albumKey(selected);
      const identity = [trackId, library?.revision, !!selected, selected?.assetId, selected?.path, selected?.subsong,
        selected?.duration, selected?.valid, selected?.supported, key, selected?.album, selected?.editionShortLabel, selected?.editionOrphan];
      const track = JSON.stringify(identity);
      if (!includeAlbum) return {track};
      const members = [];
      if (selected) {
        for (const item of tracks) {
          if (!item.editionOrphan && albumKey(item) === key) members.push([item.id, item.assetId, item.discNumber, item.trackNumber]);
        }
      }
      return {track, album: JSON.stringify([identity, members])};
    }

    function invalidateHistoryRequests() {
      historySelectionGen++;
      trackHistoryRevision++;
      albumHistoryRevision++;
    }

    function resetHistoryState() {
      invalidateHistoryRequests();
      trackHistoryLoadedFor = '';
      albumHistoryLoadedFor = '';
      if (trackHistoryResult?.measurementRef) reportFeedback.delete(trackHistoryResult.measurementRef);
      if (albumHistoryResult?.measurementRef) reportFeedback.delete(albumHistoryResult.measurementRef);
      trackHistoryResult = null;
      albumHistoryResult = null;
    }

    function invalidateChangedHistory(keys) {
      if ((!trackHistoryLoadedFor || keys.track === trackHistoryLoadedFor) &&
          (!albumHistoryLoadedFor || keys.album === albumHistoryLoadedFor)) return false;
      resetHistoryState();
      return true;
    }

    async function loadTrackHistory(trackId, selectionGen, key) {
      if (trackHistoryLoadedFor === key) return;
      const req = ++trackHistoryRevision;
      trackHistoryLoadedFor = key;
      const isCurrent = () => req === trackHistoryRevision && selectionGen === historySelectionGen && mounted &&
        !analysisBusy && selectedTrackId === trackId && historyKeys(trackId, false).track === key;
      const value = await invoke('hifi:analyze', {source: {kind: 'track', id: trackId}, historyOnly: true}, {quiet: true, isCurrent});
      if (!isCurrent()) return;
      if (value && typeof value === 'object') {
        trackHistoryResult = value;
        render();
      }
    }

    async function loadAlbumHistory(trackId, selectionGen, key) {
      if (albumHistoryLoadedFor === key) return;
      const req = ++albumHistoryRevision;
      albumHistoryLoadedFor = key;
      const isCurrent = () => req === albumHistoryRevision && selectionGen === historySelectionGen && mounted &&
        !analysisBusy && selectedTrackId === trackId && historyKeys(trackId).album === key;
      const value = await invoke('hifi:album', {trackId, historyOnly: true}, {quiet: true, isCurrent});
      if (!isCurrent()) return;
      if (value && typeof value === 'object') {
        albumHistoryResult = value;
        render();
      }
    }

    function syncSelectionHistory() {
      const keys = historyKeys(selectedTrackId);
      invalidateChangedHistory(keys);
      if (!selectedTrackId || analysisBusy || !mounted || activeTab !== 'analyzer' || app.state.capabilities?.persistUIState !== true) return;
      // Mark pending requests too, so one slot's render cannot restart the other.
      const selectionGen = historySelectionGen;
      void loadTrackHistory(selectedTrackId, selectionGen, keys.track);
      void loadAlbumHistory(selectedTrackId, selectionGen, keys.album);
    }

    function isLibraryScope(scope) {
      return scope?.target === 'analyzer' && (scope.kind === 'track' || scope.kind === 'album');
    }

    function isScopeCurrent(scope) {
      if (!scope || !isLibraryScope(scope)) return true;
      if (scope.trackId !== selectedTrackId) return false;
      const keys = historyKeys(scope.trackId, scope.kind === 'album');
      return scope.kind === 'album' ? keys.album === scope.key : keys.track === scope.key;
    }

    function buildTaskScope(channel, payload, target) {
      if (target !== 'analyzer') return {target: 'compare', kind: 'compare'};
      if (channel === 'hifi:album') {
        const trackId = payload?.trackId || '';
        return {target: 'analyzer', kind: 'album', trackId, key: historyKeys(trackId, true).album};
      }
      if (channel === 'hifi:analyze' && payload?.source?.kind === 'track') {
        const trackId = payload.source.id || '';
        return {target: 'analyzer', kind: 'track', trackId, key: historyKeys(trackId, false).track};
      }
      return {target: 'analyzer', kind: 'file'};
    }

    function invalidateStaleLibraryAnalysis({cancelRemote = true} = {}) {
      let changed = false;
      if (analysisResult && isLibraryScope(activeResultScope) && !isScopeCurrent(activeResultScope)) {
        if (analysisResult.measurementRef) reportFeedback.delete(analysisResult.measurementRef);
        analysisResult = null;
        activeResultScope = null;
        clearActiveCharts();
        changed = true;
      }
      if (analysisBusy && isLibraryScope(inFlightTaskScope) && !isScopeCurrent(inFlightTaskScope)) {
        analysisRevision++;
        analysisBusy = false;
        inFlightTaskScope = null;
        changed = true;
        if (cancelRemote) void invoke('hifi:cancelAnalysis', {}, {quiet: true});
      }
      return changed;
    }

    async function onLibraryChanged(payload) {
      if (payload?.kind === 'bookmark') return;
      // Let app.js apply the snapshot or delta regardless of listener order.
      await Promise.resolve();
      if (!mounted) return;
      const histChanged = invalidateChangedHistory(historyKeys(selectedTrackId));
      const liveChanged = invalidateStaleLibraryAnalysis();
      if ((histChanged || liveChanged || !selectedTrackId) && activeTab === 'analyzer') render();
    }

    async function runAnalysis(channel, payload, target = 'analyzer') {
      const dropStft = channel !== 'hifi:analyze' || payload?.historyOnly === true || !isStftSupported();
      const requestPayload = dropStft && payload && Object.hasOwn(payload, 'includeStft')
        ? (() => { const {includeStft: _drop, ...rest} = payload; return rest; })()
        : payload;
      const scope = buildTaskScope(channel, requestPayload, target);
      const req = ++analysisRevision;
      invalidateHistoryRequests();
      if (target !== 'analyzer') {
        if (!trackHistoryResult) trackHistoryLoadedFor = '';
        if (!albumHistoryResult) albumHistoryLoadedFor = '';
      }
      analysisBusy = true;
      inFlightTaskScope = scope;
      if (target === 'analyzer') {
        if (analysisResult?.measurementRef) reportFeedback.delete(analysisResult.measurementRef);
        analysisResult = null;
        activeResultScope = null;
        clearActiveCharts();
      } else {
        compareResult = null;
      }
      render();
      const isCurrent = () => req === analysisRevision && (!isLibraryScope(scope) || isScopeCurrent(scope));
      const value = await invoke(channel, requestPayload, {isCurrent});
      if (req !== analysisRevision) return null;
      if (isLibraryScope(scope) && !isScopeCurrent(scope)) {
        analysisBusy = false;
        inFlightTaskScope = null;
        if (mounted) render();
        return null;
      }
      analysisBusy = false;
      inFlightTaskScope = null;
      if (target === 'analyzer') {
        analysisResult = value;
        activeResultScope = value ? scope : null;
        if (scope.kind === 'track' && scope.trackId === selectedTrackId) {
          trackHistoryResult = null;
        } else if (scope.kind === 'album' && scope.trackId === selectedTrackId) {
          albumHistoryResult = null;
        }
      } else {
        compareResult = value;
        const rateA = normalizeRate(value?.a?.source?.rate);
        const rateB = normalizeRate(value?.b?.source?.rate);
        if (rateA && samples.a) samples.a.sampleRate = rateA;
        if (rateB && samples.b) samples.b.sampleRate = rateB;
        if (value?.status !== 'unsupported' && Number(value?.overlapFrames) > 0 && rateA) {
          const offsetAbs = Number.isSafeInteger(value?.offsetFrames) ? Math.abs(value.offsetFrames) : 0;
          const commonInputFrames = value.overlapFrames + offsetAbs;
          const minSampleFrames = Math.min(
            Number.isSafeInteger(value?.a?.range?.frames) ? value.a.range.frames : commonInputFrames,
            Number.isSafeInteger(value?.b?.range?.frames) ? value.b.range.frames : commonInputFrames
          );
          const maxInputSec = Math.min(commonInputFrames, minSampleFrames) / rateA;
          const overlapSec = value.overlapFrames / rateA;
          abxOverlapSec = Math.max(overlapSec, maxInputSec);
          abxStartSec = 0;
          const capped = Math.min(MAX_ABX_SECONDS, overlapSec);
          abxEndSec = capped >= 0.1 ? Math.floor(capped * 10) / 10 : Number(capped.toFixed(3));
          abxRangeError = '';
        } else {
          abxOverlapSec = null;
        }
      }
      render();
      return value;
    }

    async function cancelAnalysis() {
      analysisRevision++;
      analysisBusy = false;
      inFlightTaskScope = null;
      dropAnalysisStft();
      clearActiveCharts();
      await invoke('hifi:cancelAnalysis', {}, {quiet: true});
      render();
    }

    function buildMeter(label, valueText, pct, tone = '') {
      const card = node('div', 'lab-meter');
      card.append(
        node('div', 'lab-meter-label', label),
        node('div', `lab-meter-val${tone ? ` is-${tone}` : ''}`, valueText)
      );
      if (Number.isFinite(pct)) {
        const bar = node('div', 'lab-meter-bar');
        const fill = node('div', `lab-meter-fill${tone ? ` is-${tone}` : ''}`);
        fill.style.width = `${Math.max(2, Math.min(100, pct))}%`;
        bar.append(fill);
        card.append(bar);
      }
      return card;
    }

    function getAlgorithmVersion(row) {
      const value = row?.algorithmVersion ?? row?.measurement?.version;
      return typeof value === 'string' && value.trim() ? value.trim() : '';
    }

    function isLegacyAlgorithm(row) {
      const version = getAlgorithmVersion(row);
      return Boolean(version && version !== CURRENT_ANALYSIS_VERSION);
    }

    function formatHistoryNote(label, row) {
      const ts = row.measuredAt ? (() => {
        const d = new Date(row.measuredAt);
        return Number.isNaN(d.getTime()) ? String(row.measuredAt) : d.toLocaleString('zh-CN', {hour12: false});
      })() : '';
      const legacy = isLegacyAlgorithm(row);
      const statusText = row.stale === true
        ? '文件已变更，建议重测'
        : (legacy ? '旧算法历史记录，建议重测' : (row.historical ? '历史测量记录' : ''));
      return [
        label,
        ts,
        statusText
      ].filter(Boolean).join(' · ');
    }

    function appendObjectiveMetrics(container, row, history = false) {
      const group = node('div', 'lab-meters');
      group.dataset.objectiveMetrics = 'true';
      const buildScalarCard = (label, metricKey, valueText) => {
        const card = node('div', 'lab-meter');
        const labelEl = node('div', 'dialog-note', label);
        const valEl = node('div', 'signal-node-value', valueText);
        valEl.dataset.metric = metricKey;
        card.append(labelEl, valEl);
        return card;
      };
      group.append(
        buildScalarCard('PLR', 'plr', fmtScalarDb(parseFiniteMetric(row?.plr))),
        buildScalarCard('自定义 DR', 'dr', fmtScalarDb(parseFiniteMetric(row?.drScore)))
      );
      const algo = getAlgorithmVersion(row);
      const drVer = typeof row?.drAlgorithmVersion === 'string' && row.drAlgorithmVersion.trim() ? row.drAlgorithmVersion.trim() : '';
      const legacy = isLegacyAlgorithm(row);
      const statusFlag = row?.stale === true
        ? '文件已变更，建议重测'
        : (legacy ? '旧算法历史记录，建议重测' : (row?.historical || history ? '历史测量记录' : ''));
      const noteText = [
        DR_CUSTOM_LABEL,
        drVer ? `DR 版本：${drVer}` : '',
        algo ? `分析版本：${algo}` : '',
        statusFlag
      ].filter(Boolean).join(' · ');
      const noteEl = node('p', `lab-history-note${row?.stale === true || legacy ? ' is-stale' : ''}`, noteText);
      noteEl.dataset.drNote = 'true';
      container.append(group, noteEl);
    }

    async function triggerReportExport(measurementRef, format, slotKind) {
      if (!isExportEnvironmentAllowed() || !hasValidMeasurementRefValue(measurementRef)) {
        if (mounted) render();
        return;
      }
      const res = await tryInvoke('hifi:exportReport', {measurementRef, format}, {quiet: true});
      const currentRoot = host();
      const slotSelector = slotKind === 'track' || slotKind === 'album'
        ? `[data-history-slot="${slotKind}"]`
        : (slotKind === 'compare' ? '[data-result-slot="compare"]' : '[data-result-slot="active"]');
      const slotEl = currentRoot?.querySelector?.(slotSelector) || null;
      const actionsEl = slotEl?.querySelector?.('[data-report-actions="true"]') || null;
      const matchesCurrentRef = actionsEl?.dataset?.measurementRef === measurementRef;
      const statusEl = matchesCurrentRef ? (slotEl?.querySelector?.('[data-report-status="true"]') || null) : null;
      const updateStatusDom = info => {
        if (!statusEl) return;
        if (!info || !info.text) {
          statusEl.textContent = '';
          statusEl.className = 'lab-history-note';
          statusEl.hidden = true;
          return;
        }
        statusEl.textContent = info.text;
        statusEl.className = `lab-history-note${info.isError ? ' is-stale' : ''}`;
        statusEl.hidden = false;
      };
      if (res.ok && res.value?.saved === true) {
        const info = {text: format === 'md' ? 'Markdown 报告已保存。' : 'JSON 报告已保存。', isError: false};
        reportFeedback.set(measurementRef, info);
        updateStatusDom(info);
        notify(info.text);
      } else if (res.ok && res.value?.cancelled === true) {
        reportFeedback.delete(measurementRef);
        updateStatusDom(null);
      } else {
        let message = res.error || '报告导出失败，请稍后重试。';
        if (res.code === 'ERR_REPORT_REFERENCE') {
          expiredReportRefs.add(measurementRef);
          if (matchesCurrentRef) {
            for (const btn of slotEl?.querySelectorAll?.('[data-export-format]') || []) {
              btn.disabled = true;
              btn.setAttribute('aria-disabled', 'true');
            }
          }
          message = '测量引用已过期，请重新读取历史或重新测量后再导出。';
        } else if (res.code === 'ERR_REPORT_DESTINATION') {
          message = '保存路径不可用或不支持，请选择其他可写位置（仅支持 .md / .json）。';
        } else if (res.code === 'ERR_REPORT_WRITE') {
          message = '报告写入失败，临时文件已清理，请重试或更换保存位置。';
        }
        const info = {text: message, isError: true};
        reportFeedback.set(measurementRef, info);
        updateStatusDom(info);
        notify(message, {tone: 'error'});
      }
    }

    function makeReportClickHandler(measurementRef, format, slotKind) {
      return () => { void triggerReportExport(measurementRef, format, slotKind); };
    }

    function makeBandRedraw(canvas, bands) {
      return () => drawBandEnergyChart(canvas, bands);
    }

    function makeStftRedraw(canvas, stft) {
      return () => drawStftSpectrogram(canvas, stft);
    }

    function appendReportActions(container, row, slotKind = 'active') {
      const measurementRef = typeof row?.measurementRef === 'string' ? row.measurementRef : '';
      const envAllowed = isExportEnvironmentAllowed();
      const canExport = Boolean(envAllowed && hasValidMeasurementRefValue(measurementRef));
      const actions = node('div', 'dialog-row');
      actions.dataset.reportActions = 'true';
      if (measurementRef) actions.dataset.measurementRef = measurementRef;
      actions.style.flexWrap = 'wrap';
      const statusEl = node('p', 'lab-history-note');
      statusEl.dataset.reportStatus = 'true';
      const info = measurementRef ? reportFeedback.get(measurementRef) : null;
      if (!info || !info.text) {
        statusEl.textContent = '';
        statusEl.className = 'lab-history-note';
        statusEl.hidden = true;
      } else {
        statusEl.textContent = info.text;
        statusEl.className = `lab-history-note${info.isError ? ' is-stale' : ''}`;
        statusEl.hidden = false;
      }

      const disabledHint = app.state.capabilities?.reportExportEnabled === false
        ? '当前模式已禁用报告导出（.md / .json）'
        : (!envAllowed
          ? '当前为只读、恢复或检查模式，报告导出已禁用'
          : '当前结果无有效测量引用，请重新读取或测量');
      const mdBtn = button('导出 Markdown', 'button', makeReportClickHandler(measurementRef, 'md', slotKind));
      const jsonBtn = button('导出 JSON', 'button', makeReportClickHandler(measurementRef, 'json', slotKind));
      mdBtn.dataset.exportFormat = 'md';
      jsonBtn.dataset.exportFormat = 'json';
      mdBtn.disabled = !canExport;
      jsonBtn.disabled = !canExport;
      if (!canExport) {
        mdBtn.setAttribute('aria-disabled', 'true');
        jsonBtn.setAttribute('aria-disabled', 'true');
        mdBtn.title = disabledHint;
        jsonBtn.title = disabledHint;
      }

      actions.append(mdBtn, jsonBtn);
      container.append(actions, statusEl);
    }

    function measurementMeters(row, history = false) {
      const meters = node('div', 'lab-meters');
      function metric(label, raw, unit, percent, tone, optional = false) {
        const value = parseFiniteMetric(raw);
        if (Number.isFinite(value)) {
          meters.append(buildMeter(label, fmtDb(value, unit), percent(value), tone(value)));
        } else if (!history || !optional) {
          meters.append(buildMeter(label, '未知', NaN));
        }
      }
      metric('LUFS', row.integratedLufs, 'LUFS', v => (v + 40) / 40 * 100, v => v > -9 ? 'warn' : 'good');
      metric('True Peak', row.truePeakDbtp, 'dBTP', v => Math.max(0, (v + 20) / 22 * 100), v => v > 0 ? 'clip' : v > -1 ? 'warn' : 'good');
      metric('Sample Peak', row.samplePeakDbfs, 'dBFS', v => Math.max(0, (v + 20) / 20 * 100), v => v >= 0 ? 'warn' : '', true);
      metric('Crest', row.crestFactorDb, 'dB', v => v / 24 * 100, v => v >= 10 ? 'good' : 'warn', true);
      const fullScale = parseFiniteMetric(row.fullScaleSamples);
      const clipped = parseFiniteMetric(row.clippedSamples);
      if (Number.isFinite(fullScale) || Number.isFinite(clipped)) {
        const counts = [fullScale, clipped].map(value => Number.isFinite(value) ? value : '未知').join(' / ');
        const known = Number.isFinite(clipped);
        meters.append(buildMeter('削波', counts, !known ? NaN : clipped > 0 ? 100 : 0, !known ? '' : clipped > 0 ? 'clip' : 'good'));
      }
      return meters;
    }

    function appendTrackMeasurements(container, tracks) {
      if (!Array.isArray(tracks) || !tracks.length) return;
      const dl = node('dl', 'detail-grid');
      tracks.forEach((tr, i) => {
        const lufs = fmtDb(parseFiniteMetric(tr?.integratedLufs), 'LUFS');
        const peak = fmtDb(parseFiniteMetric(tr?.truePeakDbtp), 'dBTP');
        const parts = [lufs, peak];
        if (tr && typeof tr === 'object' && (Object.hasOwn(tr, 'plr') || Object.hasOwn(tr, 'drScore'))) {
          parts.push(`PLR ${fmtScalarDb(parseFiniteMetric(tr.plr))}`);
          parts.push(`自定义 DR ${fmtScalarDb(parseFiniteMetric(tr.drScore))}`);
        }
        dl.append(node('dt', '', `#${i + 1} ${clean(tr?.title || tr?.trackId, '曲目')}`), node('dd', '', parts.join(' · ')));
      });
      container.append(dl);
    }

    function renderHistorySlot(slotKind, label, row) {
      const slot = node('div', 'lab-history-slot');
      slot.dataset.historySlot = slotKind;
      const staleTone = row.stale === true || isLegacyAlgorithm(row);
      slot.append(node('p', `lab-history-note${staleTone ? ' is-stale' : ''}`, formatHistoryNote(label, row)));
      slot.append(measurementMeters(row, true));
      appendObjectiveMetrics(slot, row, true);
      appendReportActions(slot, row, slotKind);
      appendTrackMeasurements(slot, row.tracks);
      return slot;
    }

    function renderAnalyzerTab(container) {
      const card = node('div', 'lab-card');
      const bar = node('div', 'lab-source-bar');
      const search = node('input');
      search.type = 'search';
      search.value = searchQuery;
      search.placeholder = '筛选';
      search.setAttribute('aria-label', '筛选曲库曲目');

      const select = node('select');
      select.setAttribute('aria-label', '选择曲库曲目');
      const fillOptions = () => {
        select.replaceChildren();
        const q = searchQuery.trim().toLocaleLowerCase();
        const list = app.tracks().filter(t => eligible(t) && [t.title, t.artist, t.album].some(v => String(v || '').toLocaleLowerCase().includes(q))).slice(0, 80);
        for (const t of list) {
          const opt = node('option', '', [clean(t.title, '未知标题'), clean(t.artist, '')].filter(Boolean).join(' · '));
          opt.value = t.id;
          select.append(opt);
        }
        const curId = app.state.player.currentTrackId;
        const prev = selectedTrackId;
        selectedTrackId = [selectedTrackId, curId].find(id => list.some(t => t.id === id)) || list[0]?.id || '';
        select.value = selectedTrackId;
        if (selectedTrackId !== prev) {
          resetHistoryState();
          invalidateStaleLibraryAnalysis();
        }
        return selectedTrackId !== prev;
      };
      fillOptions();
      invalidateStaleLibraryAnalysis();
      syncSelectionHistory();
      search.addEventListener('input', () => {
        searchQuery = search.value;
        if (fillOptions() && !analysisBusy) render();
      });
      select.addEventListener('change', () => {
        if (select.value === selectedTrackId) return;
        selectedTrackId = select.value;
        resetHistoryState();
        const invalidated = invalidateStaleLibraryAnalysis();
        if (!analysisBusy || invalidated) render();
      });

      const analyzeTrackBtn = button('分析', 'button primary', () => {
        if (!selectedTrackId) { notify('请选择曲目'); return; }
        const req = {source: {kind: 'track', id: selectedTrackId}};
        if (includeStft && isStftSupported()) req.includeStft = true;
        if (includeEvents) req.includeEvents = true;
        void runAnalysis('hifi:analyze', req, 'analyzer');
      });
      const analyzeAlbumBtn = button('测专辑', 'button', () => {
        if (!selectedTrackId) { notify('请选择曲目'); return; }
        void runAnalysis('hifi:album', {trackId: selectedTrackId}, 'analyzer');
      });
      const chooseFileBtn = button('本地文件', 'button', async () => {
        const gen = mountGeneration;
        const file = await invoke('hifi:choose', {});
        if (!mounted || gen !== mountGeneration) return;
        if (file) {
          const req = {source: {kind: file.kind, id: file.id}};
          if (includeStft && isStftSupported()) req.includeStft = true;
          if (includeEvents) req.includeEvents = true;
          void runAnalysis('hifi:analyze', req, 'analyzer');
        }
      }, 'folder');
      const cancelBtn = button('取消', 'button quiet', cancelAnalysis);
      cancelBtn.hidden = !analysisBusy;

      bar.append(search, select, analyzeTrackBtn, analyzeAlbumBtn, chooseFileBtn, cancelBtn);
      card.append(bar);

      const stftRow = node('div', 'dialog-row');
      stftRow.dataset.stftControl = 'true';
      stftRow.style.flexWrap = 'wrap';
      const stftLabel = node('label', 'switch-row');
      const stftCheck = node('input');
      stftCheck.type = 'checkbox';
      const stftAllowed = isStftSupported();
      if (!stftAllowed) includeStft = false;
      stftCheck.checked = Boolean(stftAllowed && includeStft);
      stftCheck.disabled = analysisBusy || !stftAllowed;
      stftCheck.setAttribute('aria-label', '包含 STFT 频谱图');
      if (!stftAllowed) {
        stftCheck.setAttribute('aria-disabled', 'true');
        stftCheck.title = '当前模式已禁用 STFT 频谱图';
      }
      stftCheck.addEventListener('change', () => {
        includeStft = Boolean(stftAllowed && stftCheck.checked);
      });
      stftLabel.append(stftCheck, node('span', '', '包含 STFT 频谱图'));
      const eventsLabel = node('label', 'switch-row');
      const eventsCheck = node('input');
      eventsCheck.type = 'checkbox';
      eventsCheck.checked = Boolean(includeEvents);
      eventsCheck.disabled = analysisBusy;
      eventsCheck.setAttribute('aria-label', '记录源 PCM 异常时间点');
      eventsCheck.addEventListener('change', () => { includeEvents = Boolean(eventsCheck.checked); });
      eventsLabel.append(eventsCheck, node('span', '', '记录源 PCM 异常时间点（≤128 项）'));
      stftRow.append(stftLabel, eventsLabel, node('span', 'dialog-note', stftAllowed ? '仅实时源率单曲分析按需生成，与历史只读模式互斥。' : '当前模式已禁用 STFT，常规分析与异常时间定位仍可用。'));
      card.append(stftRow);

      if (analysisBusy) {
        card.append(node('p', 'dialog-note', '测量中…'));
      } else {
        if (analysisResult) {
          const activeBox = node('div', 'lab-active-result');
          activeBox.dataset.resultSlot = 'active';
          const row = analysisResult;
          const fmt = row.source;
          if (fmt) {
            activeBox.append(node('p', 'dialog-note', [fmt.container, fmt.format, `${fmt.rate} Hz`, `${fmt.validBits}b`, `${fmt.channels}ch`].filter(Boolean).join(' · ')));
          }
          activeBox.append(measurementMeters(row));
          appendObjectiveMetrics(activeBox, row, Boolean(row.historical));
          appendReportActions(activeBox, row, 'active');

          if (row.events && typeof row.events === 'object' && Array.isArray(row.events.items)) {
            const evBox = node('details', 'diagnostics');
            evBox.dataset.pcmEvents = 'true';
            evBox.append(node('summary', '', `源 PCM 客观事件定位（保留 ${row.events.retained ?? row.events.items.length} / 总计 ${row.events.total ?? row.events.items.length}${row.events.truncated ? '，已截断' : ''}）`));
            if (row.events.disclaimer) evBox.append(node('p', 'dialog-note', row.events.disclaimer));
            if (!row.events.items.length) {
              evBox.append(node('p', 'dialog-note', '未检测到连续满幅、浮点超满幅或 8x 采样间超峰事件。'));
            } else {
              const kindLabels = {
                'full-scale-run': '连续满幅段',
                'over-full-scale': '浮点超满幅',
                'intersample-over': '8x 采样间超峰估计'
              };
              const list = node('div', 'menu-list');
              list.style.maxHeight = '240px';
              list.style.overflowY = 'auto';
              const analyzedTrackId = activeResultScope?.kind === 'track' ? activeResultScope.trackId : null;
              const canJump = Boolean(
                !isAbxLocked() &&
                analyzedTrackId &&
                analyzedTrackId === selectedTrackId &&
                app.state.player?.source === 'local' &&
                app.state.player?.currentTrackId === analyzedTrackId
              );
              for (const ev of row.events.items) {
                const rowEl = node('div', 'dialog-row');
                rowEl.style.justifyContent = 'space-between';
                const mm = Math.floor(ev.timeSec / 60);
                const ss = (ev.timeSec % 60).toFixed(3).padStart(6, '0');
                const edgeTag = ev.edgeAffected ? ' · 边界 FIR 补零区' : '';
                const dbText = Number.isFinite(ev.peakDb) ? `${ev.peakDb >= 0 ? '+' : ''}${ev.peakDb.toFixed(2)} dB` : '';
                rowEl.append(node('span', 'dialog-note', `${mm}:${ss} · 声道 ${ev.channel + 1} · ${kindLabels[ev.kind] || ev.kind} · ${dbText} (${ev.sampleCount} 样本)${edgeTag}`));
                if (canJump) {
                  const targetSec = Math.max(0, ev.timeSec - 2);
                  rowEl.append(button('跳至前 2 秒复查', 'button subtle', async () => {
                    const p = app.state.player;
                    if (isAbxLocked() || activeResultScope?.kind !== 'track' || activeResultScope.trackId !== analyzedTrackId ||
                        p?.source !== 'local' || p?.currentTrackId !== analyzedTrackId) {
                      notify('当前播放曲目已切换或测量结果不属于当前曲目，请先播放该曲目再定位复查。');
                      return;
                    }
                    const res = await app.seekPlayer?.(targetSec, p);
                    if (res) app.updatePlayer?.(res);
                  }));
                }
                list.append(rowEl);
              }
              evBox.append(list);
            }
            activeBox.append(evBox);
          }

          if (Array.isArray(row.spectrum?.bands) && row.spectrum.bands.length) {
            const canvas = document.createElement('canvas');
            canvas.className = 'lab-chart-canvas';
            canvas.dataset.chart = 'spectrum';
            canvas.setAttribute('aria-label', '频段能量分布图');
            activeBox.append(canvas);
            activeCharts.push({canvas, redraw: makeBandRedraw(canvas, row.spectrum.bands)});
          }
          if (isValidStft(row.stft)) {
            const stftCanvas = document.createElement('canvas');
            stftCanvas.className = 'lab-chart-canvas';
            stftCanvas.dataset.chart = 'stft';
            stftCanvas.setAttribute('aria-label', 'STFT 频谱图');
            const summary = node('p', 'dialog-note', formatStftSummary(row.stft));
            summary.dataset.chartSummary = 'stft';
            activeBox.append(stftCanvas, summary);
            activeCharts.push({canvas: stftCanvas, redraw: makeStftRedraw(stftCanvas, row.stft)});
          }
          if (activeCharts.length) scheduleChartRedraw();
          appendTrackMeasurements(activeBox, row.tracks);
          card.append(activeBox);
        }
        if (trackHistoryResult) {
          card.append(renderHistorySlot('track', '单曲历史测量', trackHistoryResult));
        }
        if (albumHistoryResult) {
          card.append(renderHistorySlot('album', '专辑历史测量', albumHistoryResult));
        }
      }
      container.append(card);
      syncChartObservers();
    }

    function renderSamplePickerCard(side) {
      const upper = side.toUpperCase();
      const locked = isAbxLocked();
      if (locked) {
        const card = node('div', 'lab-card');
        card.dataset.blindIdentityHidden = 'true';
        card.append(node('h3', '', `样本 ${upper}`), node('p', 'dialog-note', '盲测期间已隐藏身份'));
        return card;
      }
      const currentSample = samples[side];
      const card = node('div', 'lab-card');
      const head = node('h3', '', `样本 ${upper}`);
      if (currentSample) {
        const rateLabel = currentSample.sampleRate
          ? `${Math.round(currentSample.sampleRate / 1000 * 10) / 10} kHz`
          : '采样率待确认';
        head.append(node('span', `spec-chip${currentSample.sampleRate ? ' is-hires' : ''}`, rateLabel));
      }
      card.append(head);
      if (currentSample) card.append(node('p', 'dialog-note', currentSample.label));
      const actions = node('div', 'settings-shortcuts');
      const chooseBtn = button('文件', 'button', async () => {
        if (isAbxLocked()) return;
        const gen = mountGeneration;
        const file = await invoke('hifi:choose', {});
        if (!mounted || gen !== mountGeneration) return;
        if (file && !isAbxLocked()) {
          setSample(side, {
            source: {kind: file.kind, id: file.id},
            label: file.label,
            sampleRate: file.sampleRate ?? null,
            duration: file.duration ?? 0,
            totalFrames: file.totalFrames ?? null
          });
        }
      }, 'folder');
      const currentBtn = button('当前曲目', 'button', () => {
        if (isAbxLocked()) return;
        const t = app.getTrack(app.state.player.currentTrackId) || app.state.player.currentTrack;
        if (!t?.id) { notify('无正在播放的曲目'); return; }
        setSample(side, {source: {kind: 'track', id: t.id}, label: clean(t.title, '未知标题'), sampleRate: t.sampleRate || null, duration: t.duration || 0});
      });
      const analyzeBtn = button('分析', 'button quiet', () => {
        if (isAbxLocked()) return;
        if (!samples[side]) { notify(`请先选择样本 ${upper}`); return; }
        if (samples[side].source?.kind === 'track' && samples[side].source.id && samples[side].source.id !== selectedTrackId) {
          selectedTrackId = samples[side].source.id;
          resetHistoryState();
        }
        activeTab = 'analyzer';
        void runAnalysis('hifi:analyze', {source: samples[side].source}, 'analyzer');
      });
      chooseBtn.disabled = locked;
      currentBtn.disabled = locked;
      analyzeBtn.disabled = locked;
      actions.append(chooseBtn, currentBtn, analyzeBtn);
      card.append(actions);
      return card;
    }

    function renderCompareTab(container) {
      const pair = node('div', 'lab-grid-2');
      pair.append(renderSamplePickerCard('a'), renderSamplePickerCard('b'));
      container.append(pair);

      const resultCard = node('div', 'lab-card');
      resultCard.dataset.resultSlot = 'compare';
      const offsetRow = node('div', 'dialog-row');
      offsetRow.style.flexWrap = 'wrap';
      const offsetInput = node('input');
      offsetInput.type = 'number';
      offsetInput.min = '0';
      offsetInput.max = String(MAX_OFFSET_FRAMES);
      offsetInput.step = '1';
      offsetInput.value = String(compareMaxOffsetFrames);
      offsetInput.setAttribute('aria-label', '对比对齐容差帧数');
      offsetInput.dataset.compareOffset = 'true';
      const offsetHint = node('p', 'lab-history-note is-stale', compareOffsetError);
      offsetHint.hidden = !compareOffsetError;
      offsetInput.addEventListener('input', () => {
        const parsed = parseOffsetFrames(offsetInput.value);
        if (parsed !== null) {
          compareMaxOffsetFrames = parsed;
          if (compareOffsetError) {
            compareOffsetError = '';
            offsetHint.textContent = '';
            offsetHint.hidden = true;
          }
        }
      });
      offsetRow.append(node('label', '', `对齐容差 (帧，0–${MAX_OFFSET_FRAMES})`), offsetInput);

      const actions = node('div', 'settings-shortcuts');
      actions.append(
        button('逐帧对比 A / B', 'button primary', () => {
          if (!samples.a || !samples.b) { notify('请先选择样本 A 和 B'); return; }
          const parsed = parseOffsetFrames(offsetInput.value);
          if (parsed === null) {
            compareOffsetError = `对齐容差须为 0 至 ${MAX_OFFSET_FRAMES} 之间的整数帧数。`;
            offsetHint.textContent = compareOffsetError;
            offsetHint.hidden = false;
            notify(compareOffsetError, {tone: 'error'});
            return;
          }
          compareMaxOffsetFrames = parsed;
          compareOffsetError = '';
          offsetHint.hidden = true;
          void runAnalysis('hifi:compare', {a: samples.a.source, b: samples.b.source, maxOffsetFrames: compareMaxOffsetFrames}, 'compare');
        }),
        button('ABX', 'button', () => { activeTab = 'abx'; render(); })
      );
      resultCard.append(offsetRow, offsetHint, actions);

      if (analysisBusy) {
        resultCard.append(node('p', 'dialog-note', '对比中…'));
      } else if (compareResult) {
        const row = compareResult;
        if (row.status === 'unsupported') {
          const reasonMap = {
            'sample-rate': '采样率不匹配，无法逐帧对比',
            'channel-layout': '声道布局不匹配，无法逐帧对比'
          };
          const reasonText = reasonMap[row.reason] || '样本格式不兼容，无法逐帧对比';
          const meters = node('div', 'lab-meters');
          meters.append(buildMeter('结论', '无法对比', NaN, 'warn'));
          resultCard.append(meters, node('p', 'dialog-note', reasonText));
          const sa = row.a?.source, sb = row.b?.source;
          if (sa && sb) {
            const specText = row.reason === 'sample-rate'
              ? `样本 A：${sa.rate} Hz · 样本 B：${sb.rate} Hz`
              : `样本 A：${sa.channels}ch (${Array.isArray(sa.layout) ? sa.layout.join('/') : '未知'}) · 样本 B：${sb.channels}ch (${Array.isArray(sb.layout) ? sb.layout.join('/') : '未知'})`;
            resultCard.append(node('p', 'dialog-note', specText));
          }
        } else {
          const statusMap = {equal: ['完全相同', 'good'], different: ['存在差异', 'warn'], offset: ['存在偏移', 'warn'], unaligned: ['未对齐', 'clip']};
          const [statusLabel, tone] = statusMap[row.status] || [row.status, ''];
          const diffRate = Number(row.differingFrameRate);
          const peak = parseFiniteMetric(row.peakDifference);
          const rms = parseFiniteMetric(row.rmsDifference);
          const meters = node('div', 'lab-meters');
          meters.append(
            buildMeter('结论', statusLabel, 100, tone),
            buildMeter('偏移帧', String(row.offsetFrames ?? '—'), NaN),
            buildMeter('差异比例', Number.isFinite(diffRate) ? `${(diffRate * 100).toFixed(3)}%` : '—', Number.isFinite(diffRate) ? diffRate * 100 : NaN, row.differingFrames > 0 ? 'warn' : 'good'),
            buildMeter('Peak / RMS', Number.isFinite(peak) && Number.isFinite(rms) ? `${peak.toExponential(2)} / ${rms.toExponential(2)}` : '—', NaN)
          );
          resultCard.append(meters);
          if (row.measurementRef) appendReportActions(resultCard, row, 'compare');
          if (row.diffTimeline && Array.isArray(row.diffTimeline.buckets) && row.diffTimeline.buckets.length) {
            const tl = row.diffTimeline;
            const tlCanvas = document.createElement('canvas');
            tlCanvas.className = 'lab-chart-canvas';
            tlCanvas.dataset.chart = 'diff-timeline';
            tlCanvas.setAttribute('aria-label', '对齐区间差异时间线');
            tlCanvas.style.cursor = 'pointer';
            tlCanvas.title = '点击时间桶仅填入 ABX 候选区间（启动 ABX 仍会重新独立对齐与等响预检）';
            const drawTimeline = () => {
              const rect = tlCanvas.getBoundingClientRect?.();
              const cssW = Number(rect?.width) || tlCanvas.clientWidth || 560;
              const cssH = Number(rect?.height) || tlCanvas.clientHeight || 120;
              const dpr = Math.max(1, Math.min(3, Number(window.devicePixelRatio) || 1));
              tlCanvas.width = Math.round(cssW * dpr);
              tlCanvas.height = Math.round(cssH * dpr);
              const ctx = tlCanvas.getContext?.('2d');
              if (!ctx) return;
              const palette = readChartPalette();
              ctx.save();
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
              ctx.fillStyle = palette.surfaceCanvas;
              ctx.fillRect(0, 0, cssW, cssH);
              const maxPeak = Math.max(1e-9, ...tl.buckets.map(b => Number(b.peakDifference) || 0));
              const padX = 8, padY = 12, plotW = Math.max(20, cssW - padX * 2), plotH = Math.max(20, cssH - padY * 2);
              const stepW = plotW / tl.buckets.length;
              ctx.fillStyle = palette.accent;
              tl.buckets.forEach((b, i) => {
                const diffFrac = b.frameCount > 0 ? (b.differingFrames / b.frameCount) : 0;
                const peakFrac = (Number(b.peakDifference) || 0) / maxPeak;
                const h = Math.max(diffFrac > 0 ? 2 : 0, Math.max(diffFrac, peakFrac) * plotH);
                if (h > 0) ctx.fillRect(padX + i * stepW, padY + plotH - h, Math.max(1, stepW * 0.9), h);
              });
              ctx.restore();
            };
            tlCanvas.addEventListener('click', event => {
              const rect = tlCanvas.getBoundingClientRect?.();
              if (!rect || !(rect.width > 0) || !tl.sampleRate) return;
              const helper = typeof window !== 'undefined' ? window.StillComparisonSelection : null;
              const idx = helper
                ? helper.hitTestTimelineBucket({clientX: event.clientX, rectLeft: rect.left, rectWidth: rect.width, padX: 8, bucketCount: tl.buckets.length})
                : Math.max(0, Math.min(tl.buckets.length - 1, Math.floor(((event.clientX - rect.left - 8) / Math.max(20, rect.width - 16)) * tl.buckets.length)));
              const bucket = tl.buckets[idx];
              if (!bucket) return;
              const sel = helper ? helper.computeOverlapSelection({
                bucket,
                offsetFrames: Number.isSafeInteger(row.offsetFrames) ? row.offsetFrames : 0,
                sampleRate: tl.sampleRate,
                totalFramesA: row.a?.range?.frames ?? null,
                totalFramesB: row.b?.range?.frames ?? null,
                minSeconds: MIN_ABX_SECONDS,
                maxSeconds: MAX_ABX_SECONDS
              }) : null;
              if (sel && sel.ok) {
                abxStartSec = sel.startSec;
                abxEndSec = sel.endSec;
                const partialNote = sel.coversSelection ? '' : '（受时长或尾部边界限制，未能完整覆盖所选桶，请手工微调）';
                notify(`已将重叠域候选选段填入 ABX（${sel.startSec.toFixed(2)}s – ${sel.endSec.toFixed(2)}s${partialNote}，开始盲测前将重新独立对齐预检）。`);
              } else if (sel && !sel.ok) {
                notify('所选差异区间受偏移或曲目尾部限制无法构成有效重叠选段，请手动缩短范围。', {tone: 'error'});
              } else {
                const startSec = Math.max(0, Math.floor((bucket.startFrameA / tl.sampleRate) * 10) / 10);
                const endSec = Math.min(startSec + MAX_ABX_SECONDS, Math.max(startSec + MIN_ABX_SECONDS, Math.ceil(((bucket.startFrameA + bucket.frameCount) / tl.sampleRate) * 10) / 10));
                abxStartSec = startSec;
                abxEndSec = endSec;
                notify(`已将候选对比选段填入 ABX（${startSec.toFixed(1)}s – ${endSec.toFixed(1)}s，开始盲测前将重新独立对齐预检）。`);
              }
            });
            resultCard.append(
              node('p', 'dialog-note', `对齐重叠差异时间线（共 ${tl.bucketCount} 桶 / 采样率 ${tl.sampleRate} Hz，点击仅预填 ABX 候选区间，不跳过独立预检）：`),
              tlCanvas
            );
            activeCharts.push({canvas: tlCanvas, redraw: drawTimeline});
            scheduleChartRedraw();
            syncChartObservers();
          }
        }
      }
      container.append(resultCard);
    }

    async function finishAbx(sessionId) {
      if (abxBusy || !abx || abx.sessionId !== sessionId) return;
      abxBusy = true;
      try {
        const res = await tryInvoke('hifi:abxFinish', {sessionId}, {quiet: true});
        if (!abx || abx.sessionId !== sessionId) return;
        if (res.ok && res.value) {
          if (['idle', 'aborted'].includes(res.value.status)) {
            abx = null;
            abxReleaseUnverified = false;
            abxRequestedTrial = null;
            abxPaused = false;
            abxLastChoice = '';
          } else {
            abx = res.value;
            abxReleaseUnverified = res.value.status === 'closing';
          }
        } else if (res.code === 'ABX_RELEASE_UNVERIFIED') {
          abx = {...abx, status: 'closing', sessionId};
          abxReleaseUnverified = true;
        } else if (res.code === 'ABX_PREVIEW_FAILED') {
          abx = {status: 'failed', sessionId};
          abxReleaseUnverified = false;
        } else {
          const latest = await invoke('hifi:abxState', {}, {quiet: true});
          if (!abx || abx.sessionId !== sessionId) return;
          if (latest && ['idle', 'aborted'].includes(latest.status)) {
            abx = null;
            abxReleaseUnverified = false;
            abxRequestedTrial = null;
            abxPaused = false;
            abxLastChoice = '';
          } else if (latest && ['preparing', 'active', 'closing', 'finished', 'failed'].includes(latest.status)) {
            abx = latest;
            abxReleaseUnverified = latest.status === 'closing';
          } else if (abx.status === 'closing') {
            abxReleaseUnverified = true;
          } else {
            abx = {status: 'failed', sessionId};
            abxReleaseUnverified = false;
          }
        }
      } finally {
        abxBusy = false;
        if (mounted) render();
      }
    }

    async function cancelAbx(sessionId) {
      if (abxBusy || !abx || abx.sessionId !== sessionId) return;
      abxBusy = true;
      try {
        const res = await tryInvoke('hifi:abxCancel', {sessionId}, {quiet: true});
        if (!abx || abx.sessionId !== sessionId) return;
        if ((res.ok && (res.value?.released === true || ['idle', 'aborted'].includes(res.value?.status))) || res.code === 'ABX_STALE') {
          abx = null;
          abxReleaseUnverified = false;
          abxRequestedTrial = null;
          abxPaused = false;
          abxLastChoice = '';
        } else if (res.code === 'ABX_RELEASE_UNVERIFIED' || (res.ok && res.value?.status === 'closing')) {
          abx = {...abx, status: 'closing', sessionId};
          abxReleaseUnverified = true;
        } else {
          const latest = await invoke('hifi:abxState', {}, {quiet: true});
          if (!abx || abx.sessionId !== sessionId) return;
          if (latest && ['idle', 'aborted'].includes(latest.status)) {
            abx = null;
            abxReleaseUnverified = false;
            abxRequestedTrial = null;
            abxPaused = false;
            abxLastChoice = '';
          } else if (latest && ['preparing', 'active', 'closing', 'finished', 'failed'].includes(latest.status)) {
            abx = latest;
            abxReleaseUnverified = latest.status === 'closing';
          } else {
            abx = {...abx, status: 'closing', sessionId};
            abxReleaseUnverified = true;
          }
        }
      } finally {
        abxBusy = false;
        if (mounted) render();
      }
    }

    async function previewAbx(choice) {
      if (abxBusy || !abx || abx.status !== 'active') return;
      const {sessionId, trial} = abx;
      const reply = await invoke('hifi:abxPreview', {sessionId, trial, choice});
      if (reply?.accepted && abx?.sessionId === sessionId && abx?.trial === trial) {
        if (choice === 'X') abxRequestedTrial = trial;
        abxPaused = false;
        abxLastChoice = choice;
        if (mounted) render();
      }
    }

    async function pauseAbx() {
      if (abxBusy || !abx || abx.status !== 'active') return;
      const {sessionId, trial} = abx;
      const nextPaused = !abxPaused;
      abxBusy = true;
      try {
        const reply = await invoke('hifi:abxPause', {sessionId, trial, paused: nextPaused});
        if (reply?.accepted && abx?.sessionId === sessionId && abx?.trial === trial) {
          abxPaused = nextPaused;
        }
      } finally {
        abxBusy = false;
        if (mounted) render();
      }
    }

    async function answerAbx(choice) {
      if (abxBusy || !abx || abx.status !== 'active' || abxRequestedTrial !== abx.trial) return;
      const {sessionId, trial} = abx;
      abxBusy = true;
      let shouldFinish = false;
      try {
        const reply = await invoke('hifi:abxAnswer', {sessionId, trial, choice});
        if (!reply || !abx || abx.sessionId !== sessionId) return;
        abxPaused = false;
        abxLastChoice = '';
        abx = reply;
        shouldFinish = reply.status === 'closing';
      } finally {
        abxBusy = false;
        if (mounted) render();
      }
      if (shouldFinish) await finishAbx(sessionId);
    }

    function renderAbxTab(container) {
      const locked = isAbxLocked();
      if (locked) {
        const blindCard = node('div', 'lab-card');
        blindCard.dataset.blindIdentityHidden = 'true';
        blindCard.append(
          node('h3', '', '盲测进行中'),
          node('p', 'dialog-note', '样本身份已隐藏（匿名 A / B），结束或取消并确认释放后恢复显示。')
        );
        container.append(blindCard);
      } else {
        const pair = node('div', 'lab-grid-2');
        pair.append(renderSamplePickerCard('a'), renderSamplePickerCard('b'));
        container.append(pair);
      }

      const bench = node('div', 'lab-card');
      if (!locked && outputsCache && outputsCache.abxSupported !== true) {
        bench.append(node('p', 'dialog-note', '需 WASAPI 独占输出'), button('音频设置', 'button', () => { extensions?.features?.showAudioSettings?.('audio'); }));
        container.append(bench);
        return;
      }

      if (!locked && (!abx || abx.status === 'idle' || abx.status === 'aborted')) {
        const alignmentSupported = isAbxAlignmentSupported();
        if (!alignmentSupported) abxMaxOffsetFrames = 0;
        const startRow = node('div', 'dialog-row');
        const startInput = node('input');
        startInput.type = 'number'; startInput.min = '0'; startInput.step = '0.1'; startInput.value = String(abxStartSec);
        const endInput = node('input');
        endInput.type = 'number'; endInput.min = String(MIN_ABX_SECONDS); endInput.step = '0.1'; endInput.value = String(abxEndSec);
        const rangeHint = node('p', 'dialog-note', abxRangeError);
        rangeHint.hidden = !abxRangeError;
        const setRangeError = msg => {
          abxRangeError = msg || '';
          rangeHint.textContent = abxRangeError;
          rangeHint.hidden = !abxRangeError;
          if (abxRangeError) notify(abxRangeError, {tone: 'error'});
        };
        const syncFrames = () => {
          const parsedStart = Number(startInput.value);
          const parsedEnd = Number(endInput.value);
          if (Number.isFinite(parsedStart)) abxStartSec = parsedStart;
          if (Number.isFinite(parsedEnd)) abxEndSec = parsedEnd;
          if (abxRangeError) setRangeError('');
        };
        startInput.addEventListener('input', syncFrames);
        endInput.addEventListener('input', syncFrames);
        startRow.append(node('label', '', `区间 (秒，最长 ${MAX_ABX_SECONDS} 秒)`), startInput, endInput);

        const optRow = node('div', 'dialog-row');
        const trialsInput = node('input');
        trialsInput.type = 'number'; trialsInput.min = '1'; trialsInput.max = '100'; trialsInput.value = String(abxTrials);
        trialsInput.addEventListener('input', () => { abxTrials = Math.max(1, Math.min(100, Math.round(Number(trialsInput.value) || 16))); });
        const levelSelect = node('select');
        for (const [k, l] of [['original', '原电平'], ['equal-loudness', '响度匹配']]) {
          const opt = node('option', '', l); opt.value = k; levelSelect.append(opt);
        }
        levelSelect.value = abxLevelMatch;
        levelSelect.addEventListener('change', () => { abxLevelMatch = levelSelect.value; });
        optRow.append(node('label', '', '轮数 / 电平'), trialsInput, levelSelect);

        const offsetRow = node('div', 'dialog-row');
        offsetRow.style.flexWrap = 'wrap';
        const offsetInput = node('input');
        offsetInput.type = 'number';
        offsetInput.min = '0';
        offsetInput.max = String(alignmentSupported ? MAX_OFFSET_FRAMES : 0);
        offsetInput.step = '1';
        offsetInput.value = alignmentSupported ? String(abxMaxOffsetFrames) : '0';
        offsetInput.disabled = !alignmentSupported;
        offsetInput.setAttribute('aria-label', 'ABX 对齐容差帧数');
        offsetInput.dataset.abxOffset = 'true';
        if (!alignmentSupported) {
          offsetInput.setAttribute('aria-disabled', 'true');
          offsetInput.title = '当前模式已禁用偏移补偿，仅支持零偏移模式（0 帧）';
        }
        offsetInput.addEventListener('input', () => {
          if (!isAbxAlignmentSupported()) {
            offsetInput.value = '0';
            abxMaxOffsetFrames = 0;
            return;
          }
          const parsed = parseOffsetFrames(offsetInput.value);
          if (parsed !== null) {
            abxMaxOffsetFrames = parsed;
            if (abxRangeError) setRangeError('');
          }
        });
        offsetRow.append(node('label', '', `对齐容差 (帧，0–${alignmentSupported ? MAX_OFFSET_FRAMES : 0})`), offsetInput);

        const beginBtn = button('开始 ABX', 'button primary', async () => {
          if (!samples.a || !samples.b) { notify('请先选择样本 A 和 B'); return; }
          if (abxStarting) return;
          const startSec = Number(startInput.value);
          const endSec = Number(endInput.value);
          const allowOffset = isAbxAlignmentSupported();
          const parsedOffset = allowOffset ? parseOffsetFrames(offsetInput.value) : 0;
          if (parsedOffset === null) {
            setRangeError(`对齐容差须为 0 至 ${MAX_OFFSET_FRAMES} 之间的整数帧数。`);
            return;
          }
          if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
            setRangeError('请输入有效的 ABX 起止时间区间。');
            return;
          }
          const spanSec = endSec - startSec;
          if (spanSec < MIN_ABX_SECONDS - 1e-9) {
            setRangeError(`ABX 片段时长不能短于 ${MIN_ABX_SECONDS} 秒。`);
            return;
          }
          if (spanSec > MAX_ABX_SECONDS + 1e-9) {
            setRangeError(`ABX 片段最长 ${MAX_ABX_SECONDS} 秒，请缩短所选区间。`);
            return;
          }
          if (abxOverlapSec !== null && endSec > abxOverlapSec + 1e-6) {
            setRangeError(`所选区间超出样本重叠时长（${abxOverlapSec.toFixed(1)} 秒）。`);
            return;
          }
          const sampleA = samples.a;
          const sampleB = samples.b;
          let pendingError = '';
          abxRangeError = '';
          abxStartSec = startSec;
          abxEndSec = endSec;
          abxMaxOffsetFrames = allowOffset ? parsedOffset : 0;
          abxReleaseUnverified = false;
          abxStarting = true;
          clearToastForBlindSession();
          if (mounted) render();
          try {
            const rateA = await ensureSampleRate(sampleA);
            const rateB = await ensureSampleRate(sampleB);
            if (abxDisposed) return;
            if (!rateA || !rateB) {
              pendingError = '无法获取样本实际采样率，无法换算时间区间。';
              return;
            }
            if (rateA !== rateB) {
              pendingError = `样本 A (${rateA} Hz) 与样本 B (${rateB} Hz) 采样率不一致，无法开始 ABX 盲测。`;
              return;
            }
            const rate = rateA;
            const startFrame = Math.round(startSec * rate);
            const endFrame = Math.round(endSec * rate);
            const frameSpan = endFrame - startFrame;
            if (frameSpan < Math.ceil(rate * MIN_ABX_SECONDS)) {
              pendingError = `ABX 片段时长不能短于 ${MIN_ABX_SECONDS} 秒。`;
              return;
            }
            if (frameSpan > rate * MAX_ABX_SECONDS) {
              pendingError = `ABX 片段最长 ${MAX_ABX_SECONDS} 秒，请缩短所选区间。`;
              return;
            }
            const startResult = await tryInvoke('hifi:abxStart', {
              a: sampleA.source,
              b: sampleB.source,
              startFrame,
              endFrame,
              trials: abxTrials,
              levelMatch: abxLevelMatch,
              maxOffsetFrames: allowOffset ? abxMaxOffsetFrames : 0
            }, {quiet: true});
            if (!startResult.ok) {
              if (!startResult.canceled) pendingError = sanitizeBlindMessage(startResult.error);
              return;
            }
            const reply = startResult.value;
            if (reply) {
              if (abxDisposed) {
                if (reply.sessionId) void invoke('hifi:abxCancel', {sessionId: reply.sessionId}, {quiet: true});
                return;
              }
              abxRequestedTrial = null;
              abxPaused = false;
              abxLastChoice = '';
              if (['idle', 'aborted'].includes(reply.status)) {
                abx = null;
              } else {
                abx = reply;
                abxReleaseUnverified = reply.status === 'closing';
              }
            }
          } finally {
            abxStarting = false;
            if (pendingError) abxRangeError = pendingError;
            if (mounted) render();
            if (pendingError && !isAbxLocked()) notify(pendingError, {tone: 'error'});
          }
        });
        const offsetNote = alignmentSupported
          ? '设为 0 可关闭偏移补偿，仅执行零偏移验证。'
          : '当前模式已锁定零偏移模式（仅支持 0 帧，不执行偏移补偿）。';
        bench.append(startRow, rangeHint, optRow, offsetRow, node('p', 'dialog-note', offsetNote), beginBtn);
      } else {
        const consoleWrap = node('div', 'abx-console');
        if (abxStarting || !abx || abx.status === 'idle' || abx.status === 'preparing') {
          consoleWrap.append(node('p', 'dialog-note', '盲测准备中，正在核验播放路线与安全电平…'));
          if (abx?.status === 'preparing' && abx.sessionId) {
            const cancelBtn = button('取消', 'button danger', () => cancelAbx(abx.sessionId));
            cancelBtn.disabled = abxBusy;
            consoleWrap.append(cancelBtn);
          }
        } else if (abx.status === 'active') {
          const progressHead = node('div', 'settings-inline-row');
          progressHead.append(node('strong', '', `第 ${abx.trial} / ${abx.plannedTrials} 轮`));
          const dots = node('div', 'abx-dots');
          for (let i = 1; i <= abx.plannedTrials; i++) {
            dots.append(node('span', `abx-dot${i < abx.trial ? ' is-done' : i === abx.trial ? ' is-current' : ''}`));
          }
          const pads = node('div', 'abx-audition-grid');
          for (const [choice, keyHint] of [['A', '1'], ['B', '2'], ['X', '3']]) {
            const pad = node('button', `abx-pad${abxLastChoice === choice && !abxPaused ? ' is-active' : ''}`);
            pad.type = 'button';
            pad.disabled = abxBusy;
            pad.append(node('span', '', choice), node('small', '', keyHint));
            pad.addEventListener('click', () => { void previewAbx(choice); });
            pads.append(pad);
          }
          const answerRow = node('div', 'abx-answer-row');
          for (const choice of ['A', 'B']) {
            const btn = button(`X = ${choice}`, 'button primary', () => answerAbx(choice));
            btn.disabled = abxBusy || abxRequestedTrial !== abx.trial;
            answerRow.append(btn);
          }
          const ctrlRow = node('div', 'settings-shortcuts');
          const pauseBtn = button(abxPaused ? '继续' : '暂停', 'button', () => pauseAbx());
          const finishBtn = button('结算', 'button', () => finishAbx(abx.sessionId));
          const cancelBtn = button('取消', 'button danger', () => cancelAbx(abx.sessionId));
          pauseBtn.disabled = abxBusy;
          finishBtn.disabled = abxBusy;
          cancelBtn.disabled = abxBusy;
          ctrlRow.append(pauseBtn, finishBtn, cancelBtn);
          consoleWrap.append(progressHead, dots, pads, answerRow, ctrlRow);
        } else if (abx.status === 'closing') {
          const closingMsg = abxReleaseUnverified
            ? '盲听预览的释放尚未确认，请重试结束或取消。'
            : '结算中，正在确认盲听预览释放…';
          consoleWrap.append(node('p', 'dialog-note', closingMsg));
          const pads = node('div', 'abx-audition-grid');
          for (const [choice, keyHint] of [['A', '1'], ['B', '2'], ['X', '3']]) {
            const pad = node('button', 'abx-pad');
            pad.type = 'button';
            pad.disabled = true;
            pad.setAttribute('aria-disabled', 'true');
            pad.dataset.abxControl = 'preview';
            pad.append(node('span', '', choice), node('small', '', keyHint));
            pads.append(pad);
          }
          const answerRow = node('div', 'abx-answer-row');
          for (const choice of ['A', 'B']) {
            const btn = button(`X = ${choice}`, 'button primary', () => {});
            btn.disabled = true;
            btn.setAttribute('aria-disabled', 'true');
            btn.dataset.abxControl = 'answer';
            answerRow.append(btn);
          }
          const ctrlRow = node('div', 'settings-shortcuts');
          const restartBtn = button('重新开始', 'button', () => {});
          restartBtn.disabled = true;
          restartBtn.setAttribute('aria-disabled', 'true');
          restartBtn.dataset.abxControl = 'restart';
          ctrlRow.append(restartBtn);
          if (abx.sessionId) {
            const retryFinishBtn = button('重试结算', 'button', () => finishAbx(abx.sessionId));
            const retryCancelBtn = button('取消', 'button danger', () => cancelAbx(abx.sessionId));
            retryFinishBtn.disabled = abxBusy;
            retryCancelBtn.disabled = abxBusy;
            ctrlRow.append(retryFinishBtn, retryCancelBtn);
          }
          consoleWrap.append(pads, answerRow, ctrlRow);
        } else if (abx.result) {
          const score = abx.result;
          const completed = Number(score.completedTrials) || 0;
          const planned = Number(score.plannedTrials) || 0;
          const hasValidP = completed > 0 && score.pValue !== null && score.pValue !== undefined && Number.isFinite(Number(score.pValue));
          if (completed === 0 || !hasValidP) {
            consoleWrap.append(
              node('p', 'dialog-note', '未作答，无统计结果'),
              button('再来一轮', 'button primary', () => { abx = null; abxReleaseUnverified = false; render(); })
            );
          } else {
            const pVal = Number(score.pValue);
            const isExploratory = score.kind === 'exploratory' || (planned > 0 && completed < planned);
            const significant = !isExploratory && pVal < 0.05;
            const meters = node('div', 'lab-meters');
            meters.append(
              buildMeter('命中', `${score.correctCount} / ${completed}`, (score.correctCount / completed) * 100, significant ? 'good' : ''),
              buildMeter('p-value', pVal.toPrecision(4), Math.max(4, (1 - Math.min(1, pVal)) * 100), isExploratory ? 'warn' : (significant ? 'good' : 'warn')),
              buildMeter('结论', isExploratory ? '探索性结果' : (significant ? '显著' : '未达显著'), 100, isExploratory ? 'warn' : (significant ? 'good' : ''))
            );
            if (isExploratory) {
              consoleWrap.append(node('p', 'dialog-note', `提前结束（已完成 ${completed}${planned ? ` / ${planned}` : ''} 轮），仅作探索性结果参考。`));
            }
            if (abx.status === 'finished' && score.levels && typeof score.levels === 'object') {
              const lv = score.levels;
              const lvParts = [];
              if (lv.mode) lvParts.push(`模式 ${lv.mode}`);
              if (Number.isFinite(lv.commonTrimDb)) lvParts.push(`公共微调 ${lv.commonTrimDb >= 0 ? '+' : ''}${lv.commonTrimDb.toFixed(2)} dB`);
              if (Number.isFinite(lv.trimDb?.a)) lvParts.push(`A 微调 ${lv.trimDb.a >= 0 ? '+' : ''}${lv.trimDb.a.toFixed(2)} dB`);
              if (Number.isFinite(lv.trimDb?.b)) lvParts.push(`B 微调 ${lv.trimDb.b >= 0 ? '+' : ''}${lv.trimDb.b.toFixed(2)} dB`);
              if (lvParts.length) {
                consoleWrap.append(node('p', 'dialog-note', `结案电平匹配摘要（脱敏）：${lvParts.join(' · ')}`));
              }
            }
            const rounds = node('dl', 'detail-grid');
            (score.trials || []).forEach((r, idx) => {
              rounds.append(node('dt', '', `#${idx + 1}`), node('dd', '', `${r.answer} / ${r.x} · ${r.answer === r.x ? '✓' : '✕'}`));
            });
            consoleWrap.append(meters, rounds, button('再来一轮', 'button primary', () => { abx = null; abxReleaseUnverified = false; render(); }));
          }
        } else {
          consoleWrap.append(button('重置', 'button', () => {
            if (abx?.sessionId) void cancelAbx(abx.sessionId);
            else { abx = null; abxReleaseUnverified = false; render(); }
          }));
        }
        bench.append(consoleWrap);
      }
      container.append(bench);
    }

    let batchState = null;
    let batchPollTimer = null;
    let batchStripHost = null;
    function stopBatchPolling() {
      if (batchPollTimer !== null) {
        clearTimeout(batchPollTimer);
        batchPollTimer = null;
      }
    }
    function scheduleBatchPoll(delayMs = 1000) {
      stopBatchPolling();
      if (batchState && (batchState.status === 'running' || batchState.status === 'yielded')) {
        batchPollTimer = setTimeout(() => { batchPollTimer = null; void refreshBatchState(); }, delayMs);
      }
    }
    async function refreshBatchState() {
      if (!mounted || app.state.capabilities?.persistUIState === false) { stopBatchPolling(); return; }
      const gen = mountGeneration;
      const next = await invoke('hifi:batchState', {}, {quiet: true});
      if (!mounted || gen !== mountGeneration) return;
      if (next && typeof next === 'object') {
        const normalized = typeof next.status === 'string' && next.status !== 'idle' ? next : null;
        const prevSig = JSON.stringify(batchState);
        batchState = normalized;
        if (JSON.stringify(batchState) !== prevSig && !isAbxLocked()) updateBatchStrip();
      }
      scheduleBatchPoll(1000);
    }
    function updateBatchStrip() {
      if (!batchStripHost || !batchStripHost.isConnected) return;
      batchStripHost.replaceChildren();
      if (!mounted || isAbxLocked() || !batchState || batchState.status === 'idle') return;
      const strip = node('div', 'lab-batch-strip');
      strip.style.display = 'flex';
      strip.style.alignItems = 'center';
      strip.style.justifyContent = 'space-between';
      strip.style.gap = '12px';
      strip.style.margin = '0 0 12px 0';
      strip.style.padding = '8px 12px';
      strip.style.borderRadius = '8px';
      strip.style.border = '1px solid var(--line-subtle, rgba(255,255,255,0.12))';
      const stLabels = {running: '后台批量分析中', yielded: '后台批量已让路', completed: '后台批量已完成', cancelled: '后台批量已取消', failed: '后台批量已中止'};
      const yrLabels = {'exclusive-playback': '独占播放中', 'abx-active': 'ABX 盲听中', 'restricted-mode': '只读受限模式', shutdown: '正在退出'};
      const yieldPart = batchState.yieldReason ? `（${yrLabels[batchState.yieldReason] || batchState.yieldReason}）` : '';
      const text = `${stLabels[batchState.status] || batchState.status}${yieldPart}：已保存 ${batchState.completed ?? 0} / 总计 ${batchState.total ?? 0} · 跳过 ${batchState.skipped ?? 0} · 失败 ${batchState.failed ?? 0} · 剩余 ${batchState.remaining ?? 0}`;
      strip.append(node('span', 'dialog-note', text));
      const batchCancelAllowed = app.state.capabilities?.persistUIState === true &&
        app.state.library?.status?.readOnly !== true &&
        app.state.library?.status?.recovered !== true &&
        app.state.player?.readOnly !== true;
      if ((batchState.status === 'running' || batchState.status === 'yielded') && batchCancelAllowed) {
        const jobId = batchState.jobId;
        strip.append(button('取消批量', 'button subtle', async () => {
          const gen = mountGeneration;
          const res = await invoke('hifi:batchCancel', jobId ? {jobId} : {});
          if (!mounted || gen !== mountGeneration) return;
          if (res?.state) {
            batchState = typeof res.state.status === 'string' && res.state.status !== 'idle' ? res.state : null;
            updateBatchStrip();
            if (!batchState || (batchState.status !== 'running' && batchState.status !== 'yielded')) {
              stopBatchPolling();
            } else {
              scheduleBatchPoll(250);
            }
          }
        }));
      }
      batchStripHost.append(strip);
    }

    function render() {
      const root = host();
      if (!root || !mounted) return;
      clearActiveCharts();
      root.replaceChildren();

      const locked = isAbxLocked();
      if (locked) {
        clearToastForBlindSession();
        activeTab = 'abx';
      }

      const header = node('div', 'lab-header');
      const titleBox = node('div', 'lab-header-left');
      const backBtn = button('返回音乐库', 'back-button lab-back-btn', () => { if (!isAbxLocked()) app.leaveLab?.(); }, 'back');
      backBtn.disabled = locked;
      titleBox.append(backBtn, node('h1', '', '音频实验室'));
      const tabs = node('div', 'lab-tabs');
      tabs.setAttribute('role', 'tablist');
      for (const [id, label] of [['analyzer', '分析'], ['compare', '对比'], ['abx', 'ABX']]) {
        const btn = node('button', `lab-tab${activeTab === id ? ' active' : ''}`, label);
        btn.type = 'button';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(activeTab === id));
        btn.disabled = locked && id !== 'abx';
        btn.addEventListener('click', () => { if (isAbxLocked() && id !== 'abx') return; activeTab = id; render(); });
        tabs.append(btn);
      }
      header.append(titleBox, tabs);
      root.append(header);
      batchStripHost = node('div', 'lab-batch-strip-host');
      root.append(batchStripHost);
      if (!locked) updateBatchStrip();

      invalidateChangedHistory(historyKeys(selectedTrackId));
      invalidateStaleLibraryAnalysis();
      if (locked || activeTab === 'abx') {
        teardownChartObservers();
        renderAbxTab(root);
      } else if (activeTab === 'compare') {
        teardownChartObservers();
        renderCompareTab(root);
      } else {
        renderAnalyzerTab(root);
      }
    }

    function mount() {
      const root = host();
      if (!root) return;
      if (!mounted) {
        unsubscribeLibrary = window.still?.on?.('library', onLibraryChanged);
        unsubscribeError = window.still?.on?.('error', onStillError);
      }
      mounted = true;
      root.hidden = false;
      render();
      void refreshOutputs();
      void syncAbxState();
      void refreshBatchState();
    }

    function unmount() {
      mounted = false;
      mountGeneration++;
      stopBatchPolling();
      const hadInFlightAnalysis = analysisBusy;
      analysisRevision++;
      analysisBusy = false;
      inFlightTaskScope = null;
      dropAnalysisStft();
      teardownChartObservers();
      reportFeedback.clear();
      if (typeof unsubscribeLibrary === 'function') unsubscribeLibrary();
      unsubscribeLibrary = null;
      if (typeof unsubscribeError === 'function') unsubscribeError();
      unsubscribeError = null;
      invalidateHistoryRequests();
      if (!trackHistoryResult) trackHistoryLoadedFor = '';
      if (!albumHistoryResult) albumHistoryLoadedFor = '';
      if (hadInFlightAnalysis) void invoke('hifi:cancelAnalysis', {}, {quiet: true});
      const root = host();
      if (root) {
        root.replaceChildren();
        root.hidden = true;
      }
    }

    function sourceChanged() {
      if (mounted) void refreshOutputs();
    }

    $('dialog')?.addEventListener('close', () => {
      if (mounted) void refreshOutputs();
    }, opts);
    window.addEventListener?.('resize', () => {
      if (mounted) redrawActiveCharts();
    }, opts);

    function analyzeTrack(track) {
      if (!track?.id) return;
      const prev = selectedTrackId;
      selectedTrackId = track.id;
      if (selectedTrackId !== prev) resetHistoryState();
      invalidateStaleLibraryAnalysis({cancelRemote: !mounted});
      activeTab = 'analyzer';
      const buildReq = () => ({source: {kind: 'track', id: track.id}, ...(includeEvents ? {includeEvents: true} : {})});
      if (mounted) {
        render();
        void runAnalysis('hifi:analyze', buildReq(), 'analyzer');
      } else {
        setTimeout(() => {
          if (mounted && selectedTrackId === track.id) void runAnalysis('hifi:analyze', buildReq(), 'analyzer');
        }, 0);
      }
    }

    function assignTrackSample(side, track) {
      if (!track?.id || !['a', 'b'].includes(side)) return;
      if (isAbxLocked()) { notify('ABX 盲测进行中，无法更换样本。'); return; }
      setSample(side, {source: {kind: 'track', id: track.id}, label: clean(track.title, '未知标题'), sampleRate: track.sampleRate || null, duration: track.duration || 0});
      activeTab = 'compare';
      if (mounted) render();
      notify(`已将「${clean(track.title, '未知标题')}」设为样本 ${side.toUpperCase()}。`);
    }

    // Keyboard shortcuts when ABX is active inside Hi-Fi Lab
    document.addEventListener('keydown', event => {
      if (!mounted || host()?.hidden || activeTab !== 'abx' || !abx || abx.status !== 'active') return;
      if ($('dialog')?.open || (extensions || app?.extensions)?.commandPalette?.isOpen?.() || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target?.closest?.('input, textarea, select')) return;
      const key = event.key.toLowerCase();
      if (key === '1') { event.preventDefault(); void previewAbx('A'); }
      else if (key === '2') { event.preventDefault(); void previewAbx('B'); }
      else if (key === '3') { event.preventDefault(); void previewAbx('X'); }
      else if (key === 'a') { event.preventDefault(); void answerAbx('A'); }
      else if (key === 'b') { event.preventDefault(); void answerAbx('B'); }
      else if (key === 'p') {
        event.preventDefault();
        void pauseAbx();
      }
    }, opts);

    function dispose() {
      abxDisposed = true;
      unmount();
      analysisRevision++;
      if (app.state.capabilities?.persistUIState !== false) void invoke('hifi:cancelAnalysis', {}, {quiet: true});
      if (abx?.sessionId && !['finished', 'failed', 'idle', 'aborted'].includes(abx.status)) {
        void invoke('hifi:abxCancel', {sessionId: abx.sessionId}, {quiet: true});
      }
      lifecycle?.abort();
    }

    return Object.freeze({mount, unmount, sourceChanged, analyzeTrack, assignTrackSample, isMounted: () => mounted, isAbxLocked: () => isAbxLocked(), dispose});
  }

  if (typeof window !== 'undefined') {
    (window.StillModules ||= []).push({name: 'hifiLab', create: createHifiLab});
  }
})();
