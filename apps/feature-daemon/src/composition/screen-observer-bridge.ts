import type { ScreenService } from "#features/screen/screen.service.ts";
import type { ScreenHash, WaitFailure as ScreenWaitFailure } from "#features/screen/screen.types.ts";
import { readInputLine } from "#features/submit/input-line.policy.ts";
import type { ScreenObserver, WaitFailure, WaitOptions } from "#features/submit/screen-observer.port.ts";
import type { InputCells, InputLine, SeatGone } from "#features/submit/submit.types.ts";
import type { InputBox, InputComposer } from "#kernel/input-box.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** How long one screen wait slice lasts before the abort signal is re-read. */
const WAIT_SLICE_MS = 100;

type AbortOutcome<T> = { readonly kind: "settled"; readonly result: T } | { readonly kind: "aborted" };

/** What one slice of the wait decided: the wait is over, or it goes on from the hash the slice saw. */
type SliceVerdict =
  | { readonly kind: "finished"; readonly result: Result<ScreenHash, WaitFailure> }
  | { readonly kind: "again"; readonly sinceHash: ScreenHash };

/**
 * Settles with the wait or the moment the signal fires, whichever comes first. The losing wait
 * is not cancelled (the screen service has no such lever); it settles on its own timer and its
 * answer is dropped.
 */
function raceAbort<T>(
  waiting: Promise<T>,
  signal: AbortSignal,
  onFailure: (error: unknown) => void,
): Promise<AbortOutcome<T>> {
  if (signal.aborted) {
    return Promise.resolve({ kind: "aborted" });
  }
  return new Promise<AbortOutcome<T>>((resolve) => {
    let isSettled = false;
    const settle = (outcome: AbortOutcome<T>): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => settle({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    void waiting.then(
      (result: T): void => settle({ kind: "settled", result }),
      (error: unknown): void => {
        // The screen wait answers with Results and never rejects. A rejection here is a defect
        // below the seam; log it and answer as an abort so submit's poll tick judges the seat's state.
        onFailure(error);
        settle({ kind: "aborted" });
      },
    );
  });
}

/**
 * What a slice that settled means. A slice that answers a hash is the change, once the wait knows
 * the hash it is waiting to move from; a timeout on a hash that has moved means the pump raced the
 * deadline, and answers as the change it is.
 */
function judgeSlice(
  waited: Result<ScreenHash, ScreenWaitFailure>,
  sinceHash: ScreenHash | undefined,
  seat: SeatName,
): SliceVerdict {
  if (waited.ok) {
    if (sinceHash === undefined) {
      // The first leg only learns the current hash; equality with it is what "changed" means.
      return { kind: "again", sinceHash: waited.value };
    }
    return { kind: "finished", result: ok(waited.value) };
  }
  if (waited.error.kind === "noScreen") {
    return { kind: "finished", result: err({ kind: "seatGone", seat }) };
  }
  if (sinceHash !== undefined && waited.error.hash !== sinceHash) {
    return { kind: "finished", result: ok(waited.error.hash) };
  }
  return { kind: "again", sinceHash: waited.error.hash };
}

async function waitForChange(
  screens: ScreenService,
  seat: SeatName,
  options: WaitOptions,
  logger: Logger | undefined,
): Promise<Result<ScreenHash, WaitFailure>> {
  let sinceHash: ScreenHash | undefined;
  while (!options.signal.aborted) {
    // Each slice waits on the hash the one before it saw, so the slices cannot run together.
    const outcome = await raceAbort(
      screens.waitForChange(seat, { sinceHash, timeoutMs: WAIT_SLICE_MS }),
      options.signal,
      (error: unknown): void => {
        logger?.error("screen waitForChange rejected unexpectedly", { seat, error });
      },
    );
    if (outcome.kind === "aborted") {
      break;
    }
    const verdict = judgeSlice(outcome.result, sinceHash, seat);
    if (verdict.kind === "finished") {
      return verdict.result;
    }
    ({ sinceHash } = verdict);
  }
  return err({ kind: "cancelled" });
}

/**
 * What the observer is built from: the screen service, the input box each seat's harness draws, and the
 * composer its screen-state rules mark when it draws none.
 */
export interface ScreenObserverBridgeDeps {
  readonly screens: ScreenService;
  readonly logger?: Logger | undefined;
  boxOf(seat: SeatName): InputBox | undefined;
  composerOf(seat: SeatName): InputComposer | undefined;
}

/**
 * Submit's view of the screen service. The wait differs across the seam: submit owns time and
 * cancels through an abort signal, while the screen service waits against a hash and a deadline.
 * The bridge waits in short slices: a slice that times out with the hash unmoved is retried
 * unless the signal has fired, a slice that times out on a moved hash means the pump raced the
 * deadline and answers as the change it is. An aborted wait leaves one slice behind in the screen
 * service, which settles itself against the entry when its timer fires. The input line is read
 * inside the box the seat's harness profile draws, else in the composer its screen-state rules mark,
 * or from the whole frame when it describes neither.
 */
export function createScreenObserverBridge(deps: ScreenObserverBridgeDeps): ScreenObserver {
  const { screens } = deps;
  return {
    readInputLine: (seat: SeatName): Result<InputLine, SeatGone> => {
      const frame = screens.readFrame(seat);
      if (!frame.ok) {
        return err({ kind: "seatGone", seat });
      }
      // Read in the same turn as the frame, with no feed between them, so the cells are the frame's own.
      const readCells = (): InputCells => {
        const cells = screens.readCells(seat);
        if (cells.ok) {
          return cells.value;
        }
        return [];
      };
      return ok(
        readInputLine(frame.value.frame, {
          readCells,
          box: deps.boxOf(seat),
          composer: deps.composerOf(seat),
        }),
      );
    },
    readHash: (seat: SeatName): Result<ScreenHash, SeatGone> => {
      const frame = screens.readFrame(seat);
      if (frame.ok) {
        return ok(frame.value.hash);
      }
      return err({ kind: "seatGone", seat });
    },
    waitForChange: (seat: SeatName, options: WaitOptions): Promise<Result<ScreenHash, WaitFailure>> =>
      waitForChange(screens, seat, options, deps.logger),
  };
}
