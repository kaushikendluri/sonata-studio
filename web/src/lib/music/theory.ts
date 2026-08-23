/**
 * Music theory + generative primitives.
 *
 * Deterministic, rule-based generation grounded in the project's actual key, tempo and
 * time signature. This is not a neural model and does not pretend to be — it produces
 * musically correct material (diatonic harmony, idiomatic voice-leading, genre-typical
 * rhythms) that a producer can immediately use or edit.
 *
 * The `GenerateRequest` seam in provider.ts is where a trained model replaces this.
 */

import { NOTE_NAMES } from "@/lib/types";

export const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
export const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10];

export function scaleFor(mode: "major" | "minor"): number[] {
  return mode === "major" ? MAJOR_SCALE : MINOR_SCALE;
}

/** Pitch classes in the key. */
export function keyPitchClasses(tonic: number, mode: "major" | "minor"): number[] {
  return scaleFor(mode).map((i) => (tonic + i) % 12);
}

export function isInKey(pitch: number, tonic: number, mode: "major" | "minor"): boolean {
  return keyPitchClasses(tonic, mode).includes(((pitch % 12) + 12) % 12);
}

/** Snap a pitch to the nearest in-key note (ties resolve upward). */
export function snapToKey(pitch: number, tonic: number, mode: "major" | "minor"): number {
  const pcs = keyPitchClasses(tonic, mode);
  for (let d = 0; d <= 6; d++) {
    if (pcs.includes(((pitch + d) % 12 + 12) % 12)) return pitch + d;
    if (pcs.includes(((pitch - d) % 12 + 12) % 12)) return pitch - d;
  }
  return pitch;
}

/* ─────────────────────────────── chords ─────────────────────────────── */

export interface Chord {
  /** scale degree, 1-7 */
  degree: number;
  /** root pitch class */
  root: number;
  quality: "maj" | "min" | "dim" | "maj7" | "min7" | "dom7" | "sus4";
  /** semitone offsets from root */
  intervals: number[];
  label: string;
}

const TRIAD_QUALITY_MAJOR: Chord["quality"][] = ["maj", "min", "min", "maj", "maj", "min", "dim"];
const TRIAD_QUALITY_MINOR: Chord["quality"][] = ["min", "dim", "maj", "min", "min", "maj", "maj"];

const INTERVALS: Record<Chord["quality"], number[]> = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  dim: [0, 3, 6],
  maj7: [0, 4, 7, 11],
  min7: [0, 3, 7, 10],
  dom7: [0, 4, 7, 10],
  sus4: [0, 5, 7],
};

const QUALITY_SUFFIX: Record<Chord["quality"], string> = {
  maj: "",
  min: "m",
  dim: "dim",
  maj7: "maj7",
  min7: "m7",
  dom7: "7",
  sus4: "sus4",
};

export function chordForDegree(
  degree: number,
  tonic: number,
  mode: "major" | "minor",
  seventh = false,
): Chord {
  const scale = scaleFor(mode);
  const idx = ((degree - 1) % 7 + 7) % 7;
  const root = (tonic + scale[idx]) % 12;
  let quality = (mode === "major" ? TRIAD_QUALITY_MAJOR : TRIAD_QUALITY_MINOR)[idx];
  if (seventh) {
    if (quality === "maj") quality = idx === 4 && mode === "major" ? "dom7" : "maj7";
    else if (quality === "min") quality = "min7";
  }
  return {
    degree: idx + 1,
    root,
    quality,
    intervals: INTERVALS[quality],
    label: `${NOTE_NAMES[root]}${QUALITY_SUFFIX[quality]}`,
  };
}

