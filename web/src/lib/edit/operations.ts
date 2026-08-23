/**
 * Editing operations.
 *
 * Every function here is a pure transformation of a ProjectDoc draft. The store owns
 * cloning + undo; these functions just mutate the draft they are given. Keeping them
 * out of the store means the AI action executor and the UI run *identical* code paths —
 * an AI-issued split and a user-issued split cannot diverge.
 */

import { newId } from "../id";
import { docDuration, secondsPerBeat, snapTime } from "../project";
import type {
  AudioClip,
  AutomationLane,
  Clip,
  MidiClip,
  MidiNote,
  ProjectDoc,
  Track,
} from "../types";

/* ────────────────────────────────── clips ─────────────────────────────── */

export function findClip(doc: ProjectDoc, id: string): Clip | undefined {
  return doc.clips.find((c) => c.id === id);
}

/** Split a clip at an absolute timeline position. Returns the new right-hand clip id. */
export function splitClip(doc: ProjectDoc, clipId: string, at: number): string | null {
  const idx = doc.clips.findIndex((c) => c.id === clipId);
  if (idx < 0) return null;
  const clip = doc.clips[idx];
  const local = at - clip.start;
  // refuse degenerate splits — a 0-length clip is never what the user meant
  if (local <= 0.001 || local >= clip.duration - 0.001) return null;

  const leftDur = local;
  const rightDur = clip.duration - local;

  const right: Clip =
    clip.kind === "audio"
      ? {
          ...clip,
          id: newId("clp"),
          start: at,
          duration: rightDur,
          offset: clip.offset + local * clip.playbackRate,
          fadeIn: 0,
          fadeOut: clip.fadeOut,
        }
      : {
          ...clip,
          id: newId("clp"),
          start: at,
          duration: rightDur,
          fadeIn: 0,
          fadeOut: clip.fadeOut,
          notes: (clip as MidiClip).notes
            // keep notes that begin after the split, rebased to the new clip
            .filter((n) => n.start >= local)
            .map((n) => ({ ...n, id: newId("nt"), start: n.start - local })),
        };

  const left: Clip =
    clip.kind === "audio"
      ? { ...clip, duration: leftDur, fadeOut: Math.min(clip.fadeOut, leftDur) }
      : {
          ...clip,
          duration: leftDur,
          fadeOut: Math.min(clip.fadeOut, leftDur),
          notes: (clip as MidiClip).notes
            .filter((n) => n.start < local)
            // truncate a note that straddles the split rather than dropping it
            .map((n) => ({ ...n, duration: Math.min(n.duration, local - n.start) })),
        };

  doc.clips.splice(idx, 1, left, right);
  return right.id;
}

/** Move by a delta, clamped so clips never go negative. Optionally change track. */
export function moveClip(
  doc: ProjectDoc,
  clipId: string,
  deltaSeconds: number,
  targetTrackId?: string,
) {
  const clip = findClip(doc, clipId);
  if (!clip) return;
  clip.start = Math.max(0, clip.start + deltaSeconds);
  if (targetTrackId) {
    const target = doc.tracks.find((t) => t.id === targetTrackId);
    // audio clips can't live on MIDI tracks and vice versa
    if (target && isCompatible(clip, target)) clip.trackId = targetTrackId;
  }
}

export function isCompatible(clip: Clip, track: Track): boolean {
  if (track.kind === "bus" || track.kind === "master") return false;
  return clip.kind === "audio" ? track.kind === "audio" : track.kind === "midi";
}

/**
 * Trim from either edge. For audio, trimming the left edge also advances the source
 * offset so the audio under the clip does not slide.
 */
export function trimClip(
  doc: ProjectDoc,
  clipId: string,
  edge: "start" | "end",
  newTime: number,
  minDuration = 0.02,
) {
  const clip = findClip(doc, clipId);
  if (!clip) return;

  if (edge === "start") {
    const maxStart = clip.start + clip.duration - minDuration;
    let start = Math.max(0, Math.min(newTime, maxStart));
    if (clip.kind === "audio") {
      // don't allow trimming past the head of the source file
      const rate = clip.playbackRate || 1;
      const minStart = clip.start - clip.offset / rate;
      start = Math.max(start, minStart);
      const delta = start - clip.start;
      clip.offset = Math.max(0, clip.offset + delta * rate);
    }
    const delta = start - clip.start;
    clip.start = start;
    clip.duration = Math.max(minDuration, clip.duration - delta);
    clip.fadeIn = Math.min(clip.fadeIn, clip.duration);
  } else {
    const end = Math.max(clip.start + minDuration, newTime);
    clip.duration = end - clip.start;
    clip.fadeOut = Math.min(clip.fadeOut, clip.duration);
    clip.fadeIn = Math.min(clip.fadeIn, clip.duration);
  }
}

