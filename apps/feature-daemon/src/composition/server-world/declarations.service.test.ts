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
  test("updates keep the declaration's time and position until removal", () => {
    const world = worldAt(CLOCK_START_MS);
    const first = world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/a" });
    expect(first).toMatchObject({ ok: true, value: { seat: seatNamed("builder-a"), isUpdated: false } });
    expect(storedBy(world, "builder-a")).toMatchObject({
      provider: "claude",
      workDir: "/a",
      effort: "high",
      declaredAt: CLOCK_START_MS,
      updatedAt: CLOCK_START_MS,
    });
    world.declarations.declare({ seat: "a", provider: "codex", workDir: "/a" });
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
    // An update must not move the first declaration behind later ones or sort them by name.
    expect(world.declarations.listDeclarations().map(seatOf)).toEqual([
      seatNamed("builder-a"),
      seatNamed("a"),
    ]);
    expect(world.declarations.undeclare("builder-a").ok).toBe(true);
    expect(kindOf(world.declarations.undeclare("builder-a"))).toBe("unknownSeat");
    expect(world.declarations.listDeclarations().map(seatOf)).toEqual([seatNamed("a")]);
  });

  test("declare stores an unknown program and rejects a non-absolute workDir", () => {
    const world = createMemoryFeatures();
    expect(world.declarations.declare({ seat: "a", provider: "unknown", workDir: "/x" }).ok).toBe(true);
    expect(world.declarations.declare({ seat: "a", provider: "claude", workDir: "relative" }).ok).toBe(false);
    expect(storedBy(world, "a")).toMatchObject({ provider: "unknown", workDir: "/x" });
  });
});

describe("start creates the declaration from what it is given", () => {
  test("a missing declaration needs provider and workDir; a complete retry starts a fresh harness", async () => {
    const world = createMemoryFeatures();
    const refused = await answeredAtOnce(world.declarations.start({ seat: "builder-a" }));
    expect(kindOf(refused)).toBe("malformed");
    expect(world.launcher.processes).toEqual([]);
    expect(storedBy(world, "builder-a")).toBeUndefined();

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
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/a",
      model: "m0",
      extraArgs: ["--old"],
    });

    const refused = await world.drive(
      world.declarations.start({ seat: "builder-a", workDir: "/b", model: "opus" }),
    );
    expect(storedBy(world, "builder-a")).toMatchObject({
      provider: "claude",
      workDir: "/b",
      model: "opus",
      extraArgs: ["--old"],
    });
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
