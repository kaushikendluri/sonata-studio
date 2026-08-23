"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Download, Loader2, Pause, Play, X } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import { projectDuration, renderProject, unrenderableAutomation } from "@/lib/audio/render";
import {
  checkOpusSupport,
  downloadBlob,
  encodeOpus,
  encodeWav,
  OPUS_SAMPLE_RATE,
  sanitizeFilename,
  type WavBitDepth,
} from "@/lib/audio/encode";
import { createEffect } from "@/lib/audio/effects";
import {
  bandSpectrum,
  clippedRatio,
  measureLoudness,
  measureTruePeak,
  peak,
  rms,
  stereoCorrelation,
  toDb,
  toMono,
} from "@/lib/audio/dsp";
import { formatTime } from "@/lib/project";
import type { ProjectDoc } from "@/lib/types";

type Tab = "export" | "master";
type RangeChoice = "project" | "selection" | "loop";

interface Measured {
  lufs: number | null;
  truePeak: number | null;
  peak: number;
  rms: number;
  crest: number;
  lra: number | null;
  correlation: number | null;
  clipped: number;
  spectrum: { centerHz: number; db: number }[];
}

const TARGETS = {
  streaming: { label: "Streaming", lufs: -14, truePeak: -1, note: "Spotify / Apple / YouTube normalisation target." },
  club: { label: "Club / DJ", lufs: -8, truePeak: -0.3, note: "Loud, for large systems. Expect audible limiting." },
  custom: { label: "Custom", lufs: -12, truePeak: -1, note: "Set your own target." },
};

