import { describe, expect, test } from "bun:test";
import { launchedAs, newestOf, seatNamed, storedBy } from "./_declarations-world.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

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
  test("a declare stores the caller's ordinary variables and drops its identity, tokens and seatd's settings", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({ seat: "a", provider: "claude", workDir: "/x", env: INSIDE_A_SEAT });
    expect(storedBy(world, "a")?.env).toEqual(ORDINARY);
  });

  test("a create-only declare stores what a declare stores", () => {
    const world = createMemoryFeatures();
    world.declarations.declare({
      seat: "a",
      provider: "claude",
      workDir: "/x",
      env: INSIDE_A_SEAT,
      ifAbsent: true,
    });
    expect(storedBy(world, "a")?.env).toEqual(ORDINARY);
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

/** A codex seat whose row a daemon from before the fix stored with its caller's authority, started from that row. */
async function startedFromDirtyRow(): Promise<MemoryFeatures> {
  const world = createMemoryFeatures();
  world.declarations.declare({ seat: "a", provider: "codex", workDir: "/x" });
  const stored = storedBy(world, "a");
  if (stored === undefined) {
    throw new Error("the declare stored no row");
  }
  world.declarationRows.putAsWritten({ ...stored, env: INSIDE_A_SEAT });
  const started = await world.drive(world.declarations.start({ seat: "a" }));
  if (!started.ok) {
    throw new Error(`the start was refused: ${JSON.stringify(started.error)}`);
  }
  return world;
}

describe("a row an earlier daemon stored with its caller's authority", () => {
  // A start by name alone writes no row. The daemon's own store cleans such a row when it opens its database
  // (daemon-storage.integration.test.ts), so a start never finds one; its seat runs clean even when it does.
  test("a start by name alone launches the seat as itself, with none of the authority", async () => {
    const world = await startedFromDirtyRow();
    const launched = launchedAs(newestOf(world, "a")).env;
    expect(launched).toMatchObject(ORDINARY);
    expect([launched.SEATD_SEAT_TOKEN, launched.TORAD_ATTACH_TOKEN]).not.toContain(CALLER_TOKEN);
  });

  test("recording the session the seat runs stores the row without the authority", async () => {
    const world = await startedFromDirtyRow();
    const running = newestOf(world, "a");
    world.declarations.recordRunningSession(seatNamed("a"), "rollout-1", {
      pid: running.pid,
      startedAtMs: world.clock.now(),
    });
    const stored = storedBy(world, "a");
    expect([stored?.harnessSessionId, stored?.env]).toEqual(["rollout-1", ORDINARY]);
  });
});
