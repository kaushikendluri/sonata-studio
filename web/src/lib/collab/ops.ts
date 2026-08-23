/**
 * Collaborative editing: change detection and merge.
 *
 * Deliberately not a full CRDT. A DAW document is a set of independently-owned entities
 * (tracks, clips, sections, markers) rather than a shared linear text buffer, and the
 * conflict that actually happens in practice is "two people edited different tracks",
 * not "two people typed into the same character offset". So this uses entity-level
 * last-writer-wins with a Lamport clock, which is:
 *
 *   - correct for concurrent edits to *different* entities (the common case)
 *   - deterministic for concurrent edits to the *same* entity — highest clock wins,
 *     ties broken by peer id, so every peer converges on the same result
 *   - honest about what it cannot do: two people dragging the same clip at the same
 *     time will see one of the two moves win, not a merge of both
 *
 * A real CRDT would be needed for collaborative MIDI note editing inside one clip.
 * That is noted in ARCHITECTURE.md rather than pretended away.
 *
 * Everything here is pure, so the merge semantics are verifiable without a network.
 */

import type { ProjectDoc } from "@/lib/types";

export type EntityKind = "track" | "clip" | "section" | "marker" | "file";

/** Document-level fields that are not entities and are merged as one unit. */
export const SCALAR_KEYS = [
  "name",
  "bpm",
  "timeSignature",
  "keyTonic",
  "keyMode",
  "masterVolume",
  "masterEffects",
  "loopStart",
  "loopEnd",
  "loopEnabled",
] as const;

export type ScalarKey = (typeof SCALAR_KEYS)[number];

export interface EntityUpsert {
  op: "upsert";
  kind: EntityKind;
  id: string;
  data: unknown;
}

export interface EntityDelete {
  op: "delete";
  kind: EntityKind;
  id: string;
}

export interface ScalarSet {
  op: "scalar";
  key: ScalarKey;
  value: unknown;
}

export type Change = EntityUpsert | EntityDelete | ScalarSet;

export interface ChangeSet {
  /** Lamport clock of the originating peer at the time of the edit */
  clock: number;
  peerId: string;
  projectId: string;
  label: string;
  changes: Change[];
}

/** Per-key write record, used to decide whether an incoming change is newer. */
export interface WriteRecord {
  clock: number;
  peerId: string;
}

export type WriteLog = Map<string, WriteRecord>;

/** Stable key for an entity or scalar, used by the write log. */
export function changeKey(change: Change): string {
  return change.op === "scalar" ? `scalar:${change.key}` : `${change.kind}:${change.id}`;
}

/**
 * Whether `incoming` should overwrite what `existing` recorded.
 *
 * Higher clock wins. Equal clocks are a genuine concurrent edit, broken by comparing
 * peer ids — arbitrary but *consistent*, which is what makes every peer converge.
 */
export function wins(incoming: WriteRecord, existing: WriteRecord | undefined): boolean {
  if (!existing) return true;
  if (incoming.clock !== existing.clock) return incoming.clock > existing.clock;
  return incoming.peerId > existing.peerId;
}

/* ───────────────────────────── change detection ────────────────────────── */

function collections(doc: ProjectDoc): Record<EntityKind, { id: string }[]> {
  return {
    track: doc.tracks,
    clip: doc.clips,
    section: doc.sections,
    marker: doc.markers,
    file: doc.files,
  };
}

/**
 * Structural diff between two document revisions.
 *
 * Comparison is by serialized value, not identity: `mutate()` structuredClones the whole
 * document, so every object is new on every edit and identity comparison would report
 * that everything changed.
 */
export function diffDocs(prev: ProjectDoc, next: ProjectDoc): Change[] {
  const changes: Change[] = [];

  const prevAll = collections(prev);
  const nextAll = collections(next);

  for (const kind of Object.keys(nextAll) as EntityKind[]) {
    const before = new Map(prevAll[kind].map((e) => [e.id, e]));
    const after = new Map(nextAll[kind].map((e) => [e.id, e]));

    for (const [id, entity] of after) {
      const old = before.get(id);
      if (!old || !sameValue(old, entity)) {
        changes.push({ op: "upsert", kind, id, data: entity });
      }
    }
    for (const id of before.keys()) {
      if (!after.has(id)) changes.push({ op: "delete", kind, id });
    }
  }

  for (const key of SCALAR_KEYS) {
    if (!sameValue(prev[key], next[key])) {
      changes.push({ op: "scalar", key, value: next[key] });
    }
  }

  return changes;
}