export function duplicateClip(doc: ProjectDoc, clipId: string, at?: number): string | null {
  const clip = findClip(doc, clipId);
  if (!clip) return null;
  const copy: Clip =
    clip.kind === "midi"
      ? {
          ...clip,
          id: newId("clp"),
          start: at ?? clip.start + clip.duration,
          notes: (clip as MidiClip).notes.map((n) => ({ ...n, id: newId("nt") })),
        }
      : { ...clip, id: newId("clp"), start: at ?? clip.start + clip.duration };
  doc.clips.push(copy);
  return copy.id;
}

export function deleteClips(doc: ProjectDoc, clipIds: string[]) {
  const set = new Set(clipIds);
  doc.clips = doc.clips.filter((c) => !set.has(c.id));
}

export function setClipFade(doc: ProjectDoc, clipId: string, edge: "in" | "out", seconds: number) {
  const clip = findClip(doc, clipId);
  if (!clip) return;
  const v = Math.max(0, Math.min(seconds, clip.duration));
  if (edge === "in") clip.fadeIn = Math.min(v, clip.duration - clip.fadeOut);
  else clip.fadeOut = Math.min(v, clip.duration - clip.fadeIn);
}

/**
 * Crossfade two adjacent clips: extend the later clip left into the earlier one and
 * set complementary fades. Only valid when they overlap or touch on the same track.
 */
export function crossfade(doc: ProjectDoc, aId: string, bId: string, seconds: number): boolean {
  const a = findClip(doc, aId);
  const b = findClip(doc, bId);
  if (!a || !b || a.trackId !== b.trackId) return false;
  const [first, second] = a.start <= b.start ? [a, b] : [b, a];
  const firstEnd = first.start + first.duration;
  const gap = second.start - firstEnd;
  if (gap > 0.001) return false; // not adjacent

  const overlap = Math.min(seconds, first.duration, second.duration);
  if (overlap <= 0) return false;

  // pull the second clip earlier so the two genuinely overlap
  const shift = Math.max(0, overlap - -gap);
  if (shift > 0) {
    second.start -= shift;
    if (second.kind === "audio") {
      const rate = second.playbackRate || 1;
      second.offset = Math.max(0, second.offset - shift * rate);
    }
    second.duration += shift;
  }
  first.fadeOut = overlap;
  second.fadeIn = overlap;
  return true;
}

/** Repeat a clip `times` more times, back to back. */
export function loopClip(doc: ProjectDoc, clipId: string, times: number): string[] {
  const clip = findClip(doc, clipId);
  if (!clip || times < 1) return [];
  const created: string[] = [];
  for (let i = 1; i <= times; i++) {
    const id = duplicateClip(doc, clipId, clip.start + clip.duration * i);
    if (id) created.push(id);
  }
  return created;
}

export function setClipGain(doc: ProjectDoc, clipId: string, gain: number) {
  const clip = findClip(doc, clipId);
  if (clip) clip.gain = Math.max(0, Math.min(4, gain));
}

/**
 * Time-stretch by changing playback rate. Pitch follows — this is resampling, not a
 * phase-vocoder. The UI labels it accordingly; formant-preserving stretch is a
 * native-engine feature (see ARCHITECTURE.md).
 */
export function stretchClip(doc: ProjectDoc, clipId: string, factor: number) {
  const clip = findClip(doc, clipId);
  if (!clip || clip.kind !== "audio" || factor <= 0) return;
  const audio = clip as AudioClip;
  const oldRate = audio.playbackRate || 1;
  const newRate = Math.max(0.25, Math.min(4, oldRate / factor));
  audio.duration = audio.duration * (oldRate / newRate);
  audio.playbackRate = newRate;
}

/* ────────────────────────────────── MIDI ──────────────────────────────── */

export function addNote(doc: ProjectDoc, clipId: string, note: Omit<MidiNote, "id">): string | null {
  const clip = findClip(doc, clipId);
  if (!clip || clip.kind !== "midi") return null;
  const n: MidiNote = {
    id: newId("nt"),
    start: Math.max(0, note.start),
    duration: Math.max(0.01, note.duration),
    pitch: Math.max(0, Math.min(127, Math.round(note.pitch))),
    velocity: Math.max(1, Math.min(127, Math.round(note.velocity))),
  };
  (clip as MidiClip).notes.push(n);
  growClipToFitNotes(clip as MidiClip);
  return n.id;
}

export function updateNotes(
  doc: ProjectDoc,
  clipId: string,
  noteIds: string[],
  patch: (n: MidiNote) => void,
) {
  const clip = findClip(doc, clipId);
  if (!clip || clip.kind !== "midi") return;
  const set = new Set(noteIds);
  for (const n of (clip as MidiClip).notes) {
    if (!set.has(n.id)) continue;
    patch(n);
    n.start = Math.max(0, n.start);
    n.duration = Math.max(0.01, n.duration);
    n.pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
    n.velocity = Math.max(1, Math.min(127, Math.round(n.velocity)));
  }
  growClipToFitNotes(clip as MidiClip);
}

