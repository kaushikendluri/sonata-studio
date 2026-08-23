"use client";

/**
 * Central application store.
 *
 * Layering rule enforced here:
 *   ProjectDoc  — persisted, undoable, AI-visible.
 *   UI state    — selection, zoom, open panels. Session-scoped, never undoable.
 *   Transport   — mirrored from the audio engine, which owns the truth.
 *
 * Mutation discipline:
 *   `mutate()`         structural edits. Clones, pushes undo, marks dirty, re-schedules.
 *   `mutateLive()`     continuous gestures (fader/knob drags). Shallow, no undo entry,
 *                      no re-schedule — this is what keeps a fader move from re-rendering
 *                      or re-scheduling the whole DAW.
 *   `commitLive()`     called on gesture end to write one undo entry for the whole drag.
 */

import { create } from "zustand";
import { newId } from "@/lib/id";
import {
  createProject,
  createTrack,
  docDuration,
  fileById,
  instrumentForRole,
  toMeta,
  type CreateProjectOptions,
} from "@/lib/project";
import { getEngine } from "@/lib/audio/engine";
import { analyzeAudioBuffer } from "@/lib/audio/analysisClient";
import { stretchRegion } from "@/lib/audio/stretchClient";
import { encodeWav } from "@/lib/audio/encode";
import { createEffect } from "@/lib/audio/effects";
import { createInstrument } from "@/lib/audio/instruments";
import * as ops from "@/lib/edit/operations";
import * as repo from "@/lib/persistence/repo";
import { restoreDoc, snapshotDoc } from "@/lib/persistence/snapshot";
import {
  DEFAULT_SETTINGS,
  type AiActionRecord,
  type AudioClip,
  type ChatMessage,
  type Clip,
  type Comment,
  type Effect,
  type EffectType,
  type Id,
  type InstrumentType,
  type MidiClip,
  type ProjectDoc,
  type ProjectMeta,
  type SampleRecord,
  type Settings,
  type Track,
  type TrackKind,
  type TrackRole,
  type VersionEntry,
} from "@/lib/types";

const UNDO_LIMIT = 120;

export type BottomPanel = "mixer" | "piano" | "analyzer" | "automation" | "none";
export type RightPanel = "ai" | "inspector" | "versions" | "samples" | "comments" | "none";

export interface Toast {
  id: string;
  kind: "info" | "success" | "error" | "progress";
  title: string;
  detail?: string;
  progress?: number;
  /** ms; 0 = sticky until dismissed */
  ttl: number;
  createdAt: number;
  action?: { label: string; run: () => void };
}

export interface Selection {
  clipIds: string[];
  trackIds: string[];
  noteIds: string[];
  /** time range selection, seconds */
  range: { start: number; end: number } | null;
  /** which clip the piano roll is editing */
  editingClipId: string | null;
  /** which effect the inspector has expanded */
  focusedEffectId: string | null;
}

export interface AsyncOp {
  id: string;
  label: string;
  progress: number;
  error: string | null;
}

interface StoreState {
  /* ── project ─────────────────────────────────────────────────────────── */
  doc: ProjectDoc | null;
  projects: ProjectMeta[];
  projectsLoaded: boolean;
  loadError: string | null;
  loadingProjectId: string | null;
  dirty: boolean;
  lastSavedAt: number | null;

  /* ── history ─────────────────────────────────────────────────────────── */
  undoStack: { doc: ProjectDoc; label: string }[];
  redoStack: { doc: ProjectDoc; label: string }[];
  liveGestureBase: ProjectDoc | null;
  liveGestureLabel: string | null;

  /* ── transport (mirrored from engine) ───────────────────────────────── */
  playing: boolean;
  recording: boolean;
  position: number;
  audioReady: boolean;
  audioError: string | null;

  /* ── UI ──────────────────────────────────────────────────────────────── */
  selection: Selection;
  /** pixels per second */
  zoom: number;
  scrollX: number;
  bottomPanel: BottomPanel;
  rightPanel: RightPanel;
  commandPaletteOpen: boolean;
  searchQuery: string;
  toasts: Toast[];
  asyncOps: AsyncOp[];

  /* ── side data ───────────────────────────────────────────────────────── */
  settings: Settings;
  versions: VersionEntry[];
  chat: ChatMessage[];
  aiActions: AiActionRecord[];
  comments: Comment[];
  samples: SampleRecord[];
  /** file ids currently decoding/analyzing */
  pendingFiles: string[];

  /* ── actions ─────────────────────────────────────────────────────────── */
  init(): Promise<void>;
  loadProjects(): Promise<void>;
  openProject(id: string): Promise<boolean>;
  closeProject(): void;
  newProject(opts: CreateProjectOptions): Promise<ProjectDoc>;
  saveNow(): Promise<void>;
  renameProject(id: string, name: string): Promise<void>;
  duplicateProject(id: string): Promise<ProjectMeta | null>;
  removeProject(id: string): Promise<void>;
  setProjectFlag(id: string, patch: Partial<Pick<ProjectMeta, "favorite" | "archived" | "status">>): Promise<void>;

  mutate(label: string, recipe: (draft: ProjectDoc) => void, structural?: boolean): void;
  mutateLive(label: string, recipe: (draft: ProjectDoc) => void): void;
  commitLive(): void;
  undo(): void;
  redo(): void;

  /* transport */
  togglePlay(): Promise<void>;
  stopTransport(): void;
  seek(t: number): void;
  setBpm(bpm: number): void;
  toggleLoop(): void;
  setLoopRange(start: number, end: number): void;
  toggleMetronome(): void;
  startRecord(): Promise<void>;

  /* tracks */
  addTrack(kind: TrackKind, role?: TrackRole, name?: string): string;
  updateTrack(id: string, patch: Partial<Track>, live?: boolean): void;
  removeTrack(id: string): void;
  duplicateTrackById(id: string): void;
  soloTrack(id: string, exclusive: boolean): void;

  /* effects */
  addEffect(trackId: string | "master", type: EffectType): string;
  removeEffect(trackId: string | "master", effectId: string): void;
  setEffectParam(
    trackId: string | "master",
    effectId: string,
    param: string,
    value: number | string | boolean,
    live?: boolean,
  ): void;
  toggleEffect(trackId: string | "master", effectId: string): void;
  moveEffect(trackId: string | "master", effectId: string, delta: number): void;
  setInstrument(trackId: string, type: InstrumentType): void;
  setInstrumentParam(trackId: string, param: string, value: number, live?: boolean): void;

