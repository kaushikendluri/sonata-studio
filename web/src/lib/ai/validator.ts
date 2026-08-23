/**
 * Safety validator.
 *
 * Runs between "the model proposed something" and "the document changed". It:
 *   1. checks the action is a shape we know
 *   2. checks every referenced entity actually exists in the current document
 *   3. clamps every numeric parameter into its schema's legal range
 *   4. rejects semantically impossible actions (routing cycles, cross-kind clips)
 *   5. produces the human-readable summary the confirmation card shows
 *
 * A validated action is guaranteed applicable: the executor never has to defend
 * itself against malformed input, so there is exactly one place to audit.
 */

import type { ProjectDoc } from "@/lib/types";
import { EFFECT_DEFS, paramDef, enumDef, isAutomatable } from "@/lib/audio/effects";
import { INSTRUMENT_DEFS } from "@/lib/audio/instruments";
import { NOTE_NAMES } from "@/lib/types";
import { formatTime } from "@/lib/project";
import { ACTION_RISK, isAiAction, type AiAction, type EditableParam } from "./actions";

export interface ValidationOk {
  ok: true;
  /** the action after clamping — this is what gets applied */
  action: AiAction;
  summary: string;
  risk: ReturnType<() => never> extends never ? (typeof ACTION_RISK)[keyof typeof ACTION_RISK] : never;
  editable: EditableParam[];
  /** non-fatal notes, e.g. "gain was clamped from +30 dB to +24 dB" */
  warnings: string[];
}

export interface ValidationFail {
  ok: false;
  reason: string;
}

export type ValidationResult =
  | (Omit<ValidationOk, "risk"> & { risk: "safe" | "moderate" | "destructive" })
  | ValidationFail;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const dbToGain = (db: number) => Math.pow(10, db / 20);
const gainToDb = (g: number) => (g > 0 ? 20 * Math.log10(g) : -Infinity);

/** Hard ceilings that no AI action may exceed regardless of what it asks for. */
const LIMITS = {
  gainDb: { min: -60, max: 12 },
  tempo: { min: 20, max: 300 },
  maxNotesPerAction: 512,
  maxAutomationPoints: 512,
  maxDuplicateSeconds: 600,
  maxTrackNameLength: 60,
};