export function deleteNotes(doc: ProjectDoc, clipId: string, noteIds: string[]) {
  const clip = findClip(doc, clipId);
  if (!clip || clip.kind !== "midi") return;
  const set = new Set(noteIds);
  (clip as MidiClip).notes = (clip as MidiClip).notes.filter((n) => !set.has(n.id));
}

/** A MIDI clip always covers its notes; otherwise notes would be silently unplayable. */
function growClipToFitNotes(clip: MidiClip) {
  let end = 0;
  for (const n of clip.notes) end = Math.max(end, n.start + n.duration);
  if (end > clip.duration) clip.duration = end;
}

export function quantizeNotes(
  doc: ProjectDoc,
  clipId: string,
  noteIds: string[] | null,
  division: number,
  strength = 1,
  alsoDuration = false,
) {
  const clip = findClip(doc, clipId);
  if (!clip || clip.kind !== "midi") return;
  const step = secondsPerBeat(doc.bpm) / division;
  const set = noteIds ? new Set(noteIds) : null;

  for (const n of (clip as MidiClip).notes) {
    if (set && !set.has(n.id)) continue;
    const target = Math.round(n.start / step) * step;
    n.start = n.start + (target - n.start) * strength;
    if (alsoDuration) {
      const dTarget = Math.max(step, Math.round(n.duration / step) * step);
      n.duration = n.duration + (dTarget - n.duration) * strength;
    }
    n.start = Math.max(0, n.start);
  }
  growClipToFitNotes(clip as MidiClip);
}

/** Randomize timing and velocity slightly — the opposite of quantize. */
export function humanizeNotes(
  doc: ProjectDoc,
  clipId: string,
  noteIds: string[] | null,
  timingMs: number,
  velocityAmount: number,
) {
  const clip = findClip(doc, clipId);
  if (!clip || clip.kind !== "midi") return;
  const set = noteIds ? new Set(noteIds) : null;
  for (const n of (clip as MidiClip).notes) {
    if (set && !set.has(n.id)) continue;
    n.start = Math.max(0, n.start + ((Math.random() * 2 - 1) * timingMs) / 1000);
    n.velocity = Math.max(
      1,
      Math.min(127, Math.round(n.velocity + (Math.random() * 2 - 1) * velocityAmount)),
    );
  }
}

export function transposeNotes(
  doc: ProjectDoc,
  clipId: string,
  noteIds: string[] | null,
  semitones: number,
) {
  updateNotes(doc, clipId, noteIds ?? allNoteIds(doc, clipId), (n) => {
    n.pitch += semitones;
  });
}

export function allNoteIds(doc: ProjectDoc, clipId: string): string[] {
  const clip = findClip(doc, clipId);
  return clip && clip.kind === "midi" ? (clip as MidiClip).notes.map((n) => n.id) : [];
}

/* ────────────────────────────────── tracks ────────────────────────────── */

export function reorderTrack(doc: ProjectDoc, trackId: string, newIndex: number) {
  const sorted = [...doc.tracks].sort((a, b) => a.order - b.order);
  const from = sorted.findIndex((t) => t.id === trackId);
  if (from < 0) return;
  const [moved] = sorted.splice(from, 1);
  sorted.splice(Math.max(0, Math.min(sorted.length, newIndex)), 0, moved);
  sorted.forEach((t, i) => {
    t.order = i;
  });
}

export function deleteTrack(doc: ProjectDoc, trackId: string) {
  doc.tracks = doc.tracks.filter((t) => t.id !== trackId);
  doc.clips = doc.clips.filter((c) => c.trackId !== trackId);
  // repair routing and sends that pointed at the removed track
  for (const t of doc.tracks) {
    if (t.outputId === trackId) t.outputId = "master";
    t.sends = t.sends.filter((s) => s.targetTrackId !== trackId);
  }
  doc.tracks.sort((a, b) => a.order - b.order).forEach((t, i) => {
    t.order = i;
  });
}

