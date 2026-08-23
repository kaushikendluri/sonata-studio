/**
 * AI Context Engine.
 *
 * Builds a structured, current description of the project that every AI call receives.
 * Two tiers, deliberately separated by cost:
 *
 *   buildContext(...)      — structural. Cheap (microseconds), always available:
 *                            tempo, key, tracks, clips, sections, selection, effects,
 *                            plus any measurements already computed at import time.
 *
 *   measureRange(...)      — acoustic. Renders the requested range offline through the
 *                            real mix graph and measures the result. Expensive (~0.1-1 s),
 *                            so it is requested explicitly by the analyses that need it.
 *
 * The hard rule: nothing in here is invented. If a measurement has not been taken, the
 * field is null and `unmeasured` lists why, so a provider can say "insufficient signal
 * information" instead of guessing.
 */

import type {
  Clip,
  FileAnalysis,
  MidiClip,
  ProjectDoc,
  Section,
  Track,
} from "@/lib/types";
import { keyName } from "@/lib/types";
import { docDuration, formatTime, secondsPerBar } from "@/lib/project";
import { EFFECT_DEFS, formatParam } from "@/lib/audio/effects";
import { renderProject } from "@/lib/audio/render";
import {
  bandSpectrum,
  clippedRatio,
  energyCurve,
  measureLoudness,
  measureTruePeak,
  peak,
  rms,
  stereoCorrelation,
  toDb,
  toMono,
} from "@/lib/audio/dsp";
import type { Selection } from "@/state/store";

/* ───────────────────────────── context shapes ──────────────────────────── */

export interface TrackContext {
  id: string;
  name: string;
  kind: Track["kind"];
  role: Track["role"];
  volumeDb: number;
  pan: number;
  muted: boolean;
  soloed: boolean;
  clipCount: number;
  /** total seconds of material on this track */
  contentSeconds: number;
  noteCount: number;
  effects: { id: string; type: string; enabled: boolean; summary: string }[];
  sendCount: number;
  automationTargets: string[];
  outputName: string;
  /** measurements inherited from the source files on this track, when available */
  sourceLoudness: { lufs: number | null; peakDb: number; crestDb: number } | null;
}

export interface SectionContext {
  id: string;
  name: string;
  start: number;
  end: number;
  label: string;
  /** which tracks have material inside this section */
  activeTrackNames: string[];
  /** clips overlapping the section */
  clipCount: number;
  /** relative arrangement density: active tracks / total tracks */
  density: number;
}

export interface SelectionContext {
  kind: "none" | "range" | "clips" | "tracks" | "notes";
  description: string;
  start: number | null;
  end: number | null;
  trackNames: string[];
  clipNames: string[];
  noteCount: number;
}

export interface ProjectContext {
  projectId: string;
  name: string;
  bpm: number;
  timeSignature: string;
  key: string;
  keyConfidence: "set-by-user" | "unset";
  sampleRate: number;
  durationSeconds: number;
  trackCount: number;
  clipCount: number;
  tracks: TrackContext[];
  sections: SectionContext[];
  markers: { name: string; time: number }[];
  selection: SelectionContext;
  masterEffects: { type: string; enabled: boolean; summary: string }[];
  masterVolumeDb: number;
  /** import-time measurements, per file */
  fileMeasurements: {
    name: string;
    lufs: number | null;
    truePeakDb: number | null;
    tempo: { bpm: number; confidence: number } | null;
    key: { name: string; confidence: number } | null;
  }[];
  /** explicit list of things we do NOT know */
  unmeasured: string[];
  generatedAt: number;
}

/* ───────────────────────────── build context ───────────────────────────── */

const dbOf = (linear: number) => (linear > 0 ? 20 * Math.log10(linear) : -Infinity);

