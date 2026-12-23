import { describe, expect, test } from "bun:test";
import type { DecodedFrame } from "./frame-codec.ts";
import { encodeFrame, FrameDecoder } from "./frame-codec.ts";

/** The cap is written out, not imported, so the test pins the number the wire fixes. */
const MAX_BODY_BYTES = 262_144;
/** The length prefix of a frame is four bytes. */
const HEADER_BYTES = 4;
/** `{"a":"` and `"}` around the filler of a body of a chosen size. */
const BODY_WRAPPER_BYTES = 8;
const LENGTH_WITH_HIGH_BIT_SET = 0x80_00_00_00;
const FLOOD_PREFIXES = 4096;
const BURST_FRAMES = 2000;

function frameBytesOf(fixture: Parameters<typeof encodeFrame>[0]): Uint8Array {
  const encoded = encodeFrame(fixture);
  if (!encoded.ok) {
    throw new Error("the fixture does not fit a frame");
  }
  return encoded.value;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/** A 4-byte big-endian prefix with no body behind it. */
function prefixOf(byteLength: number): Uint8Array {
  const header = new Uint8Array(HEADER_BYTES);
  new DataView(header.buffer).setUint32(0, byteLength, false);
  return header;
}

/** The four-byte character distinguishes the wire byte budget from the JavaScript string length. */
function bodyOfExactly(byteLength: number): Uint8Array {
  const glyph = "🪑";
  const encoder = new TextEncoder();
  const filler = "x".repeat(byteLength - BODY_WRAPPER_BYTES - encoder.encode(glyph).byteLength);
  return encoder.encode(`{"a":"${glyph}${filler}"}`);
}

const payload = { verb: "write", args: { seat: "builder-a", bytes: "ls\r" } };
const malformedFrame: DecodedFrame = { kind: "malformed" };

describe("frame encoding", () => {
  test("the big-endian byte count includes UTF-8 at the exact cap but one extra byte cannot be emitted", () => {
    const body = bodyOfExactly(MAX_BODY_BYTES);
    expect(body.byteLength).toBe(MAX_BODY_BYTES);
    const value = JSON.parse(new TextDecoder().decode(body));
    const frame = frameBytesOf(value);
    expect(frame).toEqual(concatBytes([prefixOf(MAX_BODY_BYTES), body]));
    expect(new FrameDecoder().push(frame).frames).toEqual([{ kind: "payload", payload: value }]);
    const tooLarge = JSON.parse(new TextDecoder().decode(bodyOfExactly(MAX_BODY_BYTES + 1)));
    const encoded = encodeFrame(tooLarge);
    expect(encoded).toEqual({
      ok: false,
      error: { kind: "frameTooLarge", byteLength: MAX_BODY_BYTES + 1, maxByteLength: MAX_BODY_BYTES },
    });
  });
});

describe("frame decoding", () => {
  test("each byte is charged until the final byte releases the complete frame", () => {
    const decoder = new FrameDecoder();
    const frame = frameBytesOf(payload);
    for (let at = 0; at < frame.length - 1; at += 1) {
      expect(decoder.push(frame.subarray(at, at + 1)).frames).toEqual([]);
      expect(decoder.bufferedByteLength).toBe(at + 1);
    }
    expect(decoder.push(frame.subarray(-1)).frames).toEqual([{ kind: "payload", payload }]);
    expect(decoder.bufferedByteLength).toBe(0);
  });
});

test("consecutive malformed bodies keep alignment through the next good reply", () => {
  const malformed = ["{not json", "null", '\uFEFF{"verb":"list"}'].map((text) => {
    const body = new TextEncoder().encode(text);
    return concatBytes([prefixOf(body.byteLength), body]);
  });
  const stream = concatBytes([...malformed, frameBytesOf({ ok: true })]);
  expect(new FrameDecoder().push(stream).frames).toEqual([
    malformedFrame,
    malformedFrame,
    malformedFrame,
    { kind: "payload", payload: { ok: true } },
  ]);
});

describe("rejected lengths", () => {
  test("a rejected length discards only its own chunk, regardless of signedness", () => {
    const valid = frameBytesOf({ ok: true });
    const decoder = new FrameDecoder();
    for (const length of [0, MAX_BODY_BYTES + 1, LENGTH_WITH_HIGH_BIT_SET]) {
      expect(decoder.push(prefixOf(length)).frames).toEqual([malformedFrame]);
      expect(decoder.bufferedByteLength).toBe(0);
      expect(decoder.push(concatBytes([prefixOf(length), valid])).frames).toEqual([malformedFrame]);
      expect(decoder.push(valid).frames).toEqual([{ kind: "payload", payload: { ok: true } }]);
    }
  });

  test("a chunk of packed zero prefixes yields exactly one malformed frame, not one per four bytes", () => {
    const flood = concatBytes(Array.from({ length: FLOOD_PREFIXES }, () => prefixOf(0)));
    const outcome = new FrameDecoder().push(flood);
    expect(outcome.frames).toEqual([malformedFrame]);
  });
});

describe("the per-push frame cap", () => {
  test("only a push over the cap reports a flood and drops the excess without buffering it", () => {
    const burst = concatBytes(Array.from({ length: BURST_FRAMES }, (_, seq) => frameBytesOf({ seq })));
    const all = new FrameDecoder().push(burst);
    expect(all.frames).toHaveLength(BURST_FRAMES);
    expect(all.hasHitFrameCap).toBe(false);
    const last = frameBytesOf({ seq: BURST_FRAMES });
    const bounded = new FrameDecoder({ maxFramesPerPush: BURST_FRAMES });
    expect(bounded.push(burst)).toEqual(all);
    expect(bounded.push(concatBytes([burst, last]))).toEqual({ frames: all.frames, hasHitFrameCap: true });
    expect(bounded.bufferedByteLength).toBe(0);
    expect(bounded.push(last)).toEqual({
      frames: [{ kind: "payload", payload: { seq: BURST_FRAMES } }],
      hasHitFrameCap: false,
    });
  });
});
