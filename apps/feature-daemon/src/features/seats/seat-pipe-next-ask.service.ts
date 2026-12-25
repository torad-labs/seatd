import type { Clock } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * Whoever waits for a pipe seat's launcher to ask for input again. A launcher that is starting, reconnecting or putting
 * a line in asks seconds later, and only then says what it can do.
 */

interface NextAsk {
  /** Resolves true once the launcher asks, or false once the seat's process ends or `withinMs` passes without one. */
  until(seat: SeatName, withinMs: number): Promise<boolean>;
  /** Answers everyone waiting on the seat: its launcher asked, or its process ended. */
  settle(seat: SeatName, hasAsked: boolean): void;
}

function createNextAsk(clock: Pick<Clock, "setTimer" | "clearTimer">): NextAsk {
  const waiting = new Map<SeatName, Set<(hasAsked: boolean) => void>>();
  return {
    until: (seat: SeatName, withinMs: number): Promise<boolean> =>
      new Promise((resolve) => {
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
    settle: (seat: SeatName, hasAsked: boolean): void => {
      const waiters = waiting.get(seat);
      waiting.delete(seat);
      for (const answer of waiters ?? []) {
        answer(hasAsked);
      }
    },
  };
}

export type { NextAsk };
export { createNextAsk };
