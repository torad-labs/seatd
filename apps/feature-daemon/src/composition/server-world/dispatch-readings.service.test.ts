import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { arrayAt, type Harness, harness, isJsonObject, refusalOf, replyOf } from "./_dispatch-world.ts";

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
  return seats.map((row) => isJsonObject(row) && row.seat);
}

describe("the seats a reading verb answers for", () => {
  test.each(READING_VERBS)(
    "%s answers every seat, or each one named once, in the order first named",
    async (verb) => {
      const world = await twoSeats();
      expect(await seatsAnswered(world, { verb, args: {} })).toEqual(["builder-a", "reviewer-b"]);
      const named = { seats: ["reviewer-b", "builder-a", "reviewer-b"] };
      expect(await seatsAnswered(world, { verb, args: named })).toEqual(["reviewer-b", "builder-a"]);
    },
  );

  test.each(READING_VERBS)(
    "%s refuses a name no seat has, and one that is no seat name, as status does",
    async (verb) => {
      const world = await twoSeats();
      const unknown = refusalOf(await world.run(verb, { seats: ["builder-a", "nobody"] }));
      expect(unknown).toEqual({ code: "UNKNOWN_SEAT", reason: "unknown seat: nobody" });
      expect(unknown).toEqual(refusalOf(await world.run("status", { seat: "nobody" })));
      const invalid = refusalOf(await world.run(verb, { seats: ["a:b"] }));
      expect(invalid).toEqual(refusalOf(await world.run("status", { seat: "a:b" })));
    },
  );

  test("activityHistory with its one target seat answers that seat alone", async () => {
    const world = await twoSeats();
    const call = { verb: "activityHistory", args: { seat: "reviewer-b" } };
    expect(await seatsAnswered(world, call)).toEqual(["reviewer-b"]);
  });
});
