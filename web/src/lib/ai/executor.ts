/**
 * Action executor.
 *
 * Applies a *validated* action to a document draft using the same primitives the UI
 * uses (lib/edit/operations). Assumes validation already happened — see validator.ts.
 * Never call this with unvalidated input.
 */

import { newId } from "@/lib/id";
import { createEffect } from "@/lib/audio/effects";
import { createInstrument } from "@/lib/audio/instruments";
import { createTrack, instrumentForRole } from "@/lib/project";
import * as ops from "@/lib/edit/operations";
import { TRACK_COLORS, type MidiClip, type ProjectDoc } from "@/lib/types";
import type { AiAction } from "./actions";
import { dbToGain } from "./validator";

export function applyAction(draft: ProjectDoc, action: AiAction): void {
  switch (action.type) {
    case "create_track": {
      const order = draft.tracks.length;
      const track = createTrack({
        kind: action.kind,
        role: action.role ?? "generic",
        name: action.name,
        order,
        color: TRACK_COLORS[order % TRACK_COLORS.length],
      });
      if (action.kind === "midi") {
        track.instrument = action.instrument
          ? createInstrument(action.instrument)
          : instrumentForRole(action.role ?? "generic");
      }
      draft.tracks.push(track);
      break;
    }

    case "delete_track":
      ops.deleteTrack(draft, action.trackId);
      break;

    case "rename_track": {
      const t = draft.tracks.find((x) => x.id === action.trackId);
      if (t) t.name = action.name;
      break;
    }

    case "adjust_gain": {
      const gain = dbToGain(action.absoluteDb ?? 0);
      if (action.trackId === "master") draft.masterVolume = gain;
      else {
        const t = draft.tracks.find((x) => x.id === action.trackId);
        if (t) t.volume = gain;
      }
      break;
    }

    case "adjust_pan": {
      const t = draft.tracks.find((x) => x.id === action.trackId);
      if (t) t.pan = action.value;
      break;
    }

    case "set_mute": {
      const t = draft.tracks.find((x) => x.id === action.trackId);
      if (t) t.muted = action.muted;
      break;
    }

    case "add_effect": {
      const effect = createEffect(action.effect);
      effect.params = { ...effect.params, ...(action.params ?? {}) };
      if (action.trackId === "master") draft.masterEffects.push(effect);
      else draft.tracks.find((x) => x.id === action.trackId)?.effects.push(effect);
      break;
    }

    case "modify_effect": {
      const chain =
        action.trackId === "master"
          ? draft.masterEffects
          : draft.tracks.find((x) => x.id === action.trackId)?.effects;
      const fx = chain?.find((e) => e.id === action.effectId);
      if (fx) fx.params = { ...fx.params, ...action.params };
      break;
    }

    case "remove_effect": {
      if (action.trackId === "master") {
        draft.masterEffects = draft.masterEffects.filter((e) => e.id !== action.effectId);
      } else {
        const t = draft.tracks.find((x) => x.id === action.trackId);
        if (t) {
          t.effects = t.effects.filter((e) => e.id !== action.effectId);
          t.automation = t.automation.filter(
            (l) => !l.target.startsWith(`effect:${action.effectId}:`),
          );
        }
      }
      break;
    }

    case "create_midi": {
      const clip: MidiClip = {
        id: newId("clp"),
        kind: "midi",
        trackId: action.trackId,
        name: "AI MIDI",
        start: action.start,
        duration: action.duration,
        gain: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: false,
        loop: false,
        notes: action.notes.map((n) => ({ ...n, id: newId("nt") })),
      };
      draft.clips.push(clip);
      break;
    }

    case "modify_midi": {
      switch (action.operation) {
        case "quantize":
          ops.quantizeNotes(draft, action.clipId, null, action.division ?? 4, action.amount);
          break;
        case "humanize":
          ops.humanizeNotes(draft, action.clipId, null, action.amount, action.amount / 3);
          break;
        case "transpose":
          ops.transposeNotes(draft, action.clipId, null, action.amount);
          break;
        case "velocity":
          ops.updateNotes(draft, action.clipId, ops.allNoteIds(draft, action.clipId), (n) => {
            n.velocity += action.amount;
          });
          break;
      }
      break;
    }

    case "create_marker":
      ops.addMarker(draft, action.name, action.time, "#7cb8ff");
      break;

    case "create_section":
      ops.addSection(
        draft,
        action.name,
        action.start,
        action.end,
        TRACK_COLORS[draft.sections.length % TRACK_COLORS.length],
      );
      break;

    case "duplicate_region":
      ops.duplicateRange(draft, action.start, action.end, action.trackIds ?? null);
      break;

    case "set_clip_gain":
      ops.setClipGain(draft, action.clipId, dbToGain(action.gainDb));
      break;

    case "set_clip_fade":
      ops.setClipFade(draft, action.clipId, action.edge, action.seconds);
      break;

    case "split_clip":
      ops.splitClip(draft, action.clipId, action.at);
      break;

    case "set_tempo":
      draft.bpm = action.bpm;
      break;

    case "set_key":
      draft.keyTonic = action.tonic;
      draft.keyMode = action.mode;
      break;

    case "add_send": {
      const t = draft.tracks.find((x) => x.id === action.trackId);
      if (t) {
        const existing = t.sends.find((s) => s.targetTrackId === action.targetTrackId);
        if (existing) existing.amount = action.amount;
        else {
          t.sends.push({
            id: newId("snd"),
            targetTrackId: action.targetTrackId,
            amount: action.amount,
            preFader: false,
          });
        }
      }
      break;
    }

    case "set_automation": {
      const lane = ops.ensureLane(draft, action.trackId, action.target);
      if (lane) {
        lane.points = action.points.map((p) => ({
          id: newId("pt"),
          time: p.time,
          value: p.value,
          curve: "linear" as const,
        }));
      }
      break;
    }
  }
}
