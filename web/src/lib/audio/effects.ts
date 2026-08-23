/**
 * Effect definitions.
 *
 * Each effect declares its parameter schema once. That single declaration drives:
 *   - the inspector UI (controls are generated, not hand-written per effect)
 *   - the audio graph builder (params map onto real AudioParams)
 *   - automation lane targets
 *   - the AI action validator (range clamping, unit-aware summaries)
 *   - preset serialization
 *
 * Adding an effect means adding one entry here plus one `build` implementation.
 * The same shape is what a future VST3/AU bridge will report, so the UI does not
 * need to change when native plugins arrive.
 */

import type { Effect, EffectType } from "@/lib/types";
import { newId } from "@/lib/id";

export interface ParamDef {
  id: string;
  label: string;
  min: number;
  max: number;
  default: number;
  step: number;
  unit: string;
  /** exponential controls feel right for frequency/time; linear for dB */
  curve: "linear" | "log";
  format?: (v: number) => string;
  /**
   * False when the parameter has no AudioParam behind it — reverb size rebuilds an
   * impulse response, saturation drive rebuilds a WaveShaper curve. Those cannot be
   * scheduled on the audio clock, so automating them would not survive an offline
   * bounce. The UI hides the automate control and the AI validator rejects them,
   * rather than letting someone draw a lane that silently does nothing on export.
   */
  automatable?: boolean;
}

export interface EnumParamDef {
  id: string;
  label: string;
  options: { value: string; label: string }[];
  default: string;
}

export interface EffectDef {
  type: EffectType;
  label: string;
  description: string;
  params: ParamDef[];
  enums: EnumParamDef[];
}

const db = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`;
const hz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} kHz` : `${Math.round(v)} Hz`);
const ms = (v: number) => (v >= 1 ? `${v.toFixed(0)} ms` : `${(v * 1000).toFixed(0)} µs`);
const pct = (v: number) => `${Math.round(v * 100)}%`;

