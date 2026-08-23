"use client";

import { useMemo, useRef, useState } from "react";
import { Loader2, LibraryBig, Plus, Play, Search, Trash2 } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import { searchSamples, similarSamples, type SampleHit } from "@/lib/samples/embedding";
import * as repo from "@/lib/persistence/repo";
import { newId } from "@/lib/id";
import { keyName, type AudioClip, type SampleRecord } from "@/lib/types";
import { formatTime } from "@/lib/project";

/**
 * Sample library and search.
 *
 * Results are real records from the user's own library, ranked by descriptors measured
 * from the audio itself. Every hit shows *why* it matched — search here is never a
 * black box, and there is no seeded/fake catalogue.
 */
export function SamplesPanel() {
  const doc = useStudio((s) => s.doc)!;
  const samples = useStudio((s) => s.samples);
  const addSampleFromFile = useStudio((s) => s.addSampleFromFile);
  const removeSample = useStudio((s) => s.removeSample);
  const toast = useStudio((s) => s.toast);
  const mutate = useStudio((s) => s.mutate);
  const position = useStudio((s) => s.position);
  const selection = useStudio((s) => s.selection);

  const [query, setQuery] = useState("");
  const [importing, setImporting] = useState(false);
  const [similarTo, setSimilarTo] = useState<SampleRecord | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<{ stop(): void } | null>(null);

  const { hits, parsed } = useMemo(() => {
    if (similarTo) {
      return { hits: similarSamples(samples, similarTo, 30), parsed: null };
    }
    if (!query.trim()) {
      return {
        hits: samples
          .slice()
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((s) => ({ sample: s, score: 0, reasons: [] as string[] })),
        parsed: null,
      };
    }
    const r = searchSamples(samples, query, {
      projectBpm: doc.bpm,
      projectKeyTonic: doc.keyTonic,
    });
    return { hits: r.hits, parsed: r.parsed };
  }, [samples, query, similarTo, doc.bpm, doc.keyTonic]);

  async function preview(sample: SampleRecord) {
    if (!sample.fileId) return;
    previewRef.current?.stop();
    const engine = getEngine();
    const ctx = await engine.ensureContext().catch(() => null);
    if (!ctx) return;
    let buffer = engine.getBuffer(sample.fileId);
    if (!buffer) {
      const blob = await repo.getBlob(sample.fileId);
      if (!blob) {
        toast({ kind: "error", title: "Sample audio missing", detail: `${sample.name} has no stored media.`, ttl: 5000 });
        return;
      }
      buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
      engine.registerBuffer(sample.fileId, buffer);
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start();
    previewRef.current = {
      stop: () => {
        try {
          src.stop();
        } catch {
          /* already stopped */
        }
      },
    };
  }

  async function insert(sample: SampleRecord) {
    if (!sample.fileId) return;
    const engine = getEngine();
    const ctx = await engine.ensureContext().catch(() => null);
    if (!ctx) return;

    let buffer = engine.getBuffer(sample.fileId);
    if (!buffer) {
      const blob = await repo.getBlob(sample.fileId);
      if (!blob) {
        toast({ kind: "error", title: "Sample audio missing", ttl: 5000 });
        return;
      }
      buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
      engine.registerBuffer(sample.fileId, buffer);
    }

    const targetTrack =
      doc.tracks.find((t) => selection.trackIds.includes(t.id) && t.kind === "audio") ??
      doc.tracks.find((t) => t.kind === "audio");
    const trackId = targetTrack?.id ?? useStudio.getState().addTrack("audio", "generic", "Samples");

    const at = selection.range?.start ?? position;

    mutate(`Insert ${sample.name}`, (d) => {
      // register the media in the project if this is its first use here
      if (!d.files.some((f) => f.id === sample.fileId)) {
        d.files.push({
          id: sample.fileId!,
          name: sample.name,
          mimeType: "audio/wav",
          byteLength: 0,
          duration: sample.duration,
          sampleRate: buffer!.sampleRate,
          channels: buffer!.numberOfChannels,
          peaks: null,
          analysis: null,
          createdAt: Date.now(),
        });
      }
      const clip: AudioClip = {
        id: newId("clp"),
        kind: "audio",
        trackId,
        fileId: sample.fileId!,
        name: sample.name,
        start: at,
        duration: sample.duration,
        offset: 0,
        gain: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: false,
        loop: false,
        playbackRate: 1,
        reversed: false,
      };
      d.clips.push(clip);
    });

    // build the waveform for the newly-referenced file
    void import("@/lib/audio/analysisClient").then(({ analyzeAudioBuffer }) =>
      analyzeAudioBuffer(buffer!).then((r) =>
        useStudio.getState().mutate(
          "Analyze sample",
          (d) => {
            const f = d.files.find((x) => x.id === sample.fileId);
            if (f) {
              f.peaks = r.peaks;
              f.analysis = r.analysis;
            }
          },
          false,
        ),
      ),
    );

    toast({ kind: "success", title: `Inserted ${sample.name}`, ttl: 3000 });
  }

  return (
    <div className="h-full flex flex-col">
      <div className="shrink-0 border-b border-ink-800 p-2 space-y-2">
        <div className="relative">
          <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-ink-500" />
          <input
            className="input pl-7"
            placeholder='e.g. "dark punchy 808 under 2s"'
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSimilarTo(null);
            }}
          />
        </div>

        {parsed && parsed.matchedTerms.length > 0 && (
          <div className="flex flex-wrap gap-1 text-[9px]">
            <span className="text-ink-500">understood:</span>
            {parsed.matchedTerms.map((t) => (
              <span key={t} className="chip !text-[9px] text-accent border-accent-dim/40">
                {t}
              </span>
            ))}
            {parsed.bpm && <span className="chip !text-[9px]">{parsed.bpm} BPM</span>}
            {parsed.keyTonic !== null && (
              <span className="chip !text-[9px]">{keyName(parsed.keyTonic, parsed.keyMode)}</span>
            )}
          </div>
        )}

        {similarTo && (
          <div className="flex items-center gap-1.5 text-[9px] text-ink-400">
            similar to <span className="text-accent">{similarTo.name}</span>
            <button className="text-ink-500 hover:text-ink-100" onClick={() => setSimilarTo(null)}>
              clear
            </button>
          </div>
        )}

        <div className="flex items-center gap-1.5">
          <button className="btn h-6 flex-1" disabled={importing} onClick={() => fileRef.current?.click()}>
            {importing ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
            Add samples
          </button>
          <span className="text-[9px] text-ink-500">{samples.length} in library</span>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="audio/*"
          multiple
          className="hidden"
          onChange={async (e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!files.length) return;
            setImporting(true);
            for (const f of files) {
              await addSampleFromFile(f, []);
            }
            setImporting(false);
            toast({ kind: "success", title: `Added ${files.length} sample(s)`, ttl: 3000 });
          }}
        />
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {samples.length === 0 && (
          <div className="text-center pt-8 px-3">
            <LibraryBig size={18} className="text-ink-600 mx-auto mb-2" />
            <div className="text-2xs text-ink-200 mb-1">Your library is empty</div>
            <p className="text-[10px] text-ink-500 leading-relaxed">
              Add your own samples and each one is analysed on import — band energies, brightness,
              punch, length. Search then works on those measured descriptors, so &ldquo;dark punchy
              808&rdquo; finds sounds that actually are dark and punchy, not just named that way.
            </p>
          </div>
        )}

        {samples.length > 0 && hits.length === 0 && (
          <div className="text-center pt-8 text-[10px] text-ink-500">
            Nothing matches &ldquo;{query}&rdquo;.
          </div>
        )}

        {hits.map((hit) => (
          <SampleRow
            key={hit.sample.id}
            hit={hit}
            onPreview={() => void preview(hit.sample)}
            onInsert={() => void insert(hit.sample)}
            onSimilar={() => setSimilarTo(hit.sample)}
            onDelete={async () => {
              if (confirm(`Remove "${hit.sample.name}" from the library?`)) {
                await removeSample(hit.sample.id);
              }
            }}
          />
        ))}
      </div>
    </div>
  );
}

