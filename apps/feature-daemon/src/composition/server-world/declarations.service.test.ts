import { describe, expect, test } from "bun:test";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  CLAUDE,
  CLOCK_START_MS,
  CODEX,
  HALF_SECOND_MS,
  kindOf,
  launchedAs,
  launchesOf,
  NEW_PIN,
  newestOf,
  runningAdHoc,
  seatNamed,
  seatOf,
  storedBy,
  worldAt,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

/** Where the second declaration of a seat leaves its updated-at: half a second after the first. */
const REDECLARED_AT_MS: number = CLOCK_START_MS + HALF_SECOND_MS;

/** The longest name a root on a Mac under /Users/tester leaves its inbox socket room for. */
const ROOT_LONGEST_NAME_BYTES = 59;

describe("a declaration past its root's inbox socket", () => {
  test("is refused, and not stored, when its name is past the longest the root allows; one at it is stored", () => {
    const world = worldAt(CLOCK_START_MS, { nameMaxBytes: ROOT_LONGEST_NAME_BYTES });
    const tooLong = "x".repeat(ROOT_LONGEST_NAME_BYTES + 1);
    const refused = world.declarations.declare({ seat: tooLong, provider: "claude", workDir: "/home/m/x" });
    expect(refused).toEqual({
      ok: false,
      error: {
        kind: "nameRefused",
        refusal: {
          kind: "pastInboxSocket",
          bytes: ROOT_LONGEST_NAME_BYTES + 1,
          longest: ROOT_LONGEST_NAME_BYTES,
        },
      },
    });
    expect(storedBy(world, tooLong)).toBeUndefined();
    const fits = "x".repeat(ROOT_LONGEST_NAME_BYTES);
    expect(world.declarations.declare({ seat: fits, provider: "claude", workDir: "/home/m/x" }).ok).toBe(
      true,
    );
  });
});

describe("declare stores a declaration", () => {
  test("declare creates a new declaration with updated false", () => {
    const world = worldAt(CLOCK_START_MS);
    const result = world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/home/m/x",
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.isUpdated).toBe(false);
    expect(result.ok && result.value.seat).toBe(seatNamed("builder-a"));
    const stored = storedBy(world, "builder-a");
    expect(stored?.provider).toBe("claude");
    expect(stored?.workDir).toBe("/home/m/x");
    expect(stored?.effort).toBe("high");
    expect(stored?.declaredAt).toBe(CLOCK_START_MS);
    expect(stored?.updatedAt).toBe(CLOCK_START_MS);
  });

  test("declare without ifAbsent updates and keeps declaredAt", () => {
    const world = worldAt(CLOCK_START_MS);
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/a" });
    world.clock.advance(HALF_SECOND_MS);
    const second = world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/b",
      model: "m1",
    });
    expect(second.ok && second.value.isUpdated).toBe(true);
    const stored = storedBy(world, "builder-a");
    expect(stored?.provider).toBe("codex");
    expect(stored?.workDir).toBe("/b");
    expect(stored?.model).toBe("m1");
    expect(stored?.declaredAt).toBe(CLOCK_START_MS);
    expect(stored?.updatedAt).toBe(REDECLARED_AT_MS);
  });

  test("declare stores an unknown program and rejects a non-absolute workDir", () => {
    const world = createMemoryFeatures();
    expect(world.declarations.declare({ seat: "a", provider: "unknown", workDir: "/x" }).ok).toBe(true);
    expect(world.declarations.declare({ seat: "a", provider: "claude", workDir: "relative" }).ok).toBe(false);
  });
});

describe("declare refuses a bad session id, and undeclare and list read the store", () => {
  test("declare rejects control characters in harnessSessionId", () => {
    const world = createMemoryFeatures();
    const result = world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/x",
      harnessSessionId: "bad\u0000id",
    });
    expect(kindOf(result)).toBe("malformed");
  });

  test("undeclare removes the row and second remove is unknownSeat", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const first = world.declarations.undeclare("builder-a");
    expect(first.ok).toBe(true);
    const second = world.declarations.undeclare("builder-a");
    expect(kindOf(second)).toBe("unknownSeat");
  });

  test("listDeclarations returns in insertion order", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "b", provider: "claude", workDir: "/b" });
    world.declarations.declare({ seat: "a", provider: "codex", workDir: "/a" });
    expect(world.declarations.listDeclarations().map(seatOf)).toEqual([seatNamed("b"), seatNamed("a")]);
  });
});

