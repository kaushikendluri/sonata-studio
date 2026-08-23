/**
 * Pure DSP primitives. No Web Audio, no DOM — safe to run in a Worker.
 * Everything here computes real numbers from real samples.
 */

/* ─────────────────────────────────── FFT ────────────────────────────────── */

/** In-place iterative radix-2 Cooley-Tukey FFT. `re`/`im` length must be a power of two. */
export function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  if (n <= 1) return;
  if ((n & (n - 1)) !== 0) throw new Error("fft: length must be a power of two");

  // bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + half] * curRe - im[i + k + half] * curIm;
        const vIm = re[i + k + half] * curIm + im[i + k + half] * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

/** Magnitude spectrum of a real signal frame (returns n/2+1 bins). Applies a Hann window. */
export function magnitudeSpectrum(frame: Float32Array): Float32Array {
  const n = frame.length;
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    re[i] = frame[i] * w;
  }
  fft(re, im);
  const out = new Float32Array(n / 2 + 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.hypot(re[i], im[i]) / (n / 2);
  }
  return out;
}

export function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/* ────────────────────────────────── Levels ──────────────────────────────── */

export const MIN_DB = -100;

export function toDb(linear: number): number {
  return linear > 0 ? Math.max(MIN_DB, 20 * Math.log10(linear)) : MIN_DB;
}

export function fromDb(db: number): number {
  return Math.pow(10, db / 20);
}

export function rms(data: Float32Array, from = 0, to = data.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += data[i] * data[i];
  const n = Math.max(1, to - from);
  return Math.sqrt(sum / n);
}

export function peak(data: Float32Array): number {
  let p = 0;
  for (let i = 0; i < data.length; i++) {
    const a = Math.abs(data[i]);
    if (a > p) p = a;
  }
  return p;
}

/* ──────────────────────────────── Biquads ───────────────────────────────── */

export interface BiquadCoefs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/** Transposed direct-form II, processes in place. */
export function applyBiquad(data: Float32Array, c: BiquadCoefs): Float32Array {
  let z1 = 0;
  let z2 = 0;
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const x = data[i];
    const y = c.b0 * x + z1;
    z1 = c.b1 * x - c.a1 * y + z2;
    z2 = c.b2 * x - c.a2 * y;
    out[i] = y;
  }
  return out;
}

/**
 * BS.1770 "stage 1" high-shelf pre-filter (head/torso model).
 * Coefficients derived analytically so they stay correct at any sample rate,
 * rather than hardcoding the 48 kHz table from the spec.
 */
