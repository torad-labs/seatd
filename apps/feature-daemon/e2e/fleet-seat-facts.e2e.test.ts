import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";

/*
 * A role watching the fleet hears each seat's lifecycle as the seat service commits it, over the real socket and a
 * real PTY: each phase once, under the identity the snapshot reads the seat by, and never a phase of a transition that
 * had not finished.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const SEAT = "builder";

async function call(daemon: BootedDaemon, args: JsonObject): Promise<JsonObject> {
  return unwrap(await daemon.host.call("fleet", { args, read: readFleetReply }));
}

function rowsOf(value: JsonValue | undefined): readonly JsonObject[] {
  if (!Array.isArray(value)) {
    throw new Error("the fleet reply has no rows here");
  }
  return value.filter(
    (row): row is JsonObject => typeof row === "object" && row !== null && !Array.isArray(row),
  );
}

function cursorOf(reply: JsonObject): string {
  if (typeof reply.cursor !== "string") {
    throw new Error("missing fleet cursor");
  }
  return reply.cursor;
}

/** The id the fleet's snapshot reads a seat by: its episode, once one is open. */
async function snapshotIdOf(daemon: BootedDaemon, seat: string): Promise<JsonValue | undefined> {
  return rowsOf((await call(daemon, { action: "snapshot" })).seats).find((row) => row.seat === seat)?.id;
}

test("fleet watches announce a single live event and then killing under the same snapshot episode", async () => {
  const daemon = await cleanups.startDaemon();
  const before = cursorOf(await call(daemon, { action: "snapshot" }));
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const id = await snapshotIdOf(daemon, SEAT);
  expect(id).not.toBe(SEAT);
  const changes = await call(daemon, { action: "watch", after: before, timeoutMs: 0 });
  const live = rowsOf(changes.events).filter((event) => event.kind === "live");
  expect(live.map((event) => event.id)).toEqual([id]);

  const after = cursorOf(changes);
  unwrap(await daemon.host.kill(SEAT));
  const stopped = await call(daemon, { action: "watch", after, timeoutMs: 0 });
  const events = rowsOf(stopped.events);
  expect(events.map((event) => event.id)).toEqual(events.map(() => id));
  expect(events.map((event) => event.kind)).toContain("killing");
  expect(events.filter((event) => event.kind === "live")).toEqual([]);
});
