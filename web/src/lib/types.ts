/**
 * Domain model for the studio.
 *
 * Design rules:
 *  - `ProjectDoc` is the ONLY persisted, undoable, AI-visible representation of a project.
 *  - Everything in it is plain JSON (structuredClone-able). No class instances, no
 *    AudioBuffers, no DOM refs. Binary audio lives in the blob store, keyed by AudioFile.id.
 *  - Transient runtime state (playhead position, meter levels, selection) lives in the
 *    Zustand store OUTSIDE the doc, so moving a fader does not create an undo entry
 *    and playback does not dirty the save file.
 *
 * Time convention: everything musical is stored in SECONDS at the project's tempo map
 * origin. Bars/beats are derived. This keeps clip edits stable when BPM changes and lets
 * us add a real tempo map later without a migration of every clip.
 */

export const SCHEMA_VERSION = 3;

export type Id = string;

/* ────────────────────────────── Audio files ────────────────────────────── */

/** Metadata for an imported/recorded audio file. Bytes live in the blob store. */
export interface AudioFile {
  id: Id;
  name: string;
  mimeType: string;
  byteLength: number;
  duration: number;
  sampleRate: number;
  channels: number;
  /** Multi-resolution min/max peak pyramid, base64-packed. See lib/audio/peaks.ts */
  peaks: PeakPyramid | null;
  /** Result of offline analysis. `null` until analysis completes; never fabricated. */
  analysis: FileAnalysis | null;
  createdAt: number;
}

export interface PeakPyramid {
  /** samples-per-pixel for each level, ascending */
  levels: number[];
  /** per level: Int8 min/max interleaved, base64 */
  data: string[];
  channels: number;
}

/** Measured facts about a file. Fields are nullable — we never invent a measurement. */
export interface FileAnalysis {
  analyzedAt: number;
  /** integrated loudness, LUFS (BS.1770-4 gated) */
  lufsIntegrated: number | null;
  lufsShortTermMax: number | null;
  /** dBTP, 4x oversampled */
  truePeakDb: number | null;
  peakDb: number;
  rmsDb: number;
  /** LRA-ish: 95th - 10th percentile of short-term loudness */
  loudnessRangeLu: number | null;
  crestFactorDb: number;
  /** fraction of samples at/over full scale */
  clippedSampleRatio: number;
  /** [-1..1]; null for mono */
  stereoCorrelation: number | null;
  /** average magnitude per 1/3-octave-ish band, dB */
  spectrum: SpectrumBand[];
  /** short-term RMS envelope, ~20 Hz resolution, dBFS */
  energyCurve: number[];
  energyCurveHz: number;
  tempo: TempoEstimate | null;
  key: KeyEstimate | null;
  /** portion of the file below -60 dBFS */
  silenceRatio: number;
}

export interface SpectrumBand {
  centerHz: number;
  db: number;
}

export interface TempoEstimate {
  bpm: number;
  /** 0..1 — autocorrelation peak sharpness. Below ~0.25 we report "not confident". */
  confidence: number;
  /** seconds of the first detected downbeat-ish onset */
  offset: number;
}

export interface KeyEstimate {
  tonic: number; // 0 = C
  mode: "major" | "minor";
  /** 0..1 Krumhansl correlation margin over the runner-up */
  confidence: number;
  chroma: number[]; // 12 values, normalized
}

/* ────────────────────────────────── MIDI ────────────────────────────────── */

export interface MidiNote {
  id: Id;
  /** seconds from clip start */
  start: number;
  duration: number;
  pitch: number; // 0-127
  velocity: number; // 1-127
}

/* ────────────────────────────────── Clips ───────────────────────────────── */

interface ClipBase {
  id: Id;
  trackId: Id;
  name: string;
  /** timeline position, seconds */
  start: number;
  duration: number;
  /** linear gain multiplier */
  gain: number;
  fadeIn: number;
  fadeOut: number;
  muted: boolean;
  loop: boolean;
}

