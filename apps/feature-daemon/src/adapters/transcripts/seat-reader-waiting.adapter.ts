import type { ReaderAnswer, SeatOrder } from "./seat-reader.types.ts";
import type { Pending, ReaderState } from "./seat-reader-state.types.ts";

/*
 * The orders waiting for the daemon's seat reader (seat-reader.adapter.ts). An order asked while the same one waits,
 * queued or sent behind the one the reader is on, joins it and takes its answer: that read has not begun, so it is
 * still made after the order was asked. The reader so holds at most one waiting order of each read of a seat however
 * often it is asked for, and a seat whose reads are slow cannot fill the reader with its own and hold every other
 * seat's behind them (10-hot-path-and-performance.md, A seat whose files do not answer).
 */

type Settle = (answer: ReaderAnswer | undefined) => void;

/** The order the same as the one keyed `key` that waits and has not begun, if any. */
function notBegunLike(state: ReaderState, key: string): Pending | undefined {
  const queued = state.queued.find((pending) => pending.key === key);
  if (queued !== undefined) {
    return queued;
  }
  for (const reader of state.readers) {
    const behind = reader.sent.slice(1).find((pending) => pending.key === key && pending.owner === reader);
    if (behind !== undefined) {
      return behind;
    }
  }
  return undefined;
}

/** Queues the order for the reader, or joins the same one that waits; `settle` is given its answer either way. */
function queueOrJoin(state: ReaderState, order: SeatOrder, settle: Settle): void {
  const key = JSON.stringify(order);
  const waiting = notBegunLike(state, key);
  if (waiting !== undefined) {
    waiting.waiters.push(settle);
    return;
  }
  const waiters = [settle];
  state.queued.push({
    order,
    key,
    waiters,
    owner: undefined,
    settle: (answer: ReaderAnswer | undefined): void => {
      for (const waiter of waiters.splice(0)) {
        waiter(answer);
      }
    },
  });
}

export { queueOrJoin };
