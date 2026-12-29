import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import { canStartRealScopes, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import {
  endWhatTestsStarted,
  programAt,
  runArgvs,
  SEAT,
  type Stopped,
  startSleeper,
  stoppedOf,
  untilMade,
} from "./_held-sleeper.ts";
import { endHeard, type GatedSystemd, gatedSystemd, withDaemon } from "./_real-scopes-daemon.ts";

/*
 * A seat whose `systemd-run` has not asked for its scope yet, on this host's real user manager: a Stop then finds no
 * unit (`systemctl stop` exits 5) and the wrapper still makes the scope afterwards. The leader stands in for a slow
 * `systemd-run`: a script run by a copy of `sh` named `systemd-run`, so its executable is named as the wrapper's,
 * waiting where it was started until its gate opens, then becoming the host's own. A proxy to the user manager cannot
 * stand in: the manager places the pids its caller's socket credentials name.
 */

const TEST_TIMEOUT_MS = 60_000;
const OTHER_SEAT = "entering-2";

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
afterAll(async (): Promise<void> => {
  await endWhatTestsStarted();
  await scratch.removeAll();
});

/** Gated programs in a folder of their own, and the file there the seat's program writes its life to. */
async function gatedSleeper(
  opens: Parameters<typeof gatedSystemd>[1],
): Promise<{ readonly gated: GatedSystemd; readonly mark: string }> {
  const gated = await gatedSystemd(await scratch.folderWith(), opens);
  runArgvs.push(gated.runArgv);
  return { gated, mark: `${gated.folder}/program-life` };
}

/** Whether the daemon lists the seat as running. */
async function isListedRunning(control: SeatdClient, seat: string): Promise<boolean> {
  const listed = await control.list();
  if (!listed.ok) {
    throw new Error(`the list failed: ${JSON.stringify(listed.error)}`);
  }
  return listed.value.seats.some((row) => row.seat === seat && !row.hasExited);
}

/** Stops the seat whose leader is `leader`, and answers how it ended and which of its processes still run. */
async function stopOf(
  clients: { readonly control: SeatdClient; readonly watcher: SeatdClient },
  seat: { readonly leader: ExactProcess; readonly mark: string },
): Promise<Stopped> {
  const { ended: ending } = await endHeard(clients.watcher, SEAT);
  return await stoppedOf({ asked: Date.now(), killing: clients.control.kill(SEAT), ending }, seat);
}

/** A seat that ended as stopped, with none of its processes left. */
const STOPPED_CLEAN: Partial<Stopped> = {
  isKilled: true,
  end: { kind: "exit", seat: SEAT, end: "killed" },
  running: [],
};

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a seat whose systemd-run has not asked for its scope yet", () => {
    test("stopped then, it leaves none of its processes running once its wrapper makes the scope, and ends as stopped rather than staying in killing", async () => {
      const { gated, mark } = await gatedSleeper("onStop");
      await withDaemon({ binaries: gated.folder, maxSeats: 2 }, async (control, watcher) => {
        const leader = await startSleeper(control, mark);
        expect(await stopOf({ control, watcher }, { leader, mark })).toMatchObject(STOPPED_CLEAN);
      });
    });

    test("stopped as its wrapper moves into the scope, after the stop found no unit and before the daemon looks again, leaves none of its processes running and ends as stopped", async () => {
      const { gated, mark } = await gatedSleeper("moved");
      await withDaemon({ binaries: gated.folder, maxSeats: 2 }, async (control, watcher) => {
        const leader = await startSleeper(control, mark);
        expect(await stopOf({ control, watcher }, { leader, mark })).toMatchObject(STOPPED_CLEAN);
      });
    });

    test("stopped then, with a wrapper that never asks, ends as stopped with its wrapper gone", async () => {
      const { gated, mark } = await gatedSleeper("byTest");
      await withDaemon({ binaries: gated.folder, maxSeats: 2 }, async (control, watcher) => {
        const leader = await startSleeper(control, mark);
        expect(await stopOf({ control, watcher }, { leader, mark })).toMatchObject(STOPPED_CLEAN);
      });
      expect(await programAt(mark)).toBeUndefined();
    });

    test("keeps running through a start refused at a ceiling of 1, and its program runs in its scope once it asks", async () => {
      const { gated, mark } = await gatedSleeper("byTest");
      await withDaemon({ binaries: gated.folder, maxSeats: 1 }, async (control, watcher) => {
        const leader = await startSleeper(control, mark);
        const refused = await control.start({ seat: OTHER_SEAT, provider: "/bin/sh", workDir: "/tmp" });
        expect(refused.ok === false && JSON.stringify(refused.error)).toContain("SEAT_CAPACITY_EXHAUSTED");
        // The refusal ended nothing: the seat is listed running, and no stop of its scope was asked for.
        expect(await isListedRunning(control, SEAT)).toBe(true);
        expect(await Bun.file(gated.stopRan).exists()).toBe(false);
        await Bun.write(gated.gate, "");
        await untilMade(mark, "the seat's program running");
        const program = await programAt(mark);
        expect(await Bun.file(`/proc/${program?.pid}/cgroup`).text()).toContain("/seatd-spawn-");
        expect(await stopOf({ control, watcher }, { leader, mark })).toMatchObject(STOPPED_CLEAN);
      });
    });
  });
});
