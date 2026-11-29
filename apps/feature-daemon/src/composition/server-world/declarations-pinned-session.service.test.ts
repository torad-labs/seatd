import { describe, expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  exitsOnItsOwn,
  kindOf,
  lastArgOf,
  NEW_PIN,
  seatNamed,
  storedBy,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

describe("a fresh start pins a claude seat to its own session", () => {
  test("start passes --session-id after the declared args and records the session once the seat is up", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--flag"],
    });

    const started = await world.drive(world.declarations.start({ seat: "builder-a" }));

    expect(started.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--flag", "--session-id", NEW_PIN]]);
    const pin = lastArgOf(world, "builder-a");
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe(pin);
    // The pin is the seat's session, not one of its declared arguments.
    expect(storedBy(world, "builder-a")?.extraArgs).toEqual(["--flag"]);
  });

  test("resume and restart then continue the pinned session by id instead of the folder's newest", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--flag"],
    });
    await world.drive(world.declarations.start({ seat: "builder-a" }));
    const pin = lastArgOf(world, "builder-a");
    await exitsOnItsOwn(world, "builder-a");

    const resumed = await world.drive(world.declarations.resume({ seat: "builder-a" }));
    const restarted = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(resumed.ok && restarted.ok).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([
      [...CHOICE, "--flag", "--resume", pin],
      [...CHOICE, "--flag", "--resume", pin],
    ]);
  });
});

describe("every fresh start is a new conversation, and declared args that choose one are kept", () => {
  test("every fresh start is a new conversation with a new pin", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/x" });
    await world.drive(world.declarations.start({ seat: "builder-a" }));
    const firstPin = lastArgOf(world, "builder-a");
    await exitsOnItsOwn(world, "builder-a");

    await world.drive(world.declarations.start({ seat: "builder-a" }));

    const secondPin = lastArgOf(world, "builder-a");
    expect(argsOf(world, "builder-a")[1]).toEqual([...CHOICE, "--session-id", NEW_PIN]);
    expect(secondPin).not.toBe(firstPin);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe(secondPin);
  });

  test("declared args that already choose the conversation are kept, nothing is pinned, and the seat names the session they run", async () => {
    const world = createMemoryFeatures();
    // `-c` continues the folder's newest conversation, so the session stored before is no longer known to be the seat's.
    world.declarations.declare({
      seat: "continues",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["-c"],
      harnessSessionId: "from-before",
    });
    world.declarations.declare({
      seat: "chosen",
      provider: "claude",
      workDir: "/x",
      extraArgs: ["--session-id", "11111111-1111-4111-8111-111111111111"],
      harnessSessionId: "11111111-1111-4111-8111-111111111111",
    });

    await world.drive(world.declarations.start({ seat: "continues" }));
    await world.drive(world.declarations.start({ seat: "chosen" }));

    expect(argsOf(world, "continues")).toEqual([[...CHOICE, "-c"]]);
    expect(argsOf(world, "chosen")).toEqual([
      [...CHOICE, "--session-id", "11111111-1111-4111-8111-111111111111"],
    ]);
    expect(storedBy(world, "continues")?.harnessSessionId).toBeUndefined();
    expect(storedBy(world, "chosen")?.harnessSessionId).toBe("11111111-1111-4111-8111-111111111111");
  });
});

describe("a codex session serves resume until a fresh start replaces it", () => {
  test("a declared codex session serves resume until a fresh start replaces it with none, and resume is then refused", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      harnessSessionId: "codex-1",
    });

    const resumed = await world.drive(world.declarations.resume({ seat: "builder-a" }));
    await exitsOnItsOwn(world, "builder-a");
    const started = await world.drive(world.declarations.start({ seat: "builder-a" }));
    await exitsOnItsOwn(world, "builder-a");
    const resumedAgain = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));

    expect(resumed.ok && started.ok).toBe(true);
    expect(argsOf(world, "builder-a")).toEqual([["resume", "codex-1"], []]);
    // The new process runs a conversation of its own, so codex-1 no longer names the seat's transcript.
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBeUndefined();
    expect(kindOf(resumedAgain)).toBe("resumeRefused");
  });

  test("recover starts a codex seat as a new conversation and forgets the session it ran before the crash", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      harnessSessionId: "before-the-crash",
    });

    const result = await world.drive(world.declarations.recover());

    expect(result.recovered.map((row) => row.seat)).toEqual([seatNamed("builder-a")]);
    expect(argsOf(world, "builder-a")).toEqual([[]]);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBeUndefined();
  });
});

describe("a failed spawn records no session, and recover pins each claude seat", () => {
  test("a spawn that fails records no session", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: "/x",
      harnessSessionId: "earlier",
    });
    world.launcher.failNextSpawn("no binary");

    const started = await world.drive(world.declarations.start({ seat: "builder-a" }));

    expect(started).toEqual(err({ kind: "launchFailed", reason: "no binary" }));
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe("earlier");
  });

  test("recover pins each claude seat it starts to a session of its own and records it", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/a",
      harnessSessionId: "before-the-crash",
    });
    world.declarations.declare({ seat: "b", provider: "claude", workDir: "/b" });

    await world.drive(world.declarations.recover());

    expect(argsOf(world, "a")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
    expect(argsOf(world, "b")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
    const pinOfA = lastArgOf(world, "a");
    const pinOfB = lastArgOf(world, "b");
    expect(pinOfA).not.toBe(pinOfB);
    expect(storedBy(world, "a")?.harnessSessionId).toBe(pinOfA);
    expect(storedBy(world, "b")?.harnessSessionId).toBe(pinOfB);
  });
});
