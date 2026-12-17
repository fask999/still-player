'use strict';

(() => {
  const fmtDb = (val, unit) => Number.isFinite(val) ? `${val.toFixed(2)} ${unit}` : '未知';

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

    const isLight = document.body?.dataset?.theme === 'paper-light' && !document.body.classList.contains('listening');
    const accent = document.body.style.getPropertyValue('--accent-readable').trim() || (isLight ? '#3B56C2' : '#A8B9FF');
    const accentRgb = document.body.style.getPropertyValue('--accent-readable-rgb').trim() || (isLight ? '59, 86, 194' : '168, 185, 255');
    const padL = 44, padR = 16, padT = 22, padB = 34;
    const plotW = Math.max(40, cssW - padL - padR);
    const plotH = Math.max(40, cssH - padT - padB);
    const maxFrac = Math.max(0.05, ...bands.map(b => Number(b.fraction) || 0));

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    // Horizontal grid
    ctx.strokeStyle = isLight ? 'rgba(20, 24, 34, 0.12)' : 'rgba(155, 165, 182, 0.14)';
    ctx.lineWidth = 1;
    ctx.font = '10.5px "Cascadia Mono", Consolas, monospace';
    ctx.fillStyle = isLight ? 'rgba(20, 24, 34, 0.68)' : 'rgba(178, 186, 200, 0.72)';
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
      ctx.fillStyle = isLight ? 'rgba(20, 24, 34, 0.9)' : 'rgba(236, 240, 248, 0.9)';
      ctx.textAlign = 'center';
      ctx.fillText(`${(frac * 100).toFixed(1)}%`, cx, Math.max(12, y - 6));

      // Band frequency label below bar
      ctx.fillStyle = isLight ? 'rgba(20, 24, 34, 0.72)' : 'rgba(178, 186, 200, 0.78)';
      const lo = band.minHz >= 1000 ? `${(band.minHz / 1000).toFixed(band.minHz % 1000 === 0 ? 0 : 1)}k` : `${band.minHz}`;
      const hi = band.maxHz >= 1000 ? `${(band.maxHz / 1000).toFixed(band.maxHz % 1000 === 0 ? 0 : 1)}k` : `${band.maxHz}`;
      ctx.fillText(`${lo}–${hi}`, cx, cssH - 12);
    });
    ctx.restore();
  }

  function createHifiLab({app, extensions}) {
    const {$, node, button, clean, invoke, notify} = app;
    const lifecycle = typeof AbortController === 'function' ? new AbortController() : null;
    const opts = lifecycle ? {signal: lifecycle.signal} : undefined;

    const MIN_ABX_SECONDS = 0.2;
    const MAX_ABX_SECONDS = 10;

    let mounted = false;
    let activeTab = 'analyzer'; // 'analyzer' | 'compare' | 'abx'
    let outputsCache = null;
    let analysisRevision = 0;
    let historyRevision = 0;
    let historyLoadedFor = '';
    let analysisBusy = false;
    let analysisResult = null;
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
    let abxLastChoice = '';
    const isAbxLocked = () => Boolean(abxStarting || abx?.status === 'active' || abx?.status === 'closing');
    let abxStartSec = 0;
    let abxEndSec = MAX_ABX_SECONDS;
    let abxOverlapSec = null;
    let abxRangeError = '';
    let abxTrials = 16;
    let abxLevelMatch = 'original';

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
      const analyzed = await invoke('hifi:analyze', {source: sample.source}, {quiet: true});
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
      if (abxStarting || abxBusy) return;
      const current = await invoke('hifi:abxState', {}, {quiet: true});
      if (!current || abxStarting || abxBusy) return;
      if (current.status === 'active' || current.status === 'closing') {
        abx = current;
        if (mounted && activeTab === 'abx') render();
      } else if (current.status === 'idle' && abx && ['active', 'closing'].includes(abx.status)) {
        abx = null;
        if (mounted && activeTab === 'abx') render();
      }
    }

    async function loadTrackHistory(trackId) {
      if (!trackId || analysisBusy || !mounted || app.state.capabilities?.persistUIState !== true) return;
      if (historyLoadedFor === trackId && analysisResult) return;
      const req = ++historyRevision;
      historyLoadedFor = trackId;
      const value = await invoke('hifi:analyze', {source: {kind: 'track', id: trackId}, historyOnly: true}, {quiet: true, isCurrent: () => req === historyRevision});
      if (req !== historyRevision || !mounted || analysisBusy || selectedTrackId !== trackId) return;
      if (value && typeof value === 'object') {
        analysisResult = value;
        render();
      }
    }

    async function runAnalysis(channel, payload, target = 'analyzer') {
      historyRevision++;
      const req = ++analysisRevision;
      analysisBusy = true;
      if (target === 'analyzer') { analysisResult = null; historyLoadedFor = selectedTrackId; }
      else compareResult = null;
      render();
      const value = await invoke(channel, payload, {isCurrent: () => req === analysisRevision});
      if (req !== analysisRevision) return null;
      analysisBusy = false;
      if (target === 'analyzer') analysisResult = value;
      else {
        compareResult = value;
        const rateA = normalizeRate(value?.a?.source?.rate);
        const rateB = normalizeRate(value?.b?.source?.rate);
        if (rateA && samples.a) samples.a.sampleRate = rateA;
        if (rateB && samples.b) samples.b.sampleRate = rateB;
        if (value?.status !== 'unsupported' && Number(value?.overlapFrames) > 0 && rateA) {
          const overlapSec = value.overlapFrames / rateA;
          abxOverlapSec = overlapSec;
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
        selectedTrackId = [selectedTrackId, curId].find(id => list.some(t => t.id === id)) || list[0]?.id || '';
        select.value = selectedTrackId;
      };
      fillOptions();
      search.addEventListener('input', () => {
        const prev = selectedTrackId;
        searchQuery = search.value;
        fillOptions();
        if (selectedTrackId && selectedTrackId !== prev && !analysisBusy) {
          if (analysisResult?.fromPersistedCache) analysisResult = null;
          void loadTrackHistory(selectedTrackId);
        }
      });
      select.addEventListener('change', () => {
        selectedTrackId = select.value;
        historyLoadedFor = '';
        if (!analysisBusy) {
          analysisResult = null;
          render();
          void loadTrackHistory(selectedTrackId);
        }
      });

      const analyzeTrackBtn = button('分析', 'button primary', () => {
        if (!selectedTrackId) { notify('请选择曲目'); return; }
        void runAnalysis('hifi:analyze', {source: {kind: 'track', id: selectedTrackId}}, 'analyzer');
      });
      const analyzeAlbumBtn = button('测专辑', 'button', () => {
        if (!selectedTrackId) { notify('请选择曲目'); return; }
        void runAnalysis('hifi:album', {trackId: selectedTrackId}, 'analyzer');
      });
      const chooseFileBtn = button('本地文件', 'button', async () => {
        const file = await invoke('hifi:choose', {});
        if (file) void runAnalysis('hifi:analyze', {source: {kind: file.kind, id: file.id}}, 'analyzer');
      }, 'folder');
      const cancelBtn = button('取消', 'button quiet', cancelAnalysis);
      cancelBtn.hidden = !analysisBusy;

      bar.append(search, select, analyzeTrackBtn, analyzeAlbumBtn, chooseFileBtn, cancelBtn);
      card.append(bar);

      if (analysisBusy) {
        card.append(node('p', 'dialog-note', '测量中…'));
      } else if (analysisResult) {
        const row = analysisResult;
        if (row.fromPersistedCache) {
          const ts = row.measuredAt ? (() => {
            const d = new Date(row.measuredAt);
            return Number.isNaN(d.getTime()) ? String(row.measuredAt) : d.toLocaleString('zh-CN', {hour12: false});
          })() : '';
          const noteParts = ['历史测量', ts, row.stale ? '文件已变更，建议重测' : ''].filter(Boolean);
          card.append(node('p', `lab-history-note${row.stale ? ' is-stale' : ''}`, noteParts.join(' · ')));
        }
        const fmt = row.source;
        if (fmt) {
          card.append(node('p', 'dialog-note', [fmt.container, fmt.format, `${fmt.rate} Hz`, `${fmt.validBits}b`, `${fmt.channels}ch`].filter(Boolean).join(' · ')));
        }
        const meters = node('div', 'lab-meters');
        const lufs = Number(row.integratedLufs);
        const tp = Number(row.truePeakDbtp);
        const sp = Number(row.samplePeakDbfs);
        const crest = Number(row.crestFactorDb);
        const clipped = Number(row.clippedSamples) || 0;
        meters.append(
          buildMeter('LUFS', fmtDb(lufs, 'LUFS'), Number.isFinite(lufs) ? ((lufs + 40) / 40) * 100 : NaN, lufs > -9 ? 'warn' : 'good'),
          buildMeter('True Peak', fmtDb(tp, 'dBTP'), Number.isFinite(tp) ? Math.max(0, (tp + 20) / 22 * 100) : NaN, tp > 0 ? 'clip' : tp > -1 ? 'warn' : 'good'),
          buildMeter('Sample Peak', fmtDb(sp, 'dBFS'), Number.isFinite(sp) ? Math.max(0, (sp + 20) / 20 * 100) : NaN, sp >= 0 ? 'warn' : ''),
          buildMeter('Crest', fmtDb(crest, 'dB'), Number.isFinite(crest) ? (crest / 24) * 100 : NaN, crest >= 10 ? 'good' : 'warn'),
          buildMeter('削波', `${row.fullScaleSamples ?? 0} / ${row.clippedSamples ?? 0}`, clipped > 0 ? 100 : 0, clipped > 0 ? 'clip' : 'good')
        );
        card.append(meters);

        if (Array.isArray(row.spectrum?.bands) && row.spectrum.bands.length) {
          const canvas = document.createElement('canvas');
          canvas.className = 'lab-chart-canvas';
          canvas.setAttribute('aria-label', '频段能量分布图');
          card.append(canvas);
          const paintChart = () => drawBandEnergyChart(canvas, row.spectrum.bands);
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(paintChart);
          else paintChart();
        }
        if (Array.isArray(row.tracks) && row.tracks.length) {
          const dl = node('dl', 'detail-grid');
          row.tracks.forEach((tr, i) => {
            dl.append(node('dt', '', `#${i + 1} ${clean(tr.title || tr.trackId, '曲目')}`),
              node('dd', '', `${fmtDb(tr.integratedLufs, 'LUFS')} · ${fmtDb(tr.truePeakDbtp, 'dBTP')}`));
          });
          card.append(dl);
        }
      }
      container.append(card);
    }

    function renderSamplePickerCard(side) {
      const upper = side.toUpperCase();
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
      const locked = isAbxLocked();
      const actions = node('div', 'settings-shortcuts');
      const chooseBtn = button('文件', 'button', async () => {
        if (isAbxLocked()) return;
        const file = await invoke('hifi:choose', {});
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
      const actions = node('div', 'settings-shortcuts');
      actions.append(
        button('逐帧对比 A / B', 'button primary', () => {
          if (!samples.a || !samples.b) { notify('请先选择样本 A 和 B'); return; }
          void runAnalysis('hifi:compare', {a: samples.a.source, b: samples.b.source}, 'compare');
        }),
        button('ABX', 'button', () => { activeTab = 'abx'; render(); })
      );
      resultCard.append(actions);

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
          const peak = Number(row.peakDifference);
          const rms = Number(row.rmsDifference);
          const meters = node('div', 'lab-meters');
          meters.append(
            buildMeter('结论', statusLabel, 100, tone),
            buildMeter('偏移帧', String(row.offsetFrames ?? '—'), NaN),
            buildMeter('差异比例', Number.isFinite(diffRate) ? `${(diffRate * 100).toFixed(3)}%` : '—', Number.isFinite(diffRate) ? diffRate * 100 : NaN, row.differingFrames > 0 ? 'warn' : 'good'),
            buildMeter('Peak / RMS', Number.isFinite(peak) && Number.isFinite(rms) ? `${peak.toExponential(2)} / ${rms.toExponential(2)}` : '—', NaN)
          );
          resultCard.append(meters);
        }
      }
      container.append(resultCard);
    }

    async function finishAbx(sessionId) {
      if (abxBusy || !abx || abx.sessionId !== sessionId) return;
      abxBusy = true;
      try {
        const score = await invoke('hifi:abxFinish', {sessionId});
        if (!abx || abx.sessionId !== sessionId) return;
        abx = score ?? {status: 'failed', sessionId};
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
      const pair = node('div', 'lab-grid-2');
      pair.append(renderSamplePickerCard('a'), renderSamplePickerCard('b'));
      container.append(pair);

      const bench = node('div', 'lab-card');
      if (outputsCache && outputsCache.abxSupported !== true) {
        bench.append(node('p', 'dialog-note', '需 WASAPI 独占输出'), button('音频设置', 'button', () => { const btn = $('footerAudioOutput'); btn?.click(); }));
        container.append(bench);
        return;
      }

      if (!abx || abx.status === 'idle') {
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

        const beginBtn = button('开始 ABX', 'button primary', async () => {
          if (!samples.a || !samples.b) { notify('请先选择样本 A 和 B'); return; }
          if (abxStarting) return;
          const startSec = Number(startInput.value);
          const endSec = Number(endInput.value);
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
          setRangeError('');
          abxStartSec = startSec;
          abxEndSec = endSec;
          abxStarting = true;
          beginBtn.disabled = true;
          try {
            const rateA = await ensureSampleRate(sampleA);
            const rateB = await ensureSampleRate(sampleB);
            if (abxDisposed) return;
            if (!rateA || !rateB) {
              setRangeError('无法获取样本实际采样率，无法换算时间区间。');
              return;
            }
            if (rateA !== rateB) {
              setRangeError(`样本 A (${rateA} Hz) 与样本 B (${rateB} Hz) 采样率不一致，无法开始 ABX 盲测。`);
              return;
            }
            const rate = rateA;
            const startFrame = Math.round(startSec * rate);
            const endFrame = Math.round(endSec * rate);
            const frameSpan = endFrame - startFrame;
            if (frameSpan < Math.ceil(rate * MIN_ABX_SECONDS)) {
              setRangeError(`ABX 片段时长不能短于 ${MIN_ABX_SECONDS} 秒。`);
              return;
            }
            if (frameSpan > rate * MAX_ABX_SECONDS) {
              setRangeError(`ABX 片段最长 ${MAX_ABX_SECONDS} 秒，请缩短所选区间。`);
              return;
            }
            const reply = await invoke('hifi:abxStart', {
              a: sampleA.source,
              b: sampleB.source,
              startFrame,
              endFrame,
              trials: abxTrials,
              levelMatch: abxLevelMatch
            });
            if (reply) {
              if (abxDisposed) {
                if (reply.sessionId) void invoke('hifi:abxCancel', {sessionId: reply.sessionId}, {quiet: true});
                return;
              }
              abxRequestedTrial = null;
              abxPaused = false;
              abxLastChoice = '';
              abx = reply;
            }
          } finally {
            abxStarting = false;
            beginBtn.disabled = false;
            if (mounted) render();
          }
        });
        bench.append(startRow, rangeHint, optRow, beginBtn);
      } else {
        const consoleWrap = node('div', 'abx-console');
        if (abx.status === 'active') {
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
          const cancelBtn = button('取消', 'button danger', async () => {
            if (abxBusy || !abx) return;
            const targetId = abx.sessionId;
            abxBusy = true;
            try {
              const reply = await invoke('hifi:abxCancel', {sessionId: targetId});
              if (reply?.released && abx?.sessionId === targetId) abx = null;
            } finally {
              abxBusy = false;
              if (mounted) render();
            }
          });
          pauseBtn.disabled = abxBusy;
          finishBtn.disabled = abxBusy;
          cancelBtn.disabled = abxBusy;
          ctrlRow.append(pauseBtn, finishBtn, cancelBtn);
          consoleWrap.append(progressHead, dots, pads, answerRow, ctrlRow);
        } else if (abx.status === 'closing') {
          consoleWrap.append(node('p', 'dialog-note', '结算中…'));
        } else if (abx.result) {
          const score = abx.result;
          const completed = Number(score.completedTrials) || 0;
          const planned = Number(score.plannedTrials) || 0;
          const hasValidP = completed > 0 && score.pValue !== null && score.pValue !== undefined && Number.isFinite(Number(score.pValue));
          if (completed === 0 || !hasValidP) {
            consoleWrap.append(
              node('p', 'dialog-note', '未作答，无统计结果'),
              button('再来一轮', 'button primary', () => { abx = null; render(); })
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
            const rounds = node('dl', 'detail-grid');
            (score.trials || []).forEach((r, idx) => {
              rounds.append(node('dt', '', `#${idx + 1}`), node('dd', '', `${r.answer} / ${r.x} · ${r.answer === r.x ? '✓' : '✕'}`));
            });
            consoleWrap.append(meters, rounds, button('再来一轮', 'button primary', () => { abx = null; render(); }));
          }
        } else {
          consoleWrap.append(button('重置', 'button', async () => {
              if (abx?.sessionId) await invoke('hifi:abxCancel', {sessionId: abx.sessionId}, {quiet: true});
              abx = null;
              render();
            }));
        }
        bench.append(consoleWrap);
      }
      container.append(bench);
    }

    function render() {
      const root = host();
      if (!root || !mounted) return;
      root.replaceChildren();

      const header = node('div', 'lab-header');
      const titleBox = node('div', 'lab-header-left');
      const locked = isAbxLocked();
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

      if (activeTab === 'compare') renderCompareTab(root);
      else if (activeTab === 'abx') renderAbxTab(root);
      else renderAnalyzerTab(root);
    }

    function mount() {
      const root = host();
      if (!root) return;
      mounted = true;
      root.hidden = false;
      render();
      if (activeTab === 'analyzer' && selectedTrackId && !analysisBusy && !analysisResult) {
        void loadTrackHistory(selectedTrackId);
      }
      void refreshOutputs();
      void syncAbxState();
    }

    function unmount() {
      mounted = false;
      const root = host();
      if (root) root.hidden = true;
    }

    function sourceChanged() {
      if (mounted) void refreshOutputs();
    }

    $('dialog')?.addEventListener('close', () => {
      if (mounted) void refreshOutputs();
    }, opts);

    function analyzeTrack(track) {
      if (!track?.id) return;
      selectedTrackId = track.id;
      activeTab = 'analyzer';
      if (mounted) {
        render();
        void runAnalysis('hifi:analyze', {source: {kind: 'track', id: track.id}}, 'analyzer');
      } else {
        setTimeout(() => {
          if (mounted) void runAnalysis('hifi:analyze', {source: {kind: 'track', id: track.id}}, 'analyzer');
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
      void invoke('hifi:cancelAnalysis', {}, {quiet: true});
      if (abx?.sessionId && !['finished', 'idle'].includes(abx.status)) {
        void invoke('hifi:abxCancel', {sessionId: abx.sessionId}, {quiet: true});
      }
      lifecycle?.abort();
    }

    return Object.freeze({mount, unmount, sourceChanged, analyzeTrack, assignTrackSample, isMounted: () => mounted, dispose});
  }

  if (typeof window !== 'undefined') {
    (window.StillModules ||= []).push({name: 'hifiLab', create: createHifiLab});
  }
})();
