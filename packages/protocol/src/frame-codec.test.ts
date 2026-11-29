import { describe, expect, test } from "bun:test";
import type { DecodedFrame } from "./frame-codec.ts";
import { encodeFrame, FrameDecoder } from "./frame-codec.ts";

/** The cap is written out, not imported, so the test pins the number the wire fixes. */
const MAX_BODY_BYTES = 262_144;
/** The length prefix of a frame is four bytes. */
const HEADER_BYTES = 4;
/** `{"a":"` and `"}` around the filler of a body of a chosen size. */
const BODY_WRAPPER_BYTES = 8;
const UNFINISHED_FRAME_BYTES = 6;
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

/** A JSON body of exactly `byteLength` bytes: `{"a":"xxx…"}`. */
function bodyOfExactly(byteLength: number): Uint8Array {
  const filler = "x".repeat(byteLength - BODY_WRAPPER_BYTES);
  return new TextEncoder().encode(`{"a":"${filler}"}`);
}

const payload = { verb: "write", args: { seat: "builder-a", bytes: "ls\r" } };
const malformedFrame: DecodedFrame = { kind: "malformed" };

describe("frame encoding", () => {
  test("a frame is a 4-byte big-endian length followed by its UTF-8 JSON body", () => {
    const frame = frameBytesOf({ ok: true });
    const body = new TextEncoder().encode('{"ok":true}');
    expect(new DataView(frame.buffer).getUint32(0, false)).toBe(body.byteLength);
    expect(frame.subarray(HEADER_BYTES)).toEqual(body);
  });

  test("a body of exactly the cap is encoded", () => {
    const body = bodyOfExactly(MAX_BODY_BYTES);
    expect(body.byteLength).toBe(MAX_BODY_BYTES);
    const encoded = encodeFrame(JSON.parse(new TextDecoder().decode(body)));
    expect(encoded.ok).toBe(true);
  });

  test("a body one byte over the cap is refused, so we never emit what our own decoder rejects", () => {
    const tooLarge = JSON.parse(new TextDecoder().decode(bodyOfExactly(MAX_BODY_BYTES + 1)));
    const encoded = encodeFrame(tooLarge);
    expect(encoded).toEqual({
      ok: false,
      error: { kind: "frameTooLarge", byteLength: MAX_BODY_BYTES + 1, maxByteLength: MAX_BODY_BYTES },
    });
  });

  test("a multi-byte character is measured in bytes, not characters", () => {
    const frame = frameBytesOf({ seat: "ø" });
    const declared = new DataView(frame.buffer).getUint32(0, false);
    expect(declared).toBe(frame.byteLength - HEADER_BYTES);
    expect(declared).toBe(new TextEncoder().encode('{"seat":"ø"}').byteLength);
  });
});

describe("frame decoding", () => {
  test("a whole frame in one chunk comes back parsed", () => {
    const outcome = new FrameDecoder().push(frameBytesOf(payload));
    expect(outcome).toEqual({ frames: [{ kind: "payload", payload }], hasHitFrameCap: false });
  });

  test("two frames packed in one chunk come back in order", () => {
    const outcome = new FrameDecoder().push(
      concatBytes([frameBytesOf({ ok: true }), frameBytesOf({ ok: false })]),
    );
    expect(outcome.frames).toEqual([
      { kind: "payload", payload: { ok: true } },
      { kind: "payload", payload: { ok: false } },
    ]);
  });

  test("a frame split after its header yields nothing, then the frame", () => {
    const frame = frameBytesOf(payload);
    const decoder = new FrameDecoder();
    expect(decoder.push(frame.subarray(0, HEADER_BYTES)).frames).toEqual([]);
    expect(decoder.push(frame.subarray(HEADER_BYTES)).frames).toEqual([{ kind: "payload", payload }]);
  });

  test("a frame split inside its header yields nothing, then the frame", () => {
    const frame = frameBytesOf(payload);
    const decoder = new FrameDecoder();
    expect(decoder.push(frame.subarray(0, 2)).frames).toEqual([]);
    expect(decoder.push(frame.subarray(2)).frames).toEqual([{ kind: "payload", payload }]);
  });

  test("a frame arriving one byte at a time comes back whole on its last byte", () => {
    const decoder = new FrameDecoder();
    const collected = Array.from(frameBytesOf(payload)).flatMap(
      (byte) => decoder.push(new Uint8Array([byte])).frames,
    );
    expect(collected).toEqual([{ kind: "payload", payload }]);
  });

  test("the bytes of an unfinished frame are reported, so the daemon can charge them", () => {
    const frame = frameBytesOf(payload);
    const decoder = new FrameDecoder();
    decoder.push(frame.subarray(0, UNFINISHED_FRAME_BYTES));
    expect(decoder.bufferedByteLength).toBe(UNFINISHED_FRAME_BYTES);
    decoder.push(frame.subarray(UNFINISHED_FRAME_BYTES));
    expect(decoder.bufferedByteLength).toBe(0);
  });
});