export function kWeightingShelf(sampleRate: number): BiquadCoefs {
  const f0 = 1681.974450955533;
  const G = 3.999843853973347; // dB
  const Q = 0.7071752369554196;

  const K = Math.tan((Math.PI * f0) / sampleRate);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q + K * K;
  return {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}

/** BS.1770 "stage 2" RLB high-pass. */
export function kWeightingHighpass(sampleRate: number): BiquadCoefs {
  const f0 = 38.13547087602444;
  const Q = 0.5003270373238773;
  const K = Math.tan((Math.PI * f0) / sampleRate);
  const a0 = 1 + K / Q + K * K;
  return {
    b0: 1,
    b1: -2,
    b2: 1,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}

/* ─────────────────────────────── Loudness ───────────────────────────────── */

export interface LoudnessResult {
  integrated: number | null;
  shortTermMax: number | null;
  /** 95th - 10th percentile of short-term loudness over gated blocks */
  rangeLu: number | null;
  /** short-term loudness values (3 s window, 100 ms hop) */
  shortTerm: number[];
}

const CHANNEL_WEIGHTS = [1, 1, 1, 1.41, 1.41]; // L,R,C,Ls,Rs

/**
 * ITU-R BS.1770-4 gated loudness.
 * `channels` are the full-length per-channel sample arrays.
 */
export function measureLoudness(channels: Float32Array[], sampleRate: number): LoudnessResult {
  if (channels.length === 0 || channels[0].length === 0) {
    return { integrated: null, shortTermMax: null, rangeLu: null, shortTerm: [] };
  }

  const shelf = kWeightingShelf(sampleRate);
  const hp = kWeightingHighpass(sampleRate);
  const weighted = channels.map((ch) => applyBiquad(applyBiquad(ch, shelf), hp));

  const blockSize = Math.round(0.4 * sampleRate); // 400 ms
  const hop = Math.round(0.1 * sampleRate); // 75 % overlap
  const len = weighted[0].length;
  if (len < blockSize) {
    return { integrated: null, shortTermMax: null, rangeLu: null, shortTerm: [] };
  }

  // mean-square per channel per block
  const blockPowers: number[] = [];
  for (let start = 0; start + blockSize <= len; start += hop) {
    let z = 0;
    for (let c = 0; c < weighted.length; c++) {
      const g = CHANNEL_WEIGHTS[c] ?? 1;
      let sum = 0;
      const d = weighted[c];
      for (let i = start; i < start + blockSize; i++) sum += d[i] * d[i];
      z += g * (sum / blockSize);
    }
    blockPowers.push(z);
  }

  const loudnessOf = (z: number) => (z > 0 ? -0.691 + 10 * Math.log10(z) : -Infinity);

  // absolute gate at -70 LUFS
  const absGated = blockPowers.filter((z) => loudnessOf(z) > -70);
  if (absGated.length === 0) {
    return { integrated: null, shortTermMax: null, rangeLu: null, shortTerm: [] };
  }
  const meanAbs = absGated.reduce((a, b) => a + b, 0) / absGated.length;
  const relThreshold = loudnessOf(meanAbs) - 10;

  const relGated = blockPowers.filter(
    (z) => loudnessOf(z) > -70 && loudnessOf(z) > relThreshold,
  );
  const pool = relGated.length > 0 ? relGated : absGated;
  const meanRel = pool.reduce((a, b) => a + b, 0) / pool.length;
  const integrated = loudnessOf(meanRel);

  // short-term: 3 s window, 100 ms hop
  const stSize = Math.round(3 * sampleRate);
  const shortTerm: number[] = [];
  if (len >= stSize) {
    for (let start = 0; start + stSize <= len; start += hop) {
      let z = 0;
      for (let c = 0; c < weighted.length; c++) {
        const g = CHANNEL_WEIGHTS[c] ?? 1;
        let sum = 0;
        const d = weighted[c];
        for (let i = start; i < start + stSize; i++) sum += d[i] * d[i];
        z += g * (sum / stSize);
      }
      const l = loudnessOf(z);
      if (Number.isFinite(l)) shortTerm.push(l);
    }
  }

  let rangeLu: number | null = null;
  if (shortTerm.length >= 10) {
    const gatedSt = shortTerm.filter((v) => v > -70);
    if (gatedSt.length >= 10) {
      const sorted = [...gatedSt].sort((a, b) => a - b);
      const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
      rangeLu = pick(0.95) - pick(0.1);
    }
  }

  return {
    integrated: Number.isFinite(integrated) ? integrated : null,
    shortTermMax: shortTerm.length ? Math.max(...shortTerm) : null,
    rangeLu,
    shortTerm,
  };
}

/* ─────────────────────────────── True peak ──────────────────────────────── */

/**
 * 4x oversampled true peak (dBTP).
 * Upsamples by zero-stuffing then applies a 48-tap windowed-sinc lowpass at Fs/2.
 */
export function measureTruePeak(channels: Float32Array[]): number {
  const OS = 4;
  const TAPS = 48;
  // build the interpolation filter once
  const h = new Float32Array(TAPS * OS);
  const center = (TAPS * OS - 1) / 2;
  for (let i = 0; i < h.length; i++) {
    const x = (i - center) / OS;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (h.length - 1)); // Hamming
    h[i] = sinc * w;
  }
  // polyphase decomposition: phase p uses taps p, p+OS, p+2*OS...
  const phases: Float32Array[] = [];
  for (let p = 0; p < OS; p++) {
    const ph = new Float32Array(TAPS);
    for (let k = 0; k < TAPS; k++) ph[k] = h[k * OS + p] ?? 0;
    phases.push(ph);
  }

  let maxPeak = 0;
  for (const ch of channels) {
    for (let n = 0; n < ch.length; n++) {
      for (let p = 0; p < OS; p++) {
        let acc = 0;
        const ph = phases[p];
        for (let k = 0; k < TAPS; k++) {
          const idx = n - k + (TAPS >> 1);
          if (idx >= 0 && idx < ch.length) acc += ch[idx] * ph[k];
        }
        const a = Math.abs(acc);
        if (a > maxPeak) maxPeak = a;
      }
    }
  }
  return toDb(maxPeak);
}

/* ──────────────────────── Onset envelope & tempo ────────────────────────── */

/**
 * Spectral-flux onset envelope. Returns the envelope plus its frame rate.
 */
export function onsetEnvelope(
  mono: Float32Array,
  sampleRate: number,
  fftSize = 1024,
  hop = 256,
): { env: Float32Array; rate: number } {
  const frames = Math.max(0, Math.floor((mono.length - fftSize) / hop));
  if (frames < 4) return { env: new Float32Array(0), rate: sampleRate / hop };

  const env = new Float32Array(frames);
  let prev: Float32Array | null = null;
  const frame = new Float32Array(fftSize);

  for (let f = 0; f < frames; f++) {
    frame.set(mono.subarray(f * hop, f * hop + fftSize));
    const mag = magnitudeSpectrum(frame);
    if (prev) {
      let flux = 0;
      for (let i = 0; i < mag.length; i++) {
        const d = mag[i] - prev[i];
        if (d > 0) flux += d;
      }
      env[f] = flux;
    }
    prev = mag;
  }

  // subtract a local mean (adaptive threshold) and half-wave rectify
  const w = Math.round((sampleRate / hop) * 0.25);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    let count = 0;
    for (let j = Math.max(0, i - w); j < Math.min(frames, i + w); j++) {
      sum += env[j];
      count++;
    }
    out[i] = Math.max(0, env[i] - sum / Math.max(1, count));
  }
  return { env: out, rate: sampleRate / hop };
}