describe("start creates the declaration from what it is given", () => {
  test("start without declaration and without provider/workDir is malformed, and starts nothing", async () => {
    const world = createMemoryFeatures();
    const result = await answeredAtOnce(world.declarations.start({ seat: "builder-a" }));
    expect(kindOf(result)).toBe("malformed");
    expect(world.launcher.processes).toEqual([]);
  });

  test("start with supplied fields creates the declaration and starts the harness fresh", async () => {
    const world = createMemoryFeatures();
    const result = await world.drive(
      world.declarations.start({ seat: "builder-a", provider: "claude", workDir: "/x" }),
    );
    expect(result.ok).toBe(true);
    expect(storedBy(world, "builder-a")?.provider).toBe("claude");
    expect(
      launchesOf(world, "builder-a")
        .map(launchedAs)
        .map(({ executable, cwd }) => [executable, cwd]),
    ).toEqual([[CLAUDE, "/x"]]);
    // A fresh start continues no conversation: it is pinned to a new one.
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
  });

  test("start upserts when caller supplies fields and keeps omitted stored values", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/a",
      model: "m0",
      extraArgs: ["--old"],
    });
    await world.drive(world.declarations.start({ seat: "builder-a", workDir: "/b" }));
    const stored = storedBy(world, "builder-a");
    expect(stored?.workDir).toBe("/b");
    expect(stored?.provider).toBe("claude");
    expect(stored?.model).toBe("m0");
    expect(launchedAs(newestOf(world, "builder-a")).cwd).toBe("/b");
  });
});

describe("start with a declaration behind it uses what is stored", () => {
  test("start with existing declaration uses stored values when omitted", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      model: "m1",
      effort: "low",
    });
    const result = await world.drive(world.declarations.start({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    const spec = launchedAs(newestOf(world, "builder-a"));
    expect(spec.executable).toBe(CODEX);
    expect(spec.cwd).toBe("/x");
    expect(spec.env.TORAD_SEAT_MODEL).toBe("m1");
    // The effort is the declaration's to keep: the root hands the seat no flag for it.
    expect(storedBy(world, "builder-a")?.effort).toBe("low");
  });

  test("a start the seat service refuses still leaves them, and the next start uses them", async () => {
    // One slot, held by another seat, so the seat service refuses the first start at capacity.
    const world = createMemoryFeatures({ maxSeats: 1 });
    await runningAdHoc(world, "other");
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/a" });

    const refused = await world.drive(
      world.declarations.start({ seat: "builder-a", workDir: "/b", model: "opus" }),
    );
    await world.seats.kill(seatNamed("other"));
    const started = await world.drive(world.declarations.start({ seat: "builder-a" }));

    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    expect(started.ok).toBe(true);
    const spec = launchedAs(newestOf(world, "builder-a"));
    expect([spec.cwd, spec.env.TORAD_SEAT_MODEL]).toEqual(["/b", "opus"]);
    expect(storedBy(world, "builder-a")).toMatchObject({ workDir: "/b", model: "opus" });
  });
});

describe("start never resumes, and says so when it is given a session id", () => {
  for (const provider of ["claude", "codex", "shell"]) {
    test(`a ${provider} start given a session id answers ok with the discarded warning`, async () => {
      const world = createMemoryFeatures();
      world.declarations.declare({ seat: "builder-a", provider, workDir: "/x" });

      const started = await world.drive(
        world.declarations.start({ seat: "builder-a", resumeSessionId: "abc" }),
      );

      expect(started.ok).toBe(true);
      expect(started.ok && started.value.warnings).toEqual(["discardedSessionIdWarning"]);
      const [args] = argsOf(world, "builder-a");
      expect(args).not.toContain("abc");
      expect(args).not.toContain("--resume");
    });
  }

  test("a start with no session id, or a blank one, has no warning", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/x" });
    world.declarations.declare({ seat: "b", provider: "claude", workDir: "/x" });

    const bare = await world.drive(world.declarations.start({ seat: "a" }));
    const blank = await world.drive(world.declarations.start({ seat: "b", resumeSessionId: "  " }));

    expect(bare.ok && bare.value.warnings).toEqual([]);
    expect(blank.ok && blank.value.warnings).toEqual([]);
  });
});