export function validateAction(doc: ProjectDoc, raw: unknown): ValidationResult {
  if (!isAiAction(raw)) {
    const t = (raw as { type?: unknown })?.type;
    return {
      ok: false,
      reason: t ? `Unknown action type "${String(t)}"` : "Not a recognisable action object",
    };
  }

  const action = structuredClone(raw);
  const warnings: string[] = [];
  const editable: EditableParam[] = [];
  const risk = ACTION_RISK[action.type];

  const track = (id: string) =>
    id === "master" ? null : doc.tracks.find((t) => t.id === id);
  const trackName = (id: string) =>
    id === "master" ? "Master" : (track(id)?.name ?? id);

  switch (action.type) {
    /* ── tracks ─────────────────────────────────────────────────────────── */

    case "create_track": {
      if (!action.name?.trim()) return { ok: false, reason: "Track name is required" };
      action.name = action.name.trim().slice(0, LIMITS.maxTrackNameLength);
      if (!["audio", "midi", "bus"].includes(action.kind)) {
        return { ok: false, reason: `Cannot create a track of kind "${action.kind}"` };
      }
      if (action.instrument && !(action.instrument in INSTRUMENT_DEFS)) {
        warnings.push(`Unknown instrument "${action.instrument}" — using the default for the role`);
        delete action.instrument;
      }
      editable.push({ path: "name", label: "Name", kind: "text", value: action.name });
      return done(action, `Create ${action.kind} track "${action.name}"`, risk, editable, warnings);
    }

    case "delete_track": {
      const t = track(action.trackId);
      if (!t) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      const clips = doc.clips.filter((c) => c.trackId === t.id).length;
      return done(
        action,
        `Delete track "${t.name}"${clips ? ` and its ${clips} clip${clips > 1 ? "s" : ""}` : ""}`,
        risk,
        editable,
        warnings,
      );
    }

    case "rename_track": {
      const t = track(action.trackId);
      if (!t) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      if (!action.name?.trim()) return { ok: false, reason: "New name is empty" };
      action.name = action.name.trim().slice(0, LIMITS.maxTrackNameLength);
      editable.push({ path: "name", label: "Name", kind: "text", value: action.name });
      return done(action, `Rename "${t.name}" to "${action.name}"`, risk, editable, warnings);
    }

    /* ── mixer ──────────────────────────────────────────────────────────── */

    case "adjust_gain": {
      if (action.trackId !== "master" && !track(action.trackId)) {
        return { ok: false, reason: `Track ${action.trackId} does not exist` };
      }
      const currentGain =
        action.trackId === "master" ? doc.masterVolume : track(action.trackId)!.volume;
      const currentDb = gainToDb(currentGain);

      if (action.absoluteDb === undefined && action.deltaDb === undefined) {
        return { ok: false, reason: "adjust_gain needs either deltaDb or absoluteDb" };
      }

      let targetDb =
        action.absoluteDb !== undefined
          ? action.absoluteDb
          : currentDb + (action.deltaDb ?? 0);
      if (!Number.isFinite(targetDb)) return { ok: false, reason: "Gain value is not a number" };

      const clamped = clamp(targetDb, LIMITS.gainDb.min, LIMITS.gainDb.max);
      if (Math.abs(clamped - targetDb) > 0.01) {
        warnings.push(`Clamped ${targetDb.toFixed(1)} dB to ${clamped.toFixed(1)} dB`);
      }
      targetDb = clamped;

      // normalize to an absolute action so re-applying is idempotent
      const normalized: AiAction = {
        type: "adjust_gain",
        trackId: action.trackId,
        absoluteDb: Number(targetDb.toFixed(2)),
      };
      const delta = targetDb - currentDb;
      editable.push({
        path: "absoluteDb",
        label: "Level",
        kind: "number",
        value: Number(targetDb.toFixed(2)),
        min: LIMITS.gainDb.min,
        max: LIMITS.gainDb.max,
        step: 0.1,
        unit: "dB",
      });
      return done(
        normalized,
        `${delta >= 0 ? "Raise" : "Reduce"} ${trackName(action.trackId)} by ${Math.abs(delta).toFixed(1)} dB (to ${targetDb.toFixed(1)} dB)`,
        risk,
        editable,
        warnings,
      );
    }

    case "adjust_pan": {
      const t = track(action.trackId);
      if (!t) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      if (!Number.isFinite(action.value)) return { ok: false, reason: "Pan value is not a number" };
      const v = clamp(action.value, -1, 1);
      if (Math.abs(v - action.value) > 0.001) warnings.push("Pan clamped to -1…1");
      action.value = Number(v.toFixed(3));
      editable.push({
        path: "value",
        label: "Pan",
        kind: "number",
        value: action.value,
        min: -1,
        max: 1,
        step: 0.01,
      });
      const side = v === 0 ? "centre" : `${Math.round(Math.abs(v) * 100)}% ${v > 0 ? "right" : "left"}`;
      return done(action, `Pan "${t.name}" to ${side}`, risk, editable, warnings);
    }

    case "set_mute": {
      const t = track(action.trackId);
      if (!t) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      return done(
        action,
        `${action.muted ? "Mute" : "Unmute"} "${t.name}"`,
        risk,
        editable,
        warnings,
      );
    }

    /* ── effects ────────────────────────────────────────────────────────── */

    case "add_effect": {
      if (action.trackId !== "master" && !track(action.trackId)) {
        return { ok: false, reason: `Track ${action.trackId} does not exist` };
      }
      const def = EFFECT_DEFS[action.effect];
      if (!def) return { ok: false, reason: `Unknown effect "${action.effect}"` };

      const cleaned = clampEffectParams(action.effect, action.params ?? {}, warnings);
      action.params = cleaned;
      for (const [id, value] of Object.entries(cleaned)) {
        const p = paramDef(action.effect, id);
        if (p && typeof value === "number") {
          editable.push({
            path: `params.${id}`,
            label: p.label,
            kind: "number",
            value,
            min: p.min,
            max: p.max,
            step: p.step,
            unit: p.unit,
          });
        }
      }
      const chain =
        action.trackId === "master" ? doc.masterEffects : track(action.trackId)!.effects;
      if (chain.length >= 12) {
        return { ok: false, reason: `${trackName(action.trackId)} already has 12 effects — remove one first` };
      }
      return done(
        action,
        `Add ${def.label} to ${trackName(action.trackId)}`,
        risk,
        editable,
        warnings,
      );
    }

    case "modify_effect": {
      const chain =
        action.trackId === "master" ? doc.masterEffects : track(action.trackId)?.effects;
      if (!chain) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      const fx = chain.find((e) => e.id === action.effectId);
      if (!fx) {
        return { ok: false, reason: `${trackName(action.trackId)} has no effect with id ${action.effectId}` };
      }
      const cleaned = clampEffectParams(fx.type, action.params, warnings);
      if (Object.keys(cleaned).length === 0) {
        return { ok: false, reason: `No valid parameters for a ${fx.type} in that request` };
      }
      action.params = cleaned;

      const changes: string[] = [];
      for (const [id, value] of Object.entries(cleaned)) {
        const p = paramDef(fx.type, id);
        if (p && typeof value === "number") {
          changes.push(`${p.label} → ${p.format ? p.format(value) : value.toFixed(2)}`);
          editable.push({
            path: `params.${id}`,
            label: p.label,
            kind: "number",
            value,
            min: p.min,
            max: p.max,
            step: p.step,
            unit: p.unit,
          });
        } else {
          changes.push(`${id} → ${value}`);
        }
      }
      return done(
        action,
        `${EFFECT_DEFS[fx.type].label} on ${trackName(action.trackId)}: ${changes.join(", ")}`,
        risk,
        editable,
        warnings,
      );
    }

    case "remove_effect": {
      const chain =
        action.trackId === "master" ? doc.masterEffects : track(action.trackId)?.effects;
      if (!chain) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      const fx = chain.find((e) => e.id === action.effectId);
      if (!fx) return { ok: false, reason: `Effect ${action.effectId} not found` };
      return done(
        action,
        `Remove ${EFFECT_DEFS[fx.type].label} from ${trackName(action.trackId)}`,
        risk,
        editable,
        warnings,
      );
    }

    /* ── MIDI ───────────────────────────────────────────────────────────── */

    case "create_midi": {
      const t = track(action.trackId);
      if (!t) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      if (t.kind !== "midi") {
        return { ok: false, reason: `"${t.name}" is an ${t.kind} track — MIDI clips need a MIDI track` };
      }
      if (!Array.isArray(action.notes) || action.notes.length === 0) {
        return { ok: false, reason: "No notes supplied" };
      }
      if (action.notes.length > LIMITS.maxNotesPerAction) {
        return { ok: false, reason: `Too many notes (${action.notes.length}); limit is ${LIMITS.maxNotesPerAction}` };
      }
      action.start = Math.max(0, Number(action.start) || 0);
      action.duration = Math.max(0.1, Number(action.duration) || 1);
      action.notes = action.notes
        .filter((n) => Number.isFinite(n.pitch) && Number.isFinite(n.start))
        .map((n) => ({
          start: Math.max(0, Number(n.start) || 0),
          duration: Math.max(0.01, Number(n.duration) || 0.25),
          pitch: Math.round(clamp(Number(n.pitch), 0, 127)),
          velocity: Math.round(clamp(Number(n.velocity) || 90, 1, 127)),
        }));
      if (action.notes.length === 0) return { ok: false, reason: "All supplied notes were invalid" };

      const span = Math.max(...action.notes.map((n) => n.start + n.duration));
      if (span > action.duration) {
        action.duration = span;
        warnings.push("Clip lengthened so every note fits inside it");
      }
      return done(
        action,
        `Create a ${action.notes.length}-note MIDI clip on "${t.name}" at ${formatTime(action.start, false)}`,
        risk,
        editable,
        warnings,
      );
    }

    case "modify_midi": {
      const clip = doc.clips.find((c) => c.id === action.clipId);
      if (!clip) return { ok: false, reason: `Clip ${action.clipId} does not exist` };
      if (clip.kind !== "midi") return { ok: false, reason: `"${clip.name}" is an audio clip` };
      const noteCount = clip.notes.length;
      if (noteCount === 0) return { ok: false, reason: `"${clip.name}" has no notes to modify` };

      let label: string;
      switch (action.operation) {
        case "quantize": {
          const div = [1, 2, 4, 8, 16].includes(action.division ?? 4) ? action.division! : 4;
          action.division = div;
          action.amount = clamp(Number(action.amount) || 1, 0, 1);
          label = `Quantize ${noteCount} notes in "${clip.name}" to 1/${div} at ${Math.round(action.amount * 100)}% strength`;
          editable.push({ path: "amount", label: "Strength", kind: "number", value: action.amount, min: 0, max: 1, step: 0.05 });
          break;
        }
        case "humanize":
          action.amount = clamp(Number(action.amount) || 15, 0, 80);
          label = `Humanize ${noteCount} notes in "${clip.name}" by ±${action.amount.toFixed(0)} ms`;
          editable.push({ path: "amount", label: "Amount", kind: "number", value: action.amount, min: 0, max: 80, step: 1, unit: "ms" });
          break;
        case "transpose":
          action.amount = Math.round(clamp(Number(action.amount) || 0, -36, 36));
          if (action.amount === 0) return { ok: false, reason: "Transpose amount is 0 semitones" };
          label = `Transpose "${clip.name}" by ${action.amount > 0 ? "+" : ""}${action.amount} semitones`;
          editable.push({ path: "amount", label: "Semitones", kind: "number", value: action.amount, min: -36, max: 36, step: 1 });
          break;
        case "velocity":
          action.amount = Math.round(clamp(Number(action.amount) || 0, -100, 100));
          if (action.amount === 0) return { ok: false, reason: "Velocity change is 0" };
          label = `${action.amount > 0 ? "Raise" : "Lower"} velocity of "${clip.name}" by ${Math.abs(action.amount)}`;
          editable.push({ path: "amount", label: "Velocity", kind: "number", value: action.amount, min: -100, max: 100, step: 1 });
          break;
        default:
          return { ok: false, reason: `Unknown MIDI operation "${(action as { operation: string }).operation}"` };
      }
      return done(action, label, risk, editable, warnings);
    }

    /* ── arrangement ────────────────────────────────────────────────────── */

    case "create_marker": {
      if (!action.name?.trim()) return { ok: false, reason: "Marker name is required" };
      action.name = action.name.trim().slice(0, 60);
      action.time = Math.max(0, Number(action.time) || 0);
      return done(action, `Add marker "${action.name}" at ${formatTime(action.time, false)}`, risk, editable, warnings);
    }

    case "create_section": {
      if (!action.name?.trim()) return { ok: false, reason: "Section name is required" };
      action.name = action.name.trim().slice(0, 60);
      action.start = Math.max(0, Number(action.start) || 0);
      action.end = Number(action.end);
      if (!Number.isFinite(action.end) || action.end <= action.start) {
        return { ok: false, reason: "Section end must be after its start" };
      }
      const overlap = doc.sections.find((s) => s.start < action.end && s.end > action.start);
      if (overlap) warnings.push(`Overlaps the existing section "${overlap.name}"`);
      return done(
        action,
        `Mark "${action.name}" from ${formatTime(action.start, false)} to ${formatTime(action.end, false)}`,
        risk,
        editable,
        warnings,
      );
    }

    case "duplicate_region": {
      action.start = Math.max(0, Number(action.start) || 0);
      action.end = Number(action.end);
      if (!Number.isFinite(action.end) || action.end <= action.start) {
        return { ok: false, reason: "Region end must be after its start" };
      }
      if (action.end - action.start > LIMITS.maxDuplicateSeconds) {
        return { ok: false, reason: `Region is longer than the ${LIMITS.maxDuplicateSeconds}s limit` };
      }
      if (action.trackIds) {
        const missing = action.trackIds.filter((id) => !track(id));
        if (missing.length) return { ok: false, reason: `Unknown track(s): ${missing.join(", ")}` };
      }
      const affected = doc.clips.filter(
        (c) =>
          c.start < action.end &&
          c.start + c.duration > action.start &&
          (!action.trackIds || action.trackIds.includes(c.trackId)),
      ).length;
      if (affected === 0) return { ok: false, reason: "That region contains no clips to duplicate" };
      return done(
        action,
        `Duplicate ${formatTime(action.start, false)}–${formatTime(action.end, false)} (${affected} clip${affected > 1 ? "s" : ""})`,
        risk,
        editable,
        warnings,
      );
    }

    /* ── clips ──────────────────────────────────────────────────────────── */

    case "set_clip_gain": {
      const clip = doc.clips.find((c) => c.id === action.clipId);
      if (!clip) return { ok: false, reason: `Clip ${action.clipId} does not exist` };
      const db = clamp(Number(action.gainDb) || 0, -40, 12);
      if (Math.abs(db - action.gainDb) > 0.01) warnings.push("Clip gain clamped to -40…+12 dB");
      action.gainDb = Number(db.toFixed(2));
      editable.push({ path: "gainDb", label: "Gain", kind: "number", value: action.gainDb, min: -40, max: 12, step: 0.1, unit: "dB" });
      return done(action, `Set "${clip.name}" clip gain to ${db.toFixed(1)} dB`, risk, editable, warnings);
    }

    case "set_clip_fade": {
      const clip = doc.clips.find((c) => c.id === action.clipId);
      if (!clip) return { ok: false, reason: `Clip ${action.clipId} does not exist` };
      const s = clamp(Number(action.seconds) || 0, 0, clip.duration);
      if (Math.abs(s - action.seconds) > 0.001) {
        warnings.push(`Fade clamped to the clip length (${clip.duration.toFixed(2)}s)`);
      }
      action.seconds = Number(s.toFixed(3));
      editable.push({ path: "seconds", label: "Length", kind: "number", value: action.seconds, min: 0, max: clip.duration, step: 0.01, unit: "s" });
      return done(
        action,
        `Set ${action.edge === "in" ? "fade-in" : "fade-out"} on "${clip.name}" to ${s.toFixed(2)}s`,
        risk,
        editable,
        warnings,
      );
    }

    case "split_clip": {
      const clip = doc.clips.find((c) => c.id === action.clipId);
      if (!clip) return { ok: false, reason: `Clip ${action.clipId} does not exist` };
      const at = Number(action.at);
      if (!Number.isFinite(at) || at <= clip.start + 0.001 || at >= clip.start + clip.duration - 0.001) {
        return { ok: false, reason: `Split point ${formatTime(at, false)} is outside "${clip.name}"` };
      }
      return done(action, `Split "${clip.name}" at ${formatTime(at, false)}`, risk, editable, warnings);
    }

    /* ── project ────────────────────────────────────────────────────────── */

    case "set_tempo": {
      const bpm = Number(action.bpm);
      if (!Number.isFinite(bpm)) return { ok: false, reason: "Tempo is not a number" };
      const c = clamp(bpm, LIMITS.tempo.min, LIMITS.tempo.max);
      if (Math.abs(c - bpm) > 0.01) warnings.push(`Tempo clamped to ${c} BPM`);
      action.bpm = Number(c.toFixed(2));
      if (doc.clips.some((cl) => cl.kind === "audio")) {
        warnings.push("Audio clips do not follow tempo changes — they stay at their recorded speed");
      }
      editable.push({ path: "bpm", label: "Tempo", kind: "number", value: action.bpm, min: LIMITS.tempo.min, max: LIMITS.tempo.max, step: 0.5, unit: "BPM" });
      return done(action, `Set tempo to ${action.bpm} BPM (from ${doc.bpm})`, risk, editable, warnings);
    }

    case "set_key": {
      const tonic = Math.round(Number(action.tonic));
      if (!Number.isFinite(tonic) || tonic < 0 || tonic > 11) {
        return { ok: false, reason: "Key tonic must be 0-11 (0 = C)" };
      }
      if (action.mode !== "major" && action.mode !== "minor") {
        return { ok: false, reason: `Unknown mode "${action.mode}"` };
      }
      action.tonic = tonic;
      return done(action, `Set project key to ${NOTE_NAMES[tonic]} ${action.mode}`, risk, editable, warnings);
    }

    /* ── routing ────────────────────────────────────────────────────────── */

    case "add_send": {
      const from = track(action.trackId);
      const to = track(action.targetTrackId);
      if (!from) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      if (!to) return { ok: false, reason: `Send target ${action.targetTrackId} does not exist` };
      if (from.id === to.id) return { ok: false, reason: "A track cannot send to itself" };
      if (to.kind !== "bus") {
        return { ok: false, reason: `"${to.name}" is not a bus — sends must target a bus track` };
      }
      if (createsCycle(doc, from.id, to.id)) {
        return { ok: false, reason: `Sending "${from.name}" to "${to.name}" would create a feedback loop` };
      }
      const amount = clamp(Number(action.amount) || 0, 0, 1.5);
      action.amount = Number(amount.toFixed(3));
      editable.push({ path: "amount", label: "Send", kind: "number", value: action.amount, min: 0, max: 1.5, step: 0.01 });
      return done(
        action,
        `Send ${Math.round(amount * 100)}% of "${from.name}" to "${to.name}"`,
        risk,
        editable,
        warnings,
      );
    }

    case "set_automation": {
      const t = track(action.trackId);
      if (!t) return { ok: false, reason: `Track ${action.trackId} does not exist` };
      if (!Array.isArray(action.points) || action.points.length === 0) {
        return { ok: false, reason: "No automation points supplied" };
      }
      if (action.points.length > LIMITS.maxAutomationPoints) {
        return { ok: false, reason: `Too many automation points (limit ${LIMITS.maxAutomationPoints})` };
      }
      if (action.target !== "volume" && action.target !== "pan") {
        const m = /^effect:([^:]+):(.+)$/.exec(action.target);
        if (!m) return { ok: false, reason: `Unknown automation target "${action.target}"` };
        const fx = t.effects.find((e) => e.id === m[1]);
        if (!fx) return { ok: false, reason: `"${t.name}" has no effect ${m[1]}` };
        if (!paramDef(fx.type, m[2])) {
          return { ok: false, reason: `${fx.type} has no parameter "${m[2]}"` };
        }
        if (!isAutomatable(fx.type, m[2])) {
          return {
            ok: false,
            reason:
              `${fx.type} "${m[2]}" cannot be automated — it rebuilds the effect's node ` +
              `graph rather than driving an AudioParam, so a lane on it would not survive a bounce`,
          };
        }
      }
      action.points = action.points
        .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.value))
        .map((p) => ({ time: Math.max(0, p.time), value: clamp(p.value, 0, 1) }))
        .sort((a, b) => a.time - b.time);
      if (action.points.length === 0) return { ok: false, reason: "All automation points were invalid" };
      return done(
        action,
        `Write ${action.points.length} automation points for ${action.target} on "${t.name}"`,
        risk,
        editable,
        warnings,
      );
    }
  }

  return { ok: false, reason: "Action passed the type guard but has no validator — refusing to apply" };
}

