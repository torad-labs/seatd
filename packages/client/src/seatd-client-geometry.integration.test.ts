import { expect, test } from "bun:test";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { connectTo, type FakeDaemon, startFakeDaemon, withHello } from "./_fake-daemon.ts";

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

test("local viewport generations follow accepted resize replies in decode order, without wire fields", async () => {
  const requests: JsonObject[] = [];
  let daemon: FakeDaemon;
  daemon = startFakeDaemon(
    withHello((frame) => {
      requests.push(frame);
      daemon.sendBytes(
        coalesced([
          OLD,
          { ok: true, result: { viewport: true, ...GRID } },
          FRESH,
          { ...FRESH, seat: "other-seat" },
        ]),
      );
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
  } finally {
    client.close();
    daemon.stop();
  }
});

test("refused and malformed resize replies cannot claim later paints for an unaccepted local grid", async () => {
  let attempt = 0;
  const replies: JsonValue[] = [
    { ok: true, result: { viewport: true, ...GRID } },
    { ok: false, error: "UNKNOWN_SEAT", reason: "resize refused" },
    { ok: true, result: { viewport: true, cols: "invalid", rows: GRID.rows } },
  ];
  const daemon = startFakeDaemon(
    withHello((_frame, send) => {
      send(replies[attempt] ?? { ok: false, error: "MALFORMED", reason: "unexpected resize" });
      attempt += 1;
      send(FRESH);
    }),
  );
  const client = await connectTo(daemon);
  try {
    const events = client.events();
    expect((await client.resize({ seat: SEAT, ...GRID, localViewportGeneration: GENERATION })).ok).toBe(true);
    expect((await events.next()).value?.localViewport).toEqual({ generation: GENERATION, ...GRID });
    for (const generation of [NEXT_GENERATION, NEXT_GENERATION + 1]) {
      expect((await client.resize({ seat: SEAT, ...GRID, localViewportGeneration: generation })).ok).toBe(
        false,
      );
      expect((await events.next()).value?.localViewport).toEqual({ generation: GENERATION, ...GRID });
    }
  } finally {
    client.close();
    daemon.stop();
  }
});
