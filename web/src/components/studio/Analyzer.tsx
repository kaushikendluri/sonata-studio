"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Gauge, Loader2 } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import { gatherMeasurements, type GatheredMeasurements } from "@/lib/ai/orchestrator";
import { formatTime } from "@/lib/project";
import type { RangeMeasurement } from "@/lib/ai/context";

type Tab = "live" | "measured";

export function Analyzer() {
  const [tab, setTab] = useState<Tab>("live");

  return (
    <div className="h-full flex flex-col">
      <div className="h-7 shrink-0 border-b border-ink-800 flex items-center px-2 gap-1">
        <button
          className={clsx("btn btn-ghost h-5", tab === "live" && "btn-active")}
          onClick={() => setTab("live")}
        >
          <Activity size={11} />
          Live Spectrum
        </button>
        <button
          className={clsx("btn btn-ghost h-5", tab === "measured" && "btn-active")}
          onClick={() => setTab("measured")}
        >
          <Gauge size={11} />
          Measurements
        </button>
        <span className="ml-auto text-[9px] text-ink-500">
          {tab === "live"
            ? "Real-time FFT of the master output"
            : "Offline render of the focused range, measured to BS.1770-4"}
        </span>
      </div>
      <div className="flex-1 overflow-hidden min-h-0">
        {tab === "live" ? <LiveSpectrum /> : <MeasuredPanel />}
      </div>
    </div>
  );
}

/* ─────────────────────────────── live FFT ──────────────────────────────── */

function LiveSpectrum() {
  const ref = useRef<HTMLCanvasElement>(null);
  const playing = useStudio((s) => s.playing);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let raf = 0;
    let data: Float32Array<ArrayBuffer> | null = null;
    const peakHold: number[] = [];

    const draw = () => {
      const engine = getEngine();
      const bins = engine.analyserBinCount;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = Math.max(1, w * dpr);
        canvas.height = Math.max(1, h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#0c0e13";
      ctx.fillRect(0, 0, w, h);

      if (bins === 0) {
        ctx.fillStyle = "#414b5e";
        ctx.font = "11px ui-sans-serif, system-ui";
        ctx.textAlign = "center";
        ctx.fillText("Press play — the audio engine starts on your first playback.", w / 2, h / 2);
        ctx.textAlign = "left";
        raf = requestAnimationFrame(draw);
        return;
      }

      if (!data || data.length < bins) data = new Float32Array(bins);
      if (!engine.masterSpectrum(data)) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const nyquist = engine.sampleRate / 2;
      const minHz = 20;
      const logMin = Math.log10(minHz);
      const logMax = Math.log10(nyquist);
      const dbMin = -100;
      const dbMax = 0;

      // ── grid ──
      ctx.strokeStyle = "#161a23";
      ctx.fillStyle = "#414b5e";
      ctx.font = "9px ui-monospace, monospace";
      ctx.lineWidth = 1;
      for (const hz of [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
        if (hz > nyquist) continue;
        const x = ((Math.log10(hz) - logMin) / (logMax - logMin)) * w;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, 0);
        ctx.lineTo(Math.round(x) + 0.5, h - 12);
        ctx.stroke();
        ctx.fillText(hz >= 1000 ? `${hz / 1000}k` : String(hz), x + 3, h - 3);
      }
      for (const db of [-20, -40, -60, -80]) {
        const y = ((db - dbMax) / (dbMin - dbMax)) * (h - 12);
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(w, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.fillText(`${db}`, 2, y - 2);
      }

      // ── spectrum curve ──
      ctx.beginPath();
      let started = false;
      for (let x = 0; x < w; x++) {
        const hz = Math.pow(10, logMin + (x / w) * (logMax - logMin));
        const bin = Math.min(bins - 1, Math.round((hz / nyquist) * bins));
        const db = data[bin];
        const y = ((Math.max(dbMin, db) - dbMax) / (dbMin - dbMax)) * (h - 12);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else ctx.lineTo(x, y);

        peakHold[x] = peakHold[x] === undefined ? y : Math.min(peakHold[x], y);
        peakHold[x] += 0.35; // slow fall
      }
      ctx.lineTo(w, h - 12);
      ctx.lineTo(0, h - 12);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, "rgba(110,231,196,0.45)");
      grad.addColorStop(1, "rgba(110,231,196,0.02)");
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = "#6ee7c4";
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // ── peak hold ──
      ctx.strokeStyle = "rgba(221,227,236,0.4)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x < w; x++) {
        if (x === 0) ctx.moveTo(x, peakHold[x]);
        else ctx.lineTo(x, peakHold[x]);
      }
      ctx.stroke();

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div className="h-full relative">
      <canvas ref={ref} className="absolute inset-0 w-full h-full" />
      {!playing && (
        <div className="absolute top-2 right-3 text-[9px] text-ink-500">stopped — showing decay</div>
      )}
    </div>
  );
}

