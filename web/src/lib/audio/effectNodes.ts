/**
 * Web Audio realizations of the effect definitions.
 *
 * Each builder returns an `EffectNode` with a single `input` and `output`, plus an
 * `update(effect, ctxInfo)` that re-applies parameters onto live AudioParams. We
 * update in place rather than rebuilding, so dragging a knob during playback does
 * not click or drop the audio.
 */

import type { Effect } from "@/lib/types";
import { num, str, syncToSeconds } from "./effects";

export interface EffectContext {
  bpm: number;
}

export interface EffectNode {
  input: AudioNode;
  output: AudioNode;
  update(effect: Effect, ctx: EffectContext): void;
  dispose(): void;
}

const dbToGain = (db: number) => Math.pow(10, db / 20);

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

  return {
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
    dispose() {
      comp.disconnect();
      makeup.disconnect();
    },
  };
}

/** Live gain reduction, for the compressor UI meter. -0 dB when not compressing. */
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
      // equal-power crossfade keeps perceived level steady across the mix knob
      set(wet.gain, Math.sin((mix * Math.PI) / 2), ctx);
      set(dry.gain, Math.cos((mix * Math.PI) / 2), ctx);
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

  return {
    input,
    output,
    update(e, c) {
      const sync = str(e, "sync");
      const synced = syncToSeconds(sync, c.bpm);
      const base = synced ?? num(e, "time");
      const spread = num(e, "spread");
      set(delayL.delayTime, Math.min(2.5, base), ctx);
      set(delayR.delayTime, Math.min(2.5, base * (1 + spread * 0.5)), ctx);
      const fb = num(e, "feedback");
      set(fbL.gain, fb, ctx);
      set(fbR.gain, fb, ctx);
      set(dampL.frequency, num(e, "damping"), ctx);
      set(dampR.frequency, num(e, "damping"), ctx);
      const mix = num(e, "mix");
      set(wet.gain, mix, ctx);
      set(dry.gain, 1 - mix * 0.3, ctx); // delay is an add, not a replace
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
    dispose() {
      g.disconnect();
    },
  };
}

/* ────────────────────────────── Stereo width ───────────────────────────── */

/**
 * Mid/side width. L/R -> M/S is done with gain nodes and an inverter, since
 * ChannelSplitter + arithmetic is the only portable way without an AudioWorklet.
 * Bass-mono is a low-pass on the side channel.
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
      return { input: g, output: g, update() {}, dispose: () => g.disconnect() };
    }
  }
}
