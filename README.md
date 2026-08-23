# Headroom

A browser-based DAW with an AI producer that reasons only over measurements taken from
your actual audio — and says so when it can't measure something.

Every number the assistant quotes is computed by rendering your audio offline through the
real mix graph and analysing the result. When a value can't be computed from the signal,
it reports that instead of guessing. The constraint is structural, not a prompt
instruction: the reasoning layer can only report numbers the measurement layer handed it.

---

## What actually works

A working application, not a mockup.

**Projects** — create, rename, duplicate, archive, delete, search, sort, and export as a
portable bundle with the audio embedded. Stored in IndexedDB; a refresh loses nothing.

**Audio** — import WAV/MP3/FLAC/OGG/AIFF/M4A by drag-and-drop. Each file is decoded,
peak-pyramided for waveform rendering, and analysed off the main thread: gated loudness
(ITU-R BS.1770-4), 4× oversampled true peak, band energies, crest factor, stereo
correlation, tempo, key. Record from an input device onto an armed track.

**Editing** — move, trim, split, fade, crossfade, duplicate, repeat, gain, with snapping,
marquee selection and full undo/redo.

**Time and pitch** — WSOLA time-stretching that preserves pitch and formants, and pitch
shifting that preserves duration. Both render into a new file in the project, so the
original is never destroyed and undo is instant. Resample-style speed change (pitch
follows) is still there as a live playback rate.

**MIDI** — piano roll with draw/select tools, velocity lane, quantize, humanize,
transpose, drum-mapped view. Notes play through built-in synthesized instruments.

**Mixing** — per-track fader, pan, mute, solo, record-arm, bus routing and sends, metered
from real analyser nodes. Seven built-in effects (EQ, compressor, reverb, delay,
saturation, gain, stereo width) as real Web Audio graphs. Automation lanes for volume, pan
and every effect parameter that has an AudioParam behind it — bound to the actual
AudioParams, so automation renders in an offline bounce exactly as you hear it.

**Analysis** — live FFT of the master output, plus an offline measurement pass reporting
LUFS, dBTP, band energy, crest factor and correlation, per track and for the full mix.

**AI** — a context engine that serialises live project state; a chat assistant that routes
intent and answers from measurements; a mix analyser that finds real masking pairs, phase
problems, clipping and tonal imbalance; an arrangement analyser comparing measured section
loudness and density; MIDI generation grounded in the project's key and tempo; and a tutor
that explains concepts through your own audio.

**Collaboration** — real multi-peer editing with presence. Entity-level last-writer-wins
with a Lamport clock, so peers converge regardless of delivery order. Two transports:
BroadcastChannel (other tabs and windows — no server, works right now) and a WebSocket
relay in [`server/`](server/) for other machines.

**Safety** — every AI-proposed change passes a validator (entity existence, range
clamping, routing-cycle detection, cross-kind rejection), is shown as a plain sentence
with editable parameters, creates a version checkpoint when applied, and is revertible in
one click. Your accept/reject/edit decisions are recorded locally and exportable.

**Also** — mastering with real A/B (render → measure → correct → re-render), WAV export at
16/24/32-bit, Opus export, stem export, version history with a structural diff, a sample
library searched by descriptors measured from the audio, timeline notes, and a global
command palette (⌘/Ctrl-K) that also searches everything.

---

## Running it

```bash
cd web
npm install
npm run dev          # http://localhost:3000
```

Node 20+. No API key, no backend, no account — the default AI provider runs in your
browser, and collaboration across tabs needs no server either.

```bash
npm run verify       # typecheck + 210 correctness checks
```

The optional backend adds a hosted model and cross-machine collaboration:

```bash
cd server
python -m venv .venv && .venv/Scripts/activate    # or source .venv/bin/activate
pip install -e .
uvicorn app.main:app --port 8000

python -m tests.test_relay    # 11 checks against a live server
python -m tests.test_api      # 19 checks, no credentials needed
```

---

## Verification

240 checks across five harnesses. They exist because this project makes claims about
numbers, and claims about numbers need evidence.

**DSP (25)** — signals with analytically known answers. A −20 dBFS sine must measure
−20 dBFS peak and −23.01 dB RMS; a stereo −20 dBFS 1 kHz sine must measure −20 LUFS;
halving amplitude must drop loudness by exactly 6.02 LU; a sine offset 45° at Fs/4 must
show a true peak *above* its sample peak (the reason dBTP exists).

The refusals matter as much: a 100 ms signal and digital silence must return `null`
loudness, a steady tone must not yield a confident tempo, white noise must not yield a
confident key. Two of those started out failing — tempo and key were reporting 34% and 57%
confidence on material with no beat and no key — and were fixed by gating on onset
impulsiveness and chroma entropy.

