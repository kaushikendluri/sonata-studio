"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Archive,
  ArchiveRestore,
  Copy,
  Download,
  FileUp,
  Loader2,
  MoreVertical,
  Music4,
  Pencil,
  Plus,
  Search,
  Settings2,
  Star,
  Trash2,
} from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { formatTime } from "@/lib/project";
import { newId } from "@/lib/id";
import * as repo from "@/lib/persistence/repo";
import type { ProjectMeta } from "@/lib/types";
import { NewProjectDialog } from "./NewProjectDialog";
import { SettingsDialog } from "@/components/settings/SettingsDialog";
import { downloadBlob, sanitizeFilename } from "@/lib/audio/encode";

type Filter = "all" | "recent" | "favorites" | "drafts" | "finished" | "archived";
type Sort = "updated" | "created" | "name" | "duration";

/**
 * The project browser. Everything on it comes from the IndexedDB project index —
 * there is no seeded or placeholder content anywhere in this component.
 */
export function HomeScreen() {
  const router = useRouter();
  const projects = useStudio((s) => s.projects);
  const loaded = useStudio((s) => s.projectsLoaded);
  const loadError = useStudio((s) => s.loadError);
  const loadProjects = useStudio((s) => s.loadProjects);
  const removeProject = useStudio((s) => s.removeProject);
  const duplicateProject = useStudio((s) => s.duplicateProject);
  const renameProject = useStudio((s) => s.renameProject);
  const setProjectFlag = useStudio((s) => s.setProjectFlag);
  const toast = useStudio((s) => s.toast);

  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("updated");
  const [query, setQuery] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = projects.filter((p) => {
      if (filter === "archived") return p.archived;
      if (p.archived) return false;
      if (filter === "favorites") return p.favorite;
      if (filter === "drafts") return p.status === "draft";
      if (filter === "finished") return p.status === "finished";
      if (filter === "recent") return Date.now() - p.updatedAt < 1000 * 60 * 60 * 24 * 7;
      return true;
    });
    if (q) {
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.tags.some((t) => t.toLowerCase().includes(q)) ||
          p.template.toLowerCase().includes(q),
      );
    }
    const sorted = [...list];
    sorted.sort((a, b) => {
      switch (sort) {
        case "name":
          return a.name.localeCompare(b.name);
        case "created":
          return b.createdAt - a.createdAt;
        case "duration":
          return b.durationSec - a.durationSec;
        default:
          return b.updatedAt - a.updatedAt;
      }
    });
    return sorted;
  }, [projects, filter, sort, query]);

  const counts = useMemo(
    () => ({
      all: projects.filter((p) => !p.archived).length,
      recent: projects.filter((p) => !p.archived && Date.now() - p.updatedAt < 6.048e8).length,
      favorites: projects.filter((p) => !p.archived && p.favorite).length,
      drafts: projects.filter((p) => !p.archived && p.status === "draft").length,
      finished: projects.filter((p) => !p.archived && p.status === "finished").length,
      archived: projects.filter((p) => p.archived).length,
    }),
    [projects],
  );

  async function handleImport(file: File) {
    setBusy("import");
    try {
      const text = await file.text();
      const bundle = JSON.parse(text);
      const doc = await repo.importBundle(bundle, () => newId("prj"));
      await loadProjects();
      toast({ kind: "success", title: `Imported "${doc.name}"`, ttl: 4000 });
    } catch (err) {
      toast({
        kind: "error",
        title: "Import failed",
        detail: err instanceof Error ? err.message : String(err),
        ttl: 0,
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleExport(meta: ProjectMeta) {
    setBusy(meta.id);
    try {
      const doc = await repo.loadProject(meta.id);
      if (!doc) throw new Error("Project not found");
      const bundle = await repo.exportBundle(doc, true);
      downloadBlob(
        new Blob([JSON.stringify(bundle)], { type: "application/json" }),
        `${sanitizeFilename(doc.name)}.sonata.json`,
      );
      toast({ kind: "success", title: `Exported "${doc.name}" with audio`, ttl: 4000 });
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
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <header className="h-14 shrink-0 border-b border-ink-800 flex items-center px-5 gap-4">
        <div className="flex items-center gap-2">
          <div className="w-6 h-6 rounded bg-accent-deep border border-accent-dim grid place-items-center">
            <Music4 size={13} className="text-accent" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-ink-100">Sonata Studio</span>
        </div>

        <div className="flex-1 max-w-md relative">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-400" />
          <input
            className="input pl-8"
            placeholder="Search projects, tags, templates…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="ml-auto flex items-center gap-2">
          <input
            ref={importRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImport(f);
              e.target.value = "";
            }}
          />
          <button className="btn" onClick={() => importRef.current?.click()} disabled={busy === "import"}>
            {busy === "import" ? <Loader2 size={12} className="animate-spin" /> : <FileUp size={12} />}
            Import
          </button>
          <button className="btn btn-icon" onClick={() => setShowSettings(true)} title="Settings">
            <Settings2 size={13} />
          </button>
          <button className="btn btn-primary" onClick={() => setShowNew(true)}>
            <Plus size={13} />
            New Project
          </button>
        </div>
      </header>

      <div className="flex-1 flex overflow-hidden">
        <nav className="w-48 shrink-0 border-r border-ink-800 p-3 flex flex-col gap-0.5">
          {(
            [
              ["all", "All Projects"],
              ["recent", "Recent"],
              ["favorites", "Favorites"],
              ["drafts", "Drafts"],
              ["finished", "Finished"],
              ["archived", "Archived"],
            ] as [Filter, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setFilter(id)}
              className={clsx(
                "flex items-center justify-between px-2.5 h-8 rounded-md text-xs transition-colors",
                filter === id
                  ? "bg-ink-800 text-ink-100"
                  : "text-ink-300 hover:bg-ink-850 hover:text-ink-100",
              )}
            >
              <span>{label}</span>
              <span className="mono text-2xs text-ink-400">{counts[id]}</span>
            </button>
          ))}

          <div className="mt-auto pt-3 border-t border-ink-800">
            <label className="label block mb-1.5">Sort by</label>
            <select
              className="select w-full"
              value={sort}
              onChange={(e) => setSort(e.target.value as Sort)}
            >
              <option value="updated">Last modified</option>
              <option value="created">Date created</option>
              <option value="name">Name</option>
              <option value="duration">Length</option>
            </select>
          </div>
        </nav>

        <main className="flex-1 overflow-y-auto p-5">
          {!loaded && (
            <div className="h-full grid place-items-center text-ink-400 text-xs gap-2">
              <Loader2 size={18} className="animate-spin" />
              Opening local storage…
            </div>
          )}

          {loaded && loadError && (
            <div className="panel p-4 border-danger/40 bg-danger/5">
              <div className="text-xs font-medium text-danger mb-1">Could not read local storage</div>
              <div className="text-2xs text-ink-300 mb-3">{loadError}</div>
              <div className="text-2xs text-ink-400 mb-3">
                Projects are stored in IndexedDB. Private/incognito windows and blocked site data will
                prevent this. Your work is not lost — reopen in a normal window.
              </div>
              <button className="btn" onClick={() => void loadProjects()}>
                Retry
              </button>
            </div>
          )}

          {loaded && !loadError && visible.length === 0 && (
            <div className="h-full grid place-items-center">
              <div className="text-center max-w-sm">
                <div className="w-12 h-12 rounded-xl bg-ink-850 border border-ink-750 grid place-items-center mx-auto mb-4">
                  <Music4 size={20} className="text-ink-400" />
                </div>
                <div className="text-sm text-ink-100 mb-1.5">
                  {query || filter !== "all" ? "Nothing matches" : "No projects yet"}
                </div>
                <div className="text-xs text-ink-400 mb-4 leading-relaxed">
                  {query || filter !== "all"
                    ? "Try a different filter or clear the search."
                    : "Create a project to open the studio: import audio, arrange it, and ask the AI about your mix."}
                </div>
                {!query && filter === "all" && (
                  <button className="btn btn-primary" onClick={() => setShowNew(true)}>
                    <Plus size={13} />
                    Create your first project
                  </button>
                )}
              </div>
            </div>
          )}

          {loaded && visible.length > 0 && (
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(250px,1fr))]">
              {visible.map((p) => (
                <ProjectCard
                  key={p.id}
                  meta={p}
                  busy={busy === p.id}
                  renaming={renaming === p.id}
                  renameValue={renameValue}
                  onRenameChange={setRenameValue}
                  onRenameStart={() => {
                    setRenaming(p.id);
                    setRenameValue(p.name);
                  }}
                  onRenameCommit={async () => {
                    if (renameValue.trim() && renameValue !== p.name) {
                      await renameProject(p.id, renameValue);
                    }
                    setRenaming(null);
                  }}
                  onRenameCancel={() => setRenaming(null)}
                  onOpen={() => router.push(`/studio/${p.id}`)}
                  onToggleFavorite={() => void setProjectFlag(p.id, { favorite: !p.favorite })}
                  onToggleArchive={() => void setProjectFlag(p.id, { archived: !p.archived })}
                  onDuplicate={async () => {
                    setBusy(p.id);
                    await duplicateProject(p.id);
                    setBusy(null);
                  }}
                  onExport={() => void handleExport(p)}
                  onDelete={async () => {
                    if (
                      !confirm(
                        `Delete "${p.name}"? This removes the project, its versions, chat history and comments. This cannot be undone.`,
                      )
                    )
                      return;
                    setBusy(p.id);
                    await removeProject(p.id);
                    setBusy(null);
                  }}
                />
              ))}
            </div>
          )}
        </main>
      </div>

      {showNew && (
        <NewProjectDialog
          onClose={() => setShowNew(false)}
          onCreated={(id) => {
            setShowNew(false);
            router.push(`/studio/${id}`);
          }}
        />
      )}
      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
    </div>
  );
}

