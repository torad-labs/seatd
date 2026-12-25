import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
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
import { END_WAIT_MS, endHeard, gatedSystemd, POLL_MS, withDaemon } from "./_real-scopes-daemon.ts";

/*
 * A Stop of a seat whose terminal holder is connected and silent, on this host's real user manager, or with no
 * `systemd-run` at all, and of one that holder was still asked to launch. The holder is stopped by SIGSTOP and stays so: its connection never drops, it confirms no kill, reaps no process and reports no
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
  options: { readonly isUncapped: boolean } = { isUncapped: false },
): Promise<Stopped> {
  const mark = `${binaries}/program-life`;
  const seen = Promise.withResolvers<Stopped>();
  await withDaemon({ binaries, maxSeats: 2, isHeld: true, ...options }, async (control, watcher, holder) => {
    const leader = await startSleeper(control, mark);
    await isReady(mark);
    const { ended: ending } = await endHeard(watcher, SEAT);
    signals.signal(lifeNow(holder.holderPid()), "SIGSTOP");
    const asked = Date.now();
    seen.resolve(await stoppedOf({ asked, killing: control.kill(SEAT), ending }, { leader, mark }));
  });
  return await seen.promise;
}

/** Waits until the daemon lists the seat, which it does from the seat's admission on. */
async function untilListed(client: SeatdClient): Promise<void> {
  const deadline = Date.now() + END_WAIT_MS;
  while (Date.now() < deadline) {
    const listed = await client.list();
    if (listed.ok && listed.value.seats.some((row) => row.seat === SEAT)) {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`${SEAT} was never listed`);
}

testsOn("linux", () => {
  describe("a seat of a daemon with no systemd-run, whose holder is connected and silent", () => {
    test("ends at a Stop, which answers, though the holder never says so", async () => {
      const stopped = await stopBesideSilentHolder(
        await scratch.folderWith(),
        (mark) => untilMade(mark, "the seat's program running"),
        { isUncapped: true },
      );
      expect(stopped).toMatchObject(ENDED_CLEAN);
    });

    test("fails its launch, and a Stop asked meanwhile answers that nothing was left to kill", async () => {
      const seen = Promise.withResolvers<readonly unknown[]>();
      const shape = { binaries: await scratch.folderWith(), maxSeats: 1, isHeld: true, isUncapped: true };
      await withDaemon(shape, async (control, watcher, holder) => {
        signals.signal(lifeNow(holder.holderPid()), "SIGSTOP");
        const starting = control.start({
          seat: SEAT,
          provider: "/bin/sleep",
          workDir: "/tmp",
          extraArgs: ["900"],
        });
        await untilListed(watcher);
        seen.resolve(await Promise.all([starting, watcher.stop(SEAT)]));
      });
      const [started, stopped] = await seen.promise;
      expect(started).toMatchObject({ ok: false });
      expect(stopped).toMatchObject({ ok: true, value: { isKilled: false } });
    });
  });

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
