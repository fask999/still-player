'use strict';

(() => {
  const rateFmt = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 3});
  const pctFmt = new Intl.NumberFormat('zh-CN', {style: 'percent', maximumFractionDigits: 1});
  const MODE_LABELS = Object.freeze({
    default: '系统共享输出',
    'wasapi-exclusive': 'WASAPI 独占',
    'alsa-hw': 'ALSA 硬件直通'
  });

  function formatRate(hz) {
    const n = Number(hz);
    if (!Number.isFinite(n) || n <= 0) return '';
    return `${rateFmt.format(n / 1000)} kHz`;
  }

  function formatPcmShort(pcm) {
    if (!pcm) return '未知';
    const rate = formatRate(pcm.sampleRate);
    const bits = Number.isFinite(pcm.bitsPerSample) && pcm.bitsPerSample > 0 ? `${pcm.bitsPerSample}-bit` : '';
    const container = Number.isFinite(pcm.containerBits) && pcm.containerBits > 0 && pcm.containerBits !== pcm.bitsPerSample
      ? `(${pcm.containerBits}b容器)` : '';
    const ch = Number.isFinite(pcm.channels) && pcm.channels > 0 ? `${pcm.channels}ch` : '';
    return [pcm.format, rate, bits + container, ch].filter(Boolean).join(' · ') || '未知';
  }

  const LOUDNESS_SOURCE_LABELS = Object.freeze({
    live: '实时测量',
    'verified-cache': '已验证缓存'
  });
  const AB_LOOP_PHASE_LABELS = Object.freeze({
    marked: '已标记 A 点',
    preparing: '准备循环中',
    active: 'A-B 循环中',
    clearing: '退出循环中'
  });
  const AB_LOOP_REASON_LABELS = Object.freeze({
    ERR_AB_LOOP_UNSUPPORTED: '当前播放路线或格式不支持',
    ERR_AB_LOOP_RANGE: '区间无效或超出曲目范围',
    ERR_AB_LOOP_BUDGET: '超出 120 秒 / 96 MiB 上限',
    ERR_AB_LOOP_TOO_LATE: '已错过安全切换点',
    ERR_AB_LOOP_BUSY: '当前状态暂不可设置',
    STILL_CONTEXT_CHANGED: '播放会话或状态已变化',
    STILL_OUTPUT_RELEASE_UNVERIFIED: '输出释放尚未确认',
    ABX_RELEASE_UNVERIFIED: 'A-B 循环尚未确认退出'
  });
  const PRE_OVERRIDE_LABELS = Object.freeze({
    apply: '已确认需去加重',
    'already-deemphasized': '已确认已去加重'
  });
  const PRE_READONLY_NOTE = '本版仅识别，未改样本（不改变 Bit-Perfect 判定）';
  const DEEMPH_IGNORED_LABELS = Object.freeze({
    'detect-only': '当前策略仅识别不滤波',
    'policy-off': '当前策略仅识别不滤波',
    'not-44100': '非 44.1 kHz 源率（不重采样套用去加重）',
    'unsupported-rate': '非 44.1 kHz 源率（不重采样套用去加重）',
    'not-lossless': '非无损 PCM（仅对无损 44.1 kHz 启用去加重）',
    'format-not-analyzable': '当前容器暂不支持离线真峰扫描（仅支持 WAV / FLAC）',
    'not-stereo': '非双声道',
    'unsupported-channels': '非双声道',
    dsd: 'DSD 直通强制旁路 PCM 滤波',
    'dsd-bypass': 'DSD 直通强制旁路 PCM 滤波',
    'not-wasapi': '非 WASAPI 独占端点',
    'not-exclusive': '非独占输出端点',
    'unverified-rate': '无法核验真实源采样率',
    'no-override': '未逐轨确认去加重',
    'not-confirmed': '未逐轨确认去加重',
    'already-deemphasized': '已确认母带已完成去加重',
    disabled: '去加重功能已关闭',
    'bypass-once': '本次单次旁路去加重',
    abx: 'ABX 对比强制旁路',
    'abx-bypass': 'ABX 对比强制旁路'
  });

  function formatDeemphasisIgnoredReason(reason) {
    if (typeof reason !== 'string' || !reason.trim()) return '';
    const key = reason.trim();
    return DEEMPH_IGNORED_LABELS[key] || key;
  }

  function hasActivePcmFilter(player) {
    return Boolean(
      player?.deemphasisApplied === true ||
      (player?.peqActive && typeof player.peqActive === 'object') ||
      player?.pcmPolicy?.hasFilter === true ||
      player?.pcmPolicy?.hasAppliedProcessing === true ||
      player?.pcmProcessing?.deemphasisApplied === true ||
      player?.pcmProcessing?.peqApplied === true ||
      player?.signalPath?.bitPerfect === false
    );
  }

  function formatPeakGuardSummary(playerOrGuard) {
    const pg = playerOrGuard && typeof playerOrGuard === 'object'
      ? (playerOrGuard.peakGuard || playerOrGuard.pcmPolicy?.peakGuard || (
        ('ceilingDbtp' in playerOrGuard || 'protectiveGainDb' in playerOrGuard || 'measuredPeakDbtp' in playerOrGuard || 'cacheDomain' in playerOrGuard)
          ? playerOrGuard
          : null
      ))
      : null;
    if (!pg || typeof pg !== 'object') return '';
    const parts = [];
    if (pg.active === true) parts.push('peakGuard 保护生效');
    else if (pg.active === false && (pg.cacheDomain || Number.isFinite(pg.ceilingDbtp))) parts.push('peakGuard 待命');
    if (Number.isFinite(pg.protectiveGainDb)) parts.push(`保护衰减 ${pg.protectiveGainDb.toFixed(2)} dB`);
    if (Number.isFinite(pg.ceilingDbtp)) parts.push(`天花板 ${pg.ceilingDbtp.toFixed(2)} dBTP`);
    if (Number.isFinite(pg.measuredPeakDbtp)) parts.push(`实测峰值 ${pg.measuredPeakDbtp.toFixed(2)} dBTP`);
    if (typeof pg.cacheDomain === 'string' && pg.cacheDomain.trim()) parts.push(`缓存域 ${pg.cacheDomain.trim()}`);
    return parts.join(' · ');
  }

  function hasPreEmphasisInfo(pre) {
    if (!pre || typeof pre !== 'object' || Array.isArray(pre)) return false;
    return Boolean(
      (pre.status && pre.status !== 'none') ||
      pre.override === 'apply' ||
      pre.override === 'already-deemphasized' ||
      pre.overrideStale === true
    );
  }

  function formatPreEmphasisSources(pre) {
    if (!pre || typeof pre !== 'object') return [];
    const src = pre.sources && typeof pre.sources === 'object' ? pre.sources : {};
    const list = [];
    if (src.cueFlags === true) list.push('CUE FLAGS PRE');
    else if (src.cueFlags === false) list.push('CUE FLAGS 未标');
    if (src.flacCuesheet === true) list.push('FLAC CUESHEET 0x40');
    else if (src.flacCuesheet === false) list.push('FLAC CUESHEET 未标');
    if (src.tag === true) list.push('标签提示有');
    else if (src.tag === false) list.push('标签提示否');
    if (pre.boundaryAmbiguous === true) list.push('边界含糊 (INDEX 00)');
    if (pre.nonStandardCd === true) list.push('非标准 CD 结构');
    return list;
  }

  function formatPreEmphasisEvidenceLabel(pre) {
    const src = pre?.sources && typeof pre.sources === 'object' ? pre.sources : {};
    if (pre?.status === 'conflict') {
      return pre.boundaryAmbiguous === true ? '预加重边界含糊冲突' : '预加重标记冲突';
    }
    if (pre?.status === 'detected') {
      const names = [];
      if (src.cueFlags === true) names.push('CUE');
      if (src.flacCuesheet === true) names.push('FLAC');
      return names.length ? `预加重标记 (${names.join('/')})` : '预加重标记';
    }
    if (pre?.status === 'tag-hint') return '仅标签提示预加重';
    return '';
  }

  function summarizePreEmphasis(trackOrPre) {
    const pre = trackOrPre && typeof trackOrPre === 'object' && 'preEmphasis' in trackOrPre
      ? trackOrPre.preEmphasis
      : trackOrPre;
    if (!hasPreEmphasisInfo(pre)) return null;
    const evidenceLabel = formatPreEmphasisEvidenceLabel(pre);
    const overrideLabel = PRE_OVERRIDE_LABELS[pre.override] || '';
    const staleLabel = pre.overrideStale === true ? '原预加重确认已失效' : '';
    const label = [overrideLabel, staleLabel, evidenceLabel].filter(Boolean).join(' · ');
    const tone = (pre.status === 'conflict' || pre.overrideStale === true) ? 'warn'
      : (pre.override === 'apply' || pre.override === 'already-deemphasized' || pre.status === 'detected') ? 'detected'
      : 'hint';
    const tag = pre.status === 'conflict' ? 'CONFLICT'
      : pre.overrideStale === true ? 'STALE'
      : pre.override === 'apply' ? 'PRE·APPLY'
      : pre.override === 'already-deemphasized' ? 'PRE·DONE'
      : pre.status === 'detected' ? 'PRE'
      : 'HINT';
    const sources = formatPreEmphasisSources(pre);
    return {
      status: pre.status || 'none',
      override: pre.override || null,
      overrideStale: pre.overrideStale === true,
      boundaryAmbiguous: pre.boundaryAmbiguous === true,
      nonStandardCd: pre.nonStandardCd === true,
      evidenceLabel,
      overrideLabel,
      staleLabel,
      label,
      compactLabel: overrideLabel || staleLabel || evidenceLabel,
      tone,
      tag,
      sources,
      sourcesText: sources.length ? sources.join(' · ') : '无显式标记',
      note: PRE_READONLY_NOTE
    };
  }

  function summarizeAlbumPreEmphasis(tracks) {
    const list = Array.isArray(tracks) ? tracks : [];
    let detectedPending = 0, conflict = 0, tagHintPending = 0, stale = 0, apply = 0, done = 0;
    let sample = null;
    for (const track of list) {
      const info = summarizePreEmphasis(track);
      if (!info) continue;
      if (!sample) sample = info;
      if (info.status === 'conflict') conflict++;
      if (info.overrideStale) stale++;
      if (info.override === 'apply') apply++;
      else if (info.override === 'already-deemphasized') done++;
      else if (!info.overrideStale && info.status === 'detected') detectedPending++;
      else if (!info.overrideStale && info.status === 'tag-hint') tagHintPending++;
    }
    if (!conflict && !stale && !apply && !done && !detectedPending && !tagHintPending) return null;
    const parts = [];
    if (conflict) parts.push(list.length === 1 ? sample.evidenceLabel : `预加重标记冲突 ${conflict} 首`);
    if (stale) parts.push(list.length === 1 ? '原预加重确认已失效' : `原预加重确认已失效 ${stale} 首`);
    if (apply) parts.push(list.length === 1 ? '已确认需去加重' : `已确认需去加重 ${apply} 首`);
    if (done) parts.push(list.length === 1 ? '已确认已去加重' : `已确认已去加重 ${done} 首`);
    if (detectedPending) parts.push(list.length === 1 ? sample.evidenceLabel : `预加重标记 ${detectedPending} 首`);
    if (tagHintPending) parts.push(list.length === 1 ? '仅标签提示预加重' : `仅标签提示预加重 ${tagHintPending} 首`);
    const tone = conflict || stale ? 'warn' : (detectedPending || apply || done) ? 'detected' : 'hint';
    return {label: parts.join(' · '), tone, conflict, stale, apply, done, detected: detectedPending, tagHint: tagHintPending};
  }

  function resolveLoudnessSource(player, details = null) {
    const planned = player?.pcmPolicy || null;
    if (planned?.loudness?.mode === 'off') return null;
    const raw = player?.signalPath?.loudnessSource ?? details?.loudnessSource ??
      (planned?.loudness?.status === 'planned' ? planned?.loudnessSource : null);
    return raw === 'live' || raw === 'verified-cache' ? raw : null;
  }

  function isAbLoopNonBitPerfect(player) {
    const ab = player?.abLoop || null;
    const phase = ab?.phase;
    return Boolean(
      phase === 'active' || phase === 'clearing' ||
      ab?.processing === true || ab?.bitPerfect === false ||
      player?.signalPath?.bitPerfect === false || player?.signalPath?.abLoopProcessing === true
    );
  }

  function formatFramePoint(frame, sampleRate) {
    if (!Number.isSafeInteger(frame) || frame < 0) return '';
    if (Number.isSafeInteger(sampleRate) && sampleRate > 0) {
      return `${(frame / sampleRate).toFixed(2)}s (${frame} 帧)`;
    }
    return `${frame} 帧`;
  }

  function formatAbLoopSummary(ab) {
    if (!ab || typeof ab !== 'object' || !AB_LOOP_PHASE_LABELS[ab.phase]) return null;
    const rate = Number.isSafeInteger(ab.sampleRate) && ab.sampleRate > 0 ? ab.sampleRate : 0;
    const label = `${AB_LOOP_PHASE_LABELS[ab.phase]}${ab.paused ? '（已暂停）' : ''}`;
    const hasA = Number.isSafeInteger(ab.aFrame) && ab.aFrame >= 0;
    const hasB = Number.isSafeInteger(ab.bFrame) && ab.bFrame >= 0;
    const range = hasA && hasB
      ? `A ${formatFramePoint(ab.aFrame, rate)} → B ${formatFramePoint(ab.bFrame, rate)}`
      : hasA ? `A ${formatFramePoint(ab.aFrame, rate)}` : '';
    const value = range ? `${label} · ${range}` : label;
    const subs = [];
    const cf = Number.isSafeInteger(ab.crossfadeFrames) && ab.crossfadeFrames > 0 ? ab.crossfadeFrames : 0;
    const eff = Number.isSafeInteger(ab.effectivePeriodFrames) && ab.effectivePeriodFrames > 0 ? ab.effectivePeriodFrames : 0;
    if (cf > 0 || eff > 0) {
      const cfText = rate ? `${cf} 帧（${(cf * 1000 / rate).toFixed(1)} ms 重叠淡化）` : `${cf} 帧重叠淡化`;
      const effText = eff > 0
        ? (rate ? `稳态有效周期 B−A−F = ${eff} 帧（${(eff / rate).toFixed(2)}s）` : `稳态有效周期 B−A−F = ${eff} 帧`)
        : '';
      subs.push([cf > 0 ? cfText : '', effText].filter(Boolean).join(' · '));
    }
    if (ab.phase === 'active' || ab.phase === 'clearing') subs.push('Bit-Perfect 已熄灭');
    if (ab.reason && AB_LOOP_REASON_LABELS[ab.reason]) subs.push(AB_LOOP_REASON_LABELS[ab.reason]);
    return {
      phase: ab.phase,
      label,
      value,
      sub: subs.join(' · '),
      tag: ab.phase === 'marked' ? 'MARKED' : ab.phase === 'preparing' ? 'PREP' : ab.phase === 'clearing' ? 'CLEAR' : 'LOOP'
    };
  }

  function classifySignalPath(player, track) {
    const active = Boolean(player && player.source === 'local' && player.available === true &&
      ['playing', 'paused'].includes(player.state) && player.stale !== true && player.controlUncertain !== true);
    if (!active) {
      return {quality: 'idle', pill: '', headline: '待命', subtitle: '', bitPerfectVolume: false};
    }
    const abBlocked = isAbLoopNonBitPerfect(player);
    const filterBlocked = hasActivePcmFilter(player);
    const deemphActive = player.deemphasisApplied === true;
    const peqActive = player.peqActive && typeof player.peqActive === 'object' ? player.peqActive : null;
    const abPhase = player.abLoop?.phase;
    const abLabel = abPhase === 'clearing' ? 'A-B 退出循环中' : 'A-B 循环处理';
    const transport = player.dsdTransport || null;
    const submitted = player.submittedSignalPath || null;
    const submission = submitted?.submission || null;
    const processing = player.pcmProcessing || null;
    const planned = player.pcmPolicy || null;
    const decoded = player.signalPath?.source || submitted?.source || null;
    const codec = (track?.codec || decoded?.format || '').toString().trim().toUpperCase();
    const rate = formatRate(decoded?.sampleRate || track?.sampleRate);
    const bits = decoded?.bitsPerSample || track?.bitsPerSample || 0;
    const shortSpec = [codec, bits ? `${bits}b` : '', rate ? rate.replace(' kHz', 'k') : ''].filter(Boolean).join(' ');

    if (transport) {
      const routeLabel = transport.route === 'dop' ? '独占 DoP' : '原生 ASIO';
      const dsdRate = transport.bitRate ? `DSD${Math.max(64, Math.round(Number(transport.bitRate) / 44100))}` : 'DSD';
      return {
        quality: 'dsd',
        pill: `${dsdRate} · ${routeLabel}`,
        headline: `${dsdRate} 直通传输 · ${routeLabel}`,
        subtitle: transport.route === 'dop'
          ? `DoP 载波 ${formatRate(transport.endpointRate)} · ${transport.validBits}/${transport.containerBits}-bit`
          : `原生 ASIO · ${transport.callbackBufferFrames} 采样/回调`,
        bitPerfectVolume: !abBlocked && !filterBlocked
      };
    }

    const mode = submitted?.mode || player.output?.mode || player.signalPath?.mode || 'default';
    const modeLabel = MODE_LABELS[mode] || '本地输出';
    const isExclusive = mode === 'wasapi-exclusive' || mode === 'alsa-hw';
    const clipped = processing && processing.outputOverFullScaleSamples && processing.outputOverFullScaleSamples !== '0';
    const narrowed = submitted && submitted.precisionLoss && submitted.precisionLoss !== 'none';
    const srcApplied = Boolean(processing?.srcApplied);
    const loudnessApplied = Boolean(planned?.loudness?.mode !== 'off' && planned?.loudness?.status === 'planned' && processing && processing.processedFrames !== '0');
    const unityGain = Boolean(submission && !submission.silent && !submission.gainRamp && submission.gainLast === 1 && submission.gainFirst === 1);
    const noDither = !submission || submission.tpdfSamples === '0';

    if (clipped || narrowed) {
      return {
        quality: 'warn',
        pill: `${shortSpec || 'PCM'} · ${clipped ? '检测到削波' : '精度调整'}`,
        headline: clipped ? '应用输出存在超满幅样本' : '端点有效位深已适配调整',
        subtitle: `${modeLabel} · ${formatPcmShort(submitted?.hardware || submitted?.output || decoded)}`,
        bitPerfectVolume: false
      };
    }

    const limitCapped = Number.isFinite(player.volumeLimit) && player.volumeLimit < 1;
    const verdict = player.signalVerdict && typeof player.signalVerdict === 'object' ? player.signalVerdict : null;
    const unmodifiedSamples = verdict
      ? verdict.bitPerfect === true
      : Boolean(submitted && unityGain && noDither && !srcApplied && !loudnessApplied && !limitCapped && !abBlocked && !filterBlocked);

    if (isExclusive && unmodifiedSamples) {
      const shortMode = mode === 'wasapi-exclusive' ? '独占' : modeLabel;
      return {
        quality: 'bitperfect',
        pill: `${shortSpec || 'PCM'} · ${shortMode} · Bit-Perfect`,
        headline: 'Bit-Perfect',
        subtitle: modeLabel,
        bitPerfectVolume: true
      };
    }

    if (isExclusive) {
      const dspTags = [];
      if (abBlocked) dspTags.push(abLabel);
      if (deemphActive) dspTags.push('去加重');
      if (peqActive) dspTags.push(peqActive.presetName ? `PEQ ${peqActive.presetName}` : 'PEQ');
      if (!deemphActive && !peqActive && filterBlocked) dspTags.push('PCM 滤波');
      if (srcApplied) dspTags.push(`SRC ${formatRate(processing.outputRate)}`);
      if (loudnessApplied) dspTags.push(`${planned.loudness.gainDb.toFixed(1)} dB`);
      if (submission && !unityGain) {
        dspTags.push(
          submission.silent
            ? '0%'
            : submission.gainRamp
              ? `${pctFmt.format(submission.gainFirst)} → ${pctFmt.format(submission.gainLast)}`
              : pctFmt.format(submission.gainLast)
        );
      } else if (limitCapped) {
        dspTags.push(`上限 ${Math.round(player.volumeLimit * 100)}%`);
      }
      if (submission && !noDither) dspTags.push('TPDF');
      return {
        quality: 'src',
        pill: `${shortSpec || 'PCM'} · ${modeLabel}${dspTags.length ? ' · ' + dspTags[0] : ''}`,
        headline: modeLabel,
        subtitle: dspTags.join(' · '),
        bitPerfectVolume: false
      };
    }

    const sharedTags = [];
    if (abBlocked) sharedTags.push(abLabel);
    if (deemphActive) sharedTags.push('去加重');
    if (peqActive) sharedTags.push(peqActive.presetName ? `PEQ ${peqActive.presetName}` : 'PEQ');
    if (!deemphActive && !peqActive && filterBlocked) sharedTags.push('PCM 滤波');
    return {
      quality: 'shared',
      pill: `${shortSpec || 'PCM'} · ${modeLabel}${sharedTags.length ? ' · ' + sharedTags[0] : ''}`,
      headline: modeLabel,
      subtitle: sharedTags.join(' · '),
      bitPerfectVolume: false
    };
  }

  function createDrawer({app, extensions, trackFormat}) {
    const {formatTrackBadge} = trackFormat;
    const {$, node, icon, button, clean, time, invoke} = app;
    const lifecycle = typeof AbortController === 'function' ? new AbortController() : null;
    const opts = lifecycle ? {signal: lifecycle.signal} : undefined;
    let open = false;
    let activeTab = 'queue';
    let inspectedTrack = null;
    let refreshToken = 0;
    let returnFocus = null;
    let liveLyricText = '';
    let healthDetailsOpen = false;
    let evidenceDetailsOpen = false;
    let boundaryDetailsOpen = false;
    let boundaryHealthCache = null;
    let boundaryHealthKey = '';
    let boundaryHealthLoading = false;
    let paintBoundaryHealth = null;

    function currentBoundaryKey() {
      const p = app.state.player || {};
      return `${p.currentTrackId || ''}:${p.playbackOccurrence || ''}:${p.state || ''}:${p.outputRevision ?? ''}:${p.generation ?? ''}`;
    }

    function drawerEl() { return $('stillDrawer'); }
    function bodyEl() { return $('drawerBody'); }

    function syncTabButtons() {
      for (const tabId of ['queue', 'signal', 'inspector']) {
        const btn = $(`drawerTab${tabId[0].toUpperCase()}${tabId.slice(1)}`);
        if (!btn) continue;
        const active = activeTab === tabId;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      }
      $('footerQueueButton')?.classList.toggle('is-active', open && activeTab === 'queue');
      $('signalPathPill')?.classList.toggle('is-active', open && activeTab === 'signal');
    }

    function close(restore = false) {
      if (!open) return;
      open = false;
      healthDetailsOpen = false;
      evidenceDetailsOpen = false;
      boundaryDetailsOpen = false;
      boundaryHealthCache = null;
      boundaryHealthKey = '';
      boundaryHealthLoading = false;
      paintBoundaryHealth = null;
      refreshToken++;
      const el = drawerEl();
      if (el) el.hidden = true;
      const body = bodyEl();
      if (body) app.clearContent(body);
      syncTabButtons();
      const target = restore ? returnFocus : null;
      returnFocus = null;
      if (target && target.isConnected && typeof target.focus === 'function') target.focus({preventScroll: true});
    }

    function openDrawer(tab = 'queue', {track = null, trigger = null} = {}) {
      const el = drawerEl();
      if (!el) return;
      if (tab === 'inspector' && track) inspectedTrack = track;
      if (!open) {
        returnFocus = trigger || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      }
      open = true;
      activeTab = ['queue', 'signal', 'inspector'].includes(tab) ? tab : 'queue';
      el.hidden = false;
      syncTabButtons();
      void renderActiveTab();
    }

    function toggleDrawer(tab = 'queue', options = {}) {
      if (open && activeTab === tab) close(true);
      else openDrawer(tab, options);
    }

    function currentTrack() {
      const player = app.state.player;
      const stored = app.getTrack(player.currentTrackId);
      if (stored && player.currentTrack) return {...player.currentTrack, ...stored};
      return stored || player.currentTrack || null;
    }

    function renderOutputHealthSection(health) {
      if (!health || typeof health !== 'object') return null;
      const isCounter = v => typeof v === 'string' && /^\d+$/.test(v);
      const isNonZero = v => isCounter(v) && v !== '0';
      const fmtCounter = v => (isCounter(v) ? v : '未报告');
      const statusMap = {playing: '播放中', paused: '已暂停', stopped: '上次播放（已停播）', unavailable: '不可用'};
      const stateMap = {priming: '预填中', running: '运行中', draining: '排空中', stopped: '已停止'};
      const wasapiMap = {event: 'Event', push: 'Push'};
      let summaryText = '输出健康';
      if (isNonZero(health.xrunCount)) summaryText = `输出健康 · 欠载 ${health.xrunCount}`;
      else if (isNonZero(health.driverTimeouts)) summaryText = `输出健康 · 超时 ${health.driverTimeouts}`;
      else if (isNonZero(health.unexpectedZeroFillFrames)) summaryText = '输出健康 · 异常补零';
      else if (health.stale === true) summaryText = '输出健康 · 已切换设备';

      const details = node('details', 'diagnostics');
      details.dataset.outputHealth = 'true';
      details.open = healthDetailsOpen;
      details.addEventListener('toggle', () => { healthDetailsOpen = Boolean(details.open); });
      details.append(node('summary', '', summaryText));

      const dl = node('dl', 'detail-grid');
      const addRow = (k, v) => { dl.append(node('dt', '', k), node('dd', '', v)); };
      const statusText = `${statusMap[health.status] || '未报告'}${health.stale === true ? ' · 设备已切换（历史快照）' : ''}`;
      const modeBase = MODE_LABELS[health.mode] || health.mode || '未报告';
      const modeText = health.wasapiMode && wasapiMap[health.wasapiMode] ? `${modeBase} · ${wasapiMap[health.wasapiMode]}` : modeBase;
      addRow('状态', statusText);
      addRow('输出模式', modeText);
      addRow('供给状态', stateMap[health.state] || '未报告');
      addRow('已提交帧', fmtCounter(health.submittedFrames));
      addRow('非预期补零帧', fmtCounter(health.unexpectedZeroFillFrames));
      addRow('欠载次数 (xrun)', fmtCounter(health.xrunCount));
      addRow('驱动超时', fmtCounter(health.driverTimeouts));
      details.append(dl);
      return details;
    }

    function renderSignalNode(title, value, sub, tag = '', stateName = 'default') {
      const card = node('div', 'signal-node');
      card.dataset.state = stateName;
      const head = node('div', 'signal-node-head');
      head.append(node('span', 'signal-node-title', title));
      if (tag) head.append(node('span', 'signal-node-tag', tag));
      card.append(head, node('div', 'signal-node-value', value));
      if (sub) card.append(node('div', 'signal-node-sub', sub));
      return card;
    }

    function renderSignalEvidenceSection(evidence, checkpointBudgetReason) {
      if (!evidence || typeof evidence !== 'object') return null;
      const details = node('details', 'diagnostics');
      details.dataset.signalEvidence = 'true';
      details.open = evidenceDetailsOpen;
      details.addEventListener('toggle', () => { evidenceDetailsOpen = Boolean(details.open); });
      details.append(node('summary', '', '四层信号证据（未做硬件实测）'));
      const dl = node('dl', 'detail-grid');
      const addRow = (k, v) => { dl.append(node('dt', '', k), node('dd', '', v)); };
      const cfg = evidence.configured || {};
      const pln = evidence.planned || null;
      const prc = evidence.processed || null;
      const sub = evidence.submitted || null;
      addRow('1. 配置层', [
        MODE_LABELS[cfg.outputMode] || cfg.outputMode || '默认',
        cfg.pcmProcessingSupported ? '支持独占 PCM 处理' : '无独占 PCM 处理',
        cfg.peqPresetName ? `PEQ ${cfg.peqPresetName}` : 'PEQ 未绑定',
        `响度 ${cfg.loudnessMode || 'off'}`
      ].join(' · '));
      addRow('2. 计划层', pln ? [
        pln.active ? '已规划处理' : '直通',
        pln.srcTargetRate ? `SRC → ${formatRate(pln.srcTargetRate)}` : '原采样率',
        pln.peqBandCount ? `PEQ ${pln.peqBandCount} 段` : '',
        pln.deemphasis && pln.deemphasis !== 'none' ? `去加重 ${pln.deemphasis}` : '',
        pln.expectedGainApplied ? `线性增益 ${Number(pln.expectedLinearGain).toFixed(4)}` : '单位增益'
      ].filter(Boolean).join(' · ') : '未激活');
      addRow('3. 处理层', prc ? [
        `已处理 ${prc.processedFrames ?? '0'} 帧`,
        prc.srcApplied ? 'SRC 已执行' : '',
        prc.deemphasisApplied ? '去加重已执行' : '',
        prc.peqApplied ? 'PEQ 已执行' : '',
        prc.gainApplied ? '增益已应用' : '无增益缩放'
      ].filter(Boolean).join(' · ') : '无处理流观测');
      addRow('4. 提交层', sub ? `${MODE_LABELS[sub.mode] || sub.mode || '—'} · ${sub.verified ? '软件提交已核验' : '待核验'}${sub.precisionLoss && sub.precisionLoss !== 'none' ? ` (${sub.precisionLoss})` : ''}` : '未提交');
      addRow('硬件实测', evidence.hardwareMeasured === true ? '已核验' : '未取得（须外部独立仪器测量）');
      if (checkpointBudgetReason) {
        const reasonText = {
          'entry-budget-exceeded': '检查点体积超出 2 MiB 缓存预算，已跳过持久化检查点',
          'cross-rate-unsupported': '跨采样率滤波不支持同率检查点，暂停续播需显式选择恢复方式',
          'count-limit-exceeded': '曲目过长超出检查点数量上限'
        }[checkpointBudgetReason] || String(checkpointBudgetReason);
        addRow('检查点预算', reasonText);
      }
      details.append(dl);
      return details;
    }

    function renderBoundaryHealthSection(token) {
      const details = node('details', 'diagnostics');
      details.dataset.boundaryHealth = 'true';
      details.open = boundaryDetailsOpen;
      const summary = node('summary', '', '最近边界与释放观测');
      const host = node('div');
      const obsLabels = {observed: '已观测', pending: '待新样本', reset: '重开已重置', unavailable: '未观测'};

      const paintRows = rows => {
        host.replaceChildren();
        if (!Array.isArray(rows)) {
          host.append(node('p', 'dialog-note', '展开后读取主进程最近 32 条内存边界观测（仅软件观测，不写盘、无路径）。'));
          return;
        }
        if (!rows.length) {
          summary.textContent = '最近边界与释放观测';
          host.append(node('p', 'dialog-note', '暂无边界切换或释放记录。'));
          return;
        }
        summary.textContent = `最近边界与释放观测（共 ${rows.length} 条，展示最近 ${Math.min(rows.length, 8)} 条）`;
        const dl = node('dl', 'detail-grid');
        for (const item of rows.slice(-8).reverse()) {
          const obsText = obsLabels[item.observationState] || '未观测';
          const delta = item.healthDelta;
          const deltaText = delta
            ? `提交帧 ${delta.submittedFrames ?? '未观测'} · 补零 ${delta.unexpectedZeroFillFrames ?? '未观测'} · 欠载 ${delta.xrunCount ?? '未观测'} · 超时 ${delta.driverTimeouts ?? '未观测'}`
            : `差值：${obsText}`;
          const rel = item.releaseEvidence ? ` · 释放：${item.releaseEvidence}` : '';
          dl.append(
            node('dt', '', `#${item.seq} ${item.kind}`),
            node('dd', '', `${item.reusedOutput ? '复用输出' : '新建/释放'} · ${deltaText}${rel}`)
          );
        }
        host.append(dl);
      };

      paintBoundaryHealth = paintRows;
      const loadRows = async ({force = false} = {}) => {
        const key = currentBoundaryKey();
        if (!force && boundaryHealthCache !== null && boundaryHealthKey === key) return;
        if (boundaryHealthLoading) return;
        boundaryHealthLoading = true;
        try {
          const det = await invoke('audio:details', {}, {quiet: true});
          if (!open || activeTab !== 'signal') return;
          if (currentBoundaryKey() === key) {
            boundaryHealthCache = Array.isArray(det?.boundaryHealth) ? det.boundaryHealth : [];
            boundaryHealthKey = key;
            if (token === refreshToken) paintRows(boundaryHealthCache);
            else paintBoundaryHealth?.(boundaryHealthCache);
          }
        } finally {
          boundaryHealthLoading = false;
        }
      };

      paintRows(boundaryHealthCache);
      let lastOpen = Boolean(details.open);
      details.addEventListener('toggle', () => {
        const nowOpen = Boolean(details.open);
        if (nowOpen === lastOpen) return;
        lastOpen = nowOpen;
        boundaryDetailsOpen = nowOpen;
        if (nowOpen) void loadRows({force: true});
      });
      details.append(summary, host);
      if (details.open && (boundaryHealthCache === null || boundaryHealthKey !== currentBoundaryKey())) {
        void loadRows();
      }
      return details;
    }

    function renderSignalTab(body, token) {
      const player = app.state.player;
      const track = currentTrack();
      const summary = classifySignalPath(player, track);
      const banner = node('div', 'signal-chain-banner');
      banner.dataset.quality = summary.quality;
      const copy = node('div', 'signal-banner-copy');
      copy.append(node('strong', '', summary.headline));
      if (summary.subtitle) copy.append(node('small', '', summary.subtitle));
      banner.append(node('span', 'signal-banner-orb'), copy);
      body.append(banner);

      const submitted = player.submittedSignalPath || null;
      const submission = submitted?.submission || null;
      const transport = player.dsdTransport || null;
      const processing = player.pcmProcessing || null;
      const planned = player.pcmPolicy || null;
      const decoded = player.signalPath?.source || submitted?.source || null;
      const isPlayingLocal = summary.quality !== 'idle';

      const chain = node('div', 'signal-nodes');
      // 1. Source file
      const fileSpec = track
        ? [track.codec, formatRate(track.sampleRate), track.bitsPerSample ? `${track.bitsPerSample}-bit` : '', track.channels ? `${track.channels}ch` : ''].filter(Boolean).join(' · ') || '—'
        : '—';
      chain.append(renderSignalNode('源音频', fileSpec, '', track?.codec ? String(track.codec).toUpperCase() : '', isPlayingLocal ? 'bitperfect' : 'muted'));

      // 2. Decoder
      const decText = transport
        ? `${transport.source || 'DSD'} · ${transport.bitRate ? `${rateFmt.format(Number(transport.bitRate) / 1000)} kbit/s` : '直通'}`
        : isPlayingLocal ? formatPcmShort(decoded) : '—';
      chain.append(renderSignalNode('解码', decText, '', transport ? 'DSD' : 'PCM', transport ? 'dsd' : isPlayingLocal ? 'bitperfect' : 'muted'));

      const deemphActive = isPlayingLocal && player.deemphasisApplied === true;
      const deemphCurveId = typeof planned?.filter?.deemphasisCurveId === 'string' && planned.filter.deemphasisCurveId !== 'none'
        ? planned.filter.deemphasisCurveId
        : 'deemph-44100-minphase-v1';
      const peqActive = isPlayingLocal && player.peqActive && typeof player.peqActive === 'object' ? player.peqActive : null;
      const filterBlocked = isPlayingLocal && hasActivePcmFilter(player);
      const peakGuardText = isPlayingLocal ? formatPeakGuardSummary(player) : '';

      // 3. Application DSP (De-emphasis + SRC + PEQ + Loudness + peakGuard + Continuous Gapless)
      let dspText = '直通';
      let dspSub = '';
      let dspState = isPlayingLocal ? 'bitperfect' : 'muted';
      let dspTag = 'BYPASS';
      if (transport) {
        dspText = 'DSD 直通';
        dspState = 'dsd';
        dspTag = 'DIRECT';
      } else if (isPlayingLocal) {
        const parts = [];
        const subs = [];
        if (deemphActive) {
          parts.push(`去加重 ${deemphCurveId}`);
          dspState = 'src';
          dspTag = 'DEEMPH';
        }
        if (processing?.srcApplied) {
          parts.push(`SRC ${formatRate(processing.sourceRate)} → ${formatRate(processing.outputRate)}`);
          dspState = 'src';
          dspTag = dspTag === 'BYPASS' ? 'SRC Q10' : `${dspTag}+SRC`;
        }
        if (peqActive) {
          parts.push(`PEQ ${peqActive.presetName || '已启用'}`);
          dspState = 'src';
          dspTag = dspTag === 'BYPASS' ? 'PEQ' : `${dspTag}+PEQ`;
        }
        const loud = planned?.loudness;
        const loudnessSource = resolveLoudnessSource(player);
        if (loud?.mode !== 'off' && loud?.status === 'planned' && processing && processing.processedFrames !== '0') {
          parts.push(`${loud.gainDb.toFixed(2)} dB (${loud.integratedLufs.toFixed(1)} LUFS)`);
          dspState = 'src';
          dspTag = dspTag === 'BYPASS' ? 'LUFS' : `${dspTag}+LUFS`;
        }
        if (loudnessSource) {
          subs.push(`响度来源：${LOUDNESS_SOURCE_LABELS[loudnessSource]}`);
          if (dspState === 'bitperfect') dspState = 'src';
          if (dspTag === 'BYPASS') dspTag = 'LUFS';
        }
        if (peakGuardText) {
          subs.push(peakGuardText);
          if (dspState === 'bitperfect' && (filterBlocked || player.peakGuard?.active === true || planned?.peakGuard?.active === true)) dspState = 'src';
        }
        if (processing) {
          if (typeof processing.rangeMatched === 'boolean') {
            const epText = typeof processing.endpointVerified === 'boolean'
              ? ` · 端点${processing.endpointVerified ? '已核验' : '未核验'}` : '';
            subs.push(`区间${processing.rangeMatched ? '已匹配' : '未匹配'}${epText}`);
          }
          if (processing.outputOverFullScaleSamples && processing.outputOverFullScaleSamples !== '0') {
            subs.push(`超满幅 ${processing.outputOverFullScaleSamples}`);
            dspState = 'warn';
          }
        }
        if (player.signalPath?.crossBoundaryPeakVerified === false || player.crossBoundaryPeakVerified === false) {
          subs.push('跨界峰值未核验（分段保护）');
          if (dspState !== 'warn') dspState = 'src';
        }
        if (parts.length) {
          dspText = parts.join(' · ');
        } else if (filterBlocked) {
          dspText = 'PCM 滤波已启用';
          if (dspState === 'bitperfect') dspState = 'src';
          if (dspTag === 'BYPASS') dspTag = 'FILTER';
        } else if (processing && (processing.srcApplied || processing.gainApplied || processing.processedFrames !== '0')) {
          dspText = 'PCM 处理中';
          if (dspState === 'bitperfect') dspState = 'src';
          if (dspTag === 'BYPASS') dspTag = 'DSP';
        }
        dspSub = subs.join(' · ');
      }
      chain.append(renderSignalNode('DSP', dspText, dspSub, dspTag, dspState));

      // 3a. Device-level PEQ (active or honest format bypass notice)
      if (peqActive) {
        const peqVal = [peqActive.presetName || '已启用预设', peqActive.profileName ? `监听方案：${peqActive.profileName}` : ''].filter(Boolean).join(' · ');
        const peqSub = [
          Number.isSafeInteger(peqActive.bandCount) ? `${peqActive.bandCount} 段` : '',
          Number.isFinite(peqActive.preampDb) ? `Preamp ${peqActive.preampDb.toFixed(1)} dB` : '',
          typeof peqActive.deviceId === 'string' && peqActive.deviceId ? peqActive.deviceId : '',
          'Bit-Perfect 已熄灭'
        ].filter(Boolean).join(' · ');
        chain.append(renderSignalNode('PEQ', peqVal, peqSub, 'PEQ', 'src'));
      } else if (isPlayingLocal && player.peqIgnoredReason) {
        const peqReason = formatDeemphasisIgnoredReason(player.peqIgnoredReason);
        chain.append(renderSignalNode(
          'PEQ',
          player.peq?.presetName ? `已旁路 (${player.peq.presetName})` : '已旁路',
          `未执行原因：${peqReason} · 保持直通播放`,
          'BYPASS',
          'muted'
        ));
      }

      // 3b. A-B Loop (only when phase !== 'off')
      const abSummary = isPlayingLocal ? formatAbLoopSummary(player.abLoop) : null;
      if (abSummary) {
        chain.append(renderSignalNode(
          'A-B 循环',
          abSummary.value,
          abSummary.sub,
          abSummary.tag,
          abSummary.phase === 'active' || abSummary.phase === 'clearing' ? 'src' : 'default'
        ));
      }

      // 3c. CD Pre-Emphasis (honest active filtering vs read-only notice)
      const preSummary = isPlayingLocal ? summarizePreEmphasis(track) : null;
      const deemphIgnoredText = isPlayingLocal ? formatDeemphasisIgnoredReason(player.deemphasisIgnoredReason) : '';
      if (deemphActive) {
        const srcText = preSummary ? `来源：${preSummary.sourcesText} · ` : '';
        chain.append(renderSignalNode(
          '预加重',
          `去加重已激活 (${deemphCurveId})`,
          `${srcText}已改变样本（Bit-Perfect 已熄灭）`,
          'ACTIVE',
          'src'
        ));
      } else if (preSummary || deemphIgnoredText) {
        const value = preSummary ? preSummary.label : '已忽略去加重';
        const subParts = [];
        if (preSummary) subParts.push(`来源：${preSummary.sourcesText}`);
        if (deemphIgnoredText) subParts.push(`未执行原因：${deemphIgnoredText}`);
        subParts.push(preSummary ? preSummary.note : PRE_READONLY_NOTE);
        chain.append(renderSignalNode(
          '预加重',
          value,
          subParts.join(' · '),
          preSummary ? preSummary.tag : 'BYPASS',
          preSummary?.tone === 'warn' ? 'warn' : 'muted'
        ));
      }

      // 4. Digital Volume & TPDF Dither
      let volText = '—';
      let volSub = '';
      let volState = 'muted';
      let volTag = '';
      if (transport) {
        volText = '100% 直通';
        volState = 'dsd';
        volTag = 'DIRECT';
      } else if (submission) {
        const noDither = submission.tpdfSamples === '0';
        if (submission.silent) {
          volText = '0%';
          volState = 'muted';
          volTag = 'MUTE';
        } else if (!submission.gainRamp && submission.gainLast === 1 && submission.gainFirst === 1 && noDither) {
          volText = filterBlocked ? '100%（滤波生效）' : '100% 直通';
          volState = filterBlocked ? 'src' : 'bitperfect';
          volTag = filterBlocked ? 'FILTER' : '100%';
        } else {
          volText = submission.gainRamp
            ? `${pctFmt.format(submission.gainFirst)} → ${pctFmt.format(submission.gainLast)}`
            : pctFmt.format(submission.gainLast);
          volState = 'src';
          volTag = !submission.gainRamp && submission.gainLast === 1 && submission.gainFirst === 1 ? 'DITHER' : 'GAIN';
        }
        if (submission.tpdfSamples && submission.tpdfSamples !== '0') {
          volSub = `TPDF ${submission.tpdfSamples}`;
        }
      } else if (isPlayingLocal) {
        volText = Number.isFinite(player.volume) ? `${Math.round(player.volume * 100)}%` : '系统';
      }
      if (!transport && Number.isFinite(player.volumeLimit) && player.volumeLimit < 1) {
        const limitNote = `设备上限 ${Math.round(player.volumeLimit * 100)}%（Bit-Perfect 熄灭）`;
        volSub = volSub ? `${volSub} · ${limitNote}` : limitNote;
        if (volState === 'bitperfect') volState = 'src';
      }
      chain.append(renderSignalNode('音量', volText, volSub, volTag, volState));

      // 5. Driver Endpoint Submission
      let endText = '—';
      let endSub = '';
      let endState = 'muted';
      let endTag = '';
      if (transport) {
        endText = transport.route === 'dop'
          ? `DoP · ${formatRate(transport.endpointRate)} (${transport.validBits}/${transport.containerBits}b)`
          : `ASIO · ${transport.callbackBufferFrames} 帧`;
        endState = 'dsd';
        endTag = transport.route.toUpperCase();
      } else if (submitted) {
        const lossMap = {
          'integer-narrowing': '有效位减少',
          'float-narrowing': '浮点精度降低',
          'float-to-integer': '浮点转整数'
        };
        endText = `${MODE_LABELS[submitted.mode] || submitted.mode} · ${formatPcmShort(submitted.hardware || submitted.output)}`;
        endSub = lossMap[submitted.precisionLoss] || '';
        endState = submitted.precisionLoss === 'none' ? 'bitperfect' : 'warn';
        endTag = submitted.mode === 'wasapi-exclusive' ? 'EXCLUS' : submitted.mode === 'alsa-hw' ? 'ALSA' : 'SHARED';
      } else if (isPlayingLocal) {
        const outputName = extensions.features?.getAudioOutputLabel?.() || app.state.sources.local?.outputConnection?.output?.name || '默认输出';
        endText = `${MODE_LABELS[player.output?.mode] || '共享'} · ${outputName}`;
      }
      chain.append(renderSignalNode('端点', endText, endSub, endTag, endState));
      body.append(chain);

      const healthSection = renderOutputHealthSection(player.outputHealth);
      if (healthSection) body.append(healthSection);
      const evidenceSection = renderSignalEvidenceSection(player.signalEvidence, player.checkpointBudgetReason);
      if (evidenceSection) body.append(evidenceSection);
      body.append(renderBoundaryHealthSection(token));

      const actions = node('div', 'drawer-footer-actions');
      actions.append(
        button('音频设置', 'button', () => extensions.features?.showAudioSettings?.('audio'), 'output'),
        button('实验室', 'button', () => {
          close(false);
          app.setView?.('lab');
          if (track) extensions.hifiLab?.analyzeTrack?.(track);
        }, 'lab')
      );
      body.append(actions);
    }

    async function renderQueueTab(body, token) {
      const [queueRes, contextRes] = await Promise.all([
        invoke('queue:list', {}, {quiet: true}),
        invoke('player:context', {source: 'local'}, {quiet: true})
      ]);
      if (!open || activeTab !== 'queue' || token !== refreshToken) return;
      app.clearContent(body);

      // Section 1: Temporary Up-Next Queue
      const qHeader = node('div', 'drawer-section-title');
      const qItems = Array.isArray(queueRes?.items) ? queueRes.items : [];
      const renderedToken = typeof queueRes?.selectionToken === 'string' ? queueRes.selectionToken : '';
      qHeader.append(node('span', '', `插播 (${qItems.length})`));
      if (qItems.length) {
        qHeader.append(button('清空', 'text-button', async () => {
          const cleared = await invoke('queue:clear');
          if (cleared) void refreshQueue();
        }));
      }
      body.append(qHeader);

      if (!qItems.length) {
        body.append(node('p', 'dialog-note', '队列为空'));
      } else {
        qItems.forEach((item, index) => {
          const row = node('div', 'queue-item');
          const art = node('span', 'queue-cover');
          const stored = item.trackId ? app.getTrack(item.trackId) : null;
          app.cover(art, app.coverUrl(stored || item));
          const copy = node('span', 'list-copy');
          copy.append(node('strong', '', clean(item.title, '未知标题')), node('small', '', clean(item.artist, '未知艺术家')));
          const remove = button('', 'row-action', async () => {
            try {
              await invoke('queue:remove', {index: item.index ?? index, selectionToken: renderedToken});
            } finally {
              // Even a rejected removal may mean the rendered selection token is stale.
              void refreshQueue();
            }
          }, 'close');
          remove.setAttribute('aria-label', `从队列移除 ${clean(item.title, '未知标题')}`);
          row.append(art, copy, remove);
          body.append(row);
        });
      }

      // Section 2: Current Playing Context
      const ctxItems = contextRes?.status === 'ready' && Array.isArray(contextRes.items) ? contextRes.items : [];
      const cHeader = node('div', 'drawer-section-title');
      cHeader.append(node('span', '', `当前播放上下文 (${ctxItems.length})`));
      body.append(cHeader);

      if (!ctxItems.length) {
        body.append(node('p', 'dialog-note', '暂无正在进行的播放列表上下文。'));
        return;
      }

      const selectable = contextRes.capabilities?.select === true && typeof contextRes.selectionToken === 'string' &&
        contextRes.selectionToken.length > 0 && contextRes.generation === app.state.player.generation;

      const maxWindow = 120;
      let startIdx = 0;
      if (ctxItems.length > maxWindow && Number.isSafeInteger(contextRes.currentIndex)) {
        const pos = ctxItems.findIndex(item => item.index === contextRes.currentIndex);
        if (pos >= 0) startIdx = Math.max(0, Math.min(ctxItems.length - maxWindow, pos - Math.floor(maxWindow / 3)));
      }
      for (const item of ctxItems.slice(startIdx, startIdx + maxWindow)) {
        const isCurrent = item.index === contextRes.currentIndex;
        const canPlay = selectable && item.playable === true && Number.isSafeInteger(item.index);
        const row = node(canPlay ? 'button' : 'div', `context-row${isCurrent ? ' current' : ''}`);
        if (canPlay) {
          row.type = 'button';
          row.addEventListener('click', async () => {
            await app.playRequest(row, {source: 'local', selectionToken: contextRes.selectionToken, itemIndex: item.index, generation: contextRes.generation});
            if (open && activeTab === 'queue') void renderActiveTab();
          });
        }
        const art = node('span', 'track-cover context-cover');
        app.cover(art, item.coverUrl);
        const titleEl = node('span', 'context-title', clean(item.title, '未知标题'));
        titleEl.title = [clean(item.title, '未知标题'), item.artist].filter(Boolean).join(' · ');
        row.append(art, titleEl);
        if (isCurrent) {
          const st = node('span', 'context-status');
          st.append(app.state.player.state === 'playing' ? app.createEqualizerIcon() : icon('pause'));
          row.append(st);
        }
        body.append(row);
      }
    }

    function renderInspectorTab(body) {
      const track = inspectedTrack || currentTrack();
      if (!track) {
        body.append(node('p', 'dialog-note', '播放或右键任意曲目并选择「查看技术规格」，即可在此检视完整音频元数据。'));
        return;
      }
      const hero = node('div', 'inspector-hero');
      const art = node('div', 'inspector-cover');
      app.cover(art, app.coverUrl(track, 'large'), 'album');
      const meta = node('div', 'inspector-meta');
      meta.append(
        node('h3', '', clean(track.title, '未知标题')),
        node('p', '', [clean(track.artist, '未知艺术家'), clean(track.album, '')].filter(Boolean).join(' · '))
      );
      const badge = formatTrackBadge(track);
      if (badge.label) {
        const chip = node('span', `spec-chip${badge.kind ? ` is-${badge.kind}` : ''}`, badge.label);
        chip.style.marginTop = '6px';
        meta.append(chip);
      }
      hero.append(art, meta);
      body.append(hero);

      const dl = node('dl', 'detail-grid');
      const rows = [
        ['编码格式', track.codec ? String(track.codec).toUpperCase() : '未知'],
        ['采样率', formatRate(track.sampleRate) || '未知'],
        ['有效位深', track.bitsPerSample ? `${track.bitsPerSample}-bit` : '未知'],
        ['声道数', track.channels ? `${track.channels} 声道` : '未知'],
        ['时长', track.duration ? time(track.duration) : '未知'],
        ['碟号 / 曲序', [track.discNumber ? `Disc ${track.discNumber}` : '', track.trackNumber ? `#${track.trackNumber}` : ''].filter(Boolean).join(' · ') || '—'],
        ['发行年份', track.year ? String(track.year) : '—'],
        ['风格流派', clean(track.genre, '—')],
        ['专辑艺术家', clean(track.albumArtist, '—')],
        ['来源类型', track.source === 'cue' || track.subsong > 0 ? `CUE 分轨 (Subsong ${track.subsong ?? 0})` : '本地音频文件'],
        ['文件路径', track.path || '未知']
      ];
      const inspectorPre = summarizePreEmphasis(track);
      if (inspectorPre) {
        rows.push(
          ['预加重状态', inspectorPre.label],
          ['预加重来源', inspectorPre.sourcesText],
          ['预加重说明', inspectorPre.note]
        );
      }
      if (Number.isSafeInteger(track.pregapFrames) && track.pregapFrames > 0) {
        rows.push([
          'CUE 预间隙 (INDEX 00)',
          `${track.pregapFrames} 帧 (${(track.pregapFrames / 75).toFixed(2)} 秒) · CUE 声明值，未实测；当前播放从 INDEX 01 开始`
        ]);
      }
      if (track.replayGain && typeof track.replayGain === 'object') {
        const rg = track.replayGain;
        const rgParts = [];
        if (Number.isFinite(rg.trackGainDb)) rgParts.push(`单曲 ${rg.trackGainDb >= 0 ? '+' : ''}${rg.trackGainDb.toFixed(2)} dB`);
        if (Number.isFinite(rg.albumGainDb)) rgParts.push(`专辑 ${rg.albumGainDb >= 0 ? '+' : ''}${rg.albumGainDb.toFixed(2)} dB`);
        if (Number.isFinite(rg.trackPeak)) rgParts.push(`单曲峰值 ${rg.trackPeak.toFixed(4)}`);
        if (Number.isFinite(rg.albumPeak)) rgParts.push(`专辑峰值 ${rg.albumPeak.toFixed(4)}`);
        if (Number.isFinite(rg.r128TrackGainDb)) rgParts.push(`R128 单曲 ${rg.r128TrackGainDb >= 0 ? '+' : ''}${rg.r128TrackGainDb.toFixed(2)} dB`);
        if (Number.isFinite(rg.r128AlbumGainDb)) rgParts.push(`R128 专辑 ${rg.r128AlbumGainDb >= 0 ? '+' : ''}${rg.r128AlbumGainDb.toFixed(2)} dB`);
        if (rgParts.length) {
          const scopeNote = rg.scope === 'backing-file-album'
            ? '来自所属整轨文件专辑标签，非分轨实测，不参与 peakGuard'
            : '非本机实测，不参与 peakGuard';
          rows.push(['响度标签（只读参考）', `${rgParts.join(' · ')}（${scopeNote}）`]);
        }
      }
      for (const [label, value] of rows) {
        dl.append(node('dt', '', label), node('dd', '', value));
      }
      body.append(dl);

      const actions = node('div', 'drawer-footer-actions');
      if (track.id && track.valid !== false) {
        actions.append(
          button('在文件夹中显示', 'button', () => invoke('library:reveal', {id: track.id}), 'folder'),
          button('发送到音频实验室', 'button primary', () => {
            close(false);
            app.setView?.('lab');
            extensions.hifiLab?.analyzeTrack?.(track);
          }, 'lab')
        );
      }
      body.append(actions);
    }

    async function renderActiveTab() {
      const body = bodyEl();
      if (!open || !body) return;
      const token = ++refreshToken;
      app.clearContent(body);
      if (activeTab === 'signal') {
        lastSignalRenderKey = computeSignalRenderKey(app.state.player, currentTrack());
        renderSignalTab(body, token);
      } else if (activeTab === 'inspector') {
        renderInspectorTab(body);
      }
      else await renderQueueTab(body, token);
    }

    function refreshQueue() {
      if (!open || activeTab !== 'queue') return;
      return renderActiveTab();
    }

    function syncFooterSignalPill() {
      const pill = $('signalPathPill');
      const label = $('signalPathLabel');
      const lyricBtn = $('footerLyric');
      const lyricText = $('footerLyricText');
      const volDot = $('volumeBitPerfectDot');
      const player = app.state.player;
      const track = currentTrack();
      const summary = classifySignalPath(player, track);
      const isIdle = summary.quality === 'idle';
      if (pill && label) {
        pill.dataset.quality = summary.quality;
        pill.hidden = isIdle;
        label.textContent = summary.pill || '';
        if (pill.hasAttribute('title')) pill.removeAttribute('title');
        pill.dataset.tooltip = summary.pill || summary.headline || '';
      }
      if (lyricBtn) {
        const showLyric = !isIdle && Boolean(liveLyricText);
        lyricBtn.hidden = !showLyric;
        if (lyricText) lyricText.textContent = showLyric ? liveLyricText : '';
        else lyricBtn.textContent = showLyric ? liveLyricText : '';
        lyricBtn.setAttribute('aria-label', showLyric ? `打开歌词：${liveLyricText}` : '打开歌词');
      }
      if (volDot) volDot.hidden = !summary.bitPerfectVolume;
    }

    function setLiveLyric(text) {
      const next = String(text || '').replace(/\s+/g, ' ').trim();
      if (next === liveLyricText) return;
      liveLyricText = next;
      syncFooterSignalPill();
      const lyricText = $('footerLyricText');
      if (next && lyricText?.classList) {
        lyricText.classList.remove('is-swapping');
        void lyricText.offsetWidth;
        lyricText.classList.add('is-swapping');
      }
    }

    let lastQueueTrackKey = '';
    let lastInspectorTrackId = '';
    let lastSignalRenderKey = '';

    function computeSignalRenderKey(player, track) {
      if (!player || typeof player !== 'object') return 'none';
      const summary = classifySignalPath(player, track);
      return JSON.stringify([
        player.currentTrackId || player.currentTrack?.id || '',
        player.playbackOccurrence || '',
        player.state || '',
        player.source || '',
        player.available !== false,
        player.stale === true,
        player.controlUncertain === true,
        player.volume ?? '',
        player.muted === true,
        player.hardwareVolume === true,
        summary.quality,
        summary.pill,
        summary.headline,
        player.output || null,
        player.signalPath || null,
        player.submittedSignalPath || null,
        player.pcmProcessing || null,
        player.pcmPolicy || null,
        player.dsdTransport || null,
        player.outputHealth || null,
        player.signalVerdict || null,
        player.signalEvidence || null,
        player.checkpointBudgetReason || null,
        player.peakGuard || null,
        player.peqActive || null,
        player.deemphasisApplied === true,
        player.volumeLimit ?? null,
        player.outputRevision ?? null,
        player.abLoop || null,
        player.endLatch || null
      ]);
    }

    function playerChanged() {
      syncFooterSignalPill();
      const player = app.state.player;
      const track = currentTrack();
      const trackId = player?.currentTrackId || player?.currentTrack?.id || '';
      const queueTrackKey = `${trackId}:${player?.playbackOccurrence || ''}:${player?.state || ''}`;
      if (open && activeTab === 'queue' && queueTrackKey !== lastQueueTrackKey) {
        lastQueueTrackKey = queueTrackKey;
        void renderActiveTab();
      } else if (open && activeTab === 'signal') {
        const nextSignalKey = computeSignalRenderKey(player, track);
        if (nextSignalKey !== lastSignalRenderKey) {
          lastSignalRenderKey = nextSignalKey;
          const body = bodyEl();
          if (body) {
            const prevScroll = body.scrollTop;
            const activeEl = document.activeElement;
            const focusInside = Boolean(activeEl && body.contains?.(activeEl));
            const focusId = focusInside ? (activeEl.id || '') : '';
            const focusLabel = focusInside ? (activeEl.getAttribute?.('aria-label') || activeEl.textContent || '') : '';
            const token = ++refreshToken;
            app.clearContent(body);
            renderSignalTab(body, token);
            body.scrollTop = prevScroll;
            if (focusInside) {
              const escapedId = focusId ? (typeof CSS?.escape === 'function' ? CSS.escape(focusId) : focusId.replace(/([^\w-])/g, '\\$1')) : '';
              const target = (escapedId && body.querySelector?.(`#${escapedId}`))
                || [...(body.querySelectorAll?.('button, [tabindex]') || [])].find(el => (el.getAttribute?.('aria-label') || el.textContent || '') === focusLabel);
              target?.focus?.({preventScroll: true});
            }
          }
        }
      } else if (open && activeTab === 'inspector' && !inspectedTrack) {
        if (trackId !== lastInspectorTrackId) {
          lastInspectorTrackId = trackId;
          const body = bodyEl();
          if (body) {
            const prevScroll = body.scrollTop;
            app.clearContent(body);
            renderInspectorTab(body);
            body.scrollTop = prevScroll;
          }
        }
      }
    }

    // Bind Drawer DOM Controls
    $('drawerClose')?.addEventListener('click', () => close(true), opts);
    for (const tabId of ['queue', 'signal', 'inspector']) {
      $(`drawerTab${tabId[0].toUpperCase()}${tabId.slice(1)}`)?.addEventListener('click', () => {
        if (tabId === 'inspector') inspectedTrack = null;
        openDrawer(tabId);
      }, opts);
    }
    $('signalPathPill')?.addEventListener('click', () => toggleDrawer('signal', {trigger: $('signalPathPill')}), opts);
    $('immersiveSpecs')?.addEventListener('click', () => toggleDrawer('signal', {trigger: $('immersiveSpecs')}), opts);

    function handleEscape() {
      if (!open) return false;
      close(true);
      return true;
    }

    function dispose() {
      close(false);
      lifecycle?.abort();
    }

    return Object.freeze({
      open: openDrawer,
      close,
      toggle: toggleDrawer,
      isOpen: () => open,
      activeTab: () => activeTab,
      inspectTrack: (track, trigger) => openDrawer('inspector', {track, trigger}),
      refreshQueue,
      playerChanged,
      syncFooterSignalPill,
      setLiveLyric,
      handleEscape,
      classifySignalPath,
      formatTrackBadge,
      hasPreEmphasisInfo,
      formatPreEmphasisSources,
      summarizePreEmphasis,
      summarizeAlbumPreEmphasis,
      hasActivePcmFilter,
      formatDeemphasisIgnoredReason,
      formatPeakGuardSummary,
      dispose
    });
  }

  if (typeof module === 'object' && module.exports) {
    const {formatTrackBadge} = require('./track-format');
    module.exports = {classifySignalPath, resolveLoudnessSource, formatAbLoopSummary, formatTrackBadge, formatRate, formatPcmShort, hasPreEmphasisInfo, formatPreEmphasisSources, summarizePreEmphasis, summarizeAlbumPreEmphasis, hasActivePcmFilter, formatDeemphasisIgnoredReason, formatPeakGuardSummary};
  }
  if (typeof window !== 'undefined') {
    (window.StillModules ||= []).push({name: 'drawer', create: createDrawer});
  }
})();
