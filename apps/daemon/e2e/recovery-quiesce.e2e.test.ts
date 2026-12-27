import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import { interruptedSeat, memoryHolderRig, pauseHolderSpawns } from "./_memory-holder-rig.ts";

const cleanups = createCleanups();
const rig = memoryHolderRig(cleanups);
const ADMISSION_RELEASE_MS = 1000;
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterEach(cleanups.runAll);

describe("quiescing restoration", () => {
  test("quiet waits for a restoration already awaiting admission", async () => {
    const { home, holder } = await interruptedSeat(rig);
    const paused = pauseHolderSpawns(holder);
    const daemon = await rig.bootOver(home, holder, { bootId: "quiesce-boot" });
    await awaitValue(daemon, () => paused.isSpawning() || undefined, { what: "restoration awaiting launch" });
    let isReleased = false;
    daemon.root.clock.setTimer(ADMISSION_RELEASE_MS, (): void => {
      isReleased = true;
      paused.release();
    });
    const quiet = unwrap(await drive(daemon.root, daemon.host.quiesce()));
    expect(isReleased).toBe(true);
    expect(quiet.isQuiesced).toBe(true);
    expect(quiet.isForced).not.toBe(true);
  });
});
