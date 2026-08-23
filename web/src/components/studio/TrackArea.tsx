"use client";

import { useCallback, useRef, useState } from "react";
import { Plus, Upload } from "lucide-react";
import { useStudio } from "@/state/store";
import { TrackHeader } from "./TrackHeader";
import { Timeline } from "./Timeline";
import type { TrackKind, TrackRole } from "@/lib/types";

const HEADER_WIDTH = 208;

/**
 * The arrangement area: track headers on the left, timeline canvas on the right.
 * They share one vertical scroll container so lanes always line up.
 */
export function TrackArea() {
  const doc = useStudio((s) => s.doc)!;
  const addTrack = useStudio((s) => s.addTrack);
  const importFiles = useStudio((s) => s.importFiles);
  const toast = useStudio((s) => s.toast);

  const [scrollY, setScrollY] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [showAdd, setShowAdd] = useState(false);

  const tracks = [...doc.tracks].sort((a, b) => a.order - b.order);
  const totalHeight = tracks.reduce((acc, t) => acc + t.height, 0);

  const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollY(e.currentTarget.scrollTop);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const files = Array.from(e.dataTransfer.files).filter(
        (f) => f.type.startsWith("audio/") || /\.(wav|mp3|flac|ogg|aiff?|m4a|opus|webm)$/i.test(f.name),
      );
      if (files.length === 0) {
        toast({
          kind: "error",
          title: "Nothing importable in that drop",
          detail: "Drop audio files (WAV, MP3, FLAC, OGG, AIFF, M4A).",
          ttl: 5000,
        });
        return;
      }
      void importFiles(files);
    },
    [importFiles, toast],
  );

  return (
    <div
      className="h-full flex relative"
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragOver(false);
      }}
      onDrop={handleDrop}
    >
      {/* ── track headers ── */}
      <div
        className="shrink-0 border-r border-ink-800 flex flex-col bg-ink-900"
        style={{ width: HEADER_WIDTH }}
      >
        <div className="h-8 shrink-0 border-b border-ink-800 flex items-center justify-between px-2">
          <span className="label">Tracks</span>
          <div className="relative">
            <button
              className="btn btn-ghost btn-icon"
              onClick={() => setShowAdd((v) => !v)}
              title="Add track"
            >
              <Plus size={13} />
            </button>
            {showAdd && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setShowAdd(false)} />
                <div className="absolute right-0 top-7 z-20 w-44 panel py-1 shadow-xl">
                  {(
                    [
                      ["Audio Track", "audio", "generic"],
                      ["Vocal Track", "audio", "vocal"],
                      ["MIDI / Instrument", "midi", "keys"],
                      ["Drum Track", "midi", "drums"],
                      ["Bass Track", "midi", "bass"],
                      ["Bus", "bus", "generic"],
                    ] as [string, TrackKind, TrackRole][]
                  ).map(([label, kind, role]) => (
                    <button
                      key={label}
                      className="w-full text-left px-2.5 h-7 text-2xs text-ink-200 hover:bg-ink-800"
                      onClick={() => {
                        addTrack(kind, role, label.replace(/ Track| \/ Instrument/, ""));
                        setShowAdd(false);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                  <div className="h-px bg-ink-750 my-1" />
                  <button
                    className="w-full text-left px-2.5 h-7 text-2xs text-ink-200 hover:bg-ink-800 flex items-center gap-2"
                    onClick={() => {
                      setShowAdd(false);
                      fileRef.current?.click();
                    }}
                  >
                    <Upload size={11} />
                    Import audio…
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-hidden relative">
          <div style={{ transform: `translateY(${-scrollY}px)` }}>
            {tracks.map((track) => (
              <TrackHeader key={track.id} track={track} />
            ))}
            {tracks.length === 0 && (
              <div className="p-3 text-2xs text-ink-500 leading-relaxed">
                No tracks. Use + above, or drop an audio file anywhere here.
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── timeline ── */}
      <div className="flex-1 min-w-0 overflow-hidden">
        <Timeline scrollY={scrollY} onScroll={onScroll} totalHeight={totalHeight} />
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="audio/*,.wav,.mp3,.flac,.ogg,.aiff,.aif,.m4a"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length) void importFiles(files);
          e.target.value = "";
        }}
      />

      {dragOver && (
        <div className="absolute inset-0 z-30 bg-accent-deep/30 border-2 border-dashed border-accent pointer-events-none grid place-items-center">
          <div className="panel px-4 py-3 text-xs text-accent">Drop audio to import</div>
        </div>
      )}
    </div>
  );
}

export { HEADER_WIDTH };
