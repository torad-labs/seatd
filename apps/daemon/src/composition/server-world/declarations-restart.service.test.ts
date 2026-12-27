import { describe, expect, test } from "bun:test";
import type { SeatEvent } from "#features/events/event.types.ts";
import { ok } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  isAlive,
  kindOf,
  LOOPBACK_ENDPOINT,
  launchesOf,
  runningAdHoc,
  STOP_RETRY_MS,
  seatNamed,
  type WorldProcess,
  wasKilled,
} from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

/** How many scope stops fail before the one that settles. */
const FAILED_STOPS_BEFORE_SETTLE = 4;

/**
 * A capped live seat whose scope stop fails `failedStops` times: restart's kill sends the process
 * SIGKILL after the first failure, so the process exits and the seat is no longer alive, yet the seat
 * service refuses a start until a later stop settles the scope, one retry every 2 s.
 */
async function killedUnsettled(failedStops: number): Promise<{
  readonly world: MemoryFeatures;
  readonly running: WorldProcess;
}> {
  const world = createMemoryFeatures({ isCapping: true });
  world.declarations.declare({
    seat: "builder-a",
    provider: "claude",
    workDir: "/x",
    harnessSessionId: "s1",
  });
  const running = await runningAdHoc(world, "builder-a");
  world.scopes.failNextStops(failedStops);
  return { world, running };
}

describe("undeclare on a seat the daemon knows without a declaration", () => {
  test("only the first undeclare removes a row, and neither interrupts the live seat", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const result = world.declarations.undeclare("builder-a");
    expect(result.ok && result.value.isRemoved).toBe(true);
    const repeated = world.declarations.undeclare("builder-a");
    expect(repeated.ok && repeated.value.isRemoved).toBe(false);
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
  });
});

describe("restart refuses before it kills", () => {
  test("a live codex seat is not killed until restart has a valid session id", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const result = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));
    expect(kindOf(result)).toBe("resumeRefused");
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
    expect(launchesOf(world, "builder-a")).toHaveLength(1);

    const restarted = await world.drive(
      world.declarations.restart({ seat: "builder-a", sessionId: "given" }),
    );
    expect(restarted.ok).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([["resume", "given"]]);
  });

  test("a shell seat restarts fresh without requiring a conversation session", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "shell", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(argsOf(world, "builder-a").at(-1)).toEqual([]);
  });

  test("a local program with no resume recipe restarts fresh with its declared endpoint", async () => {
    const world = createMemoryFeatures({ hasLocalHarness: true });
    world.declarations.declare({
      seat: "builder-a",
      provider: "local",
      workDir: "/x",
      endpoint: LOOPBACK_ENDPOINT,
    });
    const running = await runningAdHoc(world, "builder-a");
    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(argsOf(world, "builder-a").at(-1)).toEqual([]);
  });
});

describe("restart waits for the seat service to admit the seat again", () => {
  test("a killed seat whose scope stop fails four times is started once, when the fifth settles it", async () => {
    const { world, running } = await killedUnsettled(FAILED_STOPS_BEFORE_SETTLE);
    const startedAt = world.clock.monotonicMs();

    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    // Every refusal while the scope was held was retried, and the seat started once it was free.
    const launches = launchesOf(world, "builder-a");
    expect(launches).toHaveLength(2);
    expect(result).toEqual(ok(expect.objectContaining({ pid: launches[1]?.pid })));
    expect(wasKilled(running)).toBe(true);
    expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(
      FAILED_STOPS_BEFORE_SETTLE * STOP_RETRY_MS,
    );
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(argsOf(world, "builder-a")[1]).toEqual([...CHOICE, "--resume", "s1"]);
  });
});

describe("restart refuses a seat someone else started meanwhile", () => {
  test("a seat someone else started meanwhile is refused as already live, without waiting", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    await runningAdHoc(world, "builder-a");
    // Restart kills the seat, and another caller spawns it as soon as it hears the exit, before
    // restart's own start reaches the seat service.
    const exitHeard = Promise.withResolvers<void>();
    const other = exitHeard.promise.then(() => world.spawnSeat("builder-a"));
    world.events.subscribe(seatNamed("builder-a"), {
      replay: "none",
      observer: {
        shouldReceiveOutput: false,
        deliver: (event: SeatEvent): "queued" => {
          if (event.kind === "exit") {
            exitHeard.resolve();
          }
          return "queued";
        },
      },
    });

    const result = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));
    await other;

    expect(kindOf(result)).toBe("alreadyLive");
    expect(launchesOf(world, "builder-a")).toHaveLength(2);
    expect(isAlive(world, "builder-a")).toBe(true);
  });
});