  /* files & clips */
  importFiles(files: File[], trackId?: string, at?: number): Promise<void>;
  addMidiClip(trackId: string, start: number, duration: number): string | null;
  processClipAudio(
    clipId: string,
    opts: { timeRatio?: number; semitones?: number },
  ): Promise<void>;
  select(patch: Partial<Selection>): void;
  clearSelection(): void;

  /* ui */
  setZoom(z: number): void;
  setScrollX(x: number): void;
  setBottomPanel(p: BottomPanel): void;
  setRightPanel(p: RightPanel): void;
  setCommandPalette(open: boolean): void;
  setSearchQuery(q: string): void;
  toast(t: Omit<Toast, "id" | "createdAt"> & { id?: string }): string;
  dismissToast(id: string): void;
  updateSettings(patch: Partial<Settings>): Promise<void>;

  /* versions */
  createVersion(label: string, summary: string, origin: VersionEntry["origin"], actionIds?: string[]): Promise<VersionEntry | null>;
  restoreVersion(id: string): Promise<void>;
  removeVersion(id: string): Promise<void>;
  renameVersion(id: string, label: string): Promise<void>;
  refreshVersions(): Promise<void>;

  /* ai bookkeeping */
  pushChat(msg: ChatMessage): Promise<void>;
  refreshChat(): Promise<void>;
  recordAiAction(rec: AiActionRecord): Promise<void>;
  updateAiAction(id: string, patch: Partial<AiActionRecord>): Promise<void>;
  refreshAiActions(): Promise<void>;

  /* comments */
  addComment(body: string, trackId: string | null, time: number | null): Promise<void>;
  toggleCommentResolved(id: string): Promise<void>;
  removeComment(id: string): Promise<void>;

  /* samples */
  refreshSamples(): Promise<void>;
  addSampleFromFile(file: File, tags: string[]): Promise<SampleRecord | null>;
  removeSample(id: string): Promise<void>;
}

const emptySelection: Selection = {
  clipIds: [],
  trackIds: [],
  noteIds: [],
  range: null,
  editingClipId: null,
  focusedEffectId: null,
};

let autosaveTimer: ReturnType<typeof setInterval> | null = null;
let engineUnsub: (() => void) | null = null;

