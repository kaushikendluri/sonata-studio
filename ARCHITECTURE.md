# Architecture

This document covers the decisions that shaped the codebase, why the alternatives were
rejected, and what is genuinely not built yet.

---

## 1. The central constraint

The product claim is "an AI producer that understands your project". The failure mode that
would make that claim worthless is an assistant that produces confident, plausible,
invented numbers — "your 300 Hz build-up is about 6 dB" when nothing measured 300 Hz.

So the constraint is: **no number reaches the user unless it was measured from their
audio.** Everything else follows from that.

It is enforced structurally rather than by asking nicely:

```
audio ──► offline render ──► DSP measurement ──► RangeMeasurement ──► reasoning ──► UI
                                                  (nullable fields)
```

The reasoning layer receives `RangeMeasurement` objects and can only put those values into
a `Finding`. Where a measurement could not be taken, the field is `null` and carries a
`note` explaining why — a 200 ms range has no integrated loudness because BS.1770's gate
needs a 400 ms block, and the UI renders that as "unavailable", not as a dash that could be
mistaken for zero.

The same discipline is imposed on the remote provider through `server/app/prompts.py`, but
prompts are persuasion, not enforcement. The real guarantee is that measurement happens in
the browser, where the audio is, and is sent *to* the model as data — the model is never
asked to produce a measurement, only to interpret one.

### Confidence has to be able to say no

Two detectors initially violated this in a subtle way. Tempo confidence was a z-score of
the autocorrelation peak — a purely *relative* measure — so a sustained tone with no beat
at all scored 34%, because autocorrelating its near-zero onset envelope still produces a
statistically sharp peak. Key confidence had the same shape of bug: white noise scored 57%
because its chroma, while nearly flat, still correlated with *some* key by chance.

Both were fixed by adding an absolute term:

- **Tempo** is gated on the *impulsiveness* of the onset envelope — what fraction of its
  energy sits in the top 5% of frames. A click train concentrates its flux; a steady tone
  spreads a tiny residual evenly. Steady tone now scores 21%, below the UI's threshold.
- **Key** is gated on *tonalness* — `1 − entropy(chroma)/log(12)`. A flat chroma scores 0
  regardless of how well it happens to correlate. White noise now scores 3%.

These were found by the verification harness, not by inspection. That is the argument for
having one.

---

## 2. Data model

`ProjectDoc` (`web/src/lib/types.ts`) is the single persisted, undoable, AI-visible
representation of a project. Rules:

- **Plain JSON.** No class instances, no `AudioBuffer`s, no DOM references. It must be
  `structuredClone`-able, because undo and version history depend on cloning it.
- **Binary audio lives elsewhere**, in an IndexedDB blob store keyed by `AudioFile.id`.
  Otherwise every undo entry would carry megabytes of PCM.
- **Transient state is not in it.** Playhead position, meter levels, and selection live in
  the Zustand store outside the document. This is why moving a fader doesn't create an undo
  entry, and why playback doesn't mark the project dirty.
- **Time is in seconds**, not bars. Bars are derived. This keeps clip edits stable when
  tempo changes and leaves room for a real tempo map later without migrating every clip.

### Snapshots are not naive clones

`structuredClone(doc)` would be wrong for undo. The peak pyramid for one 3-minute stereo
file is roughly 500 KB of base64; a 100-entry undo stack would cost ~50 MB per file.

Peaks are derived from immutable audio and can never change, so `snapshotDoc()` strips them
and `restoreDoc()` re-attaches them from the live document by file id. Version history uses
the same pair, which also keeps IndexedDB small.

### Mutation discipline

The store exposes three paths, and picking the right one is what keeps the UI responsive:

| Path | Clones | Undo entry | Re-schedules audio | For |
|---|---|---|---|---|
| `mutate()` | full | yes | yes | structural edits |
| `mutateLive()` | shallow | no | no | continuous gestures |
| `commitLive()` | — | one, for the whole gesture | — | gesture end |

Dragging a fader runs `mutateLive` on every mouse-move and `commitLive` once on release —
one undo entry for the drag, not two hundred, and no re-scheduling of the transport
mid-gesture.

---

## 3. Audio engine

### Scheduling model

Playback proceeds as a sequence of **passes**. A pass is a contiguous stretch of timeline
that will play without a jump: `[tlStart, tlEnd)` beginning at absolute context time
`ctxStart`.

- Looping off: one pass, from the playhead to the project end.
- Looping on: a new pass is queued 500 ms before the current one ends, so the next
  iteration's sources are already scheduled on the audio clock before the current one
  finishes. That is what makes loops seamless — there is no gap to be late for.