/** Common progressions, expressed as scale degrees. */
export const PROGRESSIONS: { id: string; name: string; mode: "major" | "minor" | "both"; degrees: number[]; mood: string[] }[] = [
  { id: "I-V-vi-IV", name: "I–V–vi–IV", mode: "major", degrees: [1, 5, 6, 4], mood: ["bright", "pop", "uplifting"] },
  { id: "vi-IV-I-V", name: "vi–IV–I–V", mode: "major", degrees: [6, 4, 1, 5], mood: ["emotional", "anthemic"] },
  { id: "I-IV-V-I", name: "I–IV–V–I", mode: "major", degrees: [1, 4, 5, 1], mood: ["classic", "resolved"] },
  { id: "ii-V-I", name: "ii–V–I", mode: "major", degrees: [2, 5, 1, 1], mood: ["jazzy", "smooth"] },
  { id: "i-VI-III-VII", name: "i–VI–III–VII", mode: "minor", degrees: [1, 6, 3, 7], mood: ["epic", "cinematic"] },
  { id: "i-VII-VI-VII", name: "i–VII–VI–VII", mode: "minor", degrees: [1, 7, 6, 7], mood: ["dark", "driving", "trap"] },
  { id: "i-iv-VII-III", name: "i–iv–VII–III", mode: "minor", degrees: [1, 4, 7, 3], mood: ["melancholy", "moody"] },
  { id: "i-i-VI-V", name: "i–i–VI–V", mode: "minor", degrees: [1, 1, 6, 5], mood: ["tense", "suspenseful"] },
];

