/**
 * HTTP provider — forwards requests to the backend AI service (see /server).
 *
 * The backend owns model choice, prompting and API keys; this class only handles
 * transport, timeouts and response validation. Every response is re-validated on
 * arrival: a remote model can return anything, so the local validator still gates
 * everything before it touches the document (see orchestrator.ts).
 *
 * If the endpoint is unreachable the orchestrator falls back to LocalProvider and
 * tells the user which engine actually answered — it never silently substitutes one
 * for the other.
 */

import type {
  AiProvider,
  AiReport,
  AnalysisRequest,
  ArrangementRequest,
  ChatRequest,
  ChatResponse,
  ExplainRequest,
  Finding,
  GenerateRequest,
} from "../provider";
import type { AiAction } from "../actions";
import { isAiAction } from "../actions";

const TIMEOUT_MS = 45_000;

export class HttpProvider implements AiProvider {
  id: string;
  label = "Remote model";
  capabilities = {
    chat: true,
    mixAnalysis: true,
    arrangementAnalysis: true,
    generation: true,
    tutor: true,
    remote: true,
  };

  constructor(
    private endpoint: string,
    private model: string,
  ) {
    this.id = `http:${model}`;
    this.label = `Remote — ${model}`;
  }

  private async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);

    try {
      const res = await fetch(`${this.endpoint.replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(body as object), model: this.model }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`${res.status} ${res.statusText}${text ? ` — ${text.slice(0, 200)}` : ""}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      if (controller.signal.aborted && !signal?.aborted) {
        throw new Error(`Request to ${this.endpoint} timed out after ${TIMEOUT_MS / 1000}s`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async health() {
    try {
      const res = await fetch(`${this.endpoint.replace(/\/$/, "")}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return { ok: false, detail: `${res.status} ${res.statusText}` };
      const body = (await res.json()) as { model?: string; status?: string };
      return { ok: true, detail: `${body.status ?? "ok"}${body.model ? ` · ${body.model}` : ""}` };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : "unreachable",
      };
    }
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const res = await this.post<{
      text?: string;
      actions?: unknown[];
      findings?: Finding[];
      intent?: string;
    }>("/ai/chat", {
      message: req.message,
      context: req.context,
      history: req.history,
      measurements: req.measurements ?? null,
    }, req.signal);

    return {
      text: typeof res.text === "string" ? res.text : "The model returned no text.",
      actions: sanitizeActions(res.actions),
      findings: Array.isArray(res.findings) ? res.findings : [],
      intent: res.intent ?? "remote",
      provider: this.id,
    };
  }

  async analyzeMix(req: AnalysisRequest): Promise<AiReport> {
    const res = await this.post<Partial<AiReport>>("/ai/analyze-mix", {
      context: req.context,
      focus: req.focus,
      master: req.master,
      perTrack: req.perTrack,
    }, req.signal);
    return normalizeReport(res, "Mix analysis", this.id);
  }

  async analyzeArrangement(req: ArrangementRequest): Promise<AiReport> {
    const res = await this.post<Partial<AiReport>>("/ai/analyze-arrangement", {
      context: req.context,
      sections: req.sections,
    }, req.signal);
    return normalizeReport(res, "Arrangement analysis", this.id);
  }

  async generate(req: GenerateRequest): Promise<{ actions: AiAction[]; text: string }> {
    const res = await this.post<{
      actions?: unknown[];
      text?: string;
      description?: string;
      notes?: { start: number; duration: number; pitch: number; velocity: number }[];
    }>("/ai/generate", {
      context: req.context,
      kind: req.kind,
      trackId: req.trackId,
      start: req.start,
      bars: req.bars,
      prompt: req.prompt,
    }, req.signal);

    /*
     * The backend returns bare notes rather than a wrapped action: asking a model to
     * assemble the action envelope as well as the music is a needless extra way for it
     * to be wrong. We build the `create_midi` action here, where the timeline position
     * and clip length are already known.
     */
    let actions = sanitizeActions(res.actions);
    if (actions.length === 0 && Array.isArray(res.notes) && res.notes.length > 0) {
      const beatsPerBar = Number(req.context.timeSignature.split("/")[0]) || 4;
      const barLength = (60 / req.context.bpm) * beatsPerBar;
      const noteSpan = Math.max(...res.notes.map((n) => n.start + n.duration));
      actions = [
        {
          type: "create_midi",
          trackId: req.trackId,
          start: req.start,
          duration: Math.max(req.bars * barLength, noteSpan),
          notes: res.notes,
        },
      ];
    }

    const text = [res.text, res.description].filter(Boolean).join(" — ");
    return { actions, text: text || "Generated material is ready to preview." };
  }

  async explain(req: ExplainRequest): Promise<string> {
    const res = await this.post<{ text?: string }>("/ai/explain", {
      context: req.context,
      topic: req.topic,
      measurement: req.measurement,
      trackId: req.trackId,
    }, req.signal);
    return res.text ?? "The model returned no explanation.";
  }
}

/** Drop anything that isn't a recognised action shape before it reaches the validator. */
function sanitizeActions(raw: unknown): AiAction[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isAiAction).slice(0, 24);
}

function normalizeReport(res: Partial<AiReport>, fallbackTitle: string, provider: string): AiReport {
  return {
    title: res.title ?? fallbackTitle,
    summary: res.summary ?? "",
    findings: Array.isArray(res.findings)
      ? res.findings.map((f) => ({ ...f, actions: sanitizeActions(f.actions) }))
      : [],
    limitations: Array.isArray(res.limitations) ? res.limitations : [],
    generatedAt: Date.now(),
    provider,
  };
}
