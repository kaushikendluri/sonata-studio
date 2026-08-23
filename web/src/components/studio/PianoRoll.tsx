"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import { secondsPerBeat, snapTime } from "@/lib/project";
import * as ops from "@/lib/edit/operations";
import { DRUM_LABELS, scheduleVoice } from "@/lib/audio/instruments";
import { NOTE_NAMES, type MidiClip, type MidiNote } from "@/lib/types";

const KEY_WIDTH = 56;
const VELOCITY_HEIGHT = 56;
const MIN_PITCH = 21;
const MAX_PITCH = 108;

type Tool = "draw" | "select";

type Drag =
  | { kind: "none" }
  | { kind: "move"; noteIds: string[]; startX: number; startY: number; originals: Map<string, { start: number; pitch: number }> }
  | { kind: "resize"; noteIds: string[]; startX: number; originals: Map<string, number> }
  | { kind: "marquee"; x0: number; y0: number; x1: number; y1: number }
  | { kind: "velocity"; noteIds: string[] };

/**
 * MIDI editor. Notes live in the document, so anything edited here is immediately
 * audible on the next playback pass and persists with the project.
 */
export function PianoRoll({ height }: { height: number }) {
  const doc = useStudio((s) => s.doc)!;
  const selection = useStudio((s) => s.selection);
  const settings = useStudio((s) => s.settings);
  const select = useStudio((s) => s.select);
  const mutate = useStudio((s) => s.mutate);
  const mutateLive = useStudio((s) => s.mutateLive);
  const commitLive = useStudio((s) => s.commitLive);

  const clip = doc.clips.find((c) => c.id === selection.editingClipId) as MidiClip | undefined;
  const track = clip ? doc.tracks.find((t) => t.id === clip.trackId) : undefined;
  const isDrums = track?.instrument?.type === "drum-kit";

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 200 });
  const [zoom, setZoom] = useState(140);
  const [scrollTime, setScrollTime] = useState(0);
  const [scrollPitch, setScrollPitch] = useState(48);
  const [noteHeight, setNoteHeight] = useState(11);
  const [tool, setTool] = useState<Tool>("draw");
  const [drag, setDrag] = useState<Drag>({ kind: "none" });
  const [lastDuration, setLastDuration] = useState(0.25);
  const dragRef = useRef(drag);
  dragRef.current = drag;

  const gridHeight = Math.max(60, height - VELOCITY_HEIGHT - 32);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // Centre the view on the clip's existing notes the first time it's opened.
  const centredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!clip || centredFor.current === clip.id) return;
    centredFor.current = clip.id;
    if (clip.notes.length) {
      const lo = Math.min(...clip.notes.map((n) => n.pitch));
      const hi = Math.max(...clip.notes.map((n) => n.pitch));
      setScrollPitch(Math.max(MIN_PITCH, Math.floor((lo + hi) / 2 - gridHeight / noteHeight / 2)));
    } else {
      setScrollPitch(isDrums ? 34 : 52);
    }
    setScrollTime(0);
  }, [clip, gridHeight, noteHeight, isDrums]);

  const visiblePitches = Math.floor(gridHeight / noteHeight);
  const timeToX = useCallback((t: number) => KEY_WIDTH + (t - scrollTime) * zoom, [scrollTime, zoom]);
  const xToTime = useCallback((x: number) => (x - KEY_WIDTH) / zoom + scrollTime, [scrollTime, zoom]);
  const pitchToY = useCallback(
    (p: number) => gridHeight - (p - scrollPitch + 1) * noteHeight,
    [gridHeight, scrollPitch, noteHeight],
  );
  const yToPitch = useCallback(
    (y: number) => Math.round(scrollPitch + (gridHeight - y) / noteHeight - 0.5),
    [gridHeight, scrollPitch, noteHeight],
  );

  const snap = useCallback(
    (t: number) => (settings.snapEnabled ? snapTime(doc, t, settings.gridDivision) : t),
    [doc, settings.snapEnabled, settings.gridDivision],
  );

  /** Audition a pitch so drawing notes gives immediate feedback. */
  const audition = useCallback(
    (pitch: number, velocity = 96) => {
      const engine = getEngine();
      if (!engine.ctx || !track?.instrument) return;
      const strip = engine.ctx.destination;
      const now = engine.ctx.currentTime;
      scheduleVoice(engine.ctx, strip, track.instrument, pitch, velocity, now + 0.01, now + 0.3);
    },
    [track],
  );

  /* ── rendering ──────────────────────────────────────────────────────── */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !clip) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let raf = 0;

    const render = () => {
      const w = size.w;
      const h = gridHeight + VELOCITY_HEIGHT;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = Math.max(1, w * dpr);
        canvas.height = Math.max(1, h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // ── keyboard + rows ──
      for (let i = -1; i <= visiblePitches + 1; i++) {
        const pitch = scrollPitch + i;
        if (pitch < MIN_PITCH || pitch > MAX_PITCH) continue;
        const y = pitchToY(pitch);
        if (y < -noteHeight || y > gridHeight) continue;
        const pc = pitch % 12;
        const isBlack = [1, 3, 6, 8, 10].includes(pc);

        ctx.fillStyle = isBlack ? "#0c0e13" : "#11141b";
        ctx.fillRect(KEY_WIDTH, y, w - KEY_WIDTH, noteHeight);
        if (pc === 0) {
          ctx.fillStyle = "#1c212c";
          ctx.fillRect(KEY_WIDTH, y, w - KEY_WIDTH, 1);
        }

        // key
        ctx.fillStyle = isBlack ? "#161a23" : "#232936";
        ctx.fillRect(0, y, KEY_WIDTH - 1, noteHeight - 0.5);
        if (noteHeight >= 9) {
          ctx.fillStyle = isBlack ? "#5b6779" : "#8792a3";
          ctx.font = "9px ui-monospace, monospace";
          ctx.textBaseline = "middle";
          const label = isDrums
            ? (DRUM_LABELS[pitch] ?? "")
            : pc === 0
              ? `${NOTE_NAMES[pc]}${Math.floor(pitch / 12) - 1}`
              : "";
          if (label) ctx.fillText(label, 4, y + noteHeight / 2);
        }
      }

      // ── grid lines ──
      const beat = secondsPerBeat(doc.bpm);
      const div = settings.gridDivision;
      const step = beat / div;
      const bar = beat * doc.timeSignature.numerator;
      const first = Math.floor(scrollTime / step) * step;
      for (let t = first; timeToX(t) < w; t += step) {
        const x = Math.round(timeToX(t)) + 0.5;
        if (x < KEY_WIDTH) continue;
        const isBar = Math.abs(t / bar - Math.round(t / bar)) < 1e-6;
        const isBeat = Math.abs(t / beat - Math.round(t / beat)) < 1e-6;
        ctx.strokeStyle = isBar ? "#2f3746" : isBeat ? "#1c212c" : "#161a23";
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, gridHeight);
        ctx.stroke();
      }

      // ── clip bounds shading ──
      const clipEndX = timeToX(clip.duration);
      if (clipEndX < w) {
        ctx.fillStyle = "rgba(8,9,12,0.6)";
        ctx.fillRect(clipEndX, 0, w - clipEndX, gridHeight);
      }

      // ── notes ──
      const color = track?.color ?? "#6ee7c4";
      for (const n of clip.notes) {
        const x = timeToX(n.start);
        const nw = Math.max(2, n.duration * zoom);
        const y = pitchToY(n.pitch);
        if (x + nw < KEY_WIDTH || x > w || y < -noteHeight || y > gridHeight) continue;
        const isSel = selection.noteIds.includes(n.id);

        ctx.globalAlpha = 0.35 + (n.velocity / 127) * 0.65;
        ctx.fillStyle = color;
        ctx.fillRect(x, y + 0.5, nw, noteHeight - 1.5);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = isSel ? "#ffffff" : "#08090c";
        ctx.lineWidth = isSel ? 1.5 : 1;
        ctx.strokeRect(x + 0.5, y + 1, nw - 1, noteHeight - 2.5);
      }

      // ── playhead (relative to the clip) ──
      const pos = getEngine().position() - clip.start;
      const px = timeToX(pos);
      if (px >= KEY_WIDTH && px <= w) {
        ctx.strokeStyle = "#6ee7c4";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(px) + 0.5, 0);
        ctx.lineTo(Math.round(px) + 0.5, gridHeight);
        ctx.stroke();
      }

      // ── velocity lane ──
      const vTop = gridHeight;
      ctx.fillStyle = "#0c0e13";
      ctx.fillRect(0, vTop, w, VELOCITY_HEIGHT);
      ctx.strokeStyle = "#232936";
      ctx.beginPath();
      ctx.moveTo(0, vTop + 0.5);
      ctx.lineTo(w, vTop + 0.5);
      ctx.stroke();
      ctx.fillStyle = "#414b5e";
      ctx.font = "9px ui-sans-serif, system-ui";
      ctx.fillText("velocity", 4, vTop + 10);

      for (const n of clip.notes) {
        const x = timeToX(n.start);
        if (x < KEY_WIDTH || x > w) continue;
        const barH = (n.velocity / 127) * (VELOCITY_HEIGHT - 10);
        ctx.fillStyle = selection.noteIds.includes(n.id) ? "#ffffff" : color;
        ctx.globalAlpha = 0.8;
        ctx.fillRect(x, vTop + VELOCITY_HEIGHT - barH - 2, Math.max(2, Math.min(6, n.duration * zoom)), barH);
        ctx.globalAlpha = 1;
      }

      const d = dragRef.current;
      if (d.kind === "marquee") {
        const mx = Math.min(d.x0, d.x1);
        const my = Math.min(d.y0, d.y1);
        ctx.fillStyle = "rgba(110,231,196,0.08)";
        ctx.fillRect(mx, my, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
        ctx.strokeStyle = "#6ee7c4";
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(mx + 0.5, my + 0.5, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
        ctx.setLineDash([]);
      }

      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [
    clip, track, doc, size, gridHeight, noteHeight, scrollPitch, scrollTime, zoom,
    visiblePitches, selection.noteIds, settings.gridDivision, timeToX, pitchToY, isDrums,
  ]);

  /* ── interaction ────────────────────────────────────────────────────── */

  const noteAt = useCallback(
    (x: number, y: number): { note: MidiNote; edge: boolean } | null => {
      if (!clip) return null;
      const t = xToTime(x);
      const pitch = yToPitch(y);
      for (let i = clip.notes.length - 1; i >= 0; i--) {
        const n = clip.notes[i];
        if (n.pitch !== pitch) continue;
        if (t < n.start || t > n.start + n.duration) continue;
        const endX = timeToX(n.start + n.duration);
        return { note: n, edge: endX - x < 6 };
      }
      return null;
    },
    [clip, xToTime, yToPitch, timeToX],
  );

  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (!clip) return;
      const rect = canvasRef.current!.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // keyboard column — audition only
      if (x < KEY_WIDTH && y < gridHeight) {
        audition(yToPitch(y));
        return;
      }

      // velocity lane
      if (y >= gridHeight) {
        const hit = clip.notes.find((n) => Math.abs(timeToX(n.start) - x) < 8);
        if (hit) {
          const ids = selection.noteIds.includes(hit.id) ? selection.noteIds : [hit.id];
          select({ noteIds: ids });
          setDrag({ kind: "velocity", noteIds: ids });
        }
        return;
      }

      const hit = noteAt(x, y);

      if (hit) {
        const ids = e.shiftKey
          ? [...new Set([...selection.noteIds, hit.note.id])]
          : selection.noteIds.includes(hit.note.id)
            ? selection.noteIds
            : [hit.note.id];
        select({ noteIds: ids });

        if (e.altKey) {
          mutate("Delete note", (d) => ops.deleteNotes(d, clip.id, ids));
          select({ noteIds: [] });
          return;
        }
        if (hit.edge) {
          const originals = new Map<string, number>();
          for (const id of ids) {
            const n = clip.notes.find((x2) => x2.id === id);
            if (n) originals.set(id, n.duration);
          }
          setDrag({ kind: "resize", noteIds: ids, startX: x, originals });
        } else {
          const originals = new Map<string, { start: number; pitch: number }>();
          for (const id of ids) {
            const n = clip.notes.find((x2) => x2.id === id);
            if (n) originals.set(id, { start: n.start, pitch: n.pitch });
          }
          setDrag({ kind: "move", noteIds: ids, startX: x, startY: y, originals });
        }
        return;
      }

      if (tool === "draw" && !e.shiftKey) {
        const start = Math.max(0, snap(xToTime(x)));
        const pitch = yToPitch(y);
        if (pitch < MIN_PITCH || pitch > MAX_PITCH) return;
        let newId: string | null = null;
        mutate("Add note", (d) => {
          newId = ops.addNote(d, clip.id, {
            start,
            duration: lastDuration,
            pitch,
            velocity: 96,
          });
        });
        audition(pitch);
        if (newId) {
          select({ noteIds: [newId] });
          setDrag({ kind: "resize", noteIds: [newId], startX: timeToX(start + lastDuration), originals: new Map([[newId, lastDuration]]) });
        }
        return;
      }

      select({ noteIds: [] });
      setDrag({ kind: "marquee", x0: x, y0: y, x1: x, y1: y });
    },
    [clip, gridHeight, noteAt, select, selection.noteIds, tool, snap, xToTime, yToPitch, timeToX, mutate, audition, lastDuration],
  );

  useEffect(() => {
    if (drag.kind === "none" || !clip) return;

    const move = (e: MouseEvent) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      switch (drag.kind) {
        case "move": {
          const deltaTime = (x - drag.startX) / zoom;
          const deltaPitch = Math.round((drag.startY - y) / noteHeight);
          mutateLive("Move notes", (d) => {
            ops.updateNotes(d, clip.id, drag.noteIds, (n) => {
              const orig = drag.originals.get(n.id);
              if (!orig) return;
              n.start = Math.max(0, snap(orig.start + deltaTime));
              n.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, orig.pitch + deltaPitch));
            });
          });
          break;
        }
        case "resize": {
          const deltaTime = (x - drag.startX) / zoom;
          mutateLive("Resize notes", (d) => {
            ops.updateNotes(d, clip.id, drag.noteIds, (n) => {
              const orig = drag.originals.get(n.id) ?? n.duration;
              const raw = orig + deltaTime;
              const snapped = settings.snapEnabled
                ? Math.max(secondsPerBeat(doc.bpm) / settings.gridDivision, snap(n.start + raw) - n.start)
                : raw;
              n.duration = Math.max(0.02, snapped);
            });
          });
          break;
        }
        case "velocity": {
          const v = Math.round(((gridHeight + VELOCITY_HEIGHT - y - 2) / (VELOCITY_HEIGHT - 10)) * 127);
          mutateLive("Set velocity", (d) => {
            ops.updateNotes(d, clip.id, drag.noteIds, (n) => {
              n.velocity = Math.max(1, Math.min(127, v));
            });
          });
          break;
        }
        case "marquee":
          setDrag({ ...drag, x1: x, y1: y });
          break;
      }
    };

    const up = () => {
      if (drag.kind === "marquee") {
        const x0 = Math.min(drag.x0, drag.x1);
        const x1 = Math.max(drag.x0, drag.x1);
        const y0 = Math.min(drag.y0, drag.y1);
        const y1 = Math.max(drag.y0, drag.y1);
        const t0 = xToTime(x0);
        const t1 = xToTime(x1);
        const p1 = yToPitch(y0);
        const p0 = yToPitch(y1);
        select({
          noteIds: clip.notes
            .filter(
              (n) => n.start < t1 && n.start + n.duration > t0 && n.pitch >= p0 && n.pitch <= p1,
            )
            .map((n) => n.id),
        });
      } else if (drag.kind === "resize" && drag.noteIds.length === 1) {
        const n = clip.notes.find((x) => x.id === drag.noteIds[0]);
        if (n) setLastDuration(n.duration);
      }
      if (drag.kind !== "marquee") {
        commitLive();
        void useStudio.getState().saveNow();
      }
      setDrag({ kind: "none" });
    };

    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    return () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
    };
  }, [drag, clip, zoom, noteHeight, snap, mutateLive, commitLive, select, xToTime, yToPitch, gridHeight, settings, doc.bpm]);

  /* ── keyboard ───────────────────────────────────────────────────────── */

  useEffect(() => {
    if (!clip) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return;
      if (useStudio.getState().bottomPanel !== "piano") return;
      const ids = useStudio.getState().selection.noteIds;
      if (!ids.length) return;
      const mod = e.metaKey || e.ctrlKey;
      const step = secondsPerBeat(doc.bpm) / settings.gridDivision;

      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        mutate("Delete notes", (d) => ops.deleteNotes(d, clip.id, ids));
        select({ noteIds: [] });
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const delta = (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 12 : 1);
        mutate("Transpose notes", (d) =>
          ops.updateNotes(d, clip.id, ids, (n) => {
            n.pitch += delta;
          }),
        );
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const delta = (e.key === "ArrowRight" ? 1 : -1) * step;
        mutate("Nudge notes", (d) =>
          ops.updateNotes(d, clip.id, ids, (n) => {
            n.start = Math.max(0, n.start + delta);
          }),
        );
      } else if (mod && e.key.toLowerCase() === "d") {
        e.preventDefault();
        mutate("Duplicate notes", (d) => {
          const c = d.clips.find((x) => x.id === clip.id) as MidiClip | undefined;
          if (!c) return;
          const originals = c.notes.filter((n) => ids.includes(n.id));
          const span = Math.max(...originals.map((n) => n.start + n.duration)) -
            Math.min(...originals.map((n) => n.start));
          for (const n of originals) {
            ops.addNote(d, clip.id, { ...n, start: n.start + span });
          }
        });
      } else if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault();
        select({ noteIds: clip.notes.map((n) => n.id) });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clip, doc.bpm, settings.gridDivision, mutate, select]);

  /* ── empty state ────────────────────────────────────────────────────── */

  const midiClips = useMemo(() => doc.clips.filter((c) => c.kind === "midi"), [doc.clips]);

  if (!clip) {
    return (
      <div className="h-full grid place-items-center p-4">
        <div className="text-center max-w-xs">
          <div className="text-xs text-ink-200 mb-1.5">No MIDI clip selected</div>
          <div className="text-2xs text-ink-400 leading-relaxed mb-3">
            {midiClips.length === 0
              ? "Double-click an empty area of a MIDI track in the timeline to create a clip."
              : "Pick a clip to edit:"}
          </div>
          {midiClips.length > 0 && (
            <div className="flex flex-wrap gap-1.5 justify-center">
              {midiClips.slice(0, 8).map((c) => {
                const t = doc.tracks.find((x) => x.id === c.trackId);
                return (
                  <button
                    key={c.id}
                    className="chip hover:border-accent-dim hover:text-accent"
                    onClick={() => select({ editingClipId: c.id, clipIds: [c.id] })}
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full"
                      style={{ background: t?.color ?? "#6ee7c4" }}
                    />
                    {c.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  const selectedCount = selection.noteIds.length;

  return (
    <div className="h-full flex flex-col">
      {/* toolbar */}
      <div className="h-8 shrink-0 border-b border-ink-800 flex items-center px-2 gap-2 overflow-x-auto">
        <span
          className="text-2xs text-ink-100 shrink-0 flex items-center gap-1.5"
          title={`On track "${track?.name}"`}
        >
          <span className="w-1.5 h-3 rounded-sm" style={{ background: track?.color }} />
          {clip.name}
        </span>

        <div className="w-px h-4 bg-ink-800" />

        <button
          className={clsx("btn btn-ghost h-6", tool === "draw" && "btn-active")}
          onClick={() => setTool("draw")}
          title="Click empty space to draw notes"
        >
          Draw
        </button>
        <button
          className={clsx("btn btn-ghost h-6", tool === "select" && "btn-active")}
          onClick={() => setTool("select")}
          title="Drag to select"
        >
          Select
        </button>

        <div className="w-px h-4 bg-ink-800" />

        <label className="flex items-center gap-1 shrink-0">
          <span className="label">Grid</span>
          <select
            className="select h-5 px-1"
            value={settings.gridDivision}
            onChange={(e) =>
              void useStudio.getState().updateSettings({ gridDivision: Number(e.target.value) })
            }
          >
            {[1, 2, 4, 8, 16, 32].map((d) => (
              <option key={d} value={d}>
                1/{d}
              </option>
            ))}
          </select>
        </label>
        <button
          className={clsx("btn btn-ghost h-6", settings.snapEnabled && "btn-active")}
          onClick={() => void useStudio.getState().updateSettings({ snapEnabled: !settings.snapEnabled })}
        >
          Snap
        </button>

        <div className="w-px h-4 bg-ink-800" />

        <button
          className="btn btn-ghost h-6"
          disabled={!clip.notes.length}
          onClick={() =>
            mutate("Quantize", (d) =>
              ops.quantizeNotes(d, clip.id, selectedCount ? selection.noteIds : null, settings.gridDivision, 1),
            )
          }
        >
          Quantize
        </button>
        <button
          className="btn btn-ghost h-6"
          disabled={!clip.notes.length}
          onClick={() =>
            mutate("Humanize", (d) =>
              ops.humanizeNotes(d, clip.id, selectedCount ? selection.noteIds : null, 14, 10),
            )
          }
        >
          Humanize
        </button>
        <button
          className="btn btn-ghost h-6"
          disabled={!clip.notes.length}
          onClick={() =>
            mutate("Transpose", (d) =>
              ops.transposeNotes(d, clip.id, selectedCount ? selection.noteIds : null, 12),
            )
          }
        >
          +8ve
        </button>
        <button
          className="btn btn-ghost h-6"
          disabled={!clip.notes.length}
          onClick={() =>
            mutate("Transpose", (d) =>
              ops.transposeNotes(d, clip.id, selectedCount ? selection.noteIds : null, -12),
            )
          }
        >
          −8ve
        </button>

        <div className="ml-auto flex items-center gap-2 shrink-0">
          <span className="text-2xs text-ink-500">
            {clip.notes.length} note{clip.notes.length === 1 ? "" : "s"}
            {selectedCount ? ` · ${selectedCount} selected` : ""}
          </span>
          <input
            type="range"
            className="slider w-16"
            min={6}
            max={22}
            value={noteHeight}
            onChange={(e) => setNoteHeight(Number(e.target.value))}
            title="Row height"
          />
        </div>
      </div>

      <div ref={wrapRef} className="flex-1 relative overflow-hidden">
        <canvas
          ref={canvasRef}
          className="absolute inset-0"
          style={{ width: "100%", height: gridHeight + VELOCITY_HEIGHT, cursor: tool === "draw" ? "crosshair" : "default" }}
          onMouseDown={onMouseDown}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey) {
              setZoom((z) => Math.max(20, Math.min(1200, z * (e.deltaY > 0 ? 0.88 : 1.14))));
            } else if (e.shiftKey) {
              setScrollTime((t) => Math.max(0, t + e.deltaY / zoom));
            } else {
              setScrollPitch((p) =>
                Math.max(MIN_PITCH, Math.min(MAX_PITCH - visiblePitches, p - Math.sign(e.deltaY) * 3)),
              );
            }
          }}
        />
      </div>
    </div>
  );
}