export const useStudio = create<StoreState>((set, get) => ({
  doc: null,
  projects: [],
  projectsLoaded: false,
  loadError: null,
  loadingProjectId: null,
  dirty: false,
  lastSavedAt: null,

  undoStack: [],
  redoStack: [],
  liveGestureBase: null,
  liveGestureLabel: null,

  playing: false,
  recording: false,
  position: 0,
  audioReady: false,
  audioError: null,

  selection: emptySelection,
  zoom: 60,
  scrollX: 0,
  bottomPanel: "mixer",
  rightPanel: "ai",
  commandPaletteOpen: false,
  searchQuery: "",
  toasts: [],
  asyncOps: [],

  settings: DEFAULT_SETTINGS,
  versions: [],
  chat: [],
  aiActions: [],
  comments: [],
  samples: [],
  pendingFiles: [],

  /* ─────────────────────────────── init ─────────────────────────────── */

  async init() {
    try {
      const [settings, projects, samples] = await Promise.all([
        repo.loadSettings(),
        repo.loadProjectIndex(),
        repo.listSamples(),
      ]);
      set({ settings, projects, samples, projectsLoaded: true, loadError: null });

      const engine = getEngine();
      engine.setLatencyHint(settings.latencyHint);
      engine.setMetronomeVolume(settings.metronomeVolume);

      engineUnsub?.();
      engineUnsub = engine.subscribe((t) => {
        const s = get();
        // only touch the store when something actually changed, so the transport
        // clock does not re-render panels that don't show it
        if (
          s.playing !== t.playing ||
          s.recording !== t.recording ||
          Math.abs(s.position - t.position) > 0.004
        ) {
          set({ playing: t.playing, recording: t.recording, position: t.position });
        }
      });

      if (autosaveTimer) clearInterval(autosaveTimer);
      if (settings.autosaveSeconds > 0) {
        autosaveTimer = setInterval(() => {
          const s = get();
          if (s.dirty && s.doc) void s.saveNow();
        }, settings.autosaveSeconds * 1000);
      }
    } catch (err) {
      set({
        projectsLoaded: true,
        loadError: err instanceof Error ? err.message : "Failed to open local storage",
      });
    }
  },

  async loadProjects() {
    try {
      const projects = await repo.loadProjectIndex();
      set({ projects, loadError: null });
    } catch (err) {
      set({ loadError: err instanceof Error ? err.message : "Failed to list projects" });
    }
  },

  async openProject(id) {
    set({ loadingProjectId: id, loadError: null });
    try {
      const doc = await repo.loadProject(id);
      if (!doc) {
        set({ loadingProjectId: null, loadError: "Project not found" });
        return false;
      }
      const [versions, chat, aiActions, comments] = await Promise.all([
        repo.listVersions(id),
        repo.listChat(id),
        repo.listAiActions(id),
        repo.listComments(id),
      ]);

      set({
        doc,
        versions,
        chat,
        aiActions,
        comments,
        undoStack: [],
        redoStack: [],
        dirty: false,
        lastSavedAt: doc.updatedAt,
        selection: emptySelection,
        position: 0,
        loadingProjectId: null,
      });

      const engine = getEngine();
      engine.applyDoc(doc, true);
      void hydrateAudio(doc, set, get);
      return true;
    } catch (err) {
      set({
        loadingProjectId: null,
        loadError: err instanceof Error ? err.message : "Failed to open project",
      });
      return false;
    }
  },

  closeProject() {
    const engine = getEngine();
    engine.stop();
    const doc = get().doc;
    if (doc) for (const f of doc.files) engine.releaseBuffer(f.id);
    set({
      doc: null,
      versions: [],
      chat: [],
      aiActions: [],
      comments: [],
      undoStack: [],
      redoStack: [],
      selection: emptySelection,
      dirty: false,
    });
  },

  async newProject(opts) {
    const doc = createProject(opts);
    await repo.saveProject(doc);
    await get().loadProjects();
    return doc;
  },

  async saveNow() {
    const { doc } = get();
    if (!doc) return;
    const next = { ...doc, updatedAt: Date.now() };
    try {
      await repo.saveProject(next);
      set((s) => ({
        doc: s.doc ? { ...s.doc, updatedAt: next.updatedAt } : s.doc,
        dirty: false,
        lastSavedAt: next.updatedAt,
        projects: upsertMeta(s.projects, toMeta(next)),
      }));
    } catch (err) {
      get().toast({
        kind: "error",
        title: "Could not save project",
        detail: err instanceof Error ? err.message : String(err),
        ttl: 0,
      });
    }
  },

  async renameProject(id, name) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const { doc } = get();
    if (doc?.id === id) {
      get().mutate("Rename project", (d) => {
        d.name = trimmed;
      });
      await get().saveNow();
      return;
    }
    const target = await repo.loadProject(id);
    if (!target) return;
    target.name = trimmed;
    target.updatedAt = Date.now();
    await repo.saveProject(target);
    await get().loadProjects();
  },

  async duplicateProject(id) {
    const source = await repo.loadProject(id);
    if (!source) return null;
    const copy = structuredClone(source);
    copy.id = newId("prj");
    copy.name = `${source.name} copy`;
    copy.createdAt = Date.now();
    copy.updatedAt = Date.now();
    // audio blobs are shared by id — duplicating a project does not duplicate media
    await repo.saveProject(copy);
    await get().loadProjects();
    return toMeta(copy);
  },

  async removeProject(id) {
    if (get().doc?.id === id) get().closeProject();
    await repo.deleteProject(id);
    await get().loadProjects();
  },

  async setProjectFlag(id, patch) {
    const { doc } = get();
    if (doc?.id === id) {
      get().mutate("Update project", (d) => {
        if (patch.favorite !== undefined) d.favorite = patch.favorite;
        if (patch.archived !== undefined) d.archived = patch.archived;
        if (patch.status !== undefined) d.status = patch.status;
      });
      await get().saveNow();
      return;
    }
    const target = await repo.loadProject(id);
    if (!target) return;
    Object.assign(target, patch);
    target.updatedAt = Date.now();
    await repo.saveProject(target);
    await get().loadProjects();
  },

  /* ────────────────────────────── mutation ───────────────────────────── */

  mutate(label, recipe, structural = true) {
    const { doc } = get();
    if (!doc) return;
    const before = snapshotDoc(doc);
    const draft = structuredClone(doc);
    recipe(draft);
    draft.updatedAt = Date.now();

    set((s) => ({
      doc: draft,
      dirty: true,
      undoStack: [...s.undoStack, { doc: before, label }].slice(-UNDO_LIMIT),
      redoStack: [],
    }));
    getEngine().applyDoc(draft, structural);
  },

  mutateLive(label, recipe) {
    const { doc, liveGestureBase } = get();
    if (!doc) return;
    // remember where the gesture began so commitLive can write one undo entry
    if (!liveGestureBase) {
      set({ liveGestureBase: snapshotDoc(doc), liveGestureLabel: label });
    }
    const draft = { ...doc };
    recipe(draft);
    draft.updatedAt = Date.now();
    set({ doc: draft, dirty: true });
    getEngine().applyDoc(draft, false);
  },

  commitLive() {
    const { liveGestureBase, liveGestureLabel } = get();
    if (!liveGestureBase) return;
    set((s) => ({
      undoStack: [
        ...s.undoStack,
        { doc: liveGestureBase, label: liveGestureLabel ?? "Adjust" },
      ].slice(-UNDO_LIMIT),
      redoStack: [],
      liveGestureBase: null,
      liveGestureLabel: null,
    }));
  },

  undo() {
    const { undoStack, doc } = get();
    if (!undoStack.length || !doc) return;
    const entry = undoStack[undoStack.length - 1];
    const restored = restoreDoc(entry.doc, doc);
    set((s) => ({
      doc: restored,
      undoStack: s.undoStack.slice(0, -1),
      redoStack: [...s.redoStack, { doc: snapshotDoc(doc), label: entry.label }].slice(-UNDO_LIMIT),
      dirty: true,
    }));
    getEngine().applyDoc(restored, true);
    get().toast({ kind: "info", title: `Undo — ${entry.label}`, ttl: 1600 });
  },

  redo() {
    const { redoStack, doc } = get();
    if (!redoStack.length || !doc) return;
    const entry = redoStack[redoStack.length - 1];
    const restored = restoreDoc(entry.doc, doc);
    set((s) => ({
      doc: restored,
      redoStack: s.redoStack.slice(0, -1),
      undoStack: [...s.undoStack, { doc: snapshotDoc(doc), label: entry.label }].slice(-UNDO_LIMIT),
      dirty: true,
    }));
    getEngine().applyDoc(restored, true);
    get().toast({ kind: "info", title: `Redo — ${entry.label}`, ttl: 1600 });
  },

  /* ────────────────────────────── transport ──────────────────────────── */

  async togglePlay() {
    const engine = getEngine();
    try {
      if (engine.playing) engine.pause();
      else await engine.play();
      set({ audioReady: engine.isReady, audioError: null });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not start audio";
      set({ audioError: message });
      get().toast({ kind: "error", title: "Audio engine", detail: message, ttl: 6000 });
    }
  },

  stopTransport() {
    getEngine().stop();
    set({ position: getEngine().position() });
  },

  seek(t) {
    getEngine().seek(Math.max(0, t));
    set({ position: Math.max(0, t) });
  },

  setBpm(bpm) {
    const clamped = Math.max(20, Math.min(300, bpm));
    get().mutate("Change tempo", (d) => {
      d.bpm = clamped;
    });
  },

  toggleLoop() {
    get().mutate("Toggle loop", (d) => {
      d.loopEnabled = !d.loopEnabled;
    });
  },

  setLoopRange(start, end) {
    get().mutate("Set loop range", (d) => {
      d.loopStart = Math.max(0, Math.min(start, end));
      d.loopEnd = Math.max(d.loopStart + 0.05, end);
    });
  },

  toggleMetronome() {
    get().mutate("Toggle metronome", (d) => {
      d.metronome = !d.metronome;
    });
  },

  async startRecord() {
    const { doc, settings } = get();
    if (!doc) return;
    const engine = getEngine();

    if (engine.recording) {
      const result = await engine.stopRecording();
      if (!result) return;
      const file = new File([result.blob], `Recording ${new Date().toLocaleTimeString()}.webm`, {
        type: result.blob.type,
      });
      await get().importFiles([file], result.trackId, result.startTime);
      return;
    }

    const armed = doc.tracks.find((t) => t.recordArmed && t.kind === "audio");
    if (!armed) {
      get().toast({
        kind: "error",
        title: "No track armed",
        detail: "Arm an audio track (the ● button) before recording.",
        ttl: 5000,
      });
      return;
    }

    try {
      await engine.startRecording(armed.id, settings.inputDeviceId);
      if (!engine.playing) await engine.play();
      get().toast({ kind: "info", title: `Recording to ${armed.name}`, ttl: 2500 });
    } catch (err) {
      get().toast({
        kind: "error",
        title: "Recording failed",
        detail: err instanceof Error ? err.message : String(err),
        ttl: 7000,
      });
    }
  },

  /* ──────────────────────────────── tracks ───────────────────────────── */

  addTrack(kind, role = "generic", name) {
    const { doc } = get();
    if (!doc) return "";
    const order = doc.tracks.length;
    const label =
      name ??
      `${kind === "bus" ? "Bus" : kind === "midi" ? "MIDI" : "Audio"} ${order + 1}`;
    const track = createTrack({ kind, role, name: label, order });
    if (kind === "midi") track.instrument = instrumentForRole(role);
    get().mutate(`Add ${label}`, (d) => {
      d.tracks.push(track);
    });
    set((s) => ({ selection: { ...s.selection, trackIds: [track.id] } }));
    return track.id;
  },

  updateTrack(id, patch, live = false) {
    const apply = (d: ProjectDoc) => {
      const t = d.tracks.find((x) => x.id === id);
      if (t) Object.assign(t, patch);
    };
    if (live) {
      // shallow-copy only the tracks array and the one track being changed
      const { doc } = get();
      if (!doc) return;
      if (!get().liveGestureBase) {
        set({ liveGestureBase: snapshotDoc(doc), liveGestureLabel: "Adjust track" });
      }
      const tracks = doc.tracks.map((t) => (t.id === id ? { ...t, ...patch } : t));
      const draft = { ...doc, tracks, updatedAt: Date.now() };
      set({ doc: draft, dirty: true });
      getEngine().applyDoc(draft, false);
    } else {
      get().mutate("Update track", apply, false);
    }
  },

  removeTrack(id) {
    const { doc } = get();
    const name = doc?.tracks.find((t) => t.id === id)?.name ?? "track";
    get().mutate(`Delete ${name}`, (d) => ops.deleteTrack(d, id));
    set((s) => ({
      selection: {
        ...s.selection,
        trackIds: s.selection.trackIds.filter((t) => t !== id),
      },
    }));
  },

  duplicateTrackById(id) {
    get().mutate("Duplicate track", (d) => {
      ops.duplicateTrack(d, id);
    });
  },

  soloTrack(id, exclusive) {
    get().mutate("Solo", (d) => {
      const t = d.tracks.find((x) => x.id === id);
      if (!t) return;
      const next = !t.soloed;
      if (exclusive) for (const other of d.tracks) other.soloed = false;
      t.soloed = next;
    }, false);
  },

  /* ──────────────────────────────── effects ──────────────────────────── */

  addEffect(trackId, type) {
    const effect = createEffect(type);
    get().mutate(`Add ${type}`, (d) => {
      if (trackId === "master") d.masterEffects.push(effect);
      else d.tracks.find((t) => t.id === trackId)?.effects.push(effect);
    });
    set((s) => ({ selection: { ...s.selection, focusedEffectId: effect.id } }));
    return effect.id;
  },

  removeEffect(trackId, effectId) {
    get().mutate("Remove effect", (d) => {
      if (trackId === "master") {
        d.masterEffects = d.masterEffects.filter((e) => e.id !== effectId);
      } else {
        const t = d.tracks.find((x) => x.id === trackId);
        if (t) {
          t.effects = t.effects.filter((e) => e.id !== effectId);
          // drop automation lanes that pointed at the removed effect
          t.automation = t.automation.filter((l) => !l.target.startsWith(`effect:${effectId}:`));
        }
      }
    });
  },

  setEffectParam(trackId, effectId, param, value, live = false) {
    const recipe = (d: ProjectDoc) => {
      const list = trackId === "master" ? d.masterEffects : d.tracks.find((t) => t.id === trackId)?.effects;
      const fx = list?.find((e) => e.id === effectId);
      if (fx) fx.params = { ...fx.params, [param]: value };
    };
    if (live) {
      const { doc } = get();
      if (!doc) return;
      if (!get().liveGestureBase) {
        set({ liveGestureBase: snapshotDoc(doc), liveGestureLabel: "Adjust parameter" });
      }
      const draft = structuredClone(doc);
      recipe(draft);
      draft.updatedAt = Date.now();
      set({ doc: draft, dirty: true });
      getEngine().applyDoc(draft, false);
    } else {
      get().mutate("Adjust parameter", recipe, false);
    }
  },

  toggleEffect(trackId, effectId) {
    get().mutate("Toggle effect", (d) => {
      const list = trackId === "master" ? d.masterEffects : d.tracks.find((t) => t.id === trackId)?.effects;
      const fx = list?.find((e) => e.id === effectId);
      if (fx) fx.enabled = !fx.enabled;
    });
  },

  moveEffect(trackId, effectId, delta) {
    get().mutate("Reorder effect", (d) => {
      const list = trackId === "master" ? d.masterEffects : d.tracks.find((t) => t.id === trackId)?.effects;
      if (!list) return;
      const i = list.findIndex((e) => e.id === effectId);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= list.length) return;
      const [moved] = list.splice(i, 1);
      list.splice(j, 0, moved);
    });
  },

  setInstrument(trackId, type) {
    get().mutate("Change instrument", (d) => {
      const t = d.tracks.find((x) => x.id === trackId);
      if (t) t.instrument = createInstrument(type);
    });
  },

  setInstrumentParam(trackId, param, value, live = false) {
    const recipe = (d: ProjectDoc) => {
      const t = d.tracks.find((x) => x.id === trackId);
      if (t?.instrument) t.instrument = { ...t.instrument, params: { ...t.instrument.params, [param]: value } };
    };
    if (live) {
      const { doc } = get();
      if (!doc) return;
      if (!get().liveGestureBase) {
        set({ liveGestureBase: snapshotDoc(doc), liveGestureLabel: "Adjust instrument" });
      }
      const draft = structuredClone(doc);
      recipe(draft);
      set({ doc: draft, dirty: true });
      getEngine().applyDoc(draft, false);
    } else {
      get().mutate("Adjust instrument", recipe, false);
    }
  },

  /* ────────────────────────────── files & clips ──────────────────────── */

  async importFiles(files, trackId, at) {
    const { doc } = get();
    if (!doc) return;
    const engine = getEngine();
    const ctx = await engine.ensureContext().catch(() => null);
    if (!ctx) {
      get().toast({
        kind: "error",
        title: "Audio engine unavailable",
        detail: "Could not open an AudioContext — import needs it to decode files.",
        ttl: 7000,
      });
      return;
    }

    let placeAt = at ?? get().position;

    for (const file of files) {
      const opId = newId("op");
      set((s) => ({
        asyncOps: [...s.asyncOps, { id: opId, label: `Importing ${file.name}`, progress: 0.05, error: null }],
      }));
      const toastId = get().toast({
        kind: "progress",
        title: `Importing ${file.name}`,
        detail: "Decoding…",
        progress: 0.1,
        ttl: 0,
      });

      try {
        const bytes = await file.arrayBuffer();
        // decodeAudioData detaches the buffer, so keep a copy for storage
        const buffer = await ctx.decodeAudioData(bytes.slice(0));

        const fileId = newId("aud");
        await repo.putBlob(fileId, file);
        engine.registerBuffer(fileId, buffer);

        set((s) => ({
          pendingFiles: [...s.pendingFiles, fileId],
          toasts: s.toasts.map((t) =>
            t.id === toastId ? { ...t, detail: "Analyzing…", progress: 0.4 } : t,
          ),
        }));

        // create the clip immediately — the user can work while analysis runs
        const targetTrackId = trackId ?? pickAudioTrack(get().doc!, get);
        const audioFile = {
          id: fileId,
          name: file.name,
          mimeType: file.type || "audio/wav",
          byteLength: file.size,
          duration: buffer.duration,
          sampleRate: buffer.sampleRate,
          channels: buffer.numberOfChannels,
          peaks: null,
          analysis: null,
          createdAt: Date.now(),
        };
        const clip: AudioClip = {
          id: newId("clp"),
          kind: "audio",
          trackId: targetTrackId,
          fileId,
          name: file.name.replace(/\.[^.]+$/, ""),
          start: placeAt,
          duration: buffer.duration,
          offset: 0,
          gain: 1,
          fadeIn: 0,
          fadeOut: 0,
          muted: false,
          loop: false,
          playbackRate: 1,
          reversed: false,
        };

        get().mutate(`Import ${file.name}`, (d) => {
          d.files.push(audioFile);
          d.clips.push(clip);
        });
        placeAt += buffer.duration;

        // analysis is fire-and-forget; it patches the file record when it lands
        void analyzeAudioBuffer(buffer)
          .then((result) => {
            get().mutate(
              `Analyze ${file.name}`,
              (d) => {
                const f = d.files.find((x) => x.id === fileId);
                if (f) {
                  f.peaks = result.peaks;
                  f.analysis = result.analysis;
                }
              },
              false,
            );
            // adopt tempo/key from the first analyzed file if the project has none set
            maybeAdoptMusicalContext(get, fileId);
            set((s) => ({
              pendingFiles: s.pendingFiles.filter((f) => f !== fileId),
              asyncOps: s.asyncOps.filter((o) => o.id !== opId),
            }));
            get().dismissToast(toastId);
            get().toast({
              kind: "success",
              title: `${file.name} ready`,
              detail: describeAnalysis(result.analysis),
              ttl: 5000,
            });
          })
          .catch((err: Error) => {
            set((s) => ({
              pendingFiles: s.pendingFiles.filter((f) => f !== fileId),
              asyncOps: s.asyncOps.map((o) => (o.id === opId ? { ...o, error: err.message } : o)),
            }));
            get().dismissToast(toastId);
            get().toast({
              kind: "error",
              title: `Analysis failed for ${file.name}`,
              detail: `${err.message}. The clip still plays — only the waveform and measurements are missing.`,
              ttl: 0,
            });
          });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set((s) => ({ asyncOps: s.asyncOps.filter((o) => o.id !== opId) }));
        get().dismissToast(toastId);
        get().toast({
          kind: "error",
          title: `Could not import ${file.name}`,
          detail: /decode/i.test(message)
            ? "The browser could not decode this file. Try WAV, MP3, FLAC or OGG."
            : message,
          ttl: 0,
        });
      }
    }
    void get().saveNow();
  },

  addMidiClip(trackId, start, duration) {
    const { doc } = get();
    if (!doc) return null;
    const track = doc.tracks.find((t) => t.id === trackId);
    if (!track || track.kind !== "midi") return null;
    const clip: MidiClip = {
      id: newId("clp"),
      kind: "midi",
      trackId,
      name: "MIDI",
      start: Math.max(0, start),
      duration: Math.max(0.1, duration),
      gain: 1,
      fadeIn: 0,
      fadeOut: 0,
      muted: false,
      loop: false,
      notes: [],
    };
    get().mutate("Add MIDI clip", (d) => {
      d.clips.push(clip);
    });
    set((s) => ({
      selection: { ...s.selection, clipIds: [clip.id], editingClipId: clip.id },
      bottomPanel: "piano",
    }));
    return clip.id;
  },

  /**
   * Time-stretch and/or pitch-shift a clip, preserving pitch and formants.
   *
   * This renders rather than setting a playback parameter. WSOLA cannot run inside the
   * real-time graph, so the processed audio becomes a new file in the project and the
   * clip points at it — the same thing a hardware-era engineer meant by "print it".
   * The original file stays in the project, so undo restores it instantly and the
   * source is never destroyed.
   */
  async processClipAudio(clipId, opts) {
    const { doc } = get();
    if (!doc) return;
    const clip = doc.clips.find((c) => c.id === clipId);
    if (!clip || clip.kind !== "audio") {
      get().toast({ kind: "error", title: "Only audio clips can be processed", ttl: 4000 });
      return;
    }

    const timeRatio = opts.timeRatio ?? 1;
    const semitones = opts.semitones ?? 0;
    if (Math.abs(timeRatio - 1) < 1e-6 && Math.abs(semitones) < 1e-6) return;

    const engine = getEngine();
    const ctx = await engine.ensureContext().catch(() => null);
    const source = engine.getBuffer(clip.fileId);
    if (!ctx || !source) {
      get().toast({
        kind: "error",
        title: "Source audio is not loaded",
        detail: "The clip's media could not be found, so it cannot be processed.",
        ttl: 6000,
      });
      return;
    }

    const label =
      semitones !== 0 && Math.abs(timeRatio - 1) > 1e-6
        ? `Stretch ${timeRatio.toFixed(2)}× and shift ${semitones > 0 ? "+" : ""}${semitones} st`
        : semitones !== 0
          ? `Pitch shift ${semitones > 0 ? "+" : ""}${semitones} st`
          : `Time-stretch ${timeRatio.toFixed(2)}×`;

    const toastId = get().toast({
      kind: "progress",
      title: label,
      detail: `Processing "${clip.name}"…`,
      progress: 0.15,
      ttl: 0,
    });

    try {
      const rate = source.sampleRate;
      const rateFactor = clip.playbackRate || 1;
      const startSample = Math.floor(clip.offset * rate);
      const endSample = Math.ceil((clip.offset + clip.duration * rateFactor) * rate);

      const result = await stretchRegion(source, startSample, endSample, timeRatio, semitones);
      if (!result.channels.length || result.channels[0].length === 0) {
        throw new Error("Processing produced no audio");
      }

      const processed = ctx.createBuffer(
        result.channels.length,
        result.channels[0].length,
        result.sampleRate,
      );
      for (let c = 0; c < result.channels.length; c++) {
        processed.copyToChannel(result.channels[c], c);
      }

      const fileId = newId("aud");
      const blob = encodeWav(processed, 32);
      await repo.putBlob(fileId, blob);
      engine.registerBuffer(fileId, processed);

      const sourceName = doc.files.find((f) => f.id === clip.fileId)?.name ?? clip.name;
      const suffix =
        semitones !== 0 ? `${semitones > 0 ? "+" : ""}${semitones}st` : `${timeRatio.toFixed(2)}x`;

      get().mutate(label, (d) => {
        d.files.push({
          id: fileId,
          name: `${sourceName.replace(/\.[^.]+$/, "")} (${suffix}).wav`,
          mimeType: "audio/wav",
          byteLength: blob.size,
          duration: processed.duration,
          sampleRate: processed.sampleRate,
          channels: processed.numberOfChannels,
          peaks: null,
          analysis: null,
          createdAt: Date.now(),
        });
        const target = d.clips.find((c) => c.id === clipId);
        if (target && target.kind === "audio") {
          target.fileId = fileId;
          target.offset = 0;
          target.duration = processed.duration;
          // the stretch is baked in, so the clip plays back at natural speed again
          target.playbackRate = 1;
          target.fadeIn = Math.min(target.fadeIn, processed.duration);
          target.fadeOut = Math.min(target.fadeOut, processed.duration);
        }
      });

      set((s) => ({
        toasts: s.toasts.map((t) =>
          t.id === toastId ? { ...t, detail: "Analyzing…", progress: 0.75 } : t,
        ),
      }));

      const analysis = await analyzeAudioBuffer(processed);
      get().mutate(
        "Analyze processed clip",
        (d) => {
          const f = d.files.find((x) => x.id === fileId);
          if (f) {
            f.peaks = analysis.peaks;
            f.analysis = analysis.analysis;
          }
        },
        false,
      );

      get().dismissToast(toastId);
      get().toast({
        kind: "success",
        title: `${label} applied`,
        detail: `"${clip.name}" is now ${processed.duration.toFixed(2)}s. Undo restores the original.`,
        ttl: 5000,
      });
      void get().saveNow();
    } catch (err) {
      get().dismissToast(toastId);
      get().toast({
        kind: "error",
        title: `${label} failed`,
        detail: err instanceof Error ? err.message : String(err),
        ttl: 0,
      });
    }
  },

  select(patch) {
    set((s) => ({ selection: { ...s.selection, ...patch } }));
  },

  clearSelection() {
    set({ selection: emptySelection });
  },

  /* ──────────────────────────────── ui ───────────────────────────────── */

  setZoom(z) {
    set({ zoom: Math.max(4, Math.min(600, z)) });
  },
  setScrollX(x) {
    set({ scrollX: Math.max(0, x) });
  },
  setBottomPanel(p) {
    set({ bottomPanel: p });
  },
  setRightPanel(p) {
    set({ rightPanel: p });
  },
  setCommandPalette(open) {
    set({ commandPaletteOpen: open });
  },
  setSearchQuery(q) {
    set({ searchQuery: q });
  },

  toast(t) {
    const id = t.id ?? newId("tst");
    const entry: Toast = { ...t, id, createdAt: Date.now() };
    set((s) => ({ toasts: [...s.toasts.filter((x) => x.id !== id), entry].slice(-6) }));
    if (entry.ttl > 0) {
      setTimeout(() => get().dismissToast(id), entry.ttl);
    }
    return id;
  },

  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  async updateSettings(patch) {
    const next = { ...get().settings, ...patch };
    set({ settings: next });
    await repo.saveSettings(next);

    const engine = getEngine();
    if (patch.metronomeVolume !== undefined) engine.setMetronomeVolume(patch.metronomeVolume);
    if (patch.latencyHint !== undefined) {
      engine.setLatencyHint(patch.latencyHint);
      await engine.restartContext().catch(() => undefined);
      const doc = get().doc;
      if (doc) {
        engine.applyDoc(doc, true);
        void hydrateAudio(doc, set, get);
      }
    }
    if (patch.outputDeviceId !== undefined) {
      const ok = await engine.setOutputDevice(patch.outputDeviceId);
      if (!ok && patch.outputDeviceId) {
        get().toast({
          kind: "error",
          title: "Output device not switched",
          detail: "This browser does not support choosing an output device (setSinkId).",
          ttl: 6000,
        });
      }
    }
    if (patch.autosaveSeconds !== undefined) {
      if (autosaveTimer) clearInterval(autosaveTimer);
      if (next.autosaveSeconds > 0) {
        autosaveTimer = setInterval(() => {
          const s = get();
          if (s.dirty && s.doc) void s.saveNow();
        }, next.autosaveSeconds * 1000);
      }
    }
  },

  /* ──────────────────────────────── versions ─────────────────────────── */

  async createVersion(label, summary, origin, actionIds = []) {
    const { doc, settings } = get();
    if (!doc) return null;
    const entry: VersionEntry = {
      id: newId("ver"),
      projectId: doc.id,
      createdAt: Date.now(),
      label,
      summary,
      author: settings.userName,
      origin,
      aiActionIds: actionIds,
      doc: snapshotDoc(doc),
    };
    await repo.saveVersion(entry);
    set((s) => ({ versions: [entry, ...s.versions] }));
    return entry;
  },

  async restoreVersion(id) {
    const entry = await repo.getVersion(id);
    const { doc } = get();
    if (!entry || !doc) return;
    // snapshot the current state first so restoring is itself undoable
    await get().createVersion("Before restore", `Auto-saved before restoring "${entry.label}"`, "auto");
    const restored = restoreDoc(entry.doc, doc);
    restored.id = doc.id;
    restored.updatedAt = Date.now();
    set((s) => ({
      doc: restored,
      dirty: true,
      undoStack: [...s.undoStack, { doc: snapshotDoc(doc), label: "Restore version" }].slice(-UNDO_LIMIT),
      redoStack: [],
    }));
    getEngine().applyDoc(restored, true);
    void hydrateAudio(restored, set, get);
    await get().saveNow();
    get().toast({ kind: "success", title: `Restored "${entry.label}"`, ttl: 4000 });
  },

  async removeVersion(id) {
    await repo.deleteVersion(id);
    set((s) => ({ versions: s.versions.filter((v) => v.id !== id) }));
  },

  async renameVersion(id, label) {
    const entry = await repo.getVersion(id);
    if (!entry) return;
    entry.label = label;
    await repo.saveVersion(entry);
    set((s) => ({ versions: s.versions.map((v) => (v.id === id ? { ...v, label } : v)) }));
  },

  async refreshVersions() {
    const { doc } = get();
    if (!doc) return;
    set({ versions: await repo.listVersions(doc.id) });
  },

  /* ──────────────────────────────── ai ───────────────────────────────── */

  async pushChat(msg) {
    await repo.saveChat(msg);
    set((s) => ({ chat: [...s.chat.filter((m) => m.id !== msg.id), msg] }));
  },

  async refreshChat() {
    const { doc } = get();
    if (!doc) return;
    set({ chat: await repo.listChat(doc.id) });
  },

  async recordAiAction(rec) {
    await repo.saveAiAction(rec);
    set((s) => ({ aiActions: [rec, ...s.aiActions.filter((a) => a.id !== rec.id)] }));
  },

  async updateAiAction(id, patch) {
    const current = get().aiActions.find((a) => a.id === id);
    if (!current) return;
    const next = { ...current, ...patch };
    await repo.saveAiAction(next);
    set((s) => ({ aiActions: s.aiActions.map((a) => (a.id === id ? next : a)) }));
  },

  async refreshAiActions() {
    const { doc } = get();
    if (!doc) return;
    set({ aiActions: await repo.listAiActions(doc.id) });
  },

  /* ──────────────────────────────── comments ─────────────────────────── */

  async addComment(body, trackId, time) {
    const { doc, settings } = get();
    if (!doc || !body.trim()) return;
    const c: Comment = {
      id: newId("cmt"),
      projectId: doc.id,
      author: settings.userName,
      body: body.trim(),
      createdAt: Date.now(),
      resolved: false,
      trackId,
      time,
    };
    await repo.saveComment(c);
    set((s) => ({ comments: [...s.comments, c] }));
  },

  async toggleCommentResolved(id) {
    const c = get().comments.find((x) => x.id === id);
    if (!c) return;
    const next = { ...c, resolved: !c.resolved };
    await repo.saveComment(next);
    set((s) => ({ comments: s.comments.map((x) => (x.id === id ? next : x)) }));
  },

  async removeComment(id) {
    await repo.deleteComment(id);
    set((s) => ({ comments: s.comments.filter((c) => c.id !== id) }));
  },

  /* ──────────────────────────────── samples ──────────────────────────── */

  async refreshSamples() {
    set({ samples: await repo.listSamples() });
  },

  async addSampleFromFile(file, tags) {
    const engine = getEngine();
    const ctx = await engine.ensureContext().catch(() => null);
    if (!ctx) return null;
    try {
      const bytes = await file.arrayBuffer();
      const buffer = await ctx.decodeAudioData(bytes.slice(0));
      const fileId = newId("aud");
      await repo.putBlob(fileId, file);
      engine.registerBuffer(fileId, buffer);
      const result = await analyzeAudioBuffer(buffer);
      const { embeddingFromAnalysis } = await import("@/lib/samples/embedding");

      const record: SampleRecord = {
        id: newId("smp"),
        name: file.name.replace(/\.[^.]+$/, ""),
        fileId,
        source: "user",
        tags,
        category: guessCategory(file.name, buffer.duration),
        bpm: result.analysis.tempo && result.analysis.tempo.confidence > 0.25
          ? Math.round(result.analysis.tempo.bpm)
          : null,
        keyTonic: result.analysis.key && result.analysis.key.confidence > 0.3
          ? result.analysis.key.tonic
          : null,
        keyMode: result.analysis.key && result.analysis.key.confidence > 0.3
          ? result.analysis.key.mode
          : null,
        duration: buffer.duration,
        embedding: embeddingFromAnalysis(result.analysis),
        createdAt: Date.now(),
      };
      await repo.saveSample(record);
      set((s) => ({ samples: [...s.samples, record] }));
      return record;
    } catch (err) {
      get().toast({
        kind: "error",
        title: `Could not add ${file.name} to the library`,
        detail: err instanceof Error ? err.message : String(err),
        ttl: 6000,
      });
      return null;
    }
  },

  async removeSample(id) {
    await repo.deleteSample(id);
    set((s) => ({ samples: s.samples.filter((x) => x.id !== id) }));
  },
}));

