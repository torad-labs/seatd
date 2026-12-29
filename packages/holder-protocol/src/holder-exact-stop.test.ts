import { describe, expect, test } from "bun:test";
import { handFrame, onlyFrame, wireOf } from "./_holder-fixtures.ts";
import { encodeStopAnswered, encodeStopExact } from "./holder-encoders.ts";
import { HOLDER_CAPABILITIES, HOLDER_FRAME_KIND } from "./holder-protocol.ts";
import { readControllerFrame, readHolderFrame } from "./holder-readers.ts";

/* Exact stop on the wire: `stopExact` from the controller, `stopAnswered` from the holder, and the capability. */

describe("a stop request", () => {
  test("it requires both a request and a valid terminal id", () => {
    const frame = onlyFrame(wireOf(encodeStopExact({ request: 4, id: 9 })));
    expect(JSON.parse(new TextDecoder().decode(frame.payload))).toEqual({ request: 4, id: 9 });
    expect(readControllerFrame(frame)).toEqual({ ok: true, value: { kind: "stopExact", request: 4, id: 9 } });
    for (const payload of ['{"request":4,"id":0}', '{"request":4}', '{"id":9}', '{"request":-1,"id":9}']) {
      const read = readControllerFrame(onlyFrame(handFrame(HOLDER_FRAME_KIND.stopExact, payload)));
      expect(read, payload).toMatchObject({ ok: false, error: { frameKind: "stopExact" } });
    }
  });
});

describe("a stop answer", () => {
  test("the reply requires an explicit boolean delivery outcome", () => {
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
