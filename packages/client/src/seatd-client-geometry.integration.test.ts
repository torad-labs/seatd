import { expect, test } from "bun:test";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { connectTo, startFakeDaemon, withHello } from "./_fake-daemon.ts";

const SEAT = "builder-a";
const GENERATION = 7;
const NEXT_GENERATION = 8;
const GRID = { cols: 40, rows: 24 };
const OLD = { type: "event", event: "output", seat: SEAT, data: "old paint" } as const;
const FRESH = { type: "event", event: "output", seat: SEAT, data: "fresh paint" } as const;

function coalesced(frames: readonly JsonValue[]): Uint8Array {
  const encoded = frames.map((frame) => {
    const result = encodeFrame(frame);
    if (!result.ok) {
      throw new Error("The geometry test frame exceeds the wire limit.");
    }
    return result.value;
  });
  const joined = new Uint8Array(encoded.reduce((size, frame) => size + frame.byteLength, 0));
  let offset = 0;
  for (const frame of encoded) {
    joined.set(frame, offset);
    offset += frame.byteLength;
  }
  return joined;
}

test("only accepted resizes advance the local viewport; refused and malformed replies preserve it", async () => {
  const requests: JsonObject[] = [];
  const replies: JsonValue[] = [
    { ok: true, result: { viewport: true, ...GRID } },
    { ok: true, result: { viewport: true, ...GRID } },
    { ok: false, error: "UNKNOWN_SEAT", reason: "resize refused" },
    { ok: true, result: { viewport: true, cols: "invalid", rows: GRID.rows } },
  ];
  const daemon = startFakeDaemon(
    withHello((frame) => {
      requests.push(frame);
      const reply = replies.shift();
      if (reply === undefined) {
        throw new Error("unexpected resize");
      }
      if (requests.length === 1) {
        daemon.sendBytes(coalesced([OLD, reply, FRESH, { ...FRESH, seat: "other-seat" }]));
        return;
      }
      daemon.sendBytes(coalesced([reply, FRESH]));
    }),
  );
  const client = await connectTo(daemon);
  try {
    expect(
      (await client.resize({ seat: SEAT, ...GRID, isViewport: true, localViewportGeneration: GENERATION }))
        .ok,
    ).toBe(true);
    const events = client.events();
    expect((await events.next()).value).toEqual({ kind: "output", seat: SEAT, chunk: "old paint" });
    expect((await events.next()).value).toEqual({
      kind: "output",
      seat: SEAT,
      chunk: "fresh paint",
      localViewport: { generation: GENERATION, ...GRID },
    });
    expect(requests).toEqual([{ verb: "resize", args: { seat: SEAT, ...GRID, viewport: true } }]);
    expect((await events.next()).value).toEqual({ kind: "output", seat: "other-seat", chunk: "fresh paint" });
    expect((await client.resize({ seat: SEAT, ...GRID, localViewportGeneration: NEXT_GENERATION })).ok).toBe(
      true,
    );
    expect((await events.next()).value?.localViewport).toEqual({ generation: NEXT_GENERATION, ...GRID });
    for (const [offset, kind] of ["refused", "protocol"].entries()) {
      const localViewportGeneration = NEXT_GENERATION + 1 + offset;
      expect(await client.resize({ seat: SEAT, ...GRID, localViewportGeneration })).toMatchObject({
        ok: false,
        error: { kind },
      });
      expect((await events.next()).value?.localViewport).toEqual({ generation: NEXT_GENERATION, ...GRID });
    }
  } finally {
    client.close();
    daemon.stop();
  }
});
