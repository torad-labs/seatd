import { describe, expect, test } from "bun:test";
import { concatBytes, handFrame } from "./_holder-fixtures.ts";
import { createHolderFrameDecoder, encodeRawFrame } from "./holder-frames.ts";

/** The cap is written out, not imported, so the test pins the number doc 20 fixes: 4 MiB, the prefix included. */
const MAX_FRAME_BYTES = 4_194_304;
const LENGTH_BYTES = 4;
const KIND = 13;
/** Cuts and counts the tests below use. */
const INTO_NEXT_FRAME = 3;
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

  test("a frame of exactly 4 MiB round-trips, and one byte more is refused", () => {
    const payload = new Uint8Array(MAX_FRAME_BYTES - LENGTH_BYTES - 1).fill(FILL_BYTE);
    const encoded = frameOf(payload);
    expect(encoded.byteLength).toBe(MAX_FRAME_BYTES);
    expect(encoded).toEqual(handFrame(KIND, payload));
    expect(createHolderFrameDecoder().push(encoded)).toEqual({
      frames: [{ kind: KIND, payload }],
      failure: undefined,
    });
    const over = encodeRawFrame({ kind: KIND, payload: new Uint8Array(MAX_FRAME_BYTES - LENGTH_BYTES) });
    expect(over).toEqual({
      ok: false,
      error: { kind: "oversized", byteLength: MAX_FRAME_BYTES + 1, maxByteLength: MAX_FRAME_BYTES },
    });
  });
});

describe("holder frame decoding", () => {
  test("a frame arriving one byte at a time comes back whole on its last byte, and only then", () => {
    const decoder = createHolderFrameDecoder();
    const bytes = frameOf(first);
    const counts = Array.from(bytes).map(
      (byte: number) => decoder.push(new Uint8Array([byte])).frames.length,
    );
    expect(counts.slice(0, -1).every((frameCount: number) => frameCount === 0)).toBe(true);
    expect(counts.at(-1)).toBe(1);
  });

  test("a packed chunk delivers whole frames in order and keeps the next prefix for the next push", () => {
    const decoder = createHolderFrameDecoder();
    const stream = concatBytes([frameOf(first), frameOf(second), frameOf(first)]);
    const cut = frameOf(first).byteLength + frameOf(second).byteLength + INTO_NEXT_FRAME;
    const firstPush = decoder.push(stream.subarray(0, cut));
    expect(decoder.push(stream.subarray(cut)).frames.map((frame) => frame.payload)).toEqual([first]);
    expect(decoder.finish()).toEqual({ ok: true, value: undefined });
    expect(firstPush).toEqual({
      frames: [
        { kind: KIND, payload: first },
        { kind: KIND, payload: second },
      ],
      failure: undefined,
    });
  });
});

describe("refused holder frames", () => {
  test("every incomplete prefix or body reports exactly the bytes left after the last complete frame", () => {
    const complete = frameOf(first);
    const partial = frameOf(second);
    for (let heldBytes = 1; heldBytes < partial.length; heldBytes += 1) {
      const decoder = createHolderFrameDecoder();
      const pushed = decoder.push(concatBytes([complete, partial.subarray(0, heldBytes)]));
      expect(pushed.frames).toEqual([{ kind: KIND, payload: first }]);
      expect(decoder.finish()).toEqual({ ok: false, error: { kind: "truncated", heldBytes } });
    }
  });

  test("invalid lengths stop the stream permanently after delivering earlier complete frames", () => {
    for (const length of [0, MAX_FRAME_BYTES - LENGTH_BYTES + 1, LARGEST_LENGTH]) {
      const decoder = createHolderFrameDecoder();
      const pushed = decoder.push(concatBytes([frameOf(first), prefixOf(length)]));
      let failure: unknown = { kind: "empty" };
      if (length > 0) {
        failure = { kind: "oversized", byteLength: length + LENGTH_BYTES, maxByteLength: MAX_FRAME_BYTES };
      }
      expect<unknown>(pushed).toEqual({ frames: [{ kind: KIND, payload: first }], failure });
      expect<unknown>(decoder.push(frameOf(second))).toEqual({ frames: [], failure });
      expect(decoder.finish().ok).toBe(false);
    }
  });
});
