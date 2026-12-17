import { describe, expect, test } from "bun:test";
import type { PipeSpawnArguments } from "@seatd/protocol/verb-pipe-seat";
import { createFirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import type { PipeAdoption, PipeRegistration } from "#features/seats/seat-pipe-launch.port.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import {
  CALLER_PID,
  HOLDING,
  type Planned,
  RESTART,
  registerAgain,
  registeredWith,
  restartedOver,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";

/*
 * A renamed pipe seat's caller registering the process again (32-pipe-seats.md section 4, 33-session-names.md section
 * 5), over the real seat service and pipe verbs as the daemon root wires them. After a rename, `identify` names the
 * seat by its new name, so a launcher that lost its connection sends `pipeSpawn` with `adopt` even to a daemon that
 * still runs its process: that registration launches nothing, so a stopping daemon's closed admission does not refuse
 * it, and the seat stays as it is.
 */

const RENAMED = seatNamed("desk-reviews");
const LATER_PID = 7300;
const OTHER_SEAT = seatNamed("desk-2");

function renamed(world: SeatWorld, seat: typeof SEAT, to: typeof RENAMED): void {
  const answer = world.seats.rename(seat, to);
  if (!answer.ok) {
    throw new Error(`rename refused: ${JSON.stringify(answer.error)}`);
  }
}

/** `desk-1` started by its caller and called `desk-reviews`. */
async function renamedPipe(world: SeatWorld): Promise<Awaited<ReturnType<typeof started>>> {
  const seat = await started(world);
  renamed(world, SEAT, RENAMED);
  return seat;
}

function rows(world: SeatWorld): readonly (readonly [string, string])[] {
  return world.seats.list().map((row) => [row.seat, row.name] as const);
}

/** The registration again a launcher sends for the seat's process, as `pipeSpawn` with `adopt` carries it. */
function adoptionOf(seat: Planned, pid: number): PipeRegistration {
  return {
    seat: seat.plan.seat,
    pid,
    scope: seat.scope,
    token: seat.plan.token,
    requester: { kind: "host" },
  };
}

/** `pipeSpawn`'s arguments for that registration, or for a new launch without `adopt`. */
function spawnArgsOf(seat: Planned, adopt: PipeAdoption | undefined): PipeSpawnArguments {
  return {
    seat: seat.plan.seat,
    provider: "/usr/bin/claude",
    workDir: "/home/op/project",
    extraArgs: [],
    adopt: adopt && { pid: adopt.pid, scope: adopt.scope, token: adopt.token },
    hostSession: undefined,
  };
}

describe("a renamed pipe seat its caller registers again while this daemon holds it", () => {
  test("stays the one seat it was, under its new name, and its caller is answered with the plan it runs", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await renamedPipe(world);
    expect(world.seats.pipes.holds(adoptionOf(seat, CALLER_PID))).toBe(true);
    expect(await world.seats.pipes.again(adoptionOf(seat, CALLER_PID))).toEqual({
      ok: true,
      value: seat.plan,
    });
    expect(rows(world)).toEqual([[SEAT, RENAMED]]);
    expect(world.seats.summary(SEAT)?.pid).toBe(CALLER_PID);
  });

  test("takes a pid it names anew, found in the seat's scope, as its program's now", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await renamedPipe(world);
    world.pids.run(LATER_PID);
    expect(await world.seats.pipes.again(adoptionOf(seat, LATER_PID))).toEqual({
      ok: true,
      value: seat.plan,
    });
    expect(world.seats.summary(SEAT)?.pid).toBe(LATER_PID);
  });

  test("is refused a pid it names anew that is not in the seat's scope, and keeps its own", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await renamedPipe(world);
    world.scopes.loseLeader(seat.scope);
    const answer = await world.seats.pipes.again(adoptionOf(seat, LATER_PID));
    expect(answer).toEqual({ ok: false, error: `process ${LATER_PID} does not run in ${seat.scope}` });
    expect(world.seats.summary(SEAT)?.pid).toBe(CALLER_PID);
  });

  test("is not held for a token or a scope other than its own", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await renamedPipe(world);
    const otherToken = { ...adoptionOf(seat, CALLER_PID), token: "f".repeat(seat.plan.token.length) };
    const noScope = { ...adoptionOf(seat, CALLER_PID), scope: undefined };
    for (const adoption of [otherToken, noScope]) {
      expect(world.seats.pipes.holds(adoption)).toBe(false);
      expect((await world.seats.pipes.again(adoption)).ok).toBe(false);
    }
    expect(rows(world)).toEqual([[SEAT, RENAMED]]);
  });

  test("launches no seat, so a stopping daemon admits it, while a new launch and another's adopt still launch", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await renamedPipe(world);
    const bypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
    const { pipeSpawn } = pipeVerbs({ seats: world.seats, firstLaunchBypass: bypass });
    expect(pipeSpawn.launchesSeat(spawnArgsOf(seat, adoptionOf(seat, CALLER_PID)))).toBe(false);
    expect(pipeSpawn.launchesSeat(spawnArgsOf(seat, undefined))).toBe(true);
    const foreign = { ...adoptionOf(seat, CALLER_PID), token: "f".repeat(seat.plan.token.length) };
    expect(pipeSpawn.launchesSeat(spawnArgsOf(seat, foreign))).toBe(true);
  });
});

