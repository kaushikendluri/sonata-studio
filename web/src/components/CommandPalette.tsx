"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CornerDownLeft, Loader2, Search, Sparkles } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import * as ops from "@/lib/edit/operations";
import { formatTime } from "@/lib/project";
import { searchSamples } from "@/lib/samples/embedding";
import { ask, runArrangementAnalysis, runMixAnalysis } from "@/lib/ai/orchestrator";
import { newId } from "@/lib/id";
import type { EffectType } from "@/lib/types";

interface Command {
  id: string;
  label: string;
  hint?: string;
  group: string;
  keywords?: string;
  run(): void | Promise<void>;
}

/**
 * Global command palette (⌘/Ctrl-K).
 *
 * Two things at once:
 *  1. a command runner over real application actions
 *  2. global search across projects, tracks, clips, sections, samples, versions and
 *     AI conversation — every result navigates to the real thing it names
 *
 * Anything it can't do as a direct command is forwarded to the AI as a request, which
 * goes through the same validate → preview → apply pipeline as any other suggestion.
 */
export function CommandPalette() {
  const router = useRouter();
  const open = useStudio((s) => s.commandPaletteOpen);
  const setOpen = useStudio((s) => s.setCommandPalette);
  const doc = useStudio((s) => s.doc);
  const projects = useStudio((s) => s.projects);
  const samples = useStudio((s) => s.samples);
  const versions = useStudio((s) => s.versions);
  const chat = useStudio((s) => s.chat);
  const comments = useStudio((s) => s.comments);

  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [asking, setAsking] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setIndex(0);
    }
  }, [open]);

  /* ── command catalogue ─────────────────────────────────────────────── */

  const commands = useMemo<Command[]>(() => {
    const s = useStudio.getState();
    const list: Command[] = [];

    list.push({
      id: "home",
      label: "Go to projects",
      group: "Navigate",
      keywords: "home back library",
      run: () => router.push("/"),
    });

    if (!doc) return list;

    const engine = getEngine();

    list.push(
      { id: "play", label: engine.playing ? "Pause" : "Play", group: "Transport", keywords: "space", run: () => void s.togglePlay() },
      { id: "stop", label: "Stop", group: "Transport", run: () => s.stopTransport() },
      { id: "start", label: "Return to start", group: "Transport", run: () => s.seek(0) },
      { id: "loop", label: `${doc.loopEnabled ? "Disable" : "Enable"} loop`, group: "Transport", run: () => s.toggleLoop() },
      { id: "metro", label: `${doc.metronome ? "Disable" : "Enable"} metronome`, group: "Transport", run: () => s.toggleMetronome() },
      { id: "record", label: "Record", group: "Transport", run: () => void s.startRecord() },
    );

    list.push(
      { id: "save", label: "Save project", group: "Project", keywords: "write disk", run: () => void s.saveNow() },
      { id: "undo", label: "Undo", hint: s.undoStack.at(-1)?.label, group: "Project", run: () => s.undo() },
      { id: "redo", label: "Redo", hint: s.redoStack.at(-1)?.label, group: "Project", run: () => s.redo() },
      {
        id: "version",
        label: "Save a version snapshot",
        group: "Project",
        keywords: "checkpoint commit history",
        run: async () => {
          const label = prompt("Version label", `Snapshot ${s.versions.length + 1}`);
          if (label) await s.createVersion(label, "Manual snapshot", "user");
        },
      },
      {
        id: "restore-last",
        label: "Restore the most recent version",
        hint: versions[0]?.label,
        group: "Project",
        keywords: "yesterday revert rollback",
        run: async () => {
          if (versions[0] && confirm(`Restore "${versions[0].label}"?`)) {
            await s.restoreVersion(versions[0].id);
          }
        },
      },
    );

    list.push(
      { id: "track-audio", label: "Add audio track", group: "Create", run: () => { s.addTrack("audio", "generic"); } },
      { id: "track-midi", label: "Add MIDI track", group: "Create", run: () => { s.addTrack("midi", "keys"); } },
      { id: "track-drums", label: "Add drum track", group: "Create", run: () => { s.addTrack("midi", "drums", "Drums"); } },
      { id: "track-bass", label: "Add bass track", group: "Create", run: () => { s.addTrack("midi", "bass", "Bass"); } },
      { id: "track-bus", label: "Add bus", group: "Create", run: () => { s.addTrack("bus", "generic"); } },
      {
        id: "marker",
        label: "Add marker at playhead",
        group: "Create",
        run: () => {
          const name = prompt("Marker name", `Marker ${doc.markers.length + 1}`);
          if (name) s.mutate("Add marker", (d) => ops.addMarker(d, name, s.position, "#7cb8ff"));
        },
      },
      {
        id: "section",
        label: "Mark selection as a section",
        hint: s.selection.range ? undefined : "needs a time range selection",
        group: "Create",
        keywords: "chorus verse intro",
        run: () => {
          const range = s.selection.range;
          if (!range) {
            s.toast({
              kind: "error",
              title: "No time range selected",
              detail: "Shift-drag on the timeline ruler to select a range first.",
              ttl: 5000,
            });
            return;
          }
          const name = prompt("Section name", "Chorus");
          if (name) s.mutate("Create section", (d) => ops.addSection(d, name, range.start, range.end, "#7cb8ff"));
        },
      },
    );

    const selectedTrack = doc.tracks.find((t) => s.selection.trackIds.includes(t.id));
    if (selectedTrack) {
      for (const fx of ["eq", "compressor", "reverb", "delay", "saturation", "width"] as EffectType[]) {
        list.push({
          id: `fx-${fx}`,
          label: `Add ${fx} to "${selectedTrack.name}"`,
          group: "Effects",
          keywords: `insert plugin ${fx}`,
          run: () => {
            s.addEffect(selectedTrack.id, fx);
          },
        });
      }
    }
    for (const fx of ["eq", "compressor", "width"] as EffectType[]) {
      list.push({
        id: `master-fx-${fx}`,
        label: `Add ${fx} to the master`,
        group: "Effects",
        run: () => {
          s.addEffect("master", fx);
        },
      });
    }

    list.push(
      { id: "panel-mixer", label: "Show mixer", group: "View", run: () => s.setBottomPanel("mixer") },
      { id: "panel-piano", label: "Show piano roll", group: "View", run: () => s.setBottomPanel("piano") },
      { id: "panel-analyzer", label: "Show analyzer", group: "View", run: () => s.setBottomPanel("analyzer") },
      { id: "panel-ai", label: "Show AI assistant", group: "View", run: () => s.setRightPanel("ai") },
      { id: "panel-inspector", label: "Show inspector", group: "View", run: () => s.setRightPanel("inspector") },
      { id: "panel-versions", label: "Show version history", group: "View", run: () => s.setRightPanel("versions") },
      { id: "panel-samples", label: "Show sample library", group: "View", run: () => s.setRightPanel("samples") },
      { id: "zoom-in", label: "Zoom in", group: "View", run: () => s.setZoom(s.zoom * 1.4) },
      { id: "zoom-out", label: "Zoom out", group: "View", run: () => s.setZoom(s.zoom / 1.4) },
    );

    list.push(
      {
        id: "ai-mix",
        label: "Analyze my mix",
        hint: "renders and measures every track",
        group: "AI",
        keywords: "master loudness lufs clipping masking phase",
        run: async () => {
          s.setRightPanel("ai");
          await runMixAnalysis();
        },
      },
      {
        id: "ai-arrangement",
        label: "Analyze my arrangement",
        hint: "compares section energy and density",
        group: "AI",
        keywords: "structure chorus verse energy",
        run: async () => {
          s.setRightPanel("ai");
          await runArrangementAnalysis();
        },
      },
    );

    return list;
  }, [doc, router, versions]);

  /* ── search results ────────────────────────────────────────────────── */

  interface Result {
    key: string;
    group: string;
    label: string;
    hint?: string;
    run(): void | Promise<void>;
  }

  const results = useMemo<Result[]>(() => {
    const q = query.trim().toLowerCase();
    const s = useStudio.getState();
    const out: Result[] = [];

    const matches = (text: string) => !q || text.toLowerCase().includes(q);
    const score = (text: string) => {
      const t = text.toLowerCase();
      if (!q) return 0;
      if (t.startsWith(q)) return 3;
      if (t.includes(q)) return 2;
      return 0;
    };

    // commands
    const cmdHits = commands
      .map((c) => ({ c, s: Math.max(score(c.label), score(c.keywords ?? "") ? 1 : 0) }))
      .filter((x) => !q || x.s > 0)
      .sort((a, b) => b.s - a.s);
    for (const { c } of cmdHits.slice(0, q ? 8 : 40)) {
      out.push({ key: `cmd:${c.id}`, group: c.group, label: c.label, hint: c.hint, run: c.run });
    }

    if (!q) return out;

    // projects
    for (const p of projects.filter((p) => matches(p.name)).slice(0, 5)) {
      out.push({
        key: `prj:${p.id}`,
        group: "Projects",
        label: p.name,
        hint: `${p.trackCount} tracks · ${p.bpm} BPM`,
        run: () => router.push(`/studio/${p.id}`),
      });
    }

    if (doc) {
      for (const t of doc.tracks.filter((t) => matches(t.name)).slice(0, 5)) {
        out.push({
          key: `trk:${t.id}`,
          group: "Tracks",
          label: t.name,
          hint: `${t.kind} · ${doc.clips.filter((c) => c.trackId === t.id).length} clips`,
          run: () => {
            s.select({ trackIds: [t.id], clipIds: [] });
            s.setRightPanel("inspector");
          },
        });
      }

      for (const c of doc.clips.filter((c) => matches(c.name)).slice(0, 5)) {
        out.push({
          key: `clp:${c.id}`,
          group: "Clips",
          label: c.name,
          hint: `${formatTime(c.start, false)} · ${doc.tracks.find((t) => t.id === c.trackId)?.name}`,
          run: () => {
            s.select({ clipIds: [c.id], trackIds: [c.trackId] });
            s.seek(c.start);
          },
        });
      }

      for (const sec of doc.sections.filter((x) => matches(x.name)).slice(0, 5)) {
        out.push({
          key: `sec:${sec.id}`,
          group: "Sections",
          label: sec.name,
          hint: `${formatTime(sec.start, false)}–${formatTime(sec.end, false)}`,
          run: () => {
            s.seek(sec.start);
            s.select({ range: { start: sec.start, end: sec.end } });
          },
        });
      }

      for (const m of doc.markers.filter((x) => matches(x.name)).slice(0, 4)) {
        out.push({
          key: `mk:${m.id}`,
          group: "Markers",
          label: m.name,
          hint: formatTime(m.time, false),
          run: () => s.seek(m.time),
        });
      }

      for (const v of versions.filter((v) => matches(v.label) || matches(v.summary)).slice(0, 4)) {
        out.push({
          key: `ver:${v.id}`,
          group: "Versions",
          label: v.label,
          hint: new Date(v.createdAt).toLocaleString(),
          run: () => {
            s.setRightPanel("versions");
          },
        });
      }

      for (const c of comments.filter((c) => matches(c.body)).slice(0, 4)) {
        out.push({
          key: `cmt:${c.id}`,
          group: "Notes",
          label: c.body.slice(0, 60),
          hint: c.time !== null ? formatTime(c.time, false) : undefined,
          run: () => {
            s.setRightPanel("comments");
            if (c.time !== null) s.seek(c.time);
          },
        });
      }

      for (const m of chat.filter((m) => matches(m.content)).slice(0, 4)) {
        out.push({
          key: `chat:${m.id}`,
          group: "AI conversation",
          label: m.content.slice(0, 70),
          hint: m.role === "user" ? "you" : "assistant",
          run: () => s.setRightPanel("ai"),
        });
      }
    }

    if (samples.length) {
      const hits = searchSamples(samples, query, { limit: 5, projectBpm: doc?.bpm }).hits;
      for (const hit of hits) {
        out.push({
          key: `smp:${hit.sample.id}`,
          group: "Samples",
          label: hit.sample.name,
          hint: hit.reasons[0],
          run: () => s.setRightPanel("samples"),
        });
      }
    }

    return out;
  }, [query, commands, projects, doc, samples, versions, chat, comments, router]);

  const grouped = useMemo(() => {
    const map = new Map<string, Result[]>();
    for (const r of results) {
      const arr = map.get(r.group) ?? [];
      arr.push(r);
      map.set(r.group, arr);
    }
    return [...map.entries()];
  }, [results]);

  const flat = useMemo(() => grouped.flatMap(([, items]) => items), [grouped]);

  useEffect(() => {
    setIndex((i) => Math.min(i, Math.max(0, flat.length - 1)));
  }, [flat.length]);

  /* ── AI fallback ───────────────────────────────────────────────────── */

  const askAi = useCallback(async () => {
    const s = useStudio.getState();
    if (!s.doc || !query.trim()) return;
    setAsking(true);
    setOpen(false);
    s.setRightPanel("ai");
    try {
      await s.pushChat({
        id: newId("msg"),
        projectId: s.doc.id,
        role: "user",
        content: query.trim(),
        createdAt: Date.now(),
        actionIds: [],
        contextDigest: null,
        provider: "user",
      });
      const result = await ask(query.trim());
      await s.pushChat({
        id: newId("msg"),
        projectId: s.doc.id,
        role: "assistant",
        content: result.response.text,
        createdAt: Date.now(),
        actionIds: result.proposals.map((p) => p.id),
        contextDigest: result.digest,
        provider: result.response.provider,
      });
      if (result.proposals.length) {
        s.toast({
          kind: "info",
          title: `${result.proposals.length} suggested change${result.proposals.length > 1 ? "s" : ""}`,
          detail: "Open the AI panel to preview and apply them.",
          ttl: 6000,
        });
      }
    } catch (err) {
      s.toast({
        kind: "error",
        title: "Could not run that",
        detail: err instanceof Error ? err.message : String(err),
        ttl: 8000,
      });
    } finally {
      setAsking(false);
    }
  }, [query, setOpen]);

  const activate = useCallback(
    async (r: Result | undefined) => {
      if (!r) return;
      setOpen(false);
      await r.run();
    },
    [setOpen],
  );

  if (!open) {
    return asking ? (
      <div className="fixed bottom-4 left-4 z-50 panel px-3 py-2 flex items-center gap-2 text-2xs text-ink-200">
        <Loader2 size={12} className="animate-spin text-accent" />
        Working on it…
      </div>
    ) : null;
  }

  let cursor = -1;

  return (
    <div
      className="fixed inset-0 z-50 bg-ink-950/70 flex items-start justify-center pt-[12vh] p-6"
      onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
    >
      <div className="panel w-full max-w-xl shadow-2xl animate-in flex flex-col max-h-[70vh] overflow-hidden">
        <div className="flex items-center gap-2 px-3 h-11 border-b border-ink-800 shrink-0">
          <Search size={14} className="text-ink-400 shrink-0" />
          <input
            autoFocus
            className="flex-1 bg-transparent text-xs text-ink-100 placeholder:text-ink-500 outline-none"
            placeholder="Run a command, search everything, or ask the AI…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setOpen(false);
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setIndex((i) => Math.min(flat.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIndex((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (flat.length === 0 || (e.metaKey || e.ctrlKey)) void askAi();
                else void activate(flat[index]);
              }
            }}
          />
          <kbd className="mono text-[9px] text-ink-500 bg-ink-850 border border-ink-700 rounded px-1 shrink-0">
            esc
          </kbd>
        </div>

        <div ref={listRef} className="flex-1 overflow-y-auto py-1">
          {grouped.map(([group, items]) => (
            <div key={group}>
              <div className="px-3 py-1 text-[9px] uppercase tracking-wider text-ink-500">{group}</div>
              {items.map((r) => {
                cursor++;
                const active = cursor === index;
                const myIndex = cursor;
                return (
                  <button
                    key={r.key}
                    className={clsx(
                      "w-full flex items-center gap-2 px-3 h-8 text-left",
                      active ? "bg-ink-800" : "hover:bg-ink-850",
                    )}
                    onMouseEnter={() => setIndex(myIndex)}
                    onClick={() => void activate(r)}
                  >
                    <span className="text-2xs text-ink-100 truncate flex-1">{r.label}</span>
                    {r.hint && (
                      <span className="text-[9px] text-ink-500 truncate max-w-[45%]">{r.hint}</span>
                    )}
                    {active && <CornerDownLeft size={11} className="text-ink-500 shrink-0" />}
                  </button>
                );
              })}
            </div>
          ))}

          {query.trim() && doc && (
            <>
              <div className="px-3 py-1 text-[9px] uppercase tracking-wider text-ink-500">Ask the AI</div>
              <button
                className={clsx(
                  "w-full flex items-center gap-2 px-3 h-9 text-left",
                  flat.length === 0 ? "bg-ink-800" : "hover:bg-ink-850",
                )}
                onClick={() => void askAi()}
              >
                <Sparkles size={12} className="text-accent shrink-0" />
                <span className="text-2xs text-ink-100 truncate flex-1">
                  &ldquo;{query.trim()}&rdquo;
                </span>
                <kbd className="mono text-[9px] text-ink-500 bg-ink-850 border border-ink-700 rounded px-1 shrink-0">
                  ⌘↵
                </kbd>
              </button>
            </>
          )}

          {flat.length === 0 && !query.trim() && (
            <div className="px-3 py-6 text-center text-2xs text-ink-500">
              Open a project to get the full command set.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
