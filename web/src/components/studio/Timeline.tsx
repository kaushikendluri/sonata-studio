"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import { samplePeaks } from "@/lib/audio/peaks";
import { secondsPerBeat, snapTime } from "@/lib/project";
import * as ops from "@/lib/edit/operations";
import { evaluateLane } from "@/lib/audio/automation";
import type { Clip, MidiClip, ProjectDoc, Track } from "@/lib/types";
import { ClipContextMenu } from "./ClipContextMenu";

const RULER_HEIGHT = 32;
const AUTOMATION_LANE_HEIGHT = 44;
const TRIM_ZONE = 7;
const FADE_HANDLE = 9;

type DragMode =
  | { kind: "none" }
  | { kind: "seek" }
  | { kind: "range"; anchor: number }
  | { kind: "loop"; edge: "start" | "end" | "move"; grabOffset: number }
  | { kind: "move"; clipIds: string[]; startX: number; startY: number; originals: Map<string, { start: number; trackId: string }>; copied: boolean }
  | { kind: "trim"; clipId: string; edge: "start" | "end" }
  | { kind: "fade"; clipId: string; edge: "in" | "out" }
  | { kind: "marquee"; x0: number; y0: number; x1: number; y1: number }
  | { kind: "automation"; trackId: string; laneId: string; pointId: string };

interface LaneLayout {
  track: Track;
  top: number;
  height: number;
  /** visible automation lanes rendered under the track */
  automation: { laneId: string; target: string; top: number; height: number }[];
  totalHeight: number;
}

