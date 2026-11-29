import { describe, expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  CODEX,
  isAlive,
  kindOf,
  launchedAs,
  launchesOf,
  newestOf,
  runningAdHoc,
  SETTLE_DEADLINE_MS,
  storedBy,
  wasKilled,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

/** How long after the restart's kill the killed seat's process exit is seen. */
const EXIT_SEEN_AFTER_MS = 300;

describe("resume refuses a seat it cannot resume", () => {
  test("resume with no declaration is malformed", async () => {
    const world = createMemoryFeatures();
    const result = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    expect(kindOf(result)).toBe("malformed");
  });

  test("resume when live is alreadyLive", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    await runningAdHoc(world, "builder-a");
    const result = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    expect(kindOf(result)).toBe("alreadyLive");
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
  });

  test("resume codex without session id is resumeRefused, and starts nothing", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    const result = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    expect(kindOf(result)).toBe("resumeRefused");
    expect(world.launcher.processes).toEqual([]);
  });
});

describe("plain terminals restart fresh and session ids reject control characters", () => {
  test("an explicit conversation id needs a configured resume recipe", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "shell", workDir: "/x" });
    const result = await answeredAtOnce(world.declarations.resume({ seat: "builder-a", sessionId: "any" }));
    expect(kindOf(result)).toBe("resumeRefused");
    expect(world.launcher.processes).toEqual([]);
  });

  test("resume of a shell seat sends no lifecycle turn", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "shell", workDir: "/x" });
    const result = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(world.launcher.processes).toHaveLength(1);
  });

  test("resume with control characters is malformed", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const result = await answeredAtOnce(
      world.declarations.resume({ seat: "builder-a", sessionId: "bad\u0000id" }),
    );
    expect(kindOf(result)).toBe("malformed");
  });
});

describe("resume continues a session", () => {
  test("resume claude continues the session given on the call, and the declaration then names it", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      harnessSessionId: "stored",
    });
    const result = await world.drive(world.declarations.resume({ seat: "builder-a", sessionId: "explicit" }));
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.warnings).toEqual([]);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--resume", "explicit"]]);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe("explicit");
  });

  test("resume claude with no session to continue falls back to -c, and a blank id on the call is none", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "bare", provider: "claude", workDir: "/x" });
    world.declarations.declare({
      seat: "pinned",
      provider: "claude",
      workDir: "/x",
      harnessSessionId: "stored",
    });
    expect((await world.drive(world.declarations.resume({ seat: "bare", sessionId: "  " }))).ok).toBe(true);
    expect((await world.drive(world.declarations.resume({ seat: "pinned", sessionId: "" }))).ok).toBe(true);
    expect(argsOf(world, "bare")).toEqual([[...CHOICE, "-c"]]);
    expect(argsOf(world, "pinned")).toEqual([[...CHOICE, "--resume", "stored"]]);
    expect(storedBy(world, "bare")?.harnessSessionId).toBeUndefined();
  });

  test("resume codex with session id opens its interactive resume", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      harnessSessionId: "sess-1",
    });
    const result = await world.drive(world.declarations.resume({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(launchedAs(newestOf(world, "builder-a")).executable).toBe(CODEX);
    expect(argsOf(world, "builder-a")).toEqual([["resume", "sess-1"]]);
  });
});

describe("restart kills a live seat and resumes it", () => {
  test("restart kills the live seat, then starts it with resume args", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      harnessSessionId: "s1",
    });
    const running = await runningAdHoc(world, "builder-a");
    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([["resume", "s1"]]);
    expect(isAlive(world, "builder-a")).toBe(true);
  });

  test("restart when not alive just starts, resuming rather than starting fresh", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "-c"]]);
  });

  test("restart that sees the exit as the kill answers starts at once", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const result = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(launchesOf(world, "builder-a")).toHaveLength(2);
  });
});

describe("restart waits for the killed seat's process to leave", () => {
  test("restart waits for the killed seat's process to exit, then starts it", async () => {
    // A capped seat's kill answers once systemd has stopped its scope, and its process exit is seen
    // after that: here 300 ms after, and the seat is alive and killing until then.
    const world = createMemoryFeatures({ isCapping: true });
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const running = await runningAdHoc(world, "builder-a");
    const startedAt = world.clock.monotonicMs();
    world.clock.setTimer(EXIT_SEEN_AFTER_MS, () => running.exit({ code: 137, signal: "SIGKILL" }));

    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    const restarted = newestOf(world, "builder-a");
    expect(result.ok && result.value.pid).toBe(restarted.pid);
    expect(launchesOf(world, "builder-a")).toHaveLength(2);
    expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(EXIT_SEEN_AFTER_MS);
    expect(isAlive(world, "builder-a")).toBe(true);
  });

  test("restart fails as launchFailed when the killed seat never leaves, and starts nothing", async () => {
    // systemd stopped the scope, yet the process exit is never seen: the seat is killing for good.
    const world = createMemoryFeatures({ isCapping: true });
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    await runningAdHoc(world, "builder-a");
    const startedAt = world.clock.monotonicMs();

    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(result).toEqual(err({ kind: "launchFailed", reason: "seat builder-a did not exit after stop" }));
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
    expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(SETTLE_DEADLINE_MS);
  });
});