/**
 * Peak data is large and derived, and it is identical on every peer that has the file,
 * so it is stripped from the wire. Comparing it would also make every diff expensive.
 */
function sameValue(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

function stable(value: unknown): string {
  return JSON.stringify(value, (key, v) => (key === "peaks" ? undefined : v));
}

/** Strip derived, peer-local data before sending. */
export function forWire(changes: Change[]): Change[] {
  return changes.map((c) => {
    if (c.op !== "upsert" || c.kind !== "file") return c;
    const data = { ...(c.data as Record<string, unknown>) };
    delete data.peaks;
    delete data.analysis;
    return { ...c, data };
  });
}

/* ──────────────────────────────── merging ──────────────────────────────── */

export interface MergeResult {
  doc: ProjectDoc;
  /** how many changes were actually applied, as opposed to rejected as stale */
  applied: number;
  rejected: number;
}

/**
 * Apply a remote change set, mutating `log` with the accepted writes.
 *
 * Returns a new document — the store replaces its document wholesale, and mutating in
 * place would break React's change detection.
 */
export function mergeChangeSet(
  doc: ProjectDoc,
  set: ChangeSet,
  log: WriteLog,
): MergeResult {
  const next: ProjectDoc = structuredClone(doc);
  const record: WriteRecord = { clock: set.clock, peerId: set.peerId };
  let applied = 0;
  let rejected = 0;

  const lists: Record<EntityKind, { id: string }[]> = {
    track: next.tracks,
    clip: next.clips,
    section: next.sections,
    marker: next.markers,
    file: next.files,
  };

  for (const change of set.changes) {
    const key = changeKey(change);
    if (!wins(record, log.get(key))) {
      rejected++;
      continue;
    }
    log.set(key, record);
    applied++;

    if (change.op === "scalar") {
      (next as unknown as Record<string, unknown>)[change.key] = structuredClone(change.value);
      continue;
    }

    const list = lists[change.kind];
    const index = list.findIndex((e) => e.id === change.id);

    if (change.op === "delete") {
      if (index >= 0) list.splice(index, 1);
      continue;
    }

    const incoming = structuredClone(change.data) as { id: string; peaks?: unknown };
    if (index >= 0) {
      // keep locally-derived data the sender stripped
      const existing = list[index] as { peaks?: unknown; analysis?: unknown };
      if (change.kind === "file") {
        const merged = incoming as { peaks?: unknown; analysis?: unknown };
        if (merged.peaks === undefined) merged.peaks = existing.peaks ?? null;
        if (merged.analysis === undefined) merged.analysis = existing.analysis ?? null;
      }
      list[index] = incoming;
    } else {
      if (change.kind === "file") {
        const f = incoming as { peaks?: unknown; analysis?: unknown };
        f.peaks ??= null;
        f.analysis ??= null;
      }
      list.push(incoming);
    }
  }

  // deleting a track remotely must not leave orphaned clips or dangling routing
  repairReferences(next);

  next.tracks.sort((a, b) => a.order - b.order);
  next.sections.sort((a, b) => a.start - b.start);
  next.markers.sort((a, b) => a.time - b.time);
  next.updatedAt = Date.now();

  return { doc: next, applied, rejected };
}

/**
 * Restore invariants a partial merge can break.
 *
 * Two peers can concurrently delete a bus and add a send to it; whichever order the
 * changes arrive in, the result must still be a document the audio graph can build.
 */
export function repairReferences(doc: ProjectDoc): void {
  const trackIds = new Set(doc.tracks.map((t) => t.id));
  doc.clips = doc.clips.filter((c) => trackIds.has(c.trackId));

  for (const track of doc.tracks) {
    if (track.outputId && track.outputId !== "master" && !trackIds.has(track.outputId)) {
      track.outputId = "master";
    }
    track.sends = track.sends.filter((s) => trackIds.has(s.targetTrackId));
  }
}

/** Lamport clock: max(local, remote) + 1 on receive, +1 on send. */
export function tickClock(local: number, remote?: number): number {
  return Math.max(local, remote ?? 0) + 1;
}
