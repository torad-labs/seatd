import { describe, expect, test } from "bun:test";
import {
  encodeWorkflowFrame,
  encodeWorkflowMessage,
  MAX_WORKFLOW_FRAME_BYTES,
  WORKFLOW_FRAME_HEADER_BYTES,
  WorkflowMessageReader,
} from "./workflow-frames.policy.ts";

const FIRST_SPLIT = 2;
const SECOND_SPLIT = 10;
const EXTRA_LARGE_BYTES = 20_000;
const CHUNK_STEP = 17_777;
const TRAILING_BYTE = 0x20;
const BAD_OFFSET = 5;
const SMALL_LIMIT = 10;

describe("workflow-frames.policy", () => {
  test("encodes and decodes a single-frame message across split chunks", () => {
    const payload = { action: "list", token: "tok-1", nested: { ok: true } };
    const encoded = encodeWorkflowMessage(payload);
    const bodyLength = new DataView(
      encoded.buffer,
      encoded.byteOffset,
      WORKFLOW_FRAME_HEADER_BYTES,
    ).getUint32(0, false);
    expect(bodyLength).toBe(encoded.byteLength - WORKFLOW_FRAME_HEADER_BYTES);

    const reader = new WorkflowMessageReader();
    expect(reader.read(encoded.subarray(0, FIRST_SPLIT))).toBeUndefined();
    expect(reader.read(encoded.subarray(FIRST_SPLIT, SECOND_SPLIT))).toBeUndefined();
    expect(reader.read(encoded.subarray(SECOND_SPLIT))).toEqual(payload);
    expect(reader.bufferedByteLength).toBe(0);
  });

  test("chunks and reassembles messages larger than MAX_WORKFLOW_FRAME_BYTES", () => {
    const largeText = "x".repeat(MAX_WORKFLOW_FRAME_BYTES + EXTRA_LARGE_BYTES);
    const payload = { action: "run", id: "big-run", plan: { blob: largeText } };
    const encoded = encodeWorkflowMessage(payload);
    expect(encoded.byteLength).toBeGreaterThan(MAX_WORKFLOW_FRAME_BYTES);

    const reader = new WorkflowMessageReader();
    let decoded: unknown;
    for (let offset = 0; offset < encoded.byteLength; offset += CHUNK_STEP) {
      decoded = reader.read(encoded.subarray(offset, Math.min(offset + CHUNK_STEP, encoded.byteLength)));
    }
    expect(decoded).toEqual(payload);
  });

  test("rejects trailing bytes, non-contiguous chunks, and oversized messages", () => {
    const first = encodeWorkflowFrame({ action: "list" });
    const trailing = new Uint8Array(first.byteLength + 1);
    trailing.set(first, 0);
    trailing[first.byteLength] = TRAILING_BYTE;
    expect(() => new WorkflowMessageReader().read(trailing)).toThrow("unexpected bytes");

    const badOffset = encodeWorkflowFrame({ piece: btoa("hello"), offset: BAD_OFFSET, last: true });
    expect(() => new WorkflowMessageReader().read(badOffset)).toThrow("non-contiguous");

    const smallLimit = new WorkflowMessageReader(SMALL_LIMIT);
    const bigChunk = encodeWorkflowFrame({ piece: btoa("aaaaaaaaaaaaaaaa"), offset: 0, last: true });
    expect(() => smallLimit.read(bigChunk)).toThrow("too large");
  });
});
