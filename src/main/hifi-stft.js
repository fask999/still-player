'use strict';

const N = 2048, HOP = 512, BANDS = 256, MAX_ROWS = 512, LIMIT = 8 * 1024 * 1024;

function createStft({rate, channels, frames, budget = LIMIT}) {
  const fail = () => {throw Object.assign(new Error('STFT resource limit'), {code: 'ERR_HIFI_LIMIT'});};
  if (!Number.isSafeInteger(rate) || rate < 1 || !Number.isSafeInteger(channels) || channels < 1 || channels > 8 ||
      (frames != null && (!Number.isSafeInteger(frames) || frames < 1)) || !Number.isFinite(budget)) fail();
  const windows = frames == null ? null : Math.max(1, 1 + Math.floor((frames - N) / HOP));
  const capacity = Math.min(MAX_ROWS, windows ?? MAX_ROWS);
  // Include the outgoing matrix, structured clone and renderer transfer, plus
  // conservative space for both copies of the public boundary pairs.
  const memoryBytesUsed = 3 * capacity * BANDS * 4 + (channels * N + 4 * N + N / 2 + 1) * 8 +
    N * 2 + (capacity + BANDS) * 256;
  if (memoryBytesUsed > Math.min(LIMIT, budget)) fail();
  const values = new Float32Array(capacity * BANDS);
  const ring = new Float64Array(channels * N), hann = new Float64Array(N), reverse = new Uint16Array(N);
  const re = new Float64Array(N), im = new Float64Array(N), powers = new Float64Array(N / 2 + 1);
  const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2);
  for (let i = 0; i < N; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * N / 2);
    if (i < N / 2) {cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = -Math.sin(2 * Math.PI * i / N);}
  }
  let count = 0, seen = 0, stride = 1, rows = 0, finished = false;
  function accumulate(start) {
    let bucket = windows ? Math.floor(seen * capacity / windows) : Math.floor(seen / stride);
    if (bucket === capacity) {
      if (windows) fail();
      for (let i = 0; i < capacity / 2; i++) for (let j = 0; j < BANDS; j++) {
        const pos = 2 * i * BANDS + j;
        values[i * BANDS + j] = Math.max(values[pos], values[pos + BANDS]);
      }
      values.fill(0, values.length / 2);
      stride *= 2; bucket /= 2;
    }
    rows = bucket + 1; seen++; powers.fill(0);
    for (let c = 0; c < channels; c++) {
      im.fill(0);
      for (let i = 0; i < N; i++) re[reverse[i]] = ring[c * N + (start + i) % N] * hann[i];
      for (let width = 2; width <= N; width *= 2) {
        const half = width / 2;
        for (let base = 0; base < N; base += width) for (let j = 0; j < half; j++) {
          const l = base + j, r = l + half, k = j * N / width;
          const x = cos[k] * re[r] - sin[k] * im[r], y = cos[k] * im[r] + sin[k] * re[r];
          re[r] = re[l] - x; im[r] = im[l] - y; re[l] += x; im[l] += y;
        }
      }
      for (let i = 0; i < powers.length; i++) powers[i] += re[i] ** 2 + im[i] ** 2;
    }
    for (let i = 0; i < powers.length; i++) {
      const scale = (i === 0 || i === N / 2 ? 2 : 4) / N;
      const index = bucket * BANDS + Math.min(BANDS - 1, i >> 2);
      values[index] = Math.max(values[index], powers[i] * scale * scale / channels);
    }
  }
  return {push(frame) {
    if (finished || count >= (frames ?? Infinity) || frame.length !== channels) fail();
    for (let i = 0; i < channels; i++) ring[i * N + count % N] = frame[i];
    count++;
    if (count >= N && (count - N) % HOP === 0) accumulate(count % N);
  }, finish() {
    if (finished || !count || (frames != null && frames !== count)) fail();
    finished = true;
    if (!seen) accumulate(0);
    const data = values.subarray(0, rows * BANDS);
    for (let i = 0; i < data.length; i++) data[i] = Math.max(-120, Math.min(0, 10 * Math.log10(data[i])));
    const time = i => i === rows ? count / rate : (windows ? Math.ceil(i * windows / capacity) : i * stride) * HOP / rate;
    const step = rate / (2 * BANDS);
    return {windowFrames: N, hopFrames: HOP, nyquistHz: rate / 2, freqBands: BANDS, timeBuckets: rows,
      freqScale: 'linear', unit: 'dBFS', scaleRangeDb: [-120, 0], aggregationRule: 'channel-mean-power-max-per-bucket',
      freqBoundsHz: Array.from({length: BANDS}, (_, i) => [i * step, (i + 1) * step]),
      timeBoundsSec: Array.from({length: rows}, (_, i) => [time(i), time(i + 1)]), memoryBytesUsed, values: data};
  }};
}

function memorySnapshot(stft) {
  const {rss, arrayBuffers} = process.memoryUsage();
  return {rss, arrayBuffers, frameQueue: stft ? N : 0, memoryBytesUsed: stft?.memoryBytesUsed ?? 0};
}
module.exports = {createStft, memorySnapshot};
