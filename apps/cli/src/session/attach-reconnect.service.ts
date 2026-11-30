import { WRITE_ENCODING } from "@seatd/protocol/capabilities";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import { type AttachEnd, attachLost, DETACHED, detailOf, SEAT_GONE } from "./attach-end.policy.ts";
import { restoreTerminal, startRealTimer } from "./attach-session.service.ts";
import { DetachGate, detachChordName } from "./detach-gate.policy.ts";
import { chooseInputCodec } from "./input-codec.policy.ts";

/** One try that did not attach, and so how the next one is paced. */
type FailedAttempt<T> = Exclude<ReattachAttempt<T>, { readonly kind: "attached" }>;

/** Where the tries stand: how long the next wait is, and since when the daemon has not known the seat. */
interface TryState {
  readonly delayMs: number;
  readonly unknownForMs: number | undefined;
}

/** How a real attach paces its tries. */
const RECONNECT_TIMING: ReconnectTiming = Object.freeze({
  firstDelayMs: 250,
  maxDelayMs: 1000,
  seatGoneAfterMs: 10_000,
});
const CLOSED_LISTENER_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "ENOTTY",
  "EIO",
  "EPIPE",
  "ENXIO",
  "ENODEV",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
]);

function isClosedListenerError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return CLOSED_LISTENER_CODES.has(error.code);
  }
  return false;
}

/** The line the terminal shows while the attach reconnects. */
function reconnectingLine(about: {
  readonly seat: string;
  readonly detail: string;
  readonly prefixChar: string;
}): string {
  return (
    `[seatd went away (${about.detail}); reconnecting to seat ${about.seat} by itself. ` +
    `Keys typed until it is back are dropped; ${detachChordName(about.prefixChar)} detaches.]`
  );
}

/**
 * The time between a daemon going away under an attach and the attach being back on its seat. The
 * terminal stays in raw mode with the seat's modes already put back: every key is read and dropped, so
 * nothing typed now reaches the seat later, and the detach chord still detaches.
 */
class Reconnect<T> {
  private readonly options: ReconnectOptions<T>;
  private readonly timing: ReconnectTiming;
  private readonly gate: DetachGate;
  private readonly read = chooseInputCodec([WRITE_ENCODING.latin1]).read;
  private readonly disposers: Array<() => void> = [];
  private readonly ending = Promise.withResolvers<ReconnectOutcome<T>>();
  private outcome: ReconnectOutcome<T> | undefined;
  private lastRefusal: string | undefined;

  constructor(options: ReconnectOptions<T>) {
    this.options = options;
    this.timing = options.timing ?? RECONNECT_TIMING;
    this.gate = new DetachGate(options.prefixChar);
  }

  async run(): Promise<ReconnectOutcome<T>> {
    const { tty, seat, detail, prefixChar } = this.options;
    this.disposers.push(tty.onDetachSignal(() => this.settle({ kind: "ended", end: DETACHED })));
    this.disposers.push(tty.onInput((bytes) => this.onKeys(bytes)));
    tty.enterRawMode();
    tty.writeNotice(reconnectingLine({ seat, detail, prefixChar }));
    void this.tryAgain({ delayMs: this.timing.firstDelayMs, unknownForMs: undefined }).catch(
      (error: unknown): void => {
        this.settle({ kind: "ended", end: attachLost(detailOf(error)) });
      },
    );
    const outcome = await this.ending.promise;
    if (outcome.kind === "ended") {
      // Notices are all that was drawn since the session put the terminal back; this is its last write.
      await restoreTerminal(tty);
    }
    return outcome;
  }

  /** Every key is dropped. Only the detach chord does anything. */
  private onKeys(bytes: Uint8Array): void {
    if (this.gate.accept(this.read(bytes)).shouldDetach) {
      this.settle({ kind: "ended", end: DETACHED });
    }
  }

