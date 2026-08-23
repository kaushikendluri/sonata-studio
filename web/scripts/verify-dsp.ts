/**
 * Verification harness for the DSP layer.
 *
 * Run with:  node scripts/verify-dsp.ts        (Node 22.6+ strips the types natively)
 *
 * These are the measurements the entire "never fabricate a number" rule rests on, so
 * they are checked against signals whose correct answers are known analytically:
 *   - a -20 dBFS sine must measure -20 dBFS peak and -23 dB RMS
 *   - a 1 kHz tone must put its energy in the 1 kHz band and nowhere else
 *   - a click train at 120 BPM must be detected as 120 BPM
 *   - a C major triad must be detected as C major
 *   - a full-scale sine that is *just* under 0 dBFS at sample points must show an
 *     inter-sample true peak ABOVE its sample peak (the entire reason dBTP exists)
 */

import {
  bandSpectrum,
  clippedRatio,
  computeChroma,
  estimateKey,
  estimateTempo,
  measureLoudness,
  measureTruePeak,
  onsetEnvelope,
  peak,
  rms,
  stereoCorrelation,
  toDb,
} from "../src/lib/audio/dsp.ts";

const SR = 44100;
let failures = 0;
let checks = 0;

function check(name: string, actual: number | null, expected: number, tolerance: number) {
  checks++;
  if (actual === null || !Number.isFinite(actual)) {
    console.log(`  FAIL ${name}: got null/NaN, expected ${expected} ±${tolerance}`);
    failures++;
    return;
  }
  const ok = Math.abs(actual - expected) <= tolerance;
  console.log(
    `  ${ok ? "pass" : "FAIL"} ${name}: ${actual.toFixed(3)} (expected ${expected} ±${tolerance})`,
  );
  if (!ok) failures++;
}

