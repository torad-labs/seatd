import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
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
test("a cancelled admission cannot launch after an explicit run, whether the target is capped or not", async () => {
  for (const isTargetCapped of [true, false]) {
    const mode = `capped=${isTargetCapped}`;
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
      { what: `the later explicit generation (${mode})` },
    );
    expect(await recoveryCancellation(home, SEAT), mode).toBeUndefined();
    const episode = await onlyOpenEpisode(home);
    terminalOf(holder, started.pid).end({ code: 0, signal: undefined });
    await awaitStamp(daemon, { home, id: episode.id });
    expect(spawnCount(), mode).toBe(1);
    const quiet = unwrap(await drive(daemon.root, daemon.host.quiesce()));
    expect(quiet.isForced, mode).not.toBe(true);
    expect(spawnCount(), mode).toBe(1);
    expect(
      holder.terminals.filter((terminal) => terminal.isOpen),
      mode,
    ).toEqual([]);
  }
});
