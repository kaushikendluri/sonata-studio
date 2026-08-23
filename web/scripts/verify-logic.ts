/**
 * Verification harness for the editing operations and the AI safety pipeline.
 *
 * Run with:  node --import ./scripts/alias-hook.mjs scripts/verify-logic.ts
 *
 * These cover the two places where a bug is expensive:
 *   - edit operations, because they mutate the user's project
 *   - the AI validator, because it is the only thing standing between a model's
 *     output and the user's work
 */

import { createProject, docDuration } from "../src/lib/project.ts";
import * as ops from "../src/lib/edit/operations.ts";
import { validateAction } from "../src/lib/ai/validator.ts";
import { applyAction } from "../src/lib/ai/executor.ts";
import { snapshotDoc, restoreDoc } from "../src/lib/persistence/snapshot.ts";
import { createEffect } from "../src/lib/audio/effects.ts";
import { generateChords, generateDrums, keyPitchClasses } from "../src/lib/music/theory.ts";
import { embeddingFromAnalysis, parseQuery, searchSamples } from "../src/lib/samples/embedding.ts";
import type { AudioClip, MidiClip, ProjectDoc } from "../src/lib/types.ts";

let failures = 0;
let checks = 0;

function assert(name: string, condition: boolean, detail = "") {
  checks++;
  console.log(`  ${condition ? "pass" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures++;
}

function near(name: string, actual: number, expected: number, tol = 1e-6) {
  assert(name, Math.abs(actual - expected) <= tol, `${actual} vs ${expected}`);
}

function makeProject(): ProjectDoc {
  const doc = createProject({ name: "Test", template: "blank", bpm: 120 });
  doc.files.push({
    id: "aud_1",
    name: "take.wav",
    mimeType: "audio/wav",
    byteLength: 1000,
    duration: 20,
    sampleRate: 48000,
    channels: 2,
    peaks: null,
    analysis: null,
    createdAt: Date.now(),
  });
  const audioTrack = doc.tracks[0];
  const clip: AudioClip = {
    id: "clp_1",
    kind: "audio",
    trackId: audioTrack.id,
    fileId: "aud_1",
    name: "Take 1",
    start: 4,
    duration: 8,
    offset: 2,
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

/* ── 1. Clip editing ──────────────────────────────────────────────────── */

console.log("\nClip editing");
{
  const doc = makeProject();
  const rightId = ops.splitClip(doc, "clp_1", 8);
  assert("split produces two clips", doc.clips.length === 2);
  const left = doc.clips.find((c) => c.id === "clp_1") as AudioClip;
  const right = doc.clips.find((c) => c.id === rightId) as AudioClip;
  near("left half keeps its start", left.start, 4);
  near("left half is 4 s long", left.duration, 4);
  near("right half starts at the split", right.start, 8);
  near("right half is 4 s long", right.duration, 4);
  // the critical one: the audio under the right half must not slide
  near("right half advances its source offset", right.offset, 6);

  assert("a split outside the clip is refused", ops.splitClip(doc, "clp_1", 100) === null);
  assert("a split at the clip edge is refused", ops.splitClip(doc, "clp_1", 4) === null);
}

{
  const doc = makeProject();
  ops.trimClip(doc, "clp_1", "start", 6);
  const c = doc.clips[0] as AudioClip;
  near("trimming the head moves start", c.start, 6);
  near("trimming the head shortens the clip", c.duration, 6);
  near("trimming the head advances the source offset", c.offset, 4);

  // must not be able to trim past the head of the source file
  const doc2 = makeProject();
  ops.trimClip(doc2, "clp_1", "start", 0);
  const c2 = doc2.clips[0] as AudioClip;
  assert("cannot trim before the start of the source audio", c2.offset >= 0, `offset ${c2.offset}`);
  near("clamped to where the source begins", c2.start, 2);
}

{
  const doc = makeProject();
  ops.trimClip(doc, "clp_1", "end", 100);
  near("trimming the tail extends duration", (doc.clips[0] as AudioClip).duration, 96);
  ops.trimClip(doc, "clp_1", "end", 0);
  assert("end trim cannot invert the clip", doc.clips[0].duration > 0, `${doc.clips[0].duration}`);
}

{
  const doc = makeProject();
  ops.moveClip(doc, "clp_1", -100);
  near("clips cannot be dragged before zero", doc.clips[0].start, 0);
}

{
  const doc = makeProject();
  ops.setClipFade(doc, "clp_1", "in", 5);
  ops.setClipFade(doc, "clp_1", "out", 5);
  const c = doc.clips[0];
  assert("overlapping fades are clamped", c.fadeIn + c.fadeOut <= c.duration, `${c.fadeIn}+${c.fadeOut} vs ${c.duration}`);
}

{
  const doc = makeProject();
  ops.loopClip(doc, "clp_1", 3);
  assert("repeat creates 3 more clips", doc.clips.length === 4);
  const starts = doc.clips.map((c) => c.start).sort((a, b) => a - b);
  assert("repeats are laid end to end", starts.join(",") === "4,12,20,28", starts.join(","));
}

{
  const doc = makeProject();
  ops.stretchClip(doc, "clp_1", 2); // half speed
  const c = doc.clips[0] as AudioClip;
  near("half speed doubles the clip length", c.duration, 16);
  near("half speed halves the playback rate", c.playbackRate, 0.5);
}

/* ── 2. Range duplication ─────────────────────────────────────────────── */

console.log("\nRange duplication");
{
  const doc = makeProject();
  // clip spans 4-12; duplicate 6-10 → copy should be 4 s long starting at 10
  const created = ops.duplicateRange(doc, 6, 10, null);
  assert("duplicating a range creates a clip", created.length === 1);
  const copy = doc.clips.find((c) => c.id === created[0]) as AudioClip;
  near("copy starts one range-length later", copy.start, 10);
  near("copy is clamped to the range length", copy.duration, 4);
  near("copy's source offset follows the clamp", copy.offset, 4);
}

/* ── 3. MIDI ──────────────────────────────────────────────────────────── */

console.log("\nMIDI editing");
{
  const doc = createProject({ name: "M", template: "beat", bpm: 120 });
  const midiTrack = doc.tracks.find((t) => t.kind === "midi")!;
  const clip: MidiClip = {
    id: "clp_m",
    kind: "midi",
    trackId: midiTrack.id,
    name: "Pattern",
    start: 0,
    duration: 4,
    gain: 1,
    fadeIn: 0,
    fadeOut: 0,
    muted: false,
    loop: false,
    notes: [],
  };
  doc.clips.push(clip);

  ops.addNote(doc, "clp_m", { start: 0.27, duration: 0.4, pitch: 60, velocity: 100 });
  ops.addNote(doc, "clp_m", { start: 0.74, duration: 0.4, pitch: 64, velocity: 90 });
  assert("notes are added", (doc.clips[0] as MidiClip).notes.length === 2);

  ops.quantizeNotes(doc, "clp_m", null, 4, 1); // 1/4 of a beat = 0.125 s at 120 BPM
  const notes = (doc.clips[0] as MidiClip).notes;
  const step = 0.5 / 4;
  for (const n of notes) {
    const off = Math.abs(n.start / step - Math.round(n.start / step));
    assert(`note at ${n.start.toFixed(3)} lands on the grid`, off < 1e-6, `${off}`);
  }

  ops.transposeNotes(doc, "clp_m", null, 12);
  assert("transpose raises every pitch an octave", notes.every((n) => n.pitch === 72 || n.pitch === 76),
    notes.map((n) => n.pitch).join(","));

  ops.transposeNotes(doc, "clp_m", null, 120);
  assert("transpose clamps to the MIDI range", notes.every((n) => n.pitch <= 127),
    notes.map((n) => n.pitch).join(","));

  // a note past the clip end must extend the clip, not be silently unplayable
  ops.addNote(doc, "clp_m", { start: 10, duration: 1, pitch: 60, velocity: 100 });
  assert("clip grows to contain its notes", doc.clips[0].duration >= 11, `${doc.clips[0].duration}`);
}

/* ── 4. Track deletion repairs routing ────────────────────────────────── */

console.log("\nTrack removal");
{
  const doc = createProject({ name: "R", template: "song", bpm: 100 });
  const bus = doc.tracks.find((t) => t.kind === "bus")!;
  const routed = doc.tracks.filter((t) => t.outputId === bus.id);
  assert("template routes tracks into the bus", routed.length > 0, `${routed.length} tracks`);

  ops.deleteTrack(doc, bus.id);
  assert("bus is gone", !doc.tracks.some((t) => t.id === bus.id));
  assert(
    "orphaned tracks fall back to master",
    doc.tracks.every((t) => t.outputId === "master"),
    doc.tracks.map((t) => t.outputId).join(","),
  );
  assert(
    "dangling sends are removed",
    doc.tracks.every((t) => !t.sends.some((s) => s.targetTrackId === bus.id)),
  );
  assert("track order stays contiguous", doc.tracks.every((t, i) => t.order === i));
}

/* ── 5. Undo snapshots ────────────────────────────────────────────────── */

console.log("\nUndo snapshots");
{
  const doc = makeProject();
  doc.files[0].peaks = { levels: [128], data: ["AAAA"], channels: 2 };

  const snap = snapshotDoc(doc);
  assert("snapshots strip the peak pyramid", snap.files[0].peaks === null);
  assert("snapshot is an independent copy", snap.clips !== doc.clips);

  // mutate the live doc, then restore
  doc.clips[0].start = 99;
  const restored = restoreDoc(snap, doc);
  near("restore brings back the old position", restored.clips[0].start, 4);
  assert(
    "restore re-attaches peaks from the live document",
    restored.files[0].peaks !== null,
    JSON.stringify(restored.files[0].peaks),
  );
}

/* ── 6. AI validator ──────────────────────────────────────────────────── */

console.log("\nAI safety validator");
{
  const doc = createProject({ name: "V", template: "song", bpm: 110 });
  const vocal = doc.tracks.find((t) => t.role === "vocal")!;
  const bus = doc.tracks.find((t) => t.kind === "bus")!;
  const drums = doc.tracks.find((t) => t.role === "drums")!;

  // unknown action shape
  assert(
    "rejects an unknown action type",
    validateAction(doc, { type: "launch_missiles" }).ok === false,
  );
  assert("rejects a non-object", validateAction(doc, "hello").ok === false);
  assert("rejects null", validateAction(doc, null).ok === false);

  // nonexistent entity
  const ghost = validateAction(doc, { type: "adjust_gain", trackId: "trk_nope", deltaDb: -2 });
  assert("rejects gain on a nonexistent track", ghost.ok === false,
    ghost.ok ? "" : ghost.reason);

  // out-of-range clamping
  const loud = validateAction(doc, { type: "adjust_gain", trackId: vocal.id, absoluteDb: 200 });
  assert("accepts an extreme gain but clamps it", loud.ok === true);
  if (loud.ok) {
    const action = loud.action as { absoluteDb: number };
    assert("gain clamped to +12 dB", action.absoluteDb === 12, `${action.absoluteDb}`);
    assert("clamping is reported as a warning", loud.warnings.length > 0, loud.warnings.join("; "));
  }

  const pan = validateAction(doc, { type: "adjust_pan", trackId: vocal.id, value: -9 });
  assert("pan clamped to -1", pan.ok === true && (pan.action as { value: number }).value === -1);

  // routing cycle
  const cycle = validateAction(doc, {
    type: "add_send",
    trackId: bus.id,
    targetTrackId: bus.id,
    amount: 0.5,
  });
  assert("refuses a track sending to itself", cycle.ok === false, cycle.ok ? "" : cycle.reason);

  const toNonBus = validateAction(doc, {
    type: "add_send",
    trackId: vocal.id,
    targetTrackId: drums.id,
    amount: 0.3,
  });
  assert("refuses a send to a non-bus track", toNonBus.ok === false, toNonBus.ok ? "" : toNonBus.reason);

  // cross-kind MIDI
  const wrongKind = validateAction(doc, {
    type: "create_midi",
    trackId: vocal.id,
    start: 0,
    duration: 2,
    notes: [{ start: 0, duration: 1, pitch: 60, velocity: 90 }],
  });
  assert("refuses MIDI on an audio track", wrongKind.ok === false, wrongKind.ok ? "" : wrongKind.reason);

  // MIDI note sanitation
  const midiTrack = doc.tracks.find((t) => t.kind === "midi")!;
  const dirty = validateAction(doc, {
    type: "create_midi",
    trackId: midiTrack.id,
    start: -5,
    duration: 1,
    notes: [
      { start: -1, duration: 0, pitch: 999, velocity: 999 },
      { start: 0, duration: 4, pitch: 60, velocity: 90 },
    ],
  });
  assert("accepts MIDI after sanitising it", dirty.ok === true, dirty.ok ? "" : dirty.reason);
  if (dirty.ok) {
    const a = dirty.action as { start: number; duration: number; notes: { pitch: number; velocity: number; start: number }[] };
    assert("negative clip start clamped", a.start === 0, `${a.start}`);
    assert("pitch clamped to 0-127", a.notes.every((n) => n.pitch <= 127), a.notes.map((n) => n.pitch).join(","));
    assert("velocity clamped to 1-127", a.notes.every((n) => n.velocity <= 127 && n.velocity >= 1), "");
    assert("negative note start clamped", a.notes.every((n) => n.start >= 0), "");
    assert("clip lengthened to fit the longest note", a.duration >= 4, `${a.duration}`);
  }

  // effect parameters
  const eq = createEffect("eq");
  vocal.effects.push(eq);
  const badParam = validateAction(doc, {
    type: "modify_effect",
    trackId: vocal.id,
    effectId: eq.id,
    params: { midGain: 500, nonsense: 3, lowType: "not-a-filter" },
  });
  assert("accepts the valid part of an effect edit", badParam.ok === true, badParam.ok ? "" : badParam.reason);
  if (badParam.ok) {
    const p = (badParam.action as { params: Record<string, unknown> }).params;
    assert("out-of-range gain clamped to +18", p.midGain === 18, `${p.midGain}`);
    assert("unknown parameter dropped", !("nonsense" in p));
    assert("invalid enum value dropped", !("lowType" in p));
  }

  const missingFx = validateAction(doc, {
    type: "modify_effect",
    trackId: vocal.id,
    effectId: "fx_ghost",
    params: { midGain: 3 },
  });
  assert("refuses to modify a nonexistent effect", missingFx.ok === false);

  // tempo
  const tempo = validateAction(doc, { type: "set_tempo", bpm: 9999 });
  assert("tempo clamped to 300", tempo.ok === true && (tempo.action as { bpm: number }).bpm === 300);

  const key = validateAction(doc, { type: "set_key", tonic: 40, mode: "major" });
  assert("refuses an out-of-range key tonic", key.ok === false);

  // destructive actions are flagged as such
  const del = validateAction(doc, { type: "delete_track", trackId: vocal.id });
  assert("delete_track is marked destructive", del.ok === true && del.risk === "destructive");

  // human-readable summary
  const gain = validateAction(doc, { type: "adjust_gain", trackId: vocal.id, deltaDb: -2 });
  assert(
    "produces a human summary naming the track",
    gain.ok === true && gain.summary.includes(vocal.name) && /2\.0 dB/.test(gain.summary),
    gain.ok ? gain.summary : "",
  );
}

/* ── 7. Executor round-trip ───────────────────────────────────────────── */

console.log("\nAI executor");
{
  const doc = createProject({ name: "E", template: "song", bpm: 110 });
  const bass = doc.tracks.find((t) => t.role === "bass")!;
  const before = 20 * Math.log10(bass.volume);

  const v = validateAction(doc, { type: "adjust_gain", trackId: bass.id, deltaDb: -2 });
  assert("gain action validates", v.ok === true);
  if (v.ok) {
    applyAction(doc, v.action);
    const after = 20 * Math.log10(doc.tracks.find((t) => t.id === bass.id)!.volume);
    near("applying -2 dB actually lowers the fader by 2 dB", after, before - 2, 0.01);
  }

  const addFx = validateAction(doc, {
    type: "add_effect",
    trackId: bass.id,
    effect: "eq",
    params: { lowGain: -3 },
  });
  if (addFx.ok) {
    applyAction(doc, addFx.action);
    const track = doc.tracks.find((t) => t.id === bass.id)!;
    assert("effect is added to the chain", track.effects.length === 1);
    assert("supplied parameters are applied", track.effects[0].params.lowGain === -3,
      `${track.effects[0].params.lowGain}`);
    assert("unsupplied parameters keep their defaults", track.effects[0].params.midFreq === 1000);
  }

  const section = validateAction(doc, { type: "create_section", name: "Chorus", start: 30, end: 60 });
  if (section.ok) {
    applyAction(doc, section.action);
    assert("section is created", doc.sections.length === 1 && doc.sections[0].name === "Chorus");
    near("project duration reflects the new section", docDuration(doc), 60);
  }
}

/* ── 8. Generation stays in key and in time ───────────────────────────── */

console.log("\nGeneration");
{
  // F# minor
  const opts = {
    bpm: 140,
    beatsPerBar: 4,
    bars: 8,
    tonic: 6,
    mode: "minor" as const,
    prompt: "dark",
    seed: 12345,
  };
  const chords = generateChords(opts);
  const allowed = new Set(keyPitchClasses(6, "minor"));
  assert(
    "generated chords are diatonic to F# minor",
    chords.notes.every((n) => allowed.has(((n.pitch % 12) + 12) % 12)),
    chords.notes.map((n) => n.pitch % 12).join(","),
  );
  const barLen = (60 / 140) * 4;
  assert(
    "generated notes stay inside the requested 8 bars",
    chords.notes.every((n) => n.start + n.duration <= 8 * barLen + 0.001),
  );
  assert("chord generation produces notes", chords.notes.length > 0, `${chords.notes.length} notes`);

  const drums = generateDrums({ ...opts, prompt: "four on the floor" });
  const kicks = drums.notes.filter((n) => n.pitch === 36);
  assert(
    "four-on-the-floor puts a kick on every beat",
    kicks.length >= 8 * 4,
    `${kicks.length} kicks over 8 bars`,
  );
  assert(
    "drum velocities are legal MIDI",
    drums.notes.every((n) => n.velocity >= 1 && n.velocity <= 127),
  );

  // determinism
  const a = generateChords({ ...opts, seed: 7 });
  const b = generateChords({ ...opts, seed: 7 });
  assert(
    "the same seed produces the same notes",
    JSON.stringify(a.notes) === JSON.stringify(b.notes),
  );
}

/* ── 9. Sample search ─────────────────────────────────────────────────── */

console.log("\nSample search");
{
  const q = parseQuery("dark punchy 808 at 140 bpm in F# minor under 2s");
  assert("parses the tempo constraint", q.bpm === 140, `${q.bpm}`);
  assert("parses the key constraint", q.keyTonic === 6 && q.keyMode === "minor",
    `${q.keyTonic} ${q.keyMode}`);
  assert("parses a duration constraint", q.maxDuration === 2, `${q.maxDuration}`);
  assert("reports which terms it understood", q.matchedTerms.length >= 3, q.matchedTerms.join(","));

  // build two synthetic descriptor records: one genuinely dark+punchy, one bright+sustained
  const mkAnalysis = (bandDb: number[], crest: number, silence: number) => ({
    analyzedAt: 0,
    lufsIntegrated: -14,
    lufsShortTermMax: -12,
    truePeakDb: -1,
    peakDb: -1,
    rmsDb: -1 - crest,
    loudnessRangeLu: 5,
    crestFactorDb: crest,
    clippedSampleRatio: 0,
    stereoCorrelation: 1,
    spectrum: [
      31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250,
      1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000,
    ].map((hz, i) => ({ centerHz: hz, db: bandDb[Math.min(bandDb.length - 1, Math.floor(i / 3.5))] })),
    energyCurve: new Array(30).fill(-20),
    energyCurveHz: 20,
    tempo: null,
    key: null,
    silenceRatio: silence,
  });

  const dark = mkAnalysis([-6, -8, -20, -35, -45, -55, -65, -75], 18, 0.1);
  const bright = mkAnalysis([-60, -50, -40, -25, -15, -8, -6, -6], 5, 0.1);

  const samples = [
    {
      id: "s1", name: "Deep 808", fileId: "f1", source: "user" as const, tags: ["808"],
      category: "drums-low", bpm: 140, keyTonic: 6, keyMode: "minor" as const, duration: 1.2,
      embedding: embeddingFromAnalysis(dark), createdAt: 0,
    },
    {
      id: "s2", name: "Air Shaker", fileId: "f2", source: "user" as const, tags: ["perc"],
      category: "drums-high", bpm: null, keyTonic: null, keyMode: null, duration: 0.4,
      embedding: embeddingFromAnalysis(bright), createdAt: 0,
    },
  ];

  const { hits } = searchSamples(samples, "dark punchy 808");
  assert("dark punchy query ranks the dark sample first", hits[0]?.sample.id === "s1",
    hits.map((h) => `${h.sample.name}:${h.score.toFixed(2)}`).join(", "));
  assert("every hit explains why it matched", hits.every((h) => h.reasons.length > 0));

  const bright2 = searchSamples(samples, "bright airy hat");
  assert("bright query ranks the bright sample first", bright2.hits[0]?.sample.id === "s2",
    bright2.hits.map((h) => `${h.sample.name}:${h.score.toFixed(2)}`).join(", "));
}

/* ── summary ──────────────────────────────────────────────────────────── */

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
