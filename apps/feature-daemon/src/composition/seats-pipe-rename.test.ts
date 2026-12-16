import { describe, expect, test } from "bun:test";
import { createDeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import {
  CALLER_PID,
  HOLDING,
  nextWorldOver,
  RESTART,
  registerAgain,
  registeredWith,
  restartedOver,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";
import { createSeatRenames } from "./seat-renames.ts";

/*
 * A running pipe seat called by a new name (33-session-names.md section 5, 32-pipe-seats.md section 4), over the real
 * seat service wired as the daemon root wires it: its caller keeps the process and the name it was launched under,
 * and the seat keeps its new name while that caller registers the same process again, whether this daemon still
 * holds it or a restart took it.
 */

const RENAMED = seatNamed("desk-reviews");
const LATER_PID = 7300;
const NOW_MS = 2000;

/** `desk-1` started by its caller and called `desk-reviews`, or the test fails with the refusal. */
async function renamedPipe(world: SeatWorld): Promise<Awaited<ReturnType<typeof started>>> {
  const seat = await started(world);
  const renamed = world.seats.rename(SEAT, RENAMED);
  if (!renamed.ok) {
    throw new Error(`rename refused: ${JSON.stringify(renamed.error)}`);
  }
  return seat;
}

function rows(world: SeatWorld): readonly (readonly [string, string])[] {
  return world.seats.list().map((row) => [row.seat, row.name] as const);
}

describe("a running pipe seat renamed", () => {
  test("is listed by its new name and reached by both, its process keeping the name it was launched under", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await renamedPipe(world);
    expect(rows(world)).toEqual([[SEAT, RENAMED]]);
    expect(world.seats.seatOf(RENAMED)).toBe(SEAT);
    expect(world.seats.seatOf(SEAT)).toBe(SEAT);
    expect(seat.plan.env.SEATD_SEAT).toBe(SEAT);
    expect(world.seatNames.list()).toMatchObject([{ seat: SEAT, name: RENAMED, isPipe: true }]);
    expect(world.seatNames.list()[0]?.episode).toBe(seat.spawned.episode);
  });

  test("is refused a name another seat holds, and the refusal changes nothing", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    await world.spawned(spawnRequest("eli-2"));
    expect(world.seats.rename(SEAT, seatNamed("eli-2"))).toEqual({
      ok: false,
      error: { kind: "nameTaken", name: seatNamed("eli-2") },
    });
    expect(rows(world)).toContainEqual([SEAT, SEAT]);
    expect(world.seatNames.list()).toEqual([]);
  });
});

describe("a renamed pipe seat across a restart of the daemon", () => {
  test("is called by its new name again once its caller registers the same process, through each restart", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await renamedPipe(first);
    const again = await registerAgain(first, seat, RESTART);
    expect(rows(again.next)).toEqual([[SEAT, RENAMED]]);
    expect(again.next.seats.seatOf(RENAMED)).toBe(SEAT);
    expect(again.next.seats.seatOf(SEAT)).toBe(SEAT);
    expect(again.next.folds).toEqual([]);
    const later = await registerAgain(again.next, seat, RESTART);
    expect(rows(later.next)).toEqual([[SEAT, RENAMED]]);
    expect(later.next.seatNames.list()).toMatchObject([{ seat: SEAT, name: RENAMED, isPipe: true }]);
    expect(later.next.seatNames.list()[0]?.episode).toBe(later.spawned.episode);
  });

  test("is called by its new name again after a crash, once recovery ended its episode and its caller registers it", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await renamedPipe(first);
    const next = nextWorldOver(first);
    next.scopes.seedSurvivor(seat.scope);
    await next.seats.takeOver();
    next.seats.recoverOpenEpisodes({ isPreviousRunGraceful: false });
    const again = await registeredWith(next, { ...seat, pid: CALLER_PID });
    expect(rows(again.next)).toEqual([[SEAT, RENAMED]]);
  });
});

describe("a renamed pipe seat's name after a restart, before its caller registers the process again", () => {
  test("is held by no seat, and a seat that took the name meanwhile keeps it", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    // Both worlds mint tokens by the same count: a seat first here keeps the next world's first token off the pipe's.
    await first.spawned(spawnRequest("eli-2"));
    const seat = await renamedPipe(first);
    const next = await restartedOver(first, RESTART, [seat.scope]);
    expect(next.seats.isNameTaken(RENAMED)).toBe(false);
    await next.spawned(spawnRequest(RENAMED));
    await registeredWith(next, { ...seat, pid: CALLER_PID });
    expect(rows(next)).toEqual(
      expect.arrayContaining([
        [RENAMED, RENAMED],
        [SEAT, SEAT],
      ]),
    );
    expect(next.seats.seatOf(RENAMED)).toBe(RENAMED);
    expect(next.seatNames.list()).toEqual([]);
  });

  test("goes when its caller launches a new process under the name it was launched under", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await renamedPipe(first);
    const next = await restartedOver(first, RESTART, [seat.scope]);
    expect(next.seatNames.list()).toMatchObject([{ seat: SEAT, name: RENAMED }]);
    await started(next, { pid: LATER_PID });
    expect(rows(next)).toEqual([[SEAT, SEAT]]);
    expect(next.seats.isNameTaken(RENAMED)).toBe(false);
    expect(next.seatNames.list()).toEqual([]);
  });

  test("goes at the start of a daemon that finds its process gone, its name free", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    await renamedPipe(first);
    const next = await restartedOver(first, RESTART);
    expect(next.seatNames.list()).toEqual([]);
    expect(next.seats.isNameTaken(RENAMED)).toBe(false);
    expect(rows(next)).toEqual([]);
  });
});

describe("a pipe seat's rename through the daemon's renaming", () => {
  const renamesOf = (world: SeatWorld): ReturnType<typeof createSeatRenames> =>
    createSeatRenames({
      seats: world.seats,
      declarations: createDeclarationRepositoryMemory(),
      workspaces: createWorkspaceRepositoryMemory(),
      logger: world.logger,
      now: () => NOW_MS,
    });

  test("a caller's rename takes, and names no session: the session is its caller's", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    const renamed = await renamesOf(world).rename(SEAT, { to: RENAMED, cause: "caller" });
    expect(renamed).toEqual({
      ok: true,
      value: { seat: SEAT, from: SEAT, to: RENAMED, isSessionNamed: false },
    });
  });

  test("a name its caller's session took moves no pipe seat", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    const followed = await renamesOf(world).rename(SEAT, { to: RENAMED, cause: "session" });
    expect(followed).toEqual({ ok: false, error: { kind: "pipeSeat", seat: SEAT } });
    expect(rows(world)).toEqual([[SEAT, SEAT]]);
  });
});
