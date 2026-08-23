"use client";

import { useEffect, useRef } from "react";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import * as ops from "@/lib/edit/operations";
import { secondsPerBeat } from "@/lib/project";

export function ClipContextMenu({
  x,
  y,
  clipId,
  onClose,
}: {
  x: number;
  y: number;
  clipId: string;
  onClose(): void;
}) {
  const doc = useStudio((s) => s.doc)!;
  const selection = useStudio((s) => s.selection);
  const mutate = useStudio((s) => s.mutate);
  const select = useStudio((s) => s.select);
  const setBottomPanel = useStudio((s) => s.setBottomPanel);
  const process = useStudio((s) => s.processClipAudio);
  const ref = useRef<HTMLDivElement>(null);

  const clip = doc.clips.find((c) => c.id === clipId);
  const ids = selection.clipIds.includes(clipId) ? selection.clipIds : [clipId];

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [onClose]);

  if (!clip) return null;

  const run = (label: string, fn: (d: typeof doc) => void) => () => {
    mutate(label, fn);
    onClose();
  };

  const playhead = getEngine().position();
  const canSplit = playhead > clip.start + 0.01 && playhead < clip.start + clip.duration - 0.01;
  const beat = secondsPerBeat(doc.bpm);

  // an adjacent clip on the same track is required for crossfade
  const neighbour = doc.clips.find(
    (c) =>
      c.id !== clip.id &&
      c.trackId === clip.trackId &&
      Math.abs(c.start - (clip.start + clip.duration)) < 0.05,
  );

  return (
    <div
      ref={ref}
      className="fixed z-50 w-52 panel py-1 shadow-2xl text-2xs"
      style={{ left: Math.min(x, window.innerWidth - 220), top: Math.min(y, window.innerHeight - 380) }}
    >
      <Header>{ids.length > 1 ? `${ids.length} clips selected` : clip.name}</Header>

      <Item
        label="Split at playhead"
        shortcut="S"
        disabled={!canSplit}
        onClick={run("Split clip", (d) => {
          for (const id of ids) ops.splitClip(d, id, playhead);
        })}
      />
      <Item
        label="Duplicate"
        shortcut="⌘D"
        onClick={run("Duplicate clip", (d) => {
          for (const id of ids) ops.duplicateClip(d, id);
        })}
      />
      <Item
        label="Repeat ×4"
        onClick={run("Repeat clip", (d) => {
          for (const id of ids) ops.loopClip(d, id, 3);
        })}
      />
      <Item
        label={clip.muted ? "Unmute clip" : "Mute clip"}
        onClick={run("Toggle clip mute", (d) => {
          for (const id of ids) {
            const c = d.clips.find((x) => x.id === id);
            if (c) c.muted = !c.muted;
          }
        })}
      />

      <Divider />

      <Item
        label="Fade in — 1 beat"
        onClick={run("Set fade in", (d) => {
          for (const id of ids) ops.setClipFade(d, id, "in", beat);
        })}
      />
      <Item
        label="Fade out — 1 beat"
        onClick={run("Set fade out", (d) => {
          for (const id of ids) ops.setClipFade(d, id, "out", beat);
        })}
      />
      <Item
        label="Remove fades"
        onClick={run("Remove fades", (d) => {
          for (const id of ids) {
            ops.setClipFade(d, id, "in", 0);
            ops.setClipFade(d, id, "out", 0);
          }
        })}
      />
      <Item
        label="Crossfade with next"
        disabled={!neighbour}
        onClick={run("Crossfade", (d) => {
          if (neighbour) ops.crossfade(d, clip.id, neighbour.id, beat / 2);
        })}
      />

      {clip.kind === "audio" && (
        <>
          <Divider />
          <Header>Stretch — pitch preserved</Header>
          <Item
            label="Half speed (½×)"
            onClick={() => {
              void process(clip.id, { timeRatio: 2 });
              onClose();
            }}
          />
          <Item
            label="Double speed (2×)"
            onClick={() => {
              void process(clip.id, { timeRatio: 0.5 });
              onClose();
            }}
          />
          <Item
            label="Fit to loop region"
            disabled={doc.loopEnd <= doc.loopStart}
            onClick={() => {
              const target = doc.loopEnd - doc.loopStart;
              void process(clip.id, { timeRatio: target / clip.duration });
              onClose();
            }}
          />

          <Header>Pitch — length preserved</Header>
          <Item
            label="Up an octave (+12)"
            onClick={() => {
              void process(clip.id, { semitones: 12 });
              onClose();
            }}
          />
          <Item
            label="Down an octave (−12)"
            onClick={() => {
              void process(clip.id, { semitones: -12 });
              onClose();
            }}
          />
          <Item
            label="Shift by…"
            onClick={() => {
              const raw = prompt("Shift by how many semitones? (−24 to +24)", "2");
              const n = Number(raw);
              if (Number.isFinite(n) && n !== 0) {
                void process(clip.id, { semitones: Math.max(-24, Math.min(24, Math.round(n))) });
              }
              onClose();
            }}
          />

          <Divider />
          <Header>Speed — pitch follows</Header>
          <Item label="Resample ½×" onClick={run("Time stretch", (d) => ops.stretchClip(d, clip.id, 2))} />
          <Item label="Resample 2×" onClick={run("Time stretch", (d) => ops.stretchClip(d, clip.id, 0.5))} />
          <Item
            label="Reset speed"
            onClick={run("Reset speed", (d) => {
              const c = d.clips.find((x) => x.id === clip.id);
              if (c && c.kind === "audio") {
                c.duration = c.duration * c.playbackRate;
                c.playbackRate = 1;
              }
            })}
          />
          <div className="px-2.5 py-1 text-[9px] text-ink-500 leading-relaxed">
            Stretch and pitch render into a new file (undoable). Resample is a live playback
            rate — instant, but pitch moves with speed.
          </div>
        </>
      )}

      {clip.kind === "midi" && (
        <>
          <Divider />
          <Item
            label="Open in piano roll"
            onClick={() => {
              select({ editingClipId: clip.id, clipIds: [clip.id] });
              setBottomPanel("piano");
              onClose();
            }}
          />
          <Item
            label="Quantize to 1/16"
            onClick={run("Quantize", (d) => ops.quantizeNotes(d, clip.id, null, 16, 1))}
          />
          <Item
            label="Humanize"
            onClick={run("Humanize", (d) => ops.humanizeNotes(d, clip.id, null, 14, 8))}
          />
          <Item
            label="Transpose +12"
            onClick={run("Transpose", (d) => ops.transposeNotes(d, clip.id, null, 12))}
          />
          <Item
            label="Transpose −12"
            onClick={run("Transpose", (d) => ops.transposeNotes(d, clip.id, null, -12))}
          />
        </>
      )}

      <Divider />
      <Item
        label="Set loop to clip"
        onClick={() => {
          useStudio.getState().setLoopRange(clip.start, clip.start + clip.duration);
          onClose();
        }}
      />
      <Item
        label="Mark as section"
        onClick={run("Create section", (d) => {
          ops.addSection(d, clip.name, clip.start, clip.start + clip.duration, "#7cb8ff");
        })}
      />

      <Divider />
      <Item
        label={`Delete ${ids.length > 1 ? `${ids.length} clips` : "clip"}`}
        danger
        shortcut="Del"
        onClick={() => {
          mutate("Delete clips", (d) => ops.deleteClips(d, ids));
          select({ clipIds: [] });
          onClose();
        }}
      />
    </div>
  );
}

function Header({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2.5 py-1.5 text-[9px] uppercase tracking-wider text-ink-500 truncate border-b border-ink-800 mb-1">
      {children}
    </div>
  );
}

function Divider() {
  return <div className="h-px bg-ink-800 my-1" />;
}

function Item({
  label,
  onClick,
  disabled,
  danger,
  shortcut,
}: {
  label: string;
  onClick(): void;
  disabled?: boolean;
  danger?: boolean;
  shortcut?: string;
}) {
  return (
    <button
      className={`w-full flex items-center justify-between px-2.5 h-6 text-left hover:bg-ink-800 disabled:opacity-30 disabled:pointer-events-none ${
        danger ? "text-danger" : "text-ink-200"
      }`}
      disabled={disabled}
      onClick={onClick}
    >
      <span>{label}</span>
      {shortcut && <span className="mono text-[9px] text-ink-500">{shortcut}</span>}
    </button>
  );
}
