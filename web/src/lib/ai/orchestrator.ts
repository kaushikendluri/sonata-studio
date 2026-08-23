"use client";

/**
 * AI Orchestrator.
 *
 * The pipeline described in ARCHITECTURE.md, made concrete:
 *
 *   user intent
 *        ↓  buildContext()            structural picture of the project
 *        ↓  gatherMeasurements()      offline render + real measurement, when needed
 *        ↓  provider.chat/analyze()   local engine or remote model
 *        ↓  validateAction()          existence checks, clamping, cycle detection
 *        ↓  preview / confirm         user sees exactly what will change
 *        ↓  createVersion()           checkpoint, so it is one click to undo
 *        ↓  applyAction()             same primitives the UI itself uses
 *        ↓  recordAiAction()          logged, with the user's verdict for training
 *
 * Nothing skips a step. `applyProposal` is the only function in the codebase that lets
 * an AI-originated change reach the document.
 */

import { newId } from "@/lib/id";
import { getEngine } from "@/lib/audio/engine";
import { useStudio } from "@/state/store";
import type { AiActionRecord, FeedbackVerdict, ProjectDoc } from "@/lib/types";
import { buildContext, digestContext, focusRange, measureRange, type ProjectContext, type RangeMeasurement } from "./context";
import { applyAction } from "./executor";
import { validateAction } from "./validator";
import type { AiAction, ProposedAction } from "./actions";
import { LocalProvider } from "./providers/local";
import { HttpProvider } from "./providers/http";
import type { AiProvider, AiReport, ChatResponse, Finding } from "./provider";

/* ────────────────────────────── provider wiring ────────────────────────── */

const localProvider = new LocalProvider();
let httpProvider: HttpProvider | null = null;
let httpKey = "";

export function currentProvider(): AiProvider {
  const { settings } = useStudio.getState();
  if (settings.aiProvider === "http" && settings.aiEndpoint) {
    const key = `${settings.aiEndpoint}|${settings.aiModel}`;
    if (!httpProvider || httpKey !== key) {
      httpProvider = new HttpProvider(settings.aiEndpoint, settings.aiModel);
      httpKey = key;
    }
    return httpProvider;
  }
  return localProvider;
}

export function localFallback(): AiProvider {
  return localProvider;
}

/* ─────────────────────────── measurement gathering ─────────────────────── */

export interface GatheredMeasurements {
  focus: RangeMeasurement | null;
  perTrack: { trackId: string; trackName: string; measurement: RangeMeasurement }[];
  range: { start: number; end: number; label: string };
  /** how long the measurement pass took, shown in the UI */
  elapsedMs: number;
}

function bufferMap(doc: ProjectDoc): Map<string, AudioBuffer> {
  const engine = getEngine();
  const map = new Map<string, AudioBuffer>();
  for (const f of doc.files) {
    const b = engine.getBuffer(f.id);
    if (b) map.set(f.id, b);
  }
  return map;
}

/**
 * Renders and measures the focus range: once for the full mix, once per audible track.
 * This is the expensive step, and it is why analysis is an explicit action rather than
 * something that happens on every keystroke.
 */
export async function gatherMeasurements(
  opts: { perTrack?: boolean; range?: { start: number; end: number; label: string } } = {},
): Promise<GatheredMeasurements | null> {
  const state = useStudio.getState();
  const doc = state.doc;
  if (!doc) return null;

  const started = performance.now();
  const range = opts.range ?? focusRange(doc, state.selection, state.position);
  const buffers = bufferMap(doc);

  const focus = await measureRange(doc, buffers, range.start, range.end, null);

  const perTrack: GatheredMeasurements["perTrack"] = [];
  if (opts.perTrack !== false) {
    const candidates = doc.tracks.filter(
      (t) => (t.kind === "audio" || t.kind === "midi") && !t.muted,
    );
    for (const track of candidates) {
      const hasContent = doc.clips.some(
        (c) => c.trackId === track.id && c.start < range.end && c.start + c.duration > range.start,
      );
      if (!hasContent) continue;
      const m = await measureRange(doc, buffers, range.start, range.end, track.id);
      perTrack.push({ trackId: track.id, trackName: track.name, measurement: m });
    }
  }

  return { focus, perTrack, range, elapsedMs: performance.now() - started };
}

