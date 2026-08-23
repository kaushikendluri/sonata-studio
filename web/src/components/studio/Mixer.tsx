"use client";

import { useState } from "react";
import { Plus, Power, X } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { ChannelMeter } from "./Meter";
import { EFFECT_DEFS, EFFECT_ORDER } from "@/lib/audio/effects";
import type { EffectType, Track } from "@/lib/types";

const dbToGain = (db: number) => Math.pow(10, db / 20);
const gainToDb = (g: number) => (g > 0 ? 20 * Math.log10(g) : -60);
const FADER_MIN = -48;
const FADER_MAX = 6;

export function Mixer() {
  const doc = useStudio((s) => s.doc)!;
  const tracks = [...doc.tracks].sort((a, b) => a.order - b.order);

  return (
    <div className="h-full overflow-x-auto overflow-y-hidden">
      <div className="h-full flex">
        {tracks.map((t) => (
          <ChannelStrip key={t.id} track={t} />
        ))}
        <MasterStrip />
        {tracks.length === 0 && (
          <div className="grid place-items-center w-full text-2xs text-ink-500">
            No tracks yet. Add one from the track list.
          </div>
        )}
      </div>
    </div>
  );
}

function ChannelStrip({ track }: { track: Track }) {
  const selection = useStudio((s) => s.selection);
  const select = useStudio((s) => s.select);
  const updateTrack = useStudio((s) => s.updateTrack);
  const commitLive = useStudio((s) => s.commitLive);
  const soloTrack = useStudio((s) => s.soloTrack);
  const doc = useStudio((s) => s.doc)!;
  const mutate = useStudio((s) => s.mutate);

  const selected = selection.trackIds.includes(track.id);
  const db = gainToDb(track.volume);
  const buses = doc.tracks.filter((t) => t.kind === "bus" && t.id !== track.id);

  return (
    <div
      className={clsx(
        "w-[92px] shrink-0 border-r border-ink-800 flex flex-col p-1.5 gap-1.5",
        selected ? "bg-ink-850" : "bg-ink-900",
      )}
      onMouseDown={() => select({ trackIds: [track.id] })}
    >
      <div className="flex items-center gap-1">
        <div className="w-1.5 h-3 rounded-sm shrink-0" style={{ background: track.color }} />
        <div className="text-2xs text-ink-100 truncate flex-1" title={track.name}>
          {track.name}
        </div>
      </div>

      <InsertsList trackId={track.id} effects={track.effects} />

      {/* sends */}
      {buses.length > 0 && (
        <div className="flex flex-col gap-0.5">
          {track.sends.map((send) => {
            const target = doc.tracks.find((t) => t.id === send.targetTrackId);
            return (
              <div key={send.id} className="flex items-center gap-1">
                <span className="text-[9px] text-ink-400 truncate flex-1" title={target?.name}>
                  {target?.name ?? "?"}
                </span>
                <input
                  type="range"
                  className="slider w-8"
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={send.amount}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    useStudio.getState().mutateLive("Adjust send", (d) => {
                      const t = d.tracks.find((x) => x.id === track.id);
                      const s = t?.sends.find((x) => x.id === send.id);
                      if (s) s.amount = v;
                    });
                  }}
                  onMouseUp={commitLive}
                />
                <button
                  className="text-ink-600 hover:text-danger"
                  onClick={() =>
                    mutate("Remove send", (d) => {
                      const t = d.tracks.find((x) => x.id === track.id);
                      if (t) t.sends = t.sends.filter((s) => s.id !== send.id);
                    })
                  }
                >
                  <X size={9} />
                </button>
              </div>
            );
          })}
          <select
            className="select h-5 text-[9px] px-1"
            value=""
            onChange={(e) => {
              if (!e.target.value) return;
              const targetId = e.target.value;
              mutate("Add send", (d) => {
                const t = d.tracks.find((x) => x.id === track.id);
                if (t && !t.sends.some((s) => s.targetTrackId === targetId)) {
                  t.sends.push({
                    id: `snd_${Math.random().toString(36).slice(2, 8)}`,
                    targetTrackId: targetId,
                    amount: 0.2,
                    preFader: false,
                  });
                }
              });
            }}
          >
            <option value="">+ send…</option>
            {buses
              .filter((b) => !track.sends.some((s) => s.targetTrackId === b.id))
              .map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
          </select>
        </div>
      )}

      {/* pan */}
      <div className="flex items-center gap-1">
        <span className="label text-[9px]">Pan</span>
        <input
          type="range"
          className="slider flex-1"
          min={-1}
          max={1}
          step={0.01}
          value={track.pan}
          onChange={(e) => updateTrack(track.id, { pan: Number(e.target.value) }, true)}
          onMouseUp={commitLive}
          onDoubleClick={() => updateTrack(track.id, { pan: 0 })}
        />
        <span className="mono text-[9px] text-ink-400 w-6 text-right">
          {track.pan === 0 ? "C" : `${track.pan > 0 ? "R" : "L"}${Math.round(Math.abs(track.pan) * 100)}`}
        </span>
      </div>

      {/* fader + meter */}
      <div className="flex-1 flex items-stretch gap-1.5 min-h-0 justify-center py-1">
        <input
          type="range"
          className="slider fader-vertical"
          min={FADER_MIN}
          max={FADER_MAX}
          step={0.1}
          value={Math.max(FADER_MIN, db)}
          onChange={(e) => updateTrack(track.id, { volume: dbToGain(Number(e.target.value)) }, true)}
          onMouseUp={commitLive}
          onDoubleClick={() => updateTrack(track.id, { volume: 1 })}
          title="Double-click for unity gain"
        />
        <ChannelMeter trackId={track.id} orientation="vertical" width={7} height={0} className="h-full" />
      </div>

      <div className="mono text-[10px] text-center text-ink-300">
        {db <= FADER_MIN ? "−∞" : `${db > 0 ? "+" : ""}${db.toFixed(1)}`}
      </div>

      <div className="flex gap-1">
        <button
          className={clsx(
            "flex-1 h-5 rounded text-[9px] font-semibold border transition-colors",
            track.muted ? "bg-warn/20 border-warn/50 text-warn" : "bg-ink-850 border-ink-700 text-ink-400",
          )}
          onClick={() => updateTrack(track.id, { muted: !track.muted })}
        >
          M
        </button>
        <button
          className={clsx(
            "flex-1 h-5 rounded text-[9px] font-semibold border transition-colors",
            track.soloed ? "bg-accent-deep border-accent-dim text-accent" : "bg-ink-850 border-ink-700 text-ink-400",
          )}
          onClick={(e) => soloTrack(track.id, !e.shiftKey)}
        >
          S
        </button>
      </div>

      <select
        className="select h-5 text-[9px] px-1"
        value={track.outputId ?? "master"}
        onChange={(e) => updateTrack(track.id, { outputId: e.target.value })}
        title="Output routing"
      >
        <option value="master">→ Master</option>
        {doc.tracks
          .filter((t) => t.kind === "bus" && t.id !== track.id)
          .map((b) => (
            <option key={b.id} value={b.id}>
              → {b.name}
            </option>
          ))}
      </select>
    </div>
  );
}