export function pickProgression(
  mode: "major" | "minor",
  prompt: string,
): (typeof PROGRESSIONS)[number] {
  const p = prompt.toLowerCase();
  const candidates = PROGRESSIONS.filter((x) => x.mode === mode || x.mode === "both");
  const scored = candidates.map((c) => ({
    c,
    score: c.mood.reduce((acc, m) => acc + (p.includes(m) ? 2 : 0), 0),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored[0].score > 0 ? scored[0].c : candidates[0];
}

/* ──────────────────────────── note generation ───────────────────────── */

export interface GenNote {
  start: number;
  duration: number;
  pitch: number;
  velocity: number;
}

export interface GenOptions {
  bpm: number;
  beatsPerBar: number;
  bars: number;
  tonic: number;
  mode: "major" | "minor";
  prompt: string;
  /** deterministic output for a given seed, so "regenerate" is meaningfully different */
  seed: number;
}

/** Small deterministic PRNG so generation is reproducible per seed. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}

export function generateChords(o: GenOptions): { notes: GenNote[]; description: string } {
  const beat = 60 / o.bpm;
  const barLen = beat * o.beatsPerBar;
  const prog = pickProgression(o.mode, o.prompt);
  const seventh = /jazz|smooth|lush|rich|7th|seventh/.test(o.prompt.toLowerCase());
  const rand = rng(o.seed);
  const notes: GenNote[] = [];

  // keep voicings inside one octave band so they don't jump around
  let lastTop = 72;

  for (let bar = 0; bar < o.bars; bar++) {
    const chord = chordForDegree(prog.degrees[bar % prog.degrees.length], o.tonic, o.mode, seventh);
    const base = 48 + chord.root; // C3 region

    // voice-lead: choose the inversion whose top note is closest to the previous one
    let best = { pitches: [] as number[], distance: Infinity };
    for (let inv = 0; inv < chord.intervals.length; inv++) {
      const pitches = chord.intervals.map((iv, i) => base + iv + (i < inv ? 12 : 0)).sort((a, b) => a - b);
      const top = pitches[pitches.length - 1];
      const d = Math.abs(top - lastTop);
      if (d < best.distance) best = { pitches, distance: d };
    }
    lastTop = best.pitches[best.pitches.length - 1];

    const start = bar * barLen;
    for (const pitch of best.pitches) {
      notes.push({
        start,
        duration: barLen * 0.96,
        pitch,
        velocity: 74 + Math.round(rand() * 16),
      });
    }
  }

  return {
    notes,
    description: `${prog.name} in ${NOTE_NAMES[o.tonic]} ${o.mode}${seventh ? " with sevenths" : ""}`,
  };
}

export function generateBassline(o: GenOptions): { notes: GenNote[]; description: string } {
  const beat = 60 / o.bpm;
  const barLen = beat * o.beatsPerBar;
  const prog = pickProgression(o.mode, o.prompt);
  const rand = rng(o.seed);
  const p = o.prompt.toLowerCase();

  const busy = /busy|walking|active|driving|16th/.test(p);
  const sparse = /sparse|simple|whole|sustained|808|sub/.test(p);
  const notes: GenNote[] = [];

  for (let bar = 0; bar < o.bars; bar++) {
    const chord = chordForDegree(prog.degrees[bar % prog.degrees.length], o.tonic, o.mode);
    const root = 36 + chord.root; // C2 region
    const start = bar * barLen;

    if (sparse) {
      notes.push({ start, duration: barLen * 0.9, pitch: root, velocity: 100 });
      continue;
    }

    const hits = busy ? o.beatsPerBar * 2 : o.beatsPerBar;
    const step = barLen / hits;
    for (let i = 0; i < hits; i++) {
      // root on the downbeat, fifth/octave elsewhere — the standard idiom
      let pitch = root;
      if (i > 0) {
        const r = rand();
        if (r < 0.2) pitch = root + 12;
        else if (r < 0.38) pitch = root + chord.intervals[2];
        else if (r < 0.5) pitch = root + chord.intervals[1];
      }
      notes.push({
        start: start + i * step,
        duration: step * (busy ? 0.6 : 0.85),
        pitch,
        velocity: i === 0 ? 108 : 82 + Math.round(rand() * 14),
      });
    }
  }

  return {
    notes,
    description: `${busy ? "Busy" : sparse ? "Sustained" : "Steady"} bassline following ${prog.name}`,
  };
}

/** GM drum notes used by the built-in kit. */
const KICK = 36;
const SNARE = 38;
const CLAP = 39;
const CHAT = 42;
const OHAT = 46;

export function generateDrums(o: GenOptions): { notes: GenNote[]; description: string } {
  const beat = 60 / o.bpm;
  const barLen = beat * o.beatsPerBar;
  const sixteenth = beat / 4;
  const rand = rng(o.seed);
  const p = o.prompt.toLowerCase();

  const halfTime = /half.?time|slow|trap/.test(p);
  const fourOnFloor = /house|four on the floor|4x4|techno|dance/.test(p);
  const busyHats = /busy|rolls|trap|hi.?hat|hats/.test(p);
  const notes: GenNote[] = [];

  for (let bar = 0; bar < o.bars; bar++) {
    const barStart = bar * barLen;

    // ── kick ──
    if (fourOnFloor) {
      for (let b = 0; b < o.beatsPerBar; b++) {
        notes.push({ start: barStart + b * beat, duration: 0.12, pitch: KICK, velocity: 112 });
      }
    } else if (halfTime) {
      notes.push({ start: barStart, duration: 0.15, pitch: KICK, velocity: 115 });
      if (rand() > 0.4) {
        notes.push({ start: barStart + beat * 2.5, duration: 0.12, pitch: KICK, velocity: 96 });
      }
    } else {
      notes.push({ start: barStart, duration: 0.14, pitch: KICK, velocity: 114 });
      notes.push({ start: barStart + beat * 2, duration: 0.13, pitch: KICK, velocity: 104 });
      if (rand() > 0.55) {
        notes.push({ start: barStart + beat * 2.75, duration: 0.1, pitch: KICK, velocity: 88 });
      }
    }

    // ── snare / clap: backbeat, or beat 3 only in half time ──
    const snarePitch = /clap/.test(p) ? CLAP : SNARE;
    if (halfTime) {
      notes.push({ start: barStart + beat * 2, duration: 0.16, pitch: snarePitch, velocity: 110 });
    } else {
      notes.push({ start: barStart + beat, duration: 0.16, pitch: snarePitch, velocity: 108 });
      notes.push({ start: barStart + beat * 3, duration: 0.16, pitch: snarePitch, velocity: 110 });
    }

    // ── hats ──
    const hatStep = busyHats ? sixteenth : beat / 2;
    const hatCount = Math.round(barLen / hatStep);
    for (let i = 0; i < hatCount; i++) {
      const t = barStart + i * hatStep;
      // accent the beat, ghost the offbeats — this is what stops it sounding like a grid
      const onBeat = Math.abs((t - barStart) % beat) < 0.001;
      const open = busyHats && i % 8 === 7 && rand() > 0.5;
      notes.push({
        start: t,
        duration: open ? 0.2 : 0.05,
        pitch: open ? OHAT : CHAT,
        velocity: onBeat ? 92 : 62 + Math.round(rand() * 16),
      });
    }

    // ── fill on the last bar ──
    if (bar === o.bars - 1 && o.bars > 1) {
      for (let i = 0; i < 4; i++) {
        notes.push({
          start: barStart + barLen - sixteenth * (4 - i),
          duration: sixteenth * 0.8,
          pitch: snarePitch,
          velocity: 70 + i * 12,
        });
      }
    }
  }

  return {
    notes,
    description: `${halfTime ? "Half-time" : fourOnFloor ? "Four-on-the-floor" : "Straight"} pattern${busyHats ? " with 16th hats" : ""} at ${o.bpm} BPM`,
  };
}

export function generateMelody(o: GenOptions): { notes: GenNote[]; description: string } {
  const beat = 60 / o.bpm;
  const barLen = beat * o.beatsPerBar;
  const prog = pickProgression(o.mode, o.prompt);
  const rand = rng(o.seed);
  const pcs = keyPitchClasses(o.tonic, o.mode);
  const p = o.prompt.toLowerCase();
  const sparse = /sparse|slow|simple|pad/.test(p);

  const notes: GenNote[] = [];
  let pitch = 60 + o.tonic; // start on the tonic near middle C

  for (let bar = 0; bar < o.bars; bar++) {
    const chord = chordForDegree(prog.degrees[bar % prog.degrees.length], o.tonic, o.mode);
    const chordTones = chord.intervals.map((iv) => (chord.root + iv) % 12);
    const perBar = sparse ? 2 : o.beatsPerBar;
    const step = barLen / perBar;

    for (let i = 0; i < perBar; i++) {
      // stepwise motion most of the time, with the occasional leap
      const r = rand();
      const interval = r < 0.6 ? (rand() > 0.5 ? 1 : -1) : r < 0.85 ? (rand() > 0.5 ? 2 : -2) : (rand() > 0.5 ? 4 : -3);
      let next = pitch + interval;

      // land on a chord tone on strong beats so it stays consonant
      const strong = i === 0 || (perBar >= 4 && i === Math.floor(perBar / 2));
      const targetSet = strong ? chordTones : pcs;
      let guard = 0;
      while (!targetSet.includes(((next % 12) + 12) % 12) && guard++ < 12) next += interval > 0 ? 1 : -1;

      next = Math.max(55, Math.min(84, next));
      pitch = next;
      notes.push({
        start: bar * barLen + i * step,
        duration: step * (sparse ? 0.9 : 0.7),
        pitch,
        velocity: strong ? 96 : 76 + Math.round(rand() * 14),
      });
    }
  }

  return { notes, description: `Diatonic melody over ${prog.name}` };
}

export function generateArpeggio(o: GenOptions): { notes: GenNote[]; description: string } {
  const beat = 60 / o.bpm;
  const barLen = beat * o.beatsPerBar;
  const prog = pickProgression(o.mode, o.prompt);
  const p = o.prompt.toLowerCase();
  const rate = /16th|fast|busy/.test(p) ? 4 : /8th/.test(p) ? 2 : 2;
  const down = /down|descending/.test(p);
  const notes: GenNote[] = [];

  for (let bar = 0; bar < o.bars; bar++) {
    const chord = chordForDegree(prog.degrees[bar % prog.degrees.length], o.tonic, o.mode, true);
    const base = 60 + chord.root;
    const pitches = chord.intervals.map((iv) => base + iv);
    const seq = down ? [...pitches].reverse() : pitches;
    const step = beat / rate;
    const count = Math.round(barLen / step);
    for (let i = 0; i < count; i++) {
      notes.push({
        start: bar * barLen + i * step,
        duration: step * 0.85,
        pitch: seq[i % seq.length] + (Math.floor(i / seq.length) % 2 === 1 ? 12 : 0),
        velocity: i % rate === 0 ? 94 : 74,
      });
    }
  }

  return { notes, description: `${down ? "Descending" : "Ascending"} arpeggio over ${prog.name}` };
}

/** Human-readable note name, e.g. "C#4". */
export function pitchName(pitch: number): string {
  const pc = ((pitch % 12) + 12) % 12;
  const octave = Math.floor(pitch / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}
