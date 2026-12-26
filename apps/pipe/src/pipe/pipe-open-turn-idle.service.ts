import { isLedgerOpen, isLedgerStarted, type Ledger } from "./pipe-open-turn-inputs.service.ts";

/** Who waits for no turn to be open, and who for the program to say it runs none either, as one it began by itself. */
interface TurnWaiters {
  readonly idle: Set<() => void>;
  readonly still: Set<() => void>;
}

/** Who waits for a seat's turn to end, and whose turn it is: the running program's, or its predecessor's last lines. */
interface IdleWatch {
  readonly waiters: TurnWaiters;
  readonly running: Ledger;
  readonly reading: Ledger;
}

function isWatchTurnOpen(state: IdleWatch): boolean {
  return isLedgerOpen(state.running) || isLedgerOpen(state.reading);
}

function isWatchStill(state: IdleWatch): boolean {
  return !(isWatchTurnOpen(state) || isLedgerStarted(state.running) || isLedgerStarted(state.reading));
}

function wakeAll(waiters: Set<() => void>): void {
  for (const wake of [...waiters]) {
    waiters.delete(wake);
    wake();
  }
}

function notifyWatchIdle(state: IdleWatch): void {
  const { idle, still } = state.waiters;
  if (idle.size > 0 && !isWatchTurnOpen(state)) {
    wakeAll(idle);
  }
  if (still.size > 0 && isWatchStill(state)) {
    wakeAll(still);
  }
}

function waitForStill(state: IdleWatch): Promise<void> {
  if (isWatchStill(state)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    state.waiters.still.add(resolve);
  });
}

function waitForIdle(state: IdleWatch, signal: AbortSignal | undefined): Promise<boolean> {
  if (!isWatchTurnOpen(state)) {
    return Promise.resolve(true);
  }
  if (signal?.aborted === true) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const giveUp = (): void => {
      if (state.waiters.idle.delete(wake)) {
        resolve(false);
      }
    };
    const wake = (): void => {
      signal?.removeEventListener("abort", giveUp);
      resolve(true);
    };
    state.waiters.idle.add(wake);
    signal?.addEventListener("abort", giveUp, { once: true });
  });
}

export type { TurnWaiters };
export { isWatchTurnOpen, notifyWatchIdle, waitForIdle, waitForStill };
