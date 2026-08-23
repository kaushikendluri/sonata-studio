"use client";

import { useEffect, useRef } from "react";
import { getEngine } from "@/lib/audio/engine";

/**
 * Meters read the engine's AnalyserNodes directly on an animation frame and paint to a
 * canvas. They deliberately never touch React state — a meter updating at 60 Hz through
 * the store would re-render the mixer continuously.
 */

const FLOOR = -60;

function dbToFraction(db: number) {
  return Math.max(0, Math.min(1, (db - FLOOR) / (0 - FLOOR)));
}

interface MeterProps {
  trackId: string;
  orientation?: "vertical" | "horizontal";
  width?: number;
  height?: number;
  className?: string;
}

export function ChannelMeter({
  trackId,
  orientation = "vertical",
  width = 6,
  height = 120,
  className,
}: MeterProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const peakHold = useRef({ value: -100, at: 0 });

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let raf = 0;

    const draw = () => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const engine = getEngine();
      const reading = engine.meter(trackId);

      // peak hold decays after 900 ms, like a hardware meter
      const now = performance.now();
      if (reading.peak > peakHold.current.value || now - peakHold.current.at > 900) {
        peakHold.current = { value: reading.peak, at: now };
      }

      ctx.fillStyle = "#11141b";
      ctx.fillRect(0, 0, w, h);

      const rmsFrac = dbToFraction(reading.rms);
      const peakFrac = dbToFraction(reading.peak);

      const grad =
        orientation === "vertical"
          ? ctx.createLinearGradient(0, h, 0, 0)
          : ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, "#3fae8c");
      grad.addColorStop(0.72, "#6ee7c4");
      grad.addColorStop(0.9, "#f5b544");
      grad.addColorStop(1, "#ff6b6b");
      ctx.fillStyle = grad;

      if (orientation === "vertical") {
        ctx.fillRect(0, h * (1 - rmsFrac), w, h * rmsFrac);
        // instantaneous peak line
        ctx.fillStyle = reading.peak > -0.3 ? "#ff6b6b" : "#dde3ec";
        const y = h * (1 - dbToFraction(peakHold.current.value));
        ctx.fillRect(0, Math.max(0, y - 1), w, 1.5);
        void peakFrac;
      } else {
        ctx.fillRect(0, 0, w * rmsFrac, h);
        ctx.fillStyle = reading.peak > -0.3 ? "#ff6b6b" : "#dde3ec";
        const x = w * dbToFraction(peakHold.current.value);
        ctx.fillRect(Math.min(w - 1.5, x), 0, 1.5, h);
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [trackId, orientation]);

  return (
    <canvas
      ref={ref}
      className={className}
      style={{
        width: orientation === "vertical" ? width : "100%",
        height: orientation === "vertical" ? height : height,
      }}
    />
  );
}

/** Compact stereo master meter with a numeric peak readout, for the transport bar. */
export function MasterMeter() {
  const ref = useRef<HTMLCanvasElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const held = useRef({ value: -100, at: 0 });

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let raf = 0;
    let lastLabel = 0;

    const draw = (t: number) => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#0c0e13";
      ctx.fillRect(0, 0, w, h);

      const r = getEngine().masterMeter();
      if (r.peak > held.current.value || t - held.current.at > 1500) {
        held.current = { value: r.peak, at: t };
      }

      const grad = ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, "#3fae8c");
      grad.addColorStop(0.75, "#6ee7c4");
      grad.addColorStop(0.92, "#f5b544");
      grad.addColorStop(1, "#ff6b6b");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w * dbToFraction(r.rms), h);

      ctx.fillStyle = r.peak > -0.3 ? "#ff6b6b" : "#b6bfcc";
      ctx.fillRect(Math.min(w - 1.5, w * dbToFraction(held.current.value)), 0, 1.5, h);

      // 0 dB and -6 dB tick marks
      ctx.fillStyle = "#2f3746";
      for (const db of [-6, -12, -24]) {
        ctx.fillRect(w * dbToFraction(db), 0, 1, h);
      }

      if (t - lastLabel > 120 && labelRef.current) {
        lastLabel = t;
        labelRef.current.textContent =
          held.current.value <= -99 ? "—" : `${held.current.value.toFixed(1)}`;
        labelRef.current.className =
          held.current.value > -0.3
            ? "mono text-2xs text-danger w-9 text-right"
            : "mono text-2xs text-ink-400 w-9 text-right";
      }

      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div className="flex items-center gap-1.5" title="Master output — peak hold in dBFS">
      <canvas ref={ref} style={{ width: 72, height: 8 }} className="rounded-sm" />
      <span ref={labelRef} className="mono text-2xs text-ink-400 w-9 text-right">
        —
      </span>
    </div>
  );
}
