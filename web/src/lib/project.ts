/**
 * Project construction: factories, templates and derived queries.
 * Pure functions only — no persistence, no audio, so this is trivially testable.
 */

import { newId } from "./id";
import { createEffect } from "./audio/effects";
import { createInstrument } from "./audio/instruments";
import {
  SCHEMA_VERSION,
  TRACK_COLORS,
  type Clip,
  type ProjectDoc,
  type ProjectMeta,
  type Track,
  type TrackKind,
  type TrackRole,
} from "./types";

export const MASTER_TRACK_ID = "master";

export interface TemplateDef {
  id: string;
  name: string;
  description: string;
  bpm: number;
  keyTonic: number | null;
  keyMode: "major" | "minor" | null;
  timeSignature: { numerator: number; denominator: number };
  tracks: { name: string; kind: TrackKind; role: TrackRole; effects?: string[] }[];
}

export const TEMPLATES: TemplateDef[] = [
  {
    id: "blank",
    name: "Blank Project",
    description: "One audio track and a master. Nothing else assumed.",
    bpm: 120,
    keyTonic: null,
    keyMode: null,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [{ name: "Audio 1", kind: "audio", role: "generic" }],
  },
  {
    id: "song",
    name: "Song",
    description: "Drums, bass, keys, guitar and a lead vocal, routed through a mix bus.",
    bpm: 110,
    keyTonic: 0,
    keyMode: "major",
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [
      { name: "Drums", kind: "midi", role: "drums" },
      { name: "Bass", kind: "midi", role: "bass" },
      { name: "Keys", kind: "midi", role: "keys" },
      { name: "Guitar", kind: "audio", role: "guitar" },
      { name: "Lead Vocal", kind: "audio", role: "vocal", effects: ["eq", "compressor"] },
      { name: "Mix Bus", kind: "bus", role: "generic" },
    ],
  },
  {
    id: "beat",
    name: "Beat",
    description: "Kick, 808, drums and two synth layers at 140 BPM in a minor key.",
    bpm: 140,
    keyTonic: 6,
    keyMode: "minor",
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [
      { name: "Kick", kind: "midi", role: "drums" },
      { name: "808", kind: "midi", role: "bass" },
      { name: "Drums", kind: "midi", role: "drums" },
      { name: "Lead Synth", kind: "midi", role: "synth" },
      { name: "Pad", kind: "midi", role: "synth" },
    ],
  },
  {
    id: "vocal",
    name: "Vocal Session",
    description: "Lead, double and two harmony lanes with a shared reverb bus.",
    bpm: 100,
    keyTonic: null,
    keyMode: null,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [
      { name: "Lead Vocal", kind: "audio", role: "vocal", effects: ["eq", "compressor"] },
      { name: "Double", kind: "audio", role: "vocal" },
      { name: "Harmony L", kind: "audio", role: "vocal" },
      { name: "Harmony R", kind: "audio", role: "vocal" },
      { name: "Vocal Verb", kind: "bus", role: "fx", effects: ["reverb"] },
    ],
  },
  {
    id: "podcast",
    name: "Podcast",
    description: "Two hosts, a guest, music bed and a broadcast chain on the master.",
    bpm: 120,
    keyTonic: null,
    keyMode: null,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [
      { name: "Host A", kind: "audio", role: "vocal", effects: ["eq", "compressor"] },
      { name: "Host B", kind: "audio", role: "vocal", effects: ["eq", "compressor"] },
      { name: "Guest", kind: "audio", role: "vocal", effects: ["eq", "compressor"] },
      { name: "Music Bed", kind: "audio", role: "generic" },
    ],
  },
];

export function instrumentForRole(role: TrackRole) {
  if (role === "drums") return createInstrument("drum-kit");
  if (role === "bass") return createInstrument("bass-synth");
  return createInstrument("poly-synth");
}

export function createTrack(
  opts: Partial<Track> & { kind: TrackKind; name: string; order: number },
): Track {
  const kind = opts.kind;
  const role = opts.role ?? "generic";
  return {
    id: opts.id ?? newId("trk"),
    kind,
    role,
    name: opts.name,
    color: opts.color ?? TRACK_COLORS[opts.order % TRACK_COLORS.length],
    volume: opts.volume ?? 1,
    pan: opts.pan ?? 0,
    muted: opts.muted ?? false,
    soloed: opts.soloed ?? false,
    recordArmed: opts.recordArmed ?? false,
    height: opts.height ?? 88,
    outputId: opts.outputId ?? MASTER_TRACK_ID,
    effects: opts.effects ?? [],
    sends: opts.sends ?? [],
    instrument: opts.instrument ?? (kind === "midi" ? instrumentForRole(role) : null),
    automation: opts.automation ?? [],
    order: opts.order,
  };
}

export interface CreateProjectOptions {
  name: string;
  template: string;
  bpm?: number;
  keyTonic?: number | null;
  keyMode?: "major" | "minor" | null;
  timeSignature?: { numerator: number; denominator: number };
  sampleRate?: number;
}