export interface TempoResult {
  bpm: number;
  confidence: number;
  offset: number;
}

/**
 * Tempo via autocorrelation of the onset envelope, restricted to 60-190 BPM,
 * then refined by picking the strongest metrically-related candidate.
 * Confidence is the normalized prominence of the winning lag — genuinely low
 * for unpitched/ambient material, which the UI surfaces as "not confident".
 */
export function estimateTempo(env: Float32Array, rate: number): TempoResult | null {
  if (env.length < rate * 2) return null; // need >= ~2 s

  const minBpm = 60;
  const maxBpm = 190;
  const minLag = Math.floor((60 / maxBpm) * rate);
  const maxLag = Math.ceil((60 / minBpm) * rate);
  if (maxLag >= env.length) return null;

  // mean-remove
  let mean = 0;
  for (let i = 0; i < env.length; i++) mean += env[i];
  mean /= env.length;
  const x = new Float32Array(env.length);
  for (let i = 0; i < env.length; i++) x[i] = env[i] - mean;

  let energy = 0;
  for (let i = 0; i < x.length; i++) energy += x[i] * x[i];
  if (energy <= 0) return null;

  const corr = new Float32Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < x.length; i++) sum += x[i] * x[i + lag];
    // normalize by overlap length so long lags aren't penalized
    corr[lag] = sum / (x.length - lag);
  }

  // enhance by summing harmonics (lag, 2*lag) — pulls the answer to the true beat
  const scored = new Float32Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = corr[lag];
    const l2 = lag * 2;
    if (l2 <= maxLag) s += 0.5 * corr[l2];
    const lh = Math.round(lag / 2);
    if (lh >= minLag) s += 0.25 * corr[lh];
    scored[lag] = s;
  }

  let bestLag = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) if (scored[lag] > scored[bestLag]) bestLag = lag;

  const values = Array.from(scored.subarray(minLag, maxLag + 1));
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const std = Math.sqrt(
    values.reduce((a, b) => a + (b - avg) * (b - avg), 0) / values.length,
  );
  const bestVal = scored[bestLag];
  // z-score of the peak, squashed to 0..1
  const z = std > 0 ? (bestVal - avg) / std : 0;
  const peakScore = Math.max(0, Math.min(1, (z - 1) / 5));

  /*
   * The z-score alone is relative: autocorrelating the near-zero envelope of a
   * sustained tone still produces a statistically sharp peak, which would report
   * high confidence for material that has no beat at all. So gate it on whether the
   * envelope contains real onsets: measure how concentrated its energy is. A click
   * train packs most of its flux into a few frames; a steady tone spreads a tiny
   * residual evenly across all of them.
   */
  const sortedEnv = Array.from(env).sort((a, b) => b - a);
  const topCount = Math.max(1, Math.ceil(sortedEnv.length * 0.05));
  let topSum = 0;
  for (let i = 0; i < topCount; i++) topSum += sortedEnv[i];
  let totalSum = 0;
  for (let i = 0; i < sortedEnv.length; i++) totalSum += sortedEnv[i];
  const impulsiveness = totalSum > 0 ? topSum / totalSum : 0;
  // ~0.05 = flat/no onsets, ~0.35+ = clearly percussive
  const onsetFactor = Math.max(0, Math.min(1, (impulsiveness - 0.1) / 0.2));

  const confidence = peakScore * onsetFactor;

  // parabolic interpolation around the peak for sub-frame lag accuracy
  const yPrev = scored[bestLag - 1] ?? bestVal;
  const yNext = scored[bestLag + 1] ?? bestVal;
  const denom = yPrev - 2 * bestVal + yNext;
  const shift = denom !== 0 ? (0.5 * (yPrev - yNext)) / denom : 0;
  const lag = bestLag + Math.max(-1, Math.min(1, shift));

  let bpm = (60 * rate) / lag;
  while (bpm < 70) bpm *= 2;
  while (bpm > 180) bpm /= 2;

  // first strong onset ≈ grid offset
  let peakIdx = 0;
  let peakVal = 0;
  const scanTo = Math.min(env.length, Math.floor(rate * 4));
  for (let i = 0; i < scanTo; i++) {
    if (env[i] > peakVal) {
      peakVal = env[i];
      peakIdx = i;
    }
  }

  return {
    bpm: Math.round(bpm * 10) / 10,
    confidence,
    offset: peakIdx / rate,
  };
}