export const EFFECT_DEFS: Record<EffectType, EffectDef> = {
  eq: {
    type: "eq",
    label: "EQ",
    description: "Three-band parametric EQ with switchable low and high filter types.",
    params: [
      { id: "lowFreq", label: "Low Freq", min: 20, max: 1000, default: 90, step: 1, unit: "Hz", curve: "log", format: hz },
      { id: "lowGain", label: "Low Gain", min: -18, max: 18, default: 0, step: 0.1, unit: "dB", curve: "linear", format: db },
      { id: "lowQ", label: "Low Q", min: 0.2, max: 8, default: 0.7, step: 0.05, unit: "", curve: "log" },
      { id: "midFreq", label: "Mid Freq", min: 100, max: 8000, default: 1000, step: 1, unit: "Hz", curve: "log", format: hz },
      { id: "midGain", label: "Mid Gain", min: -18, max: 18, default: 0, step: 0.1, unit: "dB", curve: "linear", format: db },
      { id: "midQ", label: "Mid Q", min: 0.2, max: 12, default: 1, step: 0.05, unit: "", curve: "log" },
      { id: "highFreq", label: "High Freq", min: 1000, max: 18000, default: 8000, step: 10, unit: "Hz", curve: "log", format: hz },
      { id: "highGain", label: "High Gain", min: -18, max: 18, default: 0, step: 0.1, unit: "dB", curve: "linear", format: db },
      { id: "highQ", label: "High Q", min: 0.2, max: 8, default: 0.7, step: 0.05, unit: "", curve: "log" },
    ],
    enums: [
      {
        id: "lowType",
        label: "Low Band",
        default: "lowshelf",
        options: [
          { value: "lowshelf", label: "Low Shelf" },
          { value: "highpass", label: "High Pass" },
          { value: "peaking", label: "Bell" },
        ],
      },
      {
        id: "highType",
        label: "High Band",
        default: "highshelf",
        options: [
          { value: "highshelf", label: "High Shelf" },
          { value: "lowpass", label: "Low Pass" },
          { value: "peaking", label: "Bell" },
        ],
      },
    ],
  },

  compressor: {
    type: "compressor",
    label: "Compressor",
    description: "Dynamics control with makeup gain. Uses the native DynamicsCompressorNode.",
    params: [
      { id: "threshold", label: "Threshold", min: -60, max: 0, default: -18, step: 0.5, unit: "dB", curve: "linear", format: db },
      { id: "ratio", label: "Ratio", min: 1, max: 20, default: 3, step: 0.1, unit: ":1", curve: "log", format: (v) => `${v.toFixed(1)}:1` },
      { id: "attack", label: "Attack", min: 0.0005, max: 0.5, default: 0.01, step: 0.0005, unit: "s", curve: "log", format: (v) => ms(v * 1000) },
      { id: "release", label: "Release", min: 0.01, max: 1.5, default: 0.25, step: 0.005, unit: "s", curve: "log", format: (v) => ms(v * 1000) },
      { id: "knee", label: "Knee", min: 0, max: 40, default: 12, step: 0.5, unit: "dB", curve: "linear", format: db },
      { id: "makeup", label: "Makeup", min: -12, max: 24, default: 0, step: 0.1, unit: "dB", curve: "linear", format: db },
    ],
    enums: [],
  },

  reverb: {
    type: "reverb",
    label: "Reverb",
    description: "Convolution reverb driven by a procedurally generated impulse response.",
    params: [
      { id: "size", label: "Size", min: 0.1, max: 8, default: 1.8, step: 0.05, unit: "s", curve: "log", format: (v) => `${v.toFixed(2)} s` , automatable: false },
      { id: "decay", label: "Decay", min: 0.5, max: 8, default: 2.5, step: 0.1, unit: "", curve: "linear", format: (v) => v.toFixed(1) , automatable: false },
      { id: "damping", label: "Damping", min: 200, max: 18000, default: 6000, step: 50, unit: "Hz", curve: "log", format: hz , automatable: false },
      { id: "predelay", label: "Pre-delay", min: 0, max: 0.2, default: 0.02, step: 0.001, unit: "s", curve: "linear", format: (v) => ms(v * 1000) },
      { id: "mix", label: "Mix", min: 0, max: 1, default: 0.25, step: 0.01, unit: "", curve: "linear", format: pct },
    ],
    enums: [],
  },

  delay: {
    type: "delay",
    label: "Delay",
    description: "Stereo feedback delay with tempo-sync and a feedback-path damping filter.",
    params: [
      { id: "time", label: "Time", min: 0.01, max: 2, default: 0.375, step: 0.001, unit: "s", curve: "log", format: (v) => ms(v * 1000) },
      { id: "feedback", label: "Feedback", min: 0, max: 0.95, default: 0.35, step: 0.01, unit: "", curve: "linear", format: pct },
      { id: "damping", label: "Damping", min: 500, max: 18000, default: 7000, step: 50, unit: "Hz", curve: "log", format: hz },
      { id: "spread", label: "Spread", min: 0, max: 1, default: 0.3, step: 0.01, unit: "", curve: "linear", format: pct , automatable: false },
      { id: "mix", label: "Mix", min: 0, max: 1, default: 0.2, step: 0.01, unit: "", curve: "linear", format: pct },
    ],
    enums: [
      {
        id: "sync",
        label: "Sync",
        default: "free",
        options: [
          { value: "free", label: "Free" },
          { value: "1/4", label: "1/4" },
          { value: "1/8", label: "1/8" },
          { value: "1/8.", label: "1/8 dotted" },
          { value: "1/16", label: "1/16" },
        ],
      },
    ],
  },

  saturation: {
    type: "saturation",
    label: "Saturation",
    description: "Waveshaping drive with pre-emphasis, from gentle tape to hard clip.",
    params: [
      { id: "drive", label: "Drive", min: 0, max: 24, default: 4, step: 0.1, unit: "dB", curve: "linear", format: db , automatable: false },
      { id: "tone", label: "Tone", min: 200, max: 16000, default: 6000, step: 50, unit: "Hz", curve: "log", format: hz },
      { id: "output", label: "Output", min: -24, max: 12, default: 0, step: 0.1, unit: "dB", curve: "linear", format: db },
      { id: "mix", label: "Mix", min: 0, max: 1, default: 1, step: 0.01, unit: "", curve: "linear", format: pct },
    ],
    enums: [
      {
        id: "character",
        label: "Character",
        default: "tape",
        options: [
          { value: "tape", label: "Tape" },
          { value: "tube", label: "Tube" },
          { value: "hard", label: "Hard Clip" },
        ],
      },
    ],
  },

  gain: {
    type: "gain",
    label: "Gain",
    description: "Clean level trim.",
    params: [
      { id: "gain", label: "Gain", min: -48, max: 24, default: 0, step: 0.1, unit: "dB", curve: "linear", format: db },
    ],
    enums: [],
  },

  width: {
    type: "width",
    label: "Stereo Width",
    description: "Mid/side width control with an adjustable bass mono-maker.",
    params: [
      { id: "width", label: "Width", min: 0, max: 2, default: 1, step: 0.01, unit: "", curve: "linear", format: (v) => `${Math.round(v * 100)}%` },
      { id: "bassMono", label: "Bass Mono", min: 0, max: 500, default: 0, step: 5, unit: "Hz", curve: "log", format: (v) => (v <= 0 ? "Off" : hz(v)) },
    ],
    enums: [],
  },
};