describe("malformed frames", () => {
  test("a body that is not JSON is malformed, and the next frame still decodes", () => {
    const broken = new TextEncoder().encode("{not json");
    const outcome = new FrameDecoder().push(
      concatBytes([prefixOf(broken.byteLength), broken, frameBytesOf({ ok: true })]),
    );
    expect(outcome.frames).toEqual([malformedFrame, { kind: "payload", payload: { ok: true } }]);
  });

  test("a body that parses to null is malformed, which is how the legacy reads it too", () => {
    const outcome = new FrameDecoder().push(frameBytesOf(null));
    expect(outcome.frames).toEqual([malformedFrame]);
  });

  test("a body that starts with a byte order mark is malformed, as the legacy reads it, and the next frame decodes", () => {
    const withMark = concatBytes([
      // The UTF-8 encoding of U+FEFF.
      new TextEncoder().encode("\uFEFF"),
      new TextEncoder().encode('{"verb":"list"}'),
    ]);
    const outcome = new FrameDecoder().push(
      concatBytes([prefixOf(withMark.byteLength), withMark, frameBytesOf({ ok: true })]),
    );
    expect(outcome.frames).toEqual([malformedFrame, { kind: "payload", payload: { ok: true } }]);
  });
});

describe("rejected lengths", () => {
  test("a length over the cap is refused on its header alone, before any body arrives", () => {
    const outcome = new FrameDecoder().push(prefixOf(MAX_BODY_BYTES + 1));
    expect(outcome.frames).toEqual([malformedFrame]);
  });

  test("a length of zero is refused", () => {
    const outcome = new FrameDecoder().push(prefixOf(0));
    expect(outcome.frames).toEqual([malformedFrame]);
  });

  test("a length with the high bit set is refused rather than read as a negative", () => {
    const outcome = new FrameDecoder().push(prefixOf(LENGTH_WITH_HIGH_BIT_SET));
    expect(outcome.frames).toEqual([malformedFrame]);
  });

  test("a chunk of packed zero prefixes yields exactly one malformed frame, not one per four bytes", () => {
    const flood = concatBytes(Array.from({ length: FLOOD_PREFIXES }, () => prefixOf(0)));
    const outcome = new FrameDecoder().push(flood);
    expect(outcome.frames).toEqual([malformedFrame]);
  });

  test("a rejected length drops the rest of that chunk, because boundary sync is lost", () => {
    const outcome = new FrameDecoder().push(concatBytes([prefixOf(0), frameBytesOf({ ok: true })]));
    expect(outcome.frames).toEqual([malformedFrame]);
  });

  test("a decoder recovers on the next chunk after a rejected length", () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(prefixOf(0)).frames).toEqual([malformedFrame]);
    expect(decoder.push(frameBytesOf({ ok: true })).frames).toEqual([
      { kind: "payload", payload: { ok: true } },
    ]);
  });
});

describe("a body of exactly the cap", () => {
  test("a body of exactly the cap decodes, since the cap is a legal size", () => {
    const body = bodyOfExactly(MAX_BODY_BYTES);
    const outcome = new FrameDecoder().push(concatBytes([prefixOf(body.byteLength), body]));
    expect(outcome.frames).toHaveLength(1);
    expect(outcome.frames[0]?.kind).toBe("payload");
  });
});

describe("the per-push frame cap", () => {
  test("a push stops at its cap and says the peer over-packed the chunk", () => {
    const chunk = concatBytes([frameBytesOf({ ok: true }), frameBytesOf({ ok: false })]);
    const outcome = new FrameDecoder({ maxFramesPerPush: 1 }).push(chunk);
    expect(outcome).toEqual({ frames: [{ kind: "payload", payload: { ok: true } }], hasHitFrameCap: true });
  });

  test("exactly the cap with nothing left over is not a flood", () => {
    const chunk = concatBytes([frameBytesOf({ ok: true }), frameBytesOf({ ok: false })]);
    const outcome = new FrameDecoder({ maxFramesPerPush: 2 }).push(chunk);
    expect(outcome.frames).toHaveLength(2);
    expect(outcome.hasHitFrameCap).toBe(false);
  });

  test("a push that hit its cap drops the rest of the chunk, since the connection is about to die", () => {
    const decoder = new FrameDecoder({ maxFramesPerPush: 1 });
    const outcome = decoder.push(concatBytes([frameBytesOf({ seq: 1 }), frameBytesOf({ seq: 2 })]));
    expect(outcome.frames).toEqual([{ kind: "payload", payload: { seq: 1 } }]);
    expect(outcome.hasHitFrameCap).toBe(true);
    expect(decoder.bufferedByteLength).toBe(0);
  });

  test("the cap counts frames per push, never per connection", () => {
    const decoder = new FrameDecoder({ maxFramesPerPush: 1 });
    expect(decoder.push(frameBytesOf({ seq: 1 })).hasHitFrameCap).toBe(false);
    expect(decoder.push(frameBytesOf({ seq: 2 })).frames).toEqual([{ kind: "payload", payload: { seq: 2 } }]);
  });

  test("a decoder is unbounded by default, so a long attach burst keeps every frame", () => {
    const burst = concatBytes(
      Array.from({ length: BURST_FRAMES }, (_unused, index) => frameBytesOf({ seq: index })),
    );
    expect(new FrameDecoder().push(burst).frames).toHaveLength(BURST_FRAMES);
  });
});
