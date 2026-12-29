import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { err } from "#kernel/result.ts";
import { argsOf, CHOICE, exitsOnItsOwn, lastArgOf, NEW_PIN, storedBy } from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

describe("a fresh start pins a claude seat to its own session", () => {
  test("start appends a fresh pin after declared flags; only resume and restart reuse that pin", async () => {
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

    await exitsOnItsOwn(world, "builder-a");

    const resumed = await world.drive(world.declarations.resume({ seat: "builder-a" }));
    const restarted = await world.drive(world.declarations.restart({ seat: "builder-a" }));

    expect(resumed.ok && restarted.ok).toBe(true);
    expect(argsOf(world, "builder-a").slice(1)).toEqual([
      [...CHOICE, "--flag", "--resume", pin],
      [...CHOICE, "--flag", "--resume", pin],
    ]);

    await exitsOnItsOwn(world, "builder-a");
    await world.drive(world.declarations.start({ seat: "builder-a" }));
    const secondPin = lastArgOf(world, "builder-a");
    expect(argsOf(world, "builder-a").at(-1)).toEqual([...CHOICE, "--flag", "--session-id", NEW_PIN]);
    expect(secondPin).not.toBe(pin);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBe(secondPin);
  });
});

describe("a session already named by the caller", () => {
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

  test("recover pins each claude seat independently and discards stale codex sessions", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/a",
      harnessSessionId: "before-the-crash",
    });
    world.declarations.declare({ seat: "b", provider: "claude", workDir: "/b" });

    world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/x",
      harnessSessionId: "before-the-crash",
    });

    const result = await world.drive(world.declarations.recover());
    expect(result.recovered.map((row) => row.seat)).toEqual([
      seatNamed("a"),
      seatNamed("b"),
      seatNamed("builder-a"),
    ]);
    expect(argsOf(world, "builder-a")).toEqual([[]]);
    expect(storedBy(world, "builder-a")?.harnessSessionId).toBeUndefined();

    expect(argsOf(world, "a")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
    expect(argsOf(world, "b")).toEqual([[...CHOICE, "--session-id", NEW_PIN]]);
    const pinOfA = lastArgOf(world, "a");
    const pinOfB = lastArgOf(world, "b");
    expect(pinOfA).not.toBe(pinOfB);
    expect(storedBy(world, "a")?.harnessSessionId).toBe(pinOfA);
    expect(storedBy(world, "b")?.harnessSessionId).toBe(pinOfB);
  });
});
