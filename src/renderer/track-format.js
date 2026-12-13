'use strict';

(() => {
  const dsdBaseRate = 44100;
  const dsd64Rate = dsdBaseRate * 64;

  function classifyTrackFormat(track, codec) {
    const rate = Number(track?.sampleRate) || 0;
    const bits = Number(track?.bitsPerSample) || 0;
    const dsd = /DSD|DSF|DFF/.test(codec) || rate >= dsd64Rate;
    const hires = !dsd && (bits > 16 || rate > 48000);
    const cue = track?.source === 'cue' || /\.cue$/i.test(String(track?.path || '')) ||
      (Number.isInteger(track?.subsong) && track.subsong > 0);
    return {rate, bits, dsd, hires, cue};
  }

  function matchesFacet(track, facet) {
    if (facet === 'all') return true;
    const codec = String(track?.codec || '').toUpperCase();
    const {rate, bits, dsd, hires, cue} = classifyTrackFormat(track, codec);
    if (facet === 'dsd') return dsd;
    if (facet === 'hires') return hires;
    if (facet === 'cue') return cue;
    if (facet === 'lossless') return dsd || /FLAC|WAV|ALAC|APE|WV|AIFF|PCM/.test(codec) || (bits >= 16 && rate >= 44100);
    return true;
  }

  function formatTrackBadge(track, {compact = false} = {}) {
    if (!track) return {label: '', kind: ''};
    const codec = typeof track.codec === 'string' ? track.codec.trim().toUpperCase() : '';
    const {rate, bits, dsd, hires, cue} = classifyTrackFormat(track, codec);
    if (dsd) {
      const multiple = rate >= dsd64Rate ? Math.round(rate / dsdBaseRate) : 64;
      return {label: `DSD${multiple}`, kind: 'dsd'};
    }
    const rateShort = rate > 0 ? `${rate % 1000 === 0 ? Math.round(rate / 1000) : (rate / 1000).toFixed(1)}k` : '';
    const pcm = [bits > 0 ? `${bits}b` : '', rateShort].filter(Boolean).join('/');
    if (compact) {
      if (!codec && !rate && !bits) return {label: '', kind: ''};
      const kind = hires ? 'hires' : (track.source === 'cue' || track.subsong > 0) ? 'cue' : 'std';
      return {label: [codec, pcm].filter(Boolean).join(' '), kind};
    }
    if (hires) return {label: [codec || 'PCM', pcm].filter(Boolean).join(' '), kind: 'hires'};
    if (cue) return {label: ['CUE', pcm || codec].filter(Boolean).join(' '), kind: 'cue'};
    const label = [codec, pcm].filter(Boolean).join(' ');
    return {label, kind: label ? 'std' : ''};
  }

  const api = {matchesFacet, formatTrackBadge};
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') (window.StillModules ||= []).push({name: 'trackFormat', create: () => api});
})();