export function buildContext(doc: ProjectDoc, selection: Selection): ProjectContext {
  const unmeasured: string[] = [];

  const tracks: TrackContext[] = doc.tracks
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((t) => {
      const clips = doc.clips.filter((c) => c.trackId === t.id);
      const noteCount = clips.reduce(
        (acc, c) => acc + (c.kind === "midi" ? (c as MidiClip).notes.length : 0),
        0,
      );
      const contentSeconds = clips.reduce((acc, c) => acc + c.duration, 0);

      // roll up source-file measurements for audio tracks
      const analyses = clips
        .filter((c): c is Extract<Clip, { kind: "audio" }> => c.kind === "audio")
        .map((c) => doc.files.find((f) => f.id === c.fileId)?.analysis)
        .filter((a): a is FileAnalysis => !!a);

      const sourceLoudness = analyses.length
        ? {
            lufs: average(analyses.map((a) => a.lufsIntegrated).filter((v): v is number => v !== null)),
            peakDb: Math.max(...analyses.map((a) => a.peakDb)),
            crestDb: average(analyses.map((a) => a.crestFactorDb)) ?? 0,
          }
        : null;

      if (t.kind === "audio" && clips.length > 0 && analyses.length === 0) {
        unmeasured.push(`${t.name}: source audio has not finished analysis`);
      }

      return {
        id: t.id,
        name: t.name,
        kind: t.kind,
        role: t.role,
        volumeDb: Number(dbOf(t.volume).toFixed(1)),
        pan: Number(t.pan.toFixed(2)),
        muted: t.muted,
        soloed: t.soloed,
        clipCount: clips.length,
        contentSeconds: Number(contentSeconds.toFixed(2)),
        noteCount,
        effects: t.effects.map((e) => ({
          id: e.id,
          type: e.type,
          enabled: e.enabled,
          summary: summarizeEffect(e.type, e.params),
        })),
        sendCount: t.sends.length,
        automationTargets: t.automation.filter((l) => l.points.length > 0).map((l) => l.target),
        outputName:
          doc.tracks.find((x) => x.id === t.outputId)?.name ?? "Master",
        sourceLoudness,
      };
    });

  const sections = doc.sections.map((s) => describeSection(doc, s));

  if (doc.sections.length === 0) {
    unmeasured.push("No sections are marked, so arrangement analysis is limited to raw clip layout");
  }
  if (doc.keyTonic === null) {
    unmeasured.push("Project key is not set");
  }

  return {
    projectId: doc.id,
    name: doc.name,
    bpm: doc.bpm,
    timeSignature: `${doc.timeSignature.numerator}/${doc.timeSignature.denominator}`,
    key: keyName(doc.keyTonic, doc.keyMode),
    keyConfidence: doc.keyTonic === null ? "unset" : "set-by-user",
    sampleRate: doc.sampleRate,
    durationSeconds: Number(docDuration(doc).toFixed(2)),
    trackCount: doc.tracks.length,
    clipCount: doc.clips.length,
    tracks,
    sections,
    markers: doc.markers.map((m) => ({ name: m.name, time: m.time })),
    selection: describeSelection(doc, selection),
    masterEffects: doc.masterEffects.map((e) => ({
      type: e.type,
      enabled: e.enabled,
      summary: summarizeEffect(e.type, e.params),
    })),
    masterVolumeDb: Number(dbOf(doc.masterVolume).toFixed(1)),
    fileMeasurements: doc.files.map((f) => ({
      name: f.name,
      lufs: f.analysis?.lufsIntegrated ?? null,
      truePeakDb: f.analysis?.truePeakDb ?? null,
      tempo: f.analysis?.tempo
        ? { bpm: f.analysis.tempo.bpm, confidence: f.analysis.tempo.confidence }
        : null,
      key: f.analysis?.key
        ? {
            name: keyName(f.analysis.key.tonic, f.analysis.key.mode),
            confidence: f.analysis.key.confidence,
          }
        : null,
    })),
    unmeasured,
    generatedAt: Date.now(),
  };
}