describe("a renamed pipe seat's name through renames and restarts", () => {
  test("renamed twice, keeps the last name across a restart, and the first is free", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await renamedPipe(first);
    const later = seatNamed("desk-later");
    renamed(first, RENAMED, later);
    expect(first.seatNames.list()).toMatchObject([{ seat: SEAT, name: later, isPipe: true }]);
    const again = await registerAgain(first, seat, RESTART);
    expect(rows(again.next)).toEqual([[SEAT, later]]);
    expect(again.next.seats.isNameTaken(RENAMED)).toBe(false);
  });

  test("renamed back to the name it was launched under, is called by it across a restart", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await renamedPipe(first);
    renamed(first, RENAMED, SEAT);
    expect(first.seatNames.list()).toEqual([]);
    const again = await registerAgain(first, seat, RESTART);
    expect(rows(again.next)).toEqual([[SEAT, SEAT]]);
    expect(again.next.seats.isNameTaken(RENAMED)).toBe(false);
  });

  test("after a switch of its program, is called by its new name again once its caller registers the new pid", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await renamedPipe(first);
    first.pids.run(LATER_PID);
    const replaced = first.seats.pipes.report(SEAT, {
      token: seat.plan.token,
      event: { kind: "replaced", pid: LATER_PID },
    });
    expect(replaced.ok).toBe(true);
    const again = await registerAgain(first, seat, RESTART);
    expect(again.next.seats.summary(SEAT)?.pid).toBe(LATER_PID);
    expect(rows(again.next)).toEqual([[SEAT, RENAMED]]);
  });
});

describe("two pipe seats whose stored renames name one name", () => {
  test("the first registered again takes it, and the other's rename goes", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const desk = await renamedPipe(first);
    const second = await restartedOver(first, RESTART, [desk.scope]);
    // Both worlds mint tokens by the same count: a seat first here keeps the other pipe's token off desk-1's.
    await second.spawned(spawnRequest("eli-9"));
    const other = await started(second, { seat: OTHER_SEAT, pid: LATER_PID });
    renamed(second, OTHER_SEAT, RENAMED);
    const third = await restartedOver(second, RESTART, [desk.scope, other.scope]);
    expect(third.seatNames.list()).toHaveLength(2);
    await registeredWith(third, { ...other, pid: LATER_PID });
    await registeredWith(third, { ...desk, pid: CALLER_PID });
    expect(rows(third)).toEqual(
      expect.arrayContaining([
        [OTHER_SEAT, RENAMED],
        [SEAT, SEAT],
      ]),
    );
    expect(third.seats.seatOf(RENAMED)).toBe(OTHER_SEAT);
    expect(third.seatNames.list()).toMatchObject([{ seat: OTHER_SEAT, name: RENAMED }]);
  });
});
