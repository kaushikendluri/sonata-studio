/**
 * Local provider — the reasoning engine that ships by default.
 *
 * Every claim it makes traces back to a number measured from the user's actual audio,
 * or to a structural fact read from the project document. Where the data does not
 * support a conclusion it says so ("insufficient signal information") rather than
 * producing a plausible-sounding guess. That constraint is enforced structurally: the
 * only numbers it can put in a Finding are the ones handed to it in `RangeMeasurement`
 * objects, which come from real offline renders.
 *
 * It is not an LLM. It does intent classification + measurement-driven rule evaluation.
 * Swap in HttpProvider (or a future model) via Settings › AI without touching the UI.
 */

import { newId } from "@/lib/id";
import { formatTime } from "@/lib/project";
import { NOTE_NAMES } from "@/lib/types";
import type { AiAction } from "../actions";
import type { RangeMeasurement, ProjectContext, TrackContext } from "../context";
import {
  derived,
  measurement,
  type AiProvider,
  type AnalysisRequest,
  type ArrangementRequest,
  type ChatRequest,
  type ChatResponse,
  type ExplainRequest,
  type Finding,
  type GenerateRequest,
  type AiReport,
} from "../provider";
import {
  generateArpeggio,
  generateBassline,
  generateChords,
  generateDrums,
  generateMelody,
  pitchName,
} from "@/lib/music/theory";

const PROVIDER_ID = "local-heuristic";

/* ────────────────────────── spectral band helpers ─────────────────────── */

interface BandRange {
  id: string;
  label: string;
  lo: number;
  hi: number;
}

const BANDS: BandRange[] = [
  { id: "sub", label: "sub (20–60 Hz)", lo: 20, hi: 60 },
  { id: "low", label: "low bass (60–120 Hz)", lo: 60, hi: 120 },
  { id: "upperBass", label: "upper bass (120–250 Hz)", lo: 120, hi: 250 },
  { id: "lowMid", label: "low mid (250–600 Hz)", lo: 250, hi: 600 },
  { id: "mid", label: "mid (600 Hz–1.5 kHz)", lo: 600, hi: 1500 },
  { id: "upperMid", label: "upper mid (1.5–4 kHz)", lo: 1500, hi: 4000 },
  { id: "presence", label: "presence (4–8 kHz)", lo: 4000, hi: 8000 },
  { id: "air", label: "air (8–16 kHz)", lo: 8000, hi: 16000 },
];

function bandDb(m: RangeMeasurement, band: BandRange): number | null {
  const inBand = m.spectrum.filter((s) => s.centerHz >= band.lo && s.centerHz < band.hi);
  if (!inBand.length) return null;
  // energy sum, not average — a wide band with many bins genuinely holds more energy
  const power = inBand.reduce((acc, s) => acc + Math.pow(10, s.db / 10), 0);
  return 10 * Math.log10(power / inBand.length);
}

function bandProfile(m: RangeMeasurement): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const b of BANDS) out[b.id] = bandDb(m, b);
  return out;
}

/* ──────────────────────────── mix analysis ────────────────────────────── */

