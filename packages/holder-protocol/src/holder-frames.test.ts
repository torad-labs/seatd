import { describe, expect, test } from "bun:test";
import { concatBytes, handFrame } from "./_holder-fixtures.ts";
import { createHolderFrameDecoder, encodeRawFrame } from "./holder-frames.ts";

/** The cap is written out, not imported, so the test pins the number doc 20 fixes: 4 MiB, the prefix included. */
const MAX_FRAME_BYTES = 4_194_304;
const LENGTH_BYTES = 4;
const KIND = 13;
/** Cuts and counts the tests below use. */
const INTO_NEXT_FRAME = 3;
const HELD_BYTES = 7;
const ANNOUNCED_LENGTH = 9;
const PREFIX_PART = 2;
const LARGEST_LENGTH = 0xff_ff_ff_ff;
const FILL_BYTE = 7;

function frameOf(payload: Uint8Array): Uint8Array {
  const encoded = encodeRawFrame({ kind: KIND, payload });
  if (!encoded.ok) {
    throw new Error("the fixture does not fit a frame");
  }
  return encoded.value;
}

function prefixOf(length: number): Uint8Array {
  const prefix = new Uint8Array(LENGTH_BYTES);
  new DataView(prefix.buffer).setUint32(0, length, false);
  return prefix;
}

const first = new TextEncoder().encode('{"first":true}');
const second = new TextEncoder().encode('{"second":true}');

describe("holder frame encoding", () => {
  test("a frame is a 4-byte big-endian length of what follows, a kind byte, and the payload", () => {
    const frame = frameOf(first);
    expect(new DataView(frame.buffer).getUint32(0, false)).toBe(1 + first.byteLength);
    expect(frame[LENGTH_BYTES]).toBe(KIND);
    expect(frame.subarray(LENGTH_BYTES + 1)).toEqual(first);
  });

  test("a frame of exactly 4 MiB is written, and one byte more is refused", () => {
    expect(frameOf(new Uint8Array(MAX_FRAME_BYTES - LENGTH_BYTES - 1)).byteLength).toBe(MAX_FRAME_BYTES);
    const over = encodeRawFrame({ kind: KIND, payload: new Uint8Array(MAX_FRAME_BYTES - LENGTH_BYTES) });
    expect(over).toEqual({
      ok: false,
      error: { kind: "oversized", byteLength: MAX_FRAME_BYTES + 1, maxByteLength: MAX_FRAME_BYTES },
    });
  });
});

describe("holder frame decoding", () => {
  test("a whole frame in one chunk comes back with its kind and payload", () => {
    expect(createHolderFrameDecoder().push(frameOf(first))).toEqual({
      frames: [{ kind: KIND, payload: first }],
      failure: undefined,
    });
  });

  test("several frames packed in one chunk come back in order", () => {
    const pushed = createHolderFrameDecoder().push(
      concatBytes([frameOf(first), frameOf(second), frameOf(first)]),
    );
    expect(pushed.frames.map((frame) => frame.payload)).toEqual([first, second, first]);
  });

  test("a frame arriving one byte at a time comes back whole on its last byte, and only then", () => {
    const decoder = createHolderFrameDecoder();
    const bytes = frameOf(first);
    const counts = Array.from(bytes).map(
      (byte: number) => decoder.push(new Uint8Array([byte])).frames.length,
    );
    expect(counts.slice(0, -1).every((frameCount: number) => frameCount === 0)).toBe(true);
    expect(counts.at(-1)).toBe(1);
  });

  test("a chunk that ends one frame and starts the next keeps the start for the next push", () => {
    const decoder = createHolderFrameDecoder();
    const stream = concatBytes([frameOf(first), frameOf(second)]);
    const cut = frameOf(first).byteLength + INTO_NEXT_FRAME;
    expect(decoder.push(stream.subarray(0, cut)).frames.map((frame) => frame.payload)).toEqual([first]);
    expect(decoder.push(stream.subarray(cut)).frames.map((frame) => frame.payload)).toEqual([second]);
    expect(decoder.finish()).toEqual({ ok: true, value: undefined });
  });

  test("a frame never changes under its reader when the decoder reuses its buffer", () => {
    const decoder = createHolderFrameDecoder();
    const stream = concatBytes([frameOf(first), frameOf(second)]);
    const [kept] = decoder.push(stream.subarray(0, frameOf(first).byteLength + 2)).frames;
    decoder.push(stream.subarray(frameOf(first).byteLength + 2));
    expect(kept?.payload).toEqual(first);
  });
});

describe("refused holder frames", () => {
  test("a stream that ends inside a frame is truncated", () => {
    const decoder = createHolderFrameDecoder();
    decoder.push(frameOf(first).subarray(0, HELD_BYTES));
    expect(decoder.finish()).toEqual({ ok: false, error: { kind: "truncated", heldBytes: HELD_BYTES } });
  });

  test("a stream that ends inside a length prefix is truncated too", () => {
    const decoder = createHolderFrameDecoder();
    decoder.push(prefixOf(ANNOUNCED_LENGTH).subarray(0, PREFIX_PART));
    expect(decoder.finish()).toEqual({ ok: false, error: { kind: "truncated", heldBytes: PREFIX_PART } });
  });

  test("a length past 4 MiB is refused before its bytes arrive, after the frames ahead of it", () => {
    const decoder = createHolderFrameDecoder();
    const pushed = decoder.push(concatBytes([frameOf(first), prefixOf(MAX_FRAME_BYTES - LENGTH_BYTES + 1)]));
    expect(pushed).toEqual({
      frames: [{ kind: KIND, payload: first }],
      failure: { kind: "oversized", byteLength: MAX_FRAME_BYTES + 1, maxByteLength: MAX_FRAME_BYTES },
    });
  });

  test("once refused, the stream reads nothing more, since its frame boundaries are lost", () => {
    const decoder = createHolderFrameDecoder();
    decoder.push(prefixOf(LARGEST_LENGTH));
    const later = decoder.push(frameOf(second));
    expect(later.frames).toEqual([]);
    expect(later.failure?.kind).toBe("oversized");
    expect(decoder.finish().ok).toBe(false);
  });

  test("a length of zero, a frame with no kind byte, is refused", () => {
    expect(createHolderFrameDecoder().push(prefixOf(0)).failure).toEqual({ kind: "empty" });
  });

  test("a frame of exactly 4 MiB is read", () => {
    const payload = new Uint8Array(MAX_FRAME_BYTES - LENGTH_BYTES - 1).fill(FILL_BYTE);
    const pushed = createHolderFrameDecoder().push(handFrame(KIND, payload));
    expect(pushed.failure).toBeUndefined();
    expect(pushed.frames[0]?.payload.byteLength).toBe(payload.byteLength);
  });
});