function assert(name: string, condition: boolean, detail = "") {
  checks++;
  console.log(`  ${condition ? "pass" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures++;
}

function sine(freq: number, seconds: number, amplitude = 1, phase = 0): Float32Array {
  const n = Math.floor(seconds * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / SR + phase);
  return out;
}

/* ── 1. Levels ────────────────────────────────────────────────────────── */

console.log("\nLevels");
{
  const amp = Math.pow(10, -20 / 20); // -20 dBFS
  const s = sine(1000, 2, amp);
  check("peak of a -20 dBFS sine", toDb(peak(s)), -20, 0.01);
  // RMS of a sine is amplitude/sqrt(2) → 3.01 dB below peak
  check("RMS of a -20 dBFS sine", toDb(rms(s)), -23.01, 0.05);
  check("crest factor of a sine", toDb(peak(s)) - toDb(rms(s)), 3.01, 0.05);
  check("clipped ratio of a -20 dBFS sine", clippedRatio([s]), 0, 0.0001);

  const hot = sine(1000, 0.5, 1.5); // deliberately over full scale
  assert("clipping is detected in an over-scale signal", clippedRatio([hot]) > 0.2,
    `${(clippedRatio([hot]) * 100).toFixed(1)}% of samples at/over FS`);
}

/* ── 2. True peak ─────────────────────────────────────────────────────── */

console.log("\nTrue peak (inter-sample)");
{
  /*
   * A sine at exactly SR/4 with a 45° phase offset never lands on its own peak:
   * every sample sits at ±0.7071 of the amplitude, so sample peak reads ~-3 dB
   * while the real waveform still reaches full amplitude between samples.
   * A correct dBTP measurement must therefore read HIGHER than the sample peak.
   */
  const s = sine(SR / 4, 1, 1, Math.PI / 4);
  const samplePeakDb = toDb(peak(s));
  const truePeakDb = measureTruePeak([s]);
  console.log(`     sample peak ${samplePeakDb.toFixed(2)} dBFS, true peak ${truePeakDb.toFixed(2)} dBTP`);
  check("sample peak of the 45°-offset sine", samplePeakDb, -3.01, 0.05);
  assert(
    "true peak exceeds sample peak (inter-sample peak found)",
    truePeakDb > samplePeakDb + 1.5,
    `+${(truePeakDb - samplePeakDb).toFixed(2)} dB above sample peak`,
  );
  check("true peak recovers the real amplitude", truePeakDb, 0, 0.6);
}

/* ── 3. Loudness (BS.1770-4) ──────────────────────────────────────────── */

console.log("\nGated loudness");
{
  /*
   * BS.1770 is calibrated so a 1 kHz sine at -20 dBFS on one channel of a stereo
   * pair (both channels identical) measures about -23 LUFS: the K-weighting is
   * ~0 dB at 1 kHz, and summing two identical channels adds 3 dB over the -23.01
   * dB RMS of a single channel... which lands back at -20.0 LUFS for the pair.
   */
  const amp = Math.pow(10, -20 / 20);
  const s = sine(1000, 5, amp);
  const stereo = measureLoudness([s, Float32Array.from(s)], SR);
  console.log(`     integrated ${stereo.integrated?.toFixed(2)} LUFS`);
  check("stereo -20 dBFS 1 kHz sine", stereo.integrated, -20.0, 0.6);

  // halving the amplitude must drop loudness by exactly 6 dB
  const quiet = sine(1000, 5, amp / 2);
  const quietL = measureLoudness([quiet, Float32Array.from(quiet)], SR);
  check(
    "halving amplitude drops loudness 6 dB",
    (stereo.integrated ?? 0) - (quietL.integrated ?? 0),
    6.02,
    0.15,
  );

  // too short to gate → must return null rather than a guess
  const tiny = sine(1000, 0.1, amp);
  const tinyL = measureLoudness([tiny], SR);
  assert(
    "a 100 ms signal returns null loudness rather than a fabricated value",
    tinyL.integrated === null,
    `got ${tinyL.integrated}`,
  );

  // silence must also refuse to report
  const silence = new Float32Array(SR * 3);
  assert(
    "digital silence returns null loudness",
    measureLoudness([silence], SR).integrated === null,
  );
}

/* ── 4. Spectrum ──────────────────────────────────────────────────────── */

console.log("\nBand spectrum");
{
  const s = sine(1000, 3, 0.5);
  const bands = bandSpectrum(s, SR);
  const loudest = bands.reduce((a, b) => (b.db > a.db ? b : a));
  assert(
    "a 1 kHz tone puts its peak band at 1 kHz",
    loudest.centerHz === 1000,
    `loudest band was ${loudest.centerHz} Hz`,
  );
  const far = bands.find((b) => b.centerHz === 100)!;
  assert(
    "energy 3 octaves away is far below the peak",
    loudest.db - far.db > 40,
    `${(loudest.db - far.db).toFixed(1)} dB down at 100 Hz`,
  );
}

/* ── 5. Stereo correlation ────────────────────────────────────────────── */

console.log("\nStereo correlation");
{
  const l = sine(440, 2, 0.5);
  const same = Float32Array.from(l);
  const inverted = Float32Array.from(l, (v) => -v);
  check("identical channels", stereoCorrelation(l, same), 1, 0.001);
  check("inverted channels", stereoCorrelation(l, inverted), -1, 0.001);
  const uncorrelated = new Float32Array(l.length);
  for (let i = 0; i < uncorrelated.length; i++) uncorrelated[i] = Math.random() * 2 - 1;
  assert(
    "uncorrelated channels read near zero",
    Math.abs(stereoCorrelation(l, uncorrelated)) < 0.1,
    stereoCorrelation(l, uncorrelated).toFixed(4),
  );
}

/* ── 6. Tempo ─────────────────────────────────────────────────────────── */

console.log("\nTempo detection");
for (const bpm of [90, 120, 140]) {
  const seconds = 12;
  const n = seconds * SR;
  const s = new Float32Array(n);
  const interval = (60 / bpm) * SR;
  // short percussive clicks with an exponential decay
  for (let beat = 0; beat * interval < n; beat++) {
    const start = Math.floor(beat * interval);
    const len = Math.floor(SR * 0.04);
    for (let i = 0; i < len && start + i < n; i++) {
      s[start + i] += (Math.random() * 2 - 1) * Math.exp(-i / (SR * 0.006));
    }
  }
  const { env, rate } = onsetEnvelope(s, SR);
  const tempo = estimateTempo(env, rate);
  console.log(
    `     ${bpm} BPM click train → ${tempo ? `${tempo.bpm.toFixed(1)} BPM (confidence ${(tempo.confidence * 100).toFixed(0)}%)` : "no estimate"}`,
  );
  check(`detects ${bpm} BPM`, tempo?.bpm ?? null, bpm, 2);
}
{
  // steady tone has no beat — the estimator must not invent a confident tempo
  const tone = sine(220, 10, 0.4);
  const { env, rate } = onsetEnvelope(tone, SR);
  const tempo = estimateTempo(env, rate);
  assert(
    "a steady tone yields no confident tempo",
    tempo === null || tempo.confidence < 0.3,
    tempo ? `confidence ${(tempo.confidence * 100).toFixed(0)}%` : "null",
  );
}

/* ── 7. Key ───────────────────────────────────────────────────────────── */

console.log("\nKey detection");
{
  const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const midiHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

  // C major: play the triad plus scale degrees weighted toward the tonic
  const buildChordal = (midiNotes: number[]) => {
    const n = SR * 6;
    const out = new Float32Array(n);
    for (const m of midiNotes) {
      const f = midiHz(m);
      for (let i = 0; i < n; i++) {
        // a couple of harmonics makes it behave like a real instrument
        out[i] += 0.25 * Math.sin((2 * Math.PI * f * i) / SR);
        out[i] += 0.1 * Math.sin((2 * Math.PI * f * 2 * i) / SR);
      }
    }
    return out;
  };

  // C major triad + the fifth degree, held
  const cMajor = buildChordal([60, 64, 67, 72, 55]);
  const kMaj = estimateKey(computeChroma(cMajor, SR));
  console.log(
    `     C major material → ${kMaj ? `${NAMES[kMaj.tonic]} ${kMaj.mode} (confidence ${(kMaj.confidence * 100).toFixed(0)}%)` : "none"}`,
  );
  assert("detects C as the tonic of C major material", kMaj?.tonic === 0, `got ${kMaj ? NAMES[kMaj.tonic] : "null"}`);
  assert("detects major mode", kMaj?.mode === "major", `got ${kMaj?.mode}`);

  // A minor triad
  const aMinor = buildChordal([57, 60, 64, 69, 52]);
  const kMin = estimateKey(computeChroma(aMinor, SR));
  console.log(
    `     A minor material → ${kMin ? `${NAMES[kMin.tonic]} ${kMin.mode} (confidence ${(kMin.confidence * 100).toFixed(0)}%)` : "none"}`,
  );
  assert("detects A as the tonic of A minor material", kMin?.tonic === 9, `got ${kMin ? NAMES[kMin.tonic] : "null"}`);

  // noise has no key — confidence must be low
  const noise = new Float32Array(SR * 4);
  for (let i = 0; i < noise.length; i++) noise[i] = Math.random() * 2 - 1;
  const kNoise = estimateKey(computeChroma(noise, SR));
  assert(
    "white noise yields low key confidence",
    kNoise === null || kNoise.confidence < 0.5,
    kNoise ? `confidence ${(kNoise.confidence * 100).toFixed(0)}%` : "null",
  );
}

/* ── summary ──────────────────────────────────────────────────────────── */

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