/* ───────────────────────────── helper functions ────────────────────────── */

function upsertMeta(list: ProjectMeta[], meta: ProjectMeta): ProjectMeta[] {
  const i = list.findIndex((m) => m.id === meta.id);
  if (i < 0) return [...list, meta];
  const next = [...list];
  next[i] = meta;
  return next;
}

function pickAudioTrack(doc: ProjectDoc, get: () => StoreState): string {
  const selected = get().selection.trackIds[0];
  const sel = doc.tracks.find((t) => t.id === selected && t.kind === "audio");
  if (sel) return sel.id;
  const existing = doc.tracks.find((t) => t.kind === "audio");
  if (existing) return existing.id;
  return get().addTrack("audio", "generic");
}

/** Decode every referenced blob back into the engine after opening a project. */
async function hydrateAudio(
  doc: ProjectDoc,
  set: (partial: Partial<StoreState>) => void,
  get: () => StoreState,
) {
  const engine = getEngine();
  const ctx = await engine.ensureContext().catch(() => null);
  if (!ctx) return;

  const missing: string[] = [];
  for (const file of doc.files) {
    if (engine.hasBuffer(file.id)) continue;
    try {
      const blob = await repo.getBlob(file.id);
      if (!blob) {
        missing.push(file.name);
        continue;
      }
      const buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
      engine.registerBuffer(file.id, buffer);
    } catch {
      missing.push(file.name);
    }
  }
  // re-schedule now that buffers exist
  const current = get().doc;
  if (current) engine.applyDoc(current, true);

  if (missing.length) {
    get().toast({
      kind: "error",
      title: `${missing.length} audio file${missing.length > 1 ? "s" : ""} could not be loaded`,
      detail: `${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}. Their clips are silent until the media is re-imported.`,
      ttl: 0,
    });
  }
  void set;
}

