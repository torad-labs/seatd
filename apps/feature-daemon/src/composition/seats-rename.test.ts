import { describe, expect, test } from "bun:test";
import type { RespawnChange } from "#features/seats/seat.service.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";

/*
 * A seat renamed while its process runs (33-session-names.md section 5), over the real seat service wired as the
 * daemon root wires it (`_seat-world.ts`): the new name lists it and reaches it, the name its process was launched
 * under still reaches it, and once the process ends its next episode runs under the new name.
 */

const LAUNCHED = seatNamed("eli-1");
const RENAMED = seatNamed("seatd-dev-composer");
const OTHER = seatNamed("eli-2");

const NO_CHANGE: RespawnChange = {
  argv: undefined,
  workDir: undefined,
  env: undefined,
  unsetEnv: undefined,
  shouldRemainOnExit: undefined,
  outputLog: undefined,
  requester: spawnRequest("eli-1").requester,
};

/** The bytes past the 64 a new seat's name may take. */
const TOO_LONG_NAME_BYTES = 65;
/** The longest name a root on a Mac under /Users/tester leaves its inbox socket room for. */
const ROOT_LONGEST_NAME_BYTES = 59;

/** `eli-1` spawned and called `seatd-dev-composer`, or the test fails with the refusal. */
async function renamedSeat(world: SeatWorld): Promise<Awaited<ReturnType<SeatWorld["spawned"]>>> {
  const spawned = await world.spawned(spawnRequest("eli-1"));
  const renamed = world.seats.rename(LAUNCHED, RENAMED);
  if (!renamed.ok) {
    throw new Error(`rename refused: ${JSON.stringify(renamed.error)}`);
  }
  return spawned;
}

describe("a running seat renamed", () => {
  test("owns both names against spawn and rename while its process keeps its launch identity", async () => {
    const world = createSeatWorld();
    const spawned = await world.spawned(spawnRequest("eli-1"));
    expect(world.seats.rename(LAUNCHED, RENAMED)).toEqual({
      ok: true,
      value: { seat: LAUNCHED, from: LAUNCHED, to: RENAMED },
    });
    expect(world.seats.list().map((row) => [row.seat, row.name])).toEqual([[LAUNCHED, RENAMED]]);
    expect(world.seats.seatOf(RENAMED)).toBe(LAUNCHED);
    expect(world.seats.seatOf(LAUNCHED)).toBe(LAUNCHED);
    expect(world.seats.nameOf(LAUNCHED)).toBe(RENAMED);
    expect(world.seats.namesOf(LAUNCHED)).toEqual([LAUNCHED, RENAMED]);
    expect(world.processOf(spawned).spec.env.SEATD_SEAT).toBe(LAUNCHED);
    expect(world.isTokenLive(spawned.token)).toBe(true);
    expect(world.journalKinds()).toContain("seat_renamed");

    expect(world.seats.isNameHeld(RENAMED)).toBe(true);
    expect(await world.seats.spawn(spawnRequest(RENAMED))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: RENAMED },
    });
    expect(await world.seats.spawn(spawnRequest(LAUNCHED))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: LAUNCHED },
    });

    // Both names are just as exclusive for a rename as for a spawn.
    await world.spawned(spawnRequest("eli-2"));
    expect(world.seats.rename(OTHER, RENAMED)).toEqual({
      ok: false,
      error: { kind: "nameTaken", name: RENAMED },
    });
    expect(world.seats.rename(OTHER, LAUNCHED)).toEqual({
      ok: false,
      error: { kind: "nameTaken", name: LAUNCHED },
    });
    expect(world.seats.rename(OTHER, seatNamed("x".repeat(TOO_LONG_NAME_BYTES)))).toMatchObject({
      ok: false,
      error: { kind: "nameRefused" },
    });
    await world.seats.kill(OTHER);
    expect(world.seats.rename(OTHER, seatNamed("eli-3"))).toEqual({
      ok: false,
      error: { kind: "seatGone", seat: OTHER },
    });
  });
});