/* ────────────────────────────── Chroma & key ────────────────────────────── */

/** Averaged 12-bin chroma over the signal, using a log-magnitude spectrum. */
export function computeChroma(
  mono: Float32Array,
  sampleRate: number,
  fftSize = 4096,
): Float32Array {
  const chroma = new Float32Array(12);
  const hop = fftSize;
  const frames = Math.floor((mono.length - fftSize) / hop);
  if (frames < 1) return chroma;

  const frame = new Float32Array(fftSize);
  // Precompute bin -> pitch class, ignoring bins outside 55 Hz .. 2 kHz
  const binPc = new Int8Array(fftSize / 2 + 1).fill(-1);
  for (let b = 1; b <= fftSize / 2; b++) {
    const hz = (b * sampleRate) / fftSize;
    if (hz < 55 || hz > 2000) continue;
    const midi = 69 + 12 * Math.log2(hz / 440);
    binPc[b] = ((Math.round(midi) % 12) + 12) % 12;
  }

  for (let f = 0; f < frames; f++) {
    frame.set(mono.subarray(f * hop, f * hop + fftSize));
    const mag = magnitudeSpectrum(frame);
    for (let b = 1; b < mag.length; b++) {
      const pc = binPc[b];
      if (pc < 0) continue;
      chroma[pc] += mag[b];
    }
  }

  const total = chroma.reduce((a, b) => a + b, 0);
  if (total > 0) for (let i = 0; i < 12; i++) chroma[i] /= total;
  return chroma;
}

