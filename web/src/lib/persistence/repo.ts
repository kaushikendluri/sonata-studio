/**
 * Repository layer — the only module that talks to IndexedDB directly.
 *
 * The store and UI depend on this interface, not on IndexedDB. Swapping in the
 * Postgres-backed API (server/) later means reimplementing this file; nothing above
 * it changes. That is also why every method is async even when it needn't be.
 */

import {
  dbDelete,
  dbDeleteByIndex,
  dbGet,
  dbGetAll,
  dbGetAllByIndex,
  dbPut,
  isBrowser,
} from "./db";
import { toMeta } from "../project";
import { DEFAULT_SETTINGS, SCHEMA_VERSION } from "../types";
import type {
  AiActionRecord,
  ChatMessage,
  Comment,
  ProjectDoc,
  ProjectMeta,
  SampleRecord,
  Settings,
  VersionEntry,
} from "../types";

const INDEX_KEY = "projectIndex";
const SETTINGS_KEY = "settings";

/* ───────────────────────────── project index ──────────────────────────── */

export async function loadProjectIndex(): Promise<ProjectMeta[]> {
  if (!isBrowser()) return [];
  const idx = await dbGet<ProjectMeta[]>("kv", INDEX_KEY);
  return idx ?? [];
}

async function writeIndex(metas: ProjectMeta[]) {
  await dbPut("kv", metas, INDEX_KEY);
}

async function upsertIndex(doc: ProjectDoc) {
  const idx = await loadProjectIndex();
  const meta = toMeta(doc);
  const at = idx.findIndex((m) => m.id === doc.id);
  if (at >= 0) idx[at] = meta;
  else idx.push(meta);
  await writeIndex(idx);
  return meta;
}

/** Rebuilds the index from the actual project records. Used by the settings repair action. */
export async function rebuildProjectIndex(): Promise<ProjectMeta[]> {
  const docs = await dbGetAll<ProjectDoc>("projects");
  const metas = docs.map(toMeta);
  await writeIndex(metas);
  return metas;
}

/* ──────────────────────────────── projects ────────────────────────────── */

export async function loadProject(id: string): Promise<ProjectDoc | null> {
  const doc = await dbGet<ProjectDoc>("projects", id);
  return doc ? migrate(doc) : null;
}

export async function saveProject(doc: ProjectDoc): Promise<ProjectMeta> {
  await dbPut("projects", doc);
  return upsertIndex(doc);
}

export async function deleteProject(id: string): Promise<void> {
  await dbDelete("projects", id);
  await Promise.all([
    dbDeleteByIndex("versions", "projectId", id),
    dbDeleteByIndex("chat", "projectId", id),
    dbDeleteByIndex("aiActions", "projectId", id),
    dbDeleteByIndex("comments", "projectId", id),
  ]);
  const idx = await loadProjectIndex();
  await writeIndex(idx.filter((m) => m.id !== id));
  // Note: audio blobs are intentionally NOT deleted here — they may be shared with
  // the sample library. `collectOrphanBlobs` reclaims them from Settings › Storage.
}

export async function projectExists(id: string): Promise<boolean> {
  return (await dbGet<ProjectDoc>("projects", id)) !== undefined;
}

/* ────────────────────────────────── blobs ─────────────────────────────── */

export async function putBlob(fileId: string, blob: Blob): Promise<void> {
  await dbPut("blobs", blob, fileId);
}

export async function getBlob(fileId: string): Promise<Blob | null> {
  const b = await dbGet<Blob>("blobs", fileId);
  return b ?? null;
}

export async function deleteBlob(fileId: string): Promise<void> {
  await dbDelete("blobs", fileId);
}

/** File ids referenced by no project and no sample record. */
export async function collectOrphanBlobs(): Promise<string[]> {
  const [docs, samples] = await Promise.all([
    dbGetAll<ProjectDoc>("projects"),
    dbGetAll<SampleRecord>("samples"),
  ]);
  const referenced = new Set<string>();
  for (const d of docs) for (const f of d.files) referenced.add(f.id);
  for (const s of samples) if (s.fileId) referenced.add(s.fileId);

  const db = await import("./db").then((m) => m.openDb());
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const t = db.transaction("blobs", "readonly");
    const req = t.objectStore("blobs").getAllKeys();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return keys.map(String).filter((k) => !referenced.has(k));
}

/* ───────────────────────────────── versions ───────────────────────────── */

