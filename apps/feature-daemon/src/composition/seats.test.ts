import { describe, expect, test } from "bun:test";
import { createSeatWorld, exitsHeard, outputHeard, seatNamed, spawnRequest, until } from "./_seat-world.ts";
import { SCOPE_VARIABLE } from "./_seat-world-scopes.ts";
import { bytes, CANONICAL_COLS, CANONICAL_ROWS, episodeOf, LABELS, screenSize } from "./_seats-fixtures.ts";

/*
 * The seat service over the real access, events and screen services, wired as the daemon root wires
 * them (`_seat-world.ts`). A token's life is what access answers, an exit is what an attached observer
 * of events receives, a screen is what the screen service reads back, and an extension's reply fields
 * are what the episode extensions a test hands in answer. This file holds how a spawn starts, is
 * refused and fails before it is live.
 */

/** A name's byte limit is 64, and a two-byte letter is the most a UTF-16 unit takes. */
const NAME_LIMIT_LETTERS = 32;

/** Builds an environment from pairs, since its keys are uppercase variable names. */
/** The longest name a root on a Mac under /Users/tester leaves its inbox socket room for. */
const ROOT_LONGEST_NAME_BYTES = 59;

function envOf(...pairs: readonly (readonly [string, string])[]): Readonly<Record<string, string>> {
  return Object.fromEntries(pairs);
}

describe("spawning a seat", () => {
  test("starts the resolved provider at the canonical grid with the daemon's environment", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(
      spawnRequest("eli-1", { env: envOf(["FOO", "1"], ["LD_PRELOAD", "/x.so"]), extraArgs: ["-p"] }),
    );
    const { spec } = world.processOf(seat);
    expect<string>(spec.executable).toBe("/usr/bin/claude");
    expect(spec.args).toEqual(["-p"]);
    expect<string>(spec.cwd).toBe("/srv/seatd");
    expect(spec.size).toEqual({ cols: CANONICAL_COLS, rows: CANONICAL_ROWS });
    expect(spec.scope).toBeUndefined();
    expect(spec.env).toEqual(
      envOf(
        ["FOO", "1"],
        ["SEATD_SEAT", "eli-1"],
        ["TORAD_SEAT", "eli-1"],
        ["SEATD_SEAT_TOKEN", seat.token],
        ["TORAD_SEAT_TOKEN", seat.token],
        ["PATH", "/usr/local/bin:/usr/bin:/bin"],
      ),
    );
    expect(world.access.authenticate(seat.token)).toEqual({
      ok: true,
      value: { kind: "seat", seat: seat.seat },
    });
    expect(screenSize(world, seat.seat)).toEqual([CANONICAL_COLS, CANONICAL_ROWS]);
    expect(world.seats.isAlive(seat.seat)).toBe(true);
    expect(seat.extensionFields).toEqual([]);
    // No labels: the episode carries an empty map and no labels line is journaled.
    expect(world.episodes.get(episodeOf(seat))?.labels).toEqual({});
    expect(world.journalKinds()).toEqual([]);
  });

  test("a labeled episode is stamped with its labels, and with no extension its reply adds no field", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1", labels: LABELS }));
    expect(world.seats.liveEpisode(seat.seat)).toEqual({ episode: episodeOf(seat), label: "ep-1" });
    expect(seat.extensionFields).toEqual([]);
    expect(world.episodes.get(episodeOf(seat))?.labels).toEqual(LABELS);
    expect(world.episodes.listOpen()).toEqual([
      { id: episodeOf(seat), seat: seat.seat, label: "ep-1", startedAt: 1_000_000 },
    ]);
    expect(world.journalKinds()).toEqual(["episode_labels_stamped"]);
    expect(world.journal.lines().map((line) => [line.episode, line.body])).toEqual([
      [seat.episode, { labels: LABELS }],
    ]);
  });
});

describe("a spawn's admission", () => {
  test("a scoped seat runs inside its scope with what its containment sets, over the caller's", async () => {
    const world = createSeatWorld({ isCapping: true });
    const callerEnv = Object.fromEntries([[SCOPE_VARIABLE, "the caller's"]]);
    const seat = await world.spawned(spawnRequest("eli-1", { env: callerEnv }));
    const { spec } = world.processOf(seat);
    expect(spec.scope?.scope).toBe(world.scopes.running[0]);
    expect(spec.env[SCOPE_VARIABLE]).toBe(world.scopes.running[0]);
  });

  test("a live name, or the label of a live episode, is refused", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: seatNamed("eli-1") },
    });
    expect(await world.seats.spawn(spawnRequest("eli-2", { episodeLabel: "ep-1" }))).toEqual({
      ok: false,
      error: { kind: "labelTaken", label: "ep-1" },
    });
  });

  test("a name past 64 UTF-8 bytes is refused before anything is launched, and one of exactly 64 spawns", async () => {
    const world = createSeatWorld();
    // 32 two-byte letters: 32 UTF-16 units, 64 bytes. One more letter is past the bound.
    const atBound = "é".repeat(NAME_LIMIT_LETTERS);
    expect(await world.seats.spawn(spawnRequest(`${atBound}a`))).toEqual({
      ok: false,
      error: { kind: "nameRefused", refusal: { kind: "tooLong", bytes: 65 } },
    });
    expect(world.launcher.processes).toEqual([]);
    expect(world.seats.list()).toEqual([]);
    const spawned = await world.spawned(spawnRequest(atBound));
    expect(world.isTokenLive(spawned.token)).toBe(true);
    expect(world.launcher.processes[0]?.spec.env.SEATD_SEAT).toBe(atBound);
  });

  test("a name holding a lone surrogate is refused before anything is launched, and one holding a pair spawns as sent", async () => {
    const world = createSeatWorld();
    expect(await world.seats.spawn(spawnRequest("eli-\ud800"))).toEqual({
      ok: false,
      error: { kind: "nameRefused", refusal: { kind: "loneSurrogate", index: 4 } },
    });
    expect(world.launcher.processes).toEqual([]);
    expect(world.seats.list()).toEqual([]);
    const spawned = await world.spawned(spawnRequest("eli-🪑"));
    expect(world.isTokenLive(spawned.token)).toBe(true);
    expect(world.launcher.processes[0]?.spec.env.SEATD_SEAT).toBe("eli-🪑");
  });
});

