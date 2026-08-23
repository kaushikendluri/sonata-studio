/**
 * Sample descriptors and search.
 *
 * IMPORTANT — what this is and is not:
 * The vectors here are **audio descriptors computed from the actual samples**
 * (band energies, brightness, percussiveness, crest factor, length), not learned
 * neural embeddings. They are honest, deterministic measurements, and they are good
 * enough to make "dark punchy 808" retrieve genuinely dark, punchy, low-frequency
 * one-shots from the library.
 *
 * `SampleSearchProvider` is the seam where a real audio-embedding model (CLAP et al.)
 * plugs in later: the UI only depends on the interface, so swapping the provider does
 * not touch a single component.
 */

import type { FileAnalysis, SampleRecord } from "@/lib/types";
import { BAND_CENTERS } from "@/lib/audio/dsp";

/** Descriptor layout — kept explicit so the vector stays interpretable. */
export const DESCRIPTOR_LABELS = [
  "sub",        // 20-60 Hz
  "lowBass",    // 60-120
  "upperBass",  // 120-250
  "lowMid",     // 250-600
  "mid",        // 600-1.5k
  "upperMid",   // 1.5k-4k
  "presence",   // 4k-8k
  "air",        // 8k-16k
  "brightness", // spectral centroid, normalized
  "punch",      // crest factor, normalized
  "sustain",    // 1 - punch-ish; how long energy holds
  "width",      // stereo spread
  "length",     // log duration, normalized
  "density",    // 1 - silence ratio
] as const;

export const DESCRIPTOR_SIZE = DESCRIPTOR_LABELS.length;

const BAND_GROUPS: [number, number][] = [
  [20, 60],
  [60, 120],
  [120, 250],
  [250, 600],
  [600, 1500],
  [1500, 4000],
  [4000, 8000],
  [8000, 16000],
];

function norm01(v: number, min: number, max: number) {
  return Math.max(0, Math.min(1, (v - min) / (max - min)));
}

export function embeddingFromAnalysis(a: FileAnalysis): number[] {
  const vec = new Array(DESCRIPTOR_SIZE).fill(0);

  // ── band energies, normalized to the loudest band so level doesn't dominate ──
  const bandDb = BAND_GROUPS.map(([lo, hi]) => {
    const inGroup = a.spectrum.filter((s) => s.centerHz >= lo && s.centerHz < hi);
    if (!inGroup.length) return -100;
    return inGroup.reduce((acc, s) => acc + s.db, 0) / inGroup.length;
  });
  const loudest = Math.max(...bandDb, -99);
  for (let i = 0; i < BAND_GROUPS.length; i++) {
    vec[i] = norm01(bandDb[i] - loudest, -45, 0);
  }

  // ── spectral centroid → brightness ──
  let num = 0;
  let den = 0;
  for (const s of a.spectrum) {
    const lin = Math.pow(10, s.db / 20);
    num += s.centerHz * lin;
    den += lin;
  }
  const centroid = den > 0 ? num / den : 0;
  vec[8] = norm01(Math.log2(Math.max(20, centroid) / 20), 0, Math.log2(16000 / 20));

  // ── punch: crest factor is exactly "transient peak vs average level" ──
  vec[9] = norm01(a.crestFactorDb, 4, 24);

  // ── sustain: how much of the energy curve stays within 12 dB of its peak ──
  if (a.energyCurve.length > 2) {
    const peak = Math.max(...a.energyCurve);
    const held = a.energyCurve.filter((v) => v > peak - 12).length;
    vec[10] = held / a.energyCurve.length;
  }

  // ── width from stereo correlation (1 = mono-ish, -1 = out of phase) ──
  vec[11] = a.stereoCorrelation === null ? 0 : norm01(1 - a.stereoCorrelation, 0, 1.5);

  // ── length, log-scaled: one-shots vs loops ──
  const seconds = a.energyCurve.length / Math.max(1, a.energyCurveHz);
  vec[12] = norm01(Math.log2(Math.max(0.05, seconds)), Math.log2(0.05), Math.log2(32));

  vec[13] = 1 - a.silenceRatio;

  return vec.map((v) => Math.round(v * 1000) / 1000);
}

export function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const den = Math.sqrt(na * nb);
  return den === 0 ? 0 : dot / den;
}

/* ───────────────────────── text → descriptor targets ───────────────────── */

interface TermRule {
  match: RegExp;
  /** partial descriptor targets, 0..1 */
  target: Partial<Record<(typeof DESCRIPTOR_LABELS)[number], number>>;
  /** words that should also boost tag/name matches */
  keywords?: string[];
  weight?: number;
}