export const EFFECT_ORDER: EffectType[] = [
  "eq",
  "compressor",
  "saturation",
  "delay",
  "reverb",
  "width",
  "gain",
];

export function createEffect(type: EffectType): Effect {
  const def = EFFECT_DEFS[type];
  const params: Record<string, number | string | boolean> = {};
  for (const p of def.params) params[p.id] = p.default;
  for (const e of def.enums) params[e.id] = e.default;
  return { id: newId("fx"), type, enabled: true, params };
}

export function paramDef(type: EffectType, paramId: string): ParamDef | undefined {
  return EFFECT_DEFS[type]?.params.find((p) => p.id === paramId);
}

export function enumDef(type: EffectType, paramId: string): EnumParamDef | undefined {
  return EFFECT_DEFS[type]?.enums.find((p) => p.id === paramId);
}

/** Whether a parameter can be scheduled on the audio clock (and so survive a bounce). */
export function isAutomatable(type: EffectType, paramId: string): boolean {
  const d = paramDef(type, paramId);
  return !!d && d.automatable !== false;
}

export function num(e: Effect, id: string): number {
  const v = e.params[id];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const d = paramDef(e.type, id);
  return d ? d.default : 0;
}

export function str(e: Effect, id: string): string {
  const v = e.params[id];
  if (typeof v === "string") return v;
  const d = enumDef(e.type, id);
  return d ? d.default : "";
}

export function formatParam(type: EffectType, id: string, value: number): string {
  const d = paramDef(type, id);
  if (!d) return String(value);
  return d.format ? d.format(value) : `${value.toFixed(2)}${d.unit ? ` ${d.unit}` : ""}`;
}

/** Normalized 0..1 <-> real value, honouring the control curve. Used by automation. */
export function paramToNorm(d: ParamDef, value: number): number {
  const v = Math.min(d.max, Math.max(d.min, value));
  if (d.curve === "log" && d.min > 0) {
    return Math.log(v / d.min) / Math.log(d.max / d.min);
  }
  return (v - d.min) / (d.max - d.min);
}

export function normToParam(d: ParamDef, norm: number): number {
  const n = Math.min(1, Math.max(0, norm));
  if (d.curve === "log" && d.min > 0) {
    return d.min * Math.pow(d.max / d.min, n);
  }
  return d.min + n * (d.max - d.min);
}

/** Note-value -> seconds, for tempo-synced delay. */
export function syncToSeconds(sync: string, bpm: number): number | null {
  const beat = 60 / bpm;
  switch (sync) {
    case "1/4":
      return beat;
    case "1/8":
      return beat / 2;
    case "1/8.":
      return beat * 0.75;
    case "1/16":
      return beat / 4;
    default:
      return null;
  }
}