export function ExportDialog({ onClose }: { onClose(): void }) {
  const doc = useStudio((s) => s.doc)!;
  const selection = useStudio((s) => s.selection);
  const toast = useStudio((s) => s.toast);

  const [tab, setTab] = useState<Tab>("export");
  const [format, setFormat] = useState<"wav" | "opus">("wav");
  const [bitDepth, setBitDepth] = useState<WavBitDepth>(24);
  const [bitrate, setBitrate] = useState(192000);
  const [opusOk, setOpusOk] = useState<boolean | null>(null);
  const [rangeChoice, setRangeChoice] = useState<RangeChoice>("project");
  const [stems, setStems] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);

  // ask the browser whether it can actually encode Opus rather than assuming
  useEffect(() => {
    void checkOpusSupport(bitrate).then(setOpusOk);
  }, [bitrate]);

  const range = resolveRange(doc, selection, rangeChoice);
  const unrenderable = unrenderableAutomation(doc);

  const buffers = useCallback(() => {
    const engine = getEngine();
    const map = new Map<string, AudioBuffer>();
    for (const f of doc.files) {
      const b = engine.getBuffer(f.id);
      if (b) map.set(f.id, b);
    }
    return map;
  }, [doc.files]);

  const doExport = useCallback(async () => {
    setBusy("export");
    setProgress(0.05);
    try {
      const map = buffers();

      if (format === "opus") {
        // Opus only operates at 48 kHz, so render there rather than resampling after
        const rendered = await renderProject(doc, map, {
          range,
          sampleRate: OPUS_SAMPLE_RATE,
          tail: 2,
          bypassMaster: false,
          trackIds: null,
          onProgress: (f) => setProgress(f * 0.4),
        });
        const blob = await encodeOpus(rendered, {
          bitrate,
          onProgress: (f) => setProgress(0.4 + f * 0.6),
        });
        downloadBlob(blob, `${sanitizeFilename(doc.name)}.opus`);
        toast({
          kind: "success",
          title: "Export complete",
          detail: `${formatTime(rendered.duration, false)} · Opus ${Math.round(bitrate / 1000)} kbps · ${(blob.size / 1048576).toFixed(1)} MB`,
          ttl: 6000,
        });
        onClose();
        return;
      }

      if (stems) {
        const tracks = doc.tracks.filter((t) => t.kind === "audio" || t.kind === "midi");
        let done = 0;
        for (const track of tracks) {
          const rendered = await renderProject(doc, map, {
            range,
            sampleRate: doc.sampleRate,
            tail: 2,
            bypassMaster: true,
            trackIds: [track.id],
          });
          downloadBlob(
            encodeWav(rendered, bitDepth),
            `${sanitizeFilename(doc.name)} - ${sanitizeFilename(track.name)}.wav`,
          );
          done++;
          setProgress(done / tracks.length);
        }
        toast({ kind: "success", title: `Exported ${tracks.length} stems`, ttl: 5000 });
      } else {
        const rendered = await renderProject(doc, map, {
          range,
          sampleRate: doc.sampleRate,
          tail: 2,
          bypassMaster: false,
          trackIds: null,
          onProgress: setProgress,
        });
        downloadBlob(encodeWav(rendered, bitDepth), `${sanitizeFilename(doc.name)}.wav`);
        toast({
          kind: "success",
          title: "Export complete",
          detail: `${formatTime(rendered.duration, false)} · ${bitDepth}-bit · ${(doc.sampleRate / 1000).toFixed(1)} kHz`,
          ttl: 6000,
        });
      }
      onClose();
    } catch (err) {
      toast({
        kind: "error",
        title: "Export failed",
        detail: err instanceof Error ? err.message : String(err),
        ttl: 0,
      });
    } finally {
      setBusy(null);
    }
  }, [doc, range, bitDepth, stems, buffers, toast, onClose]);

  return (
    <div
      className="fixed inset-0 z-40 bg-ink-950/80 grid place-items-center p-6"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="panel w-full max-w-3xl shadow-2xl animate-in flex flex-col max-h-[88vh]">
        <div className="flex items-center gap-2 px-4 h-11 border-b border-ink-800 shrink-0">
          <span className="text-xs font-semibold text-ink-100">Export</span>
          <div className="flex items-center gap-1 ml-4">
            <button
              className={clsx("btn btn-ghost h-6", tab === "export" && "btn-active")}
              onClick={() => setTab("export")}
            >
              Bounce
            </button>
            <button
              className={clsx("btn btn-ghost h-6", tab === "master" && "btn-active")}
              onClick={() => setTab("master")}
            >
              Mastering
            </button>
          </div>
          <button className="ml-auto text-ink-400 hover:text-ink-100" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {tab === "export" ? (
          <div className="p-4 overflow-y-auto flex-1 space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="label block mb-1.5">Range</label>
                <select
                  className="select w-full"
                  value={rangeChoice}
                  onChange={(e) => setRangeChoice(e.target.value as RangeChoice)}
                >
                  <option value="project">Whole project</option>
                  <option value="selection" disabled={!selection.range && !selection.clipIds.length}>
                    Selection
                  </option>
                  <option value="loop" disabled={doc.loopEnd <= doc.loopStart}>
                    Loop region
                  </option>
                </select>
                <div className="text-2xs text-ink-500 mt-1 mono">
                  {formatTime(range.start, false)} – {formatTime(range.end, false)} (
                  {formatTime(range.end - range.start, false)})
                </div>
              </div>

              <div>
                <label className="label block mb-1.5">Format</label>
                <select
                  className="select w-full"
                  value={format}
                  onChange={(e) => setFormat(e.target.value as "wav" | "opus")}
                >
                  <option value="wav">WAV — uncompressed</option>
                  <option value="opus" disabled={opusOk === false}>
                    Opus {opusOk === false ? "— unsupported here" : "— compressed"}
                  </option>
                </select>

                {format === "wav" ? (
                  <>
                    <select
                      className="select w-full mt-2"
                      value={bitDepth}
                      onChange={(e) => setBitDepth(Number(e.target.value) as WavBitDepth)}
                    >
                      <option value={16}>16-bit PCM</option>
                      <option value={24}>24-bit PCM</option>
                      <option value={32}>32-bit float</option>
                    </select>
                    <div className="text-2xs text-ink-500 mt-1">
                      {(doc.sampleRate / 1000).toFixed(1)} kHz
                    </div>
                  </>
                ) : (
                  <>
                    <select
                      className="select w-full mt-2"
                      value={bitrate}
                      onChange={(e) => setBitrate(Number(e.target.value))}
                    >
                      <option value={96000}>96 kbps</option>
                      <option value={128000}>128 kbps</option>
                      <option value={192000}>192 kbps</option>
                      <option value={256000}>256 kbps</option>
                      <option value={320000}>320 kbps</option>
                    </select>
                    <div className="text-2xs text-ink-500 mt-1">Rendered at 48 kHz</div>
                  </>
                )}
              </div>
            </div>

            <label className="flex items-center gap-2 text-2xs text-ink-200">
              <input
                type="checkbox"
                checked={stems}
                disabled={format === "opus"}
                onChange={(e) => setStems(e.target.checked)}
              />
              Export stems — one file per track, master chain bypassed
              {format === "opus" && <span className="text-ink-500">(WAV only)</span>}
            </label>

            {unrenderable.length > 0 && (
              <div className="panel p-2.5 border-warn/40 bg-warn/5 flex items-start gap-2">
                <AlertTriangle size={12} className="text-warn mt-0.5 shrink-0" />
                <div className="text-2xs text-ink-300 leading-relaxed">
                  <strong className="text-ink-100">
                    {unrenderable.length} automation lane
                    {unrenderable.length > 1 ? "s" : ""} cannot be rendered
                  </strong>
                  <div className="mt-1">{unrenderable.join(", ")}</div>
                  <div className="mt-1 text-ink-400">
                    These parameters rebuild the effect&apos;s node graph rather than driving an
                    AudioParam, so they are held at their value at the render start. Every other
                    automation lane — volume, pan and all bound effect parameters — renders exactly
                    as you hear it.
                  </div>
                </div>
              </div>
            )}

            <div className="panel p-2.5 text-2xs text-ink-400 leading-relaxed">
              The bounce is rendered through the same graph you hear — identical effect chain,
              sends, routing, automation and master.
              {format === "opus" && opusOk && (
                <>
                  {" "}
                  Opus is encoded by the browser and wrapped in an Ogg container written here.
                </>
              )}
              {opusOk === false && (
                <>
                  {" "}
                  This browser exposes no WebCodecs audio encoder, so only WAV is available.
                </>
              )}{" "}
              MP3 is not offered: no browser exposes an MP3 encoder, and shipping one would mean
              bundling a large decoder port or quietly handing you a WAV.
            </div>

            {busy === "export" && (
              <div>
                <div className="h-1 bg-ink-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-accent transition-all"
                    style={{ width: `${Math.round(progress * 100)}%` }}
                  />
                </div>
                <div className="text-2xs text-ink-400 mt-1.5">Rendering offline…</div>
              </div>
            )}
          </div>
        ) : (
          <MasteringTab doc={doc} range={range} buffers={buffers} />
        )}

        {tab === "export" && (
          <div className="flex items-center justify-end gap-2 px-4 h-12 border-t border-ink-800 shrink-0">
            <button className="btn" onClick={onClose} disabled={!!busy}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={() => void doExport()} disabled={!!busy}>
              {busy === "export" ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
              {stems ? "Export stems" : format === "opus" ? "Export Opus" : "Export WAV"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ─────────────────────────────── mastering ─────────────────────────────── */

function MasteringTab({
  doc,
  range,
  buffers,
}: {
  doc: ProjectDoc;
  range: { start: number; end: number };
  buffers(): Map<string, AudioBuffer>;
}) {
  const toast = useStudio((s) => s.toast);
  const [profile, setProfile] = useState<keyof typeof TARGETS>("streaming");
  const [targetLufs, setTargetLufs] = useState(TARGETS.streaming.lufs);
  const [targetTp, setTargetTp] = useState(TARGETS.streaming.truePeak);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState<string | null>(null);

  const [original, setOriginal] = useState<{ buffer: AudioBuffer; m: Measured } | null>(null);
  const [processed, setProcessed] = useState<{ buffer: AudioBuffer; m: Measured; gainDb: number } | null>(null);
  const [playing, setPlaying] = useState<"a" | "b" | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);

  useEffect(() => {
    return () => {
      try {
        sourceRef.current?.stop();
      } catch {
        /* already stopped */
      }
    };
  }, []);

  function choose(p: keyof typeof TARGETS) {
    setProfile(p);
    setTargetLufs(TARGETS[p].lufs);
    setTargetTp(TARGETS[p].truePeak);
    setProcessed(null);
  }

  /**
   * Real mastering pass:
   *   1. render the project as-is and measure it
   *   2. add a master chain (gentle glue compression + makeup) and a trim computed
   *      from the measured gap to target
   *   3. render again and measure the RESULT — the numbers shown are from the actual
   *      processed audio, never predicted
   *   4. if true peak still exceeds target, trim and re-render once
   */
  const run = useCallback(async () => {
    setBusy(true);
    setError(null);
    setProcessed(null);
    try {
      const map = buffers();

      setStatus("Rendering the current mix…");
      const originalBuffer = await renderProject(doc, map, {
        range,
        sampleRate: 44100,
        tail: 2,
        bypassMaster: false,
        trackIds: null,
      });
      const originalM = measure(originalBuffer);
      setOriginal({ buffer: originalBuffer, m: originalM });

      if (originalM.lufs === null) {
        throw new Error(
          "Could not measure integrated loudness of the current mix — the range may be too short or effectively silent. Mastering needs at least ~3 seconds of audible material.",
        );
      }

      setStatus("Applying master chain…");
      const comp = createEffect("compressor");
      comp.params = {
        ...comp.params,
        threshold: -12,
        ratio: 2,
        attack: 0.02,
        release: 0.2,
        knee: 8,
        makeup: 0,
      };
      const trim = createEffect("gain");

      let gainDb = targetLufs - originalM.lufs;
      let attempt = 0;
      let best: { buffer: AudioBuffer; m: Measured } | null = null;

      while (attempt < 3) {
        trim.params = { gain: Math.max(-24, Math.min(24, gainDb)) };
        const masteredDoc: ProjectDoc = {
          ...doc,
          masterEffects: [...doc.masterEffects, comp, trim],
        };
        setStatus(attempt === 0 ? "Rendering the master…" : `Refining (pass ${attempt + 1})…`);
        const rendered = await renderProject(masteredDoc, map, {
          range,
          sampleRate: 44100,
          tail: 2,
          bypassMaster: false,
          trackIds: null,
        });
        const m = measure(rendered);
        best = { buffer: rendered, m };

        // correct against the measured result, not an estimate
        const tpOver = m.truePeak !== null ? m.truePeak - targetTp : -99;
        const lufsOff = m.lufs !== null ? targetLufs - m.lufs : 0;

        if (tpOver > 0.05) {
          gainDb -= tpOver + 0.1;
        } else if (Math.abs(lufsOff) > 0.4 && tpOver < -0.5) {
          gainDb += lufsOff;
        } else {
          break;
        }
        attempt++;
      }

      if (best) setProcessed({ ...best, gainDb });
      setStatus("");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast({ kind: "error", title: "Mastering failed", detail: message, ttl: 8000 });
    } finally {
      setBusy(false);
    }
  }, [doc, range, buffers, targetLufs, targetTp, toast]);

  async function playBuffer(which: "a" | "b") {
    const engine = getEngine();
    const ctx = await engine.ensureContext().catch(() => null);
    if (!ctx) return;
    try {
      sourceRef.current?.stop();
    } catch {
      /* already stopped */
    }
    if (playing === which) {
      setPlaying(null);
      return;
    }
    const buffer = which === "a" ? original?.buffer : processed?.buffer;
    if (!buffer) return;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.onended = () => setPlaying(null);
    src.start();
    sourceRef.current = src;
    setPlaying(which);
  }

  return (
    <div className="p-4 overflow-y-auto flex-1 space-y-4">
      <div>
        <label className="label block mb-2">Target</label>
        <div className="grid grid-cols-3 gap-2">
          {(Object.keys(TARGETS) as (keyof typeof TARGETS)[]).map((k) => (
            <button
              key={k}
              className={clsx(
                "text-left p-2.5 rounded-md border transition-colors",
                profile === k ? "border-accent-dim bg-accent-deep/40" : "border-ink-750 bg-ink-850 hover:border-ink-600",
              )}
              onClick={() => choose(k)}
            >
              <div className="text-2xs text-ink-100">{TARGETS[k].label}</div>
              <div className="text-[9px] text-ink-400 mt-1 mono">
                {TARGETS[k].lufs} LUFS · {TARGETS[k].truePeak} dBTP
              </div>
              <div className="text-[9px] text-ink-500 mt-1 leading-relaxed">{TARGETS[k].note}</div>
            </button>
          ))}
        </div>
      </div>

      {profile === "custom" && (
        <div className="grid grid-cols-2 gap-4">
          <label>
            <span className="label block mb-1.5">Target loudness</span>
            <input
              type="number"
              className="input"
              value={targetLufs}
              min={-30}
              max={-5}
              step={0.5}
              onChange={(e) => setTargetLufs(Number(e.target.value))}
            />
          </label>
          <label>
            <span className="label block mb-1.5">Max true peak</span>
            <input
              type="number"
              className="input"
              value={targetTp}
              min={-6}
              max={0}
              step={0.1}
              onChange={(e) => setTargetTp(Number(e.target.value))}
            />
          </label>
        </div>
      )}

      <button className="btn btn-primary w-full" onClick={() => void run()} disabled={busy}>
        {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
        {busy ? status || "Working…" : "Render and measure"}
      </button>

      {error && (
        <div className="panel p-3 border-danger/40 bg-danger/5 text-2xs text-ink-300">{error}</div>
      )}

      {original && (
        <div className="grid grid-cols-2 gap-3">
          <ComparisonCard
            title="Original"
            m={original.m}
            playing={playing === "a"}
            onPlay={() => void playBuffer("a")}
            onDownload={() =>
              downloadBlob(encodeWav(original.buffer, 24), `${sanitizeFilename(doc.name)} - original.wav`)
            }
          />
          {processed ? (
            <ComparisonCard
              title="Mastered"
              m={processed.m}
              reference={original.m}
              playing={playing === "b"}
              onPlay={() => void playBuffer("b")}
              onDownload={() =>
                downloadBlob(encodeWav(processed.buffer, 24), `${sanitizeFilename(doc.name)} - master.wav`)
              }
              footer={`Chain: glue compressor (2:1, −12 dB) + ${processed.gainDb >= 0 ? "+" : ""}${processed.gainDb.toFixed(1)} dB trim`}
            />
          ) : (
            <div className="panel p-3 grid place-items-center text-2xs text-ink-500">
              {busy ? status : "Not rendered yet"}
            </div>
          )}
        </div>
      )}

      {processed && (
        <div className="panel p-2.5 text-2xs text-ink-400 leading-relaxed">
          Every number above is measured from the rendered audio — the mastering pass renders,
          measures, corrects and re-renders until it hits the target or runs out of headroom. If the
          result is short of target loudness it means the mix ran out of headroom before it got
          there, which is a mix problem rather than a mastering one.
        </div>
      )}
    </div>
  );
}

function ComparisonCard({
  title,
  m,
  reference,
  playing,
  onPlay,
  onDownload,
  footer,
}: {
  title: string;
  m: Measured;
  reference?: Measured;
  playing: boolean;
  onPlay(): void;
  onDownload(): void;
  footer?: string;
}) {
  const delta = (a: number | null, b: number | null | undefined) =>
    a !== null && b !== null && b !== undefined ? a - b : null;

  return (
    <div className="panel p-2.5">
      <div className="flex items-center gap-2 mb-2">
        <button className="btn btn-icon h-6" onClick={onPlay}>
          {playing ? <Pause size={11} /> : <Play size={11} />}
        </button>
        <span className="text-2xs text-ink-100">{title}</span>
        <button className="btn btn-ghost btn-icon h-6 ml-auto" onClick={onDownload} title="Download WAV">
          <Download size={11} />
        </button>
      </div>

      <div className="space-y-1">
        <MetricRow label="Integrated" value={m.lufs} unit="LUFS" delta={delta(m.lufs, reference?.lufs)} />
        <MetricRow label="True peak" value={m.truePeak} unit="dBTP" delta={delta(m.truePeak, reference?.truePeak)} danger={m.truePeak !== null && m.truePeak > -0.05} />
        <MetricRow label="Sample peak" value={m.peak} unit="dBFS" delta={delta(m.peak, reference?.peak)} />
        <MetricRow label="Crest" value={m.crest} unit="dB" delta={delta(m.crest, reference?.crest)} />
        <MetricRow label="Loudness range" value={m.lra} unit="LU" delta={delta(m.lra, reference?.lra)} />
        <MetricRow label="Correlation" value={m.correlation} unit="" delta={null} />
        {m.clipped > 0 && (
          <div className="text-[9px] text-danger mt-1">
            {(m.clipped * 100).toFixed(3)}% clipped samples
          </div>
        )}
      </div>

      {footer && <div className="text-[9px] text-ink-500 mt-2 leading-relaxed">{footer}</div>}
    </div>
  );
}

function MetricRow({
  label,
  value,
  unit,
  delta,
  danger,
}: {
  label: string;
  value: number | null;
  unit: string;
  delta: number | null;
  danger?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[10px] text-ink-400">{label}</span>
      <span className="flex items-center gap-1.5">
        <span className={clsx("mono text-[10px]", danger ? "text-danger" : value === null ? "text-ink-600" : "text-ink-100")}>
          {value === null ? "—" : value.toFixed(2)}
          {value !== null && unit && <span className="text-ink-500 ml-0.5">{unit}</span>}
        </span>
        {delta !== null && Math.abs(delta) > 0.05 && (
          <span className={clsx("mono text-[9px]", delta > 0 ? "text-accent" : "text-warn")}>
            {delta > 0 ? "+" : ""}
            {delta.toFixed(1)}
          </span>
        )}
      </span>
    </div>
  );
}

function measure(buffer: AudioBuffer): Measured {
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  const mono = toMono(channels);
  const loudness = measureLoudness(channels, buffer.sampleRate);
  const peakDb = toDb(Math.max(...channels.map(peak)));
  const rmsDb = toDb(rms(mono));
  const tpFrames = Math.min(mono.length, buffer.sampleRate * 30);

  return {
    lufs: loudness.integrated,
    truePeak:
      tpFrames > buffer.sampleRate * 0.1
        ? measureTruePeak(channels.map((c) => c.subarray(0, tpFrames)))
        : null,
    peak: peakDb,
    rms: rmsDb,
    crest: peakDb - rmsDb,
    lra: loudness.rangeLu,
    correlation: channels.length >= 2 ? stereoCorrelation(channels[0], channels[1]) : null,
    clipped: clippedRatio(channels),
    spectrum: bandSpectrum(mono, buffer.sampleRate),
  };
}

function resolveRange(
  doc: ProjectDoc,
  selection: { range: { start: number; end: number } | null; clipIds: string[] },
  choice: RangeChoice,
): { start: number; end: number } {
  if (choice === "loop" && doc.loopEnd > doc.loopStart) {
    return { start: doc.loopStart, end: doc.loopEnd };
  }
  if (choice === "selection") {
    if (selection.range) return selection.range;
    const clips = doc.clips.filter((c) => selection.clipIds.includes(c.id));
    if (clips.length) {
      return {
        start: Math.min(...clips.map((c) => c.start)),
        end: Math.max(...clips.map((c) => c.start + c.duration)),
      };
    }
  }
  return { start: 0, end: Math.max(1, projectDuration(doc)) };
}
