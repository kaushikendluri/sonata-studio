"use client";

import { useState } from "react";
import { Loader2, X } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { TEMPLATES } from "@/lib/project";
import { NOTE_NAMES } from "@/lib/types";

export function NewProjectDialog({
  onClose,
  onCreated,
}: {
  onClose(): void;
  onCreated(id: string): void;
}) {
  const newProject = useStudio((s) => s.newProject);
  const toast = useStudio((s) => s.toast);

  const [templateId, setTemplateId] = useState("blank");
  const template = TEMPLATES.find((t) => t.id === templateId)!;

  const [name, setName] = useState("");
  const [bpm, setBpm] = useState(template.bpm);
  const [tonic, setTonic] = useState<number | null>(template.keyTonic);
  const [mode, setMode] = useState<"major" | "minor" | null>(template.keyMode);
  const [numerator, setNumerator] = useState(template.timeSignature.numerator);
  const [denominator, setDenominator] = useState(template.timeSignature.denominator);
  const [sampleRate, setSampleRate] = useState(48000);
  const [creating, setCreating] = useState(false);

  function chooseTemplate(id: string) {
    const t = TEMPLATES.find((x) => x.id === id)!;
    setTemplateId(id);
    setBpm(t.bpm);
    setTonic(t.keyTonic);
    setMode(t.keyMode);
    setNumerator(t.timeSignature.numerator);
    setDenominator(t.timeSignature.denominator);
  }

  async function create() {
    setCreating(true);
    try {
      const doc = await newProject({
        name: name.trim() || `${template.name} ${new Date().toLocaleDateString()}`,
        template: templateId,
        bpm,
        keyTonic: tonic,
        keyMode: mode,
        timeSignature: { numerator, denominator },
        sampleRate,
      });
      onCreated(doc.id);
    } catch (err) {
      toast({
        kind: "error",
        title: "Could not create project",
        detail: err instanceof Error ? err.message : String(err),
        ttl: 0,
      });
      setCreating(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 bg-ink-950/80 grid place-items-center p-6"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="panel w-full max-w-2xl shadow-2xl animate-in flex flex-col max-h-[85vh]">
        <div className="flex items-center justify-between px-4 h-11 border-b border-ink-800 shrink-0">
          <span className="text-xs font-semibold text-ink-100">New Project</span>
          <button className="text-ink-400 hover:text-ink-100" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="p-4 overflow-y-auto flex-1">
          <label className="label block mb-2">Template</label>
          <div className="grid grid-cols-3 gap-2 mb-5">
            {TEMPLATES.map((t) => (
              <button
                key={t.id}
                onClick={() => chooseTemplate(t.id)}
                className={clsx(
                  "text-left p-2.5 rounded-md border transition-colors",
                  templateId === t.id
                    ? "border-accent-dim bg-accent-deep/40"
                    : "border-ink-750 bg-ink-850 hover:border-ink-600",
                )}
              >
                <div className="text-xs font-medium text-ink-100">{t.name}</div>
                <div className="text-2xs text-ink-400 mt-1 leading-relaxed">{t.description}</div>
                <div className="text-2xs text-ink-500 mt-1.5 mono">
                  {t.tracks.length} track{t.tracks.length === 1 ? "" : "s"} · {t.bpm} BPM
                </div>
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="col-span-2">
              <label className="label block mb-1.5">Project name</label>
              <input
                autoFocus
                className="input"
                placeholder={`${template.name} ${new Date().toLocaleDateString()}`}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !creating && void create()}
              />
            </div>

            <div>
              <label className="label block mb-1.5">Tempo</label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  className="input"
                  min={20}
                  max={300}
                  value={bpm}
                  onChange={(e) => setBpm(Math.max(20, Math.min(300, Number(e.target.value) || 120)))}
                />
                <span className="text-2xs text-ink-400 shrink-0">BPM</span>
              </div>
            </div>

            <div>
              <label className="label block mb-1.5">Time signature</label>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  className="input"
                  min={1}
                  max={16}
                  value={numerator}
                  onChange={(e) => setNumerator(Math.max(1, Math.min(16, Number(e.target.value) || 4)))}
                />
                <span className="text-ink-400 text-xs">/</span>
                <select
                  className="select flex-1"
                  value={denominator}
                  onChange={(e) => setDenominator(Number(e.target.value))}
                >
                  {[2, 4, 8, 16].map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="label block mb-1.5">Key</label>
              <div className="flex items-center gap-1.5">
                <select
                  className="select flex-1"
                  value={tonic === null ? "" : tonic}
                  onChange={(e) => {
                    const v = e.target.value;
                    setTonic(v === "" ? null : Number(v));
                    if (v !== "" && mode === null) setMode("major");
                  }}
                >
                  <option value="">Not set</option>
                  {NOTE_NAMES.map((n, i) => (
                    <option key={n} value={i}>
                      {n}
                    </option>
                  ))}
                </select>
                <select
                  className="select flex-1"
                  value={mode ?? ""}
                  disabled={tonic === null}
                  onChange={(e) => setMode(e.target.value as "major" | "minor")}
                >
                  <option value="major">Major</option>
                  <option value="minor">Minor</option>
                </select>
              </div>
            </div>

            <div>
              <label className="label block mb-1.5">Sample rate</label>
              <select
                className="select w-full"
                value={sampleRate}
                onChange={(e) => setSampleRate(Number(e.target.value))}
              >
                <option value={44100}>44.1 kHz</option>
                <option value={48000}>48 kHz</option>
                <option value={96000}>96 kHz</option>
              </select>
            </div>
          </div>

          <p className="text-2xs text-ink-500 mt-4 leading-relaxed">
            The project sample rate is the target for exports. Live playback runs at the rate your
            audio device reports — shown in Settings › Audio.
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 px-4 h-12 border-t border-ink-800 shrink-0">
          <button className="btn" onClick={onClose} disabled={creating}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={() => void create()} disabled={creating}>
            {creating && <Loader2 size={12} className="animate-spin" />}
            Create Project
          </button>
        </div>
      </div>
    </div>
  );
}
