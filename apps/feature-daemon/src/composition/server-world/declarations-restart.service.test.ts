import { describe, expect, test } from "bun:test";
import { err, ok } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  EVERY_STOP,
  isAlive,
  kindOf,
  LOOPBACK_ENDPOINT,
  launchesOf,
  runningAdHoc,
  SETTLE_DEADLINE_MS,
  STOP_RETRY_MS,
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
  test("a live seat with no declaration answers nothing removed and keeps running", async () => {
    const world = createMemoryFeatures();
    const running = await runningAdHoc(world, "builder-a");
    const result = world.declarations.undeclare("builder-a");
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.isRemoved).toBe(false);
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
  });

  test("a live seat with a declaration answers removed, and the seat keeps running", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const result = world.declarations.undeclare("builder-a");
    expect(result.ok && result.value.isRemoved).toBe(true);
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
  });

  test("a seat that is neither declared nor alive is unknown", () => {
    const world = createMemoryFeatures();
    const result = world.declarations.undeclare("ghost");
    expect(kindOf(result)).toBe("unknownSeat");
  });
});

describe("restart refuses before it kills", () => {
  test("a codex seat with no session id is refused and the live seat keeps running", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const result = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));
    expect(kindOf(result)).toBe("resumeRefused");
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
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

describe("restart refuses a bad session id, and takes a codex seat's from the call", () => {
  test("a control character in the session id is refused and the live seat keeps running", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      harnessSessionId: "s1",
    });
    const running = await runningAdHoc(world, "builder-a");
    const result = await answeredAtOnce(
      world.declarations.restart({ seat: "builder-a", sessionId: "bad\u0000id" }),
    );
    expect(kindOf(result)).toBe("malformed");
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
  });

  test("a codex seat given a session id on the call is restarted with it", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const result = await world.drive(world.declarations.restart({ seat: "builder-a", sessionId: "given" }));
    expect(result.ok).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([["resume", "given"]]);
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

  test("a scope that never settles fails as launchFailed at the deadline, instead of seat already spawned", async () => {
    const { world, running } = await killedUnsettled(EVERY_STOP);
    const startedAt = world.clock.monotonicMs();

    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(result).toEqual(
      err({ kind: "launchFailed", reason: "seat builder-a has exited but its scope has not settled" }),
    );
    // It kept asking until the deadline, and nothing was started.
    expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(SETTLE_DEADLINE_MS);
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
    expect(wasKilled(running)).toBe(true);
    expect(isAlive(world, "builder-a")).toBe(false);
  });
});

describe("restart refuses a seat someone else started meanwhile", () => {
  test("a seat someone else started meanwhile is refused as already live, without waiting", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    // Restart kills the seat, and another caller spawns it as soon as its exit is seen, before
    // restart's own start reaches the seat service.
    let other: Promise<unknown> | undefined;
    void running.exited.then(
      () => {
        other = world.spawnSeat("builder-a");
      },
      (error: unknown) => {
        other = Promise.reject(error);
      },
    );

    const result = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));
    await other;

    expect(kindOf(result)).toBe("alreadyLive");
    expect(launchesOf(world, "builder-a")).toHaveLength(2);
    expect(isAlive(world, "builder-a")).toBe(true);
  });
});
