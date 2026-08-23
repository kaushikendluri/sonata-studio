/**
 * Offline bounce.
 *
 * Renders the project through the *same* graph builder the live engine uses, into an
 * OfflineAudioContext. The result is a real AudioBuffer, which is what export, the
 * mastering A/B, and post-render analysis all consume — so every number shown about a
 * bounce is measured from the actual bounce.
 */

import type { AudioClip, AutomationLane, MidiClip, ProjectDoc, Track } from "@/lib/types";
import { MASTER_ID, syncGraph, type ChannelStrip } from "./graph";
import { scheduleVoice } from "./instruments";
import { evaluateTargetValue, parseTarget } from "./automation";
import { isAutomatable } from "./effects";
import type { EffectContext, ParamTarget } from "./effectNodes";

export interface RenderOptions {
  /** null = whole project */
  range: { start: number; end: number } | null;
  sampleRate: number;
  /** extra time after the last event for reverb/delay tails */
  tail: number;
  /** exclude the master effect chain (used for the mastering "before" reference) */
  bypassMaster: boolean;
  /** render only these tracks (stem export); null = all */
  trackIds: string[] | null;
  onProgress?: (fraction: number) => void;
}

export const DEFAULT_RENDER: Omit<RenderOptions, "sampleRate"> = {
  range: null,
  tail: 2,
  bypassMaster: false,
  trackIds: null,
};

export function projectDuration(doc: ProjectDoc): number {
  let end = 0;
  for (const c of doc.clips) end = Math.max(end, c.start + c.duration);
  for (const s of doc.sections) end = Math.max(end, s.end);
  return end;
}

/** Automation is baked in by writing scheduled ramps at this rate. */
const AUTOMATION_RATE = 60;

export async function renderProject(
  doc: ProjectDoc,
  buffers: Map<string, AudioBuffer>,
  options: RenderOptions,
): Promise<AudioBuffer> {
  const start = options.range?.start ?? 0;
  const end = options.range?.end ?? projectDuration(doc);
  const duration = Math.max(0.05, end - start + options.tail);

  const frames = Math.ceil(duration * options.sampleRate);
  const ctx = new OfflineAudioContext(2, frames, options.sampleRate);

  const renderDoc: ProjectDoc = options.bypassMaster
    ? { ...doc, masterEffects: [] }
    : doc;

  const strips = new Map<string, ChannelStrip>();
  syncGraph(ctx, strips, renderDoc, { withAnalysers: false, destination: ctx.destination });

  const activeTracks = new Set(
    (options.trackIds ?? doc.tracks.map((t) => t.id)).filter(Boolean),
  );

  const anySolo = doc.tracks.some((t) => t.soloed && t.kind !== "master");

  // ── audio clips ────────────────────────────────────────────────────────
  for (const clip of doc.clips) {
    if (clip.kind !== "audio" || clip.muted) continue;
    if (!activeTracks.has(clip.trackId)) continue;
    const strip = strips.get(clip.trackId);
    if (!strip) continue;
    const buffer = buffers.get(clip.fileId);
    if (!buffer) continue;

    const clipEnd = clip.start + clip.duration;
    if (clipEnd <= start || clip.start >= end) continue;

    const playFrom = Math.max(clip.start, start);
    const playTo = Math.min(clipEnd, end);
    const rate = clip.playbackRate > 0 ? clip.playbackRate : 1;
    const intoClip = playFrom - clip.start;
    const offset = clip.offset + intoClip * rate;
    if (offset >= buffer.duration) continue;
    const sourceDur = Math.min((playTo - playFrom) * rate, buffer.duration - offset);
    if (sourceDur <= 0) continue;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    src.connect(g).connect(strip.input);

    const when = playFrom - start;
    scheduleClipEnvelope(g.gain, clip, when, sourceDur / rate, intoClip);
    src.start(when, offset, sourceDur);
  }

  // ── MIDI ───────────────────────────────────────────────────────────────
  for (const clip of doc.clips) {
    if (clip.kind !== "midi" || clip.muted) continue;
    if (!activeTracks.has(clip.trackId)) continue;
    const track = doc.tracks.find((t) => t.id === clip.trackId);
    if (!track?.instrument) continue;
    const strip = strips.get(track.id);
    if (!strip) continue;

    const midi = clip as MidiClip;
    const clipEnd = clip.start + clip.duration;
    for (const note of midi.notes) {
      const noteStart = clip.start + note.start;
      const noteEnd = Math.min(clipEnd, noteStart + note.duration);
      if (noteEnd <= start || noteStart >= end) continue;
      const when = Math.max(0, noteStart - start);
      scheduleVoice(
        ctx,
        strip.input,
        track.instrument,
        note.pitch,
        note.velocity * clip.gain,
        when,
        Math.max(when + 0.01, noteEnd - start),
      );
    }
  }

  // ── automation + static mix state ──────────────────────────────────────
  for (const track of doc.tracks) {
    const strip = strips.get(track.id);
    if (!strip) continue;
    const included = activeTracks.has(track.id);
    bakeAutomation(ctx, strip, track, doc, start, end, anySolo, included);
  }

  const master = strips.get(MASTER_ID);
  if (master) master.fader.gain.value = doc.masterVolume;

  if (options.onProgress) options.onProgress(0.05);
  const rendered = await ctx.startRendering();
  if (options.onProgress) options.onProgress(1);
  return rendered;
}