Position is then a pure function of `ctx.currentTime` and the pass list, so the playhead
cannot drift from what you hear. It is never derived from `requestAnimationFrame` or
`Date.now()`.

Within a pass, the two source types are scheduled differently on purpose:

- **Audio clips** are scheduled for the whole pass up front. There are few of them, and one
  `BufferSourceNode` per clip means no seams inside a clip, ever.
- **MIDI notes** are scheduled incrementally on a 25 ms tick with 250 ms lookahead, because
  a dense pattern can be thousands of events and scheduling them all at once would stall.

A note already in progress when you jump into the middle of a pass is skipped rather than
retriggered — retriggering mid-note is audibly wrong.

### One graph builder, two contexts

`syncGraph()` builds channel strips into any `BaseAudioContext`. The live engine passes its
`AudioContext`; the offline bounce passes an `OfflineAudioContext`. This is deliberate: if
the two had separate implementations they would drift, and "the export sounds different
from the session" is the classic DAW bug.

Signal path per track:

```
sources ─► input ─► [fx…] ─► fader ─► panner ─► muteGain ─► (analyser) ─► out
              │                  │
              └─ pre-fader sends └─ post-fader sends ──► bus input
```

`syncGraph` reconciles rather than rebuilds — it mutates existing nodes so audio keeps
flowing while you edit, and only rewires when the topology actually changed. Routing cycles
(bus A → bus B → bus A) are detected and fall back to master.

### Effects

Each effect declares its parameter schema once (`lib/audio/effects.ts`). That single
declaration drives the inspector UI, the audio graph builder, automation lane targets, the
AI validator's range clamping, and preset serialisation. Adding an effect is one schema
entry plus one `build` function; no UI changes.

This is also the seam for VST3/AU: a native plugin bridge would report the same shape, so
the UI wouldn't need to know the difference.

Implementation notes worth knowing: the reverb generates its impulse response procedurally
(decaying noise, progressively low-passed, so the tail darkens like a real room) and only
regenerates it when size/decay/damping actually change. The delay cross-couples its feedback
paths for natural widening. Stereo width does mid/side arithmetic with gain nodes and an
inverter, since that is the only portable way without an AudioWorklet. Every parameter write
uses `setTargetAtTime`, so knob moves never click.

### Automation binds to real AudioParams

Each effect exposes `bind(paramId)`, returning the actual `AudioParam`(s) behind a schema
parameter. Both the live engine and the offline bounce write through it, which is what makes
an exported automation move identical to the one you heard.

Two wrinkles the interface has to absorb. One schema parameter can drive *several*
AudioParams — a stereo delay has two damping filters, a wet/dry pair is two gains — so
`bind` returns a list. And the schema value is not always what the AudioParam wants: makeup
gain is in dB, the node wants linear, and a reverb mix is one number that becomes an
equal-power sine/cosine pair. So each binding carries a mapping function alongside its
param.

Parameters with nothing to bind to return `null` and are marked `automatable: false` in the
schema, which propagates to the UI, the validator and the export warning without any of
them special-casing effect types.

### Metering

Meters read `AnalyserNode`s directly inside a `requestAnimationFrame` loop and paint to
canvas. They never touch React state — a meter updating at 60 Hz through the store would
re-render the mixer continuously, which is exactly the "don't re-render the whole DAW
because one fader moved" failure.

### Analysis worker

Decoding needs the main thread (only it has an `AudioContext`), so the main thread decodes
and then *transfers* the raw channel buffers to a worker, which does the peak pyramid,
loudness, true peak, tempo, key, and spectrum. Import never blocks the UI or the audio
thread. If Workers are unavailable the analysis runs inline — degrading in speed, never in
correctness.

---

## 4. AI pipeline

```
user intent
     ↓  buildContext()          structural picture — cheap, always available
     ↓  gatherMeasurements()    offline render + measurement — expensive, on demand
     ↓  provider.chat()         local engine or remote model
     ↓  validateAction()        existence, clamping, cycle detection
     ↓  preview / confirm       user sees exactly what will change
     ↓  createVersion()         checkpoint
     ↓  applyAction()           same primitives the UI uses
     ↓  recordAiAction()        logged with the user's verdict
```

`applyProposal()` is the only function in the codebase through which an AI-originated change
can reach the document. Nothing skips a step.

### Two tiers of context, separated by cost

`buildContext()` is microseconds and runs on every request: tempo, key, tracks, clips,
sections, selection, effect settings, routing, and any measurements already taken at import
time. `measureRange()` renders the requested range offline through the real mix graph and
measures it — 0.1–1 s — so it is requested explicitly by the analyses that need it. This is
why "analyse my mix" is a button press rather than something that happens as you type.

