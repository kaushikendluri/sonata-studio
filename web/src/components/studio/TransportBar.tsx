"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ChevronLeft,
  Circle,
  Cloud,
  CloudOff,
  Download,
  Loader2,
  Play,
  Pause,
  Redo2,
  Repeat,
  Save,
  Settings2,
  Square,
  Timer,
  Undo2,
} from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { formatBarsBeats, formatTime } from "@/lib/project";
import { NOTE_NAMES } from "@/lib/types";
import { MasterMeter } from "./Meter";
import { CollabBar } from "./CollabBar";
import { ExportDialog } from "./ExportDialog";
import { SettingsDialog } from "@/components/settings/SettingsDialog";

export function TransportBar() {
  const router = useRouter();
  const doc = useStudio((s) => s.doc)!;
  const playing = useStudio((s) => s.playing);
  const recording = useStudio((s) => s.recording);
  const dirty = useStudio((s) => s.dirty);
  const undoDepth = useStudio((s) => s.undoStack.length);
  const redoDepth = useStudio((s) => s.redoStack.length);

  const togglePlay = useStudio((s) => s.togglePlay);
  const stopTransport = useStudio((s) => s.stopTransport);
  const startRecord = useStudio((s) => s.startRecord);
  const toggleLoop = useStudio((s) => s.toggleLoop);
  const toggleMetronome = useStudio((s) => s.toggleMetronome);
  const setBpm = useStudio((s) => s.setBpm);
  const mutate = useStudio((s) => s.mutate);
  const saveNow = useStudio((s) => s.saveNow);
  const undo = useStudio((s) => s.undo);
  const redo = useStudio((s) => s.redo);

  const [showExport, setShowExport] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(doc.name);
  const [saving, setSaving] = useState(false);

  return (
    <div className="h-12 shrink-0 border-b border-ink-800 flex items-center px-3 gap-3 bg-ink-900">
      <button
        className="btn btn-ghost btn-icon"
        onClick={() => router.push("/")}
        title="Back to projects"
      >
        <ChevronLeft size={15} />
      </button>

      {/* ── project name ── */}
      <div className="w-44 shrink-0">
        {editingName ? (
          <input
            autoFocus
            className="input"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={() => {
              if (nameDraft.trim() && nameDraft !== doc.name) {
                mutate("Rename project", (d) => {
                  d.name = nameDraft.trim();
                });
              }
              setEditingName(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                setNameDraft(doc.name);
                setEditingName(false);
              }
            }}
          />
        ) : (
          <button
            className="text-xs font-medium text-ink-100 truncate hover:text-accent text-left w-full"
            onClick={() => {
              setNameDraft(doc.name);
              setEditingName(true);
            }}
            title="Click to rename"
          >
            {doc.name}
          </button>
        )}
      </div>

      <div className="w-px h-6 bg-ink-800" />

      {/* ── transport ── */}
      <div className="flex items-center gap-1">
        <button
          className={clsx("btn btn-icon", playing && "btn-active")}
          onClick={() => void togglePlay()}
          title={playing ? "Pause (Space)" : "Play (Space)"}
        >
          {playing ? <Pause size={13} /> : <Play size={13} />}
        </button>
        <button className="btn btn-icon" onClick={stopTransport} title="Stop">
          <Square size={11} />
        </button>
        <button
          className={clsx("btn btn-icon", recording && "border-danger text-danger rec-pulse")}
          onClick={() => void startRecord()}
          title={recording ? "Stop recording (R)" : "Record (R)"}
        >
          <Circle size={11} fill={recording ? "currentColor" : "none"} />
        </button>
        <button
          className={clsx("btn btn-icon", doc.loopEnabled && "btn-active")}
          onClick={toggleLoop}
          title="Loop (L)"
        >
          <Repeat size={13} />
        </button>
        <button
          className={clsx("btn btn-icon", doc.metronome && "btn-active")}
          onClick={toggleMetronome}
          title="Metronome (M)"
        >
          <Timer size={13} />
        </button>
      </div>

      <PositionDisplay />

      <div className="w-px h-6 bg-ink-800" />

      {/* ── musical settings ── */}
      <div className="flex items-center gap-3">
        <TempoField bpm={doc.bpm} onChange={setBpm} />

        <label className="flex items-center gap-1.5">
          <span className="label">Key</span>
          <select
            className="select h-6 px-1"
            value={doc.keyTonic === null ? "" : `${doc.keyTonic}:${doc.keyMode ?? "major"}`}
            onChange={(e) => {
              const v = e.target.value;
              mutate("Change key", (d) => {
                if (!v) {
                  d.keyTonic = null;
                  d.keyMode = null;
                } else {
                  const [t, m] = v.split(":");
                  d.keyTonic = Number(t);
                  d.keyMode = m as "major" | "minor";
                }
              });
            }}
          >
            <option value="">—</option>
            {NOTE_NAMES.flatMap((n, i) => [
              <option key={`${n}maj`} value={`${i}:major`}>
                {n} maj
              </option>,
              <option key={`${n}min`} value={`${i}:minor`}>
                {n} min
              </option>,
            ])}
          </select>
        </label>

        <label className="flex items-center gap-1.5">
          <span className="label">Time</span>
          <select
            className="select h-6 px-1 mono"
            value={`${doc.timeSignature.numerator}/${doc.timeSignature.denominator}`}
            onChange={(e) => {
              const [n, d2] = e.target.value.split("/").map(Number);
              mutate("Change time signature", (d) => {
                d.timeSignature = { numerator: n, denominator: d2 };
              });
            }}
          >
            {["4/4", "3/4", "6/8", "5/4", "7/8", "2/4", "12/8"].map((ts) => (
              <option key={ts} value={ts}>
                {ts}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="w-px h-6 bg-ink-800" />

      <div className="flex items-center gap-1">
        <button className="btn btn-ghost btn-icon" onClick={undo} disabled={!undoDepth} title="Undo (Ctrl+Z)">
          <Undo2 size={13} />
        </button>
        <button className="btn btn-ghost btn-icon" onClick={redo} disabled={!redoDepth} title="Redo (Ctrl+Shift+Z)">
          <Redo2 size={13} />
        </button>
      </div>

      {/* ── right side ── */}
      <div className="ml-auto flex items-center gap-3">
        <CollabBar />
        <EngineStatus />
        <MasterMeter />

        <button
          className="btn btn-ghost btn-icon"
          title={dirty ? "Unsaved changes — click to save" : "All changes saved"}
          onClick={async () => {
            setSaving(true);
            await saveNow();
            setSaving(false);
          }}
        >
          {saving ? (
            <Loader2 size={13} className="animate-spin text-accent" />
          ) : dirty ? (
            <Save size={13} className="text-warn" />
          ) : (
            <Save size={13} className="text-ink-500" />
          )}
        </button>

        <button className="btn" onClick={() => setShowExport(true)}>
          <Download size={12} />
          Export
        </button>
        <button className="btn btn-ghost btn-icon" onClick={() => setShowSettings(true)} title="Settings">
          <Settings2 size={13} />
        </button>
      </div>

      {showExport && <ExportDialog onClose={() => setShowExport(false)} />}
      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
    </div>
  );
}

/**
 * Isolated so the transport clock does not re-render the whole bar 40x a second.
 * Reads the position slice only.
 */
function PositionDisplay() {
  const position = useStudio((s) => s.position);
  const doc = useStudio((s) => s.doc)!;
  const seek = useStudio((s) => s.seek);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  if (editing) {
    return (
      <input
        autoFocus
        className="input w-28 mono"
        value={draft}
        placeholder="bar.beat"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setEditing(false);
          if (e.key === "Enter") {
            const parts = draft.split(/[.:]/).map(Number);
            if (parts.length >= 1 && Number.isFinite(parts[0])) {
              const beat = 60 / doc.bpm;
              const bars = Math.max(0, parts[0] - 1);
              const beats = Math.max(0, (parts[1] ?? 1) - 1);
              seek(bars * beat * doc.timeSignature.numerator + beats * beat);
            }
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <button
      className="flex flex-col items-start leading-none px-2 py-1 rounded hover:bg-ink-850 min-w-[7rem]"
      onClick={() => {
        setDraft(formatBarsBeats(doc, position).split(".").slice(0, 2).join("."));
        setEditing(true);
      }}
      title="Click to jump to a bar"
    >
      <span className="mono text-sm text-accent tracking-tight">{formatBarsBeats(doc, position)}</span>
      <span className="mono text-2xs text-ink-400 mt-0.5">{formatTime(position)}</span>
    </button>
  );
}

function TempoField({ bpm, onChange }: { bpm: number; onChange(v: number): void }) {
  const [draft, setDraft] = useState(String(bpm));
  const dragRef = useRef<{ startY: number; startBpm: number } | null>(null);

  useEffect(() => setDraft(String(bpm)), [bpm]);

  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!dragRef.current) return;
      const delta = (dragRef.current.startY - e.clientY) * 0.25;
      onChange(Math.round((dragRef.current.startBpm + delta) * 10) / 10);
    };
    const up = () => {
      dragRef.current = null;
      document.body.style.cursor = "";
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    return () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
    };
  }, [onChange]);

  return (
    <label className="flex items-center gap-1.5">
      <span className="label">BPM</span>
      <input
        className="input w-14 mono text-center cursor-ns-resize"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const v = Number(draft);
          if (Number.isFinite(v)) onChange(v);
          else setDraft(String(bpm));
        }}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        onMouseDown={(e) => {
          // drag vertically to scrub tempo, like a hardware encoder
          dragRef.current = { startY: e.clientY, startBpm: bpm };
          document.body.style.cursor = "ns-resize";
        }}
      />
    </label>
  );
}

