/// <reference lib="webworker" />
/**
 * Offline audio analysis worker.
 *
 * The main thread decodes with Web Audio (only it can), then transfers the raw
 * channel buffers here. All the heavy maths — loudness, true peak, tempo, key,
 * spectrum, peak pyramid — happens off the UI/audio thread.
 *
 * Every value returned is measured. Where a measurement can't be made with the
 * data available (too short, mono for correlation, ambiguous tempo), the field
 * comes back `null` and the UI says so rather than inventing a number.
 */

import type { FileAnalysis } from "@/lib/types";
import { buildPeakPyramid } from "./peaks";
import type { PeakPyramid } from "@/lib/types";
import {
  bandSpectrum,
  clippedRatio,
  computeChroma,
  downsample,
  energyCurve,
  estimateKey,
  estimateTempo,
  measureLoudness,
  measureTruePeak,
  onsetEnvelope,
  peak,
  rms,
  silenceRatio,
  stereoCorrelation,
  toDb,
  toMono,
} from "./dsp";

export interface AnalyzeRequest {
  id: string;
  kind: "analyze";
  channels: ArrayBuffer[];
  sampleRate: number;
}

export interface AnalyzeResponse {
  id: string;
  ok: true;
  peaks: PeakPyramid;
  analysis: FileAnalysis;
}

export interface AnalyzeError {
  id: string;
  ok: false;
  error: string;
}

/** Analysis is capped so a 10-minute stem doesn't take 40 s. */
const MAX_ANALYSIS_SECONDS = 480;
/** True peak is O(n * 4 * 48) — restrict it to a representative window. */
const MAX_TRUEPEAK_SECONDS = 90;

self.onmessage = (ev: MessageEvent<AnalyzeRequest>) => {
  const msg = ev.data;
  if (msg?.kind !== "analyze") return;

  try {
    const channels = msg.channels.map((b) => new Float32Array(b));
    const sampleRate = msg.sampleRate;
    if (channels.length === 0 || channels[0].length === 0) {
      throw new Error("Decoded audio contained no samples");
    }

    const peaks = buildPeakPyramid(channels);

    const maxLen = Math.min(channels[0].length, Math.floor(MAX_ANALYSIS_SECONDS * sampleRate));
    const trimmed = channels.map((c) => c.subarray(0, maxLen));
    const mono = toMono(trimmed);

    const peakLinear = Math.max(...trimmed.map(peak));
    const rmsLinear = rms(mono);
    const peakDb = toDb(peakLinear);
    const rmsDb = toDb(rmsLinear);

    const loudness = measureLoudness(trimmed, sampleRate);

    const tpLen = Math.min(trimmed[0].length, Math.floor(MAX_TRUEPEAK_SECONDS * sampleRate));
    const truePeakDb =
      tpLen > sampleRate * 0.1
        ? measureTruePeak(trimmed.map((c) => c.subarray(0, tpLen)))
        : null;

    // Tempo/key run on a decimated mono signal — 11.025 kHz keeps everything
    // musically relevant (< 5.5 kHz) and is ~4x faster.
    const decim = Math.max(1, Math.floor(sampleRate / 11025));
    const monoLow = downsample(mono, decim);
    const lowRate = sampleRate / decim;

    const { env, rate } = onsetEnvelope(monoLow, lowRate);
    const tempo = env.length ? estimateTempo(env, rate) : null;

    const chroma = computeChroma(monoLow, lowRate);
    const key = estimateKey(chroma);

    const spectrum = bandSpectrum(mono, sampleRate);
    const { curve, hz } = energyCurve(mono, sampleRate, 20);

    const correlation =
      trimmed.length >= 2 ? stereoCorrelation(trimmed[0], trimmed[1]) : null;

    const analysis: FileAnalysis = {
      analyzedAt: Date.now(),
      lufsIntegrated: loudness.integrated,
      lufsShortTermMax: loudness.shortTermMax,
      truePeakDb,
      peakDb,
      rmsDb,
      loudnessRangeLu: loudness.rangeLu,
      crestFactorDb: peakDb - rmsDb,
      clippedSampleRatio: clippedRatio(trimmed),
      stereoCorrelation: correlation,
      spectrum,
      energyCurve: curve,
      energyCurveHz: hz,
      tempo,
      key,
      silenceRatio: silenceRatio(mono, sampleRate),
    };

    const res: AnalyzeResponse = { id: msg.id, ok: true, peaks, analysis };
    (self as unknown as Worker).postMessage(res);
  } catch (err) {
    const res: AnalyzeError = {
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    (self as unknown as Worker).postMessage(res);
  }
};
