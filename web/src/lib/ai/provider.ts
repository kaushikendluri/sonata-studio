/**
 * AI provider interface.
 *
 * The whole point of this seam: the UI, the action pipeline and the feedback loop
 * depend on THIS file, never on a specific model or vendor. Two implementations ship:
 *
 *   LocalProvider  — reasons over real measurements taken from the project. No network,
 *                    no API key, deterministic. This is what makes the product work
 *                    end-to-end today, and it is honest about what it can't determine.
 *
 *   HttpProvider   — forwards the same request objects to the backend, which is free to
 *                    call a hosted LLM, a fine-tuned model, or an in-house music model.
 *
 * A future foundation model plugs in as a third implementation. Nothing above this
 * interface changes when it does.
 */

import type { ProjectContext, RangeMeasurement } from "./context";
import type { AiAction } from "./actions";

/** A measured quantity, always carrying its provenance. */
export interface Measurement {
  label: string;
  value: number | null;
  unit: string;
  /** how it was obtained, so the UI can mark inference vs measurement */
  source: "measured" | "derived" | "unavailable";
  /** why it's unavailable, when it is */
  note?: string;
}

export type Confidence = "measured" | "heuristic" | "insufficient-data";

export interface Finding {
  id: string;
  severity: "info" | "warn" | "critical";
  title: string;
  detail: string;
  measurements: Measurement[];
  /** actions that would address this finding */
  actions: AiAction[];
  confidence: Confidence;
  /** entities this finding is about, for click-to-select in the UI */
  trackIds: string[];
  range: { start: number; end: number } | null;
}

export interface AiReport {
  title: string;
  summary: string;
  findings: Finding[];
  /** things the report deliberately did not conclude */
  limitations: string[];
  generatedAt: number;
  provider: string;
}

export interface AiChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  message: string;
  context: ProjectContext;
  history: AiChatTurn[];
  /** filled in by the orchestrator when the question needs acoustic data */
  measurements?: {
    focus: RangeMeasurement | null;
    perTrack: { trackId: string; trackName: string; measurement: RangeMeasurement }[];
  };
  signal?: AbortSignal;
}

export interface ChatResponse {
  text: string;
  actions: AiAction[];
  findings: Finding[];
  /** what the provider decided the user was asking for */
  intent: string;
  provider: string;
}

export interface AnalysisRequest {
  context: ProjectContext;
  focus: { start: number; end: number; label: string };
  master: RangeMeasurement | null;
  perTrack: { trackId: string; trackName: string; measurement: RangeMeasurement }[];
  signal?: AbortSignal;
}

export interface ArrangementRequest {
  context: ProjectContext;
  sections: { id: string; name: string; start: number; end: number; measurement: RangeMeasurement | null }[];
  signal?: AbortSignal;
}

export interface GenerateRequest {
  context: ProjectContext;
  /** what to generate */
  kind: "chords" | "bassline" | "drums" | "melody" | "arpeggio";
  trackId: string;
  start: number;
  bars: number;
  /** free-text steer, e.g. "darker, half time" */
  prompt: string;
  signal?: AbortSignal;
}

export interface ExplainRequest {
  context: ProjectContext;
  topic: string;
  /** measurement backing the explanation, when the question is about the project */
  measurement: RangeMeasurement | null;
  trackId: string | null;
  signal?: AbortSignal;
}

export interface ProviderCapabilities {
  chat: boolean;
  mixAnalysis: boolean;
  arrangementAnalysis: boolean;
  generation: boolean;
  tutor: boolean;
  /** true when responses come from a remote model and may leave the machine */
  remote: boolean;
}

export interface AiProvider {
  id: string;
  label: string;
  capabilities: ProviderCapabilities;

  chat(req: ChatRequest): Promise<ChatResponse>;
  analyzeMix(req: AnalysisRequest): Promise<AiReport>;
  analyzeArrangement(req: ArrangementRequest): Promise<AiReport>;
  generate(req: GenerateRequest): Promise<{ actions: AiAction[]; text: string }>;
  explain(req: ExplainRequest): Promise<string>;
  /** cheap liveness check; HttpProvider pings the backend */
  health(): Promise<{ ok: boolean; detail: string }>;
}

/** Helper for building measurement entries without repeating the null handling. */
export function measurement(
  label: string,
  value: number | null | undefined,
  unit: string,
  note?: string,
): Measurement {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return {
      label,
      value: null,
      unit,
      source: "unavailable",
      note: note ?? "not measurable from the available signal",
    };
  }
  return { label, value: Number(value.toFixed(2)), unit, source: "measured" };
}

export function derived(label: string, value: number, unit: string): Measurement {
  return { label, value: Number(value.toFixed(2)), unit, source: "derived" };
}