function MasterStrip() {
  const doc = useStudio((s) => s.doc)!;
  const mutate = useStudio((s) => s.mutate);
  const mutateLive = useStudio((s) => s.mutateLive);
  const commitLive = useStudio((s) => s.commitLive);
  const select = useStudio((s) => s.select);
  const db = gainToDb(doc.masterVolume);

  return (
    <div
      className="w-[104px] shrink-0 border-l-2 border-accent-dim/40 bg-ink-850 flex flex-col p-1.5 gap-1.5"
      onMouseDown={() => select({ trackIds: ["master"] })}
    >
      <div className="text-2xs font-semibold text-accent">Master</div>

      <InsertsList trackId="master" effects={doc.masterEffects} />

      <div className="flex-1 flex items-stretch gap-1.5 min-h-0 justify-center py-1">
        <input
          type="range"
          className="slider fader-vertical"
          min={FADER_MIN}
          max={FADER_MAX}
          step={0.1}
          value={Math.max(FADER_MIN, db)}
          onChange={(e) =>
            mutateLive("Master volume", (d) => {
              d.masterVolume = dbToGain(Number(e.target.value));
            })
          }
          onMouseUp={commitLive}
          onDoubleClick={() =>
            mutate("Master volume", (d) => {
              d.masterVolume = 1;
            })
          }
        />
        <ChannelMeter trackId="master" orientation="vertical" width={9} height={0} className="h-full" />
      </div>

      <div className="mono text-[10px] text-center text-ink-300">
        {db <= FADER_MIN ? "−∞" : `${db > 0 ? "+" : ""}${db.toFixed(1)}`}
      </div>
    </div>
  );
}

function InsertsList({
  trackId,
  effects,
}: {
  trackId: string | "master";
  effects: { id: string; type: EffectType; enabled: boolean }[];
}) {
  const addEffect = useStudio((s) => s.addEffect);
  const toggleEffect = useStudio((s) => s.toggleEffect);
  const removeEffect = useStudio((s) => s.removeEffect);
  const select = useStudio((s) => s.select);
  const setRightPanel = useStudio((s) => s.setRightPanel);
  const focused = useStudio((s) => s.selection.focusedEffectId);
  const [adding, setAdding] = useState(false);

  return (
    <div className="flex flex-col gap-0.5">
      {effects.map((fx) => (
        <div
          key={fx.id}
          className={clsx(
            "group flex items-center gap-1 h-5 px-1 rounded border text-[9px] cursor-pointer",
            focused === fx.id
              ? "border-accent-dim bg-accent-deep/40 text-accent"
              : fx.enabled
                ? "border-ink-700 bg-ink-850 text-ink-200"
                : "border-ink-800 bg-ink-900 text-ink-500 line-through",
          )}
          onClick={() => {
            select({ focusedEffectId: fx.id, trackIds: [trackId] });
            setRightPanel("inspector");
          }}
        >
          <button
            className="shrink-0 hover:text-accent"
            onClick={(e) => {
              e.stopPropagation();
              toggleEffect(trackId, fx.id);
            }}
            title={fx.enabled ? "Bypass" : "Enable"}
          >
            <Power size={8} />
          </button>
          <span className="truncate flex-1">{EFFECT_DEFS[fx.type].label}</span>
          <button
            className="shrink-0 opacity-0 group-hover:opacity-100 hover:text-danger"
            onClick={(e) => {
              e.stopPropagation();
              removeEffect(trackId, fx.id);
            }}
          >
            <X size={8} />
          </button>
        </div>
      ))}

      {adding ? (
        <select
          autoFocus
          className="select h-5 text-[9px] px-1"
          value=""
          onBlur={() => setAdding(false)}
          onChange={(e) => {
            if (e.target.value) addEffect(trackId, e.target.value as EffectType);
            setAdding(false);
          }}
        >
          <option value="">choose…</option>
          {EFFECT_ORDER.map((type) => (
            <option key={type} value={type}>
              {EFFECT_DEFS[type].label}
            </option>
          ))}
        </select>
      ) : (
        <button
          className="h-5 rounded border border-dashed border-ink-700 text-[9px] text-ink-500 hover:text-accent hover:border-accent-dim flex items-center justify-center gap-1"
          onClick={() => setAdding(true)}
        >
          <Plus size={8} />
          Insert
        </button>
      )}
    </div>
  );
}