/* ──────────────────────────────── card ─────────────────────────────────── */

interface CardProps {
  meta: ProjectMeta;
  busy: boolean;
  renaming: boolean;
  renameValue: string;
  onRenameChange(v: string): void;
  onRenameStart(): void;
  onRenameCommit(): void;
  onRenameCancel(): void;
  onOpen(): void;
  onToggleFavorite(): void;
  onToggleArchive(): void;
  onDuplicate(): void;
  onExport(): void;
  onDelete(): void;
}

function ProjectCard(p: CardProps) {
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  const statusColor =
    p.meta.status === "finished"
      ? "text-accent"
      : p.meta.status === "in-progress"
        ? "text-warn"
        : "text-ink-400";

  return (
    <div
      className="panel p-3 group relative hover:border-ink-600 transition-colors cursor-pointer"
      onClick={() => !p.renaming && !menu && p.onOpen()}
    >
      <div className="flex items-start gap-2 mb-3">
        <div className="flex-1 min-w-0">
          {p.renaming ? (
            <input
              autoFocus
              className="input"
              value={p.renameValue}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => p.onRenameChange(e.target.value)}
              onBlur={p.onRenameCommit}
              onKeyDown={(e) => {
                if (e.key === "Enter") p.onRenameCommit();
                if (e.key === "Escape") p.onRenameCancel();
              }}
            />
          ) : (
            <div className="text-xs font-medium text-ink-100 truncate">{p.meta.name}</div>
          )}
          <div className="text-2xs text-ink-400 mt-0.5">
            {relativeTime(p.meta.updatedAt)}
          </div>
        </div>

        <button
          className={clsx(
            "shrink-0 transition-colors",
            p.meta.favorite ? "text-warn" : "text-ink-500 opacity-0 group-hover:opacity-100 hover:text-warn",
          )}
          onClick={(e) => {
            e.stopPropagation();
            p.onToggleFavorite();
          }}
          title={p.meta.favorite ? "Remove from favorites" : "Add to favorites"}
        >
          <Star size={13} fill={p.meta.favorite ? "currentColor" : "none"} />
        </button>

        <div className="relative shrink-0" ref={menuRef}>
          <button
            className="text-ink-500 hover:text-ink-100 opacity-0 group-hover:opacity-100"
            onClick={(e) => {
              e.stopPropagation();
              setMenu((v) => !v);
            }}
          >
            {p.busy ? <Loader2 size={13} className="animate-spin" /> : <MoreVertical size={13} />}
          </button>
          {menu && (
            <div
              className="absolute right-0 top-5 z-20 w-40 panel py-1 shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <MenuItem icon={<Pencil size={11} />} label="Rename" onClick={() => { setMenu(false); p.onRenameStart(); }} />
              <MenuItem icon={<Copy size={11} />} label="Duplicate" onClick={() => { setMenu(false); p.onDuplicate(); }} />
              <MenuItem icon={<Download size={11} />} label="Export bundle" onClick={() => { setMenu(false); p.onExport(); }} />
              <MenuItem
                icon={p.meta.archived ? <ArchiveRestore size={11} /> : <Archive size={11} />}
                label={p.meta.archived ? "Unarchive" : "Archive"}
                onClick={() => { setMenu(false); p.onToggleArchive(); }}
              />
              <div className="h-px bg-ink-750 my-1" />
              <MenuItem icon={<Trash2 size={11} />} label="Delete" danger onClick={() => { setMenu(false); p.onDelete(); }} />
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="chip mono">{p.meta.bpm} BPM</span>
        <span className="chip mono">
          {p.meta.trackCount} track{p.meta.trackCount === 1 ? "" : "s"}
        </span>
        {p.meta.durationSec > 0 && (
          <span className="chip mono">{formatTime(p.meta.durationSec, false)}</span>
        )}
        <span className={clsx("chip capitalize", statusColor)}>{p.meta.status.replace("-", " ")}</span>
      </div>
    </div>
  );
}

function MenuItem({
  icon,
  label,
  onClick,
  danger,
}: {
  icon: React.ReactNode;
  label: string;
  onClick(): void;
  danger?: boolean;
}) {
  return (
    <button
      className={clsx(
        "w-full flex items-center gap-2 px-2.5 h-7 text-2xs text-left hover:bg-ink-800",
        danger ? "text-danger" : "text-ink-200",
      )}
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  );
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
  return new Date(ts).toLocaleDateString();
}