function scheduleClipEnvelope(
  gain: AudioParam,
  clip: AudioClip,
  when: number,
  duration: number,
  alreadyElapsed: number,
) {
  const g = Math.max(0, clip.gain);
  const fadeIn = Math.max(0, clip.fadeIn);
  const fadeOut = Math.max(0, clip.fadeOut);

  if (alreadyElapsed < fadeIn) {
    gain.setValueAtTime(g * (fadeIn > 0 ? alreadyElapsed / fadeIn : 1), when);
    gain.linearRampToValueAtTime(g, when + (fadeIn - alreadyElapsed));
  } else {
    gain.setValueAtTime(g, when);
  }
  if (fadeOut > 0) {
    const fadeStart = Math.max(when, when + duration - fadeOut);
    gain.setValueAtTime(g, fadeStart);
    gain.linearRampToValueAtTime(0.0001, when + duration);
  }
}

function bakeAutomation(
  ctx: BaseAudioContext,
  strip: ChannelStrip,
  track: Track,
  doc: ProjectDoc,
  start: number,
  end: number,
  anySolo: boolean,
  included: boolean,
) {
  const audible = included && (track.soloed || (!anySolo && !track.muted));
  const effectCtx: EffectContext = { bpm: doc.bpm };

  strip.muteGain.gain.value = audible ? 1 : 0;

  const volumeLane = track.automation.find((l) => l.target === "volume");
  const panLane = track.automation.find((l) => l.target === "pan");
  const effectLanes = track.automation.filter((l) => l.target.startsWith("effect:"));

  if (!volumeLane?.points.length) strip.fader.gain.value = track.volume;
  if (!panLane?.points.length) strip.panner.pan.value = track.pan;

  const steps = Math.ceil((end - start) * AUTOMATION_RATE);
  if (steps <= 0) return;

  /*
   * Effect parameters are bound to their real AudioParams and ramped on the audio
   * clock, exactly like volume and pan. Binding once outside the loop matters: `bind`
   * walks the effect's node graph, and doing that 60 times a second per parameter
   * would dominate render time on a long project.
   */
  const boundEffectLanes: { lane: AutomationLane; targets: ParamTarget[] }[] = [];
  for (const lane of effectLanes) {
    if (!lane.points.length) continue;
    const parsed = parseTarget(lane.target, track);
    if (!parsed?.effectId || !parsed.paramId) continue;
    const entry = strip.effects.get(parsed.effectId);
    if (!entry) continue;
    const targets = entry.node.bind(parsed.paramId, effectCtx);
    if (targets?.length) {
      boundEffectLanes.push({ lane, targets });
      // seed the parameter at its value at render start so the first ramp has an anchor
      const first = evaluateTargetValue(lane, track, start);
      if (first) {
        for (const t of targets) t.param.setValueAtTime(t.map(first.value), 0);
      }
    }
  }

  for (let i = 0; i <= steps; i++) {
    const tl = start + i / AUTOMATION_RATE;
    if (tl > end) break;
    const at = tl - start;

    if (volumeLane?.points.length) {
      const r = evaluateTargetValue(volumeLane, track, tl);
      if (r) strip.fader.gain.linearRampToValueAtTime(r.value, at);
    }
    if (panLane?.points.length) {
      const r = evaluateTargetValue(panLane, track, tl);
      if (r) strip.panner.pan.linearRampToValueAtTime(Math.max(-1, Math.min(1, r.value)), at);
    }
    for (const { lane, targets } of boundEffectLanes) {
      const r = evaluateTargetValue(lane, track, tl);
      if (!r) continue;
      for (const t of targets) {
        const v = t.map(r.value);
        if (Number.isFinite(v)) t.param.linearRampToValueAtTime(v, at);
      }
    }
  }
}

/**
 * Automation lanes a bounce cannot reproduce, as "Track: Parameter" strings.
 *
 * These are parameters with no AudioParam behind them (reverb size rebuilds an impulse
 * response; saturation drive rebuilds a WaveShaper curve). The UI does not let you
 * create such a lane any more, but a project saved before that check existed — or one
 * written by an older build — still can, so the export dialog checks and warns.
 */
export function unrenderableAutomation(doc: ProjectDoc): string[] {
  const out: string[] = [];
  for (const track of doc.tracks) {
    for (const lane of track.automation) {
      if (!lane.target.startsWith("effect:") || lane.points.length < 2) continue;
      const parsed = parseTarget(lane.target, track);
      if (!parsed?.effectType || !parsed.paramId) continue;
      if (!isAutomatable(parsed.effectType, parsed.paramId)) {
        out.push(`${track.name}: ${parsed.label}`);
      }
    }
  }
  return out;
}
