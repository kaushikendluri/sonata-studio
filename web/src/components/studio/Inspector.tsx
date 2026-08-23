"use client";

import { useMemo } from "react";
import { ChevronDown, ChevronUp, Power, Trash2, Waves } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import {
  EFFECT_DEFS,
  formatParam,
  isAutomatable,
  normToParam,
  paramToNorm,
  type ParamDef,
} from "@/lib/audio/effects";
import { INSTRUMENT_DEFS } from "@/lib/audio/instruments";
import { effectTargetId } from "@/lib/audio/automation";
import * as ops from "@/lib/edit/operations";
import { formatTime, secondsPerBeat } from "@/lib/project";
import { keyName, type Effect, type InstrumentType, type Track } from "@/lib/types";

const gainToDb = (g: number) => (g > 0 ? 20 * Math.log10(g) : -60);

/**
 * Context-sensitive inspector (§37). What it shows is derived from the selection:
 * multiple tracks → group operations; a MIDI track → instrument; a clip → clip
 * properties; master selected → master chain; nothing → project properties.
 */
export function Inspector() {
  const doc = useStudio((s) => s.doc)!;
  const selection = useStudio((s) => s.selection);

  const tracks = useMemo(
    () => doc.tracks.filter((t) => selection.trackIds.includes(t.id)),
    [doc.tracks, selection.trackIds],
  );
  const clips = useMemo(
    () => doc.clips.filter((c) => selection.clipIds.includes(c.id)),
    [doc.clips, selection.clipIds],
  );
  const masterSelected = selection.trackIds.includes("master");

  return (
    <div className="h-full overflow-y-auto p-2.5 space-y-3">
      {masterSelected && <MasterSection />}

      {tracks.length > 1 && <GroupSection tracks={tracks} />}

      {tracks.length === 1 && <TrackSection track={tracks[0]} />}

      {clips.length === 1 && <ClipSection clipId={clips[0].id} />}
      {clips.length > 1 && (
        <Section title={`${clips.length} clips selected`}>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              className="btn h-6"
              onClick={() =>
                useStudio.getState().mutate("Duplicate clips", (d) => {
                  for (const c of clips) ops.duplicateClip(d, c.id);
                })
              }
            >
              Duplicate all
            </button>
            <button
              className="btn h-6 btn-danger"
              onClick={() => {
                useStudio.getState().mutate("Delete clips", (d) =>
                  ops.deleteClips(d, clips.map((c) => c.id)),
                );
                useStudio.getState().select({ clipIds: [] });
              }}
            >
              Delete all
            </button>
          </div>
        </Section>
      )}

      {!masterSelected && tracks.length === 0 && clips.length === 0 && <ProjectSection />}

      {selection.range && <RangeSection range={selection.range} />}
    </div>
  );
}

/* ─────────────────────────────── sections ──────────────────────────────── */

function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <div className="label">{title}</div>
        {right}
      </div>
      <div className="space-y-1.5">{children}</div>
    </div>
  );
}

function ProjectSection() {
  const doc = useStudio((s) => s.doc)!;
  const clipCount = doc.clips.length;

  return (
    <Section title="Project">
      <Row label="Name" value={doc.name} />
      <Row label="Tempo" value={`${doc.bpm} BPM`} />
      <Row label="Key" value={keyName(doc.keyTonic, doc.keyMode)} />
      <Row label="Time" value={`${doc.timeSignature.numerator}/${doc.timeSignature.denominator}`} />
      <Row label="Tracks" value={String(doc.tracks.length)} />
      <Row label="Clips" value={String(clipCount)} />
      <Row label="Media files" value={String(doc.files.length)} />
      <Row label="Sections" value={String(doc.sections.length)} />
      <p className="text-[10px] text-ink-500 leading-relaxed pt-1">
        Select a track, clip or time range to inspect it. The panel follows your selection.
      </p>
    </Section>
  );
}