export interface AudioClip extends ClipBase {
  kind: "audio";
  fileId: Id;
  /** seconds into the source file where this clip begins */
  offset: number;
  /** 1.0 = original speed. Implemented as playbackRate (pitch follows). */
  playbackRate: number;
  reversed: boolean;
}

export interface MidiClip extends ClipBase {
  kind: "midi";
  notes: MidiNote[];
}

export type Clip = AudioClip | MidiClip;

/* ────────────────────────────────── Effects ─────────────────────────────── */

export type EffectType =
  | "eq"
  | "compressor"
  | "reverb"
  | "delay"
  | "saturation"
  | "gain"
  | "width";

export interface Effect {
  id: Id;
  type: EffectType;
  enabled: boolean;
  /** Parameter values keyed by param id. Schema in lib/audio/effects.ts */
  params: Record<string, number | string | boolean>;
}

/* ─────────────────────────────── Instruments ────────────────────────────── */

export type InstrumentType = "poly-synth" | "bass-synth" | "drum-kit";

export interface Instrument {
  type: InstrumentType;
  params: Record<string, number | string>;
}

/* ────────────────────────────────── Tracks ──────────────────────────────── */

export type TrackKind = "audio" | "midi" | "bus" | "master";

/** Semantic role — drives the inspector, AI reasoning and default effect chains. */
export type TrackRole =
  | "generic"
  | "vocal"
  | "drums"
  | "bass"
  | "keys"
  | "guitar"
  | "synth"
  | "fx";

export interface Send {
  id: Id;
  targetTrackId: Id;
  /** linear */
  amount: number;
  preFader: boolean;
}

export interface Track {
  id: Id;
  kind: TrackKind;
  role: TrackRole;
  name: string;
  color: string;
  /** linear gain (fader). 1.0 = unity. */
  volume: number;
  /** -1 (L) .. 1 (R) */
  pan: number;
  muted: boolean;
  soloed: boolean;
  recordArmed: boolean;
  height: number;
  /** routing destination: another bus, or the master track id */
  outputId: Id | null;
  effects: Effect[];
  sends: Send[];
  instrument: Instrument | null;
  automation: AutomationLane[];
  order: number;
}

/* ──────────────────────────────── Automation ────────────────────────────── */

export interface AutomationPoint {
  id: Id;
  time: number;
  /** normalized 0..1 in the target's own range */
  value: number;
  curve: "linear" | "hold";
}

export interface AutomationLane {
  id: Id;
  /** "volume" | "pan" | `effect:<effectId>:<paramId>` */
  target: string;
  points: AutomationPoint[];
  visible: boolean;
}

/* ──────────────────────────── Markers & sections ────────────────────────── */

export interface Marker {
  id: Id;
  time: number;
  name: string;
  color: string;
}

/** A named span, e.g. Verse / Chorus. Used heavily by the AI context engine. */
export interface Section {
  id: Id;
  name: string;
  start: number;
  end: number;
  color: string;
}

/* ──────────────────────────────── Project ───────────────────────────────── */

export interface TimeSignature {
  numerator: number;
  denominator: number;
}

export interface ProjectMeta {
  id: Id;
  name: string;
  createdAt: number;
  updatedAt: number;
  favorite: boolean;
  archived: boolean;
  status: "draft" | "in-progress" | "finished";
  tags: string[];
  /** template the project was created from */
  template: string;
  /** derived, cached for the home screen so we don't open every project */
  trackCount: number;
  durationSec: number;
  bpm: number;
}

export interface ProjectDoc {
  schemaVersion: number;
  id: Id;
  name: string;
  createdAt: number;
  updatedAt: number;
  template: string;
  status: ProjectMeta["status"];
  favorite: boolean;
  archived: boolean;
  tags: string[];

  bpm: number;
  timeSignature: TimeSignature;
  /** tonic 0-11, or null when unset */
  keyTonic: number | null;
  keyMode: "major" | "minor" | null;
  sampleRate: number;

  tracks: Track[];
  clips: Clip[];
  files: AudioFile[];
  markers: Marker[];
  sections: Section[];

  loopStart: number;
  loopEnd: number;
  loopEnabled: boolean;
  metronome: boolean;
  countIn: boolean;

