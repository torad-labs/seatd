import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenObserver, WaitFailure, WaitOptions } from "./screen-observer.port.ts";
import type { InputLine, ScreenHash, SeatGone } from "./submit.types.ts";

interface SeatScreen {
  inputLine: InputLine;
  hash: ScreenHash;
  readonly waiters: Set<(outcome: Result<ScreenHash, WaitFailure>) => void>;
}

function wake(screen: SeatScreen, outcome: Result<ScreenHash, WaitFailure>): void {
  const waiters = [...screen.waiters];
  screen.waiters.clear();
  for (const settle of waiters) {
    settle(outcome);
  }
}

function waitForScreenChange(
  screens: ReadonlyMap<SeatName, SeatScreen>,
  seat: SeatName,
  signal: AbortSignal,
): Promise<Result<ScreenHash, WaitFailure>> {
  const screen = screens.get(seat);
  if (screen === undefined) {
    return Promise.resolve(err({ kind: "seatGone", seat }));
  }
  if (signal.aborted) {
    return Promise.resolve(err({ kind: "cancelled" }));
  }
  return new Promise<Result<ScreenHash, WaitFailure>>((resolve) => {
    const settle = (outcome: Result<ScreenHash, WaitFailure>): void => {
      screen.waiters.delete(settle);
      signal.removeEventListener("abort", cancel);
      resolve(outcome);
    };
    const cancel = (): void => settle(err({ kind: "cancelled" }));
    screen.waiters.add(settle);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** In-memory seat screens, reduced to the input line. Each change bumps the hash and wakes every waiter. */
export interface ScreenObserverMemory extends ScreenObserver {
  /** Shows a new input line, opening the seat's screen when it has none. */
  show(seat: SeatName, inputLine: InputLine): void;
  /** Changes the input line without waking anyone, as a missed change notice would. */
  showQuietly(seat: SeatName, inputLine: InputLine): void;
  /** Closes the seat's screen; waiters learn the seat is gone. */
  removeSeat(seat: SeatName): void;
}

export function createScreenObserverMemory(): ScreenObserverMemory {
  const screens = new Map<SeatName, SeatScreen>();
  let nextHash = 1;

  function change(seat: SeatName, inputLine: InputLine): SeatScreen {
    const hash = nextHash;
    nextHash += 1;
    const existing = screens.get(seat);
    if (existing === undefined) {
      const opened: SeatScreen = { inputLine, hash, waiters: new Set() };
      screens.set(seat, opened);
      return opened;
    }
    existing.inputLine = inputLine;
    existing.hash = hash;
    return existing;
  }

  return {
    readInputLine(seat: SeatName): Result<InputLine, SeatGone> {
      const screen = screens.get(seat);
      if (screen === undefined) {
        return err({ kind: "seatGone", seat });
      }
      return ok(screen.inputLine);
    },
    readHash(seat: SeatName): Result<ScreenHash, SeatGone> {
      const screen = screens.get(seat);
      if (screen === undefined) {
        return err({ kind: "seatGone", seat });
      }
      return ok(screen.hash);
    },
    waitForChange(seat: SeatName, { signal }: WaitOptions): Promise<Result<ScreenHash, WaitFailure>> {
      return waitForScreenChange(screens, seat, signal);
    },
    show(seat: SeatName, inputLine: InputLine): void {
      const screen = change(seat, inputLine);
      wake(screen, ok(screen.hash));
    },
    showQuietly(seat: SeatName, inputLine: InputLine): void {
      change(seat, inputLine);
    },
    removeSeat(seat: SeatName): void {
      const screen = screens.get(seat);
      if (screen === undefined) {
        return;
      }
      screens.delete(seat);
      wake(screen, err({ kind: "seatGone", seat }));
    },
  };
}
