"use client";

import { useMemo, useState } from "react";
import { Bot, GitCommitVertical, History, Loader2, Pencil, RotateCcw, Trash2, User } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { formatTime } from "@/lib/project";
import type { ProjectDoc, VersionEntry } from "@/lib/types";

export function VersionsPanel() {
  const doc = useStudio((s) => s.doc)!;
  const versions = useStudio((s) => s.versions);
  const createVersion = useStudio((s) => s.createVersion);
  const restoreVersion = useStudio((s) => s.restoreVersion);
  const removeVersion = useStudio((s) => s.removeVersion);
  const renameVersion = useStudio((s) => s.renameVersion);

  const [busy, setBusy] = useState<string | null>(null);
  const [compareId, setCompareId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const compare = versions.find((v) => v.id === compareId);
  const diff = useMemo(() => (compare ? diffDocs(compare.doc, doc) : null), [compare, doc]);

  return (
    <div className="h-full flex flex-col">
      <div className="h-8 shrink-0 border-b border-ink-800 flex items-center px-2 gap-2">
        <button
          className="btn btn-primary h-6"
          disabled={busy === "create"}
          onClick={async () => {
            const label = prompt("Version label", `Snapshot ${versions.length + 1}`);
            if (!label) return;
            setBusy("create");
            await createVersion(label, "Manual snapshot", "user");
            setBusy(null);
          }}
        >
          {busy === "create" ? <Loader2 size={11} className="animate-spin" /> : <GitCommitVertical size={11} />}
          Save version
        </button>
        <span className="text-2xs text-ink-500">{versions.length} saved</span>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {versions.length === 0 && (
          <div className="text-center pt-8 px-3">
            <History size={18} className="text-ink-600 mx-auto mb-2" />
            <div className="text-2xs text-ink-200 mb-1">No versions yet</div>
            <p className="text-[10px] text-ink-500 leading-relaxed">
              A version is a full snapshot of the project. One is created automatically before every
              AI change, so anything the AI does is one click from undone.
            </p>
          </div>
        )}

        {versions.map((v) => (
          <div
            key={v.id}
            className={clsx(
              "panel p-2",
              compareId === v.id && "border-accent-dim",
            )}
          >
            <div className="flex items-start gap-1.5">
              <span className="mt-0.5 shrink-0" title={v.origin}>
                {v.origin === "ai" ? (
                  <Bot size={11} className="text-accent" />
                ) : v.origin === "auto" ? (
                  <History size={11} className="text-ink-500" />
                ) : (
                  <User size={11} className="text-ink-300" />
                )}
              </span>

              <div className="flex-1 min-w-0">
                {renaming === v.id ? (
                  <input
                    autoFocus
                    className="input h-5 text-[10px]"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={async () => {
                      if (draft.trim()) await renameVersion(v.id, draft.trim());
                      setRenaming(null);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                  />
                ) : (
                  <div className="text-2xs text-ink-100 truncate">{v.label}</div>
                )}
                <div className="text-[9px] text-ink-500 mt-0.5">
                  {new Date(v.createdAt).toLocaleString()} · {v.author}
                </div>
                {v.summary && (
                  <div className="text-[10px] text-ink-400 mt-1 leading-relaxed">{v.summary}</div>
                )}
                <div className="flex flex-wrap gap-1 mt-1.5 text-[9px] text-ink-500">
                  <span className="chip !text-[9px]">{v.doc.tracks.length} tracks</span>
                  <span className="chip !text-[9px]">{v.doc.clips.length} clips</span>
                  <span className="chip !text-[9px] mono">{v.doc.bpm} BPM</span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1 mt-2">
              <button
                className="btn btn-ghost h-5 !text-[9px]"
                onClick={() => setCompareId(compareId === v.id ? null : v.id)}
              >
                {compareId === v.id ? "Hide diff" : "Compare"}
              </button>
              <button
                className="btn btn-ghost h-5 !text-[9px]"
                disabled={busy === v.id}
                onClick={async () => {
                  if (!confirm(`Restore "${v.label}"? The current state is saved as a version first.`)) return;
                  setBusy(v.id);
                  await restoreVersion(v.id);
                  setBusy(null);
                }}
              >
                {busy === v.id ? <Loader2 size={9} className="animate-spin" /> : <RotateCcw size={9} />}
                Restore
              </button>
              <button
                className="btn btn-ghost h-5 !text-[9px]"
                onClick={() => {
                  setRenaming(v.id);
                  setDraft(v.label);
                }}
              >
                <Pencil size={9} />
              </button>
              <button
                className="btn btn-ghost h-5 !text-[9px] ml-auto hover:text-danger"
                onClick={async () => {
                  if (confirm(`Delete version "${v.label}"?`)) await removeVersion(v.id);
                }}
              >
                <Trash2 size={9} />
              </button>
            </div>

            {compareId === v.id && diff && <DiffView diff={diff} />}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ─────────────────────────────── diffing ───────────────────────────────── */

interface DocDiff {
  changes: { label: string; from: string; to: string }[];
  added: string[];
  removed: string[];
}

/**
 * Structural diff between a snapshot and the live document. Compares the things a
 * producer cares about, not raw JSON — "Bass volume −3.0 dB → −5.0 dB" rather than
 * a property path.
 */
function diffDocs(from: ProjectDoc, to: ProjectDoc): DocDiff {
  const changes: DocDiff["changes"] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const db = (g: number) => (g > 0 ? `${(20 * Math.log10(g)).toFixed(1)} dB` : "−∞");

  if (from.bpm !== to.bpm) changes.push({ label: "Tempo", from: `${from.bpm} BPM`, to: `${to.bpm} BPM` });
  if (from.name !== to.name) changes.push({ label: "Name", from: from.name, to: to.name });
  if (from.keyTonic !== to.keyTonic || from.keyMode !== to.keyMode) {
    changes.push({
      label: "Key",
      from: from.keyTonic === null ? "—" : `${from.keyTonic} ${from.keyMode}`,
      to: to.keyTonic === null ? "—" : `${to.keyTonic} ${to.keyMode}`,
    });
  }
  if (Math.abs(from.masterVolume - to.masterVolume) > 0.001) {
    changes.push({ label: "Master volume", from: db(from.masterVolume), to: db(to.masterVolume) });
  }

  const fromTracks = new Map(from.tracks.map((t) => [t.id, t]));
  const toTracks = new Map(to.tracks.map((t) => [t.id, t]));

  for (const [id, t] of toTracks) {
    if (!fromTracks.has(id)) {
      added.push(`Track "${t.name}"`);
      continue;
    }
    const prev = fromTracks.get(id)!;
    if (prev.name !== t.name) changes.push({ label: "Track name", from: prev.name, to: t.name });
    if (Math.abs(prev.volume - t.volume) > 0.001) {
      changes.push({ label: `${t.name} volume`, from: db(prev.volume), to: db(t.volume) });
    }
    if (Math.abs(prev.pan - t.pan) > 0.001) {
      changes.push({ label: `${t.name} pan`, from: prev.pan.toFixed(2), to: t.pan.toFixed(2) });
    }
    if (prev.muted !== t.muted) {
      changes.push({ label: `${t.name} mute`, from: String(prev.muted), to: String(t.muted) });
    }
    if (prev.effects.length !== t.effects.length) {
      changes.push({
        label: `${t.name} effects`,
        from: `${prev.effects.length}`,
        to: `${t.effects.length}`,
      });
    }
  }
  for (const [id, t] of fromTracks) {
    if (!toTracks.has(id)) removed.push(`Track "${t.name}"`);
  }

  const fromClips = new Set(from.clips.map((c) => c.id));
  const toClips = new Set(to.clips.map((c) => c.id));
  const addedClips = to.clips.filter((c) => !fromClips.has(c.id));
  const removedClips = from.clips.filter((c) => !toClips.has(c.id));
  if (addedClips.length) added.push(`${addedClips.length} clip(s)`);
  if (removedClips.length) removed.push(`${removedClips.length} clip(s)`);

  for (const c of to.clips) {
    const prev = from.clips.find((x) => x.id === c.id);
    if (!prev) continue;
    if (Math.abs(prev.start - c.start) > 0.001) {
      changes.push({
        label: `"${c.name}" position`,
        from: formatTime(prev.start, false),
        to: formatTime(c.start, false),
      });
    }
    if (prev.kind === "midi" && c.kind === "midi" && prev.notes.length !== c.notes.length) {
      changes.push({
        label: `"${c.name}" notes`,
        from: String(prev.notes.length),
        to: String(c.notes.length),
      });
    }
  }

  return { changes: changes.slice(0, 20), added, removed };
}

function DiffView({ diff }: { diff: DocDiff }) {
  const empty = !diff.changes.length && !diff.added.length && !diff.removed.length;

  return (
    <div className="mt-2 pt-2 border-t border-ink-800 space-y-1">
      <div className="label mb-1">Since this version</div>
      {empty && <div className="text-[10px] text-ink-500">Identical to the current project.</div>}
      {diff.added.map((a, i) => (
        <div key={`a${i}`} className="text-[10px] text-accent">
          + {a}
        </div>
      ))}
      {diff.removed.map((r, i) => (
        <div key={`r${i}`} className="text-[10px] text-danger">
          − {r}
        </div>
      ))}
      {diff.changes.map((c, i) => (
        <div key={`c${i}`} className="text-[10px] text-ink-300 flex items-center gap-1 flex-wrap">
          <span className="text-ink-400">{c.label}</span>
          <span className="mono text-ink-500">{c.from}</span>
          <span className="text-ink-600">→</span>
          <span className="mono text-ink-100">{c.to}</span>
        </div>
      ))}
    </div>
  );
}

export type { VersionEntry };
