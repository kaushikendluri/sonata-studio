/**
 * Channel-strip graph construction.
 *
 * Deliberately shared between the live AudioContext and the OfflineAudioContext used
 * for export. If the two diverged, "what you hear" and "what you bounce" would drift
 * apart — the classic DAW bug. One builder, two contexts.
 *
 * Signal path per track:
 *
 *   sources ─► input ─► [fx1 ─► fx2 ─► …] ─► fader ─► panner ─► muteGain ─► (analyser) ─► out
 *                 │                            │
 *                 └── preFader sends ──┐       └── postFader sends ──┐
 *                                      ▼                             ▼
 *                                   target bus input             target bus input
 */

import type { Effect, ProjectDoc, Track } from "@/lib/types";
import { buildEffectNode, type EffectContext, type EffectNode } from "./effectNodes";

export interface ChannelStrip {
  trackId: string;
  input: GainNode;
  fader: GainNode;
  panner: StereoPannerNode;
  muteGain: GainNode;
  output: AudioNode;
  analyser: AnalyserNode | null;
  effects: Map<string, { effect: Effect; node: EffectNode }>;
  effectOrder: string[];
  sends: Map<string, GainNode>;
}

export const MASTER_ID = "master";

function makeStrip(
  ctx: BaseAudioContext,
  trackId: string,
  withAnalyser: boolean,
): ChannelStrip {
  const input = ctx.createGain();
  const fader = ctx.createGain();
  const panner = ctx.createStereoPanner();
  const muteGain = ctx.createGain();

  fader.connect(panner).connect(muteGain);

  let output: AudioNode = muteGain;
  let analyser: AnalyserNode | null = null;
  if (withAnalyser) {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.2;
    muteGain.connect(analyser);
    output = analyser;
  }

  return {
    trackId,
    input,
    fader,
    panner,
    muteGain,
    output,
    analyser,
    effects: new Map(),
    effectOrder: [],
    sends: new Map(),
  };
}

/** Rewire input ─► effects ─► fader to match `effects`, reusing live nodes where possible. */
function syncEffectChain(
  ctx: BaseAudioContext,
  strip: ChannelStrip,
  effects: Effect[],
  effectCtx: EffectContext,
) {
  const wantIds = effects.map((e) => e.id);
  const changed =
    wantIds.length !== strip.effectOrder.length ||
    wantIds.some((id, i) => id !== strip.effectOrder[i]) ||
    effects.some((e) => strip.effects.get(e.id)?.effect.type !== e.type) ||
    effects.some((e) => strip.effects.get(e.id)?.effect.enabled !== e.enabled);

  // Always push fresh parameter values; only rewire when topology actually changed.
  for (const e of effects) {
    let entry = strip.effects.get(e.id);
    if (!entry || entry.effect.type !== e.type) {
      entry?.node.dispose();
      entry = { effect: e, node: buildEffectNode(ctx, e) };
      strip.effects.set(e.id, entry);
    }
    entry.effect = e;
    entry.node.update(e, effectCtx);
  }

  // drop removed effects
  for (const [id, entry] of strip.effects) {
    if (!wantIds.includes(id)) {
      entry.node.dispose();
      strip.effects.delete(id);
    }
  }

  if (!changed) return;

  strip.input.disconnect();
  for (const [, entry] of strip.effects) entry.node.output.disconnect();

  let node: AudioNode = strip.input;
  for (const e of effects) {
    if (!e.enabled) continue;
    const entry = strip.effects.get(e.id);
    if (!entry) continue;
    node.connect(entry.node.input);
    node = entry.node.output;
  }
  node.connect(strip.fader);
  strip.effectOrder = wantIds;
}

export interface GraphOptions {
  /** analysers cost CPU and are useless offline */
  withAnalysers: boolean;
  /** where the master strip terminates */
  destination: AudioNode;
}

/**
 * Reconciles `strips` against the document. Safe to call on every doc change —
 * it mutates existing nodes rather than tearing the graph down, so audio keeps
 * flowing while the user edits.
 */
