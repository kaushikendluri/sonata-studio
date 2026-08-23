/**
 * The audio engine.
 *
 * Responsibilities:
 *   - own the AudioContext and the live channel-strip graph
 *   - schedule audio clips and MIDI notes ahead of the audio clock
 *   - report a playhead position derived from the audio clock (never from rAF/Date)
 *   - drive automation onto the real AudioParams, the same ones the bounce ramps
 *   - meter every channel
 *   - capture input for recording
 *
 * Scheduling model
 * ────────────────
 * Playback proceeds as a sequence of *passes*. A pass is a contiguous stretch of
 * timeline that will be played without a jump: `[tlStart, tlEnd)` beginning at
 * absolute context time `ctxStart`. With looping off there is exactly one pass
 * (position → project end). With looping on, a new pass is queued each time the
 * previous one nears its end, which is what makes loops seamless: the next pass's
 * sources are already scheduled on the audio clock before the current one ends.
 *
 * Position is then a pure function of `ctx.currentTime` and the pass list, so the
 * playhead can never drift from what you hear.
 */

import type { AudioClip, MidiClip, ProjectDoc } from "@/lib/types";
import { MASTER_ID, syncGraph, type ChannelStrip } from "./graph";
import { scheduleVoice, type ScheduledVoice } from "./instruments";
import { evaluateTargetValue } from "./automation";
import type { EffectContext } from "./effectNodes";

/** how far ahead of the audio clock we schedule note events */
const LOOKAHEAD = 0.25;
/** how often the scheduler wakes up */
const TICK_MS = 25;
/** queue the next loop pass this far before the current one ends */
const PASS_QUEUE_AHEAD = 0.5;
/** tail beyond the last event so reverbs/releases aren't cut off */
const TAIL = 2;

interface Pass {
  id: number;
  tlStart: number;
  tlEnd: number;
  ctxStart: number;
  /** MIDI notes already scheduled for this pass */
  scheduledNotes: Set<string>;
  /** audio clip sources scheduled for this pass */
  sources: AudioBufferSourceNode[];
  voices: ScheduledVoice[];
  /** metronome clicks already emitted, by beat index */
  clicks: Set<number>;
}

export interface TransportState {
  playing: boolean;
  recording: boolean;
  position: number;
}

export interface MeterReading {
  peak: number;
  rms: number;
}

export type EngineListener = (state: TransportState) => void;

export class AudioEngine {
  ctx: AudioContext | null = null;
  private strips = new Map<string, ChannelStrip>();
  private buffers = new Map<string, AudioBuffer>();
  private doc: ProjectDoc | null = null;

  private passes: Pass[] = [];
  private passSeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  private _playing = false;
  private _recording = false;
  /** position used while stopped, and the point playback resumes from */
  private _parkedPosition = 0;

  private listeners = new Set<EngineListener>();
  private meterCache = new Map<string, MeterReading>();
  private meterScratch = new Float32Array(2048);

  // recording
  private mediaStream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private recordChunks: BlobPart[] = [];
  private recordTrackId: string | null = null;
  private recordStartTl = 0;

  private latencyHint: AudioContextOptions["latencyHint"] = "interactive";

  /* ───────────────────────────── lifecycle ───────────────────────────── */

  /** Must be called from a user gesture the first time (browser autoplay policy). */
  async ensureContext(): Promise<AudioContext> {
    if (this.ctx && this.ctx.state !== "closed") {
      if (this.ctx.state === "suspended") await this.ctx.resume();
      return this.ctx;
    }
    const Ctor: typeof AudioContext =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctor({ latencyHint: this.latencyHint });
    if (this.ctx.state === "suspended") await this.ctx.resume();
    if (this.doc) this.applyDoc(this.doc);
    return this.ctx;
  }

  get isReady() {
    return !!this.ctx && this.ctx.state === "running";
  }

  setLatencyHint(hint: AudioContextOptions["latencyHint"]) {
    this.latencyHint = hint;
  }

  /** Rebuilds the context — needed when the user picks a different latency profile. */
  async restartContext() {
    const wasPlaying = this._playing;
    const pos = this.position();
    this.stop();
    for (const [, strip] of this.strips) {
      strip.input.disconnect();
      strip.output.disconnect();
    }
    this.strips.clear();
    this.buffers.clear();
    await this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    await this.ensureContext();
    this.seek(pos);
    if (wasPlaying) await this.play();
  }