export function createProject(opts: CreateProjectOptions): ProjectDoc {
  const template = TEMPLATES.find((t) => t.id === opts.template) ?? TEMPLATES[0];
  const now = Date.now();
  const bpm = opts.bpm ?? template.bpm;

  const tracks: Track[] = [];
  const busIds = new Map<string, string>();

  template.tracks.forEach((t, i) => {
    const track = createTrack({
      kind: t.kind,
      role: t.role,
      name: t.name,
      order: i,
      effects: (t.effects ?? []).map((type) => createEffect(type as never)),
    });
    if (t.kind === "bus") busIds.set(t.name, track.id);
    tracks.push(track);
  });

  // route musical tracks into the template's bus when it has one
  const mixBus = busIds.get("Mix Bus");
  if (mixBus) {
    for (const t of tracks) {
      if (t.kind !== "bus" && t.id !== mixBus) t.outputId = mixBus;
    }
  }
  // vocal template: give every vocal a send into the reverb bus
  const verbBus = busIds.get("Vocal Verb");
  if (verbBus) {
    for (const t of tracks) {
      if (t.role === "vocal") {
        t.sends.push({ id: newId("snd"), targetTrackId: verbBus, amount: 0.18, preFader: false });
      }
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    id: newId("prj"),
    name: opts.name.trim() || "Untitled Project",
    createdAt: now,
    updatedAt: now,
    template: template.id,
    status: "draft",
    favorite: false,
    archived: false,
    tags: [],

    bpm,
    timeSignature: opts.timeSignature ?? template.timeSignature,
    keyTonic: opts.keyTonic !== undefined ? opts.keyTonic : template.keyTonic,
    keyMode: opts.keyMode !== undefined ? opts.keyMode : template.keyMode,
    sampleRate: opts.sampleRate ?? 48000,

    tracks,
    clips: [],
    files: [],
    markers: [],
    sections: [],

    loopStart: 0,
    loopEnd: (60 / bpm) * 4 * 8, // 8 bars
    loopEnabled: false,
    metronome: false,
    countIn: false,

    masterEffects: [],
    masterVolume: 1,
  };
}

/* ─────────────────────────── derived queries ─────────────────────────── */

export function docDuration(doc: ProjectDoc): number {
  let end = 0;
  for (const c of doc.clips) end = Math.max(end, c.start + c.duration);
  for (const s of doc.sections) end = Math.max(end, s.end);
  for (const m of doc.markers) end = Math.max(end, m.time);
  return end;
}

export function toMeta(doc: ProjectDoc): ProjectMeta {
  return {
    id: doc.id,
    name: doc.name,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    favorite: doc.favorite,
    archived: doc.archived,
    status: doc.status,
    tags: doc.tags,
    template: doc.template,
    trackCount: doc.tracks.filter((t) => t.kind !== "master").length,
    durationSec: docDuration(doc),
    bpm: doc.bpm,
  };
}

export function clipsOnTrack(doc: ProjectDoc, trackId: string): Clip[] {
  return doc.clips.filter((c) => c.trackId === trackId);
}

export function trackById(doc: ProjectDoc, id: string): Track | undefined {
  return doc.tracks.find((t) => t.id === id);
}

export function clipById(doc: ProjectDoc, id: string): Clip | undefined {
  return doc.clips.find((c) => c.id === id);
}

export function fileById(doc: ProjectDoc, id: string) {
  return doc.files.find((f) => f.id === id);
}

/* ────────────────────────────── time helpers ─────────────────────────── */

export function secondsPerBeat(bpm: number) {
  return 60 / bpm;
}

export function secondsPerBar(doc: ProjectDoc) {
  return secondsPerBeat(doc.bpm) * doc.timeSignature.numerator;
}

export function timeToBarsBeats(doc: ProjectDoc, seconds: number) {
  const spb = secondsPerBeat(doc.bpm);
  const totalBeats = seconds / spb;
  const perBar = doc.timeSignature.numerator;
  const bar = Math.floor(totalBeats / perBar) + 1;
  const beat = Math.floor(totalBeats % perBar) + 1;
  const ticks = Math.floor(((totalBeats % 1) * 960) % 960);
  return { bar, beat, ticks };
}

export function formatBarsBeats(doc: ProjectDoc, seconds: number) {
  const { bar, beat, ticks } = timeToBarsBeats(doc, Math.max(0, seconds));
  return `${bar}.${beat}.${String(ticks).padStart(3, "0")}`;
}

export function formatTime(seconds: number, withMs = true) {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  if (!withMs) return `${m}:${String(sec).padStart(2, "0")}`;
  const ms = Math.floor((s % 1) * 1000);
  return `${m}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/** Nearest grid line, honouring the settings' grid division. */
export function snapTime(doc: ProjectDoc, seconds: number, division: number): number {
  if (division <= 0) return seconds;
  const step = secondsPerBeat(doc.bpm) / division;
  return Math.round(seconds / step) * step;
}
