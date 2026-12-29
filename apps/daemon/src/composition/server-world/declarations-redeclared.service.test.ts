import { describe, expect, test } from "bun:test";
import type { DeclarationsFailure } from "#features/declarations/declarations.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { err, type Result } from "#kernel/result.ts";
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

/** builder-a's newest process, as the daemon names the one it found a session running in. */
function processOf(world: MemoryFeatures): { readonly pid: number; readonly startedAtMs: number } {
  return { pid: newestOf(world, "builder-a").pid, startedAtMs: world.clock.now() };
}

/** Half a second into the wait the daemon records `sessionId` as what builder-a's ending process ran. */
function recordedMeanwhile(world: MemoryFeatures, sessionId: string): void {
  const ending = processOf(world);
  world.clock.setTimer(HALF_SECOND_MS, () => {
    world.declarations.recordRunningSession(seatNamed("builder-a"), sessionId, ending);
  });
}

/** Another connection declares builder-a in a session of its choice, after the daemon recorded the one it ran. */
function redeclaredInChosenSessionMeanwhile(world: MemoryFeatures): void {
  const ending = processOf(world);
  world.clock.setTimer(HALF_SECOND_MS, () => {
    world.declarations.recordRunningSession(seatNamed("builder-a"), "ran", ending);
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/old",
      harnessSessionId: "chosen",
    });
  });
}

/** The answer of a verb whose seat was re-declared while it waited. */
function redeclaredWhile(verb: "resume" | "restart"): Result<never, DeclarationsFailure> {
  return err({
    kind: "launchFailed",
    reason: `seat builder-a was re-declared while ${verb} waited to start it; nothing was started`,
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

  test("start starts it as codex in /new and wakes it, but keeps its own fields over a session only recorded", async () => {
    const recorded = await claudeExitedInOld();
    recordedMeanwhile(recorded, "ran");
    await recorded.drive(recorded.declarations.start({ seat: "builder-a", extraArgs: ["--new"] }));
    expect(launchesAs(recorded).at(-1)?.args).toEqual([...CHOICE, "--new", "--session-id", NEW_PIN]);
    expect(storedBy(recorded, "builder-a")?.harnessSessionId).toEqual(NEW_PIN);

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
    const codex = { provider: "codex", workDir: "/new", harnessSessionId: undefined };
    const chosen = { provider: "claude", workDir: "/old", harnessSessionId: "chosen" };
    for (const [verb, redeclaredMeanwhile, row] of [
      ["resume", redeclaredAsCodexMeanwhile, codex],
      ["restart", redeclaredAsCodexMeanwhile, codex],
      ["resume", redeclaredInChosenSessionMeanwhile, chosen],
      ["restart", redeclaredInChosenSessionMeanwhile, chosen],
    ] as const) {
      const world = await claudeExitedInOld();
      redeclaredMeanwhile(world);

      const result = await world.drive(startingCall(world, verb));

      expect(result, verb).toEqual(redeclaredWhile(verb));
      expect(launchesOf(world, "builder-a"), verb).toHaveLength(1);
      expect(isAlive(world, "builder-a"), verb).toBe(false);
      expect(storedBy(world, "builder-a"), verb).toMatchObject(row);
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

describe("a verb that waits while the daemon records what the ending process ran", () => {
  test("restart and resume go on in it unless the call names another; a restart re-declared while its kill waits starts nothing", async () => {
    const world = createMemoryFeatures({ isCapping: true });
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/old" });
    await world.drive(world.declarations.start({ seat: "builder-a" }));
    for (const [verb, asked, recorded, expected] of [
      ["restart", undefined, "s2", "s2"],
      ["resume", undefined, "s3", "s3"],
      ["restart", "given", "s4", "given"],
    ] as const) {
      const ended = processOf(world);
      world.scopes.failNextStops(1);
      if (verb === "resume") {
        await exitsOnItsOwn(world, "builder-a");
      }
      recordedMeanwhile(world, recorded);

      const result = await world.drive(world.declarations[verb]({ seat: "builder-a", sessionId: asked }));

      expect(result.ok, verb).toBe(true);
      expect(launchesAs(world).at(-1)?.args, verb).toEqual([...CHOICE, "--resume", expected]);
      expect(isAlive(world, "builder-a"), verb).toBe(true);
      world.declarations.recordRunningSession(seatNamed("builder-a"), "late", ended);
      expect(storedBy(world, "builder-a")?.harnessSessionId, verb).toBe(expected);
    }
    const running = newestOf(world, "builder-a");
    const launches = launchesOf(world, "builder-a").length;
    world.scopes.failNextStops(1);
    redeclaredAsCodexMeanwhile(world);

    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(result).toEqual(redeclaredWhile("restart"));
    expect(wasKilled(running)).toBe(true);
    expect(launchesOf(world, "builder-a")).toHaveLength(launches);
    expect(storedBy(world, "builder-a")).toMatchObject({ provider: "codex", harnessSessionId: undefined });
  });
});
