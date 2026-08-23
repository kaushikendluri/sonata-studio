/**
 * Time-stretching and pitch-shifting.
 *
 * Pure DSP — no Web Audio, no DOM — so it runs in a Worker and is testable in Node.
 *
 * The algorithm is WSOLA (Waveform Similarity Overlap-Add). Plain OLA at a changed hop
 * rate produces phase discontinuities at every splice, which is the "warbly, phasey"
 * sound of naive stretching. WSOLA fixes that by allowing each analysis frame to slide
 * within a small search window, choosing the offset whose waveform best continues the
 * frame already written. The result keeps period alignment across splices, so pitch and
 * formants are preserved and transients stay reasonably intact.
 *
 * A phase vocoder would smear transients less on tonal material but more on percussive
 * material, and costs an FFT per frame. WSOLA is the better default for a DAW's
 * general-purpose "make this fit" operation.
 */

/** Correlation is computed over this many samples, not the whole frame — see below. */
const CORRELATION_LENGTH = 512;
/** How far a frame may slide to find a better splice point, in samples. */
const SEARCH_RADIUS = 300;

export interface StretchOptions {
  /** analysis/synthesis frame size; must be even. ~46 ms at 44.1 kHz. */
  frameSize?: number;
  /** cap the correlation search; smaller is faster and slightly less accurate */
  searchRadius?: number;
}

function hann(n: number): Float32Array {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/**
 * Stretch one channel by `ratio` (2 = twice as long, half speed) without changing pitch.
 *
 * Multi-channel audio must be stretched with `stretchChannels`, not by calling this per
 * channel: independent splice decisions per channel would destroy the stereo image.
 */
export function wsola(
  input: Float32Array,
  ratio: number,
  options: StretchOptions = {},
): Float32Array {
  return stretchChannels([input], ratio, options)[0];
}

/**
 * Stretch every channel using one shared set of splice decisions.
 *
 * The similarity search runs on the channel sum, and the chosen offsets are applied
 * identically to all channels. Deciding per channel would move the channels relative to
 * each other by up to the search radius, collapsing or smearing the stereo field.
 */
export function stretchChannels(
  channels: Float32Array[],
  ratio: number,
  options: StretchOptions = {},
): Float32Array[] {
  const nCh = channels.length;
  if (nCh === 0) return [];
  const length = channels[0].length;

  if (!Number.isFinite(ratio) || ratio <= 0) throw new Error("stretch ratio must be > 0");
  if (Math.abs(ratio - 1) < 1e-6 || length === 0) {
    return channels.map((c) => Float32Array.from(c));
  }

  const frameSize = options.frameSize ?? 2048;
  const hs = frameSize >> 1; // synthesis hop — 50 % overlap
  const ha = Math.max(1, Math.round(hs / ratio)); // analysis hop
  const radius = Math.min(options.searchRadius ?? SEARCH_RADIUS, hs - 1);
  const corrLen = Math.min(CORRELATION_LENGTH, frameSize);
  const window = hann(frameSize);

  // mono reference used only for the similarity search
  const mono = nCh === 1 ? channels[0] : mix(channels);

  const outLength = Math.max(1, Math.ceil(length * ratio) + frameSize);
  const out: Float32Array[] = [];
  for (let c = 0; c < nCh; c++) out.push(new Float32Array(outLength));
  const norm = new Float32Array(outLength);

  // the segment that would naturally have followed the frame we just wrote
  let natural: Float32Array | null = null;
  let outPos = 0;
  let frame = 0;

  for (;;) {
    const ideal = frame * ha;
    if (ideal + frameSize >= length) break;
    if (outPos + frameSize >= outLength) break;

    let pos = ideal;
    if (natural) {
      let bestScore = -Infinity;
      let best = ideal;
      const lo = Math.max(0, ideal - radius);
      const hi = Math.min(length - frameSize, ideal + radius);
      for (let p = lo; p <= hi; p++) {
        const score = correlation(mono, p, natural, corrLen);
        if (score > bestScore) {
          bestScore = score;
          best = p;
        }
      }
      pos = best;
    }

    for (let c = 0; c < nCh; c++) {
      const src = channels[c];
      const dst = out[c];
      for (let i = 0; i < frameSize; i++) dst[outPos + i] += src[pos + i] * window[i];
    }
    for (let i = 0; i < frameSize; i++) norm[outPos + i] += window[i];

    // what should come next, if the source played on uninterrupted
    const naturalStart = pos + hs;
    if (naturalStart + frameSize <= length) {
      natural = mono.subarray(naturalStart, naturalStart + frameSize);
    } else {
      natural = null;
    }

    outPos += hs;
    frame++;
  }

  // Hann at 50 % overlap sums to 1 in the interior; dividing by the accumulated window
  // also corrects the fade at both ends instead of leaving them quiet.
  const written = Math.min(outLength, outPos + frameSize);
  for (let c = 0; c < nCh; c++) {
    const d = out[c];
    for (let i = 0; i < written; i++) {
      if (norm[i] > 1e-4) d[i] /= norm[i];
    }
  }

  return out.map((c) => c.subarray(0, written) as Float32Array);
}

function mix(channels: Float32Array[]): Float32Array {
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const c of channels) s += c[i];
    out[i] = s / channels.length;
  }
  return out;
}

