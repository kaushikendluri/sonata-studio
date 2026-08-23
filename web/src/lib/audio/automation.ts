/**
 * Automation lane evaluation.
 *
 * Lanes store normalized 0..1 values so a lane survives its target's range changing
 * (e.g. swapping an EQ band type). Denormalization happens at read time using the
 * parameter schema.
 */

import type { AutomationLane, Effect, EffectType, Track } from "@/lib/types";
import { normToParam, paramDef, paramToNorm } from "./effects";

export interface AutomationTarget {
  kind: "volume" | "pan" | "effect";
  label: string;
  effectId?: string;
  paramId?: string;
  effectType?: EffectType;
}

export function parseTarget(target: string, track: Track): AutomationTarget | null {
  if (target === "volume") return { kind: "volume", label: "Volume" };
  if (target === "pan") return { kind: "pan", label: "Pan" };
  const m = /^effect:([^:]+):(.+)$/.exec(target);
  if (!m) return null;
  const effect = track.effects.find((e) => e.id === m[1]);
  if (!effect) return null;
  const def = paramDef(effect.type, m[2]);
  if (!def) return null;
  return {
    kind: "effect",
    label: def.label,
    effectId: effect.id,
    paramId: m[2],
    effectType: effect.type,
  };
}

export function effectTargetId(effectId: string, paramId: string) {
  return `effect:${effectId}:${paramId}`;
}

/** Normalized value of a lane at `time`, or null when the lane has no points. */
export function evaluateLane(lane: AutomationLane, time: number): number | null {
  const pts = lane.points;
  if (pts.length === 0) return null;
  if (pts.length === 1) return pts[0].value;

  // points are kept sorted by `sortAutomation`
  if (time <= pts[0].time) return pts[0].value;
  const last = pts[pts.length - 1];
  if (time >= last.time) return last.value;

  let lo = 0;
  let hi = pts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].time <= time) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[hi];
  if (a.curve === "hold") return a.value;
  const span = b.time - a.time;
  if (span <= 0) return b.value;
  const t = (time - a.time) / span;
  return a.value + (b.value - a.value) * t;
}

export function sortAutomation(lane: AutomationLane) {
  lane.points.sort((x, y) => x.time - y.time);
}

/** Real value for a lane at `time`, denormalized against its target's schema. */
export function evaluateTargetValue(
  lane: AutomationLane,
  track: Track,
  time: number,
): { target: AutomationTarget; value: number } | null {
  const target = parseTarget(lane.target, track);
  if (!target) return null;
  const norm = evaluateLane(lane, time);
  if (norm === null) return null;

  switch (target.kind) {
    case "volume":
      // fader range: 0 .. +6 dB, curved so the top half of the throw is useful
      return { target, value: Math.pow(norm, 2) * 2 };
    case "pan":
      return { target, value: norm * 2 - 1 };
    case "effect": {
      const def = paramDef(target.effectType!, target.paramId!);
      if (!def) return null;
      return { target, value: normToParam(def, norm) };
    }
  }
}

/** Inverse of the above — used when the user drags a control on an automated lane. */
export function normalizeForTarget(
  target: AutomationTarget,
  value: number,
  effect?: Effect,
): number {
  switch (target.kind) {
    case "volume":
      return Math.sqrt(Math.max(0, Math.min(2, value)) / 2);
    case "pan":
      return (Math.max(-1, Math.min(1, value)) + 1) / 2;
    case "effect": {
      const type = target.effectType ?? effect?.type;
      if (!type || !target.paramId) return 0;
      const def = paramDef(type, target.paramId);
      return def ? paramToNorm(def, value) : 0;
    }
  }
}