const TERM_RULES: TermRule[] = [
  { match: /\bdark|deep|muffled|warm\b/, target: { sub: 0.9, lowBass: 0.9, air: 0.1, presence: 0.15, brightness: 0.1 } },
  { match: /\bbright|crisp|sharp|airy|open\b/, target: { air: 0.9, presence: 0.85, brightness: 0.9, sub: 0.2 } },
  { match: /\bpunchy|snappy|tight|transient|attack\b/, target: { punch: 0.95, sustain: 0.2 } },
  { match: /\bsoft|smooth|round|mellow\b/, target: { punch: 0.25, upperMid: 0.3, air: 0.3 } },
  { match: /\bsub|808|low|boomy|heavy\b/, target: { sub: 0.95, lowBass: 0.9, upperBass: 0.6, brightness: 0.08 }, keywords: ["808", "sub", "kick", "bass"] },
  { match: /\bthin|light\b/, target: { sub: 0.05, lowBass: 0.1, upperMid: 0.7 } },
  { match: /\bwide|stereo|spread\b/, target: { width: 0.9 } },
  { match: /\bmono|narrow|centred|centered\b/, target: { width: 0.05 } },
  { match: /\blong|sustained|pad|drone|tail\b/, target: { sustain: 0.9, length: 0.8 } },
  { match: /\bshort|one.?shot|stab|blip\b/, target: { sustain: 0.15, length: 0.15 } },
  { match: /\bloop|groove|beat\b/, target: { length: 0.7, density: 0.85 }, keywords: ["loop"] },
  { match: /\bkick\b/, target: { sub: 0.9, lowBass: 0.95, punch: 0.8, length: 0.12 }, keywords: ["kick"] },
  { match: /\bsnare|clap\b/, target: { mid: 0.8, upperMid: 0.85, punch: 0.9, length: 0.15 }, keywords: ["snare", "clap"] },
  { match: /\bhat|hi.?hat|cymbal|shaker\b/, target: { air: 0.95, presence: 0.85, brightness: 0.95, sub: 0.02, length: 0.1 }, keywords: ["hat", "hihat", "cymbal"] },
  { match: /\bvocal|vox|voice|acapella\b/, target: { mid: 0.85, upperMid: 0.8, presence: 0.6 }, keywords: ["vocal", "vox"] },
  { match: /\bbass\b/, target: { lowBass: 0.9, upperBass: 0.85, sub: 0.7 }, keywords: ["bass"] },
  { match: /\bpiano|keys|guitar|string\b/, target: { lowMid: 0.7, mid: 0.8, upperMid: 0.6 }, keywords: ["piano", "keys", "guitar"] },
  { match: /\bnoisy|gritty|distorted|saturated\b/, target: { upperMid: 0.85, presence: 0.8, density: 0.9 } },
];

export interface ParsedQuery {
  /** descriptor target vector with a per-dimension mask (0 = don't care) */
  target: number[];
  mask: number[];
  keywords: string[];
  /** explicit constraints pulled out of the text */
  bpm: number | null;
  keyTonic: number | null;
  keyMode: "major" | "minor" | null;
  maxDuration: number | null;
  /** what the parser understood — shown in the UI so search is never a black box */
  matchedTerms: string[];
}

const NOTE_INDEX: Record<string, number> = {
  c: 0, "c#": 1, db: 1, d: 2, "d#": 3, eb: 3, e: 4, f: 5, "f#": 6,
  gb: 6, g: 7, "g#": 8, ab: 8, a: 9, "a#": 10, bb: 10, b: 11,
};

