/**
 * Verification harness for the Ogg Opus muxer.
 *
 * Run: node scripts/verify-ogg.ts
 *
 * The Opus *encoder* is the browser's (WebCodecs) and cannot run here. The *container*
 * is ours, and container bugs are exactly what produce a file that "downloads fine and
 * won't play". So this parses the muxer's output back with an independent reader and
 * checks: page magic and version, every page CRC, the lacing table, packet reassembly
 * (including the multiple-of-255 case that needs a terminating zero segment), header
 * packet contents against RFC 7845, granule monotonicity, and the BOS/EOS flags.
 */

import { HEADER_TYPE, muxOpus, oggCrc, opusHead, opusTags } from "../src/lib/audio/ogg.ts";

let failures = 0;
let checks = 0;

function assert(name: string, ok: boolean, detail = "") {
  checks++;
  console.log(`  ${ok ? "pass" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

/* ── an independent Ogg reader ────────────────────────────────────────── */

interface ParsedPage {
  headerType: number;
  granulePosition: number;
  serial: number;
  sequence: number;
  segments: number[];
  payload: Uint8Array;
  crcOk: boolean;
}

function parseOgg(data: Uint8Array): { pages: ParsedPage[]; error: string | null } {
  const pages: ParsedPage[] = [];
  let at = 0;

  while (at < data.length) {
    if (at + 27 > data.length) return { pages, error: `truncated page header at ${at}` };
    if (data[at] !== 0x4f || data[at + 1] !== 0x67 || data[at + 2] !== 0x67 || data[at + 3] !== 0x53) {
      return { pages, error: `bad capture pattern at ${at}` };
    }
    if (data[at + 4] !== 0) return { pages, error: `bad stream version at ${at}` };

    const view = new DataView(data.buffer, data.byteOffset + at, Math.min(27, data.length - at));
    const headerType = data[at + 5];
    const granuleLo = view.getUint32(6, true);
    const granuleHi = view.getUint32(10, true);
    const granulePosition = granuleHi * 4294967296 + granuleLo;
    const serial = view.getUint32(14, true);
    const sequence = view.getUint32(18, true);
    const storedCrc = view.getUint32(22, true);
    const segCount = data[at + 26];

    if (at + 27 + segCount > data.length) return { pages, error: `truncated segment table at ${at}` };
    const segments: number[] = [];
    let payloadLength = 0;
    for (let i = 0; i < segCount; i++) {
      segments.push(data[at + 27 + i]);
      payloadLength += data[at + 27 + i];
    }

    const pageLength = 27 + segCount + payloadLength;
    if (at + pageLength > data.length) return { pages, error: `truncated payload at ${at}` };

    // recompute the CRC over the page with the CRC field zeroed
    const copy = data.slice(at, at + pageLength);
    new DataView(copy.buffer).setUint32(22, 0, true);
    const crcOk = oggCrc(copy) === storedCrc;

    pages.push({
      headerType,
      granulePosition,
      serial,
      sequence,
      segments,
      payload: data.slice(at + 27 + segCount, at + pageLength),
      crcOk,
    });
    at += pageLength;
  }
  return { pages, error: null };
}

/** Reassemble packets from the lacing tables, the way a decoder would. */
function extractPackets(pages: ParsedPage[]): Uint8Array[] {
  const packets: Uint8Array[] = [];
  let current: number[] = [];

  for (const page of pages) {
    let offset = 0;
    for (const seg of page.segments) {
      for (let i = 0; i < seg; i++) current.push(page.payload[offset + i]);
      offset += seg;
      if (seg < 255) {
        packets.push(Uint8Array.from(current));
        current = [];
      }
    }
  }
  if (current.length) packets.push(Uint8Array.from(current));
  return packets;
}

function fakePacket(length: number, seed: number): Uint8Array {
  const p = new Uint8Array(length);
  for (let i = 0; i < length; i++) p[i] = (i * 31 + seed * 17) & 0xff;
  return p;
}

/* ── 1. CRC against a known vector ────────────────────────────────────── */

console.log("\nCRC");
{
  // Ogg's CRC-32 of the ASCII string "123456789" is 0x89a1897f
  const check = oggCrc(new TextEncoder().encode("123456789"));
  assert(
    'CRC-32/OGG of "123456789" is 0x89a1897f',
    check === 0x89a1897f,
    `0x${check.toString(16).padStart(8, "0")}`,
  );
  assert("CRC of empty input is 0", oggCrc(new Uint8Array(0)) === 0);
}

/* ── 2. Header packets match RFC 7845 ─────────────────────────────────── */

console.log("\nOpus header packets");
{
  const head = opusHead(2, 312, 48000);
  const dec = new TextDecoder().decode(head.subarray(0, 8));
  const v = new DataView(head.buffer);
  assert('OpusHead starts with the "OpusHead" magic', dec === "OpusHead", dec);
  assert("OpusHead is 19 bytes", head.length === 19, `${head.length}`);
  assert("version is 1", head[8] === 1);
  assert("channel count is stored", head[9] === 2);
  assert("pre-skip is stored little-endian", v.getUint16(10, true) === 312);
  assert("input sample rate is stored", v.getUint32(12, true) === 48000);
  assert("output gain is 0", v.getInt16(16, true) === 0);
  assert("channel mapping family is 0", head[18] === 0);

  const tags = opusTags("Headroom");
  assert(
    'OpusTags starts with the "OpusTags" magic',
    new TextDecoder().decode(tags.subarray(0, 8)) === "OpusTags",
  );
  const tv = new DataView(tags.buffer);
  assert("vendor length is correct", tv.getUint32(8, true) === 8, `${tv.getUint32(8, true)}`);
  assert(
    "vendor string round-trips",
    new TextDecoder().decode(tags.subarray(12, 20)) === "Headroom",
  );
  assert("comment count is 0", tv.getUint32(20, true) === 0);
}

/* ── 3. A full stream parses back ─────────────────────────────────────── */

console.log("\nStream framing");
{
  const packets = Array.from({ length: 120 }, (_, i) => fakePacket(40 + (i % 30), i));
  const frames = packets.map(() => 960);
  const file = muxOpus(packets, 2, 312, 48000, frames);

  const { pages, error } = parseOgg(file);
  assert("the stream parses with no framing error", error === null, error ?? "");
  assert("pages were produced", pages.length > 0, `${pages.length} pages`);
  assert("every page CRC validates", pages.every((p) => p.crcOk));
  assert(
    "page sequence numbers are contiguous from 0",
    pages.every((p, i) => p.sequence === i),
  );
  assert(
    "all pages share one serial number",
    new Set(pages.map((p) => p.serial)).size === 1,
  );
  assert(
    "the first page is flagged beginning-of-stream",
    (pages[0].headerType & HEADER_TYPE.BEGIN_OF_STREAM) !== 0,
  );
  assert(
    "the last page is flagged end-of-stream",
    (pages[pages.length - 1].headerType & HEADER_TYPE.END_OF_STREAM) !== 0,
  );
  /*
   * RFC 7845 §3 is specific here: the identification header "MUST be placed alone
   * (without any other packet data) on the first page", and the comment header starts
   * on the second page. A muxer that packs both onto page 0 produces a file some
   * decoders reject, so this is worth asserting exactly.
   */
  assert(
    "OpusHead sits alone on the first page (RFC 7845 §3)",
    pages[0].segments.length === 1 && pages[0].payload.length === 19,
    `first page has ${pages[0].segments.length} segment(s), ${pages[0].payload.length} bytes`,
  );
  assert(
    "OpusTags begins on the second page",
    new TextDecoder().decode(pages[1].payload.subarray(0, 8)) === "OpusTags",
  );
  assert(
    "both header pages carry granule position 0",
    pages[0].granulePosition === 0 && pages[1].granulePosition === 0,
  );
  assert(
    "granule position never goes backwards",
    pages.every((p, i) => i === 0 || p.granulePosition >= pages[i - 1].granulePosition),
  );

  const extracted = extractPackets(pages);
  assert(
    "packet count round-trips (2 headers + audio)",
    extracted.length === packets.length + 2,
    `${extracted.length} vs ${packets.length + 2}`,
  );
  assert(
    "the first extracted packet is OpusHead",
    new TextDecoder().decode(extracted[0].subarray(0, 8)) === "OpusHead",
  );
  assert(
    "the second extracted packet is OpusTags",
    new TextDecoder().decode(extracted[1].subarray(0, 8)) === "OpusTags",
  );

  let identical = true;
  for (let i = 0; i < packets.length; i++) {
    const a = packets[i];
    const b = extracted[i + 2];
    if (!b || a.length !== b.length || a.some((v, j) => v !== b[j])) {
      identical = false;
      break;
    }
  }
  assert("every audio packet round-trips byte-for-byte", identical);
}

/* ── 4. The 255-multiple lacing trap ──────────────────────────────────── */

console.log("\nLacing edge cases");
for (const size of [0, 1, 254, 255, 510, 765, 1000]) {
  const packets = [fakePacket(size, 7), fakePacket(33, 8)];
  const file = muxOpus(packets, 2, 312, 48000, [960, 960]);
  const { pages, error } = parseOgg(file);
  const extracted = extractPackets(pages);
  const got = extracted[2];

  assert(
    `a ${size}-byte packet round-trips`,
    error === null &&
      pages.every((p) => p.crcOk) &&
      got !== undefined &&
      got.length === size &&
      extracted[3]?.length === 33,
    error ?? `got ${got?.length} bytes, next packet ${extracted[3]?.length}`,
  );
}

/* ── 5. Large streams stay within the 255-segment page limit ──────────── */

console.log("\nPage limits");
{
  const packets = Array.from({ length: 2000 }, (_, i) => fakePacket(200, i));
  const file = muxOpus(packets, 2, 312, 48000, packets.map(() => 960));
  const { pages, error } = parseOgg(file);
  assert("a 2000-packet stream parses", error === null, error ?? "");
  assert("no page exceeds 255 segments", pages.every((p) => p.segments.length <= 255));
  assert("every page CRC validates", pages.every((p) => p.crcOk));
  assert(
    "final granule reflects every frame plus pre-skip",
    pages[pages.length - 1].granulePosition === 312 + 2000 * 960,
    `${pages[pages.length - 1].granulePosition}`,
  );
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`${failures} FAILED`);
  process.exit(1);
}
