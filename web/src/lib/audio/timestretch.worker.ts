/// <reference lib="webworker" />
/**
 * Offline time-stretch / pitch-shift worker.
 *
 * WSOLA on a 30 s stereo file takes roughly a second — long enough to drop frames and
 * glitch playback if it ran on the main thread. The main thread extracts the region,
 * transfers the buffers here, and gets processed audio back.
 */

import { processChannels } from "./timestretch";

export interface StretchRequest {
  id: string;
  kind: "stretch";
  channels: ArrayBuffer[];
  sampleRate: number;
  timeRatio: number;
  semitones: number;
}

export interface StretchResponse {
  id: string;
  ok: true;
  channels: ArrayBuffer[];
  sampleRate: number;
}

export interface StretchError {
  id: string;
  ok: false;
  error: string;
}

self.onmessage = (ev: MessageEvent<StretchRequest>) => {
  const msg = ev.data;
  if (msg?.kind !== "stretch") return;

  try {
    const channels = msg.channels.map((b) => new Float32Array(b));
    if (channels.length === 0 || channels[0].length === 0) {
      throw new Error("Nothing to process — the selected region contains no audio");
    }

    const processed = processChannels(channels, msg.timeRatio, msg.semitones);

    // subarray views share their parent buffer, which cannot be transferred; copy first
    const out: ArrayBuffer[] = processed.map((c) => {
      const copy = new Float32Array(c.length);
      copy.set(c);
      return copy.buffer;
    });

    const res: StretchResponse = {
      id: msg.id,
      ok: true,
      channels: out,
      sampleRate: msg.sampleRate,
    };
    (self as unknown as Worker).postMessage(res, out);
  } catch (err) {
    const res: StretchError = {
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    (self as unknown as Worker).postMessage(res);
  }
};
