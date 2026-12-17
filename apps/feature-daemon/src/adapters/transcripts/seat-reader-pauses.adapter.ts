import type { SeatOrder } from "./seat-reader.types.ts";
import { isPausedAt, nextPause } from "./seat-reader-pause.policy.ts";
import type { Pending, ReaderState } from "./seat-reader-state.types.ts";

/*
 * The seats the daemon's seat reader leaves alone for a while (seat-reader.adapter.ts): one whose files took too
 * long to read, so its next reads would hold every other seat's behind them.
 */

function isPaused(state: ReaderState, seat: string): boolean {
  return isPausedAt(state.pauses.get(seat), state.deps.clock.monotonicMs());
}

function pauseSeat(state: ReaderState, order: SeatOrder, waitedMs: number): void {
  const pause = nextPause(state.pauses.get(order.seat), state.deps.clock.monotonicMs());
  state.pauses.set(order.seat, pause);
  state.deps.logger.warn(
    "a seat's files did not answer the seat reader in time; it is not read for a while",
    {
      seat: order.seat,
      read: order.kind,
      waitedMs,
      pauseMs: pause.pauseMs,
    },
  );
}

/** The orders of seats not paused, in order. Each order of a paused seat is answered at once with no evidence. */
function withoutPaused(state: ReaderState, orders: readonly Pending[]): Pending[] {
  const kept: Pending[] = [];
  for (const pending of orders) {
    if (isPaused(state, pending.order.seat)) {
      pending.settle(undefined);
    } else {
      kept.push(pending);
    }
  }
  return kept;
}

export { isPaused, pauseSeat, withoutPaused };
