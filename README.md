# Sonata Studio

A browser-based DAW with an AI producer that reads your actual project — and refuses to
make up numbers about it.

Every measurement the assistant quotes is computed by rendering your audio offline
through the real mix graph and analysing the result. When a value can't be computed from
the signal, it says so instead of guessing. That constraint is enforced structurally, not
by prompt instruction: the reasoning layer can only report numbers it was handed by the
measurement layer.

---

## What actually works

This is a working application, not a mockup. Concretely:

**Projects** — created, renamed, duplicated, archived, deleted, searched, sorted, and
exported as a portable bundle with the audio embedded. Stored in IndexedDB, so a refresh
or a browser restart loses nothing.

**Audio** — import WAV/MP3/FLAC/OGG/AIFF/M4A by drag-and-drop. Each file is decoded,
peak-pyramided for waveform rendering, and analysed off the main thread: gated loudness
(ITU-R BS.1770-4), 4× oversampled true peak, band energies, crest factor, stereo
correlation, tempo, and key. Record from an input device onto an armed track.

**Editing** — move, trim, split, fade, crossfade, duplicate, repeat, gain, and resampling
time-stretch, with snapping, marquee selection, and full undo/redo.

**MIDI** — a piano roll with draw/select tools, velocity lane, quantize, humanize,
transpose, and a drum-mapped view. Notes play through built-in synthesized instruments
(poly synth, bass synth, drum kit) scheduled on the audio clock.

**Mixing** — per-track fader, pan, mute, solo, record-arm, bus routing, and sends, with
metering driven by real analyser nodes. Seven built-in effects (EQ, compressor, reverb,
delay, saturation, gain, stereo width) built as real Web Audio graphs; moving a knob
changes the audio without clicking. Automation lanes for volume, pan, and any effect
parameter.

**Analysis** — a live FFT of the master output, plus an offline measurement pass that
renders the selected range and reports LUFS, dBTP, band energy, crest factor, and
correlation, per track and for the full mix.

**AI** — a context engine that serialises the live project state; a chat assistant that
routes intent and answers from measurements; a mix analyser that finds real masking pairs,
phase problems, clipping and tonal imbalance; an arrangement analyser that compares
measured section loudness and instrumentation density; MIDI generation grounded in the
project's key and tempo; and a tutor that explains concepts through your own audio.

**Safety** — every AI-proposed change passes a validator (entity existence, range
clamping, routing-cycle detection, cross-kind rejection), is shown to you as a plain
sentence with editable parameters, creates a version checkpoint when applied, and is
revertible in one click. Your accept/reject/edit decisions are recorded locally and
exportable.

**Also** — mastering with real A/B (render → measure → correct → re-render), WAV export
at 16/24/32-bit plus stem export, version history with a structural diff, a sample library
searched by descriptors measured from the audio, timeline notes, a global command palette
(⌘/Ctrl-K) that also searches everything, and a settings panel where every control does
something.

---

## Running it

```bash
cd web
npm install
npm run dev          # http://localhost:3000
```

Node 20+. No API key, no backend, no account — the default AI provider runs entirely in
your browser.

```bash
npm run verify       # typecheck + 111 correctness checks
```

The optional backend in [`server/`](server/) lets a hosted model answer the same requests.
See its README. The app is fully functional without it.

---

## Verification

Two harnesses check the parts where being wrong is expensive:

**`npm run verify:dsp`** — 25 checks against signals with analytically known answers. A
−20 dBFS sine must measure −20 dBFS peak and −23.01 dB RMS; a stereo −20 dBFS 1 kHz sine
must measure −20 LUFS; halving amplitude must drop loudness by exactly 6.02 LU; a sine
offset 45° at Fs/4 must show a true peak *above* its sample peak (the reason dBTP exists);
click trains at 90/120/140 BPM must be detected as such.

It also checks the refusals, which matter just as much: a 100 ms signal and digital silence
must return `null` loudness rather than a number, a steady tone must not yield a confident
tempo, and white noise must not yield a confident key. Two of those started out failing —
the tempo and key detectors were reporting 34% and 57% confidence on material with no beat
and no key, and were fixed to gate on onset impulsiveness and chroma entropy respectively.

**`npm run verify:logic`** — 86 checks on editing operations and the AI safety pipeline:
that splitting a clip advances the source offset so the audio doesn't slide, that trimming
can't run past the head of the source file, that deleting a bus repairs the routing of
everything that fed it, that undo snapshots round-trip, that generated MIDI is diatonic to
the project key, and that the validator rejects unknown action types, nonexistent
entities, routing cycles, and cross-kind clips while clamping everything out of range.

---

## How it's put together

```
web/src/
  lib/audio/     DSP, effects, instruments, graph, engine, offline render, encoding
  lib/edit/      pure editing operations on a project document
  lib/ai/        context engine → provider → validator → executor
  lib/samples/   audio descriptors and search
  lib/music/     theory and generation
  state/store.ts single Zustand store; the only source of truth
  components/    UI, all of it reading from that store
server/          optional FastAPI service implementing the provider contract
```

Three ideas do most of the work:

**One document.** `ProjectDoc` is the only persisted, undoable, AI-visible representation
of a project. It's plain JSON — no class instances, no AudioBuffers. Transient state
(playhead, meters, selection) lives outside it, which is why moving a fader doesn't create
an undo entry or dirty the save file.

**One graph builder.** Live playback and offline export construct the channel strips with
the same function. If they diverged, what you hear and what you bounce would drift apart —
the classic DAW bug.

**One gate.** AI changes reach the document through exactly one function, which
re-validates against live state, checkpoints, applies through the same primitives the UI
uses, and logs the outcome. An AI-issued split and a user-issued split cannot behave
differently, because they're the same code.

[`ARCHITECTURE.md`](ARCHITECTURE.md) covers the design decisions, the measurement
pipeline, and the known limitations in detail.

---

## Known limitations

Stated plainly rather than buried:

- **Effect-parameter automation is not rendered in offline bounces.** Volume and pan
  automation render correctly; effect parameters are held at their value at render start.
  The export dialog warns you when a project is affected.
- **Time-stretch is resampling** — pitch follows speed. Formant-preserving stretch needs a
  native engine.
- **Buffer size isn't directly settable**; browsers expose a latency *hint*, not a buffer.
- **No VST3/AU.** The effect architecture is shaped so native plugins can slot in, but the
  bridge doesn't exist.
- **Collaboration is single-user.** Notes persist per project; there is no presence or
  real-time sync, and the UI says so rather than showing fake collaborators.
- **No accounts, cloud sync, or billing.** Everything is local.
- **MP3/AAC export isn't offered** — the browser has no encoder, so offering it would mean
  faking it.
- **The backend has never been run** (no Python on the build machine). Treat it as
  unverified.

---

## License

MIT
