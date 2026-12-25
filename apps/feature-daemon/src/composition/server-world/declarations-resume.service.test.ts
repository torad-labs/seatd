import { describe, expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  CODEX,
  exitsOnItsOwn,
  isAlive,
  kindOf,
  launchedAs,
  launchesOf,
  newestOf,
  runningAdHoc,
  SETTLE_DEADLINE_MS,
  seatNamed,
  storedBy,
  typedInto,
  WAKE_TEXT,
  wasKilled,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

/** How long after the restart's kill the killed seat's process exit is seen. */
const EXIT_SEEN_AFTER_MS = 300;
const NOT_ENDED = "seat builder-a has not ended yet; run it again once `seatd list` no longer shows it";

describe("resume refuses a seat it cannot resume", () => {
  test("codex needs both a declaration and a session id before resume launches it", async () => {
    const world = createMemoryFeatures();
    const call = { seat: "builder-a" };
    expect(kindOf(await answeredAtOnce(world.declarations.resume(call)))).toBe("malformed");
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/x" });
    expect(kindOf(await answeredAtOnce(world.declarations.resume(call)))).toBe("resumeRefused");
    expect(world.launcher.processes).toEqual([]);

    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      harnessSessionId: "sess-1",
    });
    expect((await world.drive(world.declarations.resume(call))).ok).toBe(true);
    expect(launchedAs(newestOf(world, "builder-a")).executable).toBe(CODEX);
    expect(argsOf(world, "builder-a")).toEqual([["resume", "sess-1"]]);

    // Starting fresh invalidates the conversation that made that resume possible.
    await exitsOnItsOwn(world, "builder-a");
    expect((await world.drive(world.declarations.start(call))).ok).toBe(true);
    await exitsOnItsOwn(world, "builder-a");
    expect(argsOf(world, "builder-a")).toEqual([["resume", "sess-1"], []]);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBeUndefined();
    expect(kindOf(await answeredAtOnce(world.declarations.resume(call)))).toBe("resumeRefused");
  });
});

describe("plain terminals restart fresh", () => {
  test("an explicit conversation id needs a configured resume recipe", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "shell", workDir: "/x" });
    const refused = await answeredAtOnce(world.declarations.resume({ seat: "builder-a", sessionId: "any" }));
    expect(kindOf(refused)).toBe("resumeRefused");
    expect(world.launcher.processes).toEqual([]);

    const result = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    expect(result.ok && result.value.isWakeSent).toBe(false);
    expect(typedInto(world, "builder-a")).toBe("");
    expect(world.launcher.processes).toHaveLength(1);
  });
});

describe("resume continues a session", () => {
  test("an explicit ID replaces the stored choice; a blank one uses it, or -c on a bare seat", async () => {
    const world = createMemoryFeatures();
    const seat = "builder-a";
    world.declarations.declare({ seat, provider: "claude", workDir: "/x", harnessSessionId: "stored" });
    world.declarations.declare({ seat: "bare", provider: "claude", workDir: "/x" });
    const result = await world.drive(world.declarations.resume({ seat, sessionId: "explicit" }));
    expect(result.ok && result.value.isWakeSent).toBe(true);
    expect(typedInto(world, seat)).toBe(WAKE_TEXT);
    expect(result.ok && result.value.warnings).toEqual([]);
    expect(storedBy(world, seat)?.harnessSessionId).toBe("explicit");
    await exitsOnItsOwn(world, seat);
    expect((await world.drive(world.declarations.resume({ seat: "bare", sessionId: "  " }))).ok).toBe(true);
    expect((await world.drive(world.declarations.resume({ seat, sessionId: "" }))).ok).toBe(true);
    expect(argsOf(world, "bare")).toEqual([[...CHOICE, "-c"]]);
    const resume = [...CHOICE, "--resume", "explicit"];
    expect(argsOf(world, seat)).toEqual([resume, resume]);
    expect(storedBy(world, "bare")?.harnessSessionId).toBeUndefined();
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
    // A malformed explicit id must not fall back to the usable stored session and kill this process.
    const invalid = await answeredAtOnce(
      world.declarations.restart({ seat: "builder-a", sessionId: "bad\u0000id" }),
    );
    expect(kindOf(invalid)).toBe("malformed");
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);

    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([["resume", "s1"]]);
    expect(isAlive(world, "builder-a")).toBe(true);
  });

  test("restart resumes a stopped seat and alone can immediately replace its live process", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    expect((await world.drive(world.declarations.restart({ seat: "builder-a" }))).ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "-c"]]);
    const running = newestOf(world, "builder-a");
    const resumed = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    expect(kindOf(resumed)).toBe("alreadyLive");
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
    expect(running.signals).toEqual([]);

    const result = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok && result.value.isWakeSent).toBe(true);
    expect(wasKilled(running)).toBe(true);
    expect(launchesOf(world, "builder-a")).toHaveLength(2);
    expect(typedInto(world, "builder-a")).toBe(WAKE_TEXT);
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

    expect(result).toEqual(err({ kind: "launchFailed", reason: NOT_ENDED }));
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
    expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(SETTLE_DEADLINE_MS);
  });
});

describe("start and resume wait for a seat someone stopped", () => {
  for (const verb of ["start", "resume"] as const) {
    test(`${verb} right after a stop waits for the process to leave, then starts the seat once`, async () => {
      const world = createMemoryFeatures({ isCapping: true });
      world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
      const running = await runningAdHoc(world, "builder-a");
      expect((await world.seats.kill(seatNamed("builder-a"))).ok).toBe(true);
      expect(isAlive(world, "builder-a")).toBe(true);
      world.clock.setTimer(EXIT_SEEN_AFTER_MS, () => running.exit({ code: 137, signal: "SIGKILL" }));

      // The second ask waits beside the first, and finds the seat the first one started.
      const asked = [
        world.declarations[verb]({ seat: "builder-a" }),
        world.declarations[verb]({ seat: "builder-a" }),
      ];
      const kinds = (await world.drive(Promise.all(asked))).map(kindOf);

      expect(kinds.toSorted()).toEqual(["alreadyLive", "ok"]);
      expect(launchesOf(world, "builder-a")).toHaveLength(2);
      expect(isAlive(world, "builder-a")).toBe(true);
    });

    test(`${verb} says the seat did not leave when its stop never ends it, and starts nothing`, async () => {
      const world = createMemoryFeatures({ isCapping: true });
      world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
      await runningAdHoc(world, "builder-a");
      await world.seats.kill(seatNamed("builder-a"));
      const startedAt = world.clock.monotonicMs();

      const result = await world.drive(world.declarations[verb]({ seat: "builder-a" }));

      expect(result).toEqual(err({ kind: "launchFailed", reason: NOT_ENDED }));
      expect(launchesOf(world, "builder-a")).toHaveLength(1);
      expect(world.clock.monotonicMs() - startedAt).toBeGreaterThanOrEqual(SETTLE_DEADLINE_MS);
    });
  }
});
