/**
 * Verification harness for time-stretching and pitch-shifting.
 *
 * Run: node scripts/verify-stretch.ts
 *
 * The claim being tested is precisely the one that distinguishes this from resampling:
 * stretching must change duration WITHOUT changing pitch, and pitch-shifting must change
 * pitch WITHOUT changing duration. Both are checked by measuring the dominant frequency
 * of the output with the same FFT the rest of the app uses.
 */

import { magnitudeSpectrum, nextPow2 } from "../src/lib/audio/dsp.ts";
import {
  pitchShiftChannels,
  processChannels,
  resample,
  stretchChannels,
  wsola,
} from "../src/lib/audio/timestretch.ts";

const SR = 44100;
let failures = 0;
let checks = 0;

function assert(name: string, ok: boolean, detail = "") {
  checks++;
  console.log(`  ${ok ? "pass" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

function near(name: string, actual: number, expected: number, tol: number) {
  assert(name, Math.abs(actual - expected) <= tol, `${actual.toFixed(2)} vs ${expected} ±${tol}`);
}

function sine(freq: number, seconds: number, amp = 0.5): Float32Array {
  const n = Math.floor(seconds * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  return out;
}

/** Dominant frequency, measured from the middle of the signal to avoid edge effects. */
function dominantHz(x: Float32Array): number {
  const size = nextPow2(Math.min(16384, Math.floor(x.length / 2)));
  const start = Math.max(0, Math.floor(x.length / 2 - size / 2));
  const frame = new Float32Array(size);
  frame.set(x.subarray(start, start + size));
  const mag = magnitudeSpectrum(frame);

  let peak = 1;
  for (let i = 2; i < mag.length - 1; i++) if (mag[i] > mag[peak]) peak = i;

  // parabolic interpolation for sub-bin accuracy
  const a = mag[peak - 1];
  const b = mag[peak];
  const c = mag[peak + 1];
  const denom = a - 2 * b + c;
  const shift = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
  return ((peak + shift) * SR) / size;
}

function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

/* ── 1. Stretching preserves pitch ────────────────────────────────────── */

console.log("\nTime-stretch preserves pitch");
for (const ratio of [0.5, 1.5, 2]) {
  const input = sine(440, 4);
  const t0 = Date.now();
  const out = wsola(input, ratio);
  const ms = Date.now() - t0;

  const expectedLength = input.length * ratio;
  near(
    `ratio ${ratio}: output length`,
    out.length,
    expectedLength,
    expectedLength * 0.05,
  );
  near(`ratio ${ratio}: pitch unchanged`, dominantHz(out), 440, 6);
  assert(
    `ratio ${ratio}: level preserved`,
    Math.abs(rms(out) - rms(input)) < 0.06,
    `rms ${rms(out).toFixed(3)} vs ${rms(input).toFixed(3)} (${ms} ms)`,
  );
}

/* ── 2. Resampling DOES change pitch (the contrast) ───────────────────── */

console.log("\nResampling changes pitch (the thing WSOLA avoids)");
{
  const input = sine(440, 3);
  const out = resample(input, 2);
  near("resample x2: length halves", out.length, input.length / 2, 2);
  near("resample x2: pitch doubles", dominantHz(out), 880, 8);
}

/* ── 3. Pitch shift preserves duration ────────────────────────────────── */

console.log("\nPitch-shift preserves duration");
for (const semis of [-12, -5, 7, 12]) {
  const input = sine(440, 4);
  const [out] = pitchShiftChannels([input], semis);
  const expectedHz = 440 * Math.pow(2, semis / 12);

  near(
    `${semis > 0 ? "+" : ""}${semis} st: duration unchanged`,
    out.length,
    input.length,
    input.length * 0.06,
  );
  near(
    `${semis > 0 ? "+" : ""}${semis} st: pitch shifted`,
    dominantHz(out),
    expectedHz,
    expectedHz * 0.02,
  );
}

/* ── 4. Combined stretch + shift ──────────────────────────────────────── */

console.log("\nCombined time + pitch");
{
  const input = sine(440, 4);
  const [out] = processChannels([input], 1.5, 12);
  near("1.5x longer", out.length, input.length * 1.5, input.length * 0.08);
  near("an octave up", dominantHz(out), 880, 20);
}

/* ── 5. Stereo coherence ──────────────────────────────────────────────── */

console.log("\nStereo handling");
{
  // identical channels must stay identical: one shared set of splice decisions
  const l = sine(330, 3);
  const r = Float32Array.from(l);
  const [outL, outR] = stretchChannels([l, r], 1.7);

  assert("both channels have the same length", outL.length === outR.length);
  let maxDiff = 0;
  for (let i = 0; i < outL.length; i++) maxDiff = Math.max(maxDiff, Math.abs(outL[i] - outR[i]));
  assert(
    "identical input channels stay sample-identical",
    maxDiff < 1e-6,
    `max difference ${maxDiff.toExponential(2)}`,
  );

  // a real stereo pair must keep its correlation, i.e. the image must not collapse
  const left = sine(330, 3);
  const right = sine(332, 3); // slightly detuned — a wide-ish source
  const [sl, sr] = stretchChannels([left, right], 1.4);
  assert("stereo pair keeps both channels", sl.length > 0 && sr.length === sl.length);
  near("left channel pitch preserved", dominantHz(sl), 330, 6);
  near("right channel pitch preserved", dominantHz(sr), 332, 6);
}

/* ── 6. Degenerate inputs ─────────────────────────────────────────────── */

console.log("\nEdge cases");
{
  assert("ratio 1 returns the input unchanged", (() => {
    const input = sine(440, 0.5);
    const out = wsola(input, 1);
    if (out.length !== input.length) return false;
    for (let i = 0; i < input.length; i++) if (Math.abs(out[i] - input[i]) > 1e-9) return false;
    return true;
  })());

  assert("empty input does not throw", (() => {
    try {
      return wsola(new Float32Array(0), 2).length === 0;
    } catch {
      return false;
    }
  })());

  assert("a signal shorter than one frame does not throw", (() => {
    try {
      wsola(sine(440, 0.01), 2);
      return true;
    } catch {
      return false;
    }
  })());

  assert("a zero ratio is rejected", (() => {
    try {
      wsola(sine(440, 0.5), 0);
      return false;
    } catch {
      return true;
    }
  })());

  assert("silence stretches to silence without NaN", (() => {
    const out = wsola(new Float32Array(SR), 2);
    return out.every((v) => Number.isFinite(v) && v === 0);
  })());
}

/* ── 7. Performance ───────────────────────────────────────────────────── */

console.log("\nPerformance");
{
  const input = sine(440, 30); // 30 s mono
  const t0 = Date.now();
  stretchChannels([input, Float32Array.from(input)], 1.25);
  const ms = Date.now() - t0;
  assert(
    "30 s stereo stretches in under 10 s",
    ms < 10_000,
    `${(ms / 1000).toFixed(2)} s`,
  );
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
