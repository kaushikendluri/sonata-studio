/**
 * Main-thread client for the time-stretch worker.
 *
 * Falls back to processing inline when Workers are unavailable — slower and it will
 * block, but the operation still completes rather than silently doing nothing.
 */

import { newId } from "@/lib/id";
import type { StretchError, StretchResponse } from "./timestretch.worker";

export interface StretchResult {
  /** typed as owning a plain ArrayBuffer so it can be handed to copyToChannel */
  channels: Float32Array<ArrayBuffer>[];
  sampleRate: number;
}

let worker: Worker | null = null;
const pending = new Map<
  string,
  { resolve: (r: StretchResult) => void; reject: (e: Error) => void }
>();

function getWorker(): Worker | null {
  if (typeof window === "undefined" || typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./timestretch.worker.ts", import.meta.url));
    worker.onmessage = (ev: MessageEvent<StretchResponse | StretchError>) => {
      const msg = ev.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve({
          channels: msg.channels.map((b) => new Float32Array(b)),
          sampleRate: msg.sampleRate,
        });
      } else {
        entry.reject(new Error(msg.error));
      }
    };
    worker.onerror = (e) => {
      for (const [, entry] of pending) {
        entry.reject(new Error(e.message || "Time-stretch worker crashed"));
      }
      pending.clear();
      worker?.terminate();
      worker = null;
    };
    return worker;
  } catch {
    return null;
  }
}

/**
 * Process a region of an AudioBuffer.
 *
 * `timeRatio` 2 makes it twice as long; `semitones` shifts pitch without affecting the
 * resulting length. Both are applied in a single WSOLA pass.
 */
export function stretchRegion(
  buffer: AudioBuffer,
  startSample: number,
  endSample: number,
  timeRatio: number,
  semitones: number,
): Promise<StretchResult> {
  const from = Math.max(0, Math.floor(startSample));
  const to = Math.min(buffer.length, Math.ceil(endSample));
  if (to <= from) return Promise.reject(new Error("The selected region is empty"));

  const channels: ArrayBuffer[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const copy = new Float32Array(to - from);
    copy.set(buffer.getChannelData(c).subarray(from, to));
    channels.push(copy.buffer);
  }

  const w = getWorker();
  if (!w) {
    return import("./timestretch").then(({ processChannels }) => {
      const processed = processChannels(
        channels.map((b) => new Float32Array(b)),
        timeRatio,
        semitones,
      );
      // processChannels may return subarray views; copy so each owns its buffer
      return {
        channels: processed.map((c) => {
          const copy = new Float32Array(c.length);
          copy.set(c);
          return copy;
        }),
        sampleRate: buffer.sampleRate,
      };
    });
  }

  const id = newId("str");
  return new Promise<StretchResult>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pending.delete(id)) reject(new Error("Time-stretch timed out after 180 s"));
    }, 180_000);

    pending.set(id, {
      resolve: (r) => {
        clearTimeout(timeout);
        resolve(r);
      },
      reject: (e) => {
        clearTimeout(timeout);
        reject(e);
      },
    });

    w.postMessage(
      {
        id,
        kind: "stretch",
        channels,
        sampleRate: buffer.sampleRate,
        timeRatio,
        semitones,
      },
      channels,
    );
  });
}