export function Timeline({
  scrollY,
  onScroll,
  totalHeight,
}: {
  scrollY: number;
  onScroll(e: React.UIEvent<HTMLDivElement>): void;
  totalHeight: number;
}) {
  const doc = useStudio((s) => s.doc)!;
  const zoom = useStudio((s) => s.zoom);
  const scrollX = useStudio((s) => s.scrollX);
  const selection = useStudio((s) => s.selection);
  const settings = useStudio((s) => s.settings);

  const setZoom = useStudio((s) => s.setZoom);
  const setScrollX = useStudio((s) => s.setScrollX);
  const select = useStudio((s) => s.select);
  const seek = useStudio((s) => s.seek);
  const mutate = useStudio((s) => s.mutate);
  const mutateLive = useStudio((s) => s.mutateLive);
  const commitLive = useStudio((s) => s.commitLive);
  const addMidiClip = useStudio((s) => s.addMidiClip);
  const setBottomPanel = useStudio((s) => s.setBottomPanel);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 400 });
  const [drag, setDrag] = useState<DragMode>({ kind: "none" });
  const [hoverCursor, setHoverCursor] = useState("default");
  const [menu, setMenu] = useState<{ x: number; y: number; clipId: string } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;

  /* ── layout ─────────────────────────────────────────────────────────── */

  const layout = useMemo(() => {
    const lanes: LaneLayout[] = [];
    let top = 0;
    for (const track of [...doc.tracks].sort((a, b) => a.order - b.order)) {
      const visibleLanes = track.automation.filter((l) => l.visible && l.points.length > 0);
      const automation = visibleLanes.map((l, i) => ({
        laneId: l.id,
        target: l.target,
        top: top + track.height + i * AUTOMATION_LANE_HEIGHT,
        height: AUTOMATION_LANE_HEIGHT,
      }));
      const totalH = track.height + visibleLanes.length * AUTOMATION_LANE_HEIGHT;
      lanes.push({ track, top, height: track.height, automation, totalHeight: totalH });
      top += totalH;
    }
    return { lanes, contentHeight: top };
  }, [doc.tracks]);

  const timeToX = useCallback((t: number) => (t - scrollX) * zoom, [scrollX, zoom]);
  const xToTime = useCallback((x: number) => x / zoom + scrollX, [scrollX, zoom]);

  const laneAtY = useCallback(
    (y: number): { lane: LaneLayout; automation?: LaneLayout["automation"][number] } | null => {
      const docY = y - RULER_HEIGHT + scrollY;
      for (const lane of layout.lanes) {
        if (docY >= lane.top && docY < lane.top + lane.totalHeight) {
          for (const a of lane.automation) {
            if (docY >= a.top && docY < a.top + a.height) return { lane, automation: a };
          }
          return { lane };
        }
      }
      return null;
    },
    [layout, scrollY],
  );

  /* ── resize observer ────────────────────────────────────────────────── */

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  /* ── rendering ──────────────────────────────────────────────────────── */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let raf = 0;

    const render = () => {
      const w = size.w;
      const h = size.h;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = Math.max(1, w * dpr);
        canvas.height = Math.max(1, h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      drawBackground(ctx, w, h);
      drawGrid(ctx, doc, w, h, scrollX, zoom);
      drawLanes(ctx, doc, layout, w, h, scrollY, scrollX, zoom, selection);
      drawRuler(ctx, doc, w, scrollX, zoom);
      drawLoopRegion(ctx, doc, w, h, scrollX, zoom);
      drawSectionsAndMarkers(ctx, doc, w, h, scrollX, zoom);
      if (selection.range) drawRangeSelection(ctx, selection.range, h, scrollX, zoom);
      drawPlayhead(ctx, getEngine().position(), h, scrollX, zoom);
      const d = dragRef.current;
      if (d.kind === "marquee") drawMarquee(ctx, d);

      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [doc, layout, size, scrollX, scrollY, zoom, selection]);

  /* ── hit testing ────────────────────────────────────────────────────── */

  interface Hit {
    clip: Clip;
    lane: LaneLayout;
    zone: "body" | "trim-start" | "trim-end" | "fade-in" | "fade-out";
  }

  const hitTest = useCallback(
    (x: number, y: number): Hit | null => {
      const found = laneAtY(y);
      if (!found || found.automation) return null;
      const t = xToTime(x);
      const lane = found.lane;
      // topmost clip wins — iterate in reverse document order
      for (let i = doc.clips.length - 1; i >= 0; i--) {
        const clip = doc.clips[i];
        if (clip.trackId !== lane.track.id) continue;
        if (t < clip.start || t > clip.start + clip.duration) continue;

        const x0 = timeToX(clip.start);
        const x1 = timeToX(clip.start + clip.duration);
        const docY = y - RULER_HEIGHT + scrollY;
        const localY = docY - lane.top;

        if (localY < FADE_HANDLE) {
          if (x - x0 < FADE_HANDLE + timeToX(clip.start + clip.fadeIn) - x0) {
            return { clip, lane, zone: "fade-in" };
          }
          if (x1 - x < FADE_HANDLE + (x1 - timeToX(clip.start + clip.duration - clip.fadeOut))) {
            return { clip, lane, zone: "fade-out" };
          }
        }
        if (x - x0 < TRIM_ZONE) return { clip, lane, zone: "trim-start" };
        if (x1 - x < TRIM_ZONE) return { clip, lane, zone: "trim-end" };
        return { clip, lane, zone: "body" };
      }
      return null;
    },
    [doc.clips, laneAtY, timeToX, xToTime, scrollY],
  );

  /* ── interactions ───────────────────────────────────────────────────── */

  const snap = useCallback(
    (t: number) => (settings.snapEnabled ? snapTime(doc, t, settings.gridDivision) : t),
    [doc, settings.snapEnabled, settings.gridDivision],
  );

  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      const rect = canvasRef.current!.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      setMenu(null);

      // ── ruler ──
      if (y < RULER_HEIGHT) {
        const t = Math.max(0, xToTime(x));
        if (e.altKey) {
          // alt-drag on ruler sets the loop region
          setDrag({ kind: "loop", edge: "end", grabOffset: 0 });
          useStudio.getState().setLoopRange(snap(t), snap(t) + secondsPerBeat(doc.bpm));
          return;
        }
        if (e.shiftKey) {
          setDrag({ kind: "range", anchor: t });
          select({ range: { start: t, end: t } });
          return;
        }
        seek(snap(t));
        setDrag({ kind: "seek" });
        return;
      }

      const hit = hitTest(x, y);
      const found = laneAtY(y);

      // ── automation lane ──
      if (found?.automation) {
        const track = found.lane.track;
        const lane = track.automation.find((l) => l.id === found.automation!.laneId);
        if (!lane) return;
        const t = Math.max(0, xToTime(x));
        const localY = y - RULER_HEIGHT + scrollY - found.automation.top;
        const value = 1 - localY / found.automation.height;

        // click an existing point to drag it, otherwise create one
        const existing = lane.points.find((p) => Math.abs(timeToX(p.time) - x) < 6);
        if (existing) {
          if (e.altKey) {
            mutate("Delete automation point", (d) => ops.removeAutomationPoint(d, track.id, existing.id));
            return;
          }
          setDrag({ kind: "automation", trackId: track.id, laneId: lane.id, pointId: existing.id });
          return;
        }
        let newId: string | null = null;
        mutate("Add automation point", (d) => {
          newId = ops.addAutomationPoint(d, track.id, lane.target, t, value);
        });
        if (newId) {
          setDrag({ kind: "automation", trackId: track.id, laneId: lane.id, pointId: newId });
        }
        return;
      }

      // ── empty lane: marquee, or double-click to create a MIDI clip ──
      if (!hit) {
        if (found && e.detail === 2 && found.lane.track.kind === "midi") {
          const t = snap(Math.max(0, xToTime(x)));
          const bars = secondsPerBeat(doc.bpm) * doc.timeSignature.numerator;
          addMidiClip(found.lane.track.id, t, bars * 2);
          return;
        }
        if (found) select({ trackIds: [found.lane.track.id], clipIds: [] });
        else select({ clipIds: [], trackIds: [] });
        setDrag({ kind: "marquee", x0: x, y0: y, x1: x, y1: y });
        return;
      }

      // ── clip ──
      const alreadySelected = selection.clipIds.includes(hit.clip.id);
      const clipIds = e.shiftKey
        ? [...new Set([...selection.clipIds, hit.clip.id])]
        : alreadySelected
          ? selection.clipIds
          : [hit.clip.id];

      select({ clipIds, trackIds: [hit.clip.trackId], editingClipId: hit.clip.kind === "midi" ? hit.clip.id : null });
      if (hit.clip.kind === "midi" && e.detail === 2) {
        setBottomPanel("piano");
        return;
      }

      switch (hit.zone) {
        case "trim-start":
        case "trim-end":
          setDrag({ kind: "trim", clipId: hit.clip.id, edge: hit.zone === "trim-start" ? "start" : "end" });
          break;
        case "fade-in":
        case "fade-out":
          setDrag({ kind: "fade", clipId: hit.clip.id, edge: hit.zone === "fade-in" ? "in" : "out" });
          break;
        default: {
          const originals = new Map<string, { start: number; trackId: string }>();
          for (const id of clipIds) {
            const c = doc.clips.find((x) => x.id === id);
            if (c) originals.set(id, { start: c.start, trackId: c.trackId });
          }
          setDrag({ kind: "move", clipIds, startX: x, startY: y, originals, copied: false });
        }
      }
    },
    [
      xToTime, timeToX, hitTest, laneAtY, seek, select, snap, doc, selection.clipIds,
      mutate, addMidiClip, setBottomPanel, scrollY,
    ],
  );

  useEffect(() => {
    if (drag.kind === "none") return;

    const move = (e: MouseEvent) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const t = Math.max(0, xToTime(x));

      switch (drag.kind) {
        case "seek":
          seek(snap(t));
          break;

        case "range":
          select({
            range: { start: Math.min(drag.anchor, t), end: Math.max(drag.anchor, t) },
          });
          break;

        case "loop": {
          const s = useStudio.getState();
          s.setLoopRange(Math.min(s.doc!.loopStart, snap(t)), Math.max(s.doc!.loopStart, snap(t)));
          break;
        }

        case "move": {
          const deltaTime = (x - drag.startX) / zoom;
          const target = laneAtY(y);
          mutateLive("Move clip", (d) => {
            for (const id of drag.clipIds) {
              const orig = drag.originals.get(id);
              const clip = d.clips.find((c) => c.id === id);
              if (!orig || !clip) continue;
              const raw = orig.start + deltaTime;
              clip.start = Math.max(0, snap(raw));
              // single-clip drags can change track; multi-selection stays put vertically
              if (drag.clipIds.length === 1 && target && !target.automation) {
                if (ops.isCompatible(clip, target.lane.track)) clip.trackId = target.lane.track.id;
              }
            }
          });
          break;
        }

        case "trim":
          mutateLive("Trim clip", (d) => ops.trimClip(d, drag.clipId, drag.edge, snap(t)));
          break;

        case "fade": {
          const clip = doc.clips.find((c) => c.id === drag.clipId);
          if (!clip) break;
          const seconds =
            drag.edge === "in" ? t - clip.start : clip.start + clip.duration - t;
          mutateLive("Set fade", (d) => ops.setClipFade(d, drag.clipId, drag.edge, Math.max(0, seconds)));
          break;
        }

        case "marquee":
          setDrag({ ...drag, x1: x, y1: y });
          break;

        case "automation": {
          const found = laneAtY(y);
          const laneLayout = found?.automation;
          if (!laneLayout) break;
          const localY = y - RULER_HEIGHT + scrollY - laneLayout.top;
          const value = Math.max(0, Math.min(1, 1 - localY / laneLayout.height));
          mutateLive("Move automation point", (d) => {
            const track = d.tracks.find((x) => x.id === drag.trackId);
            const lane = track?.automation.find((l) => l.id === drag.laneId);
            const point = lane?.points.find((p) => p.id === drag.pointId);
            if (point && lane) {
              point.time = t;
              point.value = value;
              lane.points.sort((a, b) => a.time - b.time);
            }
          });
          break;
        }
      }
    };

    const up = () => {
      if (drag.kind === "marquee") {
        const x0 = Math.min(drag.x0, drag.x1);
        const x1 = Math.max(drag.x0, drag.x1);
        const y0 = Math.min(drag.y0, drag.y1);
        const y1 = Math.max(drag.y0, drag.y1);
        if (x1 - x0 > 3 || y1 - y0 > 3) {
          const t0 = xToTime(x0);
          const t1 = xToTime(x1);
          const trackIds = layout.lanes
            .filter((l) => {
              const top = l.top - scrollY + RULER_HEIGHT;
              return top + l.height > y0 && top < y1;
            })
            .map((l) => l.track.id);
          const clipIds = doc.clips
            .filter(
              (c) =>
                trackIds.includes(c.trackId) && c.start < t1 && c.start + c.duration > t0,
            )
            .map((c) => c.id);
          select({ clipIds, trackIds });
        }
      }
      if (drag.kind === "move" || drag.kind === "trim" || drag.kind === "fade" || drag.kind === "automation") {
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
  }, [drag, xToTime, zoom, snap, seek, select, mutateLive, commitLive, laneAtY, layout, doc.clips, scrollY]);

  const onMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (drag.kind !== "none") return;
      const rect = canvasRef.current!.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (y < RULER_HEIGHT) {
        setHoverCursor("ew-resize");
        return;
      }
      const hit = hitTest(x, y);
      if (!hit) {
        setHoverCursor("default");
        return;
      }
      setHoverCursor(
        hit.zone === "trim-start" || hit.zone === "trim-end"
          ? "ew-resize"
          : hit.zone.startsWith("fade")
            ? "nesw-resize"
            : "grab",
      );
    },
    [drag.kind, hitTest],
  );

  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        // zoom around the cursor
        const rect = canvasRef.current!.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const timeAtCursor = xToTime(x);
        const next = Math.max(4, Math.min(600, zoom * (e.deltaY > 0 ? 0.88 : 1.14)));
        setZoom(next);
        setScrollX(Math.max(0, timeAtCursor - x / next));
      } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        setScrollX(Math.max(0, scrollX + (e.deltaX || e.deltaY) / zoom));
      }
    },
    [zoom, scrollX, xToTime, setZoom, setScrollX],
  );

  const onContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const rect = canvasRef.current!.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) {
        if (!selection.clipIds.includes(hit.clip.id)) select({ clipIds: [hit.clip.id] });
        setMenu({ x: e.clientX, y: e.clientY, clipId: hit.clip.id });
      }
    },
    [hitTest, select, selection.clipIds],
  );

  /* ── keyboard editing ───────────────────────────────────────────────── */

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable) return;
      const s = useStudio.getState();
      const ids = s.selection.clipIds;
      const mod = e.metaKey || e.ctrlKey;

      if ((e.key === "Delete" || e.key === "Backspace") && ids.length) {
        e.preventDefault();
        s.mutate(`Delete ${ids.length} clip(s)`, (d) => ops.deleteClips(d, ids));
        s.select({ clipIds: [] });
      } else if (mod && e.key.toLowerCase() === "d" && ids.length) {
        e.preventDefault();
        s.mutate("Duplicate clips", (d) => {
          for (const id of ids) ops.duplicateClip(d, id);
        });
      } else if (e.key.toLowerCase() === "s" && ids.length && !mod) {
        e.preventDefault();
        const at = getEngine().position();
        s.mutate("Split clips", (d) => {
          for (const id of ids) ops.splitClip(d, id, at);
        });
      } else if (e.key === "ArrowLeft" && ids.length) {
        e.preventDefault();
        const step = e.shiftKey ? secondsPerBeat(s.doc!.bpm) : 0.01;
        s.mutate("Nudge clips", (d) => {
          for (const id of ids) ops.moveClip(d, id, -step);
        });
      } else if (e.key === "ArrowRight" && ids.length) {
        e.preventDefault();
        const step = e.shiftKey ? secondsPerBeat(s.doc!.bpm) : 0.01;
        s.mutate("Nudge clips", (d) => {
          for (const id of ids) ops.moveClip(d, id, step);
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* ── render ─────────────────────────────────────────────────────────── */

  const contentWidth = Math.max(
    size.w,
    (Math.max(60, ops.projectEnd(doc) + 30) - scrollX) * zoom,
  );

  return (
    <div className="h-full flex flex-col relative" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full"
        style={{ cursor: drag.kind === "move" ? "grabbing" : hoverCursor }}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onWheel={onWheel}
        onContextMenu={onContextMenu}
      />

      {/* vertical scroll proxy — keeps the header column in sync */}
      <div
        className="absolute right-0 overflow-y-auto overflow-x-hidden"
        style={{ top: RULER_HEIGHT, bottom: 0, width: 12 }}
        onScroll={onScroll}
      >
        <div style={{ height: Math.max(totalHeight, layout.contentHeight) }} />
      </div>

      {/* horizontal scrollbar */}
      <div
        className="absolute left-0 right-3 bottom-0 h-2.5 overflow-x-auto overflow-y-hidden"
        onScroll={(e) => setScrollX(e.currentTarget.scrollLeft / zoom)}
      >
        <div style={{ width: contentWidth + scrollX * zoom, height: 1 }} />
      </div>

      {menu && (
        <ClipContextMenu
          x={menu.x}
          y={menu.y}
          clipId={menu.clipId}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

/* ────────────────────────────── drawing ─────────────────────────────── */

function drawBackground(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.fillStyle = "#0c0e13";
  ctx.fillRect(0, 0, w, h);
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  doc: ProjectDoc,
  w: number,
  h: number,
  scrollX: number,
  zoom: number,
) {
  const beat = secondsPerBeat(doc.bpm);
  const bar = beat * doc.timeSignature.numerator;

  // choose the finest subdivision that stays readable at this zoom
  const candidates = [beat / 4, beat / 2, beat, bar, bar * 2, bar * 4, bar * 8];
  const minPx = 9;
  const step = candidates.find((c) => c * zoom >= minPx) ?? bar * 16;

  const start = Math.floor(scrollX / step) * step;
  ctx.lineWidth = 1;

  for (let t = start; (t - scrollX) * zoom < w; t += step) {
    const x = Math.round((t - scrollX) * zoom) + 0.5;
    if (x < 0) continue;
    const isBar = Math.abs(t / bar - Math.round(t / bar)) < 1e-6;
    const isBeat = Math.abs(t / beat - Math.round(t / beat)) < 1e-6;
    ctx.strokeStyle = isBar ? "#232936" : isBeat ? "#161a23" : "#11141b";
    ctx.beginPath();
    ctx.moveTo(x, RULER_HEIGHT);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
}

function drawRuler(
  ctx: CanvasRenderingContext2D,
  doc: ProjectDoc,
  w: number,
  scrollX: number,
  zoom: number,
) {
  ctx.fillStyle = "#11141b";
  ctx.fillRect(0, 0, w, RULER_HEIGHT);
  ctx.strokeStyle = "#232936";
  ctx.beginPath();
  ctx.moveTo(0, RULER_HEIGHT - 0.5);
  ctx.lineTo(w, RULER_HEIGHT - 0.5);
  ctx.stroke();

  const beat = secondsPerBeat(doc.bpm);
  const bar = beat * doc.timeSignature.numerator;
  const labelSteps = [bar, bar * 2, bar * 4, bar * 8, bar * 16, bar * 32];
  const step = labelSteps.find((s) => s * zoom >= 54) ?? bar * 64;

  ctx.font = "10px ui-monospace, monospace";
  ctx.textBaseline = "middle";

  const start = Math.floor(scrollX / step) * step;
  for (let t = start; (t - scrollX) * zoom < w; t += step) {
    const x = (t - scrollX) * zoom;
    if (x < -40) continue;
    const barNum = Math.round(t / bar) + 1;
    ctx.fillStyle = "#5b6779";
    ctx.fillRect(Math.round(x) + 0.5, RULER_HEIGHT - 7, 1, 7);
    ctx.fillStyle = "#8792a3";
    ctx.fillText(String(barNum), x + 4, RULER_HEIGHT - 20);
  }
}

function drawLoopRegion(
  ctx: CanvasRenderingContext2D,
  doc: ProjectDoc,
  w: number,
  h: number,
  scrollX: number,
  zoom: number,
) {
  if (doc.loopEnd <= doc.loopStart) return;
  const x0 = (doc.loopStart - scrollX) * zoom;
  const x1 = (doc.loopEnd - scrollX) * zoom;
  if (x1 < 0 || x0 > w) return;

  ctx.fillStyle = doc.loopEnabled ? "rgba(110,231,196,0.10)" : "rgba(110,231,196,0.04)";
  ctx.fillRect(x0, RULER_HEIGHT, x1 - x0, h - RULER_HEIGHT);

  ctx.fillStyle = doc.loopEnabled ? "#6ee7c4" : "#3fae8c";
  ctx.fillRect(x0, RULER_HEIGHT - 4, Math.max(1, x1 - x0), 3);
}

function drawSectionsAndMarkers(
  ctx: CanvasRenderingContext2D,
  doc: ProjectDoc,
  w: number,
  h: number,
  scrollX: number,
  zoom: number,
) {
  ctx.font = "10px ui-sans-serif, system-ui";
  ctx.textBaseline = "middle";

  for (const s of doc.sections) {
    const x0 = (s.start - scrollX) * zoom;
    const x1 = (s.end - scrollX) * zoom;
    if (x1 < 0 || x0 > w) continue;
    ctx.fillStyle = `${s.color}14`;
    ctx.fillRect(x0, RULER_HEIGHT, x1 - x0, h - RULER_HEIGHT);
    ctx.strokeStyle = `${s.color}55`;
    ctx.beginPath();
    ctx.moveTo(Math.round(x0) + 0.5, RULER_HEIGHT);
    ctx.lineTo(Math.round(x0) + 0.5, h);
    ctx.stroke();

    ctx.fillStyle = s.color;
    ctx.fillRect(x0, 2, Math.max(2, x1 - x0), 9);
    ctx.fillStyle = "#08090c";
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 2, Math.max(2, x1 - x0), 9);
    ctx.clip();
    ctx.fillText(s.name, x0 + 3, 7);
    ctx.restore();
  }

  for (const m of doc.markers) {
    const x = (m.time - scrollX) * zoom;
    if (x < -60 || x > w) continue;
    ctx.strokeStyle = m.color;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, RULER_HEIGHT);
    ctx.lineTo(Math.round(x) + 0.5, h);
    ctx.stroke();
    ctx.fillStyle = m.color;
    ctx.beginPath();
    ctx.moveTo(x, 13);
    ctx.lineTo(x + 6, 17);
    ctx.lineTo(x, 21);
    ctx.closePath();
    ctx.fill();
    ctx.fillText(m.name, x + 8, 17);
  }
}

function drawRangeSelection(
  ctx: CanvasRenderingContext2D,
  range: { start: number; end: number },
  h: number,
  scrollX: number,
  zoom: number,
) {
  const x0 = (range.start - scrollX) * zoom;
  const x1 = (range.end - scrollX) * zoom;
  ctx.fillStyle = "rgba(124,184,255,0.12)";
  ctx.fillRect(x0, RULER_HEIGHT, x1 - x0, h - RULER_HEIGHT);
  ctx.strokeStyle = "#7cb8ff";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(Math.round(x0) + 0.5, RULER_HEIGHT);
  ctx.lineTo(Math.round(x0) + 0.5, h);
  ctx.moveTo(Math.round(x1) + 0.5, RULER_HEIGHT);
  ctx.lineTo(Math.round(x1) + 0.5, h);
  ctx.stroke();
}

function drawPlayhead(
  ctx: CanvasRenderingContext2D,
  position: number,
  h: number,
  scrollX: number,
  zoom: number,
) {
  const x = Math.round((position - scrollX) * zoom) + 0.5;
  if (x < 0) return;
  ctx.strokeStyle = "#6ee7c4";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, 0);
  ctx.lineTo(x, h);
  ctx.stroke();
  ctx.fillStyle = "#6ee7c4";
  ctx.beginPath();
  ctx.moveTo(x - 5, 0);
  ctx.lineTo(x + 5, 0);
  ctx.lineTo(x, 7);
  ctx.closePath();
  ctx.fill();
}

function drawMarquee(
  ctx: CanvasRenderingContext2D,
  d: { x0: number; y0: number; x1: number; y1: number },
) {
  const x = Math.min(d.x0, d.x1);
  const y = Math.min(d.y0, d.y1);
  const w = Math.abs(d.x1 - d.x0);
  const h = Math.abs(d.y1 - d.y0);
  ctx.fillStyle = "rgba(110,231,196,0.08)";
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = "#6ee7c4";
  ctx.setLineDash([3, 3]);
  ctx.strokeRect(x + 0.5, y + 0.5, w, h);
  ctx.setLineDash([]);
}

function drawLanes(
  ctx: CanvasRenderingContext2D,
  doc: ProjectDoc,
  layout: { lanes: LaneLayout[] },
  w: number,
  h: number,
  scrollY: number,
  scrollX: number,
  zoom: number,
  selection: { clipIds: string[]; trackIds: string[] },
) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, RULER_HEIGHT, w, h - RULER_HEIGHT);
  ctx.clip();

  for (const lane of layout.lanes) {
    const top = lane.top - scrollY + RULER_HEIGHT;
    if (top > h || top + lane.totalHeight < RULER_HEIGHT) continue;

    // lane background
    ctx.fillStyle = selection.trackIds.includes(lane.track.id) ? "#11141b" : "#0c0e13";
    ctx.fillRect(0, top, w, lane.height);
    ctx.strokeStyle = "#161a23";
    ctx.beginPath();
    ctx.moveTo(0, Math.round(top + lane.height) + 0.5);
    ctx.lineTo(w, Math.round(top + lane.height) + 0.5);
    ctx.stroke();

    for (const clip of doc.clips) {
      if (clip.trackId !== lane.track.id) continue;
      drawClip(ctx, doc, clip, lane, top, scrollX, zoom, w, selection.clipIds.includes(clip.id));
    }

    for (const auto of lane.automation) {
      drawAutomationLane(ctx, lane.track, auto, auto.top - scrollY + RULER_HEIGHT, w, scrollX, zoom);
    }
  }

  ctx.restore();
}

function drawClip(
  ctx: CanvasRenderingContext2D,
  doc: ProjectDoc,
  clip: Clip,
  lane: LaneLayout,
  top: number,
  scrollX: number,
  zoom: number,
  viewW: number,
  selected: boolean,
) {
  const x0 = (clip.start - scrollX) * zoom;
  const x1 = (clip.start + clip.duration - scrollX) * zoom;
  if (x1 < 0 || x0 > viewW) return;

  const y = top + 3;
  const height = lane.height - 8;
  const width = Math.max(2, x1 - x0);
  const color = lane.track.color;

  ctx.save();
  ctx.beginPath();
  roundRect(ctx, x0, y, width, height, 3);
  ctx.clip();

  ctx.fillStyle = clip.muted ? "#161a23" : `${color}26`;
  ctx.fillRect(x0, y, width, height);

  // header strip with the clip name
  ctx.fillStyle = clip.muted ? "#232936" : `${color}66`;
  ctx.fillRect(x0, y, width, 13);
  ctx.fillStyle = clip.muted ? "#5b6779" : "#08090c";
  ctx.font = "10px ui-sans-serif, system-ui";
  ctx.textBaseline = "middle";
  ctx.fillText(clip.name, x0 + 4, y + 6.5);

  const bodyTop = y + 13;
  const bodyH = height - 13;

  if (clip.kind === "audio") {
    drawWaveform(ctx, doc, clip, x0, bodyTop, width, bodyH, scrollX, zoom, color);
  } else {
    drawMidiPreview(ctx, clip as MidiClip, x0, bodyTop, width, bodyH, zoom, color);
  }

  // fades
  if (clip.fadeIn > 0) {
    const fw = clip.fadeIn * zoom;
    ctx.fillStyle = "rgba(8,9,12,0.55)";
    ctx.beginPath();
    ctx.moveTo(x0, bodyTop);
    ctx.lineTo(x0 + fw, bodyTop);
    ctx.lineTo(x0, bodyTop + bodyH);
    ctx.closePath();
    ctx.fill();
  }
  if (clip.fadeOut > 0) {
    const fw = clip.fadeOut * zoom;
    ctx.fillStyle = "rgba(8,9,12,0.55)";
    ctx.beginPath();
    ctx.moveTo(x1, bodyTop);
    ctx.lineTo(x1 - fw, bodyTop);
    ctx.lineTo(x1, bodyTop + bodyH);
    ctx.closePath();
    ctx.fill();
  }

  ctx.restore();

  ctx.strokeStyle = selected ? "#6ee7c4" : `${color}88`;
  ctx.lineWidth = selected ? 1.5 : 1;
  roundRect(ctx, x0 + 0.5, y + 0.5, width - 1, height - 1, 3);
  ctx.stroke();
}

function drawWaveform(
  ctx: CanvasRenderingContext2D,
  doc: ProjectDoc,
  clip: Clip,
  x: number,
  y: number,
  w: number,
  h: number,
  scrollX: number,
  zoom: number,
  color: string,
) {
  if (clip.kind !== "audio") return;
  const file = doc.files.find((f) => f.id === clip.fileId);

  if (!file?.peaks) {
    // Honest empty state — this is a file still being analysed, not silence.
    ctx.fillStyle = "#414b5e";
    ctx.font = "9px ui-sans-serif, system-ui";
    ctx.fillText(file ? "analysing…" : "media missing", x + 5, y + h / 2);
    return;
  }

  const rate = file.sampleRate;
  const playRate = clip.playbackRate || 1;
  const startSample = Math.floor(clip.offset * rate);
  const endSample = Math.floor((clip.offset + clip.duration * playRate) * rate);
  const cols = Math.max(1, Math.min(4000, Math.floor(w)));

  const centre = y + h / 2;
  const amp = h / 2 - 1;

  ctx.fillStyle = color;
  ctx.globalAlpha = 0.85;
  const peaks = samplePeaks(file.peaks, startSample, endSample, cols, 0);
  for (let i = 0; i < cols; i++) {
    const p = peaks[i];
    const top = centre - p.max * amp;
    const bottom = centre - p.min * amp;
    ctx.fillRect(x + i, top, 1, Math.max(1, bottom - top));
  }
  ctx.globalAlpha = 1;

  // second channel drawn faintly on top so stereo content is visible
  if (file.peaks.channels > 1) {
    ctx.globalAlpha = 0.35;
    const right = samplePeaks(file.peaks, startSample, endSample, cols, 1);
    ctx.fillStyle = "#dde3ec";
    for (let i = 0; i < cols; i++) {
      const p = right[i];
      const top = centre - p.max * amp;
      const bottom = centre - p.min * amp;
      ctx.fillRect(x + i, top, 1, Math.max(1, bottom - top));
    }
    ctx.globalAlpha = 1;
  }
  void scrollX;
  void zoom;
}

function drawMidiPreview(
  ctx: CanvasRenderingContext2D,
  clip: MidiClip,
  x: number,
  y: number,
  w: number,
  h: number,
  zoom: number,
  color: string,
) {
  if (clip.notes.length === 0) {
    ctx.fillStyle = "#414b5e";
    ctx.font = "9px ui-sans-serif, system-ui";
    ctx.fillText("empty — double-click to edit", x + 5, y + h / 2);
    return;
  }
  let lo = 127;
  let hi = 0;
  for (const n of clip.notes) {
    lo = Math.min(lo, n.pitch);
    hi = Math.max(hi, n.pitch);
  }
  const span = Math.max(6, hi - lo + 1);
  const noteH = Math.max(1.5, Math.min(5, h / span));

  ctx.fillStyle = color;
  for (const n of clip.notes) {
    const nx = x + n.start * zoom;
    const nw = Math.max(1.5, n.duration * zoom);
    const ny = y + h - ((n.pitch - lo + 1) / span) * h;
    ctx.globalAlpha = 0.4 + (n.velocity / 127) * 0.6;
    ctx.fillRect(nx, ny, nw, noteH);
  }
  ctx.globalAlpha = 1;
}

function drawAutomationLane(
  ctx: CanvasRenderingContext2D,
  track: Track,
  laneLayout: { laneId: string; target: string; height: number },
  top: number,
  w: number,
  scrollX: number,
  zoom: number,
) {
  const lane = track.automation.find((l) => l.id === laneLayout.laneId);
  if (!lane) return;
  const h = laneLayout.height;

  ctx.fillStyle = "#08090c";
  ctx.fillRect(0, top, w, h);
  ctx.strokeStyle = "#161a23";
  ctx.strokeRect(0, top + 0.5, w, h);

  ctx.fillStyle = "#5b6779";
  ctx.font = "9px ui-sans-serif, system-ui";
  ctx.fillText(
    lane.target.startsWith("effect:") ? lane.target.split(":")[2] : lane.target,
    4,
    top + 8,
  );

  if (lane.points.length === 0) return;

  ctx.strokeStyle = track.color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  const step = Math.max(1, Math.floor(1 / 1));
  let started = false;
  for (let px = 0; px < w; px += step) {
    const t = px / zoom + scrollX;
    const v = evaluateLane(lane, t);
    if (v === null) continue;
    const y = top + h - v * h;
    if (!started) {
      ctx.moveTo(px, y);
      started = true;
    } else ctx.lineTo(px, y);
  }
  ctx.stroke();

  ctx.fillStyle = track.color;
  for (const p of lane.points) {
    const px = (p.time - scrollX) * zoom;
    if (px < -4 || px > w + 4) continue;
    ctx.beginPath();
    ctx.arc(px, top + h - p.value * h, 3, 0, Math.PI * 2);
    ctx.fill();
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}
