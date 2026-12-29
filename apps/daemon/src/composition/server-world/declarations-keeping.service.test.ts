import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  CODEX,
  launchedAs,
  newestOf,
  runningAdHoc,
  storedBy,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

describe("re-declaring a seat keeps what the call leaves out", () => {
  test("only supplied fields change until a provider switch clears provider-specific choices", async () => {
    const world = createMemoryFeatures();
    const declared = { seat: "a", provider: "claude", workDir: "/x", model: "opus" };
    world.declarations.declare({
      ...declared,
      effort: "max",
      extraArgs: ["--flag"],
    });
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/y" });
    expect(storedBy(world, "a")).toMatchObject({
      ...declared,
      workDir: "/y",
      effort: "max",
      extraArgs: ["--flag"],
    });
    world.declarations.declare({ ...declared, model: "sonnet" });
    expect(storedBy(world, "a")?.model).toBe("sonnet");
    const harnessSessionId = "11111111-1111-4111-8111-111111111111";
    world.declarations.declare({
      ...declared,
      extraArgs: ["--session-id", harnessSessionId],
      harnessSessionId,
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
    world.declarations.declare({ ...declared, harnessSessionId: "claude-1" });
    const replacement = {
      provider: "codex",
      model: "gpt",
      extraArgs: ["--search"],
      harnessSessionId: "codex-1",
    };
    world.declarations.declare({ seat: "a", workDir: "/x", ...replacement });
    expect(storedBy(world, "a")).toMatchObject(replacement);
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
  test("resume and a subsequent live restart both preserve the declared flags before -c", async () => {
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

    const first = newestOf(world, "builder-a");
    const restarted = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(restarted.ok).toBe(true);
    expect(first.hasExited).toBe(true);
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