/* ────────────────────────── measured (offline) ─────────────────────────── */

function MeasuredPanel() {
  const doc = useStudio((s) => s.doc)!;
  const selection = useStudio((s) => s.selection);
  const [result, setResult] = useState<GatheredMeasurements | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const measure = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await gatherMeasurements({ perTrack: true });
      setResult(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  return (
    <div className="h-full flex flex-col">
      <div className="h-8 shrink-0 border-b border-ink-800 flex items-center px-2 gap-2">
        <button className="btn btn-primary h-6" onClick={() => void measure()} disabled={busy}>
          {busy ? <Loader2 size={11} className="animate-spin" /> : <Gauge size={11} />}
          {busy ? "Rendering…" : "Measure"}
        </button>
        <span className="text-2xs text-ink-400">
          {selection.range
            ? `range ${formatTime(selection.range.start, false)}–${formatTime(selection.range.end, false)}`
            : selection.clipIds.length
              ? `${selection.clipIds.length} selected clip(s)`
              : "whole project"}
        </span>
        {result && (
          <span className="ml-auto text-[9px] text-ink-500 mono">
            rendered in {result.elapsedMs.toFixed(0)} ms
          </span>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3">
        {error && (
          <div className="panel p-3 border-danger/40 bg-danger/5 mb-3">
            <div className="text-2xs text-danger font-medium mb-1">Measurement failed</div>
            <div className="text-2xs text-ink-300">{error}</div>
          </div>
        )}

        {!result && !busy && !error && (
          <div className="h-full grid place-items-center">
            <div className="text-center max-w-sm">
              <div className="text-xs text-ink-200 mb-1.5">Nothing measured yet</div>
              <p className="text-2xs text-ink-400 leading-relaxed">
                Measuring renders the selected range offline through the exact mix graph you hear,
                then analyses the result: gated loudness (LUFS), 4× oversampled true peak, band
                energies, crest factor and stereo correlation.
                <br />
                <br />
                Nothing is estimated — if a value cannot be computed from the signal, it is shown as
                unavailable rather than guessed.
              </p>
            </div>
          </div>
        )}

        {result?.focus && (
          <>
            <MeasurementGrid m={result.focus} label="Full mix" />

            {result.perTrack.length > 0 && (
              <>
                <div className="label mt-4 mb-2">Per track</div>
                <div className="space-y-2">
                  {result.perTrack.map((t) => (
                    <div key={t.trackId} className="panel p-2">
                      <div className="flex items-center gap-2 mb-1.5">
                        <span
                          className="w-1.5 h-3 rounded-sm"
                          style={{ background: doc.tracks.find((x) => x.id === t.trackId)?.color }}
                        />
                        <span className="text-2xs text-ink-100">{t.trackName}</span>
                        {t.measurement.silent && (
                          <span className="chip text-ink-500">silent in this range</span>
                        )}
                      </div>
                      {!t.measurement.silent && <MiniStats m={t.measurement} />}
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function MeasurementGrid({ m, label }: { m: RangeMeasurement; label: string }) {
  if (m.silent) {
    return (
      <div className="panel p-4 text-center">
        <div className="text-xs text-ink-200 mb-1">{label} rendered silent</div>
        <div className="text-2xs text-ink-400">
          Nothing audible in {formatTime(m.start, false)}–{formatTime(m.end, false)}. Check mutes,
          solos and whether clips exist in this range.
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="grid grid-cols-4 gap-2 mb-3">
        <Stat label="Integrated" value={m.lufs} unit="LUFS" decimals={1} good={[-16, -8]} />
        <Stat label="Short-term max" value={m.shortTermMaxLufs} unit="LUFS" decimals={1} />
        <Stat label="True peak" value={m.truePeakDb} unit="dBTP" decimals={2} danger={-0.1} />
        <Stat label="Sample peak" value={m.peakDb} unit="dBFS" decimals={2} danger={-0.05} />
        <Stat label="RMS" value={m.rmsDb} unit="dBFS" decimals={1} />
        <Stat label="Crest factor" value={m.crestDb} unit="dB" decimals={1} good={[6, 20]} />
        <Stat label="Loudness range" value={m.loudnessRangeLu} unit="LU" decimals={1} />
        <Stat label="Correlation" value={m.stereoCorrelation} unit="" decimals={2} good={[0.1, 1]} />
      </div>

      {m.clippedRatio > 0 && (
        <div className="panel p-2 border-danger/40 bg-danger/5 mb-3 text-2xs text-danger">
          {(m.clippedRatio * 100).toFixed(3)}% of samples are at or beyond full scale.
        </div>
      )}

      <div className="label mb-1.5">Band energy</div>
      <SpectrumBars spectrum={m.spectrum} />

      <div className="label mt-3 mb-1.5">Energy over time</div>
      <EnergyCurve curve={m.energyCurve} hz={m.energyCurveHz} start={m.start} />

      {m.caveats.length > 0 && (
        <div className="mt-3 text-[9px] text-ink-500 leading-relaxed">
          {m.caveats.map((c, i) => (
            <div key={i}>· {c}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function MiniStats({ m }: { m: RangeMeasurement }) {
  return (
    <div className="grid grid-cols-4 gap-2">
      <Stat label="LUFS" value={m.lufs} unit="" decimals={1} small />
      <Stat label="Peak" value={m.peakDb} unit="dB" decimals={1} small />
      <Stat label="RMS" value={m.rmsDb} unit="dB" decimals={1} small />
      <Stat label="Crest" value={m.crestDb} unit="dB" decimals={1} small />
    </div>
  );
}

function Stat({
  label,
  value,
  unit,
  decimals,
  good,
  danger,
  small,
}: {
  label: string;
  value: number | null;
  unit: string;
  decimals: number;
  good?: [number, number];
  danger?: number;
  small?: boolean;
}) {
  const unavailable = value === null || !Number.isFinite(value);
  const isDanger = !unavailable && danger !== undefined && value! > danger;
  const isGood = !unavailable && good && value! >= good[0] && value! <= good[1];

  return (
    <div className={clsx("panel px-2 py-1.5", small && "!p-1.5")}>
      <div className="text-[9px] uppercase tracking-wide text-ink-500 truncate">{label}</div>
      <div
        className={clsx(
          "mono mt-0.5",
          small ? "text-2xs" : "text-sm",
          unavailable ? "text-ink-600" : isDanger ? "text-danger" : isGood ? "text-accent" : "text-ink-100",
        )}
        title={unavailable ? "Not measurable from this signal" : undefined}
      >
        {unavailable ? "—" : value!.toFixed(decimals)}
        {!unavailable && unit && <span className="text-[9px] text-ink-500 ml-0.5">{unit}</span>}
      </div>
    </div>
  );
}

function SpectrumBars({ spectrum }: { spectrum: { centerHz: number; db: number }[] }) {
  if (!spectrum.length) {
    return <div className="text-2xs text-ink-500">No spectrum data.</div>;
  }
  const max = Math.max(...spectrum.map((s) => s.db));
  const min = Math.min(max - 60, ...spectrum.map((s) => s.db));

  return (
    <div className="panel p-2">
      <div className="flex items-end gap-[1px] h-20">
        {spectrum.map((s) => {
          const frac = Math.max(0.01, (s.db - min) / Math.max(1, max - min));
          return (
            <div
              key={s.centerHz}
              className="flex-1 bg-accent/70 hover:bg-accent rounded-t-sm relative group"
              style={{ height: `${frac * 100}%` }}
              title={`${s.centerHz >= 1000 ? `${(s.centerHz / 1000).toFixed(1)} kHz` : `${s.centerHz} Hz`}: ${s.db.toFixed(1)} dB`}
            />
          );
        })}
      </div>
      <div className="flex justify-between text-[9px] text-ink-500 mt-1 mono">
        <span>31 Hz</span>
        <span>250 Hz</span>
        <span>1 kHz</span>
        <span>4 kHz</span>
        <span>16 kHz</span>
      </div>
    </div>
  );
}

function EnergyCurve({ curve, hz, start }: { curve: number[]; hz: number; start: number }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0c0e13";
    ctx.fillRect(0, 0, w, h);

    if (!curve.length) {
      ctx.fillStyle = "#414b5e";
      ctx.font = "10px ui-sans-serif, system-ui";
      ctx.fillText("no data", 6, h / 2);
      return;
    }

    const dbMin = -60;
    const dbMax = 0;
    ctx.beginPath();
    for (let x = 0; x < w; x++) {
      const i = Math.floor((x / w) * curve.length);
      const db = Math.max(dbMin, curve[i] ?? dbMin);
      const y = h - ((db - dbMin) / (dbMax - dbMin)) * h;
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, "rgba(124,184,255,0.45)");
    grad.addColorStop(1, "rgba(124,184,255,0.03)");
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = "#7cb8ff";
    ctx.lineWidth = 1;
    ctx.stroke();
  }, [curve]);

  const duration = curve.length / Math.max(1, hz);

  return (
    <div className="panel p-2">
      <canvas ref={ref} style={{ width: "100%", height: 60 }} />
      <div className="flex justify-between text-[9px] text-ink-500 mt-1 mono">
        <span>{formatTime(start, false)}</span>
        <span>{formatTime(start + duration, false)}</span>
      </div>
    </div>
  );
}
