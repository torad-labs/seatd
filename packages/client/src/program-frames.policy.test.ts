import { describe, expect, test } from "bun:test";
import {
  encodeProgramFrame,
  encodeProgramMessage,
  MAX_PROGRAM_FRAME_BYTES,
  PROGRAM_FRAME_HEADER_BYTES,
  ProgramMessageReader,
} from "./program-frames.policy.ts";

const FIRST_SPLIT = 2;
const SECOND_SPLIT = 10;
const EXTRA_LARGE_BYTES = 20_000;
const CHUNK_STEP = 17_777;
const TRAILING_BYTE = 0x20;
const BAD_OFFSET = 5;
const SMALL_LIMIT = 10;

describe("program-frames.policy", () => {
  test("encodes and decodes a single-frame message across split chunks", () => {
    const payload = { action: "list", token: "tok-1", nested: { ok: true } };
    const encoded = encodeProgramMessage(payload);
    const bodyLength = new DataView(encoded.buffer, encoded.byteOffset, PROGRAM_FRAME_HEADER_BYTES).getUint32(
      0,
      false,
    );
    expect(bodyLength).toBe(encoded.byteLength - PROGRAM_FRAME_HEADER_BYTES);

    const reader = new ProgramMessageReader();
    expect(reader.read(encoded.subarray(0, FIRST_SPLIT))).toBeUndefined();
    expect(reader.read(encoded.subarray(FIRST_SPLIT, SECOND_SPLIT))).toBeUndefined();
    expect(reader.read(encoded.subarray(SECOND_SPLIT))).toEqual(payload);
    expect(reader.bufferedByteLength).toBe(0);
  });

  test("chunks and reassembles messages larger than MAX_PROGRAM_FRAME_BYTES", () => {
    const largeText = "x".repeat(MAX_PROGRAM_FRAME_BYTES + EXTRA_LARGE_BYTES);
    const payload = { action: "run", id: "big-run", plan: { blob: largeText } };
    const encoded = encodeProgramMessage(payload);
    expect(encoded.byteLength).toBeGreaterThan(MAX_PROGRAM_FRAME_BYTES);

    const reader = new ProgramMessageReader();
    let decoded: unknown;
    for (let offset = 0; offset < encoded.byteLength; offset += CHUNK_STEP) {
      decoded = reader.read(encoded.subarray(offset, Math.min(offset + CHUNK_STEP, encoded.byteLength)));
    }
    expect(decoded).toEqual(payload);
  });

  test("rejects trailing bytes, non-contiguous chunks, and oversized messages", () => {
    const first = encodeProgramFrame({ action: "list" });
    const trailing = new Uint8Array(first.byteLength + 1);
    trailing.set(first, 0);
    trailing[first.byteLength] = TRAILING_BYTE;
    expect(() => new ProgramMessageReader().read(trailing)).toThrow("unexpected bytes");

    const badOffset = encodeProgramFrame({ piece: btoa("hello"), offset: BAD_OFFSET, last: true });
    expect(() => new ProgramMessageReader().read(badOffset)).toThrow("non-contiguous");

    const smallLimit = new ProgramMessageReader(SMALL_LIMIT);
    const bigChunk = encodeProgramFrame({ piece: btoa("aaaaaaaaaaaaaaaa"), offset: 0, last: true });
    expect(() => smallLimit.read(bigChunk)).toThrow("too large");
  });
});