// Krumhansl-Kessler tonal hierarchy profiles
const MAJOR_PROFILE = [
  6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const MINOR_PROFILE = [
  6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  const den = Math.sqrt(da * db);
  return den === 0 ? 0 : num / den;
}

export interface KeyResult {
  tonic: number;
  mode: "major" | "minor";
  confidence: number;
  chroma: number[];
}

export function estimateKey(chroma: Float32Array): KeyResult | null {
  const total = Array.from(chroma).reduce((a, b) => a + b, 0);
  if (total <= 0) return null;

  const candidates: { tonic: number; mode: "major" | "minor"; score: number }[] = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    const rotated: number[] = [];
    for (let i = 0; i < 12; i++) rotated.push(chroma[(i + tonic) % 12]);
    candidates.push({ tonic, mode: "major", score: pearson(rotated, MAJOR_PROFILE) });
    candidates.push({ tonic, mode: "minor", score: pearson(rotated, MINOR_PROFILE) });
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  const runnerUp = candidates.find((c) => c.tonic !== best.tonic || c.mode !== best.mode)!;
  if (best.score <= 0) return null;

  /*
   * Confidence combines two things, because either alone is misleading:
   *
   *   profile fit + margin — how well the chroma matches this key rather than the
   *                          next best one
   *   tonalness           — whether the chroma is peaked at all. White noise and
   *                          percussion produce a near-uniform chroma that can still
   *                          correlate moderately with some key by chance; without
   *                          this term the detector confidently names a key for
   *                          material that has none.
   */
  const margin = best.score - runnerUp.score;
  const fit = Math.max(0, Math.min(1, best.score * 0.6 + margin * 2));

  let entropy = 0;
  for (let i = 0; i < 12; i++) {
    const p = chroma[i] / total;
    if (p > 0) entropy -= p * Math.log(p);
  }
  // 0 for a perfectly flat chroma, → 1 for a chroma concentrated on few classes
  const tonalness = 1 - entropy / Math.log(12);
  const tonalFactor = Math.max(0, Math.min(1, tonalness / 0.12));

  const confidence = fit * tonalFactor;

  return {
    tonic: best.tonic,
    mode: best.mode,
    confidence,
    chroma: Array.from(chroma),
  };
}

/* ───────────────────────────── Spectrum bands ───────────────────────────── */

/** 1/3-octave-ish band centers from 31.5 Hz to 16 kHz. */
export const BAND_CENTERS = [
  31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600,
  2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000,
];

/** Average magnitude (dB) per band, computed from Welch-averaged periodograms. */
export function bandSpectrum(
  mono: Float32Array,
  sampleRate: number,
  fftSize = 4096,
): { centerHz: number; db: number }[] {
  const acc = new Float64Array(fftSize / 2 + 1);
  const hop = fftSize;
  const frames = Math.floor((mono.length - fftSize) / hop);
  if (frames < 1) return BAND_CENTERS.map((c) => ({ centerHz: c, db: MIN_DB }));

  const frame = new Float32Array(fftSize);
  // sample at most 200 frames spread across the file — keeps long files fast
  const stride = Math.max(1, Math.floor(frames / 200));
  let used = 0;
  for (let f = 0; f < frames; f += stride) {
    frame.set(mono.subarray(f * hop, f * hop + fftSize));
    const mag = magnitudeSpectrum(frame);
    for (let i = 0; i < acc.length; i++) acc[i] += mag[i] * mag[i];
    used++;
  }
  for (let i = 0; i < acc.length; i++) acc[i] /= Math.max(1, used);

  const ratio = Math.pow(2, 1 / 6); // half a third-octave either side
  return BAND_CENTERS.map((center) => {
    const lo = center / ratio;
    const hi = center * ratio;
    const binLo = Math.max(1, Math.floor((lo * fftSize) / sampleRate));
    const binHi = Math.min(acc.length - 1, Math.ceil((hi * fftSize) / sampleRate));
    if (binHi < binLo) return { centerHz: center, db: MIN_DB };
    let power = 0;
    for (let b = binLo; b <= binHi; b++) power += acc[b];
    return { centerHz: center, db: toDb(Math.sqrt(power / (binHi - binLo + 1))) };
  });
}

/* ──────────────────────────── Misc measurements ─────────────────────────── */

export function stereoCorrelation(left: Float32Array, right: Float32Array): number {
  const n = Math.min(left.length, right.length);
  if (n === 0) return 0;
  let sl = 0;
  let sr = 0;
  let slr = 0;
  for (let i = 0; i < n; i++) {
    sl += left[i] * left[i];
    sr += right[i] * right[i];
    slr += left[i] * right[i];
  }
  const den = Math.sqrt(sl * sr);
  return den === 0 ? 0 : slr / den;
}

export function clippedRatio(channels: Float32Array[], threshold = 0.999): number {
  let clipped = 0;
  let total = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      if (Math.abs(ch[i]) >= threshold) clipped++;
    }
    total += ch.length;
  }
  return total === 0 ? 0 : clipped / total;
}

/** Short-term RMS envelope in dBFS at the requested frame rate. */
export function energyCurve(
  mono: Float32Array,
  sampleRate: number,
  hz = 20,
): { curve: number[]; hz: number } {
  const win = Math.max(1, Math.round(sampleRate / hz));
  const curve: number[] = [];
  for (let i = 0; i + win <= mono.length; i += win) {
    curve.push(toDb(rms(mono, i, i + win)));
  }
  return { curve, hz };
}

export function silenceRatio(mono: Float32Array, sampleRate: number, thresholdDb = -60): number {
  const win = Math.max(1, Math.round(sampleRate * 0.05));
  let silent = 0;
  let total = 0;
  for (let i = 0; i + win <= mono.length; i += win) {
    if (toDb(rms(mono, i, i + win)) < thresholdDb) silent++;
    total++;
  }
  return total === 0 ? 0 : silent / total;
}

export function toMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const ch of channels) s += ch[i];
    out[i] = s / channels.length;
  }
  return out;
}

/** Naive box-average downsample; good enough for analysis-rate signals. */
export function downsample(data: Float32Array, factor: number): Float32Array {
  if (factor <= 1) return data;
  const outLen = Math.floor(data.length / factor);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    let sum = 0;
    for (let j = 0; j < factor; j++) sum += data[i * factor + j];
    out[i] = sum / factor;
  }
  return out;
}
