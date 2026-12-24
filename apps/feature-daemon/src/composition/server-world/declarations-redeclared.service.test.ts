import { describe, expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  CHOICE,
  CLAUDE,
  CODEX,
  exitsOnItsOwn,
  HALF_SECOND_MS,
  isAlive,
  type LaunchedAs,
  launchedAs,
  launchesOf,
  NEW_PIN,
  newestOf,
  runningAdHoc,
  seatNamed,
  storedBy,
  typedInto,
  WAKE_TEXT,
  wasKilled,
} from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

type StartingVerb = "start" | "resume" | "restart";

/** A verb that starts builder-a, asked for with nothing but the seat. */
function startingCall(
  world: MemoryFeatures,
  verb: StartingVerb,
): ReturnType<MemoryFeatures["declarations"]["start"]> {
  switch (verb) {
    case "start":
      return world.declarations.start({ seat: "builder-a" });
    case "resume":
      return world.declarations.resume({ seat: "builder-a" });
    case "restart":
      return world.declarations.restart({ seat: "builder-a" });
    default: {
      const unreachable: never = verb;
      throw new Error(`unknown verb: ${String(unreachable)}`);
    }
  }
}

/**
 * builder-a was declared claude in /old and started, so its row names the claude session its
 * process ran. That process exited on its own, and the stop of its scope fails once, so its name
 * stays held for the 2 s until the retried stop settles it.
 */
async function claudeExitedInOld(): Promise<MemoryFeatures> {
  const world = createMemoryFeatures({ isCapping: true });
  world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/old" });
  const started = await world.drive(world.declarations.start({ seat: "builder-a" }));
  if (!started.ok) {
    throw new Error(`builder-a did not start: ${started.error.kind}`);
  }
  world.scopes.failNextStops(1);
  await exitsOnItsOwn(world, "builder-a");
  return world;
}

/** Another connection declares builder-a as codex in /new half a second into the wait. */
function redeclaredAsCodexMeanwhile(world: MemoryFeatures): void {
  world.clock.setTimer(HALF_SECOND_MS, () => {
    world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/new" });
  });
}

/** What each process started for builder-a was launched as. */
function launchesAs(world: MemoryFeatures): Omit<LaunchedAs, "env">[] {
  return launchesOf(world, "builder-a")
    .map(launchedAs)
    .map(({ executable, cwd, args }) => ({ executable, cwd, args }));
}

describe("a seat re-declared while a verb waits for its scope to settle", () => {
  test("recover starts it as codex in /new, and records no claude session onto the codex row", async () => {
    const world = await claudeExitedInOld();
    expect(storedBy(world, "builder-a")?.harnessSessionId).toEqual(NEW_PIN);
    redeclaredAsCodexMeanwhile(world);

    const result = await world.drive(world.declarations.recover());

    expect(launchesAs(world)).toEqual([
      { executable: CLAUDE, cwd: "/old", args: [...CHOICE, "--session-id", NEW_PIN] },
      { executable: CODEX, cwd: "/new", args: [] },
    ]);
    expect(result).toEqual({
      recovered: [{ seat: seatNamed("builder-a"), pid: newestOf(world, "builder-a").pid, isWakeSent: true }],
      failed: [],
    });
    expect(storedBy(world, "builder-a")).toMatchObject({
      provider: "codex",
      workDir: "/new",
      harnessSessionId: undefined,
    });
  });

  test("start starts it as codex in /new and wakes it, and records no claude session onto the codex row", async () => {
    const world = await claudeExitedInOld();
    redeclaredAsCodexMeanwhile(world);

    const result = await world.drive(world.declarations.start({ seat: "builder-a" }));

    expect(launchesAs(world).slice(1)).toEqual([{ executable: CODEX, cwd: "/new", args: [] }]);
    expect(result.ok && result.value.pid).toBe(newestOf(world, "builder-a").pid);
    expect(result.ok && result.value.isWakeSent).toBe(true);
    expect(typedInto(world, "builder-a")).toBe(WAKE_TEXT);
    expect(storedBy(world, "builder-a")).toMatchObject({
      provider: "codex",
      workDir: "/new",
      harnessSessionId: undefined,
    });
  });
});

describe("resume, restart and start of a seat changed while they wait start nothing", () => {
  test("session continuations cannot transfer a pin across re-declaration during the wait", async () => {
    for (const verb of ["resume", "restart"] as const) {
      const world = await claudeExitedInOld();
      redeclaredAsCodexMeanwhile(world);

      const result = await world.drive(startingCall(world, verb));

      expect(result, verb).toEqual(
        err({
          kind: "launchFailed",
          reason: `seat builder-a was re-declared while ${verb} waited to start it; nothing was started`,
        }),
      );
      expect(launchesOf(world, "builder-a"), verb).toHaveLength(1);
      expect(isAlive(world, "builder-a"), verb).toBe(false);
      expect(storedBy(world, "builder-a"), verb).toMatchObject({
        provider: "codex",
        workDir: "/new",
        harnessSessionId: undefined,
      });
    }
  });

  test("undeclaration during the wait prevents any pending start from recreating the row", async () => {
    for (const verb of ["start", "resume", "restart"] as const) {
      const world = await claudeExitedInOld();
      world.clock.setTimer(HALF_SECOND_MS, () => {
        world.declarations.undeclare("builder-a");
      });

      const result = await world.drive(startingCall(world, verb));

      expect(result, verb).toEqual(
        err({
          kind: "launchFailed",
          reason: `seat builder-a was undeclared while ${verb} waited to start it; nothing was started`,
        }),
      );
      expect(launchesOf(world, "builder-a"), verb).toHaveLength(1);
      expect(world.declarationRows.has(seatNamed("builder-a")), verb).toBe(false);
    }
  });
});

describe("restart of a live seat re-declared while its kill waits for the scope", () => {
  test("restart of a live seat re-declared while its kill waits for the scope starts nothing and says so", async () => {
    const world = createMemoryFeatures({ isCapping: true });
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/old",
      harnessSessionId: "s1",
    });
    const running = await runningAdHoc(world, "builder-a");
    world.scopes.failNextStops(1);
    redeclaredAsCodexMeanwhile(world);

    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(result).toEqual(
      err({
        kind: "launchFailed",
        reason: "seat builder-a was re-declared while restart waited to start it; nothing was started",
      }),
    );
    expect(wasKilled(running)).toBe(true);
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
    expect(storedBy(world, "builder-a")).toMatchObject({ provider: "codex", harnessSessionId: undefined });
  });
});
