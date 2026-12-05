import { describe, expect, test } from "bun:test";
import type { Result } from "@seatd/protocol/protocol-result";
import { handFrame } from "./_holder-fixtures.ts";
import { encodeControllerMessage, encodeHolderMessage, encodeStopAnswered } from "./holder-encoders.ts";
import { createHolderFrameDecoder, type RawFrame } from "./holder-frames.ts";
import {
  EXACT_STOP_CAPABILITY,
  HOLDER_CAPABILITIES,
  HOLDER_FRAME_KIND,
  TERMINAL_WAIT_CAPABILITY,
} from "./holder-protocol.ts";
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
  test("is numbered 24, names its request and its terminal, and reads back as written", () => {
    expect(HOLDER_FRAME_KIND.stopExact).toBe(STOP_EXACT_KIND);
    const frame = onlyFrame(wireOf(encodeControllerMessage({ kind: "stopExact", request: 4, id: 9 })));
    expect(JSON.parse(new TextDecoder().decode(frame.payload))).toEqual({ request: 4, id: 9 });
    expect(readControllerFrame(frame)).toEqual({ ok: true, value: { kind: "stopExact", request: 4, id: 9 } });
  });

  test.each(['{"request":4,"id":0}', '{"request":4}', '{"id":9}', '{"request":-1,"id":9}'])(
    "that breaks its shape, %s, is a failure and never a stop",
    (payload: string) => {
      const read = readControllerFrame(onlyFrame(handFrame(HOLDER_FRAME_KIND.stopExact, payload)));
      expect(read).toMatchObject({ ok: false, error: { frameKind: "stopExact" } });
    },
  );

  test("is read past by an older holder's reader of the other direction", () => {
    const stop = onlyFrame(wireOf(encodeControllerMessage({ kind: "stopExact", request: 1, id: 1 })));
    expect(readHolderFrame(stop)).toEqual({ ok: true, value: undefined });
  });
});

describe("a stop answer", () => {
  test.each([true, false])(
    "is numbered 25 and carries delivered %s on the wire, and reads back as written",
    (isDelivered: boolean) => {
      expect(HOLDER_FRAME_KIND.stopAnswered).toBe(STOP_ANSWERED_KIND);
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
    },
  );

  test.each([
    '{"request":4,"id":9}',
    '{"request":4,"id":9,"delivered":"true"}',
    '{"request":4,"id":9,"delivered":1}',
  ])("whose delivered is not a boolean, %s, is a failure naming the field", (payload: string) => {
    const read = readHolderFrame(onlyFrame(handFrame(HOLDER_FRAME_KIND.stopAnswered, payload)));
    expect(read).toMatchObject({
      ok: false,
      error: { frameKind: "stopAnswered", reason: expect.stringContaining("delivered") },
    });
  });

  test("is read past by a controller's reader of the other direction", () => {
    const answer = onlyFrame(
      wireOf(encodeHolderMessage({ kind: "stopAnswered", request: 1, id: 1, isDelivered: true })),
    );
    expect(readControllerFrame(answer)).toEqual({ ok: true, value: undefined });
  });
});

describe("the capability", () => {
  test("is one a controller offers in its hello, and is not the wait capability", () => {
    expect(HOLDER_CAPABILITIES).toContain(EXACT_STOP_CAPABILITY);
    expect(HOLDER_CAPABILITIES).toContain(TERMINAL_WAIT_CAPABILITY);
    expect(EXACT_STOP_CAPABILITY).not.toBe(TERMINAL_WAIT_CAPABILITY);
  });
});
