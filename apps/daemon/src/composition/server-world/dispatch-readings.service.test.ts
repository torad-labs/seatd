import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { arrayAt, type Harness, harness, refusalOf, replyOf } from "./_dispatch-world.ts";

/*
 * The reading verbs, `seatUsage` and `activityHistory`, through the dispatcher over the server's test world, which
 * builds them as the daemon's root does: the seats a call names, and a name the daemon cannot answer for refused in
 * the words every other verb that names a seat uses.
 */

const READING_VERBS = ["seatUsage", "activityHistory"] as const;

/** A world running two seats. */
async function twoSeats(): Promise<Harness> {
  const world = harness();
  await world.features.spawnSeat("builder-a");
  await world.features.spawnSeat("reviewer-b");
  return world;
}

/** The seats a reading verb's reply answers for, in its order. */
async function seatsAnswered(world: Harness, call: { verb: string; args: JsonObject }): Promise<unknown[]> {
  const seats = arrayAt(replyOf(await world.run(call.verb, call.args)), "seats");
  return seats.map((row) => isJsonObjectValue(row) && row.seat);
}

test("usage and history see the same ordered seats and reject a partial selection as a whole", async () => {
  const world = await twoSeats();
  const all = ["builder-a", "reviewer-b"];
  const named = { seats: ["reviewer-b", "builder-a", "reviewer-b"] };
  const missing = refusalOf(await world.run("status", { seat: "nobody" }));
  expect(missing).toEqual({ code: "UNKNOWN_SEAT", reason: "unknown seat: nobody" });
  for (const verb of READING_VERBS) {
    expect(await seatsAnswered(world, { verb, args: {} }), verb).toEqual(all);
    expect(await seatsAnswered(world, { verb, args: named }), verb).toEqual(["reviewer-b", "builder-a"]);
    expect(refusalOf(await world.run(verb, { seats: ["builder-a", "nobody"] })), verb).toEqual(missing);
    expect(refusalOf(await world.run(verb, { seats: ["a:b"] })), verb).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: a:b",
    });
  }
  const single = { verb: "activityHistory", args: { seat: "reviewer-b" } };
  expect(await seatsAnswered(world, single)).toEqual(["reviewer-b"]);
});
