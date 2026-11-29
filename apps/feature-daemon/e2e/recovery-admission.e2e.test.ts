import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import {
  awaitStamp,
  memoryHolderRig,
  onlyOpenEpisode,
  recoveryCancellation,
  SEAT,
  terminalOf,
} from "./_memory-holder-rig.ts";
import { delayedRestoration } from "./_recovery-admission-rig.ts";

const cleanups = createCleanups();
const rig = memoryHolderRig(cleanups);
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterEach(cleanups.runAll);

describe("automatic authority after asynchronous admission", () => {
  test.each([true, false])(
    "a cancelled older admission cannot launch after an explicit run (capped=%s)",
    async (isTargetCapped) => {
      const { daemon, home, holder, release, spawnCount } = await delayedRestoration(rig, { isTargetCapped });
      unwrap(await daemon.host.undeclare(SEAT));
      // The older admission waits on the held scan with the restoration cancelled under it; once the scan answers,
      // it must not launch, and the explicit start, which waited on the same scan, runs the seat once.
      release();
      const started = await awaitValue(
        daemon,
        async () => {
          const result = await daemon.host.start({ seat: SEAT, provider: "/bin/sh", workDir: home.rootDir });
          if (result.ok) {
            return result.value;
          }
        },
        { what: "the later explicit generation" },
      );
      expect(await recoveryCancellation(home, SEAT)).toBeUndefined();
      const episode = await onlyOpenEpisode(home);
      terminalOf(holder, started.pid).end({ code: 0, signal: undefined });
      await awaitStamp(daemon, { home, id: episode.id });
      expect(spawnCount()).toBe(1);
      const quiet = unwrap(await drive(daemon.root, daemon.host.quiesce()));
      expect(quiet.isForced).not.toBe(true);
      expect(spawnCount()).toBe(1);
      expect(holder.terminals.filter((terminal) => terminal.isOpen)).toEqual([]);
    },
  );
});