function analyzeMixReport(req: AnalysisRequest): AiReport {
  const findings: Finding[] = [];
  const limitations: string[] = [];
  const { master, perTrack, focus, context } = req;

  if (!master || master.silent) {
    return {
      title: `Mix analysis — ${focus.label}`,
      summary:
        "This range rendered silent, so there is nothing to analyse. Check that tracks are unmuted and that clips exist in this range.",
      findings: [],
      limitations: ["No audible signal in the analysed range."],
      generatedAt: Date.now(),
      provider: PROVIDER_ID,
    };
  }

  limitations.push(...master.caveats);
  const masterBands = bandProfile(master);
  const audible = perTrack.filter((t) => !t.measurement.silent);

  if (perTrack.length > audible.length) {
    limitations.push(
      `${perTrack.length - audible.length} track(s) rendered silent in this range and were excluded.`,
    );
  }

  /* ── 1. Level / headroom ─────────────────────────────────────────────── */
  {
    const tp = master.truePeakDb;
    const clipped = master.clippedRatio;
    if (tp !== null && tp > -0.1) {
      findings.push({
        id: newId("fnd"),
        severity: "critical",
        title: "The master is over full scale",
        detail:
          `True peak reaches ${tp.toFixed(2)} dBTP. Inter-sample peaks above 0 dBTP distort in ` +
          `lossy encoders even when the sample peak looks safe. Streaming platforms want -1 dBTP.`,
        measurements: [
          measurement("True peak", tp, "dBTP"),
          measurement("Sample peak", master.peakDb, "dBFS"),
          measurement("Clipped samples", clipped * 100, "%"),
        ],
        actions: [{ type: "adjust_gain", trackId: "master", deltaDb: Number((-1 - tp).toFixed(2)) }],
        confidence: "measured",
        trackIds: [],
        range: { start: focus.start, end: focus.end },
      });
    } else if (tp !== null && tp > -1) {
      findings.push({
        id: newId("fnd"),
        severity: "warn",
        title: "Less than 1 dB of true-peak headroom",
        detail: `True peak is ${tp.toFixed(2)} dBTP. Most streaming services normalise and then re-encode; leaving -1 dBTP avoids codec-induced clipping.`,
        measurements: [measurement("True peak", tp, "dBTP")],
        actions: [{ type: "adjust_gain", trackId: "master", deltaDb: Number((-1 - tp).toFixed(2)) }],
        confidence: "measured",
        trackIds: [],
        range: { start: focus.start, end: focus.end },
      });
    }

    if (clipped > 0.0001) {
      findings.push({
        id: newId("fnd"),
        severity: "critical",
        title: "Hard clipping detected",
        detail: `${(clipped * 100).toFixed(3)}% of samples in this range sit at or beyond full scale. That is audible distortion, not loudness.`,
        measurements: [measurement("Clipped samples", clipped * 100, "%")],
        actions: [{ type: "adjust_gain", trackId: "master", deltaDb: -2 }],
        confidence: "measured",
        trackIds: [],
        range: { start: focus.start, end: focus.end },
      });
    }
  }

  /* ── 2. Dynamics ─────────────────────────────────────────────────────── */
  {
    const crest = master.crestDb;
    if (crest < 6) {
      findings.push({
        id: newId("fnd"),
        severity: "warn",
        title: "Very little dynamic range left",
        detail:
          `Crest factor is ${crest.toFixed(1)} dB (peak ${master.peakDb.toFixed(1)} dBFS vs RMS ` +
          `${master.rmsDb.toFixed(1)} dBFS). Below about 6 dB a mix reads as flat and fatiguing — ` +
          `transients have nowhere to go.`,
        measurements: [
          derived("Crest factor", crest, "dB"),
          measurement("RMS", master.rmsDb, "dBFS"),
          measurement("Peak", master.peakDb, "dBFS"),
          measurement("Loudness range", master.loudnessRangeLu, "LU"),
        ],
        actions: [],
        confidence: "measured",
        trackIds: [],
        range: { start: focus.start, end: focus.end },
      });
    } else if (crest > 20) {
      findings.push({
        id: newId("fnd"),
        severity: "info",
        title: "Very wide dynamic range",
        detail: `Crest factor is ${crest.toFixed(1)} dB. That is plenty of life, but quiet passages may disappear on small speakers. Worth checking on a phone.`,
        measurements: [derived("Crest factor", crest, "dB")],
        actions: [],
        confidence: "measured",
        trackIds: [],
        range: { start: focus.start, end: focus.end },
      });
    }
  }

  /* ── 3. Tonal balance ────────────────────────────────────────────────── */
  {
    const low = masterBands.sub !== null && masterBands.low !== null
      ? Math.max(masterBands.sub, masterBands.low)
      : masterBands.low;
    const mid = masterBands.mid;
    const air = masterBands.air;

    if (low !== null && mid !== null) {
      const tilt = low - mid;
      if (tilt > 14) {
        findings.push({
          id: newId("fnd"),
          severity: "warn",
          title: "Low end dominates the mix",
          detail:
            `Energy below 120 Hz sits ${tilt.toFixed(1)} dB above the 600 Hz–1.5 kHz band. ` +
            `A balanced full-range mix usually lands within about 6–12 dB. This will sound boomy on ` +
            `systems with real bass extension and thin on ones without.`,
          measurements: [
            measurement("Low band (60–120 Hz)", masterBands.low, "dB"),
            measurement("Mid band (600 Hz–1.5 kHz)", mid, "dB"),
            derived("Low-to-mid tilt", tilt, "dB"),
          ],
          actions: lowEndActions(context, tilt),
          confidence: "measured",
          trackIds: bassTrackIds(context),
          range: { start: focus.start, end: focus.end },
        });
      } else if (tilt < 0) {
        findings.push({
          id: newId("fnd"),
          severity: "warn",
          title: "The mix is missing low end",
          detail: `The 60–120 Hz band is ${Math.abs(tilt).toFixed(1)} dB *below* the mids. Unless this is deliberate, the mix will feel thin.`,
          measurements: [
            measurement("Low band (60–120 Hz)", masterBands.low, "dB"),
            measurement("Mid band", mid, "dB"),
          ],
          actions: [],
          confidence: "measured",
          trackIds: bassTrackIds(context),
          range: { start: focus.start, end: focus.end },
        });
      }
    }

    if (air !== null && mid !== null && air - mid < -28) {
      findings.push({
        id: newId("fnd"),
        severity: "info",
        title: "Very little energy above 8 kHz",
        detail:
          `The air band is ${(mid - air).toFixed(1)} dB below the mids. That can be a stylistic choice ` +
          `(lo-fi, tape) but it can also mean the source is a low-bitrate file or something is filtering the top.`,
        measurements: [
          measurement("Air band (8–16 kHz)", air, "dB"),
          measurement("Mid band", mid, "dB"),
        ],
        actions: [],
        confidence: "measured",
        trackIds: [],
        range: { start: focus.start, end: focus.end },
      });
    }
  }

  /* ── 4. Resonances ───────────────────────────────────────────────────── */
  {
    const spec = master.spectrum;
    for (let i = 2; i < spec.length - 2; i++) {
      const neighbours = (spec[i - 2].db + spec[i - 1].db + spec[i + 1].db + spec[i + 2].db) / 4;
      const excess = spec[i].db - neighbours;
      if (excess > 8 && spec[i].centerHz >= 100 && spec[i].centerHz <= 8000) {
        findings.push({
          id: newId("fnd"),
          severity: "warn",
          title: `Resonant peak near ${formatHz(spec[i].centerHz)}`,
          detail:
            `This band is ${excess.toFixed(1)} dB above its neighbours across the whole range. ` +
            `A persistent narrow peak usually means a room mode, a resonant instrument body, or an ` +
            `over-boosted EQ band. Sweep a narrow cut here and see if it sounds cleaner.`,
          measurements: [
            measurement("Band level", spec[i].db, "dB"),
            derived("Excess over neighbours", excess, "dB"),
            measurement("Centre frequency", spec[i].centerHz, "Hz"),
          ],
          actions: [],
          confidence: "measured",
          trackIds: [],
          range: { start: focus.start, end: focus.end },
        });
        break; // report the worst one, not a list of twenty
      }
    }
  }

  /* ── 5. Stereo ───────────────────────────────────────────────────────── */
  {
    const corr = master.stereoCorrelation;
    if (corr !== null) {
      if (corr < -0.2) {
        findings.push({
          id: newId("fnd"),
          severity: "critical",
          title: "The mix is significantly out of phase",
          detail:
            `Stereo correlation is ${corr.toFixed(2)}. Negative correlation means the channels partly ` +
            `cancel: on any mono system (club subs, phone speakers, Bluetooth speakers) parts of this ` +
            `mix will disappear.`,
          measurements: [measurement("Stereo correlation", corr, "")],
          actions: widthActions(context),
          confidence: "measured",
          trackIds: [],
          range: { start: focus.start, end: focus.end },
        });
      } else if (corr > 0.97) {
        findings.push({
          id: newId("fnd"),
          severity: "info",
          title: "Effectively a mono mix",
          detail: `Stereo correlation is ${corr.toFixed(3)} — the two channels are nearly identical. If that is not intentional, there is stereo width available to use.`,
          measurements: [measurement("Stereo correlation", corr, "")],
          actions: [],
          confidence: "measured",
          trackIds: [],
          range: { start: focus.start, end: focus.end },
        });
      }
    } else {
      limitations.push("Stereo correlation unavailable — the render was mono.");
    }
  }

  /* ── 6. Frequency masking between tracks ─────────────────────────────── */
  findings.push(...maskingFindings(audible, context, focus));

  /* ── 7. Per-track issues ─────────────────────────────────────────────── */
  for (const { trackId, trackName, measurement: m } of audible) {
    if (m.clippedRatio > 0.0005) {
      findings.push({
        id: newId("fnd"),
        severity: "warn",
        title: `"${trackName}" is clipping before the master`,
        detail: `${(m.clippedRatio * 100).toFixed(3)}% of this track's samples hit full scale on its own. Fix it here rather than on the master.`,
        measurements: [
          measurement("Clipped samples", m.clippedRatio * 100, "%"),
          measurement("Peak", m.peakDb, "dBFS"),
        ],
        actions: [{ type: "adjust_gain", trackId, deltaDb: -3 }],
        confidence: "measured",
        trackIds: [trackId],
        range: { start: focus.start, end: focus.end },
      });
    }
    if (m.crestDb < 4 && m.rmsDb > -30) {
      findings.push({
        id: newId("fnd"),
        severity: "warn",
        title: `"${trackName}" is over-compressed`,
        detail:
          `Crest factor is only ${m.crestDb.toFixed(1)} dB. A track with no peak-to-average difference ` +
          `has had its transients removed — it will sit flat and lifeless behind everything else.`,
        measurements: [
          derived("Crest factor", m.crestDb, "dB"),
          measurement("RMS", m.rmsDb, "dBFS"),
          measurement("Peak", m.peakDb, "dBFS"),
        ],
        actions: compressorReliefActions(context, trackId),
        confidence: "measured",
        trackIds: [trackId],
        range: { start: focus.start, end: focus.end },
      });
    }
  }

  findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));

  const criticals = findings.filter((f) => f.severity === "critical").length;
  const warns = findings.filter((f) => f.severity === "warn").length;

  const summary = findings.length
    ? `Analysed ${formatTime(focus.start, false)}–${formatTime(focus.end, false)} across ` +
      `${audible.length} audible track${audible.length === 1 ? "" : "s"}. ` +
      `${criticals} critical, ${warns} worth attention. ` +
      `Master measures ${master.lufs !== null ? `${master.lufs.toFixed(1)} LUFS` : "unmeasurable loudness"}` +
      `${master.truePeakDb !== null ? `, ${master.truePeakDb.toFixed(1)} dBTP` : ""}.`
    : `Analysed ${formatTime(focus.start, false)}–${formatTime(focus.end, false)}. Nothing measured outside normal ranges — levels, tonal balance, phase and dynamics all look healthy.`;

  return {
    title: `Mix analysis — ${focus.label}`,
    summary,
    findings,
    limitations,
    generatedAt: Date.now(),
    provider: PROVIDER_ID,
  };
}