  async setOutputDevice(deviceId: string | null): Promise<boolean> {
    const ctx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!ctx?.setSinkId) return false;
    try {
      await ctx.setSinkId(deviceId ?? "");
      return true;
    } catch {
      return false;
    }
  }

  subscribe(fn: EngineListener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    const state: TransportState = {
      playing: this._playing,
      recording: this._recording,
      position: this.position(),
    };
    for (const fn of this.listeners) fn(state);
  }

  /* ─────────────────────────── document sync ─────────────────────────── */

  /**
   * Push the current document into the graph. Cheap and idempotent — the store
   * calls this on every change. Structural edits during playback (adding a clip,
   * moving one) re-schedule the affected pass.
   */
  applyDoc(doc: ProjectDoc, structuralChange = false) {
    const prev = this.doc;
    this.doc = doc;
    if (!this.ctx) return;

    syncGraph(this.ctx, this.strips, doc, {
      withAnalysers: true,
      destination: this.ctx.destination,
    });

    if (!this._playing) return;

    const needsReschedule =
      structuralChange ||
      !prev ||
      prev.clips !== doc.clips ||
      prev.bpm !== doc.bpm ||
      prev.loopEnabled !== doc.loopEnabled ||
      prev.loopStart !== doc.loopStart ||
      prev.loopEnd !== doc.loopEnd;

    if (needsReschedule) {
      const pos = this.position();
      this.clearScheduled();
      this.startPassesFrom(pos);
    }
  }

  registerBuffer(fileId: string, buffer: AudioBuffer) {
    this.buffers.set(fileId, buffer);
  }

  hasBuffer(fileId: string) {
    return this.buffers.has(fileId);
  }

  getBuffer(fileId: string) {
    return this.buffers.get(fileId) ?? null;
  }

  releaseBuffer(fileId: string) {
    this.buffers.delete(fileId);
  }

  /* ───────────────────────────── transport ───────────────────────────── */

  position(): number {
    if (!this._playing || !this.ctx) return this._parkedPosition;
    const now = this.ctx.currentTime;
    for (const p of this.passes) {
      const dur = p.tlEnd - p.tlStart;
      if (now >= p.ctxStart && now < p.ctxStart + dur) {
        return p.tlStart + (now - p.ctxStart);
      }
    }
    const last = this.passes[this.passes.length - 1];
    if (last && now >= last.ctxStart) return last.tlEnd;
    return this._parkedPosition;
  }

  get playing() {
    return this._playing;
  }

  get recording() {
    return this._recording;
  }

  async play() {
    const ctx = await this.ensureContext();
    if (this._playing || !this.doc) return;
    const from =
      this.doc.loopEnabled &&
      (this._parkedPosition < this.doc.loopStart || this._parkedPosition >= this.doc.loopEnd)
        ? this.doc.loopStart
        : this._parkedPosition;
    this._playing = true;
    this.startPassesFrom(from, ctx.currentTime + 0.06);
    this.startTimer();
    this.emit();
  }

  pause() {
    if (!this._playing) return;
    this._parkedPosition = this.position();
    this.halt();
    this.emit();
  }

  stop() {
    const wasPlaying = this._playing;
    this.halt();
    if (this._recording) void this.stopRecording();
    if (!wasPlaying) this._parkedPosition = 0;
    this.emit();
  }

  seek(time: number) {
    const t = Math.max(0, time);
    if (this._playing) {
      this.clearScheduled();
      this._parkedPosition = t;
      this.startPassesFrom(t, (this.ctx?.currentTime ?? 0) + 0.05);
    } else {
      this._parkedPosition = t;
    }
    this.emit();
  }

  private halt() {
    this._playing = false;
    this.clearScheduled();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private startTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  private clearScheduled() {
    const when = this.ctx ? this.ctx.currentTime : 0;
    for (const p of this.passes) {
      for (const s of p.sources) {
        try {
          s.stop(when);
        } catch {
          /* already stopped */
        }
        s.onended = null;
      }
      for (const v of p.voices) v.stop(when);
    }
    this.passes = [];
  }

  /* ────────────────────────────── scheduling ─────────────────────────── */

  private projectEnd(): number {
    if (!this.doc) return 0;
    let end = 0;
    for (const c of this.doc.clips) end = Math.max(end, c.start + c.duration);
    for (const m of this.doc.markers) end = Math.max(end, m.time);
    for (const s of this.doc.sections) end = Math.max(end, s.end);
    return end;
  }

  private startPassesFrom(from: number, ctxStart?: number) {
    if (!this.ctx || !this.doc) return;
    const start = ctxStart ?? this.ctx.currentTime + 0.05;
    this._parkedPosition = from;
    const pass = this.makePass(from, ctxStart === undefined ? start : start);
    if (pass) this.queuePass(pass);
  }

  private makePass(tlStart: number, ctxStart: number): Pass | null {
    if (!this.doc) return null;
    const loop = this.doc.loopEnabled && this.doc.loopEnd > this.doc.loopStart;
    const end = loop ? this.doc.loopEnd : this.projectEnd() + TAIL;
    if (end <= tlStart) return null;
    return {
      id: this.passSeq++,
      tlStart,
      tlEnd: end,
      ctxStart,
      scheduledNotes: new Set(),
      sources: [],
      voices: [],
      clicks: new Set(),
    };
  }

  private queuePass(pass: Pass) {
    this.passes.push(pass);
    this.scheduleAudioClips(pass);
  }

  /**
   * Audio clips are scheduled for the whole pass up front. There are few of them and
   * a single BufferSource per clip means no seams inside a clip, ever.
   */
  private scheduleAudioClips(pass: Pass) {
    if (!this.ctx || !this.doc) return;
    const doc = this.doc;

    for (const clip of doc.clips) {
      if (clip.kind !== "audio" || clip.muted) continue;
      const track = doc.tracks.find((t) => t.id === clip.trackId);
      if (!track) continue;
      const strip = this.strips.get(track.id);
      if (!strip) continue;
      const buffer = this.buffers.get(clip.fileId);
      if (!buffer) continue; // still loading — a later applyDoc re-schedules

      const clipEnd = clip.start + clip.duration;
      if (clipEnd <= pass.tlStart || clip.start >= pass.tlEnd) continue;

      // portion of the clip that falls inside this pass
      const playFrom = Math.max(clip.start, pass.tlStart);
      const playTo = Math.min(clipEnd, pass.tlEnd);
      if (playTo - playFrom < 0.001) continue;

      const rate = clip.playbackRate > 0 ? clip.playbackRate : 1;
      const intoClip = playFrom - clip.start;
      const sourceOffset = clip.offset + intoClip * rate;
      const sourceDuration = (playTo - playFrom) * rate;

      if (sourceOffset >= buffer.duration) continue;

      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = rate;
      src.loop = false;

      const clipGain = this.ctx.createGain();
      src.connect(clipGain).connect(strip.input);

      const when = pass.ctxStart + (playFrom - pass.tlStart);
      const dur = Math.min(sourceDuration, buffer.duration - sourceOffset) / rate;

      this.applyClipEnvelope(clipGain.gain, clip, when, dur, intoClip);

      try {
        src.start(when, sourceOffset, Math.min(sourceDuration, buffer.duration - sourceOffset));
      } catch {
        continue;
      }
      src.onended = () => {
        src.disconnect();
        clipGain.disconnect();
      };
      pass.sources.push(src);
      void dur;
    }
  }

  /** Clip gain + fades, expressed as scheduled AudioParam automation. */
  private applyClipEnvelope(
    gain: AudioParam,
    clip: AudioClip,
    when: number,
    duration: number,
    alreadyElapsed: number,
  ) {
    const g = Math.max(0, clip.gain);
    const fadeIn = Math.max(0, clip.fadeIn);
    const fadeOut = Math.max(0, clip.fadeOut);

    gain.cancelScheduledValues(when);

    // if we started mid-fade-in, begin at the partial value
    if (alreadyElapsed < fadeIn) {
      const startFrac = fadeIn > 0 ? alreadyElapsed / fadeIn : 1;
      gain.setValueAtTime(g * startFrac, when);
      gain.linearRampToValueAtTime(g, when + (fadeIn - alreadyElapsed));
    } else {
      gain.setValueAtTime(g, when);
    }

    const clipEndAt = when + duration;
    if (fadeOut > 0) {
      const fadeStart = Math.max(when, clipEndAt - fadeOut);
      gain.setValueAtTime(gain.value >= 0 ? g : g, fadeStart);
      gain.linearRampToValueAtTime(0.0001, clipEndAt);
    }
  }

  /** MIDI + metronome are scheduled incrementally within the lookahead window. */
  private scheduleEvents(pass: Pass, horizonCtx: number) {
    if (!this.ctx || !this.doc) return;
    const doc = this.doc;
    const horizonTl = pass.tlStart + (horizonCtx - pass.ctxStart);

    for (const clip of doc.clips) {
      if (clip.kind !== "midi" || clip.muted) continue;
      const track = doc.tracks.find((t) => t.id === clip.trackId);
      if (!track?.instrument) continue;
      const strip = this.strips.get(track.id);
      if (!strip) continue;

      const midi = clip as MidiClip;
      const clipEnd = clip.start + clip.duration;
      if (clipEnd <= pass.tlStart || clip.start >= pass.tlEnd) continue;

      for (const note of midi.notes) {
        const tlStart = clip.start + note.start;
        const tlEnd = Math.min(clipEnd, tlStart + note.duration);
        if (tlEnd <= pass.tlStart || tlStart >= pass.tlEnd) continue;
        if (tlStart > horizonTl) continue;
        // a note already in progress when we jumped in is skipped rather than
        // retriggered — retriggering mid-note is audibly wrong
        if (tlStart < pass.tlStart) continue;

        const key = `${clip.id}:${note.id}`;
        if (pass.scheduledNotes.has(key)) continue;
        pass.scheduledNotes.add(key);

        const at = pass.ctxStart + (tlStart - pass.tlStart);
        const endAt = pass.ctxStart + (tlEnd - pass.tlStart);
        pass.voices.push(
          scheduleVoice(
            this.ctx,
            strip.input,
            track.instrument,
            note.pitch,
            note.velocity * clip.gain,
            at,
            endAt,
          ),
        );
      }
    }

    if (doc.metronome) this.scheduleMetronome(pass, horizonTl);
  }

  private metronomeGain: GainNode | null = null;
  private metronomeVolume = 0.5;

  setMetronomeVolume(v: number) {
    this.metronomeVolume = Math.max(0, Math.min(1, v));
    if (this.metronomeGain) this.metronomeGain.gain.value = this.metronomeVolume;
  }

  private scheduleMetronome(pass: Pass, horizonTl: number) {
    if (!this.ctx || !this.doc) return;
    if (!this.metronomeGain) {
      this.metronomeGain = this.ctx.createGain();
      this.metronomeGain.gain.value = this.metronomeVolume;
      this.metronomeGain.connect(this.ctx.destination);
    }
    const beat = 60 / this.doc.bpm;
    const perBar = this.doc.timeSignature.numerator;
    const firstBeat = Math.ceil(pass.tlStart / beat);
    const lastBeat = Math.floor(Math.min(horizonTl, pass.tlEnd) / beat);

    for (let b = firstBeat; b <= lastBeat; b++) {
      if (pass.clicks.has(b)) continue;
      pass.clicks.add(b);
      const at = pass.ctxStart + (b * beat - pass.tlStart);
      const downbeat = b % perBar === 0;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.frequency.value = downbeat ? 1600 : 1000;
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(downbeat ? 0.5 : 0.28, at + 0.001);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.05);
      osc.connect(g).connect(this.metronomeGain);
      osc.start(at);
      osc.stop(at + 0.06);
    }
  }

  /* ─────────────────────────────── tick ──────────────────────────────── */

  private tick() {
    if (!this.ctx || !this.doc || !this._playing) return;
    const now = this.ctx.currentTime;
    const horizon = now + LOOKAHEAD;

    for (const pass of this.passes) this.scheduleEvents(pass, horizon);

    const last = this.passes[this.passes.length - 1];
    if (last) {
      const lastEndsAt = last.ctxStart + (last.tlEnd - last.tlStart);
      if (now > lastEndsAt - PASS_QUEUE_AHEAD) {
        if (this.doc.loopEnabled && this.doc.loopEnd > this.doc.loopStart) {
          const next = this.makePass(this.doc.loopStart, lastEndsAt);
          if (next) this.queuePass(next);
        } else if (now >= lastEndsAt) {
          // reached the end of the project
          this._parkedPosition = this.projectEnd();
          this.halt();
          this.emit();
          return;
        }
      }
    }

    // retire finished passes (keep the current one)
    if (this.passes.length > 1) {
      const cur = this.passes.findIndex((p) => {
        const d = p.tlEnd - p.tlStart;
        return now >= p.ctxStart && now < p.ctxStart + d;
      });
      if (cur > 0) this.passes.splice(0, cur);
    }

    this.applyAutomation();
    this.emit();
  }

  /**
   * Automation, evaluated at TICK_MS (40 Hz) and written to the same AudioParams the
   * offline bounce ramps — `bind()` on each effect node — so live playback and export
   * follow identical paths rather than two implementations that can drift.
   *
   * What is quantised here is how often a new *target* is computed, not the resulting
   * signal: `setTargetAtTime` interpolates between targets on the audio clock. That is
   * inaudible for fader, filter and gain moves. Audio-rate modulation (FM, ring
   * modulation) would need AudioWorklet-based effects — see ARCHITECTURE.md §8.
   */
  private applyAutomation() {
    if (!this.doc || !this.ctx) return;
    const pos = this.position();
    const anySolo = this.doc.tracks.some((t) => t.soloed && t.kind !== "master");
    const effectCtx: EffectContext = { bpm: this.doc.bpm };

    for (const track of this.doc.tracks) {
      const strip = this.strips.get(track.id);
      if (!strip) continue;
      let volume = track.volume;
      let pan = track.pan;
      let effectOverrides: Map<string, Record<string, number>> | null = null;

      for (const lane of track.automation) {
        const res = evaluateTargetValue(lane, track, pos);
        if (!res) continue;
        if (res.target.kind === "volume") volume = res.value;
        else if (res.target.kind === "pan") pan = res.value;
        else if (res.target.effectId && res.target.paramId) {
          effectOverrides ??= new Map();
          const cur = effectOverrides.get(res.target.effectId) ?? {};
          cur[res.target.paramId] = res.value;
          effectOverrides.set(res.target.effectId, cur);
        }
      }

      const audible = track.soloed || (!anySolo && !track.muted);
      strip.fader.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.01);
      strip.panner.pan.setTargetAtTime(
        Math.max(-1, Math.min(1, pan)),
        this.ctx.currentTime,
        0.01,
      );
      strip.muteGain.gain.setTargetAtTime(audible ? 1 : 0, this.ctx.currentTime, 0.008);

      if (effectOverrides) {
        for (const [effectId, overrides] of effectOverrides) {
          const entry = strip.effects.get(effectId);
          const source = track.effects.find((e) => e.id === effectId);
          if (!entry || !source) continue;
          /*
           * Write straight to the bound AudioParams — the same ones the offline bounce
           * ramps — so live playback and export follow identical paths. Only parameters
           * with no AudioParam behind them fall back to rebuilding the node, and those
           * cannot be automated in the first place.
           */
          let fallback: Record<string, number> | null = null;
          for (const [paramId, value] of Object.entries(overrides)) {
            const targets = entry.node.bind(paramId, effectCtx);
            if (targets?.length) {
              for (const t of targets) {
                const mapped = t.map(value);
                if (Number.isFinite(mapped)) {
                  t.param.setTargetAtTime(mapped, this.ctx.currentTime, 0.01);
                }
              }
            } else {
              fallback ??= {};
              fallback[paramId] = value;
            }
          }
          if (fallback) {
            entry.node.update({ ...source, params: { ...source.params, ...fallback } }, effectCtx);
          }
        }
      }
    }
  }

  /* ────────────────────────────── metering ───────────────────────────── */

  /** Peak + RMS in dBFS for one channel strip. Reads the analyser directly — no state. */
  meter(trackId: string): MeterReading {
    const strip = this.strips.get(trackId);
    const cached = this.meterCache.get(trackId) ?? { peak: -100, rms: -100 };
    if (!strip?.analyser) return cached;

    const size = Math.min(strip.analyser.fftSize, this.meterScratch.length);
    const buf = this.meterScratch.subarray(0, size);
    strip.analyser.getFloatTimeDomainData(buf);

    let peak = 0;
    let sum = 0;
    for (let i = 0; i < size; i++) {
      const a = Math.abs(buf[i]);
      if (a > peak) peak = a;
      sum += buf[i] * buf[i];
    }
    const toDb = (v: number) => (v > 0 ? Math.max(-100, 20 * Math.log10(v)) : -100);
    const reading: MeterReading = { peak: toDb(peak), rms: toDb(Math.sqrt(sum / size)) };
    this.meterCache.set(trackId, reading);
    return reading;
  }

  masterMeter(): MeterReading {
    return this.meter(MASTER_ID);
  }

  /** Live master spectrum, for the analyzer panel. Returns dB magnitudes. */
  masterSpectrum(out: Float32Array<ArrayBuffer>): boolean {
    const strip = this.strips.get(MASTER_ID);
    if (!strip?.analyser) return false;
    if (out.length < strip.analyser.frequencyBinCount) return false;
    strip.analyser.getFloatFrequencyData(out);
    return true;
  }

  get analyserBinCount(): number {
    return this.strips.get(MASTER_ID)?.analyser?.frequencyBinCount ?? 0;
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  /** Estimated round-trip latency, reported by the browser. */
  get outputLatency(): number {
    const c = this.ctx as (AudioContext & { outputLatency?: number }) | null;
    return (c?.outputLatency ?? 0) + (c?.baseLatency ?? 0);
  }

  /* ───────────────────────────── recording ───────────────────────────── */

  async listDevices(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    return navigator.mediaDevices.enumerateDevices();
  }

  async startRecording(trackId: string, inputDeviceId: string | null): Promise<void> {
    await this.ensureContext();
    if (this._recording) throw new Error("Already recording");

    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: inputDeviceId ? { exact: inputDeviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find(
      (m) => MediaRecorder.isTypeSupported(m),
    );
    if (!mime) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
      throw new Error("This browser cannot record audio (no supported MediaRecorder codec)");
    }

    this.recordChunks = [];
    this.recorder = new MediaRecorder(this.mediaStream, { mimeType: mime });
    this.recorder.ondataavailable = (e) => {
      if (e.data.size > 0) this.recordChunks.push(e.data);
    };
    this.recordTrackId = trackId;
    this.recordStartTl = this.position();
    this.recorder.start(250);
    this._recording = true;
    this.emit();
  }

  /** Returns the captured blob plus where on the timeline it should land. */
  async stopRecording(): Promise<{ blob: Blob; trackId: string; startTime: number } | null> {
    if (!this.recorder || !this._recording) return null;
    const recorder = this.recorder;
    const trackId = this.recordTrackId!;
    const startTime = this.recordStartTl;

    const blob = await new Promise<Blob>((resolve) => {
      recorder.onstop = () => resolve(new Blob(this.recordChunks, { type: recorder.mimeType }));
      recorder.stop();
    });

    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.mediaStream = null;
    this.recorder = null;
    this.recordChunks = [];
    this.recordTrackId = null;
    this._recording = false;
    this.emit();

    return blob.size > 0 ? { blob, trackId, startTime } : null;
  }

  /** Live input level while armed, for the record meter. */
  async monitorInput(): Promise<AnalyserNode | null> {
    if (!this.ctx || !this.mediaStream) return null;
    const src = this.ctx.createMediaStreamSource(this.mediaStream);
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    return analyser;
  }

  dispose() {
    this.halt();
    for (const [, strip] of this.strips) {
      strip.input.disconnect();
      strip.output.disconnect();
    }
    this.strips.clear();
    this.buffers.clear();
    void this.ctx?.close();
    this.ctx = null;
  }
}

/** Module-level singleton — one audio device per app, as in a real DAW. */
let engineInstance: AudioEngine | null = null;

export function getEngine(): AudioEngine {
  engineInstance ??= new AudioEngine();
  return engineInstance;
}
