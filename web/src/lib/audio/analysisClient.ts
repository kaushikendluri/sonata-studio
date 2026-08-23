/**
 * Main-thread client for the analysis worker.
 *
 * Falls back to running the analysis inline if Workers are unavailable
 * (some Electron/Tauri configurations, or SSR-adjacent edge cases) so the
 * feature degrades in speed, never in correctness.
 */

import type { FileAnalysis, PeakPyramid } from "@/lib/types";
import type { AnalyzeError, AnalyzeResponse } from "./analysis.worker";
import { newId } from "@/lib/id";

export interface AnalysisResult {
  peaks: PeakPyramid;
  analysis: FileAnalysis;
}

let worker: Worker | null = null;
const pending = new Map<
  string,
  { resolve: (r: AnalysisResult) => void; reject: (e: Error) => void }
>();

function getWorker(): Worker | null {
  if (typeof window === "undefined" || typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./analysis.worker.ts", import.meta.url));
    worker.onmessage = (ev: MessageEvent<AnalyzeResponse | AnalyzeError>) => {
      const msg = ev.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve({ peaks: msg.peaks, analysis: msg.analysis });
      else entry.reject(new Error(msg.error));
    };
    worker.onerror = (e) => {
      for (const [, entry] of pending) entry.reject(new Error(e.message || "Analysis worker crashed"));
      pending.clear();
      worker?.terminate();
      worker = null;
    };
    return worker;
  } catch {
    return null;
  }
}

/** Copies each channel out of the AudioBuffer and hands ownership to the worker. */
export function analyzeAudioBuffer(buffer: AudioBuffer): Promise<AnalysisResult> {
  const channels: ArrayBuffer[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const src = buffer.getChannelData(c);
    const copy = new Float32Array(src.length);
    copy.set(src);
    channels.push(copy.buffer);
  }

  const w = getWorker();
  if (!w) return analyzeInline(channels, buffer.sampleRate);

  const id = newId("an");
  return new Promise<AnalysisResult>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const timeout = setTimeout(() => {
      if (pending.delete(id)) reject(new Error("Analysis timed out after 120 s"));
    }, 120_000);
    const wrapped = {
      resolve: (r: AnalysisResult) => {
        clearTimeout(timeout);
        resolve(r);
      },
      reject: (e: Error) => {
        clearTimeout(timeout);
        reject(e);
      },
    };
    pending.set(id, wrapped);
    w.postMessage({ id, kind: "analyze", channels, sampleRate: buffer.sampleRate }, channels);
  });
}

/** Same computation, on the main thread. Only used when Workers aren't available. */
async function analyzeInline(
  channelBuffers: ArrayBuffer[],
  sampleRate: number,
): Promise<AnalysisResult> {
  const [{ buildPeakPyramid }, dsp] = await Promise.all([import("./peaks"), import("./dsp")]);
  const channels = channelBuffers.map((b) => new Float32Array(b));
  const peaks = buildPeakPyramid(channels);
  const mono = dsp.toMono(channels);
  const peakDb = dsp.toDb(Math.max(...channels.map(dsp.peak)));
  const rmsDb = dsp.toDb(dsp.rms(mono));
  const loudness = dsp.measureLoudness(channels, sampleRate);
  const decim = Math.max(1, Math.floor(sampleRate / 11025));
  const monoLow = dsp.downsample(mono, decim);
  const lowRate = sampleRate / decim;
  const { env, rate } = dsp.onsetEnvelope(monoLow, lowRate);
  const { curve, hz } = dsp.energyCurve(mono, sampleRate, 20);

  return {
    peaks,
    analysis: {
      analyzedAt: Date.now(),
      lufsIntegrated: loudness.integrated,
      lufsShortTermMax: loudness.shortTermMax,
      truePeakDb: null, // too slow to justify on the main thread
      peakDb,
      rmsDb,
      loudnessRangeLu: loudness.rangeLu,
      crestFactorDb: peakDb - rmsDb,
      clippedSampleRatio: dsp.clippedRatio(channels),
      stereoCorrelation:
        channels.length >= 2 ? dsp.stereoCorrelation(channels[0], channels[1]) : null,
      spectrum: dsp.bandSpectrum(mono, sampleRate),
      energyCurve: curve,
      energyCurveHz: hz,
      tempo: env.length ? dsp.estimateTempo(env, rate) : null,
      key: dsp.estimateKey(dsp.computeChroma(monoLow, lowRate)),
      silenceRatio: dsp.silenceRatio(mono, sampleRate),
    },
  };
}
