import { expect, test } from "@seatd/host/_seated-tests";
import { readerRig, timed } from "./_seat-reader-rig.ts";

/*
 * The daemon's seat reader, the daemon's own build started as the daemon starts it, beside two seats: one whose
 * processes the reader reads from the host at once, and one whose process record is a pipe the test answers only
 * after a while, or never (10-hot-path-and-performance.md, A seat whose files do not answer). The reader reads the
 * host as the daemon does, so the slow file is the one a seat's harness writes, which the reader opens for each
 * transcript order that asks for the seat's record. Each test stands its own, since the tests of this file run at once.
 */

/** How many asks of the slow seat the test makes between each open of its file. */
const ASKS_PER_OPEN = 4;
/** How many opens of the slow seat's file the asks are spread over: the window ends by this count, never a clock. */
const ASK_OPENS = 8;
/** The item's 2 s: far shorter than the slow seat's reads would add up to one after another. */
const FAST_WITHIN_MS = 2000;
/** Far under the 5 s a reader is given on one order: the others go to another reader once it is held. */
const HANDED_WITHIN_MS = 2000;
const PAUSED_WITHIN_MS = 200;
const TEST_MS = 30_000;

test(
  "a seat whose files are slow, asked again and again, holds another seat's reads back under 2 s and is read once at a time",
  async () => {
    const rig = readerRig("slow");
    try {
      const servedBefore = await rig.served();
      const slowAsks: Promise<unknown>[] = [];
      const fastTimes: number[] = [];
      const fastAnswers: unknown[] = [];
      let opens = await rig.opens();
      // The asks run until the file has answered ASK_OPENS opens, not until a clock says so. Each round asks
      // ASKS_PER_OPEN times before the seat's next read has begun, so those asks wait and join it, and then reads
      // the fast seat while the slow reader is on that read. Waiting on the file's own count, never a sleep, is
      // what makes the last ask's place in the window exact however loaded the machine is.
      for (let round = 0; round < ASK_OPENS; round += 1) {
        for (let ask = 0; ask < ASKS_PER_OPEN; ask += 1) {
          slowAsks.push(rig.readSlow());
        }
        // The file has answered one more open: the slow reader is on its read, so the fast seat's reads asked now
        // are what that read must not hold back.
        opens = await rig.awaitOpens(opens + 1);
        for (let ask = 0; ask < ASKS_PER_OPEN; ask += 1) {
          const { ms, value } = await timed(rig.readFast);
          fastTimes.push(ms);
          fastAnswers.push(value);
        }
      }
      const slowAnswers = await Promise.all(slowAsks);
      // Every ask is answered before the rig closes, never lost after it.
      expect(fastAnswers.every((answer) => answer !== undefined)).toBe(true);
      expect(Math.max(...fastTimes)).toBeLessThan(FAST_WITHIN_MS);
      // Every ask of the slow seat is answered with what its record says, by far fewer reads than there were asks.
      expect(slowAnswers.every((answer) => answer !== undefined)).toBe(true);
      expect((await rig.served()) - servedBefore).toBeLessThan(slowAsks.length / 2);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);

test(
  "a seat whose files never answer holds another seat's reads back under 2 s, and is not read for a while once its reader is ended",
  async () => {
    const rig = readerRig("never");
    try {
      expect(await rig.readFast()).toBeDefined();
      const stuck = rig.readSlow();
      const { ms, value } = await timed(rig.readFast);
      expect(value).toBeDefined();
      expect(ms).toBeLessThan(HANDED_WITHIN_MS);
      expect(await stuck).toBeUndefined();
      const paused = await timed(rig.readSlow);
      expect(paused.value).toBeUndefined();
      expect(paused.ms).toBeLessThan(PAUSED_WITHIN_MS);
      const warned = rig.logger
        .lines()
        .filter((line) => line.level === "warn" && line.fields?.seat === "slow");
      expect(warned.length).toBeGreaterThan(0);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);

test(
  "a seat whose files are slow is read by one reader at a time, from the first moments of its read",
  async () => {
    const rig = readerRig("slow");
    try {
      const servedBefore = await rig.served();
      const opensBefore = await rig.opens();
      const first = rig.readSlow();
      // The file has answered the first of the read's two opens: the read has begun and no answer of it is out yet,
      // so another ask now is a read of its own rather than one that joins it. The file's own count decides that,
      // never a sleep that hopes the reader got there.
      await rig.awaitOpens(opensBefore + 1);
      const second = rig.readSlow();
      expect(await first).toBeDefined();
      expect(await second).toBeDefined();
      // Both reads' opens are answered and counted: two readers on the file would have shared its one answer.
      expect((await rig.awaitServed(servedBefore + 2)) - servedBefore).toBe(2);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);
