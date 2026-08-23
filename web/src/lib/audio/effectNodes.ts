/**
 * Web Audio realizations of the effect definitions.
 *
 * Each builder returns an `EffectNode` with a single `input` and `output`, plus:
 *
 *   update(effect, ctx)   re-applies parameters onto live AudioParams. We update in
 *                         place rather than rebuilding, so dragging a knob during
 *                         playback does not click or drop the audio.
 *
 *   bind(paramId)         exposes the *actual* AudioParam(s) behind a parameter, so
 *                         automation can be scheduled on the audio clock instead of
 *                         being written at control rate. This is what makes effect
 *                         automation render correctly in an offline bounce.
 *
 * Some parameters have no AudioParam behind them — saturation drive rebuilds a
 * WaveShaper curve, reverb size rebuilds an impulse response. Those return `null` from
 * `bind`, are marked `automatable: false` in the schema, and the UI does not offer to
 * automate them. That is a real limitation of the node graph, surfaced rather than
 * papered over.
 */

import type { Effect } from "@/lib/types";
import { num, str, syncToSeconds } from "./effects";

export interface EffectContext {
  bpm: number;
}

/**
 * One parameter can drive several AudioParams (a stereo delay's two damping filters, a
 * dry/wet pair), and the schema value is not always what the AudioParam wants (dB vs
 * linear gain), hence the mapping function.
 */
export interface ParamTarget {
  param: AudioParam;
  map: (value: number) => number;
}

export interface EffectNode {
  input: AudioNode;
  output: AudioNode;
  update(effect: Effect, ctx: EffectContext): void;
  /** AudioParams behind a schema parameter, or null when it cannot be automated. */
  bind(paramId: string, ctx: EffectContext): ParamTarget[] | null;
  dispose(): void;
}

const dbToGain = (db: number) => Math.pow(10, db / 20);
const identity = (v: number) => v;
/** equal-power wet/dry pair, so a mix sweep holds perceived level */
const wetOf = (mix: number) => Math.sin((Math.max(0, Math.min(1, mix)) * Math.PI) / 2);
const dryOf = (mix: number) => Math.cos((Math.max(0, Math.min(1, mix)) * Math.PI) / 2);

/** Ramp instead of stepping, so parameter moves never click. */
function set(param: AudioParam, value: number, ctx: BaseAudioContext, time = 0.02) {
  if (!Number.isFinite(value)) return;
  const now = ctx.currentTime;
  try {
    param.cancelScheduledValues(now);
    param.setTargetAtTime(value, now, Math.max(0.005, time / 3));
  } catch {
    param.value = value;
  }
}

const target = (param: AudioParam, map: (v: number) => number = identity): ParamTarget => ({
  param,
  map,
});

/* ─────────────────────────────────── EQ ─────────────────────────────────── */

function buildEq(ctx: BaseAudioContext): EffectNode {
  const low = ctx.createBiquadFilter();
  const mid = ctx.createBiquadFilter();
  const high = ctx.createBiquadFilter();
  low.connect(mid).connect(high);
  mid.type = "peaking";

  return {
    input: low,
    output: high,
    update(e) {
      low.type = str(e, "lowType") as BiquadFilterType;
      high.type = str(e, "highType") as BiquadFilterType;
      set(low.frequency, num(e, "lowFreq"), ctx);
      set(low.gain, low.type === "highpass" ? 0 : num(e, "lowGain"), ctx);
      set(low.Q, num(e, "lowQ"), ctx);
      set(mid.frequency, num(e, "midFreq"), ctx);
      set(mid.gain, num(e, "midGain"), ctx);
      set(mid.Q, num(e, "midQ"), ctx);
      set(high.frequency, num(e, "highFreq"), ctx);
      set(high.gain, high.type === "lowpass" ? 0 : num(e, "highGain"), ctx);
      set(high.Q, num(e, "highQ"), ctx);
    },
    bind(paramId) {
      switch (paramId) {
        case "lowFreq": return [target(low.frequency)];
        case "lowGain": return [target(low.gain)];
        case "lowQ": return [target(low.Q)];
        case "midFreq": return [target(mid.frequency)];
        case "midGain": return [target(mid.gain)];
        case "midQ": return [target(mid.Q)];
        case "highFreq": return [target(high.frequency)];
        case "highGain": return [target(high.gain)];
        case "highQ": return [target(high.Q)];
        default: return null;
      }
    },
    dispose() {
      low.disconnect();
      mid.disconnect();
      high.disconnect();
    },
  };
}

