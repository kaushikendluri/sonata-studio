"use client";

import { useState } from "react";
import { Circle, Copy, GripVertical, Headphones, Trash2, VolumeX } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { ChannelMeter } from "./Meter";
import type { Track } from "@/lib/types";
import { TRACK_COLORS } from "@/lib/types";

const dbToGain = (db: number) => Math.pow(10, db / 20);
const gainToDb = (g: number) => (g > 0 ? 20 * Math.log10(g) : -60);

export function TrackHeader({ track }: { track: Track }) {
  const selection = useStudio((s) => s.selection);
  const select = useStudio((s) => s.select);
  const updateTrack = useStudio((s) => s.updateTrack);
  const commitLive = useStudio((s) => s.commitLive);
  const removeTrack = useStudio((s) => s.removeTrack);
  const duplicateTrackById = useStudio((s) => s.duplicateTrackById);
  const soloTrack = useStudio((s) => s.soloTrack);
  const mutate = useStudio((s) => s.mutate);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(track.name);
  const [showColors, setShowColors] = useState(false);

  const selected = selection.trackIds.includes(track.id);
  const isBus = track.kind === "bus";

  return (
    <div
      className={clsx(
        "border-b border-ink-800 px-2 py-1.5 flex flex-col justify-between relative group",
        selected ? "bg-ink-800" : "bg-ink-900 hover:bg-ink-850",
      )}
      style={{ height: track.height }}
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest("button,input,select")) return;
        select({
          trackIds: e.shiftKey ? [...new Set([...selection.trackIds, track.id])] : [track.id],
          clipIds: [],
        });
      }}
    >
      <div
        className="absolute left-0 top-0 bottom-0 w-1 cursor-pointer"
        style={{ background: track.color }}
        onClick={() => setShowColors((v) => !v)}
        title="Change colour"
      />

      {showColors && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setShowColors(false)} />
          <div className="absolute left-2 top-2 z-20 panel p-1.5 grid grid-cols-4 gap-1 shadow-xl">
            {TRACK_COLORS.map((c) => (
              <button
                key={c}
                className="w-5 h-5 rounded"
                style={{ background: c }}
                onClick={() => {
                  updateTrack(track.id, { color: c });
                  setShowColors(false);
                }}
              />
            ))}
          </div>
        </>
      )}

      {/* ── name row ── */}
      <div className="flex items-center gap-1 pl-1.5">
        <GripVertical size={11} className="text-ink-600 shrink-0" />
        {editing ? (
          <input
            autoFocus
            className="input h-5 text-2xs"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (draft.trim()) updateTrack(track.id, { name: draft.trim() });
              setEditing(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                setDraft(track.name);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            className="text-2xs font-medium text-ink-100 truncate flex-1 text-left"
            onDoubleClick={() => {
              setDraft(track.name);
              setEditing(true);
            }}
            title={`${track.name} — double-click to rename`}
          >
            {track.name}
          </button>
        )}

        <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 shrink-0">
          <button
            className="text-ink-500 hover:text-ink-100"
            onClick={() => duplicateTrackById(track.id)}
            title="Duplicate track"
          >
            <Copy size={10} />
          </button>
          <button
            className="text-ink-500 hover:text-danger"
            onClick={() => {
              if (confirm(`Delete "${track.name}" and its clips?`)) removeTrack(track.id);
            }}
            title="Delete track"
          >
            <Trash2 size={10} />
          </button>
        </div>
      </div>

      {/* ── controls ── */}
      <div className="flex items-center gap-1.5 pl-1.5">
        <button
          className={clsx(
            "w-5 h-5 rounded text-2xs font-semibold grid place-items-center border transition-colors",
            track.muted
              ? "bg-warn/20 border-warn/50 text-warn"
              : "bg-ink-850 border-ink-700 text-ink-400 hover:text-ink-100",
          )}
          onClick={() => updateTrack(track.id, { muted: !track.muted })}
          title="Mute"
        >
          <VolumeX size={10} />
        </button>
        <button
          className={clsx(
            "w-5 h-5 rounded text-2xs font-semibold grid place-items-center border transition-colors",
            track.soloed
              ? "bg-accent-deep border-accent-dim text-accent"
              : "bg-ink-850 border-ink-700 text-ink-400 hover:text-ink-100",
          )}
          onClick={(e) => soloTrack(track.id, !e.shiftKey)}
          title="Solo (shift-click to add)"
        >
          <Headphones size={10} />
        </button>
        {track.kind === "audio" && (
          <button
            className={clsx(
              "w-5 h-5 rounded grid place-items-center border transition-colors",
              track.recordArmed
                ? "bg-danger/20 border-danger/50 text-danger"
                : "bg-ink-850 border-ink-700 text-ink-400 hover:text-ink-100",
            )}
            onClick={() => updateTrack(track.id, { recordArmed: !track.recordArmed })}
            title="Record arm"
          >
            <Circle size={8} fill={track.recordArmed ? "currentColor" : "none"} />
          </button>
        )}

        <input
          type="range"
          className="slider flex-1"
          min={-48}
          max={6}
          step={0.1}
          value={Math.max(-48, gainToDb(track.volume))}
          onChange={(e) => updateTrack(track.id, { volume: dbToGain(Number(e.target.value)) }, true)}
          onMouseUp={commitLive}
          onDoubleClick={() => updateTrack(track.id, { volume: 1 })}
          title={`${gainToDb(track.volume).toFixed(1)} dB — double-click for unity`}
        />

        {!isBus && <ChannelMeter trackId={track.id} orientation="vertical" width={4} height={22} />}
      </div>

      {/* ── automation lane toggles ── */}
      {track.automation.some((l) => l.points.length > 0) && (
        <div className="flex items-center gap-1 pl-1.5 flex-wrap">
          {track.automation
            .filter((l) => l.points.length > 0)
            .map((lane) => (
              <button
                key={lane.id}
                className={clsx(
                  "chip !text-[9px] !px-1 !py-0",
                  lane.visible && "border-accent-dim text-accent",
                )}
                onClick={() =>
                  mutate("Toggle automation lane", (d) => {
                    const t = d.tracks.find((x) => x.id === track.id);
                    const l = t?.automation.find((x) => x.id === lane.id);
                    if (l) l.visible = !l.visible;
                  }, false)
                }
                title={`Show/hide ${lane.target} automation`}
              >
                {lane.target.startsWith("effect:") ? lane.target.split(":")[2] : lane.target}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
