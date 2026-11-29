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
  test("is listed by its new name and reached by both, its process keeping the name it was launched under", async () => {
    const world = createSeatWorld();
    const spawned = await renamedSeat(world);
    expect(world.seats.list().map((row) => [row.seat, row.name])).toEqual([[LAUNCHED, RENAMED]]);
    expect(world.seats.seatOf(RENAMED)).toBe(LAUNCHED);
    expect(world.seats.seatOf(LAUNCHED)).toBe(LAUNCHED);
    expect(world.seats.nameOf(LAUNCHED)).toBe(RENAMED);
    expect(world.seats.namesOf(LAUNCHED)).toEqual([LAUNCHED, RENAMED]);
    expect(world.processOf(spawned).spec.env.SEATD_SEAT).toBe(LAUNCHED);
    expect(world.isTokenLive(spawned.token)).toBe(true);
    expect(world.journalKinds()).toContain("seat_renamed");
  });

  test("answers the rename with the name it was launched under and the one it had", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("eli-1"));
    expect(world.seats.rename(LAUNCHED, RENAMED)).toEqual({
      ok: true,
      value: { seat: LAUNCHED, from: LAUNCHED, to: RENAMED },
    });
  });
});

describe("a running seat's two names", () => {
  test("holds both names: no spawn takes either while it runs", async () => {
    const world = createSeatWorld();
    await renamedSeat(world);
    expect(world.seats.isNameHeld(RENAMED)).toBe(true);
    expect(await world.seats.spawn(spawnRequest(RENAMED))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: RENAMED },
    });
    expect((await world.seats.spawn(spawnRequest(LAUNCHED))).ok).toBe(false);
  });

  test("is refused a name another seat holds or answers to, one no seat may have, and while it is not running", async () => {
    const world = createSeatWorld();
    await renamedSeat(world);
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

describe("a running seat renamed past its root's inbox socket", () => {
  test("is refused a name past the longest its root allows, since the alias would get an inbox socket too", async () => {
    const world = createSeatWorld({ nameMaxBytes: ROOT_LONGEST_NAME_BYTES });
    await world.spawned(spawnRequest("eli-1"));
    expect(world.seats.rename(LAUNCHED, seatNamed("x".repeat(ROOT_LONGEST_NAME_BYTES + 1)))).toEqual({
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
    expect(world.seats.rename(LAUNCHED, seatNamed("x".repeat(ROOT_LONGEST_NAME_BYTES))).ok).toBe(true);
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

  test("is stored for the daemon that takes it over, for the episode that was running", async () => {
    const world = createSeatWorld();
    const spawned = await renamedSeat(world);
    expect(world.seatNames.list()).toMatchObject([{ seat: LAUNCHED, name: RENAMED }]);
    expect(world.seatNames.list()[0]?.episode).toBe(spawned.episode);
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
  });

  test("starts its next episode under the new name, which reaps the ended record and frees the old one", async () => {
    const world = createSeatWorld();
    const spawned = await renamedSeat(world);
    const watched = world.watch(LAUNCHED);
    world.processOf(spawned).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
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
    const world = createSeatWorld({ seatNames: earlier.seatNames });
    await world.seats.takeOver();
    expect(world.folds).toMatchObject([{ seat: LAUNCHED, name: RENAMED }]);
    expect(world.seatNames.list()).toEqual([]);
    expect(world.seats.seatOf(RENAMED)).toBe(RENAMED);
    expect(spawned.seat).toBe(LAUNCHED);
  });
});
