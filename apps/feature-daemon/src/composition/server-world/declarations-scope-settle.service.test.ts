import { describe, expect, test } from "bun:test";
import type { DeclarationsFailure } from "#features/declarations/declarations.service.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import {
  EVERY_STOP,
  exitsOnItsOwn,
  isAlive,
  launchesOf,
  newestOf,
  runningAdHoc,
  SETTLE_DEADLINE_MS,
  STOP_RETRY_MS,
  seatNamed,
  typedInto,
  WAKE_TEXT,
} from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

/** How much longer than the deadline a settled answer may take. */
const SETTLE_SLACK_MS = 5000;

/** What a verb answered for builder-a: the pid it started, or why it did not. */
function startedPid(result: Result<{ readonly pid: number }, DeclarationsFailure>): Result<number, string> {
  if (result.ok) {
    return ok(result.value.pid);
  }
  if (result.error.kind === "launchFailed") {
    return err(result.error.reason);
  }
  return err(result.error.kind);
}

interface VerbCase {
  readonly name: string;
  run(world: MemoryFeatures): Promise<Result<number, string>>;
}

const verbs: readonly VerbCase[] = [
  {
    name: "start",
    async run(world: MemoryFeatures): Promise<Result<number, string>> {
      return startedPid(await world.drive(world.declarations.start({ seat: "builder-a" })));
    },
  },
  {
    name: "resume",
    async run(world: MemoryFeatures): Promise<Result<number, string>> {
      return startedPid(await world.drive(world.declarations.resume({ seat: "builder-a" })));
    },
  },
  {
    name: "restart",
    async run(world: MemoryFeatures): Promise<Result<number, string>> {
      return startedPid(await world.drive(world.declarations.restart({ seat: "builder-a" })));
    },
  },
  {
    name: "recover",
    async run(world: MemoryFeatures): Promise<Result<number, string>> {
      const { recovered, failed } = await world.drive(world.declarations.recover());
      const pid = recovered.find((row) => row.seat === seatNamed("builder-a"))?.pid;
      if (pid !== undefined) {
        return ok(pid);
      }
      return err(failed.find((row) => row.seat === seatNamed("builder-a"))?.reason ?? "not reported");
    },
  },
];

/**
 * builder-a ran and exited on its own, and the stop of its scope fails `failedStops` times: it is
 * not alive, yet the seat service keeps its name and refuses a start until a stop succeeds, one
 * retry every 2 s.
 */
async function exitedAwaitingScope(failedStops: number): Promise<MemoryFeatures> {
  const world = createMemoryFeatures({ isCapping: true });
  world.declarations.declare({
    seat: "builder-a",
    provider: "claude",
    workDir: "/x",
    harnessSessionId: "s1",
  });
  await runningAdHoc(world, "builder-a");
  world.scopes.failNextStops(failedStops);
  await exitsOnItsOwn(world, "builder-a");
  return world;
}

describe("a dead-but-tracked name starts cleanly, by every verb that starts a seat", () => {
  for (const verb of verbs) {
    test(`${verb.name} waits for the scope to settle, then starts the seat and wakes it`, async () => {
      const world = await exitedAwaitingScope(1);
      const startedAt = world.clock.monotonicMs();

      const answer = await verb.run(world);

      const launches = launchesOf(world, "builder-a");
      expect(launches).toHaveLength(2);
      expect(answer).toEqual(ok(newestOf(world, "builder-a").pid));
      expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(STOP_RETRY_MS);
      expect(isAlive(world, "builder-a")).toBe(true);
      expect(typedInto(world, "builder-a")).toBe(WAKE_TEXT);
    });

    test(`${verb.name} fails as launchFailed once the scope never settles, instead of seat already spawned`, async () => {
      const world = await exitedAwaitingScope(EVERY_STOP);
      const startedAt = world.clock.monotonicMs();

      const answer = await verb.run(world);

      expect(answer).toEqual(err("seat builder-a has exited but its scope has not settled"));
      expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(SETTLE_DEADLINE_MS);
      expect(launchesOf(world, "builder-a")).toHaveLength(1);
      expect(isAlive(world, "builder-a")).toBe(false);
    });
  }
});

describe("recover waits once for every seat whose scope has not settled", () => {
  test("recover waits once for every seat whose scope has not settled, not once per seat", async () => {
    const world = createMemoryFeatures({ isCapping: true });
    const seats = ["a", "b"];
    world.scopes.failNextStops(EVERY_STOP);
    for (const seat of seats) {
      world.declarations.declare({ seat, provider: "claude", workDir: "/x" });
    }
    await Promise.all(
      seats.map(async (seat) => {
        await runningAdHoc(world, seat);
        await exitsOnItsOwn(world, seat);
      }),
    );
    const startedAt = world.clock.monotonicMs();

    const result = await world.drive(world.declarations.recover());

    expect(result.recovered).toEqual([]);
    expect(result.failed.map((row) => row.seat)).toEqual([seatNamed("a"), seatNamed("b")]);
    // Both scopes had the same ten seconds to settle, so the answer comes once they are up.
    expect(world.clock.monotonicMs() - startedAt).toBeLessThan(SETTLE_DEADLINE_MS + SETTLE_SLACK_MS);
  });
});
