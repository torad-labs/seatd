import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { builder, type Harness, harness, refusalOf } from "./_dispatch-world.ts";

/*
 * A spawn of a name whose seat was just stopped. A stop answers before the process's end is seen, so the spawn waits
 * for that end instead of telling its caller that the seat they stopped still runs.
 */

const EXIT_SEEN_AFTER_MS = 300;
const SPAWN: JsonObject = { seat: builder, provider: "claude" };

/** A seat that was stopped, and whose process has not been seen to end. */
async function stoppedSeat(): Promise<{ readonly world: Harness; end(): void }> {
  const world = harness({ isCapping: true });
  const { process } = await world.features.spawnSeat(builder);
  await world.run("kill", { seat: builder });
  return { world, end: (): void => process.exit({ code: 137, signal: "SIGKILL" }) };
}

test("a seat asked for right after a stop comes up once the stopped one has ended", async () => {
  const { world, end } = await stoppedSeat();
  world.features.clock.setTimer(EXIT_SEEN_AFTER_MS, end);
  const answer = await world.features.drive(world.run("spawn", SPAWN));
  expect(answer).toMatchObject({ kind: "reply", result: { seat: builder } });
  expect(world.features.seats.isAlive(builder)).toBe(true);
});

test("a spawn refuses when the stopped seat never ends, and at once when the seat runs", async () => {
  const { world } = await stoppedSeat();
  const stuck = refusalOf(await world.features.drive(world.run("spawn", SPAWN)));
  expect(stuck.code).toBe("SPAWN_FAILED");
  expect(stuck.reason).toContain("was stopped and has not ended yet");

  const running = harness({ isCapping: true });
  await running.features.spawnSeat(builder);
  expect(refusalOf(await running.run("spawn", SPAWN)).reason).toBe(`seat already spawned: ${builder}`);
});