function severityRank(s: Finding["severity"]) {
  return s === "critical" ? 2 : s === "warn" ? 1 : 0;
}

function formatHz(hz: number) {
  return hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`;
}

/**
 * Masking: two tracks compete when both hold significant energy in the same band and
 * neither is much quieter than the other. We report the worst offenders, with the band
 * and the overlap in dB, and propose a complementary EQ move on the less important track.
 */
function maskingFindings(
  perTrack: AnalysisRequest["perTrack"],
  context: ProjectContext,
  focus: { start: number; end: number },
): Finding[] {
  const out: Finding[] = [];
  if (perTrack.length < 2) return out;

  const profiles = perTrack.map((t) => ({
    ...t,
    bands: bandProfile(t.measurement),
    overall: t.measurement.rmsDb,
  }));

  interface Conflict {
    a: (typeof profiles)[number];
    b: (typeof profiles)[number];
    band: BandRange;
    overlap: number;
  }
  const conflicts: Conflict[] = [];

  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      for (const band of BANDS) {
        const av = profiles[i].bands[band.id];
        const bv = profiles[j].bands[band.id];
        if (av === null || bv === null) continue;
        // both must be substantial relative to their own track, and close to each other
        const aStrong = av > profiles[i].overall - 6;
        const bStrong = bv > profiles[j].overall - 6;
        if (!aStrong || !bStrong) continue;
        const closeness = 12 - Math.abs(av - bv);
        if (closeness <= 0) continue;
        const level = Math.min(av, bv);
        if (level < -50) continue;
        conflicts.push({ a: profiles[i], b: profiles[j], band, overlap: closeness });
      }
    }
  }

  conflicts.sort((x, y) => y.overlap - x.overlap);

  const seenPairs = new Set<string>();
  for (const c of conflicts) {
    const key = `${c.a.trackId}|${c.b.trackId}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    if (out.length >= 3) break;

    // decide which track should yield: vocals and drums win, pads and synths give way
    const priority = (id: string) => {
      const t = context.tracks.find((x) => x.id === id);
      if (!t) return 1;
      return { vocal: 4, drums: 3.5, bass: 3, guitar: 2, keys: 2, synth: 1.5, fx: 1, generic: 1.5 }[t.role] ?? 1.5;
    };
    const aPri = priority(c.a.trackId);
    const bPri = priority(c.b.trackId);
    const yielder = aPri >= bPri ? c.b : c.a;
    const winner = aPri >= bPri ? c.a : c.b;

    const centre = Math.round(Math.sqrt(c.band.lo * c.band.hi));
    const isVocalConflict =
      context.tracks.find((t) => t.id === winner.trackId)?.role === "vocal";

    out.push({
      id: newId("fnd"),
      severity: c.overlap > 9 ? "warn" : "info",
      title: isVocalConflict
        ? `"${yielder.trackName}" is masking the vocal in the ${c.band.label}`
        : `"${c.a.trackName}" and "${c.b.trackName}" overlap in the ${c.band.label}`,
      detail:
        `Both tracks carry significant energy in the ${c.band.label}, within ` +
        `${(12 - c.overlap).toFixed(1)} dB of each other. When two sources occupy the same band at ` +
        `the same level, neither is clearly audible — carving a dip in "${yielder.trackName}" around ` +
        `${formatHz(centre)} gives "${winner.trackName}" room without turning anything down.`,
      measurements: [
        measurement(`${c.a.trackName} @ ${c.band.label}`, c.a.bands[c.band.id], "dB"),
        measurement(`${c.b.trackName} @ ${c.band.label}`, c.b.bands[c.band.id], "dB"),
        derived("Overlap score", c.overlap, "dB"),
      ],
      actions: [
        {
          type: "add_effect",
          trackId: yielder.trackId,
          effect: "eq",
          params: { midFreq: centre, midGain: -3, midQ: 1.4 },
        },
      ],
      confidence: "measured",
      trackIds: [c.a.trackId, c.b.trackId],
      range: { start: focus.start, end: focus.end },
    });
  }

  return out;
}

