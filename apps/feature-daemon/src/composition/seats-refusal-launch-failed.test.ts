import { describe, expect, test } from "bun:test";
import { REFUSAL_LOG_WINDOW_MS } from "#features/seats/seat-refusal-log.service.ts";
import type { MemoryLogLine } from "#kernel/logger.memory.ts";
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

async function failedLaunches(world: SeatWorld, times: number): Promise<void> {
  if (times === 0) {
    return;
  }
  world.launcher.failNextSpawn(LAUNCH_REASON);
  await world.seats.spawn(spawnRequest("eli-1"));
  await failedLaunches(world, times - 1);
}

describe("a program the holder could not start", () => {
  test("writes one line with the kind and the requester, and nothing the launch said", async () => {
    const world = createSeatWorld();
    world.launcher.failNextSpawn(LAUNCH_REASON);
    const answer = await world.seats.spawn(spawnRequest("eli-1"));
    expect(answer.ok).toBe(false);
    expect(refusalLines(world)).toEqual([
      { level: "warn", message: REFUSED, fields: { kind: "launchFailed", requester: "gym" } },
    ]);
    const logged = JSON.stringify(refusalLines(world));
    for (const fragment of ["private", "srv", "execute"]) {
      expect(logged).not.toContain(fragment);
    }
  });

  test("writes no line for a program that started", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("eli-1"));
    expect(refusalLines(world)).toEqual([]);
  });

  test("holds back the lines of a retry loop and tells their count when the window ends", async () => {
    const world = createSeatWorld();
    await failedLaunches(world, RETRIES);
    expect(fieldsOf(world)).toEqual([{ kind: "launchFailed", requester: "gym" }]);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([
      { kind: "launchFailed", requester: "gym" },
      { kind: "launchFailed", requester: "gym", held: RETRIES - 1 },
    ]);
  });
});

describe("a program a pipe launcher could not start", () => {
  test("is told by the one line when the launcher reports the failure, and nothing of its reason", async () => {
    const world = createSeatWorld({ isCapping: true });
    const pipe = await planned(world);
    const reported = world.seats.pipes.report(pipe.plan.seat, {
      token: pipe.plan.token,
      event: { kind: "failed", reason: LAUNCH_REASON },
    });
    expect(reported.ok).toBe(true);
    expect((await pipe.spawning).ok).toBe(false);
    expect(fieldsOf(world)).toEqual([{ kind: "launchFailed", requester: "gym" }]);
    expect(JSON.stringify(refusalLines(world))).not.toContain("private");
  });

  test("is told by a held-back count when the window ends on a loop of failed launches", async () => {
    const world = createSeatWorld({ isCapping: true });
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      const pipe = await planned(world);
      world.seats.pipes.report(pipe.plan.seat, {
        token: pipe.plan.token,
        event: { kind: "failed", reason: LAUNCH_REASON },
      });
      await pipe.spawning;
    }
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([
      { kind: "launchFailed", requester: "gym" },
      { kind: "launchFailed", requester: "gym", held: RETRIES - 1 },
    ]);
  });
});
