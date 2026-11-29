import { describe, expect, test } from "bun:test";
import type { DeclarationsFailure } from "#features/declarations/declarations.service.ts";
import { err, ok } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CLOCK_START_MS,
  exitsOnItsOwn,
  flushMicrotasks,
  HALF_SECOND_MS,
  isAlive,
  kindOf,
  launchedAs,
  launchesOf,
  runningAdHoc,
  seatNamed,
  worldAt,
} from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

/** How far into a wait the test undeclares the seat that is waiting. */
const UNDECLARED_AFTER_MS = 100;
const NAME_BOUND_LETTERS = 32;
// 32 two-byte letters: 32 UTF-16 units, 64 bytes. One more letter is past the bound.
const atBound = "é".repeat(NAME_BOUND_LETTERS);
const pastBound = `${atBound}a`;
const tooLong = err<DeclarationsFailure>({ kind: "nameRefused", refusal: { kind: "tooLong", bytes: 65 } });
// A lone high surrogate at UTF-16 index 4: neither a seat's environment nor the store keeps it.
const loneName = "eli-\ud800";
const loneRefused = err<DeclarationsFailure>({
  kind: "nameRefused",
  refusal: { kind: "loneSurrogate", index: 4 },
});

/** A row as one stored before the rules for a new name, which the verbs that make a seat now refuse. */
function storedBeforeTheRule(world: MemoryFeatures, seat: string): void {
  world.declarationRows.put({
    seat: seatNamed(seat),
    provider: "claude",
    workDir: "/a",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: 1,
    updatedAt: 1,
  });
}

describe("recover starts what is declared", () => {
  test("recover starts every declared seat with no live seat", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/a" });
    world.declarations.declare({ seat: "b", provider: "claude", workDir: "/b" });
    await runningAdHoc(world, "a");
    const result = await world.drive(world.declarations.recover());
    expect(result.recovered.map((row) => row.seat)).toEqual([seatNamed("b")]);
    expect(result.failed).toHaveLength(0);
    expect(launchesOf(world, "a")).toHaveLength(1);
    expect(launchesOf(world, "b")).toHaveLength(1);
  });

  test("recover reports per-seat outcomes and one failure never stops the rest", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/a" });
    world.declarations.declare({ seat: "b", provider: "claude", workDir: "/b" });
    world.launcher.failNextSpawn("nope");
    const result = await world.drive(world.declarations.recover());
    expect(result.failed).toEqual([{ seat: seatNamed("a"), reason: "nope" }]);
    expect(result.recovered.map((row) => row.seat)).toEqual([seatNamed("b")]);
    expect(isAlive(world, "b")).toBe(true);
  });

  test("recover spawns fresh never resume", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "codex", workDir: "/a", harnessSessionId: "s1" });
    await world.drive(world.declarations.recover());
    expect(argsOf(world, "a")).toEqual([[]]);
  });
});

describe("start on a live seat leaves the declaration as it was", () => {
  test("start when live is alreadyLive and does not double spawn", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    await runningAdHoc(world, "builder-a");
    const result = await answeredAtOnce(world.declarations.start({ seat: "builder-a" }));
    expect(kindOf(result)).toBe("alreadyLive");
    expect(launchesOf(world, "builder-a")).toHaveLength(1);
  });

  test("start on a live seat with new fields refuses and leaves the stored declaration as it was", async () => {
    const world = worldAt(CLOCK_START_MS);
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/a",
      model: "m0",
      effort: "high",
      extraArgs: ["--old"],
      harnessSessionId: "h0",
    });
    const before = world.declarationRows.get(seatNamed("builder-a"));
    await runningAdHoc(world, "builder-a");
    world.clock.advance(HALF_SECOND_MS);

    const result = await answeredAtOnce(
      world.declarations.start({
        seat: "builder-a",
        provider: "codex",
        workDir: "/b",
        model: "m1",
        effort: "low",
        extraArgs: ["--new"],
        harnessSessionId: "h1",
      }),
    );

    expect(kindOf(result)).toBe("alreadyLive");
    expect(world.declarationRows.get(seatNamed("builder-a"))).toEqual(before);
  });

  test("start on a live seat with no stored declaration stores nothing", async () => {
    const world = createMemoryFeatures();
    await runningAdHoc(world, "builder-a");
    const result = await answeredAtOnce(
      world.declarations.start({ seat: "builder-a", provider: "claude", workDir: "/x" }),
    );
    expect(kindOf(result)).toBe("alreadyLive");
    expect(world.declarationRows.has(seatNamed("builder-a"))).toBe(false);
  });
});

