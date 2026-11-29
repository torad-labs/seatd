import { describe, expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  CODEX,
  launchedAs,
  newestOf,
  runningAdHoc,
  seatNamed,
  storedBy,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

describe("re-declaring a seat keeps what the call leaves out", () => {
  test("re-declaring without a model keeps the stored model, as it keeps effort and extra args", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/x",
      model: "opus",
      effort: "max",
      extraArgs: ["--flag"],
    });
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/y" });
    const stored = storedBy(world, "a");
    expect(stored?.workDir).toBe("/y");
    expect(stored?.model).toBe("opus");
    expect(stored?.effort).toBe("max");
    expect(stored?.extraArgs).toEqual(["--flag"]);
  });

  test("re-declaring with a model replaces the stored one", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/x", model: "opus" });
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/x", model: "sonnet" });
    expect(storedBy(world, "a")?.model).toBe("sonnet");
  });
});

describe("declaring the seat as another provider drops the old provider's fields", () => {
  test("declaring the seat as another provider drops the old provider's model, flags and session, so resume is refused", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/x",
      model: "opus",
      effort: "max",
      extraArgs: ["--session-id", "11111111-1111-4111-8111-111111111111"],
      harnessSessionId: "11111111-1111-4111-8111-111111111111",
    });

    world.declarations.declare({ seat: "a", provider: "codex", workDir: "/x" });
    const resumed = await answeredAtOnce(world.declarations.resume({ seat: "a" }));

    expect(storedBy(world, "a")).toMatchObject({
      provider: "codex",
      model: undefined,
      effort: "max",
      extraArgs: [],
      harnessSessionId: undefined,
    });
    // A claude conversation is never handed to codex's exec resume.
    expect(resumed).toEqual(err({ kind: "resumeRefused", reason: "picker-only resume is not automatable" }));
    expect(world.launcher.processes).toEqual([]);
  });
});

describe("a provider change keeps what the call gives for the new provider", () => {
  test("a provider change keeps what the call gives for the new provider", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/x",
      model: "opus",
      harnessSessionId: "claude-1",
    });
    world.declarations.declare({
      seat: "a",
      provider: "codex",
      workDir: "/x",
      model: "gpt",
      extraArgs: ["--search"],
      harnessSessionId: "codex-1",
    });
    expect(storedBy(world, "a")).toMatchObject({
      provider: "codex",
      model: "gpt",
      extraArgs: ["--search"],
      harnessSessionId: "codex-1",
    });
  });
});

describe("a start that switches the provider stores none of the old provider's fields", () => {
  test("a start that switches the provider stores none of the old provider's fields, even when refused, and spawns without them", async () => {
    // One slot, held by another seat, so the seat service refuses the first start at capacity.
    const world = createMemoryFeatures({ maxSeats: 1 });
    await runningAdHoc(world, "other");
    world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/x",
      model: "opus",
      extraArgs: ["--dangerously-skip-permissions"],
      harnessSessionId: "claude-1",
    });

    const refused = await world.drive(world.declarations.start({ seat: "a", provider: "codex" }));
    const storedOnRefusal = storedBy(world, "a");
    await world.seats.kill(seatNamed("other"));
    const started = await world.drive(world.declarations.start({ seat: "a" }));

    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    expect(storedOnRefusal).toMatchObject({
      provider: "codex",
      model: undefined,
      extraArgs: [],
      harnessSessionId: undefined,
    });
    expect(started.ok).toBe(true);
    const spec = launchedAs(newestOf(world, "a"));
    expect([spec.executable, spec.args, spec.env.TORAD_SEAT_MODEL]).toEqual([CODEX, [], undefined]);
  });
});

describe("the declared extra args go in front of the resume argv", () => {
  test("resume spawns with the declared extra args in front of the resume argv", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--dangerously-skip-permissions"],
    });
    const result = await world.drive(world.declarations.resume({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--dangerously-skip-permissions", "-c"]]);
  });

  test("restart spawns with the declared extra args in front of the resume argv", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--dangerously-skip-permissions"],
    });
    await runningAdHoc(world, "builder-a");
    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([
      [...CHOICE, "--dangerously-skip-permissions", "-c"],
    ]);
  });

  test("restart of a codex seat keeps its declared extra args before its interactive resume", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      extraArgs: ["--model", "gpt"],
      harnessSessionId: "s1",
    });
    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([["--model", "gpt", "resume", "s1"]]);
  });
});
