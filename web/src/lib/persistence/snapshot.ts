/**
 * Document snapshots for undo and version history.
 *
 * Naive `structuredClone(doc)` is wrong here: the peak pyramid for a single 3-minute
 * stereo file is ~500 KB of base64, so a 100-entry undo stack would cost ~50 MB per
 * file. Peaks are derived from immutable audio and can never change, so snapshots
 * strip them and re-attach on restore.
 */

import type { ProjectDoc } from "../types";

export interface DocSnapshot {
  doc: ProjectDoc;
  label: string;
  at: number;
}

export function snapshotDoc(doc: ProjectDoc): ProjectDoc {
  const copy = structuredClone({
    ...doc,
    files: doc.files.map((f) => ({ ...f, peaks: null })),
  });
  return copy;
}

/**
 * Re-attach peaks (and any file whose bytes are still around) from a live document.
 * `live` is the current in-memory doc, which always holds the freshest peak data.
 */
export function restoreDoc(snapshot: ProjectDoc, live: ProjectDoc | null): ProjectDoc {
  if (!live) return structuredClone(snapshot);
  const peaksById = new Map(live.files.map((f) => [f.id, f.peaks] as const));
  const restored = structuredClone(snapshot);
  for (const f of restored.files) {
    if (f.peaks === null) f.peaks = peaksById.get(f.id) ?? null;
  }
  return restored;
}

/** Rough byte size of a snapshot, for the storage panel. */
export function approximateSize(doc: ProjectDoc): number {
  try {
    return JSON.stringify(doc).length;
  } catch {
    return 0;
  }
}