describe("the inbox socket under a long root", () => {
  test("spawn and rename enforce the same last byte for the launch name and its alias", async () => {
    const world = createSeatWorld({ nameMaxBytes: ROOT_LONGEST_NAME_BYTES });
    const tooLong = "x".repeat(ROOT_LONGEST_NAME_BYTES + 1);
    const refused = {
      ok: false,
      error: {
        kind: "nameRefused",
        refusal: {
          kind: "pastInboxSocket",
          bytes: ROOT_LONGEST_NAME_BYTES + 1,
          longest: ROOT_LONGEST_NAME_BYTES,
        },
      },
    } as const;
    expect(await world.seats.spawn(spawnRequest(tooLong))).toEqual(refused);
    expect(world.launcher.processes).toEqual([]);
    const spawned = await world.spawned(spawnRequest("x".repeat(ROOT_LONGEST_NAME_BYTES)));
    expect(world.isTokenLive(spawned.token)).toBe(true);
    expect(world.seats.rename(spawned.seat, seatNamed(tooLong))).toEqual(refused);
    const alias = seatNamed("y".repeat(ROOT_LONGEST_NAME_BYTES));
    expect(world.seats.rename(spawned.seat, alias).ok).toBe(true);
    expect(world.seats.seatOf(alias)).toBe(spawned.seat);
  });
});

describe("a running seat's rename, kept and undone", () => {
  test("renamed again moves the alias, and renamed back to its launched name ends it", async () => {
    const world = createSeatWorld();
    await renamedSeat(world);
    const again = seatNamed("seatd-dev-composer-fix");
    expect(world.seats.rename(RENAMED, again)).toEqual({
      ok: true,
      value: { seat: LAUNCHED, from: RENAMED, to: again },
    });
    expect(world.seats.seatOf(RENAMED)).toBe(RENAMED);
    expect(world.seats.seatOf(again)).toBe(LAUNCHED);
    expect(world.seatNames.list()).toMatchObject([{ seat: LAUNCHED, name: again }]);
    expect(world.seats.rename(again, LAUNCHED).ok).toBe(true);
    expect(world.seats.nameOf(LAUNCHED)).toBe(LAUNCHED);
    expect(world.seats.isNameHeld(again)).toBe(false);
    expect(world.seatNames.list()).toEqual([]);
  });
});

describe("a renamed seat whose process ended", () => {
  test("folds once: its declaration follows the new name, and the stored rename goes", async () => {
    const world = createSeatWorld();
    const spawned = await renamedSeat(world);
    const watched = world.watch(LAUNCHED);
    world.processOf(spawned).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    expect(world.folds).toMatchObject([{ seat: LAUNCHED, name: RENAMED }]);
    expect(world.seatNames.list()).toEqual([]);
    // Its kept record still lists and reads by the new name until a spawn takes the name.
    expect(world.seats.list().map((row) => [row.seat, row.name, row.hasExited])).toEqual([
      [LAUNCHED, RENAMED, true],
    ]);
    expect(world.seats.seatOf(RENAMED)).toBe(LAUNCHED);

    const next = await world.spawned(spawnRequest(RENAMED));
    expect(world.processOf(next).spec.env.SEATD_SEAT).toBe(RENAMED);
    expect(world.seats.list().map((row) => [row.seat, row.name])).toEqual([[RENAMED, RENAMED]]);
    expect(world.seats.isNameHeld(LAUNCHED)).toBe(false);
    expect(world.folds).toMatchObject([{ seat: LAUNCHED, name: RENAMED }]);
  });
});

describe("a renamed seat started again", () => {
  test("a respawn starts it again under the name it is called by", async () => {
    const world = createSeatWorld();
    const spawned = await renamedSeat(world);
    const respawned = await world.seats.respawn(RENAMED, NO_CHANGE);
    if (!respawned.ok) {
      throw new Error(`respawn refused: ${JSON.stringify(respawned.error)}`);
    }
    expect(respawned.value.seat).toBe(RENAMED);
    expect(world.processOf(respawned.value).spec.env.SEATD_SEAT).toBe(RENAMED);
    expect(world.processOf(spawned).signals).toContain("SIGKILL");
    expect(world.seats.list().map((row) => row.seat)).toEqual([RENAMED]);
    expect(world.folds).toMatchObject([{ seat: LAUNCHED, name: RENAMED }]);
  });

  test("a rename an earlier daemon stored for a seat no holder kept folds when this one starts", async () => {
    const earlier = createSeatWorld();
    const spawned = await renamedSeat(earlier);
    const stored = earlier.seatNames.list();
    expect(stored).toHaveLength(1);
    expect(stored).toMatchObject([{ seat: LAUNCHED, name: RENAMED, episode: spawned.episode }]);
    const world = createSeatWorld({ seatNames: earlier.seatNames });
    await world.seats.takeOver();
    expect(world.folds).toMatchObject([{ seat: LAUNCHED, name: RENAMED }]);
    expect(world.seatNames.list()).toEqual([]);
    expect(world.seats.seatOf(RENAMED)).toBe(RENAMED);
    expect(spawned.seat).toBe(LAUNCHED);
  });
});