function average(v: number[]): number | null {
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

function describeSection(doc: ProjectDoc, s: Section): SectionContext {
  const overlapping = doc.clips.filter((c) => c.start < s.end && c.start + c.duration > s.start);
  const activeTrackIds = new Set(overlapping.map((c) => c.trackId));
  const musicalTracks = doc.tracks.filter((t) => t.kind === "audio" || t.kind === "midi");
  return {
    id: s.id,
    name: s.name,
    start: s.start,
    end: s.end,
    label: `${s.name} ${formatTime(s.start, false)}–${formatTime(s.end, false)}`,
    activeTrackNames: doc.tracks.filter((t) => activeTrackIds.has(t.id)).map((t) => t.name),
    clipCount: overlapping.length,
    density: musicalTracks.length ? activeTrackIds.size / musicalTracks.length : 0,
  };
}

function describeSelection(doc: ProjectDoc, sel: Selection): SelectionContext {
  const trackNames = doc.tracks.filter((t) => sel.trackIds.includes(t.id)).map((t) => t.name);
  const clips = doc.clips.filter((c) => sel.clipIds.includes(c.id));
  const clipNames = clips.map((c) => c.name);

  if (sel.range) {
    const section = doc.sections.find(
      (s) => Math.abs(s.start - sel.range!.start) < 0.05 && Math.abs(s.end - sel.range!.end) < 0.05,
    );
    return {
      kind: "range",
      description: section
        ? `${section.name} (${formatTime(sel.range.start, false)}–${formatTime(sel.range.end, false)})`
        : `time range ${formatTime(sel.range.start, false)}–${formatTime(sel.range.end, false)}`,
      start: sel.range.start,
      end: sel.range.end,
      trackNames,
      clipNames,
      noteCount: sel.noteIds.length,
    };
  }
  if (sel.noteIds.length) {
    return {
      kind: "notes",
      description: `${sel.noteIds.length} MIDI note${sel.noteIds.length > 1 ? "s" : ""}`,
      start: null,
      end: null,
      trackNames,
      clipNames,
      noteCount: sel.noteIds.length,
    };
  }
  if (clips.length) {
    const start = Math.min(...clips.map((c) => c.start));
    const end = Math.max(...clips.map((c) => c.start + c.duration));
    return {
      kind: "clips",
      description: `${clips.length} clip${clips.length > 1 ? "s" : ""}: ${clipNames.slice(0, 3).join(", ")}${clips.length > 3 ? "…" : ""}`,
      start,
      end,
      trackNames,
      clipNames,
      noteCount: 0,
    };
  }
  if (trackNames.length) {
    return {
      kind: "tracks",
      description: `track${trackNames.length > 1 ? "s" : ""} ${trackNames.join(", ")}`,
      start: null,
      end: null,
      trackNames,
      clipNames: [],
      noteCount: 0,
    };
  }
  return {
    kind: "none",
    description: "nothing selected",
    start: null,
    end: null,
    trackNames: [],
    clipNames: [],
    noteCount: 0,
  };
}

export function summarizeEffect(type: string, params: Record<string, unknown>): string {
  const def = EFFECT_DEFS[type as keyof typeof EFFECT_DEFS];
  if (!def) return type;
  const notable = def.params
    .filter((p) => {
      const v = params[p.id];
      return typeof v === "number" && Math.abs(v - p.default) > (p.max - p.min) * 0.02;
    })
    .slice(0, 4)
    .map((p) => `${p.label} ${formatParam(type as never, p.id, params[p.id] as number)}`);
  return notable.length ? notable.join(", ") : "at defaults";
}

/* ───────────────────────────── measured context ────────────────────────── */

export interface RangeMeasurement {
  start: number;
  end: number;
  trackId: string | null;
  /** null when the render produced no signal */
  lufs: number | null;
  shortTermMaxLufs: number | null;
  truePeakDb: number | null;
  peakDb: number;
  rmsDb: number;
  crestDb: number;
  loudnessRangeLu: number | null;
  stereoCorrelation: number | null;
  clippedRatio: number;
  spectrum: { centerHz: number; db: number }[];
  energyCurve: number[];
  energyCurveHz: number;
  /** true when the rendered range was effectively silent */
  silent: boolean;
  /** human-readable statement of what could not be measured */
  caveats: string[];
}

const MEASURE_RATE = 44100;

/**
 * Render a range through the real mix graph and measure the result.
 * `trackId` restricts the render to one track (soloing it for measurement purposes),
 * which is how per-track and masking analyses get isolated signal.
 */
export async function measureRange(
  doc: ProjectDoc,
  buffers: Map<string, AudioBuffer>,
  start: number,
  end: number,
  trackId: string | null = null,
): Promise<RangeMeasurement> {
  const caveats: string[] = [];
  const clampedEnd = Math.max(start + 0.05, end);

  if (clampedEnd - start < 0.4) {
    caveats.push("Range is shorter than 400 ms — gated loudness (LUFS) needs at least one 400 ms block.");
  }

  const rendered = await renderProject(doc, buffers, {
    range: { start, end: clampedEnd },
    sampleRate: MEASURE_RATE,
    tail: 0,
    bypassMaster: false,
    trackIds: trackId ? [trackId] : null,
  });

  const channels: Float32Array[] = [];
  for (let c = 0; c < rendered.numberOfChannels; c++) {
    channels.push(rendered.getChannelData(c));
  }
  const mono = toMono(channels);
  const peakLinear = Math.max(...channels.map(peak));
  const rmsLinear = rms(mono);

  if (peakLinear < 1e-5) {
    return {
      start,
      end: clampedEnd,
      trackId,
      lufs: null,
      shortTermMaxLufs: null,
      truePeakDb: null,
      peakDb: -100,
      rmsDb: -100,
      crestDb: 0,
      loudnessRangeLu: null,
      stereoCorrelation: null,
      clippedRatio: 0,
      spectrum: [],
      energyCurve: [],
      energyCurveHz: 20,
      silent: true,
      caveats: [...caveats, "This range rendered silent — nothing audible to measure."],
    };
  }

  const loudness = measureLoudness(channels, MEASURE_RATE);
  if (loudness.integrated === null) {
    caveats.push("Integrated loudness unavailable: the range is too short or below the -70 LUFS absolute gate.");
  }

  const { curve, hz } = energyCurve(mono, MEASURE_RATE, 20);
  const peakDb = toDb(peakLinear);
  const rmsDb = toDb(rmsLinear);

  // true peak is O(n·192); cap the window so measurement stays interactive
  const tpFrames = Math.min(mono.length, MEASURE_RATE * 30);
  const truePeakDb =
    tpFrames > MEASURE_RATE * 0.1
      ? measureTruePeak(channels.map((c) => c.subarray(0, tpFrames)))
      : null;
  if (truePeakDb !== null && tpFrames < mono.length) {
    caveats.push("True peak measured over the first 30 s of the range.");
  }

  return {
    start,
    end: clampedEnd,
    trackId,
    lufs: loudness.integrated,
    shortTermMaxLufs: loudness.shortTermMax,
    truePeakDb,
    peakDb,
    rmsDb,
    crestDb: peakDb - rmsDb,
    loudnessRangeLu: loudness.rangeLu,
    stereoCorrelation: channels.length >= 2 ? stereoCorrelation(channels[0], channels[1]) : null,
    clippedRatio: clippedRatio(channels),
    spectrum: bandSpectrum(mono, MEASURE_RATE),
    energyCurve: curve,
    energyCurveHz: hz,
    silent: false,
    caveats,
  };
}

/* ────────────────────────── prompt serialization ───────────────────────── */

/**
 * Compact text rendering of the context, for providers that take a text prompt.
 * Deterministic ordering so the digest hash is stable for identical project states.
 */
export function contextToPrompt(ctx: ProjectContext): string {
  const lines: string[] = [];
  lines.push(`PROJECT: ${ctx.name}`);
  lines.push(`TEMPO: ${ctx.bpm} BPM   TIME SIGNATURE: ${ctx.timeSignature}   KEY: ${ctx.key}${ctx.keyConfidence === "unset" ? " (not set)" : ""}`);
  lines.push(`LENGTH: ${formatTime(ctx.durationSeconds, false)}   SAMPLE RATE: ${ctx.sampleRate} Hz`);
  lines.push("");

  lines.push(`TRACKS (${ctx.tracks.length}):`);
  for (const t of ctx.tracks) {
    const flags = [
      t.muted ? "MUTED" : null,
      t.soloed ? "SOLO" : null,
      t.pan !== 0 ? `pan ${t.pan > 0 ? "R" : "L"}${Math.round(Math.abs(t.pan) * 100)}` : null,
    ].filter(Boolean);
    lines.push(
      `  ${t.name} [${t.kind}/${t.role}] ${t.volumeDb.toFixed(1)} dB` +
        `${flags.length ? ` (${flags.join(", ")})` : ""}` +
        ` — ${t.clipCount} clip(s)${t.noteCount ? `, ${t.noteCount} notes` : ""} → ${t.outputName}`,
    );
    for (const e of t.effects) {
      lines.push(`      fx: ${e.type}${e.enabled ? "" : " (bypassed)"} — ${e.summary}`);
    }
    if (t.sourceLoudness?.lufs != null) {
      lines.push(`      source: ${t.sourceLoudness.lufs.toFixed(1)} LUFS, crest ${t.sourceLoudness.crestDb.toFixed(1)} dB`);
    }
    if (t.automationTargets.length) {
      lines.push(`      automation: ${t.automationTargets.join(", ")}`);
    }
  }
  lines.push("");

  if (ctx.sections.length) {
    lines.push("SECTIONS:");
    for (const s of ctx.sections) {
      lines.push(`  ${s.label} — ${s.activeTrackNames.length} active track(s), density ${(s.density * 100).toFixed(0)}%`);
    }
    lines.push("");
  }

  if (ctx.masterEffects.length) {
    lines.push("MASTER CHAIN:");
    for (const e of ctx.masterEffects) {
      lines.push(`  ${e.type}${e.enabled ? "" : " (bypassed)"} — ${e.summary}`);
    }
    lines.push("");
  }

  lines.push(`CURRENT SELECTION: ${ctx.selection.description}`);
  lines.push("");

  const measured = ctx.fileMeasurements.filter((f) => f.lufs !== null || f.tempo);
  if (measured.length) {
    lines.push("SOURCE FILE MEASUREMENTS:");
    for (const f of measured) {
      const bits: string[] = [];
      if (f.lufs !== null) bits.push(`${f.lufs.toFixed(1)} LUFS`);
      if (f.truePeakDb !== null) bits.push(`${f.truePeakDb.toFixed(1)} dBTP`);
      if (f.tempo) bits.push(`tempo ${f.tempo.bpm.toFixed(1)} (conf ${(f.tempo.confidence * 100).toFixed(0)}%)`);
      if (f.key) bits.push(`key ${f.key.name} (conf ${(f.key.confidence * 100).toFixed(0)}%)`);
      lines.push(`  ${f.name}: ${bits.join(", ")}`);
    }
    lines.push("");
  }

  if (ctx.unmeasured.length) {
    lines.push("NOT MEASURED (do not speculate about these):");
    for (const u of ctx.unmeasured) lines.push(`  - ${u}`);
  }

  return lines.join("\n");
}

/** Short stable hash of the serialized context, stored on every chat message. */
export function digestContext(ctx: ProjectContext): string {
  const text = contextToPrompt(ctx);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** The range the user most plausibly means right now. */
export function focusRange(doc: ProjectDoc, sel: Selection, position: number): { start: number; end: number; label: string } {
  if (sel.range) {
    const section = doc.sections.find(
      (s) => Math.abs(s.start - sel.range!.start) < 0.05 && Math.abs(s.end - sel.range!.end) < 0.05,
    );
    return { start: sel.range.start, end: sel.range.end, label: section?.name ?? "selected range" };
  }
  const clips = doc.clips.filter((c) => sel.clipIds.includes(c.id));
  if (clips.length) {
    return {
      start: Math.min(...clips.map((c) => c.start)),
      end: Math.max(...clips.map((c) => c.start + c.duration)),
      label: clips.length === 1 ? clips[0].name : `${clips.length} clips`,
    };
  }
  const containing = doc.sections.find((s) => position >= s.start && position < s.end);
  if (containing) return { start: containing.start, end: containing.end, label: containing.name };

  if (doc.loopEnabled && doc.loopEnd > doc.loopStart) {
    return { start: doc.loopStart, end: doc.loopEnd, label: "loop range" };
  }
  const total = docDuration(doc);
  if (total > 0) return { start: 0, end: total, label: "whole project" };
  return { start: 0, end: secondsPerBar(doc) * 8, label: "empty project" };
}