**Editing and AI safety (86)** — that splitting a clip advances the source offset so the
audio doesn't slide, that trimming can't run past the head of the source file, that
deleting a bus repairs the routing of everything feeding it, that generated MIDI is
diatonic to the project key, and that the validator rejects unknown action types,
nonexistent entities, routing cycles and cross-kind clips while clamping out-of-range
values.

**Time-stretch (32)** — the claim that distinguishes this from resampling: stretching
changes duration without changing pitch (440 Hz measures 439.93 Hz after a 2× stretch),
pitch-shifting changes pitch without changing duration, and identical stereo channels stay
sample-identical because splice decisions are shared across channels rather than made per
channel.

**Ogg muxer (40)** — the container is ours even though the Opus encoder is the browser's,
and container bugs are what produce a file that downloads fine and won't play. An
independent parser reads the output back and checks every page CRC, the lacing table,
packet reassembly (including the multiple-of-255 case needing a terminating zero segment),
and RFC 7845 header placement.

**Collaboration (27)** — convergence. Three peers applying the same changes in three
different orders must reach identical documents; conflicting edits to one entity must
resolve deterministically; duplicate delivery must be a no-op; and a merge must never leave
orphaned clips or routing pointing at a deleted bus.

**Server (30)** — a real uvicorn process driven by real WebSocket and HTTP clients:
that a change set reaches every peer but never echoes to its sender, that a directed
`sync-reply` reaches only its addressee, that a disconnect produces an immediate `bye`,
and that an analysis request with no measurements refuses rather than inventing findings.

Between them these found six real bugs, including `"808"` being parsed as a tempo in
sample search, and a test of mine that asserted the *wrong* thing about Ogg header pages —
the muxer was right and the assertion was wrong.

---

## How it's put together

```
web/src/
  lib/audio/     DSP, effects, instruments, graph, engine, render, stretch, encoding
  lib/edit/      pure editing operations on a project document
  lib/ai/        context engine → provider → validator → executor
  lib/collab/    change detection, merge, transports
  lib/samples/   audio descriptors and search
  lib/music/     theory and generation
  state/store.ts single Zustand store; the only source of truth
  components/    UI, all of it reading from that store
server/          FastAPI service: AI provider contract + collaboration relay
```

Four ideas do most of the work:

**One document.** `ProjectDoc` is the only persisted, undoable, AI-visible representation.
Plain JSON — no class instances, no AudioBuffers. Transient state (playhead, meters,
selection) lives outside it, which is why moving a fader doesn't create an undo entry.

**One graph builder.** Live playback and offline export construct the channel strips with
the same function, and automation writes to the same AudioParams in both. If they
diverged, what you hear and what you bounce would drift apart.

**One gate.** AI changes reach the document through exactly one function that re-validates
against live state, checkpoints, applies through the same primitives the UI uses, and logs
the outcome. An AI split and a user split are the same code.

**Entity-level merge.** A DAW document is a set of independently-owned entities, not a
shared text buffer. The conflict that actually happens is "two people edited different
tracks", which merges cleanly; the one that doesn't is handled deterministically rather
than pretended away.

[`ARCHITECTURE.md`](ARCHITECTURE.md) has the detail.

---

## Known limitations

Stated plainly rather than buried.

- **No VST3/AU.** This is not a gap that can be closed in a browser: those are native
  binaries with their own threading and UI models, and no web API can load them. The
  effect schema is shaped so a native host reports the same structure, which is what makes
  the desktop build's plugin support a swap rather than a rewrite.
- **No accounts, cloud sync or billing.** Everything is local. These need infrastructure I
  can't stand up and verify here, and a stubbed auth endpoint that always returns success
  is worse than no auth endpoint at all.
- **MP3/AAC export isn't offered.** No browser exposes an MP3 encoder; shipping "MP3
  export" would mean bundling a large LAME port or quietly handing you a WAV. Opus is
  exposed natively and is a better codec, so that is what's offered. AAC would need an MP4
  muxer, which isn't written.
- **A few effect parameters can't be automated** — reverb size/decay/damping and saturation
  drive rebuild the node graph rather than driving an AudioParam. The UI hides the automate
  control for exactly those, and the export dialog warns if an older project has such a
  lane. Everything else automates and renders correctly.
- **Collaboration doesn't merge inside a MIDI clip.** Note-level concurrent editing needs a
  real CRDT; entity-level LWW means one peer's version of a clip wins.
- **Buffer size isn't directly settable** — browsers expose a latency *hint*, not a buffer.
- **Opus export end-to-end wasn't testable here.** The muxer is verified by parsing its
  output back; the encoder is the browser's and needs a browser to exercise.

---

## License

MIT