  masterEffects: Effect[];
  masterVolume: number;
}

/* ──────────────────────────────── Versions ──────────────────────────────── */

export interface VersionEntry {
  id: Id;
  projectId: Id;
  createdAt: number;
  label: string;
  /** free text: what changed */
  summary: string;
  author: string;
  origin: "user" | "ai" | "auto";
  /** AI action ids applied in this version, if any */
  aiActionIds: Id[];
  /** full snapshot of the doc at this point */
  doc: ProjectDoc;
}

/* ───────────────────────────────── Comments ─────────────────────────────── */

export interface Comment {
  id: Id;
  projectId: Id;
  author: string;
  body: string;
  createdAt: number;
  resolved: boolean;
  /** optional anchor */
  trackId: Id | null;
  time: number | null;
}

/* ─────────────────────────────── Sample library ─────────────────────────── */

export interface SampleRecord {
  id: Id;
  name: string;
  /** blob store key; null for catalog entries not yet downloaded */
  fileId: Id | null;
  source: "user" | "seed";
  tags: string[];
  category: string;
  bpm: number | null;
  keyTonic: number | null;
  keyMode: "major" | "minor" | null;
  duration: number;
  /** normalized descriptor vector used for similarity search */
  embedding: number[];
  createdAt: number;
}

/* ──────────────────────────────── Settings ──────────────────────────────── */

export interface Settings {
  theme: "dark" | "midnight";
  /** requested output latency hint */
  latencyHint: "interactive" | "balanced" | "playback";
  sampleRate: number | "auto";
  inputDeviceId: string | null;
  outputDeviceId: string | null;
  metronomeVolume: number;
  aiProvider: "local" | "http";
  aiEndpoint: string;
  aiModel: string;
  /** how aggressive the producer is with suggestions */
  aiAutonomy: "suggest" | "preview" | "auto-apply-safe";
  aiShareAnalytics: boolean;
  autosaveSeconds: number;
  gridDivision: number;
  snapEnabled: boolean;
  userName: string;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  latencyHint: "interactive",
  sampleRate: "auto",
  inputDeviceId: null,
  outputDeviceId: null,
  metronomeVolume: 0.5,
  aiProvider: "local",
  aiEndpoint: "http://localhost:8000",
  aiModel: "local-heuristic",
  aiAutonomy: "preview",
  aiShareAnalytics: false,
  autosaveSeconds: 20,
  gridDivision: 4,
  snapEnabled: true,
  userName: "You",
};

/* ─────────────────────────────── AI records ─────────────────────────────── */

export interface ChatMessage {
  id: Id;
  projectId: Id;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: number;
  /** actions proposed alongside this message */
  actionIds: Id[];
  /** snapshot of the context digest the model received — for auditability */
  contextDigest: string | null;
  provider: string;
  error?: string;
}

export type FeedbackVerdict =
  | "accepted"
  | "rejected"
  | "modified"
  | "regenerated"
  | null;

export interface AiActionRecord {
  id: Id;
  projectId: Id;
  createdAt: number;
  /** the raw proposed action */
  action: unknown;
  status: "proposed" | "applied" | "rejected" | "invalid" | "reverted";
  /** validator output */
  reason: string;
  humanSummary: string;
  /** version created when applied, for one-click revert */
  versionId: Id | null;
  feedback: FeedbackVerdict;
  /** if the user changed the value before applying, what they changed it to */
  modifiedTo: unknown | null;
  rating: number | null;
}

/* ─────────────────────────── Track colour palette ───────────────────────── */

export const TRACK_COLORS = [
  "#6ee7c4",
  "#7cb8ff",
  "#c8a2ff",
  "#ff9ec4",
  "#ffb46b",
  "#f5e07a",
  "#8de88d",
  "#6fd7e8",
] as const;

export const NOTE_NAMES = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
] as const;

export function keyName(tonic: number | null, mode: "major" | "minor" | null) {
  if (tonic === null || mode === null) return "—";
  return `${NOTE_NAMES[((tonic % 12) + 12) % 12]} ${mode === "minor" ? "Minor" : "Major"}`;
}
