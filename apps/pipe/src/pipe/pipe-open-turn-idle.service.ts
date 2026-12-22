import { isLedgerOpen, type Ledger } from "./pipe-open-turn-inputs.service.ts";

/** Who waits for a seat's turn to end, and whose turn it is: the running program's, or its predecessor's last lines. */
interface IdleWatch {
  readonly idleWaiters: Set<() => void>;
  readonly running: Ledger;
  readonly reading: Ledger;
}

function isWatchTurnOpen(state: IdleWatch): boolean {
  return isLedgerOpen(state.running) || isLedgerOpen(state.reading);
}

function notifyWatchIdle(state: IdleWatch): void {
  if (state.idleWaiters.size === 0 || isWatchTurnOpen(state)) {
    return;
  }
  for (const wake of [...state.idleWaiters]) {
    state.idleWaiters.delete(wake);
    wake();
  }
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
      if (state.idleWaiters.delete(wake)) {
        resolve(false);
      }
    };
    const wake = (): void => {
      signal?.removeEventListener("abort", giveUp);
      resolve(true);
    };
    state.idleWaiters.add(wake);
    signal?.addEventListener("abort", giveUp, { once: true });
  });
}

export { isWatchTurnOpen, notifyWatchIdle, waitForIdle };