/* ────────────────────────────── Compressor ──────────────────────────────── */

function buildCompressor(ctx: BaseAudioContext): EffectNode {
  const comp = ctx.createDynamicsCompressor();
  const makeup = ctx.createGain();
  comp.connect(makeup);

  const node: EffectNode = {
    input: comp,
    output: makeup,
    update(e) {
      set(comp.threshold, num(e, "threshold"), ctx);
      set(comp.ratio, num(e, "ratio"), ctx);
      set(comp.attack, num(e, "attack"), ctx, 0.01);
      set(comp.release, num(e, "release"), ctx, 0.01);
      set(comp.knee, num(e, "knee"), ctx);
      set(makeup.gain, dbToGain(num(e, "makeup")), ctx);
    },
    bind(paramId) {
      switch (paramId) {
        case "threshold": return [target(comp.threshold)];
        case "ratio": return [target(comp.ratio)];
        case "attack": return [target(comp.attack)];
        case "release": return [target(comp.release)];
        case "knee": return [target(comp.knee)];
        case "makeup": return [target(makeup.gain, dbToGain)];
        default: return null;
      }
    },
    dispose() {
      comp.disconnect();
      makeup.disconnect();
    },
  };

  // expose the raw node so the UI can read live gain reduction
  (node as unknown as { _comp: DynamicsCompressorNode })._comp = comp;
  return node;
}

/** Live gain reduction in dB, for the compressor UI meter. 0 when not compressing. */
export function compressorReduction(node: EffectNode): number | null {
  const n = (node as unknown as { _comp?: DynamicsCompressorNode })._comp;
  return n ? n.reduction : null;
}

/* ─────────────────────────────── Reverb ─────────────────────────────────── */

/**
 * Procedural impulse response: exponentially decaying noise, low-passed
 * progressively over time so the tail darkens the way a real room does.
 */
function makeImpulse(
  ctx: BaseAudioContext,
  seconds: number,
  decay: number,
  dampingHz: number,
): AudioBuffer {
  const rate = ctx.sampleRate;
  const len = Math.max(1, Math.floor(seconds * rate));
  const buf = ctx.createBuffer(2, len, rate);
  // one-pole coefficient for the damping filter
  const coef = Math.exp((-2 * Math.PI * dampingHz) / rate);

  for (let c = 0; c < 2; c++) {
    const data = buf.getChannelData(c);
    let z = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const white = Math.random() * 2 - 1;
      z = white * (1 - coef) + z * coef;
      // extra damping as the tail progresses
      const env = Math.pow(1 - t, decay);
      data[i] = z * env;
    }
    // short fade-in avoids a click at the head of the IR
    const fade = Math.min(len, Math.floor(rate * 0.002));
    for (let i = 0; i < fade; i++) data[i] *= i / fade;
  }
  return buf;
}

function buildReverb(ctx: BaseAudioContext): EffectNode {
  const input = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const predelay = ctx.createDelay(0.5);
  const conv = ctx.createConvolver();
  const output = ctx.createGain();

  input.connect(dry).connect(output);
  input.connect(predelay).connect(conv).connect(wet).connect(output);

  let irKey = "";

  return {
    input,
    output,
    update(e) {
      const size = num(e, "size");
      const decay = num(e, "decay");
      const damping = num(e, "damping");
      const key = `${size.toFixed(2)}|${decay.toFixed(2)}|${Math.round(damping)}`;
      if (key !== irKey) {
        irKey = key;
        conv.buffer = makeImpulse(ctx, size, decay, damping);
      }
      set(predelay.delayTime, num(e, "predelay"), ctx);
      const mix = num(e, "mix");
      set(wet.gain, wetOf(mix), ctx);
      set(dry.gain, dryOf(mix), ctx);
    },
    bind(paramId) {
      switch (paramId) {
        case "predelay": return [target(predelay.delayTime)];
        case "mix": return [target(wet.gain, wetOf), target(dry.gain, dryOf)];
        // size / decay / damping rebuild the impulse response — no AudioParam exists
        default: return null;
      }
    },
    dispose() {
      [input, dry, wet, predelay, conv, output].forEach((n) => n.disconnect());
    },
  };
}

/* ──────────────────────────────── Delay ────────────────────────────────── */

