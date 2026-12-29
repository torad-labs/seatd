import { describe, expect, test } from "bun:test";
import type { MemoryLogLine } from "@seatd/host/logger.memory";
import { REFUSAL_LOG_WINDOW_MS } from "#features/seats/seat-refusal-log.service.ts";
import { planned } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";

/*
 * A program that could not be started after its seat was admitted, by the holder or by a pipe launcher's report, over
 * the real seat service wired as the daemon root wires it (`_seat-world.ts`). It used to leave nothing in the daemon's
 * log. It is told through the one refusal log, by its kind alone, so the log's rate limit and held-back count apply.
 */

const REFUSED = "a spawn was refused";
const HELD_BACK = "spawns were refused and their lines held back";
const RETRIES = 12;
/** What a failing launch says for itself; it names things a line must never carry. */
const LAUNCH_REASON = "cannot execute /srv/private-dir/tool --private-argument";

function refusalLines(world: SeatWorld): readonly MemoryLogLine[] {
  return world.logger.lines().filter((line) => line.message === REFUSED || line.message === HELD_BACK);
}

function fieldsOf(world: SeatWorld): readonly unknown[] {
  return refusalLines(world).map((line) => line.fields);
}

describe("a program the holder could not start", () => {
  test("logs only a category, kind and requester of a failed launch burst, not its reason or a successful start", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("lab-2"));
    expect(refusalLines(world)).toEqual([]);
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      world.launcher.failNextSpawn(LAUNCH_REASON);
      const answer = await world.seats.spawn(spawnRequest("lab-1"));
      expect(answer.ok, `attempt ${attempt}`).toBe(false);
    }
    expect(refusalLines(world)).toEqual([
      {
        level: "warn",
        message: REFUSED,
        fields: { kind: "launchFailed", launch: "holder/binary", requester: "gym" },
      },
    ]);
    const logged = JSON.stringify(refusalLines(world));
    for (const fragment of ["private", "srv", "execute"]) {
      expect(logged).not.toContain(fragment);
    }
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([
      { kind: "launchFailed", launch: "holder/binary", requester: "gym" },
      { kind: "launchFailed", launch: "holder/binary", requester: "gym", held: RETRIES - 1 },
    ]);
  });
});

describe("a program a pipe launcher could not start", () => {
  test("a short pipe command releasing its reservation leaves the next real launch failure visible", async () => {
    const world = createSeatWorld({ isCapping: true });
    for (const reason of ["the program ended before it was seen in its scope", "scope creation failed"]) {
      const pipe = await planned(world);
      const reported = world.seats.pipes.report(pipe.plan.seat, {
        token: pipe.plan.token,
        event: { kind: "failed", reason },
      });
      expect(reported.ok).toBe(true);
      expect((await pipe.spawning).ok).toBe(false);
    }
    const ended = world.logger
      .lines()
      .filter((line) => line.message === "pipe program ended before registration");
    expect(ended.map((line) => line.fields)).toEqual([{ requester: "gym" }]);
    expect(fieldsOf(world)).toEqual([{ kind: "launchFailed", launch: "pipe/scope", requester: "gym" }]);
  });

  test("logs a launcher's failed reports once and counts retries without disclosing why", async () => {
    const world = createSeatWorld({ isCapping: true });
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const pipe = await planned(world);
      const reported = world.seats.pipes.report(pipe.plan.seat, {
        token: pipe.plan.token,
        event: { kind: "failed", reason: LAUNCH_REASON },
      });
      expect(reported.ok, `attempt ${attempt}`).toBe(true);
      expect((await pipe.spawning).ok, `attempt ${attempt}`).toBe(false);
    }
    expect(fieldsOf(world)).toEqual([{ kind: "launchFailed", launch: "pipe/binary", requester: "gym" }]);
    expect(JSON.stringify(refusalLines(world))).not.toContain("private");
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([
      { kind: "launchFailed", launch: "pipe/binary", requester: "gym" },
      { kind: "launchFailed", launch: "pipe/binary", requester: "gym", held: RETRIES - 1 },
    ]);
  });
});