/** Measure each marked section — the input to arrangement analysis. */
export async function measureSections() {
  const state = useStudio.getState();
  const doc = state.doc;
  if (!doc) return [];
  const buffers = bufferMap(doc);
  const out: { id: string; name: string; start: number; end: number; measurement: RangeMeasurement | null }[] = [];
  for (const s of doc.sections) {
    try {
      out.push({
        id: s.id,
        name: s.name,
        start: s.start,
        end: s.end,
        measurement: await measureRange(doc, buffers, s.start, s.end, null),
      });
    } catch {
      out.push({ id: s.id, name: s.name, start: s.start, end: s.end, measurement: null });
    }
  }
  return out;
}

/* ──────────────────────────── proposal pipeline ────────────────────────── */

export interface ProposalResult {
  proposals: ProposedAction[];
  rejected: { action: unknown; reason: string }[];
}

/**
 * Validate raw actions from a provider and turn the survivors into proposals.
 * Rejections are surfaced, not hidden — a model producing invalid actions is
 * information the user should see.
 */
export function buildProposals(
  doc: ProjectDoc,
  actions: unknown[],
  rationaleFor?: (action: AiAction, index: number) => string,
): ProposalResult {
  const proposals: ProposedAction[] = [];
  const rejected: { action: unknown; reason: string }[] = [];

  // Validate sequentially against a projected document, so a batch like
  // "create track" + "add effect to that track" doesn't reject its own second half.
  let projected = doc;

  actions.forEach((raw, i) => {
    const result = validateAction(projected, raw);
    if (!result.ok) {
      rejected.push({ action: raw, reason: result.reason });
      return;
    }
    proposals.push({
      id: newId("prop"),
      action: result.action,
      summary: result.summary,
      rationale: rationaleFor?.(result.action, i) ?? "",
      risk: result.risk,
      editable: result.editable,
    });
    if (result.warnings.length) {
      // warnings ride along in the rationale so they can't be missed
      const p = proposals[proposals.length - 1];
      p.rationale = [p.rationale, ...result.warnings.map((w) => `Note: ${w}`)]
        .filter(Boolean)
        .join(" ");
    }
    const next = structuredClone(projected);
    applyAction(next, result.action);
    projected = next;
  });

  return { proposals, rejected };
}

export interface ApplyOptions {
  /** version label; defaults to the proposal summary */
  label?: string;
  /** the chat message that produced this action, for the audit trail */
  sourceMessageId?: string;
  /** true when the user changed a parameter in the preview card */
  modified?: boolean;
}

/**
 * THE gate. Re-validates against the *current* document (it may have changed since the
 * proposal was made), checkpoints, applies, records.
 */
export async function applyProposal(
  proposal: ProposedAction,
  opts: ApplyOptions = {},
): Promise<{ ok: boolean; reason?: string; record?: AiActionRecord }> {
  const store = useStudio.getState();
  const doc = store.doc;
  if (!doc) return { ok: false, reason: "No project is open" };

  // 1. re-validate against live state
  const result = validateAction(doc, proposal.action);
  if (!result.ok) {
    const record = await logAction(proposal, "invalid", result.reason, null, opts);
    return { ok: false, reason: result.reason, record };
  }

  // 2. checkpoint before mutating
  const version = await store.createVersion(
    opts.label ?? result.summary,
    `AI action: ${result.summary}`,
    "ai",
    [proposal.id],
  );

  // 3. apply through the shared primitives
  store.mutate(result.summary, (draft) => applyAction(draft, result.action));

  // 4. log
  const record = await logAction(
    proposal,
    "applied",
    result.warnings.join("; "),
    version?.id ?? null,
    opts,
  );

  void store.saveNow();
  return { ok: true, record };
}