/**
 * If a project has no tempo/key set and the first analyzed file gives a confident
 * estimate, adopt it — but only as a suggestion the user is told about, never silently.
 */
function maybeAdoptMusicalContext(get: () => StoreState, fileId: string) {
  const state = get();
  const doc = state.doc;
  if (!doc) return;
  const file = fileById(doc, fileId);
  const analysis = file?.analysis;
  if (!analysis) return;

  const isFirst = doc.files.filter((f) => f.analysis).length === 1;
  if (!isFirst) return;

  const tempoOk = analysis.tempo && analysis.tempo.confidence >= 0.35;
  const keyOk = analysis.key && analysis.key.confidence >= 0.45;
  if (!tempoOk && !keyOk) return;

  const parts: string[] = [];
  if (tempoOk) parts.push(`${Math.round(analysis.tempo!.bpm)} BPM`);
  if (keyOk) parts.push(`${["C","C#","D","D#","E","F","F#","G","G#","A","A#","B"][analysis.key!.tonic]} ${analysis.key!.mode}`);

  state.toast({
    kind: "info",
    title: `Detected ${parts.join(" · ")}`,
    detail: "Apply this to the project?",
    ttl: 12000,
    action: {
      label: "Apply",
      run: () => {
        get().mutate("Adopt detected tempo/key", (d) => {
          if (tempoOk) d.bpm = Math.round(analysis.tempo!.bpm);
          if (keyOk) {
            d.keyTonic = analysis.key!.tonic;
            d.keyMode = analysis.key!.mode;
          }
        });
      },
    },
  });
}