/**
 * Normalized cross-correlation between `data[at…]` and `ref`, over `len` samples.
 *
 * Normalizing matters: without it the search is biased toward loud regions and a quiet
 * passage next to a loud one always splices at the loud end, which is audible as a
 * stutter.
 */
function correlation(data: Float32Array, at: number, ref: Float32Array, len: number): number {
  let dot = 0;
  let energy = 0;
  for (let i = 0; i < len; i++) {
    const d = data[at + i];
    dot += d * ref[i];
    energy += d * d;
  }
  return energy > 1e-12 ? dot / Math.sqrt(energy) : 0;
}

/* ─────────────────────────────── resampling ────────────────────────────── */

/**
 * Resample by `factor` (2 = half as many samples, an octave up when played at the same
 * rate) using Catmull-Rom interpolation. Cubic rather than linear because linear
 * interpolation is a low-pass with audible dulling at these ratios.
 */
export function resample(input: Float32Array, factor: number): Float32Array {
  if (!Number.isFinite(factor) || factor <= 0) throw new Error("resample factor must be > 0");
  if (Math.abs(factor - 1) < 1e-9) return Float32Array.from(input);

  const outLength = Math.max(1, Math.floor(input.length / factor));
  const out = new Float32Array(outLength);
  const n = input.length;

  for (let i = 0; i < outLength; i++) {
    const srcPos = i * factor;
    const i1 = Math.floor(srcPos);
    const t = srcPos - i1;
    const p0 = input[Math.max(0, i1 - 1)];
    const p1 = input[Math.min(n - 1, i1)];
    const p2 = input[Math.min(n - 1, i1 + 1)];
    const p3 = input[Math.min(n - 1, i1 + 2)];

    // Catmull-Rom
    out[i] =
      0.5 *
      (2 * p1 +
        (-p0 + p2) * t +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t +
        (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
  }
  return out;
}

export function semitonesToRatio(semitones: number): number {
  return Math.pow(2, semitones / 12);
}

/**
 * Shift pitch by `semitones` while keeping the duration.
 *
 * Stretch by the pitch ratio, then resample by the same ratio: the two length changes
 * cancel, and the resampling is what actually moves the pitch.
 */
export function pitchShiftChannels(
  channels: Float32Array[],
  semitones: number,
  options: StretchOptions = {},
): Float32Array[] {
  if (Math.abs(semitones) < 1e-6) return channels.map((c) => Float32Array.from(c));
  const factor = semitonesToRatio(semitones);
  const stretched = stretchChannels(channels, factor, options);
  return stretched.map((c) => resample(c, factor));
}

/**
 * Change speed and pitch independently in one pass.
 *
 * `timeRatio` 2 = twice as long. `semitones` shifts pitch. Doing both together is
 * cheaper and cleaner than chaining, because only one WSOLA pass is needed.
 */
export function processChannels(
  channels: Float32Array[],
  timeRatio: number,
  semitones: number,
  options: StretchOptions = {},
): Float32Array[] {
  const pitchFactor = semitonesToRatio(semitones);
  // resampling by pitchFactor shortens by pitchFactor, so pre-compensate in the stretch
  const stretchRatio = timeRatio * pitchFactor;

  let result =
    Math.abs(stretchRatio - 1) < 1e-6
      ? channels.map((c) => Float32Array.from(c))
      : stretchChannels(channels, stretchRatio, options);

  if (Math.abs(pitchFactor - 1) > 1e-9) {
    result = result.map((c) => resample(c, pitchFactor));
  }
  return result;
}