/** Real device state: sample rate and reported latency, straight from the AudioContext. */
function EngineStatus() {
  const [info, setInfo] = useState<{ rate: number; latencyMs: number; running: boolean } | null>(null);
  const audioError = useStudio((s) => s.audioError);

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const tick = (t: number) => {
      if (t - last > 1000) {
        last = t;
        void import("@/lib/audio/engine").then(({ getEngine }) => {
          const e = getEngine();
          setInfo(
            e.ctx
              ? {
                  rate: e.sampleRate,
                  latencyMs: e.outputLatency * 1000,
                  running: e.ctx.state === "running",
                }
              : null,
          );
        });
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  if (audioError) {
    return (
      <span className="chip text-danger border-danger/40" title={audioError}>
        <CloudOff size={10} /> audio error
      </span>
    );
  }
  if (!info) {
    return (
      <span className="chip text-ink-500" title="The audio device opens on your first Play — browsers require a user gesture.">
        <CloudOff size={10} /> idle
      </span>
    );
  }
  return (
    <span
      className={clsx("chip mono", info.running ? "text-accent border-accent-dim/40" : "text-ink-400")}
      title={`Output latency reported by the browser: ${info.latencyMs.toFixed(1)} ms`}
    >
      <Cloud size={10} />
      {(info.rate / 1000).toFixed(1)}k · {info.latencyMs.toFixed(0)}ms
    </span>
  );
}
