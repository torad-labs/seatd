import { describe, expect, test } from "bun:test";
import {
  isAlive,
  launchedAs,
  launchesOf,
  newestOf,
  nextPid,
  runningAdHoc,
  seatNamed,
  typedInto,
  WAKE_TEXT,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

const SHELL = "/bin/bash";

describe("a start wakes the seat it starts", () => {
  test("start wakes the seat, and the answer says the wake reached it", async () => {
    const world = createMemoryFeatures();
    const result = await world.drive(
      world.declarations.start({ seat: "builder-a", provider: "claude", workDir: "/x" }),
    );
    expect(result.ok && result.value.isWakeSent).toBe(true);
    expect(typedInto(world, "builder-a")).toBe(WAKE_TEXT);
  });

  test("a wake that finds the seat already gone is not reported as sent, and the start still answers ok", async () => {
    const world = createMemoryFeatures();
    world.launcher.exitNextSpawn();
    const result = await world.drive(
      world.declarations.start({ seat: "builder-a", provider: "claude", workDir: "/x" }),
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.isWakeSent).toBe(false);
    expect(typedInto(world, "builder-a")).toBe("");
  });

  test("a wake write that throws degrades to not sent, is logged with the seat and its cause, and the seat stays started", async () => {
    const world = createMemoryFeatures();
    world.launcher.breakWrites(nextPid(world));
    const result = await world.drive(
      world.declarations.start({ seat: "builder-a", provider: "claude", workDir: "/x" }),
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.isWakeSent).toBe(false);
    const warnings = world.logger
      .lines()
      .filter(
        (line) =>
          line.level === "warn" && line.message === "the wake turn could not be written to a started seat",
      );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields?.seat).toBe(seatNamed("builder-a"));
    const cause = warnings[0]?.fields?.error;
    expect(cause).toBeInstanceOf(Error);
    expect(cause instanceof Error && cause.message).toBe("memory: the terminal refused the write");
    expect(isAlive(world, "builder-a")).toBe(true);
  });
});

describe("a shell seat is never typed into, and resume and restart wake the others", () => {
  test("a shell seat is never typed into", async () => {
    const world = createMemoryFeatures();
    const started = await world.drive(
      world.declarations.start({ seat: "prompt", provider: "shell", workDir: "/x" }),
    );
    expect(started.ok && started.value.isWakeSent).toBe(false);
    expect(launchedAs(newestOf(world, "prompt")).executable).toBe(SHELL);
    expect(typedInto(world, "prompt")).toBe("");
  });

  test("resume wakes the seat", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    const result = await world.drive(world.declarations.resume({ seat: "builder-a", sessionId: "explicit" }));
    expect(result.ok && result.value.isWakeSent).toBe(true);
    expect(typedInto(world, "builder-a")).toBe(WAKE_TEXT);
  });

  test("restart wakes the restarted seat", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    await runningAdHoc(world, "builder-a");
    const result = await world.drive(world.declarations.restart({ seat: "builder-a" }));
    expect(result.ok && result.value.isWakeSent).toBe(true);
    expect(launchesOf(world, "builder-a")).toHaveLength(2);
    expect(typedInto(world, "builder-a")).toBe(WAKE_TEXT);
  });
});

describe("recover wakes every seat it starts, as start does", () => {
  test("each recovered seat says whether its wake reached it, and a shell seat is never typed into", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "agent", provider: "claude", workDir: "/x" });
    world.declarations.declare({ seat: "prompt", provider: "shell", workDir: "/x" });

    const result = await world.drive(world.declarations.recover());

    expect(result.recovered).toEqual([
      { seat: seatNamed("agent"), pid: newestOf(world, "agent").pid, isWakeSent: true },
      { seat: seatNamed("prompt"), pid: newestOf(world, "prompt").pid, isWakeSent: false },
    ]);
    expect(typedInto(world, "agent")).toBe(WAKE_TEXT);
    expect(typedInto(world, "prompt")).toBe("");
  });

  test("a wake that cannot be written leaves the seat recovered, with its wake not sent", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "agent", provider: "claude", workDir: "/x" });
    world.launcher.breakWrites(nextPid(world));

    const result = await world.drive(world.declarations.recover());

    expect(result.recovered).toEqual([
      { seat: seatNamed("agent"), pid: newestOf(world, "agent").pid, isWakeSent: false },
    ]);
    expect(result.failed).toEqual([]);
    expect(isAlive(world, "agent")).toBe(true);
  });
});
