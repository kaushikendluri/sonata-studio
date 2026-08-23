/**
 * AI action schema.
 *
 * This is the *only* channel through which an AI can change the project. Providers
 * return data, never code, never direct store access. Each action is validated,
 * previewed, checkpointed and logged before it touches the document.
 *
 * Adding a capability = adding a variant here + a validator case + an executor case.
 * If any of the three is missing the action is rejected as unknown, which is the
 * correct failure mode.
 */

import type { EffectType, InstrumentType, TrackKind, TrackRole } from "@/lib/types";

export type AiAction =
  | { type: "create_track"; kind: TrackKind; role?: TrackRole; name: string; instrument?: InstrumentType }
  | { type: "delete_track"; trackId: string }
  | { type: "rename_track"; trackId: string; name: string }
  | { type: "adjust_gain"; trackId: string | "master"; deltaDb?: number; absoluteDb?: number }
  | { type: "adjust_pan"; trackId: string; value: number }
  | { type: "set_mute"; trackId: string; muted: boolean }
  | { type: "add_effect"; trackId: string | "master"; effect: EffectType; params?: Record<string, number | string> }
  | { type: "modify_effect"; trackId: string | "master"; effectId: string; params: Record<string, number | string> }
  | { type: "remove_effect"; trackId: string | "master"; effectId: string }
  | { type: "create_midi"; trackId: string; start: number; duration: number; notes: { start: number; duration: number; pitch: number; velocity: number }[] }
  | { type: "modify_midi"; clipId: string; operation: "quantize" | "humanize" | "transpose" | "velocity"; amount: number; division?: number }
  | { type: "create_marker"; name: string; time: number }
  | { type: "create_section"; name: string; start: number; end: number }
  | { type: "duplicate_region"; start: number; end: number; trackIds?: string[] }
  | { type: "set_clip_gain"; clipId: string; gainDb: number }
  | { type: "set_clip_fade"; clipId: string; edge: "in" | "out"; seconds: number }
  | { type: "split_clip"; clipId: string; at: number }
  | { type: "set_tempo"; bpm: number }
  | { type: "set_key"; tonic: number; mode: "major" | "minor" }
  | { type: "add_send"; trackId: string; targetTrackId: string; amount: number }
  | { type: "set_automation"; trackId: string; target: string; points: { time: number; value: number }[] };

export type AiActionType = AiAction["type"];

export const ACTION_TYPES: AiActionType[] = [
  "create_track",
  "delete_track",
  "rename_track",
  "adjust_gain",
  "adjust_pan",
  "set_mute",
  "add_effect",
  "modify_effect",
  "remove_effect",
  "create_midi",
  "modify_midi",
  "create_marker",
  "create_section",
  "duplicate_region",
  "set_clip_gain",
  "set_clip_fade",
  "split_clip",
  "set_tempo",
  "set_key",
  "add_send",
  "set_automation",
];

/**
 * Risk tier drives the confirmation UX and what `auto-apply-safe` autonomy will do
 * without asking. Destructive actions are never auto-applied, whatever the setting.
 */
export type ActionRisk = "safe" | "moderate" | "destructive";

export const ACTION_RISK: Record<AiActionType, ActionRisk> = {
  create_track: "safe",
  delete_track: "destructive",
  rename_track: "safe",
  adjust_gain: "safe",
  adjust_pan: "safe",
  set_mute: "safe",
  add_effect: "moderate",
  modify_effect: "safe",
  remove_effect: "moderate",
  create_midi: "moderate",
  modify_midi: "moderate",
  create_marker: "safe",
  create_section: "safe",
  duplicate_region: "moderate",
  set_clip_gain: "safe",
  set_clip_fade: "safe",
  split_clip: "moderate",
  set_tempo: "moderate",
  set_key: "safe",
  add_send: "moderate",
  set_automation: "moderate",
};

/** A validated, ready-to-apply action plus everything the UI needs to explain it. */
export interface ProposedAction {
  id: string;
  action: AiAction;
  /** one sentence, in the user's terms: "Reduce Bass by 2.0 dB" */
  summary: string;
  /** why the AI is proposing it, referencing the measurement that motivated it */
  rationale: string;
  risk: ActionRisk;
  /** parameters the user is allowed to tweak before applying */
  editable: EditableParam[];
}

export interface EditableParam {
  path: string;
  label: string;
  kind: "number" | "text";
  value: number | string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}

/** Apply a user edit from the preview card back onto the action. */
export function withEditedParam(action: AiAction, path: string, value: number | string): AiAction {
  const next = structuredClone(action) as Record<string, unknown>;
  const parts = path.split(".");
  let cursor: Record<string, unknown> = next;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const child = cursor[key];
    if (typeof child !== "object" || child === null) return action;
    cursor = child as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
  return next as unknown as AiAction;
}

export function isAiAction(value: unknown): value is AiAction {
  if (typeof value !== "object" || value === null) return false;
  const t = (value as { type?: unknown }).type;
  return typeof t === "string" && (ACTION_TYPES as string[]).includes(t);
}
