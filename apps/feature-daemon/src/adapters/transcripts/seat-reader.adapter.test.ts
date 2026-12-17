import { expect, test } from "bun:test";
import { FAST, type Scene, SLOW, sceneOf } from "./_seat-reader-scene.ts";
import { nextPause } from "./seat-reader-pause.policy.ts";

/*
 * The daemon's seat reader beside two seats, one read at once and one whose files are slow or never answer
 * (10-hot-path-and-performance.md, A seat whose files do not answer). The readers are scripted and the clock is
 * the test's: a slow file answers when the test says, taking the time it says, so no machine's speed can change what
 * these tests see.
 */

/** How many asks of the slow seat the test makes before its next read has begun. */
const ASKS_PER_ROUND = 4;
/** How many reads of the slow seat the asks are spread over. */
const ROUNDS = 8;
/** The 2 s the fast seat's reads must not be held back past while the slow seat's read is on. */
const FAST_WITHIN_MS = 2000;
/** What a read the reader answers at once takes. */
const QUICK_MS = 5;
/** What a slow read takes: long, and still inside the reader's 2 s. */
const SLOW_READ_MS = 1300;
/** The reader's 2 s: a read that took longer pauses its seat, one that took exactly this long does not. */
const READ_LIMIT_MS = 2000;
/** Far past the 5 s after which a reader that answers nothing is taken as stuck. */
const STUCK_WITHIN_MS = 10_000;
/** Failed starts of another reader before the slow read ends, each backing the next start off further. */
const FAILED_STARTS = 4;

async function asksAnswered(asks: readonly Promise<unknown>[]): Promise<boolean> {
  const answers = await Promise.all(asks);
  return answers.every((answer) => answer !== undefined);
}

/** Asks the fast seat once, and answers it from the reader that is free of the slow seat's read. */
function fastAnsweredMeanwhile(scene: Scene): Promise<unknown> {
  const answered = scene.askFast();
  scene.advanceUntil(() => scene.readerOn(FAST) !== undefined, FAST_WITHIN_MS);
  scene.answer(FAST, QUICK_MS);
  return answered;
}

test("a seat whose files are slow, asked again and again, holds another seat's reads back under 2 s and is read once at a time", async () => {
  const scene = sceneOf();
  const slowAsks: Promise<unknown>[] = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    for (let ask = 0; ask < ASKS_PER_ROUND; ask += 1) {
      slowAsks.push(scene.askSlow());
    }
    scene.settle();
    // The slow read has begun on one reader, and the fast seat's reads are asked while it is on it.
    expect(scene.holdersOf(SLOW)).toHaveLength(1);
    for (let ask = 0; ask < ASKS_PER_ROUND; ask += 1) {
      expect(await fastAnsweredMeanwhile(scene)).toBeDefined();
      expect(scene.holdersOf(SLOW)).toHaveLength(1);
    }
    scene.answer(SLOW, SLOW_READ_MS);
    scene.drain();
    scene.settle();
  }
  expect(await asksAnswered(slowAsks)).toBe(true);
  // Every round's asks joined one read: the file was read once for each, never once for each ask.
  expect(scene.sentOf(SLOW)).toBe(ROUNDS);
  expect(scene.pausedSeats()).toEqual([]);
  await scene.close();
});

test("a seat whose files never answer holds another seat's reads back under 2 s, and is not read for a while once its reader is ended", async () => {
  const scene = sceneOf();
  const first = scene.askFast();
  scene.settle();
  scene.answer(FAST, QUICK_MS);
  expect(await first).toBeDefined();
  const stuck = scene.askSlow();
  scene.settle();
  expect(await fastAnsweredMeanwhile(scene)).toBeDefined();
  scene.advanceUntil(() => scene.pausedSeats().length > 0, STUCK_WITHIN_MS);
  expect(await stuck).toBeUndefined();
  expect(scene.pausedSeats()).toEqual(["slow"]);
  expect(scene.readers.started[0]?.isKilled()).toBe(true);
  // A paused seat is answered at once, with no reader asked and no time passing.
  const askedAt = scene.clock.monotonicMs();
  const sentBefore = scene.sentOf(SLOW);
  expect(await scene.askSlow()).toBeUndefined();
  expect(scene.clock.monotonicMs()).toBe(askedAt);
  expect(scene.sentOf(SLOW)).toBe(sentBefore);
  // Once its pause is over it is read again.
  scene.clock.advance(nextPause(undefined, 0).pauseMs);
  const again = scene.askSlow();
  scene.settle();
  scene.answer(SLOW, QUICK_MS);
  expect(await again).toBeDefined();
  await scene.close();
});

test("a seat whose files are slow is read by one reader at a time, from the first moments of its read", async () => {
  const scene = sceneOf();
  // Two readers are running and free: one was held by the slow seat's first read, and the fast seat went to the other.
  const warm = scene.askSlow();
  scene.settle();
  expect(await fastAnsweredMeanwhile(scene)).toBeDefined();
  scene.answer(SLOW, QUICK_MS);
  scene.drain();
  expect(await warm).toBeDefined();
  const sentBefore = scene.sentOf(SLOW);
  const first = scene.askSlow();
  scene.settle();
  const second = scene.askSlow();
  scene.settle();
  // The second ask waits for the first read, though another reader is free: two readers on one file share its answer.
  expect(scene.holdersOf(SLOW)).toHaveLength(1);
  expect(scene.sentOf(SLOW) - sentBefore).toBe(1);
  scene.answer(SLOW, QUICK_MS);
  scene.settle();
  expect(scene.sentOf(SLOW) - sentBefore).toBe(2);
  scene.answer(SLOW, QUICK_MS);
  expect(await asksAnswered([first, second])).toBe(true);
  await scene.close();
});

test("a reader free again is sent the orders waiting for it at once, while starting another one keeps failing and backs off", async () => {
  const scene = sceneOf();
  const warm = scene.askFast();
  scene.settle();
  scene.answer(FAST, QUICK_MS);
  expect(await warm).toBeDefined();
  scene.readers.failStarts();
  const stuck = scene.askSlow();
  scene.settle();
  // The fast seat is asked behind the slow read on the only reader, is handed on to a new reader, and none can start.
  const fast = scene.askFast();
  scene.advanceUntil(() => scene.startsFailed() >= FAILED_STARTS, STUCK_WITHIN_MS);
  const freedAt = scene.clock.monotonicMs();
  scene.answer(SLOW, QUICK_MS);
  scene.settle();
  // The last failed start set a wait of seconds for the next one; the reader that is free is sent the order now.
  expect(scene.clock.monotonicMs()).toBe(freedAt);
  expect(scene.readerOn(FAST)).toBeDefined();
  scene.answer(FAST, QUICK_MS);
  expect(await fast).toBeDefined();
  expect(await stuck).toBeDefined();
  await scene.close();
});

test("a read that took the reader's 2 s is not charged to its seat, and one that took longer pauses it", async () => {
  const scene = sceneOf();
  const inTime = scene.askSlow();
  scene.settle();
  scene.answer(SLOW, READ_LIMIT_MS);
  expect(await inTime).toBeDefined();
  expect(scene.pausedSeats()).toEqual([]);
  const late = scene.askSlow();
  scene.settle();
  scene.answer(SLOW, READ_LIMIT_MS + 1);
  expect(await late).toBeDefined();
  expect(scene.pausedSeats()).toEqual(["slow"]);
  expect(await scene.askSlow()).toBeUndefined();
  await scene.close();
});