function bassTrackIds(ctx: ProjectContext): string[] {
  return ctx.tracks.filter((t) => t.role === "bass" || t.role === "drums").map((t) => t.id);
}

function lowEndActions(ctx: ProjectContext, tilt: number): AiAction[] {
  const bass = ctx.tracks.find((t) => t.role === "bass");
  if (!bass) return [];
  return [
    {
      type: "adjust_gain",
      trackId: bass.id,
      deltaDb: Number((-Math.min(4, (tilt - 12) / 2)).toFixed(1)),
    },
  ];
}

function widthActions(ctx: ProjectContext): AiAction[] {
  const hasWidth = ctx.masterEffects.some((e) => e.type === "width");
  if (hasWidth) return [];
  return [{ type: "add_effect", trackId: "master", effect: "width", params: { width: 0.9, bassMono: 120 } }];
}

function compressorReliefActions(ctx: ProjectContext, trackId: string): AiAction[] {
  const track = ctx.tracks.find((t) => t.id === trackId);
  const comp = track?.effects.find((e) => e.type === "compressor" && e.enabled);
  if (!comp) return [];
  return [{ type: "modify_effect", trackId, effectId: comp.id, params: { ratio: 2, threshold: -12 } }];
}

/* ─────────────────────── arrangement / producer ───────────────────────── */

function analyzeArrangementReport(req: ArrangementRequest): AiReport {
  const { context, sections } = req;
  const findings: Finding[] = [];
  const limitations: string[] = [];

  const measured = sections.filter((s) => s.measurement && !s.measurement.silent);

  if (context.sections.length === 0) {
    return {
      title: "Arrangement analysis",
      summary:
        "No sections are marked yet, so there is nothing to compare. Mark at least an intro, a verse and a chorus " +
        "(drag on the timeline ruler, or ask me to \"mark a chorus from 0:48 to 1:20\") and I can compare their energy and density.",
      findings: [],
      limitations: ["Arrangement analysis needs named sections."],
      generatedAt: Date.now(),
      provider: PROVIDER_ID,
    };
  }

  if (measured.length < sections.length) {
    limitations.push(`${sections.length - measured.length} section(s) rendered silent and were skipped.`);
  }

  /* energy comparison between the loudest "chorus-like" and "verse-like" sections */
  const named = (re: RegExp) => measured.filter((s) => re.test(s.name.toLowerCase()));
  const choruses = named(/chorus|drop|hook/);
  const verses = named(/verse|section a/);

  if (choruses.length && verses.length) {
    const chorusLufs = avg(choruses.map((s) => s.measurement!.lufs).filter(isNum));
    const verseLufs = avg(verses.map((s) => s.measurement!.lufs).filter(isNum));

    if (chorusLufs !== null && verseLufs !== null) {
      const lift = chorusLufs - verseLufs;
      const chorusDensity = avg(
        choruses.map((s) => context.sections.find((x) => x.id === s.id)?.density ?? 0),
      )!;
      const verseDensity = avg(
        verses.map((s) => context.sections.find((x) => x.id === s.id)?.density ?? 0),
      )!;

      if (lift < 1.5) {
        findings.push({
          id: newId("fnd"),
          severity: "warn",
          title: "The chorus does not lift out of the verse",
          detail:
            `The chorus measures ${chorusLufs.toFixed(1)} LUFS against ${verseLufs.toFixed(1)} LUFS in the verse — ` +
            `a lift of only ${lift.toFixed(1)} LU. Arrangement density is ${(chorusDensity * 100).toFixed(0)}% vs ` +
            `${(verseDensity * 100).toFixed(0)}%. A chorus normally reads as bigger through *more elements and wider ` +
            `spectrum*, not just more level. Adding a layer that is not already present in the verse does more than a fader move.`,
          measurements: [
            measurement("Chorus loudness", chorusLufs, "LUFS"),
            measurement("Verse loudness", verseLufs, "LUFS"),
            derived("Lift", lift, "LU"),
            derived("Chorus density", chorusDensity * 100, "%"),
            derived("Verse density", verseDensity * 100, "%"),
          ],
          actions: chorusLiftActions(context, choruses[0]),
          confidence: "measured",
          trackIds: [],
          range: { start: choruses[0].start, end: choruses[0].end },
        });
      } else {
        findings.push({
          id: newId("fnd"),
          severity: "info",
          title: "Chorus lift is working",
          detail: `The chorus sits ${lift.toFixed(1)} LU above the verse with ${(chorusDensity * 100).toFixed(0)}% arrangement density. That is a clear, healthy contrast.`,
          measurements: [
            measurement("Chorus loudness", chorusLufs, "LUFS"),
            measurement("Verse loudness", verseLufs, "LUFS"),
            derived("Lift", lift, "LU"),
          ],
          actions: [],
          confidence: "measured",
          trackIds: [],
          range: { start: choruses[0].start, end: choruses[0].end },
        });
      }
    }
  } else if (measured.length >= 2) {
    limitations.push(
      'No sections named "verse"/"chorus", so the energy comparison is between all sections rather than song parts.',
    );
  }

  /* flag sections that are all the same density — a flat arrangement */
  if (context.sections.length >= 3) {
    const densities = context.sections.map((s) => s.density);
    const spread = Math.max(...densities) - Math.min(...densities);
    if (spread < 0.15) {
      findings.push({
        id: newId("fnd"),
        severity: "warn",
        title: "Every section uses the same instrumentation",
        detail:
          `Arrangement density varies by only ${(spread * 100).toFixed(0)} percentage points across ` +
          `${context.sections.length} sections. Without elements entering and leaving, a listener has no ` +
          `sense of movement — the most effective fix is usually *removing* things from earlier sections rather than adding to later ones.`,
        measurements: context.sections.map((s) => derived(`${s.name} density`, s.density * 100, "%")),
        actions: [],
        confidence: "measured",
        trackIds: [],
        range: null,
      });
    }
  }

  /* per-section loudness table as an info finding */
  if (measured.length) {
    findings.push({
      id: newId("fnd"),
      severity: "info",
      title: "Section energy map",
      detail: measured
        .map((s) => {
          const ctxSec = context.sections.find((x) => x.id === s.id);
          return `${s.name} (${formatTime(s.start, false)}–${formatTime(s.end, false)}): ${
            s.measurement!.lufs !== null ? `${s.measurement!.lufs!.toFixed(1)} LUFS` : "loudness unmeasurable"
          }, ${ctxSec?.activeTrackNames.length ?? 0} active tracks`;
        })
        .join("\n"),
      measurements: measured.map((s) =>
        measurement(s.name, s.measurement!.lufs, "LUFS"),
      ),
      actions: [],
      confidence: "measured",
      trackIds: [],
      range: null,
    });
  }

  return {
    title: "Arrangement analysis",
    summary: findings.length
      ? `Compared ${measured.length} section(s) by measured loudness and instrumentation density.`
      : "Sections are marked but none of them rendered any audio.",
    findings,
    limitations,
    generatedAt: Date.now(),
    provider: PROVIDER_ID,
  };
}