export async function rejectProposal(proposal: ProposedAction, reason = "User declined") {
  return logAction(proposal, "rejected", reason, null, {});
}

async function logAction(
  proposal: ProposedAction,
  status: AiActionRecord["status"],
  reason: string,
  versionId: string | null,
  opts: ApplyOptions,
): Promise<AiActionRecord> {
  const store = useStudio.getState();
  const record: AiActionRecord = {
    id: proposal.id,
    projectId: store.doc?.id ?? "",
    createdAt: Date.now(),
    action: proposal.action,
    status,
    reason,
    humanSummary: proposal.summary,
    versionId,
    feedback: status === "applied" ? (opts.modified ? "modified" : "accepted") : status === "rejected" ? "rejected" : null,
    modifiedTo: opts.modified ? proposal.action : null,
    rating: null,
  };
  await store.recordAiAction(record);
  return record;
}

/** Revert an applied action by restoring the checkpoint it created. */
export async function revertAction(record: AiActionRecord) {
  const store = useStudio.getState();
  if (!record.versionId) return { ok: false, reason: "No checkpoint was recorded for this action" };
  await store.restoreVersion(record.versionId);
  await store.updateAiAction(record.id, { status: "reverted", feedback: "rejected" });
  return { ok: true };
}

/** Attach the user's verdict — this is the feedback dataset (§35). */
export async function rateAction(id: string, rating: number, verdict?: FeedbackVerdict) {
  const store = useStudio.getState();
  await store.updateAiAction(id, { rating, ...(verdict ? { feedback: verdict } : {}) });
}

/* ────────────────────────────── high-level calls ───────────────────────── */

export interface AskResult {
  response: ChatResponse;
  proposals: ProposedAction[];
  rejected: { action: unknown; reason: string }[];
  context: ProjectContext;
  digest: string;
  /** set when the configured provider failed and we fell back */
  fallbackFrom?: string;
  measurements: GatheredMeasurements | null;
}

/** Questions that need acoustic data before the provider can answer honestly. */
function needsMeasurement(message: string): boolean {
  return /\b(mix|master|loud|clip|phase|mud|muddy|harsh|thin|weak|balance|headroom|lufs|level|sound|why|analy|punch|bright|dark|wide)\b/i.test(
    message,
  );
}

export async function ask(message: string, opts: { signal?: AbortSignal } = {}): Promise<AskResult> {
  const store = useStudio.getState();
  const doc = store.doc;
  if (!doc) throw new Error("No project is open");

  const context = buildContext(doc, store.selection);
  const digest = digestContext(context);

  let measurements: GatheredMeasurements | null = null;
  if (needsMeasurement(message)) {
    try {
      measurements = await gatherMeasurements();
    } catch (err) {
      // measurement failure must not fabricate data — we proceed without it
      measurements = null;
      store.toast({
        kind: "error",
        title: "Could not measure the audio",
        detail: `${err instanceof Error ? err.message : String(err)}. The answer will be based on project structure only.`,
        ttl: 6000,
      });
    }
  }

  const history = store.chat.slice(-8).map((m) => ({
    role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
    content: m.content,
  }));

  const provider = currentProvider();
  let response: ChatResponse;
  let fallbackFrom: string | undefined;

  try {
    response = await provider.chat({
      message,
      context,
      history,
      measurements: measurements
        ? { focus: measurements.focus, perTrack: measurements.perTrack }
        : undefined,
      signal: opts.signal,
    });
  } catch (err) {
    if (provider.id === localProvider.id) throw err;
    fallbackFrom = provider.label;
    store.toast({
      kind: "error",
      title: `${provider.label} unavailable`,
      detail: `${err instanceof Error ? err.message : String(err)}. Answered with the local engine instead.`,
      ttl: 8000,
    });
    response = await localProvider.chat({
      message,
      context,
      history,
      measurements: measurements
        ? { focus: measurements.focus, perTrack: measurements.perTrack }
        : undefined,
    });
  }

  const { proposals, rejected } = buildProposals(doc, response.actions, (_, i) =>
    response.findings[i]?.detail ?? "",
  );

  return { response, proposals, rejected, context, digest, fallbackFrom, measurements };
}