export function parseQuery(raw: string): ParsedQuery {
  const q = raw.toLowerCase();
  const target = new Array(DESCRIPTOR_SIZE).fill(0);
  const mask = new Array(DESCRIPTOR_SIZE).fill(0);
  const keywords: string[] = [];
  const matchedTerms: string[] = [];

  for (const rule of TERM_RULES) {
    const m = rule.match.exec(q);
    if (!m) continue;
    matchedTerms.push(m[0]);
    const w = rule.weight ?? 1;
    for (const [label, value] of Object.entries(rule.target)) {
      const i = DESCRIPTOR_LABELS.indexOf(label as (typeof DESCRIPTOR_LABELS)[number]);
      if (i < 0) continue;
      // later rules blend rather than overwrite, so "dark punchy" keeps both
      target[i] = mask[i] > 0 ? (target[i] * mask[i] + value * w) / (mask[i] + w) : value;
      mask[i] += w;
    }
    if (rule.keywords) keywords.push(...rule.keywords);
  }

  // the number must actually be attached to "bpm" — otherwise "808" reads as a tempo
  const bpmMatch = /(\d{2,3})\s*bpm\b/.exec(q);
  const bpm = bpmMatch ? Number(bpmMatch[1]) : null;

  const keyMatch = /\b([a-g][#b]?)\s?(maj|major|min|minor|m)\b/.exec(q);
  let keyTonic: number | null = null;
  let keyMode: "major" | "minor" | null = null;
  if (keyMatch) {
    keyTonic = NOTE_INDEX[keyMatch[1]] ?? null;
    keyMode = /^m(in|inor)?$/.test(keyMatch[2]) ? "minor" : "major";
  }

  const durMatch = /under\s+(\d+(?:\.\d+)?)\s?s/.exec(q);
  const maxDuration = durMatch ? Number(durMatch[1]) : null;

  // free words become name/tag keywords
  for (const word of q.split(/[^a-z0-9#]+/).filter((w) => w.length > 2)) {
    if (!keywords.includes(word)) keywords.push(word);
  }

  return { target, mask, keywords, bpm, keyTonic, keyMode, maxDuration, matchedTerms };
}

export interface SampleHit {
  sample: SampleRecord;
  score: number;
  /** human-readable justification — shown next to every result */
  reasons: string[];
}

/**
 * Score = masked descriptor distance + tag/name overlap + explicit constraint bonuses.
 * The reasons array explains each hit so nothing about ranking is opaque.
 */
export function searchSamples(
  samples: SampleRecord[],
  raw: string,
  opts: { projectBpm?: number; projectKeyTonic?: number | null; limit?: number } = {},
): { hits: SampleHit[]; parsed: ParsedQuery } {
  const parsed = parseQuery(raw);
  const hasDescriptor = parsed.mask.some((m) => m > 0);

  const hits: SampleHit[] = [];
  for (const sample of samples) {
    const reasons: string[] = [];
    let score = 0;

    if (hasDescriptor && sample.embedding.length >= DESCRIPTOR_SIZE) {
      let dist = 0;
      let weight = 0;
      for (let i = 0; i < DESCRIPTOR_SIZE; i++) {
        if (parsed.mask[i] <= 0) continue;
        const d = sample.embedding[i] - parsed.target[i];
        dist += parsed.mask[i] * d * d;
        weight += parsed.mask[i];
      }
      const similarity = weight > 0 ? 1 - Math.sqrt(dist / weight) : 0;
      score += similarity * 3;

      const strongest = parsed.mask
        .map((m, i) => ({ m, i }))
        .filter((x) => x.m > 0)
        .sort((a, b) => b.m - a.m)
        .slice(0, 2)
        .map((x) => DESCRIPTOR_LABELS[x.i]);

      // always say something about the descriptor fit — a weak match that is
      // still shown should say it is weak rather than appear unexplained
      if (similarity > 0.75) {
        reasons.push(`matches ${strongest.join(" + ")} profile`);
      } else if (similarity > 0) {
        reasons.push(`partial ${strongest.join(" + ")} match (${Math.round(similarity * 100)}%)`);
      }
    }

    const haystack = `${sample.name} ${sample.tags.join(" ")} ${sample.category}`.toLowerCase();
    let keywordHits = 0;
    for (const k of parsed.keywords) {
      if (haystack.includes(k)) {
        keywordHits++;
        if (reasons.length < 3) reasons.push(`name/tag: "${k}"`);
      }
    }
    score += keywordHits * 0.8;

    if (parsed.bpm && sample.bpm) {
      const diff = Math.abs(sample.bpm - parsed.bpm);
      if (diff < 3) {
        score += 1.5;
        reasons.push(`${sample.bpm} BPM`);
      } else if (Math.abs(sample.bpm * 2 - parsed.bpm) < 4 || Math.abs(sample.bpm / 2 - parsed.bpm) < 4) {
        score += 0.6;
        reasons.push(`${sample.bpm} BPM (half/double time)`);
      }
    } else if (opts.projectBpm && sample.bpm) {
      const diff = Math.abs(sample.bpm - opts.projectBpm);
      if (diff < 4) {
        score += 0.7;
        reasons.push(`fits project tempo (${sample.bpm} BPM)`);
      }
    }

    if (parsed.keyTonic !== null && sample.keyTonic !== null) {
      if (sample.keyTonic === parsed.keyTonic && (!parsed.keyMode || sample.keyMode === parsed.keyMode)) {
        score += 1.2;
        reasons.push("key match");
      }
    } else if (opts.projectKeyTonic != null && sample.keyTonic !== null) {
      if (sample.keyTonic === opts.projectKeyTonic) {
        score += 0.6;
        reasons.push("in project key");
      }
    }

    if (parsed.maxDuration !== null) {
      if (sample.duration <= parsed.maxDuration) score += 0.5;
      else score -= 1;
    }

    if (score > 0.2) hits.push({ sample, score, reasons });
  }

  hits.sort((a, b) => b.score - a.score);
  return { hits: hits.slice(0, opts.limit ?? 40), parsed };
}

/** "More like this" — pure descriptor nearest neighbours. */
export function similarSamples(
  samples: SampleRecord[],
  reference: SampleRecord,
  limit = 10,
): SampleHit[] {
  return samples
    .filter((s) => s.id !== reference.id && s.embedding.length >= DESCRIPTOR_SIZE)
    .map((s) => ({
      sample: s,
      score: cosine(s.embedding, reference.embedding),
      reasons: ["descriptor similarity"],
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