describe("recover reads each row again just before its seat starts", () => {
  test("a row undeclared while an earlier seat was starting is not started, and a re-declared one starts as it now stands", async () => {
    const world = createMemoryFeatures();
    for (const seat of ["a", "b", "c"]) {
      world.declarations.declare({ seat, provider: "claude", workDir: `/${seat}-before` });
    }
    // Seat a's spawn waits on the run's first survivor scan, and another connection changes the store meanwhile.
    const release = world.scopes.holdSurvivorScans();
    const pending = world.declarations.recover();
    await flushMicrotasks();
    world.declarations.undeclare("b");
    world.declarations.declare({ seat: "c", provider: "claude", workDir: "/c-now" });
    release();

    const result = await world.drive(pending);

    expect(result.recovered.map((row) => row.seat)).toEqual([seatNamed("a"), seatNamed("c")]);
    expect(result.failed).toEqual([]);
    expect(launchesOf(world, "b")).toEqual([]);
    expect(world.launcher.processes.map((started) => launchedAs(started).cwd)).toEqual([
      "/a-before",
      "/c-now",
    ]);
  });

  test("a row undeclared while its seat waits for its scope to settle is skipped, neither started nor failed", async () => {
    const world = createMemoryFeatures({ isCapping: true });
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/a" });
    await runningAdHoc(world, "a");
    world.scopes.failNextStops(1);
    await exitsOnItsOwn(world, "a");
    world.clock.setTimer(UNDECLARED_AFTER_MS, () => {
      world.declarations.undeclare("a");
    });

    const result = await world.drive(world.declarations.recover());

    expect(result).toEqual({ recovered: [], failed: [] });
    expect(launchesOf(world, "a")).toHaveLength(1);
    expect(isAlive(world, "a")).toBe(false);
  });
});

describe("a new seat's name is at most 64 UTF-8 bytes", () => {
  test("declare and start refuse a longer one before a row is written or a process started", async () => {
    const world = createMemoryFeatures();

    const declared = world.declarations.declare({ seat: pastBound, provider: "claude", workDir: "/a" });
    const started = await answeredAtOnce(
      world.declarations.start({ seat: pastBound, provider: "claude", workDir: "/a" }),
    );

    expect([declared, started]).toEqual([tooLong, tooLong]);
    expect(world.declarations.listDeclarations()).toEqual([]);
    expect(world.launcher.processes).toEqual([]);
  });

  test("a name of exactly 64 bytes is declared and started", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: atBound, provider: "claude", workDir: "/a" });

    const started = await world.drive(world.declarations.start({ seat: atBound }));

    expect(started.ok).toBe(true);
    expect(launchesOf(world, atBound)).toHaveLength(1);
  });
});

describe("a longer name stored before the bound", () => {
  test("a longer row stored before the bound fails in recover with the reason, and undeclare still removes it", async () => {
    const world = createMemoryFeatures();
    storedBeforeTheRule(world, pastBound);

    const recovered = await world.drive(world.declarations.recover());
    const resumed = await answeredAtOnce(world.declarations.resume({ seat: pastBound }));
    const undeclared = world.declarations.undeclare(pastBound);

    expect(recovered).toEqual({
      recovered: [],
      failed: [
        { seat: seatNamed(pastBound), reason: "seat name is 65 bytes, longer than the 64 a seat may have" },
      ],
    });
    expect(resumed).toEqual(tooLong);
    expect(undeclared).toEqual(ok({ seat: seatNamed(pastBound), isRemoved: true }));
    expect(world.launcher.processes).toEqual([]);
  });
});

describe("a new seat's name holds no lone surrogate", () => {
  test("declare and start refuse one before a row is written or a process started", async () => {
    const world = createMemoryFeatures();

    const declared = world.declarations.declare({ seat: loneName, provider: "claude", workDir: "/a" });
    const started = await answeredAtOnce(
      world.declarations.start({ seat: loneName, provider: "claude", workDir: "/a" }),
    );

    expect([declared, started]).toEqual([loneRefused, loneRefused]);
    expect(world.declarations.listDeclarations()).toEqual([]);
    expect(world.launcher.processes).toEqual([]);
  });

  // Only what both stores do is checked here. The memory store keeps the name as it was put, so its
  // recover lists the row as failed. The daemon's SQLite store reads a lone surrogate back as three U+FFFD,
  // a name that finds no row, so there recover skips it (19-contracts.md section 5). Neither starts it.
  test("a row stored before the rule is started by no verb, recover included, and it is still found and undeclared", async () => {
    const world = createMemoryFeatures();
    storedBeforeTheRule(world, loneName);

    const recovered = await world.drive(world.declarations.recover());
    const started = await answeredAtOnce(world.declarations.start({ seat: loneName }));
    const resumed = await answeredAtOnce(world.declarations.resume({ seat: loneName }));
    const restarted = await answeredAtOnce(world.declarations.restart({ seat: loneName }));
    const found = world.declarations.get(loneName);
    const undeclared = world.declarations.undeclare(loneName);

    expect(recovered.recovered).toEqual([]);
    expect([started, resumed, restarted]).toEqual([loneRefused, loneRefused, loneRefused]);
    expect(found.ok).toBe(true);
    expect(undeclared).toEqual(ok({ seat: seatNamed(loneName), isRemoved: true }));
    expect(world.launcher.processes).toEqual([]);
  });
});
