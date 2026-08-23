/**
 * Audio file encoding for export.
 *
 * WAV (16/24/32-bit PCM) is written here directly — no dependency, no server round-trip,
 * bit-exact with what was rendered. MP3/AAC encoding is deliberately NOT faked: the
 * browser has no built-in encoder for them, so those formats are offered only when the
 * backend render service is reachable (see lib/ai/provider — same transport).
 */

export type WavBitDepth = 16 | 24 | 32;

export function encodeWav(buffer: AudioBuffer, bitDepth: WavBitDepth = 24): Blob {
  const numCh = buffer.numberOfChannels;
  const numFrames = buffer.length;
  const sampleRate = buffer.sampleRate;
  const isFloat = bitDepth === 32;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = numFrames * blockAlign;

  const headerSize = 44;
  const out = new ArrayBuffer(headerSize + dataSize);
  const view = new DataView(out);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, isFloat ? 3 : 1, true); // 3 = IEEE float
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));

  let offset = headerSize;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      switch (bitDepth) {
        case 16:
          view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
          offset += 2;
          break;
        case 24: {
          const v = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
          view.setUint8(offset, v & 0xff);
          view.setUint8(offset + 1, (v >> 8) & 0xff);
          view.setUint8(offset + 2, (v >> 16) & 0xff);
          offset += 3;
          break;
        }
        case 32:
          view.setFloat32(offset, s, true);
          offset += 4;
          break;
      }
    }
  }

  return new Blob([out], { type: "audio/wav" });
}

/* ─────────────────────────────── Opus ──────────────────────────────────── */

/**
 * Opus encoding uses the browser's own encoder (WebCodecs `AudioEncoder`) and our Ogg
 * muxer (lib/audio/ogg.ts) to wrap the packets into a playable file.
 *
 * Why Opus and not MP3: no browser exposes an MP3 encoder, so shipping "MP3 export"
 * would mean bundling a large LAME port or quietly handing over a WAV. Opus is exposed
 * natively, is a better codec at every bitrate, and plays in every current browser and
 * most players. AAC is available through the same path where the platform supports it,
 * but it needs an MP4 muxer rather than an Ogg one, which is not written.
 */
export const OPUS_SAMPLE_RATE = 48000;

export function opusEncodingSupported(): boolean {
  return typeof globalThis !== "undefined" && typeof (globalThis as { AudioEncoder?: unknown }).AudioEncoder === "function";
}

/** Whether this browser can actually encode Opus, not just whether the class exists. */
export async function checkOpusSupport(bitrate = 192000): Promise<boolean> {
  if (!opusEncodingSupported()) return false;
  try {
    const support = await AudioEncoder.isConfigSupported({
      codec: "opus",
      sampleRate: OPUS_SAMPLE_RATE,
      numberOfChannels: 2,
      bitrate,
    });
    return !!support.supported;
  } catch {
    return false;
  }
}

export interface OpusOptions {
  bitrate?: number;
  onProgress?: (fraction: number) => void;
}

/**
 * Encode an AudioBuffer to an Ogg Opus file.
 *
 * The buffer must already be at 48 kHz — Opus only operates there, and resampling
 * silently inside an export function would hide a quality decision from the user. The
 * export dialog renders at 48 kHz when this format is chosen.
 */
export async function encodeOpus(buffer: AudioBuffer, options: OpusOptions = {}): Promise<Blob> {
  if (!opusEncodingSupported()) {
    throw new Error(
      "This browser has no WebCodecs audio encoder, so Opus export is unavailable. Export WAV instead.",
    );
  }
  if (buffer.sampleRate !== OPUS_SAMPLE_RATE) {
    throw new Error(
      `Opus requires ${OPUS_SAMPLE_RATE} Hz; got ${buffer.sampleRate} Hz. Render at 48 kHz first.`,
    );
  }

  const { muxOpus } = await import("./ogg");
  const bitrate = options.bitrate ?? 192000;
  const channels = buffer.numberOfChannels;

  const packets: Uint8Array[] = [];
  const frameSamples: number[] = [];
  // libopus's default algorithmic delay; overridden below by whatever the encoder reports
  let preSkip = 312;
  let encoderError: Error | null = null;

  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      packets.push(bytes);
      // duration is microseconds; convert to 48 kHz sample frames for the granule clock
      frameSamples.push(
        chunk.duration ? Math.round((chunk.duration * OPUS_SAMPLE_RATE) / 1_000_000) : 960,
      );

      // the encoder hands back an OpusHead in decoderConfig.description — read the real
      // pre-skip from it rather than assuming, since a wrong value offsets the whole file
      const description = metadata?.decoderConfig?.description;
      if (description) {
        // description is ArrayBuffer | SharedArrayBuffer | ArrayBufferView depending on
        // the platform; copy out of it rather than trying to narrow every variant
        const bytes = ArrayBuffer.isView(description)
          ? new Uint8Array(description.buffer as ArrayBuffer).subarray(
              description.byteOffset,
              description.byteOffset + description.byteLength,
            )
          : new Uint8Array(description as ArrayBuffer);
        const d = new Uint8Array(bytes);
        if (d.length >= 12 && String.fromCharCode(...d.subarray(0, 8)) === "OpusHead") {
          preSkip = new DataView(d.buffer).getUint16(10, true);
        }
      }
    },
    error: (e: DOMException) => {
      encoderError = new Error(`Opus encoder failed: ${e.message}`);
    },
  });

  encoder.configure({
    codec: "opus",
    sampleRate: OPUS_SAMPLE_RATE,
    numberOfChannels: channels,
    bitrate,
  });

  // feed the buffer in one-second blocks, planar, as the encoder expects
  const BLOCK = OPUS_SAMPLE_RATE;
  const planar = new Float32Array(BLOCK * channels);

  for (let offset = 0; offset < buffer.length; offset += BLOCK) {
    if (encoderError) break;
    const count = Math.min(BLOCK, buffer.length - offset);
    for (let c = 0; c < channels; c++) {
      const src = buffer.getChannelData(c).subarray(offset, offset + count);
      planar.set(src, c * count);
    }

    const audioData = new AudioData({
      format: "f32-planar",
      sampleRate: OPUS_SAMPLE_RATE,
      numberOfFrames: count,
      numberOfChannels: channels,
      timestamp: Math.round((offset / OPUS_SAMPLE_RATE) * 1_000_000),
      data: planar.subarray(0, count * channels),
    });
    encoder.encode(audioData);
    audioData.close();

    options.onProgress?.(Math.min(0.95, offset / buffer.length));
    // yield so the encoder can drain and the UI stays responsive
    if ((offset / BLOCK) % 8 === 7) await new Promise((r) => setTimeout(r, 0));
  }

  await encoder.flush();
  encoder.close();
  if (encoderError) throw encoderError;
  if (packets.length === 0) throw new Error("The Opus encoder produced no data");

  options.onProgress?.(1);
  const ogg = muxOpus(packets, channels, preSkip, OPUS_SAMPLE_RATE, frameSamples);
  return new Blob([ogg], { type: "audio/ogg" });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function sanitizeFilename(name: string): string {
  return name.replace(/[^\w\-. ]+/g, "_").trim() || "export";
}