function done(
  action: AiAction,
  summary: string,
  risk: "safe" | "moderate" | "destructive",
  editable: EditableParam[],
  warnings: string[],
): ValidationResult {
  return { ok: true, action, summary, risk, editable, warnings };
}

/** Clamp/drop effect parameters against the effect's own schema. */
function clampEffectParams(
  type: keyof typeof EFFECT_DEFS,
  params: Record<string, number | string>,
  warnings: string[],
): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  for (const [id, value] of Object.entries(params ?? {})) {
    const p = paramDef(type, id);
    if (p) {
      const n = Number(value);
      if (!Number.isFinite(n)) {
        warnings.push(`Ignored non-numeric ${id}`);
        continue;
      }
      const c = clamp(n, p.min, p.max);
      if (Math.abs(c - n) > (p.max - p.min) * 0.0001) {
        warnings.push(`${p.label} clamped from ${n} to ${c}${p.unit ? ` ${p.unit}` : ""}`);
      }
      out[id] = c;
      continue;
    }
    const e = enumDef(type, id);
    if (e) {
      if (e.options.some((o) => o.value === value)) out[id] = value;
      else warnings.push(`Ignored invalid ${id} value "${value}"`);
      continue;
    }
    warnings.push(`Ignored unknown ${type} parameter "${id}"`);
  }
  return out;
}

/** Would routing `from` into `to` produce a cycle through outputs or sends? */
function createsCycle(doc: ProjectDoc, fromId: string, toId: string): boolean {
  const seen = new Set<string>();
  const stack = [toId];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === fromId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const t = doc.tracks.find((x) => x.id === id);
    if (!t) continue;
    if (t.outputId) stack.push(t.outputId);
    for (const s of t.sends) stack.push(s.targetTrackId);
  }
  return false;
}

export { dbToGain, gainToDb };
