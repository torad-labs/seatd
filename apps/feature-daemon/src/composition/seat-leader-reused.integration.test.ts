import { afterAll, describe, expect, test } from "@seatd/host/_linux-tests";
import { markOwnTable } from "@seatd/host/linux/_own-proc";
import { createCgroupMembership } from "@seatd/host/linux/cgroup-membership.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { parseProcessStart } from "@seatd/host/process-start";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { createSeatWorld, exitsHeard, spawnRequest } from "./_seat-world.ts";
import { scopeOf } from "./_seats-fixtures.ts";
import { leaderStartOfHost } from "./seat-process-start.ts";

/*
 * A seat's leader that ended unheard, whose pid the host then gave to a fork of the process that started it, read by
 * Linux's own adapters over a /proc and a cgroup tree this test writes. Such a fork runs its parent's program in its
 * parent's cgroup, so Linux places it as a launch still entering the seat's scope. The seat asks about its leader by
 * the life it recorded, never by what holds the number now: a kill of it answers, it is ended where a spawn would be
 * refused, and it is dated by its own start.
 */

const SLICE = "user.slice/user-1000.slice/user@1000.service/app.slice";
/** The group the process that starts seats runs in, and so every fork of it. */
const LAUNCHER_GROUP = `0::/${SLICE}/seatd-holder.service\n`;
/** The process that starts seats, and the program it and a fork of it run. */
const LAUNCHER = 7050;
const LAUNCHER_PROGRAM = "/usr/local/bin/bun";
/** The second the written host booted. */
const BOOT_SECOND = 1_800_000_000;
/** The leader's start, and the start of the process the host gave its pid after, in clock ticks since boot. */
const LEADER_TICKS = 5000;
const REUSED_TICKS = 900_000;
/** The seconds after boot each began: Linux's clock ticks 100 times a second. */
const LEADER_SECONDS = 50;
const MS_PER_SECOND = 1000;
const SEAT_SCOPE = "seatd-spawn-dated-1.scope";
const DATED_PID = 7100;

const folders: string[] = [];

afterAll(async () => {
  await run(["rm", "-rf", "--", ...folders]);
});

async function run(command: readonly string[]): Promise<void> {
  await Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
}

/** A written /proc and cgroup tree holding the process that starts seats, on a host that booted at `BOOT_SECOND`. */
async function writtenHost(): Promise<{ readonly procRoot: string; readonly cgroupRoot: string }> {
  const folder = `/tmp/seatd-leader-reused-${crypto.randomUUID()}`;
  folders.push(folder);
  const procRoot = `${folder}/proc`;
  const cgroupRoot = `${folder}/cgroup`;
  await Bun.write(`${procRoot}/stat`, `btime ${BOOT_SECOND}\n`);
  await Bun.write(`${procRoot}/${LAUNCHER}/cgroup`, LAUNCHER_GROUP);
  await run(["ln", "-s", "--", LAUNCHER_PROGRAM, `${procRoot}/${LAUNCHER}/exe`]);
  await run(["mkdir", "-p", "--", cgroupRoot]);
  markOwnTable(procRoot);
  return { procRoot, cgroupRoot };
}

/** `pid` is now a fork of the process that starts seats, begun at `REUSED_TICKS`: its program, its group. */
async function writeFork(procRoot: string, pid: number): Promise<void> {
  await Bun.write(
    `${procRoot}/${pid}/stat`,
    `${pid} (bun) S ${LAUNCHER} ${pid} ${pid} 0 -1 4194560 0 0 0 0 7 3 0 0 20 0 1 0 ${REUSED_TICKS} 0 0\n`,
  );
  await Bun.write(`${procRoot}/${pid}/cgroup`, LAUNCHER_GROUP);
  await run(["ln", "-s", "--", LAUNCHER_PROGRAM, `${procRoot}/${pid}/exe`]);
}

describe("a seat whose leader ended unheard, its pid now a fork's of the process that started it", () => {
  test("answers a kill, and is then ended where a spawn would be refused, with no exit claimed", async () => {
    const host = await writtenHost();
    const lives = createProcessSignalsMemory();
    const membership = createCgroupMembership(host);
    const world = createSeatWorld({ isCapping: true, maxSeats: 1, lives, membership });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    // The leader ended with its holder lost, so no exit was heard; systemd collected its emptied scope.
    world.processOf(seat).loseReports();
    lives.end(seat.pid);
    lives.run(seat.pid);
    await writeFork(host.procRoot, seat.pid);
    await world.scopes.stop(scopeOf(world, seat));
    expect(membership.membership({ id: scopeOf(world, seat), leader: seat.pid }, seat.pid)).toBe("entering");

    expect(await world.seats.kill(seat.seat)).toEqual({ ok: true, value: undefined });
    const next = await world.spawned(spawnRequest("eli-2"));

    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.list().map((row) => row.pid)).toEqual([next.pid]);
  });

  test("is dated by its leader's own start, never by the fork's", async () => {
    const host = await writtenHost();
    await writeFork(host.procRoot, DATED_PID);
    const dated = leaderStartOfHost({
      facts: createLinuxProcessFacts({ procRoot: host.procRoot }),
      membership: createCgroupMembership(host),
    });

    const startedAtMs = dated({
      pid: DATED_PID,
      scope: SEAT_SCOPE,
      leaderStart: parseProcessStart(String(LEADER_TICKS)),
    });

    expect(startedAtMs).toBe((BOOT_SECOND + LEADER_SECONDS) * MS_PER_SECOND);
  });
});
