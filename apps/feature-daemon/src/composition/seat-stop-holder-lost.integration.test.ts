import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import { canStartRealScopes, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import {
  ENDED_CLEAN,
  endWhatTestsStarted,
  lifeNow,
  mayRun,
  programAt,
  runArgvs,
  SEAT,
  signals,
  startSleeper,
  stoppedOf,
  untilMade,
} from "./_held-sleeper.ts";
import { END_WAIT_MS, endHeard, gatedSystemd, POLL_MS, withDaemon } from "./_real-scopes-daemon.ts";

/*
 * A Stop of a seat whose terminal holder is lost, on this host's real user manager, with the holder the daemon starts
 * itself, run by no service manager, as an unmanaged daemon runs. The holder is lost by SIGKILL: its terminals close,
 * and nothing it held can report an exit again. The seat must end on what is proven, its scope's stop answered and its
 * leader gone, and not wait for an exit report that cannot come until a new holder answers, a reconnect window later.
 */

const TEST_TIMEOUT_MS = 60_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();

afterAll(async (): Promise<void> => {
  await endWhatTestsStarted();
  await scratch.removeAll();
});

/** How long after the holder dies the launcher that outlived it opens its gate and goes on to enter its scope. */
const GATE_AFTER_HOLDER_MS = 1000;

/**
 * Opens the gate `GATE_AFTER_HOLDER_MS` after the holder died, and waits until nothing the seat started can run: the
 * launcher's life ended, and the program, where it ran, ended too. Answers what still runs after `END_WAIT_MS`.
 */
async function leftRunningPastGate(
  gate: string,
  seat: { readonly leader: ExactProcess; readonly mark: string },
): Promise<readonly string[]> {
  await Bun.sleep(GATE_AFTER_HOLDER_MS);
  await Bun.write(gate, "");
  const deadline = Date.now() + END_WAIT_MS;
  let running: string[] = [];
  do {
    const program = await programAt(seat.mark);
    running = [];
    if (mayRun(seat.leader)) {
      running.push("leader");
    }
    if (program !== undefined && mayRun(program)) {
      running.push("program");
    }
    await Bun.sleep(POLL_MS);
  } while (running.length > 0 && Date.now() < deadline);
  return running;
}

/**
 * A Stop of a seat whose launcher outlives its holder and has not entered its scope: asked in flight to the stalled
 * holder that is then killed, or once the holder was killed. What the Stop came to, what still ran past the gate's
 * opening, and whether the launcher could still run when the seat's end was heard.
 */
async function stopPastLostHolder(order: "inFlight" | "afterHolder"): Promise<Record<string, unknown>> {
  const gated = await gatedSystemd(await scratch.folderWith(), "lasting");
  runArgvs.push(gated.runArgv);
  const mark = `${gated.folder}/program-life`;
  const shape = { binaries: gated.folder, maxSeats: 2, isHeld: true };
  let seen: Record<string, unknown> = {};
  await withDaemon(shape, async (control, watcher, holder) => {
    const leader = await startSleeper(control, mark);
    const life = lifeNow(holder.holderPid());
    const { ended: ending } = await endHeard(watcher, SEAT);
    const wasLeaderRunning = isLeaderRunningAtEnd(ending, leader);
    if (order === "inFlight") {
      signals.signal(life, "SIGSTOP");
    } else {
      signals.signal(life, "SIGKILL");
    }
    const asked = Date.now();
    const killing = control.kill(SEAT);
    if (order === "inFlight") {
      await untilMade(gated.stopRan, "the seat's scope stop");
      signals.signal(life, "SIGKILL");
    }
    const left = await leftRunningPastGate(gated.gate, { leader, mark });
    const stopped = await stoppedOf({ asked, killing, ending }, { leader, mark });
    seen = { ...stopped, left, wasLeaderRunning: await wasLeaderRunning };
  });
  return seen;
}

/** Whether the seat's leader could still run when the seat's end was heard. */
function isLeaderRunningAtEnd(ending: Promise<unknown>, leader: ExactProcess): Promise<boolean> {
  return ending.then(() => mayRun(leader));
}

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a Stop of a seat whose terminal holder is lost", () => {
    test("asked once the holder was killed, it ends the seat well inside the reconnect window, with none of its processes left", async () => {
      const folder = await scratch.folderWithRealPrograms("systemd-run", "systemctl");
      const mark = `${folder}/program-life`;
      await withDaemon({ binaries: folder, maxSeats: 2, isHeld: true }, async (control, watcher, holder) => {
        const leader = await startSleeper(control, mark);
        await untilMade(mark, "the seat's program running");
        const { ended: ending } = await endHeard(watcher, SEAT);
        signals.signal(lifeNow(holder.holderPid()), "SIGKILL");
        const asked = Date.now();
        const stopped = await stoppedOf({ asked, killing: control.kill(SEAT), ending }, { leader, mark });
        expect(stopped).toMatchObject(ENDED_CLEAN);
      });
    });

    test("in flight while its leader is still entering its scope and the stalled holder is then killed, it answers and ends the seat well inside the reconnect window", async () => {
      const gated = await gatedSystemd(await scratch.folderWith(), "byTest");
      runArgvs.push(gated.runArgv);
      const mark = `${gated.folder}/program-life`;
      const held = { binaries: gated.folder, maxSeats: 2, isHeld: true };
      await withDaemon(held, async (control, watcher, holder) => {
        const leader = await startSleeper(control, mark);
        const stalled = lifeNow(holder.holderPid());
        const { ended: ending } = await endHeard(watcher, SEAT);
        signals.signal(stalled, "SIGSTOP");
        const asked = Date.now();
        const killing = control.kill(SEAT);
        // The stop found no unit, and the kill went on to the leader's handle, in the holder that does not answer.
        await untilMade(gated.stopRan, "the seat's scope stop");
        signals.signal(stalled, "SIGKILL");
        const stopped = await stoppedOf({ asked, killing, ending }, { leader, mark });
        expect(stopped).toMatchObject(ENDED_CLEAN);
      });
      expect(await programAt(mark)).toBeUndefined();
    });
  });
});

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a Stop of a seat whose launcher outlives its lost holder", () => {
    const endedWithItsLauncher = { ...ENDED_CLEAN, left: [], wasLeaderRunning: false };

    test("in flight to the stalled holder that is then killed, ends the launcher and then the seat, and no program runs without it", async () => {
      expect(await stopPastLostHolder("inFlight")).toMatchObject(endedWithItsLauncher);
    });

    test("asked once the holder was killed, ends the launcher and then the seat, and no program runs without it", async () => {
      expect(await stopPastLostHolder("afterHolder")).toMatchObject(endedWithItsLauncher);
    });
  });
});