function GroupSection({ tracks }: { tracks: Track[] }) {
  const updateTrack = useStudio((s) => s.updateTrack);
  const mutate = useStudio((s) => s.mutate);
  const allMuted = tracks.every((t) => t.muted);

  return (
    <Section title={`${tracks.length} tracks selected`}>
      <div className="grid grid-cols-2 gap-1.5">
        <button
          className="btn h-6"
          onClick={() => {
            for (const t of tracks) updateTrack(t.id, { muted: !allMuted });
          }}
        >
          {allMuted ? "Unmute all" : "Mute all"}
        </button>
        <button
          className="btn h-6"
          onClick={() =>
            mutate("Reset group levels", (d) => {
              for (const t of tracks) {
                const target = d.tracks.find((x) => x.id === t.id);
                if (target) {
                  target.volume = 1;
                  target.pan = 0;
                }
              }
            })
          }
        >
          Reset levels
        </button>
        <button
          className="btn h-6 col-span-2"
          onClick={() =>
            mutate("Trim group by -2 dB", (d) => {
              for (const t of tracks) {
                const target = d.tracks.find((x) => x.id === t.id);
                if (target) target.volume = Math.max(0, target.volume * Math.pow(10, -2 / 20));
              }
            })
          }
        >
          Trim all by −2 dB
        </button>
      </div>
      <div className="text-[10px] text-ink-500 leading-relaxed pt-1">
        {tracks.map((t) => t.name).join(", ")}
      </div>
    </Section>
  );
}