function chorusLiftActions(ctx: ProjectContext, chorus: { id: string; start: number; end: number }): AiAction[] {
  const actions: AiAction[] = [];
  const ctxSection = ctx.sections.find((s) => s.id === chorus.id);
  const active = new Set(ctxSection?.activeTrackNames ?? []);

  // suggest bringing in a track that exists but is absent from the chorus
  const dormant = ctx.tracks.find(
    (t) => (t.kind === "audio" || t.kind === "midi") && t.clipCount > 0 && !active.has(t.name),
  );
  if (dormant) {
    actions.push({ type: "duplicate_region", start: chorus.start, end: chorus.end, trackIds: [dormant.id] });
  }

  // a high percussion layer is the cheapest genuine energy lift
  const hasHighPerc = ctx.tracks.some((t) => /hat|perc|shaker|tamb/i.test(t.name));
  if (!hasHighPerc) {
    actions.push({ type: "create_track", kind: "midi", role: "drums", name: "Chorus Percussion", instrument: "drum-kit" });
  }
  return actions;
}

function avg(v: number[]): number | null {
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
function isNum(v: number | null): v is number {
  return v !== null && Number.isFinite(v);
}

/* ──────────────────────────── intent routing ──────────────────────────── */

type Intent =
  | "analyze-mix"
  | "analyze-arrangement"
  | "generate"
  | "explain"
  | "adjust"
  | "navigate"
  | "describe"
  | "unknown";

interface ClassifiedIntent {
  intent: Intent;
  /** for generate */
  generateKind?: GenerateRequest["kind"];
  /** for adjust */
  trackHint?: string;
  deltaDb?: number;
}

function classify(message: string, ctx: ProjectContext): ClassifiedIntent {
  const m = message.toLowerCase().trim();

  if (/\b(mix|master|loud|clip|phase|mud|muddy|harsh|balance|eq|headroom|lufs|level)\b/.test(m) &&
      /\b(analy|check|review|why|what.?s wrong|problem|issue|sound|fix|improve)\b/.test(m)) {
    return { intent: "analyze-mix" };
  }
  if (/\b(arrangement|structure|section|chorus|verse|energy|boring|repetitive|flat)\b/.test(m)) {
    return { intent: "analyze-arrangement" };
  }
  if (/\b(write|generate|create|make|add|come up with)\b.*\b(chord|progression)\b/.test(m)) {
    return { intent: "generate", generateKind: "chords" };
  }
  if (/\b(write|generate|create|make|add)\b.*\b(bass|bassline|808)\b/.test(m)) {
    return { intent: "generate", generateKind: "bassline" };
  }
  if (/\b(write|generate|create|make|add)\b.*\b(drum|beat|groove|pattern|percussion)\b/.test(m)) {
    return { intent: "generate", generateKind: "drums" };
  }
  if (/\b(write|generate|create|make|add)\b.*\b(melody|lead|topline|hook)\b/.test(m)) {
    return { intent: "generate", generateKind: "melody" };
  }
  if (/\b(arp|arpegg)/.test(m)) {
    return { intent: "generate", generateKind: "arpeggio" };
  }
  if (/^(what|why|how|explain|teach|tell me about|help me understand)\b/.test(m) ||
      /\b(what does|what is|how does)\b/.test(m)) {
    return { intent: "explain" };
  }

  const gain = /\b(turn|bring|make|pull|push)\s+(\w[\w\s]*?)\s+(up|down|louder|quieter|softer)\b/.exec(m);
  if (gain) {
    const direction = /up|louder/.test(gain[3]) ? 1 : -1;
    const amount = /a lot|much|way/.test(m) ? 4 : /slightly|a bit|little|touch/.test(m) ? 1 : 2;
    return { intent: "adjust", trackHint: gain[2].trim(), deltaDb: direction * amount };
  }
  const db = /(-?\d+(?:\.\d+)?)\s*db/.exec(m);
  if (db && /\b(reduce|lower|cut|boost|raise|increase|turn)\b/.test(m)) {
    const magnitude = Math.abs(Number(db[1]));
    const down = /\b(reduce|lower|cut|down|quieter)\b/.test(m);
    const nameMatch = matchTrackName(m, ctx);
    return { intent: "adjust", trackHint: nameMatch?.name, deltaDb: down ? -magnitude : magnitude };
  }

  if (/\b(bigger|wider|fuller|punchier|brighter|warmer|weak|thin|small)\b/.test(m)) {
    return { intent: "analyze-mix" };
  }
  if (/\b(what|which|list|show|how many)\b.*\b(track|clip|section|project|tempo|key|bpm)\b/.test(m)) {
    return { intent: "describe" };
  }
  return { intent: "unknown" };
}

function matchTrackName(message: string, ctx: ProjectContext): TrackContext | null {
  const m = message.toLowerCase();
  // longest name first so "lead vocal" beats "vocal"
  const sorted = [...ctx.tracks].sort((a, b) => b.name.length - a.name.length);
  for (const t of sorted) {
    if (m.includes(t.name.toLowerCase())) return t;
  }
  // fall back to role words
  const roleWords: [RegExp, TrackContext["role"]][] = [
    [/\bvocal|vox|voice|singer\b/, "vocal"],
    [/\bdrum|kick|snare|beat\b/, "drums"],
    [/\bbass|808|sub\b/, "bass"],
    [/\bkeys|piano\b/, "keys"],
    [/\bguitar|gtr\b/, "guitar"],
    [/\bsynth|pad|lead\b/, "synth"],
  ];
  for (const [re, role] of roleWords) {
    if (re.test(m)) {
      const t = ctx.tracks.find((x) => x.role === role);
      if (t) return t;
    }
  }
  return null;
}

/* ─────────────────────────────── the provider ─────────────────────────── */

export class LocalProvider implements AiProvider {
  id = PROVIDER_ID;
  label = "Local analysis engine";
  capabilities = {
    chat: true,
    mixAnalysis: true,
    arrangementAnalysis: true,
    generation: true,
    tutor: true,
    remote: false,
  };

  async health() {
    return { ok: true, detail: "Runs in this browser. No data leaves the machine." };
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const { message, context } = req;
    const classified = classify(message, context);

    switch (classified.intent) {
      case "analyze-mix": {
        if (!req.measurements?.focus) {
          return {
            text:
              "I need to render and measure the audio before I can say anything about the mix. " +
              "Ask again with **Analyze mix** (or the Analyze button) so I can take real measurements — " +
              "I won't guess at levels I haven't measured.",
            actions: [],
            findings: [],
            intent: "analyze-mix",
            provider: this.id,
          };
        }
        const report = analyzeMixReport({
          context,
          focus: {
            start: req.measurements.focus.start,
            end: req.measurements.focus.end,
            label: context.selection.description,
          },
          master: req.measurements.focus,
          perTrack: req.measurements.perTrack,
        });
        return {
          text: renderReportText(report, message),
          actions: report.findings.flatMap((f) => f.actions),
          findings: report.findings,
          intent: "analyze-mix",
          provider: this.id,
        };
      }

      case "analyze-arrangement": {
        const report = analyzeArrangementReport({
          context,
          sections: context.sections.map((s) => ({
            id: s.id,
            name: s.name,
            start: s.start,
            end: s.end,
            measurement: null,
          })),
        });
        return {
          text: renderReportText(report, message),
          actions: report.findings.flatMap((f) => f.actions),
          findings: report.findings,
          intent: "analyze-arrangement",
          provider: this.id,
        };
      }

      case "generate": {
        const kind = classified.generateKind ?? "chords";
        const target = pickGenerationTarget(context, kind);
        if (!target) {
          return {
            text:
              `There is no MIDI track to put ${kind} on. I can create one — say "create a MIDI track for ${kind}" ` +
              `or add one from the track list, then ask again.`,
            actions: [
              {
                type: "create_track",
                kind: "midi",
                role: kind === "drums" ? "drums" : kind === "bassline" ? "bass" : "keys",
                name: kind === "drums" ? "Drums" : kind === "bassline" ? "Bass" : "Keys",
                instrument: kind === "drums" ? "drum-kit" : kind === "bassline" ? "bass-synth" : "poly-synth",
              },
            ],
            findings: [],
            intent: "generate",
            provider: this.id,
          };
        }
        const result = await this.generate({
          context,
          kind,
          trackId: target.id,
          start: req.measurements?.focus?.start ?? 0,
          bars: 8,
          prompt: message,
        });
        return { text: result.text, actions: result.actions, findings: [], intent: "generate", provider: this.id };
      }

      case "adjust": {
        const track = classified.trackHint
          ? matchTrackName(classified.trackHint, context) ?? matchTrackName(message, context)
          : matchTrackName(message, context);
        if (!track) {
          return {
            text:
              `I couldn't tell which track you mean. Your tracks are: ${context.tracks.map((t) => t.name).join(", ")}. ` +
              `Select one, or name it explicitly.`,
            actions: [],
            findings: [],
            intent: "adjust",
            provider: this.id,
          };
        }
        const delta = classified.deltaDb ?? -2;
        return {
          text:
            `"${track.name}" currently sits at ${track.volumeDb.toFixed(1)} dB. ` +
            `Here's the change — review it before applying.`,
          actions: [{ type: "adjust_gain", trackId: track.id, deltaDb: delta }],
          findings: [],
          intent: "adjust",
          provider: this.id,
        };
      }

      case "explain": {
        const text = await this.explain({
          context,
          topic: message,
          measurement: req.measurements?.focus ?? null,
          trackId: matchTrackName(message, context)?.id ?? null,
        });
        return { text, actions: [], findings: [], intent: "explain", provider: this.id };
      }

      case "describe":
        return {
          text: describeProject(context),
          actions: [],
          findings: [],
          intent: "describe",
          provider: this.id,
        };

      default:
        return {
          text: unknownIntentReply(context, message),
          actions: [],
          findings: [],
          intent: "unknown",
          provider: this.id,
        };
    }
  }

  async analyzeMix(req: AnalysisRequest): Promise<AiReport> {
    return analyzeMixReport(req);
  }

  async analyzeArrangement(req: ArrangementRequest): Promise<AiReport> {
    return analyzeArrangementReport(req);
  }

  async generate(req: GenerateRequest): Promise<{ actions: AiAction[]; text: string }> {
    const { context } = req;
    const tonic = context.keyConfidence === "unset" ? 0 : tonicFromKeyName(context.key);
    const mode = /minor/i.test(context.key) ? "minor" : "major";
    const beatsPerBar = Number(context.timeSignature.split("/")[0]) || 4;

    const options = {
      bpm: context.bpm,
      beatsPerBar,
      bars: Math.max(1, Math.min(32, req.bars)),
      tonic,
      mode: mode as "major" | "minor",
      prompt: req.prompt,
      seed: Math.floor(Math.random() * 1e9),
    };

    const gen =
      req.kind === "chords"
        ? generateChords(options)
        : req.kind === "bassline"
          ? generateBassline(options)
          : req.kind === "drums"
            ? generateDrums(options)
            : req.kind === "arpeggio"
              ? generateArpeggio(options)
              : generateMelody(options);

    const barLen = (60 / context.bpm) * beatsPerBar;
    const duration = options.bars * barLen;

    const action: AiAction = {
      type: "create_midi",
      trackId: req.trackId,
      start: req.start,
      duration,
      notes: gen.notes,
    };

    const trackName = context.tracks.find((t) => t.id === req.trackId)?.name ?? "the track";
    const keyNote = context.keyConfidence === "unset"
      ? " Your project key isn't set, so I used C — set the key in the transport bar and regenerate for something that fits."
      : "";
    const pitchRange = gen.notes.length
      ? `${pitchName(Math.min(...gen.notes.map((n) => n.pitch)))}–${pitchName(Math.max(...gen.notes.map((n) => n.pitch)))}`
      : "";

    return {
      actions: [action],
      text:
        `${gen.description}. ${gen.notes.length} notes across ${options.bars} bars ` +
        `(${formatTime(duration, false)}) for "${trackName}", range ${pitchRange}.${keyNote}\n\n` +
        `Preview it before applying — nothing is written until you say so.`,
    };
  }

  async explain(req: ExplainRequest): Promise<string> {
    return explainTopic(req);
  }
}

function tonicFromKeyName(key: string): number {
  const note = key.split(" ")[0];
  const i = NOTE_NAMES.indexOf(note as (typeof NOTE_NAMES)[number]);
  return i >= 0 ? i : 0;
}

function pickGenerationTarget(ctx: ProjectContext, kind: GenerateRequest["kind"]): TrackContext | null {
  const wantRole = kind === "drums" ? "drums" : kind === "bassline" ? "bass" : null;
  const midi = ctx.tracks.filter((t) => t.kind === "midi");
  if (!midi.length) return null;
  if (wantRole) {
    const match = midi.find((t) => t.role === wantRole);
    if (match) return match;
  }
  // prefer an empty MIDI track so we don't stack on top of existing material
  return midi.find((t) => t.clipCount === 0) ?? midi[0];
}

function renderReportText(report: AiReport, question: string): string {
  const lines: string[] = [];
  lines.push(report.summary);

  if (report.findings.length) {
    lines.push("");
    for (const f of report.findings.slice(0, 5)) {
      const icon = f.severity === "critical" ? "●" : f.severity === "warn" ? "◐" : "○";
      lines.push(`${icon} **${f.title}**`);
      lines.push(f.detail);
      const shown = f.measurements.filter((m) => m.value !== null);
      if (shown.length) {
        lines.push(
          shown.map((m) => `${m.label}: ${m.value}${m.unit ? ` ${m.unit}` : ""}`).join(" · "),
        );
      }
      const missing = f.measurements.filter((m) => m.value === null);
      if (missing.length) {
        lines.push(`_Not measurable: ${missing.map((m) => m.label).join(", ")}._`);
      }
      lines.push("");
    }
  }

  if (report.limitations.length) {
    lines.push("**What I could not determine**");
    for (const l of report.limitations) lines.push(`- ${l}`);
  }

  void question;
  return lines.join("\n");
}

function describeProject(ctx: ProjectContext): string {
  const lines: string[] = [];
  lines.push(`**${ctx.name}** — ${ctx.bpm} BPM, ${ctx.timeSignature}, key ${ctx.key}, ${formatTime(ctx.durationSeconds, false)} long.`);
  lines.push("");
  lines.push(`**${ctx.tracks.length} tracks**`);
  for (const t of ctx.tracks) {
    const bits = [`${t.clipCount} clip${t.clipCount === 1 ? "" : "s"}`];
    if (t.noteCount) bits.push(`${t.noteCount} notes`);
    if (t.effects.length) bits.push(`${t.effects.length} fx`);
    if (t.muted) bits.push("muted");
    lines.push(`- ${t.name} (${t.role}) — ${bits.join(", ")}, ${t.volumeDb.toFixed(1)} dB`);
  }
  if (ctx.sections.length) {
    lines.push("");
    lines.push("**Sections**");
    for (const s of ctx.sections) lines.push(`- ${s.label} — ${s.activeTrackNames.length} tracks active`);
  }
  if (ctx.unmeasured.length) {
    lines.push("");
    lines.push(`_${ctx.unmeasured.join(". ")}._`);
  }
  return lines.join("\n");
}

function unknownIntentReply(ctx: ProjectContext, message: string): string {
  return [
    `I'm not sure what to do with "${message.slice(0, 80)}".`,
    "",
    "I'm the local analysis engine, so I work from measurements of your project rather than open-ended conversation. Things I can do right now:",
    "",
    "- **Analyse the mix** — real LUFS, true peak, tonal balance, masking between tracks, phase",
    "- **Analyse the arrangement** — section-by-section loudness and instrumentation density",
    "- **Generate MIDI** — chords, basslines, drum patterns, melodies, arpeggios in your key and tempo",
    "- **Explain what's happening** — why something sounds muddy, what a compressor control does",
    "- **Adjust the mix** — \"turn the bass down 2 dB\"",
    "",
    ctx.tracks.length === 0
      ? "Your project is empty — import some audio or add a track and I'll have something to work with."
      : `Currently selected: ${ctx.selection.description}.`,
    "",
    "_For open-ended musical conversation, point Settings › AI at a model endpoint — the HTTP provider sends this same project context to it._",
  ].join("\n");
}

/* ──────────────────────────────── tutor ───────────────────────────────── */

const CONCEPTS: { match: RegExp; title: string; body: string }[] = [
  {
    match: /\bcompressor|compression|threshold|ratio|attack|release\b/,
    title: "Compression",
    body:
      "A compressor turns down anything louder than the **threshold**, by the **ratio** (4:1 means 4 dB over the threshold becomes 1 dB over). " +
      "**Attack** is how fast it reacts — slow attack lets transients through, which keeps drums punchy; fast attack catches them, which flattens them. " +
      "**Release** is how fast it lets go; too fast and you hear it breathing, too slow and it never recovers between hits. " +
      "**Makeup gain** puts back the level you just removed, which is why compression makes things sound louder even though it only turns things down.",
  },
  {
    match: /\bmud|muddy|boxy|boom/,
    title: "Muddiness",
    body:
      "Mud almost always lives between **200 and 500 Hz**. Every instrument has energy there, so when several are present at once they stack up and the mix loses definition. " +
      "The fix is rarely a broad cut on the master — it's deciding which single source owns that region and dipping it on the others. " +
      "A high-pass filter on anything that isn't bass or kick (guitars, vocals, pads) buys a surprising amount of clarity.",
  },
  {
    match: /\blufs|loudness|loud|normali[sz]/,
    title: "Loudness and LUFS",
    body:
      "**LUFS** measures perceived loudness using a filter that approximates how the ear weights frequency, then gates out silence. " +
      "Streaming services normalise to a target (Spotify and Apple around -14 LUFS) — mastering louder than that just means they turn you down, and you lose the dynamics for nothing. " +
      "**True peak (dBTP)** is different: it measures what happens *between* samples after conversion back to analogue. Aim for -1 dBTP.",
  },
  {
    match: /\bmasking|mask|compet/,
    title: "Frequency masking",
    body:
      "Two sounds occupying the same frequency band at similar levels make each other harder to hear — the ear can't separate them. " +
      "It's why a mix can be 'loud but unclear'. The solution is subtractive: decide which source owns each band, then carve a narrow dip in the competing source at that frequency. " +
      "Turning things up instead just moves the problem.",
  },
  {
    match: /\bphase|correlation|mono|out of phase/,
    title: "Phase and mono compatibility",
    body:
      "**Stereo correlation** runs from +1 (identical channels) to -1 (perfectly inverted). Negative values mean the channels cancel when summed to mono — and a lot of playback is mono: phone speakers, club subs, Bluetooth. " +
      "Wide stereo effects and mic bleed are the usual causes. Keeping bass mono below about 120 Hz is standard practice because low frequencies are where cancellation costs the most energy.",
  },
  {
    match: /\beq|equali[sz]|frequency|filter|shelf|bell|q\b/,
    title: "EQ",
    body:
      "**Frequency** picks where, **gain** picks how much, **Q** picks how wide. Low Q is broad and musical; high Q is surgical and best for removing a specific resonance. " +
      "A **shelf** lifts or drops everything above/below a point; a **bell** affects a band around it; a **filter** removes everything past it. " +
      "As a rule: cut narrow to fix problems, boost wide to shape character.",
  },
  {
    match: /\breverb|room|space|wet|dry|predelay/,
    title: "Reverb",
    body:
      "**Size** sets how long the space rings; **pre-delay** is the gap before it starts, which is what keeps a vocal intelligible — the dry sound arrives first and the space arrives after. " +
      "**Damping** controls how fast high frequencies decay, and it's what separates a natural room from a metallic one. " +
      "The most common mistake is too much reverb at too little pre-delay, which smears everything together.",
  },
  {
    match: /\bcrest|dynamic range|transient|punch/,
    title: "Crest factor and punch",
    body:
      "**Crest factor** is peak minus RMS — the distance between the loudest moments and the average. High crest means transients stand out (punchy); low crest means everything is at the same level (flat). " +
      "Drums typically want 12-20 dB; a heavily limited master might sit at 6 dB. When you compress, you're trading crest factor for average loudness, and there is no free version of that trade.",
  },
  {
    match: /\bsidechain|duck/,
    title: "Sidechain and ducking",
    body:
      "Sidechaining makes one source control the compression of another — classically, the kick ducks the bass so both can be loud without fighting for the same low-end energy at the same instant. " +
      "It's a timing solution to a frequency problem, and it works because the ear integrates loudness over time.",
  },
];

function explainTopic(req: ExplainRequest): string {
  const { topic, context, measurement: m, trackId } = req;
  const t = topic.toLowerCase();

  const concept = CONCEPTS.find((c) => c.match.test(t));
  const lines: string[] = [];

  // If the question is about *this* project and we have measurements, lead with them.
  const aboutThis = /\bthis|my|the (mix|track|bass|vocal|drums|chorus|verse)\b/.test(t);
  const track = trackId ? context.tracks.find((x) => x.id === trackId) : null;

  if (aboutThis && m && !m.silent) {
    lines.push(`**What I measured${track ? ` on "${track.name}"` : ""}**`);
    const bands = bandProfile(m);
    const rows: string[] = [];
    if (m.lufs !== null) rows.push(`Loudness: ${m.lufs.toFixed(1)} LUFS`);
    rows.push(`Peak: ${m.peakDb.toFixed(1)} dBFS · RMS: ${m.rmsDb.toFixed(1)} dBFS · Crest: ${m.crestDb.toFixed(1)} dB`);
    if (m.stereoCorrelation !== null) rows.push(`Stereo correlation: ${m.stereoCorrelation.toFixed(2)}`);
    lines.push(rows.join("\n"));
    lines.push("");

    // ground the explanation in the actual numbers
    if (/mud|muddy|boxy/.test(t)) {
      const lowMid = bands.lowMid;
      const mid = bands.mid;
      if (lowMid !== null && mid !== null) {
        const excess = lowMid - mid;
        lines.push(
          excess > 4
            ? `The 250–600 Hz band measures ${excess.toFixed(1)} dB above the 600 Hz–1.5 kHz band here. ` +
              `That build-up is exactly what "muddy" describes — there is more energy in the low mids than the mids can cut through.`
            : `The 250–600 Hz band measures ${lowMid.toFixed(1)} dB against ${mid.toFixed(1)} dB in the mids — only ` +
              `${excess.toFixed(1)} dB difference. That is not an unusual low-mid build-up, so if it still sounds muddy to you, ` +
              `the cause is more likely masking between two specific sources than a broad tonal problem. Run a full mix analysis and I can name the pair.`,
        );
        lines.push("");
      }
    }
    if (/thin|weak|small/.test(t)) {
      const low = bands.low;
      const mid = bands.mid;
      if (low !== null && mid !== null) {
        lines.push(
          `Low band (60–120 Hz) is ${low.toFixed(1)} dB against ${mid.toFixed(1)} dB in the mids — a tilt of ${(low - mid).toFixed(1)} dB. ` +
            (low - mid < 4
              ? `That is genuinely light on low end, which is the most likely reason it feels small.`
              : `The low end is present, so "small" here is more likely about dynamics or arrangement density than tonal balance.`),
        );
        lines.push("");
      }
    }
  } else if (aboutThis && !m) {
    lines.push(
      "_I haven't measured this yet, so what follows is general — run **Analyze mix** and ask again and I'll ground it in your actual audio._",
    );
    lines.push("");
  } else if (aboutThis && m?.silent) {
    lines.push("This range rendered silent, so there is nothing to explain about it yet.");
    lines.push("");
  }

  if (concept) {
    lines.push(`**${concept.title}**`);
    lines.push(concept.body);
  } else if (!aboutThis) {
    lines.push(
      `I don't have a prepared explanation for that. I can explain compression, EQ, reverb, masking, phase, ` +
        `loudness/LUFS, crest factor, sidechaining, and muddiness — and I can ground any of them in measurements from your project.`,
    );
  }

  return lines.join("\n");
}