export function syncGraph(
  ctx: BaseAudioContext,
  strips: Map<string, ChannelStrip>,
  doc: ProjectDoc,
  opts: GraphOptions,
): void {
  const effectCtx: EffectContext = { bpm: doc.bpm };

  // ── master ───────────────────────────────────────────────────────────────
  let master = strips.get(MASTER_ID);
  if (!master) {
    master = makeStrip(ctx, MASTER_ID, opts.withAnalysers);
    master.output.connect(opts.destination);
    strips.set(MASTER_ID, master);
  }
  syncEffectChain(ctx, master, doc.masterEffects, effectCtx);
  master.fader.gain.value = doc.masterVolume;
  master.panner.pan.value = 0;
  master.muteGain.gain.value = 1;

  // ── tracks ───────────────────────────────────────────────────────────────
  const anySolo = doc.tracks.some((t) => t.soloed && t.kind !== "master");
  const wanted = new Set<string>([MASTER_ID]);

  for (const track of doc.tracks) {
    if (track.kind === "master") continue;
    wanted.add(track.id);
    let strip = strips.get(track.id);
    if (!strip) {
      strip = makeStrip(ctx, track.id, opts.withAnalysers);
      strips.set(track.id, strip);
    }
    syncEffectChain(ctx, strip, track.effects, effectCtx);
    applyMixState(strip, track, anySolo);
  }

  // ── routing (second pass: every strip now exists) ────────────────────────
  for (const track of doc.tracks) {
    if (track.kind === "master") continue;
    const strip = strips.get(track.id);
    if (!strip) continue;

    strip.output.disconnect();
    const targetId = resolveOutput(doc, track);
    const target = strips.get(targetId) ?? master;
    strip.output.connect(target.input);

    // sends
    const wantSendIds = new Set(track.sends.map((s) => s.id));
    for (const [id, node] of strip.sends) {
      if (!wantSendIds.has(id)) {
        node.disconnect();
        strip.sends.delete(id);
      }
    }
    for (const send of track.sends) {
      const targetStrip = strips.get(send.targetTrackId);
      if (!targetStrip || send.targetTrackId === track.id) continue;
      let node = strip.sends.get(send.id);
      if (!node) {
        node = ctx.createGain();
        strip.sends.set(send.id, node);
      }
      node.disconnect();
      node.gain.value = send.amount;
      (send.preFader ? strip.input : strip.panner).connect(node);
      node.connect(targetStrip.input);
    }
  }

  // ── remove strips for deleted tracks ─────────────────────────────────────
  for (const [id, strip] of strips) {
    if (wanted.has(id)) continue;
    disposeStrip(strip);
    strips.delete(id);
  }
}

/** Guards against routing cycles (bus A → bus B → bus A) by falling back to master. */
function resolveOutput(doc: ProjectDoc, track: Track): string {
  const seen = new Set<string>([track.id]);
  let current = track.outputId;
  while (current && current !== MASTER_ID) {
    if (seen.has(current)) return MASTER_ID;
    seen.add(current);
    const next = doc.tracks.find((t) => t.id === current);
    if (!next) return MASTER_ID;
    current = next.outputId;
  }
  return current ?? MASTER_ID;
}

export function applyMixState(strip: ChannelStrip, track: Track, anySolo: boolean) {
  const audible = track.soloed || (!anySolo && !track.muted);
  strip.fader.gain.value = track.volume;
  strip.panner.pan.value = Math.max(-1, Math.min(1, track.pan));
  strip.muteGain.gain.value = audible ? 1 : 0;
}

export function disposeStrip(strip: ChannelStrip) {
  for (const [, e] of strip.effects) e.node.dispose();
  for (const [, s] of strip.sends) s.disconnect();
  strip.input.disconnect();
  strip.fader.disconnect();
  strip.panner.disconnect();
  strip.muteGain.disconnect();
  strip.analyser?.disconnect();
}