export async function listVersions(projectId: string): Promise<VersionEntry[]> {
  const rows = await dbGetAllByIndex<VersionEntry>("versions", "projectId", projectId);
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveVersion(v: VersionEntry): Promise<void> {
  await dbPut("versions", v);
}

export async function getVersion(id: string): Promise<VersionEntry | null> {
  return (await dbGet<VersionEntry>("versions", id)) ?? null;
}

export async function deleteVersion(id: string): Promise<void> {
  await dbDelete("versions", id);
}

/* ──────────────────────────────── AI records ──────────────────────────── */

export async function listChat(projectId: string): Promise<ChatMessage[]> {
  const rows = await dbGetAllByIndex<ChatMessage>("chat", "projectId", projectId);
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function saveChat(msg: ChatMessage): Promise<void> {
  await dbPut("chat", msg);
}

export async function deleteChatForProject(projectId: string): Promise<void> {
  await dbDeleteByIndex("chat", "projectId", projectId);
}

export async function listAiActions(projectId: string): Promise<AiActionRecord[]> {
  const rows = await dbGetAllByIndex<AiActionRecord>("aiActions", "projectId", projectId);
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveAiAction(rec: AiActionRecord): Promise<void> {
  await dbPut("aiActions", rec);
}

/** Every recorded action across all projects — the feedback dataset export. */
export async function allAiActions(): Promise<AiActionRecord[]> {
  return dbGetAll<AiActionRecord>("aiActions");
}

/* ──────────────────────────────── comments ────────────────────────────── */

export async function listComments(projectId: string): Promise<Comment[]> {
  const rows = await dbGetAllByIndex<Comment>("comments", "projectId", projectId);
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function saveComment(c: Comment): Promise<void> {
  await dbPut("comments", c);
}

export async function deleteComment(id: string): Promise<void> {
  await dbDelete("comments", id);
}

/* ───────────────────────────────── samples ────────────────────────────── */

export async function listSamples(): Promise<SampleRecord[]> {
  return dbGetAll<SampleRecord>("samples");
}

export async function saveSample(s: SampleRecord): Promise<void> {
  await dbPut("samples", s);
}

export async function deleteSample(id: string): Promise<void> {
  await dbDelete("samples", id);
}

/* ──────────────────────────────── settings ────────────────────────────── */

export async function loadSettings(): Promise<Settings> {
  if (!isBrowser()) return DEFAULT_SETTINGS;
  const s = await dbGet<Partial<Settings>>("kv", SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(s ?? {}) };
}

export async function saveSettings(s: Settings): Promise<void> {
  await dbPut("kv", s, SETTINGS_KEY);
}

/* ──────────────────────────────── migration ───────────────────────────── */

/**
 * Forward-migrate documents written by older schema versions. Each step is additive
 * and idempotent, so an old project opens without data loss.
 */
function migrate(doc: ProjectDoc): ProjectDoc {
  const d = doc as ProjectDoc & Record<string, unknown>;

  if (!Array.isArray(d.sections)) d.sections = [];
  if (!Array.isArray(d.markers)) d.markers = [];
  if (!Array.isArray(d.masterEffects)) d.masterEffects = [];
  if (typeof d.masterVolume !== "number") d.masterVolume = 1;
  if (typeof d.metronome !== "boolean") d.metronome = false;
  if (typeof d.countIn !== "boolean") d.countIn = false;
  if (!Array.isArray(d.tags)) d.tags = [];
  if (typeof d.status !== "string") d.status = "draft";

  for (const t of d.tracks) {
    if (!Array.isArray(t.effects)) t.effects = [];
    if (!Array.isArray(t.sends)) t.sends = [];
    if (!Array.isArray(t.automation)) t.automation = [];
    if (typeof t.role !== "string") t.role = "generic";
    if (typeof t.height !== "number") t.height = 88;
  }
  for (const c of d.clips) {
    if (typeof c.gain !== "number") c.gain = 1;
    if (typeof c.fadeIn !== "number") c.fadeIn = 0;
    if (typeof c.fadeOut !== "number") c.fadeOut = 0;
    if (c.kind === "audio" && typeof c.playbackRate !== "number") c.playbackRate = 1;
    if (c.kind === "midi" && !Array.isArray(c.notes)) c.notes = [];
  }
  for (const f of d.files) {
    if (f.analysis === undefined) f.analysis = null;
    if (f.peaks === undefined) f.peaks = null;
  }

  d.schemaVersion = SCHEMA_VERSION;
  return d as ProjectDoc;
}

/* ───────────────────────────── import / export ────────────────────────── */

export interface ProjectBundle {
  kind: "headroom-project";
  version: number;
  doc: ProjectDoc;
  /** fileId -> base64 audio */
  media: Record<string, { mimeType: string; data: string }>;
}

export async function exportBundle(
  doc: ProjectDoc,
  includeMedia: boolean,
  onProgress?: (f: number) => void,
): Promise<ProjectBundle> {
  const media: ProjectBundle["media"] = {};
  if (includeMedia) {
    let done = 0;
    for (const file of doc.files) {
      const blob = await getBlob(file.id);
      if (blob) {
        media[file.id] = { mimeType: file.mimeType, data: await blobToBase64(blob) };
      }
      done++;
      onProgress?.(done / Math.max(1, doc.files.length));
    }
  }
  return { kind: "headroom-project", version: SCHEMA_VERSION, doc, media };
}

export async function importBundle(bundle: ProjectBundle, newIdFn: () => string) {
  if (bundle?.kind !== "headroom-project" || !bundle.doc) {
    throw new Error("Not a Headroom project bundle");
  }
  const doc = migrate(structuredClone(bundle.doc));
  // give the import a fresh id so it never overwrites an existing project
  doc.id = newIdFn();
  doc.name = `${doc.name} (imported)`;
  doc.createdAt = Date.now();
  doc.updatedAt = Date.now();

  for (const [fileId, entry] of Object.entries(bundle.media ?? {})) {
    await putBlob(fileId, base64ToBlob(entry.data, entry.mimeType));
  }
  await saveProject(doc);
  return doc;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      resolve(s.slice(s.indexOf(",") + 1));
    };
    r.onerror = () => reject(r.error ?? new Error("Failed to read audio blob"));
    r.readAsDataURL(blob);
  });
}

function base64ToBlob(b64: string, mimeType: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}
