/**
 * Verification harness for collaborative merge semantics.
 *
 * Run: node scripts/verify-collab.ts
 *
 * The property that matters is convergence: two peers applying the same set of changes
 * in *different orders* must end up with identical documents. That is what these checks
 * simulate — two in-memory peers exchanging change sets out of order — plus the
 * invariants a partial merge can break (orphaned clips, dangling routing).
 */

import { createProject } from "../src/lib/project.ts";
import {
  changeKey,
  diffDocs,
  forWire,
  mergeChangeSet,
  repairReferences,
  tickClock,
  wins,
  type ChangeSet,
  type WriteLog,
} from "../src/lib/collab/ops.ts";
import type { AudioClip, ProjectDoc } from "../src/lib/types.ts";

let failures = 0;
let checks = 0;

function assert(name: string, ok: boolean, detail = "") {
  checks++;
  console.log(`  ${ok ? "pass" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

/** Compare documents ignoring fields that legitimately differ per peer. */
function canonical(doc: ProjectDoc): string {
  return JSON.stringify(
    {
      name: doc.name,
      bpm: doc.bpm,
      keyTonic: doc.keyTonic,
      keyMode: doc.keyMode,
      masterVolume: doc.masterVolume,
      tracks: [...doc.tracks]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((t) => ({ ...t })),
      clips: [...doc.clips].sort((a, b) => a.id.localeCompare(b.id)),
      sections: [...doc.sections].sort((a, b) => a.id.localeCompare(b.id)),
      markers: [...doc.markers].sort((a, b) => a.id.localeCompare(b.id)),
    },
    (k, v) => (k === "peaks" ? undefined : v),
  );
}

function base(): ProjectDoc {
  const doc = createProject({ name: "Collab", template: "song", bpm: 120 });
  const track = doc.tracks[0];
  const clip: AudioClip = {
    id: "clp_1",
    kind: "audio",
    trackId: track.id,
    fileId: "aud_1",
    name: "Take",
    start: 0,
    duration: 4,
    offset: 0,
    gain: 1,
    fadeIn: 0,
    fadeOut: 0,
    muted: false,
    loop: false,
    playbackRate: 1,
    reversed: false,
  };
  doc.clips.push(clip);
  return doc;
}

/** A peer: a document, a Lamport clock and a write log. */
class Peer {
  doc: ProjectDoc;
  clock = 0;
  log: WriteLog = new Map();

  id: string;

  constructor(id: string, doc: ProjectDoc) {
    this.id = id;
    this.doc = structuredClone(doc);
  }

  /** Make a local edit and produce the change set to broadcast. */
  edit(label: string, recipe: (d: ProjectDoc) => void): ChangeSet {
    const prev = structuredClone(this.doc);
    recipe(this.doc);
    this.clock = tickClock(this.clock);
    const changes = forWire(diffDocs(prev, this.doc));
    for (const c of changes) {
      this.log.set(changeKey(c), { clock: this.clock, peerId: this.id });
    }
    return { clock: this.clock, peerId: this.id, projectId: this.doc.id, label, changes };
  }

  receive(set: ChangeSet) {
    this.clock = tickClock(this.clock, set.clock);
    const result = mergeChangeSet(this.doc, set, this.log);
    this.doc = result.doc;
    return result;
  }
}

/* ── 1. Clock comparison ──────────────────────────────────────────────── */

console.log("\nLamport ordering");
{
  assert("a higher clock wins", wins({ clock: 5, peerId: "a" }, { clock: 4, peerId: "z" }));
  assert("a lower clock loses", !wins({ clock: 3, peerId: "z" }, { clock: 4, peerId: "a" }));
  assert("no prior write always wins", wins({ clock: 1, peerId: "a" }, undefined));
  assert(
    "equal clocks are broken by peer id, consistently",
    wins({ clock: 4, peerId: "b" }, { clock: 4, peerId: "a" }) &&
      !wins({ clock: 4, peerId: "a" }, { clock: 4, peerId: "b" }),
  );
  assert("tickClock advances past a remote clock", tickClock(2, 9) === 10, `${tickClock(2, 9)}`);
}

/* ── 2. Diff detects real changes only ────────────────────────────────── */

console.log("\nChange detection");
{
  const doc = base();
  assert("an unchanged document produces no changes", diffDocs(doc, structuredClone(doc)).length === 0);

  const moved = structuredClone(doc);
  moved.clips[0].start = 8;
  const changes = diffDocs(doc, moved);
  assert("moving a clip produces exactly one change", changes.length === 1, `${changes.length}`);
  assert("that change is a clip upsert", changes[0].op === "upsert" && changes[0].kind === "clip");

  const renamed = structuredClone(doc);
  renamed.name = "New name";
  renamed.bpm = 128;
  const scalars = diffDocs(doc, renamed);
  assert("scalar edits are detected", scalars.length === 2, `${scalars.length}`);
  assert("scalars are reported as scalar ops", scalars.every((c) => c.op === "scalar"));

  const deleted = structuredClone(doc);
  deleted.clips = [];
  const dels = diffDocs(doc, deleted);
  assert("deleting a clip produces a delete op", dels.length === 1 && dels[0].op === "delete");

  // peak data must not travel: it is large and identical everywhere
  const withPeaks = structuredClone(doc);
  withPeaks.files.push({
    id: "aud_1", name: "a.wav", mimeType: "audio/wav", byteLength: 1, duration: 1,
    sampleRate: 48000, channels: 2,
    peaks: { levels: [128], data: ["AAAA"], channels: 2 }, analysis: null, createdAt: 0,
  });
  const wire = forWire(diffDocs(doc, withPeaks));
  const fileChange = wire.find((c) => c.op === "upsert" && c.kind === "file");
  assert(
    "peak data is stripped before sending",
    !!fileChange && (fileChange as { data: { peaks?: unknown } }).data.peaks === undefined,
  );
}

/* ── 3. Convergence under reordering ──────────────────────────────────── */

console.log("\nConvergence");
{
  const start = base();
  const a = new Peer("peer-a", start);
  const b = new Peer("peer-b", start);

  // concurrent edits to DIFFERENT entities — both must survive on both peers
  const editA = a.edit("move clip", (d) => {
    d.clips[0].start = 12;
  });
  const editB = b.edit("rename track", (d) => {
    d.tracks[1].name = "Renamed by B";
  });

  // deliver in opposite orders
  a.receive(editB);
  b.receive(editA);

  assert("both peers converge", canonical(a.doc) === canonical(b.doc));
  assert("A's edit survived on B", b.doc.clips[0].start === 12, `${b.doc.clips[0].start}`);
  assert("B's edit survived on A", a.doc.tracks[1].name === "Renamed by B", a.doc.tracks[1].name);
}

{
  // a three-way exchange delivered in different orders to each peer
  const start = base();
  const a = new Peer("peer-a", start);
  const b = new Peer("peer-b", start);
  const c = new Peer("peer-c", start);

  const e1 = a.edit("bpm", (d) => {
    d.bpm = 140;
  });
  const e2 = b.edit("add section", (d) => {
    d.sections.push({ id: "sec_1", name: "Chorus", start: 8, end: 16, color: "#fff" });
  });
  const e3 = c.edit("gain", (d) => {
    d.tracks[0].volume = 0.5;
  });

  // every peer sees the other two in a different order
  a.receive(e2); a.receive(e3);
  b.receive(e3); b.receive(e1);
  c.receive(e1); c.receive(e2);

  assert("three peers converge under different delivery orders",
    canonical(a.doc) === canonical(b.doc) && canonical(b.doc) === canonical(c.doc));
  assert("every edit survived", a.doc.bpm === 140 && a.doc.sections.length === 1 && a.doc.tracks[0].volume === 0.5);
}

/* ── 4. Conflicting edits to the SAME entity ──────────────────────────── */

console.log("\nConflict on one entity");
{
  const start = base();
  const a = new Peer("peer-a", start);
  const b = new Peer("peer-b", start);

  // both move the same clip at the same logical time
  const editA = a.edit("move", (d) => {
    d.clips[0].start = 5;
  });
  const editB = b.edit("move", (d) => {
    d.clips[0].start = 9;
  });

  a.receive(editB);
  b.receive(editA);

  assert("conflicting edits still converge", canonical(a.doc) === canonical(b.doc));
  assert(
    "the winner is deterministic (higher peer id at equal clocks)",
    a.doc.clips[0].start === 9 && b.doc.clips[0].start === 9,
    `a=${a.doc.clips[0].start} b=${b.doc.clips[0].start}`,
  );
}

{
  // a stale change must not clobber a newer one
  const start = base();
  const a = new Peer("peer-a", start);
  a.clock = 10;
  const fresh = a.edit("recent", (d) => {
    d.bpm = 150;
  });
  const stale: ChangeSet = {
    clock: 2,
    peerId: "peer-z",
    projectId: a.doc.id,
    label: "stale",
    changes: [{ op: "scalar", key: "bpm", value: 90 }],
  };
  const result = a.receive(stale);
  assert("a stale change is rejected", result.rejected === 1 && result.applied === 0);
  assert("the newer value survives", a.doc.bpm === 150, `${a.doc.bpm}`);
  void fresh;
}

/* ── 5. Invariants survive partial merges ─────────────────────────────── */

console.log("\nInvariant repair");
{
  const start = base();
  const a = new Peer("peer-a", start);
  const b = new Peer("peer-b", start);

  const busId = start.tracks.find((t) => t.kind === "bus")!.id;

  // A deletes the bus; B concurrently routes a track into it
  const delBus = a.edit("delete bus", (d) => {
    d.tracks = d.tracks.filter((t) => t.id !== busId);
  });
  const addSend = b.edit("add send", (d) => {
    d.tracks[0].sends.push({ id: "snd_x", targetTrackId: busId, amount: 0.3, preFader: false });
  });

  a.receive(addSend);
  b.receive(delBus);

  assert("peers converge after a conflicting delete", canonical(a.doc) === canonical(b.doc));
  assert(
    "no send points at the deleted bus",
    a.doc.tracks.every((t) => t.sends.every((s) => s.targetTrackId !== busId)) &&
      b.doc.tracks.every((t) => t.sends.every((s) => s.targetTrackId !== busId)),
  );
  assert(
    "no track routes to the deleted bus",
    a.doc.tracks.every((t) => t.outputId === "master" || a.doc.tracks.some((x) => x.id === t.outputId)),
  );
}

{
  // clips whose track vanished must not linger — the audio graph cannot build them
  const doc = base();
  doc.tracks = doc.tracks.filter((t) => t.id !== doc.clips[0].trackId);
  repairReferences(doc);
  assert("orphaned clips are removed", doc.clips.length === 0);
}

/* ── 6. Idempotence ───────────────────────────────────────────────────── */

console.log("\nIdempotence");
{
  const start = base();
  const a = new Peer("peer-a", start);
  const b = new Peer("peer-b", start);
  const edit = a.edit("move", (d) => {
    d.clips[0].start = 3;
  });

  b.receive(edit);
  const snapshot = canonical(b.doc);
  const second = b.receive(edit); // duplicate delivery, as a reconnect would cause

  assert("re-delivering the same change set changes nothing", canonical(b.doc) === snapshot);
  assert("the duplicate is reported as rejected", second.applied === 0, `applied ${second.applied}`);
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