describe("a refused or failed spawn", () => {
  test("a refused spawn tells events nothing, so the live seat keeps its episode's output", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    world.processOf(seat).emit(bytes("working"));
    await world.seats.spawn(spawnRequest("eli-1"));
    await world.seats.spawn(spawnRequest("eli-2", { episodeLabel: "ep-1" }));
    expect(outputHeard(world.replay(seat.seat))).toBe("working");
  });

  test("a launch failure revokes the token and frees the name", async () => {
    const world = createSeatWorld();
    world.launcher.failNextSpawn("no pty");
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "no pty" },
    });
    expect(world.seats.list()).toEqual([]);
    // The token the failed attempt handed the PTY is refused at once, before any successor exists.
    const failedToken = world.launcher.refused[0]?.env.TORAD_SEAT_TOKEN ?? "";
    expect(failedToken).not.toBe("");
    expect(world.isTokenLive(failedToken)).toBe(false);
    const again = await world.spawned(spawnRequest("eli-1"));
    expect(world.isTokenLive(again.token)).toBe(true);
  });

  test("a thrown scope preparation revokes the token and frees the name", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.failNextPrepare("systemd-run unavailable");
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "systemd-run unavailable" },
    });
    expect(world.seats.list()).toEqual([]);
    expect(world.launcher.processes).toEqual([]);
    await world.spawned(spawnRequest("eli-1"));
  });
});

describe("provider trust", () => {
  test("a missing executable is refused before a token is minted, and journaled once per requester", async () => {
    const world = createSeatWorld();
    const refused = await world.seats.spawn(spawnRequest("eli-1", { provider: "missing-program" }));
    await world.seats.spawn(spawnRequest("eli-1", { provider: "another-missing-program" }));
    await world.seats.spawn(
      spawnRequest("eli-1", { provider: "missing-program", requester: { kind: "host" } }),
    );
    expect(refused).toEqual({
      ok: false,
      error: { kind: "providerUntrusted", detail: "provider not-resolvable: missing-program" },
    });
    expect(world.launcher.processes).toEqual([]);
    expect(world.journalKinds()).toEqual(["spawn_rejected_provider", "spawn_rejected_provider"]);
    const trusted = await world.spawned(spawnRequest("eli-1"));
    expect(world.isTokenLive(trusted.token)).toBe(true);
  });

  test("an absolute shell path runs as a plain terminal", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("sh-1", { provider: "/bin/bash" }));
    expect(world.seats.isShellSeat(seatNamed("sh-1"))).toBe(false);
  });

  test("a seat's executable is the one trust resolved its provider to, and an unknown seat has none", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("eli-1"));
    await world.spawned(spawnRequest("sh-1", { provider: "/bin/bash" }));
    expect<string | undefined>(world.seats.executableOf(seatNamed("eli-1"))).toBe("/usr/bin/claude");
    expect<string | undefined>(world.seats.executableOf(seatNamed("sh-1"))).toBe("/bin/bash");
    expect(world.seats.executableOf(seatNamed("nobody"))).toBeUndefined();
  });
});

describe("an episode label", () => {
  test("is spawned again once its episode ended", async () => {
    const world = createSeatWorld();
    const first = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(first.seat);
    world.processOf(first).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);

    const second = await world.spawned(spawnRequest("eli-2", { episodeLabel: "ep-1" }));
    expect(world.seats.liveEpisode(second.seat)).toEqual({
      episode: episodeOf(second),
      label: "ep-1",
    });
    expect(second.episode).not.toBe(first.episode);
  });
});

describe("one seat's row", () => {
  test("is the row list holds for that seat, live or exited, and an unknown seat has none", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const ended = await world.spawned(spawnRequest("eli-2"));
    const watched = world.watch(ended.seat);
    world.processOf(ended).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    for (const row of world.seats.list()) {
      expect(world.seats.summary(row.seat)).toEqual(row);
    }
    expect(world.seats.list().map((row) => row.seat)).toContain(ended.seat);
    expect(world.seats.summary(seatNamed("nobody"))).toBeUndefined();
  });
});

describe("a spawn under a long root", () => {
  test("a name past the longest its root's inbox socket allows is refused before anything is launched, and one at it spawns", async () => {
    const world = createSeatWorld({ nameMaxBytes: ROOT_LONGEST_NAME_BYTES });
    expect(await world.seats.spawn(spawnRequest("x".repeat(ROOT_LONGEST_NAME_BYTES + 1)))).toEqual({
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
    expect(world.launcher.processes).toEqual([]);
    const spawned = await world.spawned(spawnRequest("x".repeat(ROOT_LONGEST_NAME_BYTES)));
    expect(world.isTokenLive(spawned.token)).toBe(true);
  });
});
