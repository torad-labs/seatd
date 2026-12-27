import type { SeatName } from "#kernel/seat-name.ts";

/*
 * Whoever waits for a pipe seat's launcher to ask for input again. A launcher that is starting, reconnecting or putting
 * a line in asks seconds later, and only then says what it can do.
 */

interface NextAsk {
  /** Resolves true once the launcher asks, false when the owner, caller or daemon leaves. */
  until(seat: SeatName, connectionLost?: AbortSignal): Promise<boolean>;
  /** Answers everyone waiting on the seat: its launcher asked, or its process ended. */
  settle(seat: SeatName, hasAsked: boolean): void;
}

function createNextAsk(quiesced: AbortSignal): NextAsk {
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
    until: (seat: SeatName, connectionLost?: AbortSignal): Promise<boolean> =>
      new Promise((resolve) => {
        if (quiesced.aborted || connectionLost?.aborted === true) {
          resolve(false);
          return;
        }
        const waiters = waiting.get(seat) ?? new Set();
        waiting.set(seat, waiters);
        const cancelled = (): void => answer(false);
        const answer = (hasAsked: boolean): void => {
          connectionLost?.removeEventListener("abort", cancelled);
          waiters.delete(answer);
          if (waiters.size === 0 && waiting.get(seat) === waiters) {
            waiting.delete(seat);
          }
          resolve(hasAsked);
        };
        waiters.add(answer);
        connectionLost?.addEventListener("abort", cancelled, { once: true });
      }),
    settle,
  };
}

export type { NextAsk };
export { createNextAsk };
