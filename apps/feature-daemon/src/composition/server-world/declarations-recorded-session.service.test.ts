import { describe, expect, test } from "bun:test";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  CLAUDE,
  DAMAGED_REASON,
  flushMicrotasks,
  isAlive,
  kindOf,
  lastArgOf,
  launchedAs,
  launchesOf,
  NEW_PIN,
  newestOf,
  reasonOf,
  runningAdHoc,
  seatNamed,
  seatOf,
  storedBy,
  worldAt,
} from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

/** Where the clock stands when the damaged-row tests begin. */
const WORLD_START_MS = 5000;
/** How far a test lets the clock run between two declarations of one row. */
const TIMESTAMP_TICK_MS = 5;

/**
 * builder-a, declared claude in /old, is starting: its spawn waits on the survivor scan the first
 * spawn of a daemon run makes, while `meanwhile` changes the store. The scan then answers.
 */
async function startedWhile(
  world: MemoryFeatures,
  meanwhile: () => void,
): Promise<Awaited<ReturnType<MemoryFeatures["declarations"]["start"]>>> {
  world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/old" });
  const release = world.scopes.holdSurvivorScans();
  const pending = world.declarations.start({ seat: "builder-a" });
  await flushMicrotasks();
  meanwhile();
  release();
  return world.drive(pending);
}

function healthy(world: MemoryFeatures, seatRaw: string, extraArgs: readonly string[]): void {
  world.declarationRows.put({
    seat: seatNamed(seatRaw),
    provider: "claude",
    workDir: "/work",
    model: undefined,
    effort: "high",
    extraArgs,
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: 1,
    updatedAt: 1,
  });
}

describe("a seat's session is recorded only onto the declaration its process was launched from", () => {
  test("a row re-declared while the spawn is under way keeps none of the session of the process launched from the old one", async () => {
    const world = createMemoryFeatures();

    const started = await startedWhile(world, () => {
      world.declarations.declare({ seat: "builder-a", provider: "codex", workDir: "/new" });
    });

    // The process was already on its way as claude in /old, pinned to a session of its own.
    expect(started.ok).toBe(true);
    expect(launchedAs(newestOf(world, "builder-a")).executable).toBe(CLAUDE);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
    expect(storedBy(world, "builder-a")).toMatchObject({
      provider: "codex",
      workDir: "/new",
      harnessSessionId: undefined,
    });
  });

  test("a row declared again as it was gets the session, whatever its timestamps say", async () => {
    const world = createMemoryFeatures();

    const started = await startedWhile(world, () => {
      world.clock.advance(TIMESTAMP_TICK_MS);
      world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/old" });
    });

    expect(started.ok).toBe(true);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe(lastArgOf(world, "builder-a"));
  });

  test("a row removed while the spawn is under way stays removed", async () => {
    const world = createMemoryFeatures();

    const started = await startedWhile(world, () => {
      world.declarations.undeclare("builder-a");
    });

    expect(started.ok).toBe(true);
    expect(world.declarationRows.has(seatNamed("builder-a"))).toBe(false);
  });
});

describe("a damaged stored row is refused by start, declare, get, resume and restart", () => {
  test("start refuses a seat with a damaged row and keeps the row, even when the caller supplies fields", async () => {
    const world = worldAt(WORLD_START_MS);
    world.declarationRows.damage(seatNamed("builder-a"), DAMAGED_REASON);

    const bare = await answeredAtOnce(world.declarations.start({ seat: "builder-a" }));
    const withFields = await answeredAtOnce(
      world.declarations.start({
        seat: "builder-a",
        provider: "claude",
        workDir: "/x",
        extraArgs: ["--new"],
      }),
    );

    for (const result of [bare, withFields]) {
      expect(kindOf(result)).toBe("malformed");
      expect(reasonOf(result)).toContain("builder-a");
      expect(reasonOf(result)).toContain(DAMAGED_REASON);
    }
    expect(world.launcher.processes).toEqual([]);
    expect(world.declarationRows.get(seatNamed("builder-a"))?.ok).toBe(false);
  });

  test("declare, get, resume and restart refuse it, and restart leaves a live seat running", async () => {
    const world = worldAt(WORLD_START_MS);
    world.declarationRows.damage(seatNamed("builder-a"), DAMAGED_REASON);
    const running = await runningAdHoc(world, "builder-a");

    const declared = world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const fetched = world.declarations.get("builder-a");
    const resumed = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    const restarted = await answeredAtOnce(world.declarations.restart({ seat: "builder-a" }));

    for (const result of [declared, fetched, resumed, restarted]) {
      expect(kindOf(result)).toBe("malformed");
    }
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(running.signals).toEqual([]);
    expect(world.declarationRows.get(seatNamed("builder-a"))?.ok).toBe(false);
  });
});

describe("a damaged stored row is listed, skipped by recover and removed by undeclare", () => {
  test("listDeclarations shows the damaged row beside the healthy ones", () => {
    const world = worldAt(WORLD_START_MS);
    healthy(world, "builder-a", ["--a"]);
    world.declarationRows.damage(seatNamed("builder-b"), DAMAGED_REASON);

    const reads = world.declarations.listDeclarations();

    expect(reads.map((read) => read.ok)).toEqual([true, false]);
    expect(reads.map(seatOf)).toEqual([seatNamed("builder-a"), seatNamed("builder-b")]);
  });

  test("recover skips a damaged row whose seat is already alive", async () => {
    const world = worldAt(WORLD_START_MS);
    world.declarationRows.damage(seatNamed("builder-a"), DAMAGED_REASON);
    await runningAdHoc(world, "builder-a");

    const result = await world.drive(world.declarations.recover());

    expect(result.recovered).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  test("undeclare removes a damaged row, and the seat can then be declared and started", async () => {
    const world = worldAt(WORLD_START_MS);
    world.declarationRows.damage(seatNamed("builder-a"), DAMAGED_REASON);

    expect(world.declarations.undeclare("builder-a").ok).toBe(true);
    expect(world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" }).ok).toBe(
      true,
    );
    const started = await world.drive(world.declarations.start({ seat: "builder-a" }));

    expect(started.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
    expect(storedBy(world, "builder-a")?.extraArgs).toEqual([]);
  });
});

describe("recover starts the healthy seats around a damaged row", () => {
  test("recover starts the healthy seats, reports the damaged one as failed, and keeps its row", async () => {
    const world = worldAt(WORLD_START_MS);
    healthy(world, "builder-a", ["--a"]);
    world.declarationRows.damage(seatNamed("builder-b"), DAMAGED_REASON);
    healthy(world, "builder-c", ["--c"]);

    const result = await world.drive(world.declarations.recover());

    expect(result.recovered.map((started) => started.seat)).toEqual([
      seatNamed("builder-a"),
      seatNamed("builder-c"),
    ]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.seat).toBe(seatNamed("builder-b"));
    expect(result.failed[0]?.reason).toContain(DAMAGED_REASON);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--a", "--session-id", NEW_PIN]]);
    expect(argsOf(world, "builder-c")).toEqual([[...CHOICE, "--c", "--session-id", NEW_PIN]]);
    expect(launchesOf(world, "builder-b")).toEqual([]);
    expect(world.declarationRows.get(seatNamed("builder-b"))?.ok).toBe(false);
  });
});