export function duplicateTrack(doc: ProjectDoc, trackId: string): string | null {
  const track = doc.tracks.find((t) => t.id === trackId);
  if (!track) return null;
  const copy: Track = structuredClone(track);
  copy.id = newId("trk");
  copy.name = `${track.name} copy`;
  copy.order = track.order + 0.5;
  copy.soloed = false;
  copy.effects = copy.effects.map((e) => ({ ...e, id: newId("fx") }));
  copy.sends = copy.sends.map((s) => ({ ...s, id: newId("snd") }));
  copy.automation = copy.automation.map((l) => ({
    ...l,
    id: newId("lane"),
    points: l.points.map((p) => ({ ...p, id: newId("pt") })),
  }));
  doc.tracks.push(copy);

  for (const clip of doc.clips.filter((c) => c.trackId === trackId)) {
    const c: Clip =
      clip.kind === "midi"
        ? {
            ...clip,
            id: newId("clp"),
            trackId: copy.id,
            notes: (clip as MidiClip).notes.map((n) => ({ ...n, id: newId("nt") })),
          }
        : { ...clip, id: newId("clp"), trackId: copy.id };
    doc.clips.push(c);
  }

  doc.tracks.sort((a, b) => a.order - b.order).forEach((t, i) => {
    t.order = i;
  });
  return copy.id;
}

/* ──────────────────────────────── automation ──────────────────────────── */

export function ensureLane(doc: ProjectDoc, trackId: string, target: string): AutomationLane | null {
  const track = doc.tracks.find((t) => t.id === trackId);
  if (!track) return null;
  let lane = track.automation.find((l) => l.target === target);
  if (!lane) {
    lane = { id: newId("lane"), target, points: [], visible: true };
    track.automation.push(lane);
  }
  return lane;
}

export function addAutomationPoint(
  doc: ProjectDoc,
  trackId: string,
  target: string,
  time: number,
  value: number,
): string | null {
  const lane = ensureLane(doc, trackId, target);
  if (!lane) return null;
  const id = newId("pt");
  lane.points.push({
    id,
    time: Math.max(0, time),
    value: Math.max(0, Math.min(1, value)),
    curve: "linear",
  });
  lane.points.sort((a, b) => a.time - b.time);
  return id;
}

export function removeAutomationPoint(doc: ProjectDoc, trackId: string, pointId: string) {
  const track = doc.tracks.find((t) => t.id === trackId);
  if (!track) return;
  for (const lane of track.automation) {
    lane.points = lane.points.filter((p) => p.id !== pointId);
  }
}

/* ────────────────────────────── sections/markers ──────────────────────── */

export function addSection(doc: ProjectDoc, name: string, start: number, end: number, color: string) {
  const id = newId("sec");
  doc.sections.push({ id, name, start: Math.max(0, start), end: Math.max(start + 0.1, end), color });
  doc.sections.sort((a, b) => a.start - b.start);
  return id;
}

export function addMarker(doc: ProjectDoc, name: string, time: number, color: string) {
  const id = newId("mk");
  doc.markers.push({ id, name, time: Math.max(0, time), color });
  doc.markers.sort((a, b) => a.time - b.time);
  return id;
}

/**
 * Duplicate everything inside a time range and paste it directly after.
 * This is the "double the chorus" primitive the arrangement AI leans on.
 */
export function duplicateRange(
  doc: ProjectDoc,
  start: number,
  end: number,
  trackIds: string[] | null,
): string[] {
  const length = end - start;
  if (length <= 0) return [];
  const allowed = trackIds ? new Set(trackIds) : null;
  const created: string[] = [];

  for (const clip of [...doc.clips]) {
    if (allowed && !allowed.has(clip.trackId)) continue;
    const clipEnd = clip.start + clip.duration;
    if (clipEnd <= start || clip.start >= end) continue;

    // clamp the copy to the range so we don't drag in material from outside it
    const copyStart = Math.max(clip.start, start);
    const copyEnd = Math.min(clipEnd, end);
    const headTrim = copyStart - clip.start;

    const base = {
      ...clip,
      id: newId("clp"),
      start: copyStart + length,
      duration: copyEnd - copyStart,
    };

    const copy: Clip =
      clip.kind === "audio"
        ? { ...(base as AudioClip), offset: clip.offset + headTrim * (clip.playbackRate || 1) }
        : {
            ...(base as MidiClip),
            notes: (clip as MidiClip).notes
              .filter((n) => n.start + n.duration > headTrim && n.start < copyEnd - clip.start)
              .map((n) => ({
                ...n,
                id: newId("nt"),
                start: Math.max(0, n.start - headTrim),
              })),
          };

    doc.clips.push(copy);
    created.push(copy.id);
  }

  // copy any sections inside the range too
  for (const s of [...doc.sections]) {
    if (s.start >= start && s.end <= end) {
      doc.sections.push({
        ...s,
        id: newId("sec"),
        start: s.start + length,
        end: s.end + length,
      });
    }
  }
  doc.sections.sort((a, b) => a.start - b.start);
  return created;
}

/* ────────────────────────────────── misc ──────────────────────────────── */

export function snapIfEnabled(
  doc: ProjectDoc,
  time: number,
  enabled: boolean,
  division: number,
): number {
  return enabled ? snapTime(doc, time, division) : time;
}

export function projectEnd(doc: ProjectDoc) {
  return docDuration(doc);
}
