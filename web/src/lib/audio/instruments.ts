/**
 * Built-in instruments for MIDI tracks.
 *
 * These are real synthesized voices scheduled on the Web Audio clock, not samples.
 * `voice()` schedules one note at an absolute AudioContext time and returns a
 * disposer so the transport can hard-stop everything on Stop.
 */

import type { Instrument, InstrumentType } from "@/lib/types";

export interface InstrumentParamDef {
  id: string;
  label: string;
  min: number;
  max: number;
  default: number;
  step: number;
  format?: (v: number) => string;
}

export interface InstrumentDef {
  type: InstrumentType;
  label: string;
  params: InstrumentParamDef[];
}

const secs = (v: number) => (v < 1 ? `${Math.round(v * 1000)} ms` : `${v.toFixed(2)} s`);

export const INSTRUMENT_DEFS: Record<InstrumentType, InstrumentDef> = {
  "poly-synth": {
    type: "poly-synth",
    label: "Poly Synth",
    params: [
      { id: "attack", label: "Attack", min: 0.001, max: 2, default: 0.01, step: 0.001, format: secs },
      { id: "decay", label: "Decay", min: 0.01, max: 3, default: 0.25, step: 0.01, format: secs },
      { id: "sustain", label: "Sustain", min: 0, max: 1, default: 0.6, step: 0.01 },
      { id: "release", label: "Release", min: 0.01, max: 4, default: 0.35, step: 0.01, format: secs },
      { id: "cutoff", label: "Cutoff", min: 100, max: 18000, default: 4000, step: 10 },
      { id: "resonance", label: "Reso", min: 0.1, max: 18, default: 1, step: 0.1 },
      { id: "envAmount", label: "Env Amt", min: 0, max: 1, default: 0.4, step: 0.01 },
      { id: "detune", label: "Detune", min: 0, max: 40, default: 8, step: 0.5 },
      { id: "level", label: "Level", min: 0, max: 1, default: 0.5, step: 0.01 },
    ],
  },
  "bass-synth": {
    type: "bass-synth",
    label: "Bass Synth",
    params: [
      { id: "attack", label: "Attack", min: 0.001, max: 0.5, default: 0.005, step: 0.001, format: secs },
      { id: "decay", label: "Decay", min: 0.01, max: 2, default: 0.4, step: 0.01, format: secs },
      { id: "sustain", label: "Sustain", min: 0, max: 1, default: 0.7, step: 0.01 },
      { id: "release", label: "Release", min: 0.01, max: 2, default: 0.15, step: 0.01, format: secs },
      { id: "cutoff", label: "Cutoff", min: 60, max: 6000, default: 900, step: 10 },
      { id: "resonance", label: "Reso", min: 0.1, max: 18, default: 4, step: 0.1 },
      { id: "envAmount", label: "Env Amt", min: 0, max: 1, default: 0.7, step: 0.01 },
      { id: "sub", label: "Sub", min: 0, max: 1, default: 0.5, step: 0.01 },
      { id: "level", label: "Level", min: 0, max: 1, default: 0.6, step: 0.01 },
    ],
  },
  "drum-kit": {
    type: "drum-kit",
    label: "Drum Kit",
    params: [
      { id: "kickTune", label: "Kick Tune", min: 30, max: 90, default: 52, step: 1 },
      { id: "kickDecay", label: "Kick Decay", min: 0.05, max: 1.2, default: 0.42, step: 0.01, format: secs },
      { id: "snareTone", label: "Snare Tone", min: 100, max: 600, default: 220, step: 5 },
      { id: "snareDecay", label: "Snare Decay", min: 0.05, max: 0.8, default: 0.2, step: 0.01, format: secs },
      { id: "hatDecay", label: "Hat Decay", min: 0.01, max: 0.5, default: 0.06, step: 0.005, format: secs },
      { id: "level", label: "Level", min: 0, max: 1, default: 0.7, step: 0.01 },
    ],
  },
};

export function createInstrument(type: InstrumentType): Instrument {
  const params: Record<string, number | string> = {};
  for (const p of INSTRUMENT_DEFS[type].params) params[p.id] = p.default;
  return { type, params };
}

function p(inst: Instrument, id: string): number {
  const v = inst.params[id];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const d = INSTRUMENT_DEFS[inst.type].params.find((x) => x.id === id);
  return d ? d.default : 0;
}

