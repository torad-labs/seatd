import { expect, test } from "@seatd/host/_seated-tests";
import { POLL_MS, readerRig, timed } from "./_seat-reader-rig.ts";

/*
 * The daemon's seat reader when starting another reader keeps failing (10-hot-path-and-performance.md, Reading the
 * seats): each failed start backs the next off, and that wait is for a new reader alone, never for one already
 * running that is free again.
 */

/**
 * Failed starts of a second reader before the slow seat's file is let go: the fourth backs the next start off by 2 s,
 * and the four come within about 2.3 s, well inside the 5 s after which the reader on the slow seat is taken as stuck.
 */
const FAILED_STARTS = 4;
/** Far under the 2 s backoff the last failed start set: a reader that is free again is sent the waiting order at once. */
const FREED_WITHIN_MS = 1000;
const TEST_MS = 30_000;

test(
  "a reader free again is sent the orders waiting for it at once, while starting another one keeps failing and backs off",
  async () => {
    const rig = readerRig("never");
    try {
      expect(await rig.readFast()).toBeDefined();
      rig.failStarts();
      const stuck = rig.readSlow();
      // The fast seat is asked once the slow read went to the only reader, so it waits behind that read and is handed
      // on to a new reader, which cannot start: asked in the same turn, both would go out together, the fast first.
      await Bun.sleep(POLL_MS);
      const fast = timed(rig.readFast);
      while (rig.failedStarts() < FAILED_STARTS) {
        await Bun.sleep(POLL_MS);
      }
      const freedAt = performance.now();
      rig.answerSlow();
      const { value } = await fast;
      expect(value).toBeDefined();
      expect(performance.now() - freedAt).toBeLessThan(FREED_WITHIN_MS);
      expect(await stuck).toBeDefined();
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);
