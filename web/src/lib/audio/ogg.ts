/**
 * Ogg container muxer for Opus streams (RFC 3533 pages, RFC 7845 Opus mapping).
 *
 * WebCodecs gives us an Opus *encoder* but no container: `AudioEncoder` emits bare
 * encoded packets, and a bare Opus packet stream is not a file anything will play. This
 * writes the pages, the lacing table, the CRC and the two mandatory header packets so
 * the result is a real `.opus` file.
 *
 * Pure data manipulation — no browser APIs — so the framing is verifiable in Node even
 * though the encoder behind it is the browser's. See scripts/verify-ogg.ts, which parses
 * the output back and checks every page CRC and packet boundary.
 */

/** Ogg uses CRC-32 with polynomial 0x04c11db7, no input/output reflection, zero init. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

export function oggCrc(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) & 0xff) ^ data[i]]) >>> 0;
  }
  return crc >>> 0;
}

export const HEADER_TYPE = {
  CONTINUED: 0x01,
  BEGIN_OF_STREAM: 0x02,
  END_OF_STREAM: 0x04,
} as const;

/**
 * Build one Ogg page. `segments` is the lacing table; `payload` its concatenated data.
 * Callers should use `OggWriter`, which handles segmentation.
 */
function buildPage(
  headerType: number,
  granulePosition: number,
  serial: number,
  sequence: number,
  segments: number[],
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (segments.length > 255) throw new Error("an Ogg page holds at most 255 segments");

  const page = new Uint8Array(27 + segments.length + payload.length);
  const view = new DataView(page.buffer);

  page[0] = 0x4f; // 'O'
  page[1] = 0x67; // 'g'
  page[2] = 0x67; // 'g'
  page[3] = 0x53; // 'S'
  page[4] = 0; // stream structure version
  page[5] = headerType;

  // granule position is a signed 64-bit LE value; ours never exceeds 2^53
  const lo = granulePosition >>> 0;
  const hi = Math.floor(granulePosition / 4294967296);
  view.setUint32(6, lo, true);
  view.setUint32(10, hi, true);

  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  view.setUint32(22, 0, true); // CRC placeholder — must be zero while computing
  page[26] = segments.length;

  for (let i = 0; i < segments.length; i++) page[27 + i] = segments[i];
  page.set(payload, 27 + segments.length);

  view.setUint32(22, oggCrc(page), true);
  return page;
}

/**
 * Splits packets into 255-byte lacing segments and groups them into pages.
 *
 * The subtlety worth stating: a packet whose length is an exact multiple of 255 must be
 * terminated by an explicit zero-length segment, otherwise a decoder cannot tell that the
 * packet ended rather than continuing into the next page.
 */
export class OggWriter {
  private pages: Uint8Array[] = [];
  private sequence = 0;
  private segments: number[] = [];
  private payload: Uint8Array[] = [];
  private payloadLength = 0;
  private pendingGranule = 0;
  private serial: number;

  constructor(serial: number) {
    this.serial = serial;
  }

  /** Queue one packet. `granulePosition` is the stream position after this packet. */
  writePacket(packet: Uint8Array, granulePosition: number, flags = 0): void {
    const lacing: number[] = [];
    let remaining = packet.length;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    lacing.push(remaining); // the terminating segment, possibly 0

    // a packet must not straddle more segments than a page can hold
    if (lacing.length > 255) {
      throw new Error("packet is too large for a single Ogg page");
    }
    if (this.segments.length + lacing.length > 255) {
      this.flushPage(0);
    }

    this.segments.push(...lacing);
    this.payload.push(packet);
    this.payloadLength += packet.length;
    this.pendingGranule = granulePosition;

    if (flags & HEADER_TYPE.BEGIN_OF_STREAM || flags & HEADER_TYPE.END_OF_STREAM) {
      this.flushPage(flags);
    }
  }

  /** Emit the buffered segments as a page. */
  flushPage(flags: number): void {
    if (this.segments.length === 0) return;
    const payload = new Uint8Array(this.payloadLength);
    let at = 0;
    for (const p of this.payload) {
      payload.set(p, at);
      at += p.length;
    }
    this.pages.push(
      buildPage(flags, this.pendingGranule, this.serial, this.sequence++, this.segments, payload),
    );
    this.segments = [];
    this.payload = [];
    this.payloadLength = 0;
  }

  /** Force a page boundary — the two header packets each require their own page. */
  finishHeaderPage(flags: number): void {
    this.flushPage(flags);
  }

  finish(): Uint8Array<ArrayBuffer> {
    // any remainder becomes the final page, marked end-of-stream
    if (this.segments.length > 0) this.flushPage(HEADER_TYPE.END_OF_STREAM);
    else if (this.pages.length > 0) {
      // re-stamp the last page as EOS
      const last = this.pages[this.pages.length - 1];
      last[5] |= HEADER_TYPE.END_OF_STREAM;
      const view = new DataView(last.buffer, last.byteOffset, last.byteLength);
      view.setUint32(22, 0, true);
      view.setUint32(22, oggCrc(last), true);
    }

    let total = 0;
    for (const p of this.pages) total += p.length;
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of this.pages) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

/* ───────────────────────── Opus header packets ─────────────────────────── */

/**
 * OpusHead — RFC 7845 §5.1.
 *
 * `preSkip` is the encoder's algorithmic delay in 48 kHz samples, which a decoder
 * discards from the front. Getting it wrong offsets the whole file, so it is taken from
 * the encoder rather than assumed where the platform reports it.
 */
export function opusHead(channels: number, preSkip: number, inputSampleRate: number): Uint8Array<ArrayBuffer> {
  const p = new Uint8Array(19);
  const view = new DataView(p.buffer);
  p.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
  p[8] = 1; // version
  p[9] = channels;
  view.setUint16(10, preSkip, true);
  view.setUint32(12, inputSampleRate, true);
  view.setInt16(16, 0, true); // output gain, Q7.8 dB
  p[18] = 0; // channel mapping family 0 (mono/stereo)
  return p;
}

/** OpusTags — RFC 7845 §5.2. A vendor string and an empty comment list. */
export function opusTags(vendor: string): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const v = enc.encode(vendor);
  const p = new Uint8Array(8 + 4 + v.length + 4);
  const view = new DataView(p.buffer);
  p.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // "OpusTags"
  view.setUint32(8, v.length, true);
  p.set(v, 12);
  view.setUint32(12 + v.length, 0, true); // zero user comments
  return p;
}

/**
 * Assemble a complete Ogg Opus stream.
 *
 * `packets` are raw Opus packets in order; `frameSamples` is how many 48 kHz samples each
 * represents (960 for the usual 20 ms frame).
 */
export function muxOpus(
  packets: Uint8Array[],
  channels: number,
  preSkip: number,
  inputSampleRate: number,
  frameSamples: number[],
  vendor = "Headroom",
): Uint8Array<ArrayBuffer> {
  const serial = (Math.random() * 0xffffffff) >>> 0;
  const writer = new OggWriter(serial);

  // each header packet must occupy its own page
  writer.writePacket(opusHead(channels, preSkip, inputSampleRate), 0, HEADER_TYPE.BEGIN_OF_STREAM);
  writer.writePacket(opusTags(vendor), 0);
  writer.finishHeaderPage(0);

  let granule = preSkip;
  for (let i = 0; i < packets.length; i++) {
    granule += frameSamples[i] ?? 960;
    writer.writePacket(packets[i], granule);
    // keep pages small enough to stay seekable and well under the segment limit
    if (i % 50 === 49) writer.flushPage(0);
  }

  return writer.finish();
}
