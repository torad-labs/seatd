import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import { canStartRealScopes, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { END_WAIT_MS, endOf, gatedSystemd, POLL_MS, withDaemon } from "./_real-scopes-daemon.ts";

/*
 * A seat whose `systemd-run` has not asked for its scope yet, on this host's real user manager: a Stop then finds no
 * unit (`systemctl stop` exits 5) and the wrapper still makes the scope afterwards. The leader stands in for a slow
 * `systemd-run`: a script run by a copy of `sh` named `systemd-run`, so its executable is named as the wrapper's,
 * waiting where it was started until its gate opens, then becoming the host's own. A proxy to the user manager cannot
 * stand in: the manager places the pids its caller's socket credentials name.
 */

const TEST_TIMEOUT_MS = 60_000;
const SEAT = "entering-1";
const OTHER_SEAT = "entering-2";

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
afterAll(scratch.removeAll);

/** Whether a process of that pid is alive, as kill(2) with no signal says. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

/** The program's pid, where it ran and wrote it; undefined where the stop ended the wrapper before it. */
async function programPid(mark: string): Promise<number | undefined> {
  const file = Bun.file(mark);
  if (!(await file.exists())) {
    return undefined;
  }
  return Number((await file.text()).trim());
}

/** Starts the seat `seat` running a sleep that writes its pid to `mark`, and answers the leader's pid. */
async function startSleeper(control: SeatdClient, seat: string, mark: string): Promise<number> {
  const started = await control.start({
    seat,
    provider: "/bin/sh",
    workDir: "/tmp",
    extraArgs: ["-c", `echo $$ > "${mark}"; exec sleep 600`],
  });
  if (!started.ok) {
    throw new Error(`${seat} did not start: ${JSON.stringify(started.error)}`);
  }
  return started.value.pid;
}

/** The program's pid once it has run and written it, or a failure once `END_WAIT_MS` passed without it. */
async function programOnceRun(mark: string): Promise<number> {
  const deadline = Date.now() + END_WAIT_MS;
  let program = await programPid(mark);
  while (program === undefined || !Number.isSafeInteger(program)) {
    if (Date.now() > deadline) {
      throw new Error("the seat's program never ran");
    }
    await Bun.sleep(POLL_MS);
    program = await programPid(mark);
  }
  return program;
}

/** Whether the daemon lists the seat as running. */
async function isListedRunning(control: SeatdClient, seat: string): Promise<boolean> {
  const listed = await control.list();
  if (!listed.ok) {
    throw new Error(`the list failed: ${JSON.stringify(listed.error)}`);
  }
  return listed.value.seats.some((row) => row.seat === seat && !row.hasExited);
}

/** What a Stop of the seat came to: what its subscriber heard, and which of its processes still ran afterwards. */
interface Stopped {
  readonly isKilled: boolean;
  readonly end: unknown;
  readonly running: readonly ("leader" | "program")[];
}

/** Stops the seat whose leader is `leader`, and answers how it ended and which of its processes still run. */
async function stopOf(
  clients: { readonly control: SeatdClient; readonly watcher: SeatdClient },
  seat: { readonly leader: number; readonly mark: string },
): Promise<Stopped> {
  const ended = endOf(clients.watcher, SEAT);
  const killed = await clients.control.kill(SEAT);
  const end = await ended;
  // The program may never have run; where it did, it is looked at too.
  const program = await programPid(seat.mark);
  const running: ("leader" | "program")[] = [];
  if (isAlive(seat.leader)) {
    running.push("leader");
  }
  if (program !== undefined && isAlive(program)) {
    running.push("program");
  }
  return { isKilled: killed.ok, end, running };
}

/** A seat that ended as stopped, with none of its processes left. */
const STOPPED_CLEAN: Stopped = {
  isKilled: true,
  end: { kind: "exit", seat: SEAT, end: "killed" },
  running: [],
};

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a seat whose systemd-run has not asked for its scope yet", () => {
    test("stopped then, it leaves none of its processes running once its wrapper makes the scope, and ends as stopped rather than staying in killing", async () => {
      const gated = await gatedSystemd(await scratch.folderWith(), "onStop");
      const mark = `${gated.folder}/program-pid`;
      await withDaemon({ binaries: gated.folder, maxSeats: 2 }, async (control, watcher) => {
        const leader = await startSleeper(control, SEAT, mark);
        expect(await stopOf({ control, watcher }, { leader, mark })).toMatchObject(STOPPED_CLEAN);
      });
    });

    test("stopped then, with a wrapper that never asks, ends as stopped with its wrapper gone", async () => {
      const gated = await gatedSystemd(await scratch.folderWith(), "byTest");
      const mark = `${gated.folder}/program-pid`;
      await withDaemon({ binaries: gated.folder, maxSeats: 2 }, async (control, watcher) => {
        const leader = await startSleeper(control, SEAT, mark);
        expect(await stopOf({ control, watcher }, { leader, mark })).toMatchObject(STOPPED_CLEAN);
      });
      expect(await programPid(mark)).toBeUndefined();
    });

    test("keeps running through a start refused at a ceiling of 1, and its program runs in its scope once it asks", async () => {
      const gated = await gatedSystemd(await scratch.folderWith(), "byTest");
      const mark = `${gated.folder}/program-pid`;
      await withDaemon({ binaries: gated.folder, maxSeats: 1 }, async (control, watcher) => {
        const leader = await startSleeper(control, SEAT, mark);
        const refused = await control.start({ seat: OTHER_SEAT, provider: "/bin/sh", workDir: "/tmp" });
        expect(refused.ok === false && JSON.stringify(refused.error)).toContain("SEAT_CAPACITY_EXHAUSTED");
        // The refusal ended nothing: the seat is listed running, and no stop of its scope was asked for.
        expect(await isListedRunning(control, SEAT)).toBe(true);
        expect(await Bun.file(gated.stopRan).exists()).toBe(false);
        await Bun.write(gated.gate, "");
        const program = await programOnceRun(mark);
        expect(await Bun.file(`/proc/${program}/cgroup`).text()).toContain("/seatd-spawn-");
        expect(await stopOf({ control, watcher }, { leader, mark })).toMatchObject(STOPPED_CLEAN);
      });
    });
  });
});
