import type { Clock } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * Whoever waits for a pipe seat's launcher to ask for input again. A launcher that is starting, reconnecting or putting
 * a line in asks seconds later, and only then says what it can do.
 */

interface NextAsk {
  /** Resolves true once the launcher asks, or false once the seat's process ends, `withinMs` passes or the quiesce comes. */
  until(seat: SeatName, withinMs: number): Promise<boolean>;
  /** Answers everyone waiting on the seat: its launcher asked, or its process ended. */
  settle(seat: SeatName, hasAsked: boolean): void;
}

function createNextAsk(clock: Pick<Clock, "setTimer" | "clearTimer">, quiesced: AbortSignal): NextAsk {
  const waiting = new Map<SeatName, Set<(hasAsked: boolean) => void>>();
  const settle = (seat: SeatName, hasAsked: boolean): void => {
    const waiters = waiting.get(seat);
    waiting.delete(seat);
    for (const answer of waiters ?? []) {
      answer(hasAsked);
    }
  };
  const settleAll = (): void => {
    for (const seat of [...waiting.keys()]) {
      settle(seat, false);
    }
  };
  quiesced.addEventListener("abort", settleAll, { once: true });
  return {
    until: (seat: SeatName, withinMs: number): Promise<boolean> =>
      new Promise((resolve) => {
        if (quiesced.aborted) {
          resolve(false);
          return;
        }
        const waiters = waiting.get(seat) ?? new Set();
        waiting.set(seat, waiters);
        const timer = clock.setTimer(withinMs, () => answer(false));
        const answer = (hasAsked: boolean): void => {
          clock.clearTimer(timer);
          waiters.delete(answer);
          resolve(hasAsked);
        };
        waiters.add(answer);
      }),
    settle,
  };
}

export type { NextAsk };
export { createNextAsk };