export function midiToHz(pitch: number): number {
  return 440 * Math.pow(2, (pitch - 69) / 12);
}

/** GM-ish drum mapping for the built-in kit. */
export type DrumVoice = "kick" | "snare" | "clap" | "closedHat" | "openHat" | "tom" | "ride";

export function drumVoiceFor(pitch: number): DrumVoice {
  switch (pitch) {
    case 35:
    case 36:
      return "kick";
    case 38:
    case 40:
      return "snare";
    case 39:
      return "clap";
    case 42:
    case 44:
      return "closedHat";
    case 46:
      return "openHat";
    case 51:
    case 59:
      return "ride";
    case 41:
    case 43:
    case 45:
    case 47:
    case 48:
    case 50:
      return "tom";
    default:
      return pitch < 38 ? "kick" : pitch < 44 ? "snare" : "closedHat";
  }
}

export const DRUM_LABELS: Record<number, string> = {
  36: "Kick",
  38: "Snare",
  39: "Clap",
  42: "Closed Hat",
  46: "Open Hat",
  45: "Low Tom",
  47: "Mid Tom",
  50: "High Tom",
  51: "Ride",
};

let noiseBuffer: AudioBuffer | null = null;
function getNoise(ctx: BaseAudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === ctx.sampleRate) return noiseBuffer;
  const len = Math.floor(ctx.sampleRate * 1.5);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  noiseBuffer = buf;
  return buf;
}

export interface ScheduledVoice {
  /** hard-stop this voice now (transport stop / panic) */
  stop(when: number): void;
}

/**
 * Schedule one note. `startAt`/`endAt` are absolute AudioContext times.
 * Returns a handle so the engine can cancel on stop.
 */
export function scheduleVoice(
  ctx: BaseAudioContext,
  destination: AudioNode,
  instrument: Instrument,
  pitch: number,
  velocity: number,
  startAt: number,
  endAt: number,
): ScheduledVoice {
  const vel = Math.max(0, Math.min(1, velocity / 127));
  const nodes: (AudioScheduledSourceNode | AudioNode)[] = [];
  const stoppables: AudioScheduledSourceNode[] = [];

  const out = ctx.createGain();
  out.connect(destination);
  nodes.push(out);

  if (instrument.type === "drum-kit") {
    scheduleDrum(ctx, out, instrument, pitch, vel, startAt, stoppables, nodes);
  } else {
    scheduleSynth(ctx, out, instrument, pitch, vel, startAt, endAt, stoppables, nodes);
  }

  return {
    stop(when: number) {
      for (const s of stoppables) {
        try {
          s.stop(when);
        } catch {
          /* already stopped */
        }
      }
      try {
        out.gain.cancelScheduledValues(when);
        out.gain.setTargetAtTime(0, when, 0.01);
      } catch {
        /* context closed */
      }
      setTimeout(() => nodes.forEach((n) => n.disconnect()), 400);
    },
  };
}

