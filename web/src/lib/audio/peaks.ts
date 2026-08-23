/**
 * Multi-resolution waveform peak pyramid.
 *
 * Rendering a 5-minute stereo file at 48 kHz means 14 M samples per channel; scanning
 * that on every scroll frame is not viable. We precompute min/max pairs at several
 * zoom levels once at import time, store them as Int8 (±127 → ±1.0), and the renderer
 * picks the coarsest level that still gives >= 1 bucket per pixel.
 */

import type { PeakPyramid } from "@/lib/types";

/** samples-per-bucket for each pyramid level */
export const PEAK_LEVELS = [128, 512, 2048, 8192, 32768];

function toBase64(bytes: Int8Array): string {
  const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    s += String.fromCharCode(...u8.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

function fromBase64(b64: string): Int8Array {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Int8Array(u8.buffer);
}

/**
 * Build the pyramid. Layout per level: for each bucket, for each channel, [min, max].
 * i.e. stride = channels * 2.
 */
export function buildPeakPyramid(channels: Float32Array[]): PeakPyramid {
  const nCh = channels.length;
  const length = channels[0]?.length ?? 0;
  const data: string[] = [];

  for (const spb of PEAK_LEVELS) {
    const buckets = Math.max(1, Math.ceil(length / spb));
    const arr = new Int8Array(buckets * nCh * 2);
    for (let c = 0; c < nCh; c++) {
      const ch = channels[c];
      for (let b = 0; b < buckets; b++) {
        const from = b * spb;
        const to = Math.min(length, from + spb);
        let min = 0;
        let max = 0;
        for (let i = from; i < to; i++) {
          const v = ch[i];
          if (v < min) min = v;
          else if (v > max) max = v;
        }
        const base = (b * nCh + c) * 2;
        arr[base] = Math.max(-127, Math.round(min * 127));
        arr[base + 1] = Math.min(127, Math.round(max * 127));
      }
    }
    data.push(toBase64(arr));
  }

  return { levels: [...PEAK_LEVELS], data, channels: nCh };
}

export interface DecodedPeaks {
  levels: number[];
  arrays: Int8Array[];
  channels: number;
}

const cache = new WeakMap<PeakPyramid, DecodedPeaks>();

export function decodePeaks(p: PeakPyramid): DecodedPeaks {
  const hit = cache.get(p);
  if (hit) return hit;
  const decoded: DecodedPeaks = {
    levels: p.levels,
    arrays: p.data.map(fromBase64),
    channels: p.channels,
  };
  cache.set(p, decoded);
  return decoded;
}

export interface PeakColumn {
  min: number;
  max: number;
}

/**
 * Sample the pyramid into `width` columns covering [startSample, endSample).
 * Returns one column array per requested channel index.
 */
export function samplePeaks(
  pyramid: PeakPyramid,
  startSample: number,
  endSample: number,
  width: number,
  channel: number,
): PeakColumn[] {
  const dec = decodePeaks(pyramid);
  const span = Math.max(1, endSample - startSample);
  const samplesPerPixel = span / Math.max(1, width);

  // coarsest level whose bucket is still <= one pixel wide
  let levelIdx = 0;
  for (let i = 0; i < dec.levels.length; i++) {
    if (dec.levels[i] <= samplesPerPixel) levelIdx = i;
  }
  const spb = dec.levels[levelIdx];
  const arr = dec.arrays[levelIdx];
  const nCh = dec.channels;
  const ch = Math.min(channel, nCh - 1);
  const bucketCount = Math.floor(arr.length / (nCh * 2));

  const out: PeakColumn[] = new Array(width);
  for (let x = 0; x < width; x++) {
    const s0 = startSample + x * samplesPerPixel;
    const s1 = s0 + samplesPerPixel;
    const b0 = Math.max(0, Math.floor(s0 / spb));
    const b1 = Math.min(bucketCount, Math.max(b0 + 1, Math.ceil(s1 / spb)));
    let min = 0;
    let max = 0;
    for (let b = b0; b < b1; b++) {
      const base = (b * nCh + ch) * 2;
      const mn = arr[base] / 127;
      const mx = arr[base + 1] / 127;
      if (mn < min) min = mn;
      if (mx > max) max = mx;
    }
    out[x] = { min, max };
  }
  return out;
}
