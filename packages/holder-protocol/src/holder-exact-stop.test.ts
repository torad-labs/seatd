import { describe, expect, test } from "bun:test";
import type { Result } from "@seatd/protocol/protocol-result";
import { handFrame } from "./_holder-fixtures.ts";
import { encodeControllerMessage, encodeStopAnswered } from "./holder-encoders.ts";
import { createHolderFrameDecoder, type RawFrame } from "./holder-frames.ts";
import { HOLDER_CAPABILITIES, HOLDER_FRAME_KIND } from "./holder-protocol.ts";
import { readControllerFrame, readHolderFrame } from "./holder-readers.ts";

const STOP_EXACT_KIND = 24;
const STOP_ANSWERED_KIND = 25;

/* Exact stop on the wire: `stopExact` from the controller, `stopAnswered` from the holder, and the capability. */

function onlyFrame(bytes: Uint8Array): RawFrame {
  const pushed = createHolderFrameDecoder().push(bytes);
  const [frame] = pushed.frames;
  if (frame === undefined || pushed.frames.length !== 1 || pushed.failure !== undefined) {
    throw new Error("the bytes are not exactly one frame");
  }
  return frame;
}

function wireOf(encoded: Result<Uint8Array, unknown>): Uint8Array {
  if (!encoded.ok) {
    throw new Error("the message does not fit a frame");
  }
  return encoded.value;
}

describe("a stop request", () => {
  test("the stable Stop opcode requires both a request and a valid terminal id", () => {
    expect(HOLDER_FRAME_KIND.stopExact).toBe(STOP_EXACT_KIND);
    const frame = onlyFrame(wireOf(encodeControllerMessage({ kind: "stopExact", request: 4, id: 9 })));
    expect(JSON.parse(new TextDecoder().decode(frame.payload))).toEqual({ request: 4, id: 9 });
    expect(readControllerFrame(frame)).toEqual({ ok: true, value: { kind: "stopExact", request: 4, id: 9 } });
    for (const payload of ['{"request":4,"id":0}', '{"request":4}', '{"id":9}', '{"request":-1,"id":9}']) {
      const read = readControllerFrame(onlyFrame(handFrame(HOLDER_FRAME_KIND.stopExact, payload)));
      expect(read, payload).toMatchObject({ ok: false, error: { frameKind: "stopExact" } });
    }
  });
});

describe("a stop answer", () => {
  test("the reply retains its opcode and requires an explicit boolean delivery outcome", () => {
    expect(HOLDER_FRAME_KIND.stopAnswered).toBe(STOP_ANSWERED_KIND);
    for (const isDelivered of [true, false]) {
      const frame = onlyFrame(wireOf(encodeStopAnswered({ request: 4, id: 9, isDelivered })));
      expect(JSON.parse(new TextDecoder().decode(frame.payload))).toEqual({
        request: 4,
        id: 9,
        delivered: isDelivered,
      });
      expect(readHolderFrame(frame)).toEqual({
        ok: true,
        value: { kind: "stopAnswered", request: 4, id: 9, isDelivered },
      });
    }
    for (const payload of [
      '{"request":4,"id":9}',
      '{"request":4,"id":9,"delivered":"true"}',
      '{"request":4,"id":9,"delivered":1}',
    ]) {
      const read = readHolderFrame(onlyFrame(handFrame(HOLDER_FRAME_KIND.stopAnswered, payload)));
      expect(read, payload).toMatchObject({
        ok: false,
        error: { frameKind: "stopAnswered", reason: expect.stringContaining("delivered") },
      });
    }
  });
});

describe("the capabilities a controller offers in its hello", () => {
  test("are spelled as a holder already running knows them, which includes exact stop and the wait", () => {
    // A holder keeps running across a daemon's upgrade, and negotiates by these exact words: a renamed one is a
    // capability the older side never hears of.
    expect([...HOLDER_CAPABILITIES]).toEqual([
      "terminal-wait-v1",
      "exact-stop-v1",
      "output-gap-v1",
      "protected-control-v1",
    ]);
  });
});