function buildDelay(ctx: BaseAudioContext): EffectNode {
  const input = ctx.createGain();
  const dry = ctx.createGain();
  const output = ctx.createGain();
  const splitToStereo = ctx.createChannelMerger(2);

  const delayL = ctx.createDelay(2.5);
  const delayR = ctx.createDelay(2.5);
  const fbL = ctx.createGain();
  const fbR = ctx.createGain();
  const dampL = ctx.createBiquadFilter();
  const dampR = ctx.createBiquadFilter();
  dampL.type = "lowpass";
  dampR.type = "lowpass";
  const wet = ctx.createGain();

  input.connect(dry).connect(output);
  input.connect(delayL);
  input.connect(delayR);

  // cross-coupled feedback: gives a natural ping-pong widening
  delayL.connect(dampL).connect(fbL).connect(delayR);
  delayR.connect(dampR).connect(fbR).connect(delayL);

  delayL.connect(splitToStereo, 0, 0);
  delayR.connect(splitToStereo, 0, 1);
  splitToStereo.connect(wet).connect(output);

  // remembered so `bind("time")` can reproduce the L/R spread
  let currentSpread = 0.3;

  return {
    input,
    output,
    update(e, c) {
      const sync = str(e, "sync");
      const synced = syncToSeconds(sync, c.bpm);
      const base = synced ?? num(e, "time");
      currentSpread = num(e, "spread");
      set(delayL.delayTime, Math.min(2.5, base), ctx);
      set(delayR.delayTime, Math.min(2.5, base * (1 + currentSpread * 0.5)), ctx);
      const fb = num(e, "feedback");
      set(fbL.gain, fb, ctx);
      set(fbR.gain, fb, ctx);
      set(dampL.frequency, num(e, "damping"), ctx);
      set(dampR.frequency, num(e, "damping"), ctx);
      const mix = num(e, "mix");
      set(wet.gain, mix, ctx);
      set(dry.gain, 1 - mix * 0.3, ctx); // delay is an add, not a replace
    },
    bind(paramId) {
      switch (paramId) {
        case "time":
          return [
            target(delayL.delayTime, (v) => Math.min(2.5, v)),
            target(delayR.delayTime, (v) => Math.min(2.5, v * (1 + currentSpread * 0.5))),
          ];
        case "feedback":
          return [target(fbL.gain), target(fbR.gain)];
        case "damping":
          return [target(dampL.frequency), target(dampR.frequency)];
        case "mix":
          return [target(wet.gain), target(dry.gain, (v) => 1 - v * 0.3)];
        // spread re-derives the right-channel delay time; automate `time` instead
        default:
          return null;
      }
    },
    dispose() {
      [input, dry, output, splitToStereo, delayL, delayR, fbL, fbR, dampL, dampR, wet].forEach(
        (n) => n.disconnect(),
      );
    },
  };
}

/* ────────────────────────────── Saturation ─────────────────────────────── */

const CURVE_SIZE = 2048;

function makeCurve(character: string, driveDb: number): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(CURVE_SIZE);
  const k = dbToGain(driveDb);
  for (let i = 0; i < CURVE_SIZE; i++) {
    const x = (i / (CURVE_SIZE - 1)) * 2 - 1;
    const xd = x * k;
    let y: number;
    switch (character) {
      case "tube":
        // asymmetric — adds second-order harmonics like a single-ended stage
        y = xd >= 0 ? Math.tanh(xd) : Math.tanh(xd * 0.7) * 0.85;
        break;
      case "hard":
        y = Math.max(-1, Math.min(1, xd));
        break;
      case "tape":
      default:
        y = Math.tanh(xd);
        break;
    }
    // normalize so raising drive doesn't just raise level
    curve[i] = y / Math.max(1e-6, Math.tanh(k));
  }
  return curve;
}