function describeAnalysis(a: NonNullable<ProjectDoc["files"][number]["analysis"]>): string {
  const bits: string[] = [];
  if (a.lufsIntegrated !== null) bits.push(`${a.lufsIntegrated.toFixed(1)} LUFS`);
  if (a.tempo && a.tempo.confidence >= 0.3) bits.push(`~${Math.round(a.tempo.bpm)} BPM`);
  if (a.key && a.key.confidence >= 0.4) {
    bits.push(`${["C","C#","D","D#","E","F","F#","G","G#","A","A#","B"][a.key.tonic]} ${a.key.mode}`);
  }
  return bits.length ? bits.join(" · ") : "Waveform and measurements ready";
}

function guessCategory(name: string, duration: number): string {
  const n = name.toLowerCase();
  if (/\b(kick|808|sub)\b/.test(n)) return "drums-low";
  if (/\b(snare|clap|rim)\b/.test(n)) return "drums-mid";
  if (/\b(hat|hihat|cymbal|ride|crash|perc)\b/.test(n)) return "drums-high";
  if (/\b(loop|groove)\b/.test(n)) return "loop";
  if (/\b(vox|vocal|acap)\b/.test(n)) return "vocal";
  if (/\b(bass)\b/.test(n)) return "bass";
  if (/\b(pad|synth|lead|key|piano)\b/.test(n)) return "melodic";
  if (/\b(fx|riser|impact|sweep)\b/.test(n)) return "fx";
  return duration < 2 ? "one-shot" : "loop";
}

/* ──────────────────────────── convenience hooks ────────────────────────── */

export const useDoc = () => useStudio((s) => s.doc);
export const useSelection = () => useStudio((s) => s.selection);
export const useSettings = () => useStudio((s) => s.settings);

export function selectedTracks(state: StoreState): Track[] {
  if (!state.doc) return [];
  const ids = new Set(state.selection.trackIds);
  return state.doc.tracks.filter((t) => ids.has(t.id));
}

export function selectedClips(state: StoreState): Clip[] {
  if (!state.doc) return [];
  const ids = new Set(state.selection.clipIds);
  return state.doc.clips.filter((c) => ids.has(c.id));
}

export function projectLength(state: StoreState): number {
  return state.doc ? docDuration(state.doc) : 0;
}

export function findEffect(doc: ProjectDoc, trackId: string | "master", effectId: string): Effect | undefined {
  const list = trackId === "master" ? doc.masterEffects : doc.tracks.find((t) => t.id === trackId)?.effects;
  return list?.find((e) => e.id === effectId);
}

export type { StoreState };
export type StudioStore = typeof useStudio;
export type { Id };
