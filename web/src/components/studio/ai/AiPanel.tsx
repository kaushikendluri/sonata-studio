"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  Cpu,
  Gauge,
  Loader2,
  Music,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wifi,
} from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { newId } from "@/lib/id";
import {
  ask,
  currentProvider,
  runArrangementAnalysis,
  runGeneration,
  runMixAnalysis,
} from "@/lib/ai/orchestrator";
import { buildContext, contextToPrompt } from "@/lib/ai/context";
import type { ProposedAction } from "@/lib/ai/actions";
import type { AiReport, Finding } from "@/lib/ai/provider";
import { ActionCard } from "./ActionCard";
import { Markdown } from "./Markdown";
import * as repo from "@/lib/persistence/repo";
import type { ChatMessage } from "@/lib/types";

interface Bubble {
  message: ChatMessage;
  proposals: ProposedAction[];
  rejected: { reason: string }[];
  report?: AiReport;
}

export function AiPanel() {
  const doc = useStudio((s) => s.doc)!;
  const chat = useStudio((s) => s.chat);
  const selection = useStudio((s) => s.selection);
  const pushChat = useStudio((s) => s.pushChat);
  const settings = useStudio((s) => s.settings);
  const toast = useStudio((s) => s.toast);
  const select = useStudio((s) => s.select);

  const [input, setInput] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [bubbles, setBubbles] = useState<Record<string, Bubble>>({});
  const [showContext, setShowContext] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const provider = currentProvider();

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [chat.length, busy]);

  const record = useCallback(
    async (role: "user" | "assistant", content: string, extras: Partial<ChatMessage> = {}) => {
      const msg: ChatMessage = {
        id: newId("msg"),
        projectId: doc.id,
        role,
        content,
        createdAt: Date.now(),
        actionIds: [],
        contextDigest: null,
        provider: role === "assistant" ? provider.id : "user",
        ...extras,
      };
      await pushChat(msg);
      return msg;
    },
    [doc.id, pushChat, provider.id],
  );

  const send = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || busy) return;
      setInput("");
      await record("user", trimmed);
      setBusy("chat");
      abortRef.current = new AbortController();

      try {
        const result = await ask(trimmed, { signal: abortRef.current.signal });
        const msg = await record("assistant", result.response.text, {
          contextDigest: result.digest,
          provider: result.fallbackFrom ? `${result.response.provider} (fallback)` : result.response.provider,
          actionIds: result.proposals.map((p) => p.id),
        });
        setBubbles((b) => ({
          ...b,
          [msg.id]: {
            message: msg,
            proposals: result.proposals,
            rejected: result.rejected.map((r) => ({ reason: r.reason })),
          },
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await record("assistant", `I couldn't complete that: ${message}`, { error: message });
      } finally {
        setBusy(null);
        abortRef.current = null;
      }
    },
    [busy, record],
  );

  const runAnalysis = useCallback(
    async (kind: "mix" | "arrangement") => {
      if (busy) return;
      setBusy(kind);
      await record("user", kind === "mix" ? "Analyze my mix" : "Analyze my arrangement");
      try {
        const result =
          kind === "mix" ? await runMixAnalysis() : await runArrangementAnalysis();
        const msg = await record("assistant", result.report.summary, {
          provider: result.report.provider,
        });
        setBubbles((b) => ({
          ...b,
          [msg.id]: {
            message: msg,
            proposals: result.proposals,
            rejected: [],
            report: result.report,
          },
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await record("assistant", `Analysis failed: ${message}`, { error: message });
        toast({ kind: "error", title: "Analysis failed", detail: message, ttl: 8000 });
      } finally {
        setBusy(null);
      }
    },
    [busy, record, toast],
  );

  const generate = useCallback(
    async (kind: "chords" | "bassline" | "drums" | "melody") => {
      if (busy) return;
      const midiTracks = doc.tracks.filter((t) => t.kind === "midi");
      if (!midiTracks.length) {
        toast({
          kind: "error",
          title: "No MIDI track",
          detail: "Add a MIDI/instrument track first — generated notes need somewhere to live.",
          ttl: 6000,
        });
        return;
      }
      const preferred =
        midiTracks.find((t) => selection.trackIds.includes(t.id)) ??
        midiTracks.find((t) => (kind === "drums" ? t.role === "drums" : kind === "bassline" ? t.role === "bass" : false)) ??
        midiTracks[0];

      setBusy(kind);
      await record("user", `Write a ${kind} on ${preferred.name}`);
      try {
        const start = selection.range?.start ?? useStudio.getState().position;
        const result = await runGeneration(kind, preferred.id, start, 8, input || kind);
        const msg = await record("assistant", result.text, { provider: provider.id });
        setBubbles((b) => ({
          ...b,
          [msg.id]: { message: msg, proposals: result.proposals, rejected: [] },
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await record("assistant", `Generation failed: ${message}`, { error: message });
      } finally {
        setBusy(null);
      }
    },
    [busy, doc.tracks, selection, record, input, provider.id, toast],
  );

  return (
    <div className="h-full flex flex-col">
      {/* ── provider strip ── */}
      <div className="h-7 shrink-0 border-b border-ink-800 flex items-center px-2 gap-2">
        <span
          className={clsx("chip !text-[9px]", provider.capabilities.remote ? "text-warn border-warn/40" : "text-accent border-accent-dim/40")}
          title={
            provider.capabilities.remote
              ? "Project context is sent to your configured endpoint."
              : "Everything runs locally. No data leaves this machine."
          }
        >
          {provider.capabilities.remote ? <Wifi size={9} /> : <Cpu size={9} />}
          {provider.label}
        </span>
        <button
          className="text-[9px] text-ink-500 hover:text-accent"
          onClick={() => setShowContext((v) => !v)}
          title="See exactly what the AI is given about your project"
        >
          {showContext ? "hide context" : "view context"}
        </button>
        <button
          className="ml-auto text-ink-500 hover:text-danger"
          title="Clear conversation"
          onClick={async () => {
            if (!confirm("Clear this project's AI conversation?")) return;
            await repo.deleteChatForProject(doc.id);
            await useStudio.getState().refreshChat();
            setBubbles({});
          }}
        >
          <Trash2 size={11} />
        </button>
      </div>

      {showContext && (
        <div className="shrink-0 max-h-56 overflow-y-auto border-b border-ink-800 bg-ink-950 p-2">
          <div className="text-[9px] text-ink-500 mb-1.5">
            This is verbatim what the provider receives. Nothing else is sent.
          </div>
          <pre className="text-[9px] text-ink-300 whitespace-pre-wrap font-mono leading-relaxed">
            {contextToPrompt(buildContext(doc, selection))}
          </pre>
        </div>
      )}

      {/* ── conversation ── */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-2.5 space-y-3">
        {chat.length === 0 && <EmptyState onPick={(q) => void send(q)} />}

        {chat.map((m) => {
          const bubble = bubbles[m.id];
          return (
            <div key={m.id} className={clsx(m.role === "user" && "flex justify-end")}>
              {m.role === "user" ? (
                <div className="bg-ink-800 rounded-lg rounded-br-sm px-2.5 py-1.5 max-w-[85%] text-2xs text-ink-100">
                  {m.content}
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-start gap-1.5">
                    <Sparkles size={11} className="text-accent mt-1 shrink-0" />
                    <div className="flex-1 min-w-0">
                      <Markdown text={m.content} />
                      {m.contextDigest && (
                        <div
                          className="text-[9px] text-ink-600 mt-1 mono"
                          title="Fingerprint of the project state this answer was based on. If the project changed, this answer may be stale."
                        >
                          ctx {m.contextDigest.slice(0, 8)}
                        </div>
                      )}
                    </div>
                  </div>

                  {bubble?.report && (
                    <FindingsList
                      report={bubble.report}
                      onFocus={(f) => {
                        if (f.trackIds.length) select({ trackIds: f.trackIds });
                        if (f.range) select({ range: f.range });
                      }}
                    />
                  )}

                  {bubble?.proposals.map((p) => (
                    <ActionCard key={p.id} proposal={p} />
                  ))}

                  {bubble?.rejected.length ? (
                    <div className="text-[9px] text-ink-500 leading-relaxed">
                      {bubble.rejected.length} proposed action
                      {bubble.rejected.length > 1 ? "s were" : " was"} rejected by the safety
                      validator: {bubble.rejected.map((r) => r.reason).join("; ")}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          );
        })}

        {busy && (
          <div className="flex items-center gap-2 text-2xs text-ink-400">
            <Loader2 size={11} className="animate-spin text-accent" />
            {busy === "mix"
              ? "Rendering and measuring every track…"
              : busy === "arrangement"
                ? "Measuring each section…"
                : busy === "chat"
                  ? "Thinking…"
                  : "Generating…"}
          </div>
        )}
      </div>

      {/* ── quick actions ── */}
      <div className="shrink-0 border-t border-ink-800 p-2 space-y-2">
        <div className="flex flex-wrap gap-1">
          <button className="btn btn-ghost h-6" disabled={!!busy} onClick={() => void runAnalysis("mix")}>
            <Gauge size={10} />
            Analyze mix
          </button>
          <button
            className="btn btn-ghost h-6"
            disabled={!!busy}
            onClick={() => void runAnalysis("arrangement")}
          >
            <Activity size={10} />
            Arrangement
          </button>
          <button className="btn btn-ghost h-6" disabled={!!busy} onClick={() => void generate("chords")}>
            <Music size={10} />
            Chords
          </button>
          <button className="btn btn-ghost h-6" disabled={!!busy} onClick={() => void generate("drums")}>
            Drums
          </button>
          <button className="btn btn-ghost h-6" disabled={!!busy} onClick={() => void generate("bassline")}>
            Bass
          </button>
        </div>

        <div className="flex items-end gap-1.5">
          <textarea
            className="input !h-auto py-1.5 resize-none flex-1 leading-relaxed"
            rows={2}
            placeholder={`Ask about ${selection.clipIds.length || selection.range ? "the selection" : "this project"}…`}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          <button
            className="btn btn-primary btn-icon h-7"
            disabled={!input.trim() || !!busy}
            onClick={() => void send(input)}
          >
            <ArrowUp size={13} />
          </button>
        </div>

        <div className="flex items-center gap-1.5 text-[9px] text-ink-600">
          <ShieldCheck size={9} />
          Every change is validated, checkpointed and revertible.
          {settings.aiAutonomy === "preview" && " Nothing is applied without your confirmation."}
        </div>
      </div>
    </div>
  );
}

function EmptyState({ onPick }: { onPick(q: string): void }) {
  const doc = useStudio((s) => s.doc)!;
  const hasAudio = doc.clips.some((c) => c.kind === "audio");

  const suggestions = hasAudio
    ? [
        "Why does this section sound weak?",
        "What's masking the vocal?",
        "Is my low end balanced?",
        "Teach me why this bass sounds muddy",
      ]
    : [
        "Write a chord progression",
        "Make me a drum pattern",
        "What's in this project?",
        "Explain what a compressor does",
      ];

  return (
    <div className="pt-4">
      <div className="text-center mb-4">
        <Sparkles size={18} className="text-accent mx-auto mb-2" />
        <div className="text-xs text-ink-100 mb-1">Ask about your project</div>
        <p className="text-[10px] text-ink-400 leading-relaxed px-2">
          I read your actual tracks, clips and sections. For anything about how it sounds, I render
          the audio offline and measure it — I don&apos;t guess at numbers.
        </p>
      </div>
      <div className="space-y-1.5">
        {suggestions.map((s) => (
          <button
            key={s}
            className="w-full text-left px-2.5 py-1.5 rounded-md border border-ink-750 bg-ink-850 text-[10px] text-ink-300 hover:border-accent-dim hover:text-accent transition-colors"
            onClick={() => onPick(s)}
          >
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}

function FindingsList({
  report,
  onFocus,
}: {
  report: AiReport;
  onFocus(f: Finding): void;
}) {
  return (
    <div className="space-y-1.5">
      {report.findings.map((f) => (
        <button
          key={f.id}
          className={clsx(
            "w-full text-left panel p-2 hover:border-ink-600 transition-colors",
            f.severity === "critical" && "border-danger/40",
            f.severity === "warn" && "border-warn/30",
          )}
          onClick={() => onFocus(f)}
        >
          <div className="flex items-start gap-1.5">
            <span
              className={clsx(
                "mt-1 w-1.5 h-1.5 rounded-full shrink-0",
                f.severity === "critical" ? "bg-danger" : f.severity === "warn" ? "bg-warn" : "bg-ink-500",
              )}
            />
            <div className="flex-1 min-w-0">
              <div className="text-2xs text-ink-100 font-medium">{f.title}</div>
              <div className="text-[10px] text-ink-400 mt-1 leading-relaxed">{f.detail}</div>

              {f.measurements.length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1.5">
                  {f.measurements.map((m, i) => (
                    <span
                      key={i}
                      className={clsx("chip !text-[9px]", m.source === "unavailable" && "opacity-50")}
                      title={m.note}
                    >
                      {m.label}:{" "}
                      {m.value === null ? (
                        <span className="text-ink-500">unavailable</span>
                      ) : (
                        <span className="mono">
                          {m.value}
                          {m.unit ? ` ${m.unit}` : ""}
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </button>
      ))}

      {report.limitations.length > 0 && (
        <div className="text-[9px] text-ink-500 leading-relaxed px-1">
          <span className="text-ink-400">Not determined: </span>
          {report.limitations.join(" · ")}
        </div>
      )}
    </div>
  );
}