function scheduleSynth(
  ctx: BaseAudioContext,
  out: GainNode,
  inst: Instrument,
  pitch: number,
  vel: number,
  startAt: number,
  endAt: number,
  stoppables: AudioScheduledSourceNode[],
  nodes: AudioNode[],
) {
  const isBass = inst.type === "bass-synth";
  const freq = midiToHz(pitch);
  const attack = p(inst, "attack");
  const decay = p(inst, "decay");
  const sustain = p(inst, "sustain");
  const release = p(inst, "release");
  const cutoff = p(inst, "cutoff");
  const reso = p(inst, "resonance");
  const envAmount = p(inst, "envAmount");
  const level = p(inst, "level");

  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = reso;
  filter.connect(out);
  nodes.push(filter);

  const amp = ctx.createGain();
  amp.gain.value = 0;
  amp.connect(filter);
  nodes.push(amp);

  const makeOsc = (type: OscillatorType, detuneCents: number, gain: number, freqMul = 1) => {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = freq * freqMul;
    osc.detune.value = detuneCents;
    const g = ctx.createGain();
    g.gain.value = gain;
    osc.connect(g).connect(amp);
    osc.start(startAt);
    stoppables.push(osc);
    nodes.push(g);
    return osc;
  };

  if (isBass) {
    makeOsc("sawtooth", 0, 0.8);
    const sub = p(inst, "sub");
    if (sub > 0) makeOsc("sine", 0, sub, 0.5);
  } else {
    const detune = p(inst, "detune");
    makeOsc("sawtooth", -detune, 0.45);
    makeOsc("sawtooth", detune, 0.45);
    makeOsc("square", 0, 0.18, 0.5);
  }

  // amplitude ADSR
  const peakGain = vel * level;
  const sustainGain = peakGain * sustain;
  const releaseStart = Math.max(startAt + 0.001, endAt);
  amp.gain.setValueAtTime(0, startAt);
  amp.gain.linearRampToValueAtTime(peakGain, startAt + attack);
  amp.gain.linearRampToValueAtTime(sustainGain, startAt + attack + decay);
  amp.gain.setValueAtTime(
    Math.max(0.0001, sustainGain),
    Math.max(releaseStart, startAt + attack + decay),
  );
  amp.gain.linearRampToValueAtTime(0.0001, releaseStart + release);

  // filter envelope — opens with the amp env, scaled by envAmount
  const openTo = Math.min(18000, cutoff * (1 + envAmount * 6));
  filter.frequency.setValueAtTime(cutoff, startAt);
  filter.frequency.linearRampToValueAtTime(openTo, startAt + attack);
  filter.frequency.exponentialRampToValueAtTime(
    Math.max(60, cutoff),
    startAt + attack + decay + 0.001,
  );

  const stopAt = releaseStart + release + 0.05;
  for (const s of stoppables) {
    try {
      s.stop(stopAt);
    } catch {
      /* noop */
    }
  }
  setTimeout(
    () => nodes.forEach((n) => n.disconnect()),
    Math.max(0, (stopAt - ctx.currentTime) * 1000) + 300,
  );
}

function scheduleDrum(
  ctx: BaseAudioContext,
  out: GainNode,
  inst: Instrument,
  pitch: number,
  vel: number,
  startAt: number,
  stoppables: AudioScheduledSourceNode[],
  nodes: AudioNode[],
) {
  const voice = drumVoiceFor(pitch);
  const level = p(inst, "level") * vel;
  out.gain.value = level;

  const addNoise = (decayTime: number, filterType: BiquadFilterType, freq: number, q = 1) => {
    const src = ctx.createBufferSource();
    src.buffer = getNoise(ctx);
    const f = ctx.createBiquadFilter();
    f.type = filterType;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(1, startAt);
    g.gain.exponentialRampToValueAtTime(0.0001, startAt + decayTime);
    src.connect(f).connect(g).connect(out);
    src.start(startAt);
    src.stop(startAt + decayTime + 0.02);
    stoppables.push(src);
    nodes.push(f, g);
  };

  const addTone = (freqStart: number, freqEnd: number, decayTime: number, type: OscillatorType = "sine") => {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, startAt);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), startAt + decayTime);
    const g = ctx.createGain();
    g.gain.setValueAtTime(1, startAt);
    g.gain.exponentialRampToValueAtTime(0.0001, startAt + decayTime);
    osc.connect(g).connect(out);
    osc.start(startAt);
    osc.stop(startAt + decayTime + 0.02);
    stoppables.push(osc);
    nodes.push(g);
  };

  switch (voice) {
    case "kick": {
      const tune = p(inst, "kickTune");
      const dec = p(inst, "kickDecay");
      addTone(tune * 3, tune * 0.6, dec);
      addNoise(0.02, "lowpass", 2000);
      break;
    }
    case "snare": {
      const tone = p(inst, "snareTone");
      const dec = p(inst, "snareDecay");
      addTone(tone, tone * 0.7, dec * 0.6, "triangle");
      addNoise(dec, "highpass", 1200);
      break;
    }
    case "clap":
      addNoise(0.18, "bandpass", 1500, 1.4);
      break;
    case "closedHat":
      addNoise(p(inst, "hatDecay"), "highpass", 8000);
      break;
    case "openHat":
      addNoise(Math.max(0.2, p(inst, "hatDecay") * 5), "highpass", 7000);
      break;
    case "ride":
      addNoise(0.9, "highpass", 5000);
      addTone(520, 480, 0.5, "square");
      break;
    case "tom": {
      const base = midiToHz(pitch) * 0.5;
      addTone(base, base * 0.6, 0.35);
      break;
    }
  }

  setTimeout(() => nodes.forEach((n) => n.disconnect()), 2500);
}