function SampleRow({
  hit,
  onPreview,
  onInsert,
  onSimilar,
  onDelete,
}: {
  hit: SampleHit;
  onPreview(): void;
  onInsert(): void;
  onSimilar(): void;
  onDelete(): void;
}) {
  const s = hit.sample;
  return (
    <div className="panel p-2 group">
      <div className="flex items-center gap-1.5">
        <button
          className="w-5 h-5 rounded grid place-items-center bg-ink-850 border border-ink-700 text-ink-300 hover:text-accent hover:border-accent-dim shrink-0"
          onClick={onPreview}
          title="Preview"
        >
          <Play size={9} />
        </button>
        <div className="flex-1 min-w-0">
          <div className="text-2xs text-ink-100 truncate">{s.name}</div>
          <div className="flex items-center gap-1 mt-0.5 flex-wrap">
            <span className="chip !text-[9px] mono">{formatTime(s.duration, false)}</span>
            <span className="chip !text-[9px]">{s.category}</span>
            {s.bpm && <span className="chip !text-[9px] mono">{s.bpm} BPM</span>}
            {s.keyTonic !== null && (
              <span className="chip !text-[9px]">{keyName(s.keyTonic, s.keyMode)}</span>
            )}
          </div>
        </div>
        <div className="opacity-0 group-hover:opacity-100 flex items-center gap-1 shrink-0">
          <button className="btn btn-ghost h-5 !text-[9px]" onClick={onSimilar}>
            similar
          </button>
          <button className="btn btn-ghost h-5 !text-[9px] hover:text-danger" onClick={onDelete}>
            <Trash2 size={9} />
          </button>
        </div>
      </div>

      {hit.reasons.length > 0 && (
        <div className="text-[9px] text-ink-500 mt-1.5 leading-relaxed">
          why: {hit.reasons.join(" · ")}
        </div>
      )}

      <button
        className={clsx("btn btn-primary h-5 !text-[9px] w-full mt-1.5")}
        onClick={onInsert}
        disabled={!s.fileId}
      >
        Insert at playhead
      </button>
    </div>
  );
}
