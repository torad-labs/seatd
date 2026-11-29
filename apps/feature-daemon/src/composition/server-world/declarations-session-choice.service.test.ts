import { describe, expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  exitsOnItsOwn,
  isAlive,
  launchesOf,
  runningAdHoc,
  storedBy,
  wasKilled,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

const Pinned = "11111111-1111-4111-8111-111111111111";
const declaredChoices: readonly (readonly string[])[] = [
  ["--session-id", "00000000-0000-4000-8000-0000000000aa"],
  ["--session-id=00000000-0000-4000-8000-0000000000aa"],
  ["--resume", "other"],
  ["--resume=other"],
  ["-r", "other"],
  ["-rother"],
  ["-r"],
  ["--continue"],
  ["-c"],
  ["--resume", "other", "--fork-session"],
  ["--session-id", "00000000-0000-4000-8000-0000000000aa", "-c", "--fork-session"],
];

describe("a declared --resume or -c is restarted by the one id", () => {
  test("a seat declared with -c is restarted by the session it was recorded to run", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["-c"],
      harnessSessionId: "recorded",
    });
    await runningAdHoc(world, "builder-a");

    const restarted = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(restarted.ok).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([[...CHOICE, "--resume", "recorded"]]);
    expect(storedBy(world, "builder-a")?.extraArgs).toEqual(["-c"]);
  });

  test("a seat declared with its own --resume is restarted by the one id, whether the call or the record names it", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--resume", "declared", "--verbose"],
      harnessSessionId: "declared",
    });

    await world.drive(world.declarations.restart({ seat: "builder-a" }));
    await exitsOnItsOwn(world, "builder-a");
    const resumed = await world.drive(world.declarations.resume({ seat: "builder-a", sessionId: "given" }));

    expect(resumed.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([
      [...CHOICE, "--verbose", "--resume", "declared"],
      [...CHOICE, "--verbose", "--resume", "given"],
    ]);
  });
});

describe("a declared --session-id is started as declared, and a seat with no session gets one -c", () => {
  test("a seat declared with its own --session-id is started as declared, and restart resumes it by --resume alone", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--verbose", "--session-id", Pinned, "--model", "opus"],
    });
    await world.drive(world.declarations.start({ seat: "builder-a" }));

    const restarted = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(restarted.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([
      [...CHOICE, "--verbose", "--session-id", Pinned, "--model", "opus"],
      [...CHOICE, "--verbose", "--model", "opus", "--resume", Pinned],
    ]);
    expect(isAlive(world, "builder-a")).toBe(true);
    // What was declared stays declared.
    expect(storedBy(world, "builder-a")?.extraArgs).toEqual([
      "--verbose",
      "--session-id",
      Pinned,
      "--model",
      "opus",
    ]);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe(Pinned);
  });

  test("a claude seat with no session to resume gets one -c, however many session flags it was declared with", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["-c", "--continue", "--verbose"],
    });

    await world.drive(world.declarations.resume({ seat: "builder-a" }));

    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--verbose", "-c"]]);
  });
});

describe("a declared session choice is resumed and restarted with the one --resume", () => {
  for (const choice of declaredChoices) {
    test(`a seat declared with ${choice.join(" ")} is resumed and restarted with the one --resume, and its other flags kept`, async () => {
      const world = createMemoryFeatures();
      world.declarations.declare({
        seat: "builder-a",
        provider: "claude",
        workDir: "/x",
        extraArgs: ["--verbose", ...choice, "--model", "opus"],
        harnessSessionId: "recorded",
      });

      // The resume leaves the seat running, so the restart that follows kills it first.
      const resumed = await world.drive(world.declarations.resume({ seat: "builder-a" }));
      const restarted = await world.drive(world.declarations.restart({ seat: "builder-a" }));

      expect(resumed.ok && restarted.ok).toBe(true);
      expect(launchesOf(world, "builder-a").map(wasKilled)).toEqual([true, false]);
      expect(argsOf(world, "builder-a")).toEqual([
        [...CHOICE, "--verbose", "--model", "opus", "--resume", "recorded"],
        [...CHOICE, "--verbose", "--model", "opus", "--resume", "recorded"],
      ]);
    });
  }

  test("a codex seat keeps its own -c and --resume arguments, which are not claude's session flags", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      extraArgs: ["-c", "model=gpt", "--resume", "--session-id", "x"],
      harnessSessionId: "s1",
    });
    await runningAdHoc(world, "builder-a");

    const restarted = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(restarted.ok).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([
      ["-c", "model=gpt", "--resume", "--session-id", "x", "resume", "s1"],
    ]);
  });
});

describe("a claude seat declared with its own session id is resumed by that id", () => {
  test("a claude seat declared with its own session id and never started resumes that id, not -c", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--session-id", Pinned, "--verbose"],
    });
    world.declarations.declare({
      seat: "builder-b",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--resume=other", "--verbose"],
    });

    await world.drive(world.declarations.resume({ seat: "builder-a" }));
    await world.drive(world.declarations.resume({ seat: "builder-b" }));

    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--verbose", "--resume", Pinned]]);
    expect(argsOf(world, "builder-b")).toEqual([[...CHOICE, "--verbose", "--resume", "other"]]);
  });

  test("a declared session flag with an empty value is refused at resume rather than continuing the folder's newest", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--session-id="],
    });

    const refused = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
    const given = await world.drive(world.declarations.resume({ seat: "builder-a", sessionId: "named" }));

    expect(refused).toEqual(
      err({ kind: "malformed", reason: "the declared session flag names an empty session id" }),
    );
    // An id given on the call still wins, so the seat can be resumed.
    expect(given.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--resume", "named"]]);
  });
});

describe("a claude seat declared with -r and a restart refused before the kill", () => {
  test("a claude seat declared with -r and its id attached starts on that id unpinned, and resumes it, not -c", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "fresh",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["-rchosen", "--verbose"],
    });
    world.declarations.declare({
      seat: "never-started",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["-rchosen"],
    });

    const started = await world.drive(world.declarations.start({ seat: "fresh" }));
    const resumed = await world.drive(world.declarations.resume({ seat: "never-started" }));

    expect(started.ok && resumed.ok).toBe(true);
    expect(argsOf(world, "fresh")).toEqual([[...CHOICE, "-rchosen", "--verbose"]]);
    expect(argsOf(world, "never-started")).toEqual([[...CHOICE, "--resume", "chosen"]]);
    expect(storedBy(world, "fresh")?.harnessSessionId).toBe("chosen");
    expect(storedBy(world, "never-started")?.harnessSessionId).toBe("chosen");
  });

  test("a restart refused before the kill leaves the declared session flags and the live seat as they were", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--session-id", Pinned],
    });
    const running = await runningAdHoc(world, "builder-a");

    const restarted = await answeredAtOnce(
      world.declarations.restart({ seat: "builder-a", sessionId: "-x" }),
    );

    expect(restarted.ok).toBe(false);
    expect(running.signals).toEqual([]);
    expect(isAlive(world, "builder-a")).toBe(true);
    expect(storedBy(world, "builder-a")?.extraArgs).toEqual(["--session-id", Pinned]);
  });
});