The serialised context is visible in the UI ("view context" in the AI panel). Every chat
message stores a hash of the context it was answered from, so a stale answer is detectable.

### The validator

Between "the model proposed something" and "the document changed", `validateAction()`:

1. checks the action is a shape we know (unknown types are rejected, not coerced)
2. checks every referenced entity exists in the *current* document
3. clamps every numeric parameter to its schema range, recording each clamp as a warning
4. rejects semantically impossible actions — routing cycles, MIDI on an audio track, a
   send targeting a non-bus, a split outside its clip
5. produces the human-readable sentence the confirmation card shows

A validated action is guaranteed applicable, so the executor never has to defend itself.
Batches are validated against a *projected* document so a two-step plan ("create a track,
then add an effect to it") doesn't reject its own second half.

Re-validation happens again at apply time, because the project may have changed since the
proposal was made. A stale proposal disables its own Apply button and says why.

### Providers

`AiProvider` is the seam. Two implementations ship:

- **`LocalProvider`** — intent classification plus measurement-driven rule evaluation. Not
  an LLM. It ships as the default because it works with no key, no network, and no data
  leaving the machine, and because its honesty is structural: it can only cite numbers it
  was handed.
- **`HttpProvider`** — forwards the same request objects to the backend, which may call any
  model. On failure the orchestrator falls back to the local engine and *tells the user
  which engine answered* — it never silently substitutes one for the other.

A future in-house music model is a third implementation. Nothing above the interface changes.

### Feedback loop

Every proposal records its outcome: accepted, rejected, modified (the user changed a value
before applying — the most informative signal), or rated. It is stored locally and
exportable as JSON from Settings › Storage. This is the dataset that would train a model,
and the design position is that it stays the user's until they say otherwise.

---

## 5. Sample search

The vectors are **audio descriptors measured from the samples** — band energies, spectral
centroid, crest factor, sustain, stereo spread, length, density — not learned neural
embeddings. They are labelled as such throughout, because calling them "embeddings" would
imply a model that doesn't exist.

They work well enough that "dark punchy 808" retrieves genuinely dark, punchy, low-frequency
one-shots, because those words map onto measurable properties. Every result shows why it
matched. `SampleSearchProvider` is the seam where CLAP or similar would replace it.

The query parser also had a bug worth recording: `/(\d{2,3})\s?(bpm)?/` matched `808` and
treated it as a tempo. Requiring the number to be attached to "bpm" fixed it. Found by the
verification harness.

---

## 6. Time and pitch

`lib/audio/timestretch.ts` implements WSOLA (Waveform Similarity Overlap-Add). Plain
overlap-add at a changed hop rate produces a phase discontinuity at every splice — the
warbly, phasey sound of naive stretching. WSOLA lets each analysis frame slide within a
small search window and picks the offset whose waveform best continues what was already
written, so period alignment survives the splice and pitch and formants come with it.

Two decisions worth recording:

**The similarity search runs on the channel sum, and the chosen offsets are applied to
every channel identically.** Deciding per channel would move the channels relative to each
other by up to the search radius, which collapses or smears the stereo image. The
verification harness asserts that identical input channels stay sample-identical.

**Correlation is normalized.** Without normalizing, the search is biased toward loud
regions, so a quiet passage next to a loud one always splices at the loud end — audible as
a stutter.

A phase vocoder would smear transients less on tonal material and more on percussive
material, and costs an FFT per frame. WSOLA is the better default for a DAW's
general-purpose "make this fit".

Processing renders into a **new file in the project** rather than becoming a playback
parameter. WSOLA cannot run inside the real-time graph, and the alternative — a cache of
derived buffers keyed by (file, ratio, semitones), invalidated on every parameter change
and rebuilt asynchronously before playback and before every render — is a large amount of
machinery to make a destructive operation look non-destructive. Printing it keeps the
original file in the project, so undo is instant and nothing is lost.

## 7. Collaboration

Entity-level last-writer-wins with a Lamport clock, not a CRDT. The reasoning:

A DAW document is a set of independently-owned entities — tracks, clips, sections — not a
shared linear buffer. The conflict that actually happens in a session is "two people edited
different tracks", which entity-level merge handles perfectly. The conflict a CRDT is
designed for — concurrent edits interleaved within one value — is rare here and, for the
one place it genuinely occurs (notes inside a MIDI clip), is left unmerged and documented
rather than half-solved.

What the merge guarantees, and what `scripts/verify-collab.ts` asserts:

- **Convergence.** Peers applying the same changes in different orders reach identical
  documents. Ties at equal clocks break on peer id — arbitrary, but *consistent*, which is
  what makes convergence hold.
- **Idempotence.** Re-delivering a change set after a reconnect is a no-op.
- **Invariant repair.** A partial merge can produce a document the audio graph cannot
  build — a send pointing at a bus another peer deleted, a clip whose track is gone. Every
  merge runs `repairReferences` afterwards.

Two things the session layer must get right, both of which are easy to get wrong:

- Remote merges are not re-broadcast, or two peers ping-pong forever.
- Remote merges do not enter the undo stack. Undo means "undo what *I* did"; a
  collaborator's edit landing in your history would make Ctrl-Z silently revert their work.

The relay (`server/app/collab.py`) is deliberately dumb — it forwards envelopes and knows
nothing about documents. Conflict resolution lives in the client because that is where the
document, the undo history and the audio graph already are; a merging relay would be a
second implementation of the merge rules to keep in sync with the first.

Two transports implement one interface. BroadcastChannel covers other tabs and windows with
no server at all, which is genuinely useful (two monitors) and makes the whole sync path
testable without infrastructure. WebSocket covers other machines.

## 8. Known limitations

**No VST3/AU, and this one is not closeable in a browser.** Those plugins are native
binaries with their own threading and UI models; no web API can load them. What is done
instead is to shape the effect schema so a native host reports the same structure — a
single declaration driving UI, graph, automation targets and validation — so adding plugin
support in the desktop build is a new `EffectNode` implementation rather than a rewrite of
everything above it.

**No accounts, cloud sync or billing.** Everything is local. These need infrastructure that
cannot be stood up and verified here, and the project's own rule applies: a stubbed auth
endpoint that always returns success is worse than no auth endpoint.

**MP3/AAC export.** No browser exposes an MP3 encoder. Opus is exposed through WebCodecs
and is a better codec at every bitrate, so that is what ships, with an Ogg muxer written
here (`lib/audio/ogg.ts`) because WebCodecs emits bare packets and a bare packet stream is
not a file. AAC would need an MP4 muxer, which is not written.

**Four effect parameters cannot be automated** — reverb size, decay and damping rebuild an
impulse response; saturation drive rebuilds a WaveShaper curve. None has an AudioParam to
schedule. They are marked `automatable: false` in the schema, which propagates
automatically: the inspector hides the automate control, the AI validator rejects lanes
targeting them, and the export dialog warns about any that survive from an older project.
Every other parameter is bound to its real AudioParam and ramped on the audio clock, in
both live playback and the offline bounce.

**Automation is evaluated at 60 Hz in the bounce and 40 Hz live**, then ramped between
points. Because the ramps are scheduled on the audio clock the *result* is sample-accurate
interpolation; what is quantised is how often a new target is computed, which is inaudible
for fader and filter moves. Genuinely sample-accurate parameter modulation (audio-rate FM,
for instance) needs AudioWorklet-based effects.

**Collaboration does not merge inside a MIDI clip.** Entity-level last-writer-wins is
correct and convergent for the conflict that actually happens — two people editing
different tracks — and deterministic for two people editing the same clip, but "same clip"
resolves to one peer's version rather than merging note by note. Note-level merge needs a
real CRDT.

**Buffer size is not settable.** Browsers expose `latencyHint`, a hint, not a buffer size.

**Opus export was not exercised end to end.** The container is verified by parsing it back
(40 checks); the encoder is the browser's and needs a browser to run.

## 9. Where this goes

**Native desktop (Tauri + a Rust/C++ audio engine).** The remaining unlock: real device
selection, controllable buffer sizes, audio-rate parameter modulation, and VST3/AU hosting —
the one limitation that genuinely cannot be closed on the web. The document model is already
transport-agnostic (plain JSON, and the graph builder is a pure function of it), and the
effect schema already describes plugins the way a native host would report them, so this is
a new `EffectNode` implementation rather than a rewrite of anything above it.

**Backend persistence.** Postgres for projects and versions, object storage for audio.
`lib/persistence/repo.ts` is the only module that talks to IndexedDB; swapping it for an API
client is the whole migration. Accounts gate this, and accounts are the part worth doing
properly rather than stubbing.

**Note-level collaborative editing.** The current merge is entity-level, so two people
editing the same MIDI clip resolve to one version. Merging note by note needs a CRDT over
the note set — tractable, since notes are an unordered set with stable ids rather than a
sequence, which avoids the hard part of text CRDTs.

**Music model.** The data needed to train one is already being produced: project structure,
the measurements taken at each decision point, the suggestions made, and — most valuably —
what the user did with each suggestion. That last signal is why the feedback loop records
"modified" separately from "accepted".