function TrackSection({ track }: { track: Track }) {
  const updateTrack = useStudio((s) => s.updateTrack);
  const commitLive = useStudio((s) => s.commitLive);
  const setInstrument = useStudio((s) => s.setInstrument);
  const setInstrumentParam = useStudio((s) => s.setInstrumentParam);
  const doc = useStudio((s) => s.doc)!;

  const clipCount = doc.clips.filter((c) => c.trackId === track.id).length;
  const noteCount = doc.clips
    .filter((c) => c.trackId === track.id && c.kind === "midi")
    .reduce((a, c) => a + (c.kind === "midi" ? c.notes.length : 0), 0);

  return (
    <>
      <Section
        title="Track"
        right={<span className="chip !text-[9px] capitalize">{track.kind}</span>}
      >
        <div className="flex items-center gap-2">
          <div className="w-2 h-6 rounded-sm" style={{ background: track.color }} />
          <input
            className="input"
            value={track.name}
            onChange={(e) => updateTrack(track.id, { name: e.target.value })}
          />
        </div>

        <label className="block">
          <div className="flex justify-between">
            <span className="text-[10px] text-ink-400">Role</span>
          </div>
          <select
            className="select w-full mt-0.5"
            value={track.role}
            onChange={(e) => updateTrack(track.id, { role: e.target.value as Track["role"] })}
          >
            {["generic", "vocal", "drums", "bass", "keys", "guitar", "synth", "fx"].map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <div className="text-[9px] text-ink-500 mt-1 leading-relaxed">
            Role tells the AI what this track is for — it decides which source yields when two
            tracks fight for the same frequency band.
          </div>
        </label>

        <SliderRow
          label="Volume"
          value={gainToDb(track.volume)}
          min={-48}
          max={6}
          step={0.1}
          format={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`}
          onChange={(v) => updateTrack(track.id, { volume: Math.pow(10, v / 20) }, true)}
          onCommit={commitLive}
          onReset={() => updateTrack(track.id, { volume: 1 })}
        />
        <SliderRow
          label="Pan"
          value={track.pan}
          min={-1}
          max={1}
          step={0.01}
          format={(v) => (v === 0 ? "Centre" : `${v > 0 ? "R" : "L"} ${Math.round(Math.abs(v) * 100)}`)}
          onChange={(v) => updateTrack(track.id, { pan: v }, true)}
          onCommit={commitLive}
          onReset={() => updateTrack(track.id, { pan: 0 })}
        />
        <SliderRow
          label="Height"
          value={track.height}
          min={48}
          max={220}
          step={1}
          format={(v) => `${v} px`}
          onChange={(v) => updateTrack(track.id, { height: v }, true)}
          onCommit={commitLive}
        />

        <Row label="Clips" value={String(clipCount)} />
        {track.kind === "midi" && <Row label="Notes" value={String(noteCount)} />}
      </Section>

      {track.kind === "midi" && track.instrument && (
        <Section title="Instrument">
          <select
            className="select w-full"
            value={track.instrument.type}
            onChange={(e) => setInstrument(track.id, e.target.value as InstrumentType)}
          >
            {Object.values(INSTRUMENT_DEFS).map((d) => (
              <option key={d.type} value={d.type}>
                {d.label}
              </option>
            ))}
          </select>
          {INSTRUMENT_DEFS[track.instrument.type].params.map((p) => (
            <SliderRow
              key={p.id}
              label={p.label}
              value={Number(track.instrument!.params[p.id] ?? p.default)}
              min={p.min}
              max={p.max}
              step={p.step}
              format={(v) => (p.format ? p.format(v) : v.toFixed(2))}
              onChange={(v) => setInstrumentParam(track.id, p.id, v, true)}
              onCommit={commitLive}
              onReset={() => setInstrumentParam(track.id, p.id, p.default)}
            />
          ))}
        </Section>
      )}

      <EffectChain trackId={track.id} effects={track.effects} />
    </>
  );
}

function MasterSection() {
  const doc = useStudio((s) => s.doc)!;
  const mutateLive = useStudio((s) => s.mutateLive);
  const commitLive = useStudio((s) => s.commitLive);

  return (
    <>
      <Section title="Master">
        <SliderRow
          label="Volume"
          value={gainToDb(doc.masterVolume)}
          min={-48}
          max={6}
          step={0.1}
          format={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`}
          onChange={(v) =>
            mutateLive("Master volume", (d) => {
              d.masterVolume = Math.pow(10, v / 20);
            })
          }
          onCommit={commitLive}
          onReset={() =>
            useStudio.getState().mutate("Master volume", (d) => {
              d.masterVolume = 1;
            })
          }
        />
      </Section>
      <EffectChain trackId="master" effects={doc.masterEffects} />
    </>
  );
}

function ClipSection({ clipId }: { clipId: string }) {
  const doc = useStudio((s) => s.doc)!;
  const clip = doc.clips.find((c) => c.id === clipId);
  const mutate = useStudio((s) => s.mutate);
  const mutateLive = useStudio((s) => s.mutateLive);
  const commitLive = useStudio((s) => s.commitLive);
  if (!clip) return null;

  const file = clip.kind === "audio" ? doc.files.find((f) => f.id === clip.fileId) : null;
  const analysis = file?.analysis;

  return (
    <Section
      title="Clip"
      right={<span className="chip !text-[9px]">{clip.kind}</span>}
    >
      <input
        className="input"
        value={clip.name}
        onChange={(e) =>
          mutate("Rename clip", (d) => {
            const c = d.clips.find((x) => x.id === clipId);
            if (c) c.name = e.target.value;
          }, false)
        }
      />

      <Row label="Start" value={formatTime(clip.start)} />
      <Row label="Length" value={formatTime(clip.duration)} />

      <SliderRow
        label="Gain"
        value={gainToDb(clip.gain)}
        min={-40}
        max={12}
        step={0.1}
        format={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`}
        onChange={(v) => mutateLive("Clip gain", (d) => ops.setClipGain(d, clipId, Math.pow(10, v / 20)))}
        onCommit={commitLive}
        onReset={() => mutate("Clip gain", (d) => ops.setClipGain(d, clipId, 1))}
      />
      <SliderRow
        label="Fade in"
        value={clip.fadeIn}
        min={0}
        max={Math.max(0.1, clip.duration)}
        step={0.01}
        format={(v) => `${v.toFixed(2)} s`}
        onChange={(v) => mutateLive("Fade in", (d) => ops.setClipFade(d, clipId, "in", v))}
        onCommit={commitLive}
      />
      <SliderRow
        label="Fade out"
        value={clip.fadeOut}
        min={0}
        max={Math.max(0.1, clip.duration)}
        step={0.01}
        format={(v) => `${v.toFixed(2)} s`}
        onChange={(v) => mutateLive("Fade out", (d) => ops.setClipFade(d, clipId, "out", v))}
        onCommit={commitLive}
      />

      {clip.kind === "audio" && (
        <SliderRow
          label="Speed"
          value={clip.playbackRate}
          min={0.25}
          max={4}
          step={0.01}
          format={(v) => `${v.toFixed(2)}×`}
          onChange={(v) =>
            mutateLive("Clip speed", (d) => {
              const c = d.clips.find((x) => x.id === clipId);
              if (c && c.kind === "audio") {
                const oldRate = c.playbackRate || 1;
                c.duration = c.duration * (oldRate / v);
                c.playbackRate = v;
              }
            })
          }
          onCommit={commitLive}
        />
      )}

      <label className="flex items-center gap-2 text-[10px] text-ink-300">
        <input
          type="checkbox"
          checked={clip.muted}
          onChange={() =>
            mutate("Toggle clip mute", (d) => {
              const c = d.clips.find((x) => x.id === clipId);
              if (c) c.muted = !c.muted;
            })
          }
        />
        Mute clip
      </label>

      {file && (
        <div className="pt-2 border-t border-ink-800 mt-2 space-y-1">
          <div className="label mb-1 flex items-center gap-1">
            <Waves size={9} /> Source file
          </div>
          <Row label="File" value={file.name} />
          <Row label="Format" value={`${file.channels}ch · ${(file.sampleRate / 1000).toFixed(1)} kHz`} />
          <Row label="Size" value={`${(file.byteLength / 1048576).toFixed(2)} MB`} />

          {analysis ? (
            <>
              <Row
                label="Loudness"
                value={analysis.lufsIntegrated !== null ? `${analysis.lufsIntegrated.toFixed(1)} LUFS` : "not measurable"}
              />
              <Row
                label="True peak"
                value={analysis.truePeakDb !== null ? `${analysis.truePeakDb.toFixed(2)} dBTP` : "not measured"}
              />
              <Row label="Crest" value={`${analysis.crestFactorDb.toFixed(1)} dB`} />
              <Row
                label="Detected tempo"
                value={
                  analysis.tempo
                    ? `${analysis.tempo.bpm.toFixed(1)} BPM (${(analysis.tempo.confidence * 100).toFixed(0)}% conf.)`
                    : "not confident"
                }
              />
              <Row
                label="Detected key"
                value={
                  analysis.key && analysis.key.confidence > 0.3
                    ? `${keyName(analysis.key.tonic, analysis.key.mode)} (${(analysis.key.confidence * 100).toFixed(0)}% conf.)`
                    : "not confident"
                }
              />
            </>
          ) : (
            <div className="text-[10px] text-ink-500">Analysis still running…</div>
          )}
        </div>
      )}
    </Section>
  );
}

function RangeSection({ range }: { range: { start: number; end: number } }) {
  const doc = useStudio((s) => s.doc)!;
  const mutate = useStudio((s) => s.mutate);
  const setLoopRange = useStudio((s) => s.setLoopRange);
  const length = range.end - range.start;
  const bars = length / (secondsPerBeat(doc.bpm) * doc.timeSignature.numerator);

  return (
    <Section title="Time range">
      <Row label="Start" value={formatTime(range.start)} />
      <Row label="End" value={formatTime(range.end)} />
      <Row label="Length" value={`${formatTime(length)} · ${bars.toFixed(2)} bars`} />
      <div className="grid grid-cols-2 gap-1.5 pt-1">
        <button className="btn h-6" onClick={() => setLoopRange(range.start, range.end)}>
          Set as loop
        </button>
        <button
          className="btn h-6"
          onClick={() => {
            const name = prompt("Section name", "Chorus");
            if (name) mutate("Create section", (d) => ops.addSection(d, name, range.start, range.end, "#7cb8ff"));
          }}
        >
          Mark section
        </button>
        <button
          className="btn h-6 col-span-2"
          onClick={() => mutate("Duplicate range", (d) => ops.duplicateRange(d, range.start, range.end, null))}
        >
          Duplicate range
        </button>
      </div>
    </Section>
  );
}

/* ────────────────────────────── effect chain ───────────────────────────── */

function EffectChain({
  trackId,
  effects,
}: {
  trackId: string | "master";
  effects: Effect[];
}) {
  const focused = useStudio((s) => s.selection.focusedEffectId);
  const select = useStudio((s) => s.select);
  const toggleEffect = useStudio((s) => s.toggleEffect);
  const removeEffect = useStudio((s) => s.removeEffect);
  const moveEffect = useStudio((s) => s.moveEffect);
  const setEffectParam = useStudio((s) => s.setEffectParam);
  const commitLive = useStudio((s) => s.commitLive);
  const mutate = useStudio((s) => s.mutate);

  if (!effects.length) {
    return (
      <Section title="Effects">
        <div className="text-[10px] text-ink-500 leading-relaxed">
          No inserts. Add one from the mixer strip.
        </div>
      </Section>
    );
  }

  return (
    <Section title="Effects">
      {effects.map((fx, i) => {
        const def = EFFECT_DEFS[fx.type];
        const open = focused === fx.id;
        return (
          <div key={fx.id} className={clsx("panel", !fx.enabled && "opacity-60")}>
            <div className="flex items-center gap-1.5 px-2 h-7">
              <button
                className={clsx("shrink-0", fx.enabled ? "text-accent" : "text-ink-600")}
                onClick={() => toggleEffect(trackId, fx.id)}
                title={fx.enabled ? "Bypass" : "Enable"}
              >
                <Power size={10} />
              </button>
              <button
                className="text-2xs text-ink-100 flex-1 text-left truncate"
                onClick={() => select({ focusedEffectId: open ? null : fx.id })}
              >
                {def.label}
              </button>
              <button
                className="text-ink-600 hover:text-ink-200 disabled:opacity-30"
                disabled={i === 0}
                onClick={() => moveEffect(trackId, fx.id, -1)}
                title="Move earlier in the chain"
              >
                <ChevronUp size={11} />
              </button>
              <button
                className="text-ink-600 hover:text-ink-200 disabled:opacity-30"
                disabled={i === effects.length - 1}
                onClick={() => moveEffect(trackId, fx.id, 1)}
                title="Move later in the chain"
              >
                <ChevronDown size={11} />
              </button>
              <button
                className="text-ink-600 hover:text-danger"
                onClick={() => removeEffect(trackId, fx.id)}
              >
                <Trash2 size={10} />
              </button>
            </div>

            {open && (
              <div className="px-2 pb-2 space-y-1.5 border-t border-ink-800 pt-2">
                <div className="text-[9px] text-ink-500 leading-relaxed mb-1">{def.description}</div>

                {def.enums.map((e) => (
                  <label key={e.id} className="flex items-center justify-between gap-2">
                    <span className="text-[10px] text-ink-400">{e.label}</span>
                    <select
                      className="select h-5 text-[10px] px-1"
                      value={String(fx.params[e.id] ?? e.default)}
                      onChange={(ev) => setEffectParam(trackId, fx.id, e.id, ev.target.value)}
                    >
                      {e.options.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}

                {def.params.map((p) => (
                  <EffectParam
                    key={p.id}
                    def={p}
                    effect={fx}
                    trackId={trackId}
                    onChange={(v, live) => setEffectParam(trackId, fx.id, p.id, v, live)}
                    onCommit={commitLive}
                    onAutomate={() => {
                      if (trackId === "master") return;
                      const value = Number(fx.params[p.id] ?? p.default);
                      mutate("Automate parameter", (d) => {
                        ops.addAutomationPoint(
                          d,
                          trackId,
                          effectTargetId(fx.id, p.id),
                          0,
                          paramToNorm(p, value),
                        );
                      });
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </Section>
  );
}

function EffectParam({
  def,
  effect,
  trackId,
  onChange,
  onCommit,
  onAutomate,
}: {
  def: ParamDef;
  effect: Effect;
  trackId: string | "master";
  onChange(v: number, live: boolean): void;
  onCommit(): void;
  onAutomate(): void;
}) {
  const value = Number(effect.params[def.id] ?? def.default);
  const norm = paramToNorm(def, value);

  return (
    <div className="group">
      <div className="flex items-center justify-between">
        <span className="text-[10px] text-ink-400">{def.label}</span>
        <div className="flex items-center gap-1.5">
          {trackId !== "master" && isAutomatable(effect.type, def.id) && (
            <button
              className="text-[9px] text-ink-600 opacity-0 group-hover:opacity-100 hover:text-accent"
              onClick={onAutomate}
              title="Create an automation lane for this parameter"
            >
              automate
            </button>
          )}
          {trackId !== "master" && !isAutomatable(effect.type, def.id) && (
            <span
              className="text-[9px] text-ink-700 opacity-0 group-hover:opacity-100"
              title="This parameter rebuilds the effect's node graph (an impulse response or a waveshaper curve), so it has no AudioParam to schedule and cannot be automated."
            >
              no automation
            </span>
          )}
          <span className="mono text-[10px] text-ink-200">
            {formatParam(effect.type, def.id, value)}
          </span>
        </div>
      </div>
      <input
        type="range"
        className="slider"
        min={0}
        max={1}
        step={0.001}
        value={norm}
        onChange={(e) => onChange(normToParam(def, Number(e.target.value)), true)}
        onMouseUp={onCommit}
        onDoubleClick={() => onChange(def.default, false)}
        title="Double-click to reset"
      />
    </div>
  );
}

/* ──────────────────────────────── shared ───────────────────────────────── */

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[10px] text-ink-400 shrink-0">{label}</span>
      <span className="text-[10px] text-ink-200 mono truncate text-right" title={value}>
        {value}
      </span>
    </div>
  );
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
  onCommit,
  onReset,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format(v: number): string;
  onChange(v: number): void;
  onCommit?(): void;
  onReset?(): void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-[10px] text-ink-400">{label}</span>
        <span className="mono text-[10px] text-ink-200">{format(value)}</span>
      </div>
      <input
        type="range"
        className="slider"
        min={min}
        max={max}
        step={step}
        value={Math.max(min, Math.min(max, value))}
        onChange={(e) => onChange(Number(e.target.value))}
        onMouseUp={onCommit}
        onDoubleClick={onReset}
      />
    </div>
  );
}