function buildSaturation(ctx: BaseAudioContext): EffectNode {
  const input = ctx.createGain();
  const dry = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.oversample = "4x";
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  const wet = ctx.createGain();
  const out = ctx.createGain();

  input.connect(dry).connect(out);
  input.connect(shaper).connect(tone).connect(wet).connect(out);

  let curveKey = "";

  return {
    input,
    output: out,
    update(e) {
      const character = str(e, "character");
      const drive = num(e, "drive");
      const key = `${character}|${drive.toFixed(1)}`;
      if (key !== curveKey) {
        curveKey = key;
        shaper.curve = makeCurve(character, drive);
      }
      set(tone.frequency, num(e, "tone"), ctx);
      const mix = num(e, "mix");
      set(wet.gain, mix, ctx);
      set(dry.gain, 1 - mix, ctx);
      set(out.gain, dbToGain(num(e, "output")), ctx);
    },
    bind(paramId) {
      switch (paramId) {
        case "tone": return [target(tone.frequency)];
        case "output": return [target(out.gain, dbToGain)];
        case "mix": return [target(wet.gain), target(dry.gain, (v) => 1 - v)];
        // drive rebuilds the WaveShaper curve — no AudioParam exists
        default: return null;
      }
    },
    dispose() {
      [input, dry, shaper, tone, wet, out].forEach((n) => n.disconnect());
    },
  };
}

/* ─────────────────────────────── Gain trim ─────────────────────────────── */

function buildGain(ctx: BaseAudioContext): EffectNode {
  const g = ctx.createGain();
  return {
    input: g,
    output: g,
    update(e) {
      set(g.gain, dbToGain(num(e, "gain")), ctx);
    },
    bind(paramId) {
      return paramId === "gain" ? [target(g.gain, dbToGain)] : null;
    },
    dispose() {
      g.disconnect();
    },
  };
}

/* ────────────────────────────── Stereo width ───────────────────────────── */

/**
 * Mid/side width. L/R -> M/S is done with gain nodes and an inverter, since
 * ChannelSplitter + arithmetic is the only portable way without an AudioWorklet.
 * Bass-mono is a high-pass on the side channel.
 */
function buildWidth(ctx: BaseAudioContext): EffectNode {
  const input = ctx.createGain();
  const splitter = ctx.createChannelSplitter(2);
  const merger = ctx.createChannelMerger(2);
  const output = ctx.createGain();

  // mid = (L+R)/2 ; side = (L-R)/2
  const midSum = ctx.createGain();
  midSum.gain.value = 0.5;
  const sideSum = ctx.createGain();
  sideSum.gain.value = 0.5;
  const invR = ctx.createGain();
  invR.gain.value = -1;

  const sideWidth = ctx.createGain();
  const sideHp = ctx.createBiquadFilter();
  sideHp.type = "highpass";
  sideHp.frequency.value = 0;

  input.connect(splitter);
  splitter.connect(midSum, 0);
  splitter.connect(midSum, 1);
  splitter.connect(sideSum, 0);
  splitter.connect(invR, 1);
  invR.connect(sideSum);

  sideSum.connect(sideHp).connect(sideWidth);

  // L = M + S ; R = M - S
  const invSide = ctx.createGain();
  invSide.gain.value = -1;
  sideWidth.connect(invSide);

  midSum.connect(merger, 0, 0);
  sideWidth.connect(merger, 0, 0);
  midSum.connect(merger, 0, 1);
  invSide.connect(merger, 0, 1);

  merger.connect(output);

  return {
    input,
    output,
    update(e) {
      set(sideWidth.gain, num(e, "width"), ctx);
      const bassMono = num(e, "bassMono");
      set(sideHp.frequency, bassMono <= 0 ? 0 : bassMono, ctx);
    },
    bind(paramId) {
      switch (paramId) {
        case "width": return [target(sideWidth.gain)];
        case "bassMono": return [target(sideHp.frequency, (v) => (v <= 0 ? 0 : v))];
        default: return null;
      }
    },
    dispose() {
      [
        input,
        splitter,
        merger,
        output,
        midSum,
        sideSum,
        invR,
        sideWidth,
        sideHp,
        invSide,
      ].forEach((n) => n.disconnect());
    },
  };
}

/* ──────────────────────────────── Factory ──────────────────────────────── */

export function buildEffectNode(ctx: BaseAudioContext, effect: Effect): EffectNode {
  switch (effect.type) {
    case "eq":
      return buildEq(ctx);
    case "compressor":
      return buildCompressor(ctx);
    case "reverb":
      return buildReverb(ctx);
    case "delay":
      return buildDelay(ctx);
    case "saturation":
      return buildSaturation(ctx);
    case "gain":
      return buildGain(ctx);
    case "width":
      return buildWidth(ctx);
    default: {
      const g = ctx.createGain();
      return {
        input: g,
        output: g,
        update() {},
        bind: () => null,
        dispose: () => g.disconnect(),
      };
    }
  }
}
