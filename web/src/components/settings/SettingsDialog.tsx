"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Download, Loader2, RefreshCw, X } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { getEngine } from "@/lib/audio/engine";
import { checkProviderHealth } from "@/lib/ai/orchestrator";
import * as repo from "@/lib/persistence/repo";
import { dbEstimate } from "@/lib/persistence/db";
import { downloadBlob } from "@/lib/audio/encode";

type Tab = "audio" | "ai" | "editing" | "storage" | "account";

const TABS: [Tab, string][] = [
  ["audio", "Audio"],
  ["ai", "AI"],
  ["editing", "Editing"],
  ["storage", "Storage & Privacy"],
  ["account", "Account"],
];

export function SettingsDialog({ onClose }: { onClose(): void }) {
  const [tab, setTab] = useState<Tab>("audio");

  return (
    <div
      className="fixed inset-0 z-40 bg-ink-950/80 grid place-items-center p-6"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="panel w-full max-w-3xl h-[80vh] shadow-2xl animate-in flex flex-col">
        <div className="flex items-center justify-between px-4 h-11 border-b border-ink-800 shrink-0">
          <span className="text-xs font-semibold text-ink-100">Settings</span>
          <button className="text-ink-400 hover:text-ink-100" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="flex-1 flex overflow-hidden">
          <nav className="w-40 shrink-0 border-r border-ink-800 p-2 space-y-0.5">
            {TABS.map(([id, label]) => (
              <button
                key={id}
                className={clsx(
                  "w-full text-left px-2.5 h-7 rounded-md text-2xs transition-colors",
                  tab === id ? "bg-ink-800 text-ink-100" : "text-ink-300 hover:bg-ink-850",
                )}
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="flex-1 overflow-y-auto p-4">
            {tab === "audio" && <AudioSettings />}
            {tab === "ai" && <AiSettings />}
            {tab === "editing" && <EditingSettings />}
            {tab === "storage" && <StorageSettings />}
            {tab === "account" && <AccountSettings />}
          </div>
        </div>
      </div>
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mb-4">
      <label className="label block mb-1.5">{label}</label>
      {children}
      {hint && <div className="text-2xs text-ink-500 mt-1.5 leading-relaxed">{hint}</div>}
    </div>
  );
}

/* ──────────────────────────────── audio ────────────────────────────────── */

function AudioSettings() {
  const settings = useStudio((s) => s.settings);
  const update = useStudio((s) => s.updateSettings);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [permission, setPermission] = useState<"unknown" | "granted" | "denied">("unknown");
  const [engineInfo, setEngineInfo] = useState<{ rate: number; latency: number; state: string } | null>(null);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await getEngine().listDevices();
      setDevices(list);
      // labels are empty until microphone permission is granted
      setPermission(list.some((d) => d.label) ? "granted" : "unknown");
    } catch {
      setPermission("denied");
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
    const engine = getEngine();
    const id = setInterval(() => {
      setEngineInfo(
        engine.ctx
          ? { rate: engine.sampleRate, latency: engine.outputLatency * 1000, state: engine.ctx.state }
          : null,
      );
    }, 500);
    return () => clearInterval(id);
  }, [refreshDevices]);

  const inputs = devices.filter((d) => d.kind === "audioinput");
  const outputs = devices.filter((d) => d.kind === "audiooutput");

  return (
    <div>
      <div className="panel p-3 mb-4">
        <div className="label mb-2">Device status</div>
        {engineInfo ? (
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Sample rate" value={`${(engineInfo.rate / 1000).toFixed(1)} kHz`} />
            <Stat label="Output latency" value={`${engineInfo.latency.toFixed(1)} ms`} />
            <Stat label="State" value={engineInfo.state} />
          </div>
        ) : (
          <div className="text-2xs text-ink-400">
            The audio device opens on first playback — browsers require a user gesture before audio
            can start.
          </div>
        )}
      </div>

      <Field
        label="Latency profile"
        hint="Changing this rebuilds the audio context. 'Interactive' gives the smallest buffer (best for recording and playing in); 'Playback' gives the largest (fewest dropouts on a busy machine)."
      >
        <select
          className="select w-full"
          value={settings.latencyHint}
          onChange={(e) => void update({ latencyHint: e.target.value as typeof settings.latencyHint })}
        >
          <option value="interactive">Interactive — lowest latency</option>
          <option value="balanced">Balanced</option>
          <option value="playback">Playback — most stable</option>
        </select>
      </Field>

      <Field
        label="Input device"
        hint={
          permission === "granted"
            ? "Used when recording an armed audio track."
            : "Device names appear after you allow microphone access once (start a recording, or click Refresh below)."
        }
      >
        <div className="flex gap-2">
          <select
            className="select flex-1"
            value={settings.inputDeviceId ?? ""}
            onChange={(e) => void update({ inputDeviceId: e.target.value || null })}
          >
            <option value="">System default</option>
            {inputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Input ${d.deviceId.slice(0, 6)}`}
              </option>
            ))}
          </select>
          <button
            className="btn"
            onClick={async () => {
              try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                stream.getTracks().forEach((t) => t.stop());
              } catch {
                setPermission("denied");
              }
              await refreshDevices();
            }}
          >
            <RefreshCw size={11} />
          </button>
        </div>
      </Field>

      <Field
        label="Output device"
        hint="Requires browser support for setSinkId (Chrome and Edge). If your browser doesn't support it, output follows the OS default."
      >
        <select
          className="select w-full"
          value={settings.outputDeviceId ?? ""}
          onChange={(e) => void update({ outputDeviceId: e.target.value || null })}
        >
          <option value="">System default</option>
          {outputs.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `Output ${d.deviceId.slice(0, 6)}`}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Metronome volume">
        <div className="flex items-center gap-2">
          <input
            type="range"
            className="slider flex-1"
            min={0}
            max={1}
            step={0.01}
            value={settings.metronomeVolume}
            onChange={(e) => void update({ metronomeVolume: Number(e.target.value) })}
          />
          <span className="mono text-2xs text-ink-300 w-9 text-right">
            {Math.round(settings.metronomeVolume * 100)}%
          </span>
        </div>
      </Field>

      <div className="panel p-3 text-2xs text-ink-400 leading-relaxed">
        <strong className="text-ink-200">Buffer size</strong> is not directly settable from a
        browser — it is chosen by the platform from the latency profile above. Sample-accurate
        control of buffer size and true ASIO/CoreAudio device selection require the native desktop
        build (Tauri + a JUCE audio engine), which is the path described in ARCHITECTURE.md.
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[9px] uppercase tracking-wide text-ink-500">{label}</div>
      <div className="mono text-2xs text-ink-100 mt-0.5 capitalize">{value}</div>
    </div>
  );
}

/* ────────────────────────────────── AI ─────────────────────────────────── */

function AiSettings() {
  const settings = useStudio((s) => s.settings);
  const update = useStudio((s) => s.updateSettings);
  const [health, setHealth] = useState<{ ok: boolean; detail: string; label: string; remote: boolean } | null>(null);
  const [checking, setChecking] = useState(false);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      setHealth(await checkProviderHealth());
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check, settings.aiProvider, settings.aiEndpoint, settings.aiModel]);

  return (
    <div>
      <Field
        label="Provider"
        hint="The local engine reasons over measurements taken from your audio. It never leaves this machine and needs no API key. The HTTP provider forwards the same structured request to your backend, which can call any model."
      >
        <select
          className="select w-full"
          value={settings.aiProvider}
          onChange={(e) => void update({ aiProvider: e.target.value as "local" | "http" })}
        >
          <option value="local">Local analysis engine</option>
          <option value="http">HTTP endpoint</option>
        </select>
      </Field>

      {settings.aiProvider === "http" && (
        <>
          <Field label="Endpoint" hint="Base URL of the backend. It must expose /health, /ai/chat, /ai/analyze-mix, /ai/analyze-arrangement, /ai/generate and /ai/explain.">
            <input
              className="input"
              value={settings.aiEndpoint}
              onChange={(e) => void update({ aiEndpoint: e.target.value })}
              placeholder="http://localhost:8000"
            />
          </Field>
          <Field label="Model" hint="Passed through to the backend as `model`.">
            <input
              className="input"
              value={settings.aiModel}
              onChange={(e) => void update({ aiModel: e.target.value })}
            />
          </Field>
        </>
      )}

      <div className="panel p-3 mb-4">
        <div className="flex items-center gap-2">
          <span className="label">Status</span>
          <button className="btn btn-ghost h-5 !text-[9px] ml-auto" onClick={() => void check()}>
            {checking ? <Loader2 size={9} className="animate-spin" /> : <RefreshCw size={9} />}
            Check
          </button>
        </div>
        {health && (
          <div className="flex items-start gap-2 mt-2">
            {health.ok ? (
              <Check size={12} className="text-accent mt-0.5 shrink-0" />
            ) : (
              <AlertTriangle size={12} className="text-danger mt-0.5 shrink-0" />
            )}
            <div className="text-2xs text-ink-300 leading-relaxed">
              <span className="text-ink-100">{health.label}</span> — {health.detail}
              {!health.ok && settings.aiProvider === "http" && (
                <div className="text-ink-500 mt-1">
                  Requests will fall back to the local engine, and you&apos;ll be told when that
                  happens.
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <Field
        label="Autonomy"
        hint="Even on the most permissive setting, destructive actions always ask, every change is validated first, and every applied change creates a revertible checkpoint."
      >
        <select
          className="select w-full"
          value={settings.aiAutonomy}
          onChange={(e) => void update({ aiAutonomy: e.target.value as typeof settings.aiAutonomy })}
        >
          <option value="suggest">Suggest only — never offer to apply</option>
          <option value="preview">Preview and confirm each change (recommended)</option>
          <option value="auto-apply-safe">Auto-apply safe changes (gain, pan, markers)</option>
        </select>
      </Field>

      <Field
        label="Improvement data"
        hint="Your accept/reject/edit decisions on AI suggestions are always stored locally so you can review them. This setting only controls whether they may ever be uploaded — with it off, nothing is transmitted."
      >
        <label className="flex items-center gap-2 text-2xs text-ink-200">
          <input
            type="checkbox"
            checked={settings.aiShareAnalytics}
            onChange={(e) => void update({ aiShareAnalytics: e.target.checked })}
          />
          Allow sharing my feedback on AI suggestions
        </label>
      </Field>
    </div>
  );
}

/* ─────────────────────────────── editing ───────────────────────────────── */

function EditingSettings() {
  const settings = useStudio((s) => s.settings);
  const update = useStudio((s) => s.updateSettings);

  return (
    <div>
      <Field label="Grid division">
        <select
          className="select w-full"
          value={settings.gridDivision}
          onChange={(e) => void update({ gridDivision: Number(e.target.value) })}
        >
          {[1, 2, 4, 8, 16, 32].map((d) => (
            <option key={d} value={d}>
              1/{d} note
            </option>
          ))}
        </select>
      </Field>

      <Field label="Snapping">
        <label className="flex items-center gap-2 text-2xs text-ink-200">
          <input
            type="checkbox"
            checked={settings.snapEnabled}
            onChange={(e) => void update({ snapEnabled: e.target.checked })}
          />
          Snap edits to the grid
        </label>
      </Field>

      <Field label="Auto-save" hint="Set to 0 to disable. Changes are also saved on every clip edit.">
        <div className="flex items-center gap-2">
          <input
            type="number"
            className="input w-24"
            min={0}
            max={600}
            value={settings.autosaveSeconds}
            onChange={(e) => void update({ autosaveSeconds: Math.max(0, Number(e.target.value) || 0) })}
          />
          <span className="text-2xs text-ink-400">seconds</span>
        </div>
      </Field>

      <div className="panel p-3">
        <div className="label mb-2">Keyboard shortcuts</div>
        <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-2xs">
          {[
            ["Space", "Play / pause"],
            ["Enter", "Return to start"],
            ["R", "Record"],
            ["L", "Toggle loop"],
            ["M", "Metronome"],
            ["S", "Split at playhead"],
            ["Ctrl/⌘ + K", "Command palette"],
            ["Ctrl/⌘ + Z", "Undo"],
            ["Ctrl/⌘ + Shift + Z", "Redo"],
            ["Ctrl/⌘ + S", "Save"],
            ["Ctrl/⌘ + D", "Duplicate"],
            ["Delete", "Delete selection"],
            ["← / →", "Nudge (Shift = one beat)"],
            ["↑ / ↓", "Transpose notes (Shift = octave)"],
            ["Esc", "Clear selection"],
          ].map(([key, action]) => (
            <div key={key} className="flex items-center justify-between gap-2">
              <span className="text-ink-400">{action}</span>
              <kbd className="mono text-[9px] text-ink-200 bg-ink-850 border border-ink-700 rounded px-1">
                {key}
              </kbd>
            </div>
          ))}
        </div>
        <div className="text-2xs text-ink-500 mt-3">
          Rebindable shortcuts are not implemented — the map above is fixed in this build.
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────── storage ───────────────────────────────── */

function StorageSettings() {
  const [estimate, setEstimate] = useState<{ usage: number; quota: number } | null>(null);
  const [orphans, setOrphans] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useStudio((s) => s.toast);
  const loadProjects = useStudio((s) => s.loadProjects);

  const refresh = useCallback(async () => {
    setEstimate(await dbEstimate());
    setOrphans(await repo.collectOrphanBlobs());
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;

  return (
    <div>
      <div className="panel p-3 mb-4">
        <div className="label mb-2">Local storage</div>
        {estimate ? (
          <>
            <div className="h-1.5 bg-ink-800 rounded-full overflow-hidden mb-2">
              <div
                className="h-full bg-accent"
                style={{ width: `${Math.min(100, (estimate.usage / Math.max(1, estimate.quota)) * 100)}%` }}
              />
            </div>
            <div className="text-2xs text-ink-300">
              {mb(estimate.usage)} used of {mb(estimate.quota)} available
            </div>
          </>
        ) : (
          <div className="text-2xs text-ink-400">Your browser does not report a storage estimate.</div>
        )}
        <div className="text-2xs text-ink-500 mt-2 leading-relaxed">
          Projects, audio, versions and AI history live in this browser&apos;s IndexedDB. Clearing
          site data deletes them. Use Export on the home screen to make a portable backup that
          includes the audio.
        </div>
      </div>

      <div className="panel p-3 mb-4">
        <div className="flex items-center gap-2 mb-2">
          <span className="label">Unreferenced audio</span>
          <button className="btn btn-ghost h-5 !text-[9px] ml-auto" onClick={() => void refresh()}>
            <RefreshCw size={9} />
          </button>
        </div>
        <div className="text-2xs text-ink-300 mb-2">
          {orphans === null
            ? "Scanning…"
            : orphans.length === 0
              ? "No orphaned audio files."
              : `${orphans.length} audio file(s) are referenced by no project or sample.`}
        </div>
        {orphans && orphans.length > 0 && (
          <button
            className="btn btn-danger h-6"
            disabled={busy === "clean"}
            onClick={async () => {
              if (!confirm(`Permanently delete ${orphans.length} unreferenced audio file(s)?`)) return;
              setBusy("clean");
              for (const id of orphans) await repo.deleteBlob(id);
              await refresh();
              setBusy(null);
              toast({ kind: "success", title: "Reclaimed unused audio", ttl: 4000 });
            }}
          >
            {busy === "clean" && <Loader2 size={11} className="animate-spin" />}
            Delete unreferenced audio
          </button>
        )}
      </div>

      <div className="panel p-3 mb-4">
        <div className="label mb-2">Feedback dataset</div>
        <div className="text-2xs text-ink-400 leading-relaxed mb-2">
          Every AI suggestion you accepted, rejected, edited or rated is stored locally. Exporting it
          gives you the raw record — this is the data that would train a model, and it stays yours.
        </div>
        <button
          className="btn h-6"
          onClick={async () => {
            const actions = await repo.allAiActions();
            downloadBlob(
              new Blob([JSON.stringify(actions, null, 2)], { type: "application/json" }),
              "headroom-ai-feedback.json",
            );
            toast({
              kind: "success",
              title: `Exported ${actions.length} recorded action(s)`,
              ttl: 4000,
            });
          }}
        >
          <Download size={11} />
          Export feedback JSON
        </button>
      </div>

      <div className="panel p-3 border-danger/30">
        <div className="label mb-2 text-danger">Repair</div>
        <div className="text-2xs text-ink-400 leading-relaxed mb-2">
          If the project list looks wrong, rebuild it from the stored project records.
        </div>
        <button
          className="btn h-6"
          disabled={busy === "rebuild"}
          onClick={async () => {
            setBusy("rebuild");
            const metas = await repo.rebuildProjectIndex();
            await loadProjects();
            setBusy(null);
            toast({ kind: "success", title: `Rebuilt index — ${metas.length} project(s)`, ttl: 4000 });
          }}
        >
          {busy === "rebuild" && <Loader2 size={11} className="animate-spin" />}
          Rebuild project index
        </button>
      </div>
    </div>
  );
}

/* ─────────────────────────────── account ───────────────────────────────── */

function AccountSettings() {
  const settings = useStudio((s) => s.settings);
  const update = useStudio((s) => s.updateSettings);

  return (
    <div>
      <Field label="Display name" hint="Used as the author on versions and notes.">
        <input
          className="input"
          value={settings.userName}
          onChange={(e) => void update({ userName: e.target.value })}
        />
      </Field>

      <div className="panel p-3 text-2xs text-ink-400 leading-relaxed space-y-2">
        <div>
          <strong className="text-ink-200">There is no account system in this build.</strong> Everything
          runs locally in your browser — no sign-in, no server, no data collection. That is also why
          there is no billing page: nothing here is billed.
        </div>
        <div>
          Accounts, cloud sync, sharing and collaboration are backend features. The repository
          contains the FastAPI service and schema they need; connecting it is the next milestone,
          not something this build pretends to already do.
        </div>
      </div>
    </div>
  );
}