export interface AnalysisResult {
  report: AiReport;
  proposals: ProposedAction[];
  measurements: GatheredMeasurements;
}

export async function runMixAnalysis(opts: { signal?: AbortSignal } = {}): Promise<AnalysisResult> {
  const store = useStudio.getState();
  const doc = store.doc;
  if (!doc) throw new Error("No project is open");

  const measurements = await gatherMeasurements({ perTrack: true });
  if (!measurements) throw new Error("Could not measure the project");

  const context = buildContext(doc, store.selection);
  const provider = currentProvider();

  let report: AiReport;
  try {
    report = await provider.analyzeMix({
      context,
      focus: measurements.range,
      master: measurements.focus,
      perTrack: measurements.perTrack,
      signal: opts.signal,
    });
  } catch (err) {
    if (provider.id === localProvider.id) throw err;
    store.toast({
      kind: "error",
      title: `${provider.label} unavailable`,
      detail: `${err instanceof Error ? err.message : String(err)}. Used the local engine.`,
      ttl: 8000,
    });
    report = await localProvider.analyzeMix({
      context,
      focus: measurements.range,
      master: measurements.focus,
      perTrack: measurements.perTrack,
    });
  }

  const proposals = proposalsFromFindings(doc, report.findings);
  return { report, proposals, measurements };
}

export async function runArrangementAnalysis(opts: { signal?: AbortSignal } = {}): Promise<{
  report: AiReport;
  proposals: ProposedAction[];
}> {
  const store = useStudio.getState();
  const doc = store.doc;
  if (!doc) throw new Error("No project is open");

  const sections = await measureSections();
  const context = buildContext(doc, store.selection);
  const provider = currentProvider();

  let report: AiReport;
  try {
    report = await provider.analyzeArrangement({ context, sections, signal: opts.signal });
  } catch (err) {
    if (provider.id === localProvider.id) throw err;
    report = await localProvider.analyzeArrangement({ context, sections });
    void err;
  }

  return { report, proposals: proposalsFromFindings(doc, report.findings) };
}

function proposalsFromFindings(doc: ProjectDoc, findings: Finding[]): ProposedAction[] {
  const all: { action: unknown; rationale: string }[] = [];
  for (const f of findings) {
    for (const a of f.actions) all.push({ action: a, rationale: `${f.title}: ${f.detail}` });
  }
  const { proposals } = buildProposals(
    doc,
    all.map((x) => x.action),
    (_, i) => all[i]?.rationale ?? "",
  );
  return proposals;
}

export async function runGeneration(
  kind: "chords" | "bassline" | "drums" | "melody" | "arpeggio",
  trackId: string,
  start: number,
  bars: number,
  prompt: string,
): Promise<{ text: string; proposals: ProposedAction[] }> {
  const store = useStudio.getState();
  const doc = store.doc;
  if (!doc) throw new Error("No project is open");
  const context = buildContext(doc, store.selection);
  const provider = currentProvider();

  let result: { actions: AiAction[]; text: string };
  try {
    result = await provider.generate({ context, kind, trackId, start, bars, prompt });
  } catch (err) {
    if (provider.id === localProvider.id) throw err;
    result = await localProvider.generate({ context, kind, trackId, start, bars, prompt });
  }

  const { proposals } = buildProposals(doc, result.actions, () => result.text);
  return { text: result.text, proposals };
}

/** Provider health, for the settings panel. */
export async function checkProviderHealth() {
  const provider = currentProvider();
  const health = await provider.health();
  return { id: provider.id, label: provider.label, remote: provider.capabilities.remote, ...health };
}
