import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { launchedAs, newestOf, storedBy } from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

/** A token is 32 random bytes as hex. */
const TOKEN_HEX_LENGTH = 64;
const CALLER_TOKEN = "c".repeat(TOKEN_HEX_LENGTH);

/** The variables of a caller's own that a declaration keeps, and launches its seat with. */
const ORDINARY: Readonly<Record<string, string>> = Object.fromEntries([
  ["FOO", "bar"],
  ["HOME", "/home/u"],
]);

/**
 * What `seatd declare` or `seatd start` run inside a seat sends with no `--env`: every variable it has, among them the
 * seat's own identity and token, seatd's settings and root under their names and the former ones, an attach token,
 * and the harness session's own messaging token.
 */
const INSIDE_A_SEAT: Readonly<Record<string, string>> = Object.fromEntries([
  ...Object.entries(ORDINARY),
  ["SEATD_SEAT", "caller"],
  ["TORAD_SEAT", "caller"],
  ["SEATD_SEAT_TOKEN", CALLER_TOKEN],
  ["TORAD_SEAT_TOKEN", CALLER_TOKEN],
  ["SEATD_SEAT_MODEL", "caller-model"],
  ["TORAD_SEAT_MODEL", "caller-model"],
  ["SEATD_ATTACH_TOKEN", CALLER_TOKEN],
  ["TORAD_ATTACH_TOKEN", CALLER_TOKEN],
  ["SEATD_ROOT", "/private/root"],
  ["TORAD_FLEET_ROOT", "/private/root"],
  ["TORAD_SEATD_HARNESS_PROFILES", "[]"],
  ["TORAD_SEAT_MEMORY_MAX", "80%"],
  ["CLAUDE_CODE_MESSAGING_TOKEN", CALLER_TOKEN],
]);

describe("a stored declaration keeps none of its caller's authority", () => {
  test("ordinary and create-only declarations strip the same caller identity, tokens and settings", () => {
    const world = createMemoryFeatures();
    const fields = { provider: "claude", workDir: "/x", env: INSIDE_A_SEAT };
    expect(world.declarations.declare({ ...fields, seat: "a" }).ok).toBe(true);
    expect(world.declarations.declare({ ...fields, seat: "b", ifAbsent: true }).ok).toBe(true);
    expect(storedBy(world, "a")?.env).toEqual(ORDINARY);
    expect(storedBy(world, "b")?.env).toEqual(ORDINARY);
  });

  test("a start that creates the declaration stores what a declare stores, and its seat runs as itself", async () => {
    const world = createMemoryFeatures();
    const started = await world.drive(
      world.declarations.start({ seat: "a", provider: "claude", workDir: "/x", env: INSIDE_A_SEAT }),
    );
    expect(started.ok).toBe(true);
    expect(storedBy(world, "a")?.env).toEqual(ORDINARY);
    const launched = launchedAs(newestOf(world, "a")).env;
    expect(launched).toMatchObject(ORDINARY);
    expect([launched.SEATD_SEAT, launched.TORAD_SEAT]).toEqual(["a", "a"]);
    expect(launched.SEATD_SEAT_TOKEN).not.toBe(CALLER_TOKEN);
  });

  test("a row an earlier daemon stored with a caller's authority keeps only its ordinary variables once declared again", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/x" });
    const stored = storedBy(world, "a");
    if (stored === undefined) {
      throw new Error("the declare stored no row");
    }
    world.declarationRows.putAsWritten({ ...stored, env: INSIDE_A_SEAT });
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/y" });
    expect(storedBy(world, "a")?.env).toEqual(ORDINARY);
  });
});

describe("a row an earlier daemon stored with its caller's authority", () => {
  // A start by name alone writes no row. The daemon's own store cleans such a row when it opens its database
  // (daemon-storage.integration.test.ts), so a start never finds one; its seat runs clean even when it does.
  test("start by name launches cleanly and recording its session sanitizes the legacy row", async () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "codex", workDir: "/x" });
    const dirty = storedBy(world, "a");
    if (dirty === undefined) {
      throw new Error("the declare stored no row");
    }
    world.declarationRows.putAsWritten({ ...dirty, env: INSIDE_A_SEAT });
    const started = await world.drive(world.declarations.start({ seat: "a" }));
    if (!started.ok) {
      throw new Error(`the start was refused: ${JSON.stringify(started.error)}`);
    }
    const launched = launchedAs(newestOf(world, "a")).env;
    expect(launched).toMatchObject(ORDINARY);
    expect([launched.SEATD_SEAT_TOKEN, launched.TORAD_ATTACH_TOKEN]).not.toContain(CALLER_TOKEN);

    const running = newestOf(world, "a");
    world.declarations.recordRunningSession(seatNamed("a"), "rollout-1", {
      pid: running.pid,
      startedAtMs: world.clock.now(),
    });
    const stored = storedBy(world, "a");
    expect([stored?.harnessSessionId, stored?.env]).toEqual(["rollout-1", ORDINARY]);
  });
});