  /** One try, then the wait before the next, until the attach is back or has ended. */
  private async tryAgain(state: TryState): Promise<void> {
    const attempt = await this.options.attempt();
    if (this.outcome !== undefined) {
      if (attempt.kind === "attached") {
        this.options.discard(attempt.value);
      }
      return;
    }
    if (attempt.kind === "attached") {
      this.settle({ kind: "back", value: attempt.value });
      return;
    }
    const unknownForMs = this.unknownFor(attempt, state);
    if (unknownForMs !== undefined && unknownForMs > this.timing.seatGoneAfterMs) {
      this.settle({ kind: "ended", end: SEAT_GONE });
      return;
    }
    await this.wait(state.delayMs);
    if (this.outcome === undefined) {
      await this.tryAgain({ delayMs: Math.min(state.delayMs * 2, this.timing.maxDelayMs), unknownForMs });
    }
  }

  /** How long the daemon will have not known the seat once this wait is over, or undefined while it does. */
  private unknownFor(attempt: FailedAttempt<T>, state: TryState): number | undefined {
    if (attempt.kind === "seat-unknown") {
      return (state.unknownForMs ?? 0) + state.delayMs;
    }
    this.sayRefusal(attempt);
    return undefined;
  }

  /** A daemon that answers and refuses is said once per reason, so the operator sees why it is not back yet. */
  private sayRefusal(attempt: Extract<FailedAttempt<T>, { readonly kind: "unavailable" }>): void {
    if (!attempt.isRefusal || attempt.reason === this.lastRefusal) {
      return;
    }
    this.lastRefusal = attempt.reason;
    this.options.tty.writeNotice(`[still reconnecting to seat ${this.options.seat}: ${attempt.reason}]`);
  }

  private wait(milliseconds: number): Promise<void> {
    const waited = Promise.withResolvers<void>();
    const cancel = startRealTimer(milliseconds, waited.resolve);
    return Promise.race([waited.promise, this.ending.promise.then(() => undefined)]).finally(cancel);
  }

  private settle(outcome: ReconnectOutcome<T>): void {
    if (this.outcome !== undefined) {
      return;
    }
    this.outcome = outcome;
    this.gate.close();
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch (error: unknown) {
        if (!isClosedListenerError(error)) {
          this.options.tty.writeNotice(`attach: listener cleanup failed: ${detailOf(error)}`);
        }
      }
    }
    this.ending.resolve(outcome);
  }
}

/**
 * What one try at attaching to the seat again came to. `unavailable` is a daemon that is not there yet,
 * or not answering, or refusing for a reason that may pass; `seat-unknown` is a daemon that answers and
 * does not know the seat.
 */
export type ReattachAttempt<T> =
  | { readonly kind: "attached"; readonly value: T }
  | { readonly kind: "unavailable"; readonly reason: string; readonly isRefusal: boolean }
  | { readonly kind: "seat-unknown" };

/** The attach came back to its seat, with what the try opened, or it ended while it was trying. */
export type ReconnectOutcome<T> =
  | { readonly kind: "back"; readonly value: T }
  | { readonly kind: "ended"; readonly end: AttachEnd };

/** How often the attach tries, and how long a daemon must not know the seat before the seat counts as gone. */
export interface ReconnectTiming {
  readonly firstDelayMs: number;
  readonly maxDelayMs: number;
  /**
   * A daemon that has just started answers before it has taken its seats back from the terminal holder,
   * and in that moment it does not know any of them. Only a seat it still does not know after this long
   * is gone.
   */
  readonly seatGoneAfterMs: number;
}

export interface ReconnectOptions<T> {
  readonly seat: string;
  /** The operator's terminal, still in raw mode from the session the daemon went away under. */
  readonly tty: TtyPort;
  readonly prefixChar: string;
  /** Why the connection ended, as the session found it. */
  readonly detail: string;
  readonly timing?: ReconnectTiming | undefined;
  /** One try at connecting and attaching to the seat again, as a fresh attach would. */
  attempt(): Promise<ReattachAttempt<T>>;
  /** Closes what a try opened that came back after the attach had already ended. */
  discard(value: T): void;
}

/**
 * Waits out a daemon that went away under an attach, and attaches to the same seat again once it is back.
 * It ends instead on the detach chord or a signal that stops the process, both a detach, and when the
 * daemon that came back still does not know the seat after `seatGoneAfterMs`. The caller leaves raw mode.
 */
export function reconnectToSeat<T>(options: ReconnectOptions<T>): Promise<ReconnectOutcome<T>> {
  return new Reconnect(options).run();
}
