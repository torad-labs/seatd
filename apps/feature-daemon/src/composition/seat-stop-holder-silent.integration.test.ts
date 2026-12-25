import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { canStartRealScopes, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import {
  ENDED_CLEAN,
  endWhatTestsStarted,
  lifeNow,
  runArgvs,
  SEAT,
  type Stopped,
  signals,
  startSleeper,
  stoppedOf,
  untilMade,
} from "./_held-sleeper.ts";
import { endHeard, gatedSystemd, withDaemon } from "./_real-scopes-daemon.ts";

/*
 * A Stop of a seat whose terminal holder is connected and silent, on this host's real user manager. The holder is
 * stopped by SIGSTOP and stays so: its connection never drops, it confirms no kill, reaps no process and reports no
 * exit. The Stop must still answer, and the seat end on what is proven: its scope's stop answered and its leader's own
 * life ended.
 */

const TEST_TIMEOUT_MS = 60_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();

afterAll(async (): Promise<void> => {
  await endWhatTestsStarted();
  await scratch.removeAll();
});

/** What a Stop comes to with the seat's programs in `binaries`, asked once `isReady` of the program's mark. */
async function stopBesideSilentHolder(
  binaries: string,
  isReady: (mark: string) => Promise<void>,
): Promise<Stopped> {
  const mark = `${binaries}/program-life`;
  const seen = Promise.withResolvers<Stopped>();
  await withDaemon({ binaries, maxSeats: 2, isHeld: true }, async (control, watcher, holder) => {
    const leader = await startSleeper(control, mark);
    await isReady(mark);
    const { ended: ending } = await endHeard(watcher, SEAT);
    signals.signal(lifeNow(holder.holderPid()), "SIGSTOP");
    const asked = Date.now();
    seen.resolve(await stoppedOf({ asked, killing: control.kill(SEAT), ending }, { leader, mark }));
  });
  return await seen.promise;
}

testsOn("linux", () => {
  describe.skipIf(!canStartRealScopes())("a Stop of a seat whose holder is connected and silent", () => {
    test("answers and ends the seat once its leader has ended, though the holder never says so", async () => {
      const binaries = await scratch.folderWithRealPrograms("systemd-run", "systemctl");
      const stopped = await stopBesideSilentHolder(binaries, (mark) =>
        untilMade(mark, "the seat's program running"),
      );
      expect(stopped).toMatchObject(ENDED_CLEAN);
    });

    test("ends a leader still entering its scope itself, then answers and ends the seat", async () => {
      const gated = await gatedSystemd(await scratch.folderWith(), "byTest");
      runArgvs.push(gated.runArgv);
      const { isKilled, end, running } = await stopBesideSilentHolder(gated.folder, () => Promise.resolve());
      expect({ isKilled, end, running }).toMatchObject({
        isKilled: true,
        end: ENDED_CLEAN.end,
        running: [],
      });
    });
  });
});
