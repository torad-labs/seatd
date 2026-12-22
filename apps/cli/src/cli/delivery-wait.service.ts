import { type ClientFailure, transportFailure } from "@seatd/client/client-failure";
import type { Result } from "@seatd/protocol/protocol-result";
import type { DeliveryState, DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";

/**
 * The states a wait can call final. `unknown` is not one: a state this build cannot name may be a final one or a
 * step on the way, so the wait treats the row as still moving and reads it again, as it does for `queued`.
 */
const TERMINAL_STATES: readonly DeliveryState[] = ["confirmed", "unverifiable", "failed"];

function canFollow(edges: WaitEdges, row: DeliveryStatusResult): boolean {
  return edges.change !== undefined && row.canWait !== false && row.state !== "unknown";
}

/**
 * One read, raced against `milliseconds`. The client gives a reply five minutes, longer than this wait's
 * own deadline, so a daemon that keeps its socket open and stops answering would otherwise hold the wait
 * past it.
 */
function readWithin(
  edges: WaitEdges,
  milliseconds: number,
  previous: DeliveryStatusResult | undefined,
  pollMs: number,
): Promise<Raced<Result<DeliveryStatusResult, ClientFailure>>> {
  if (previous && edges.change && canFollow(edges, previous)) {
    const changed = edges.change(previous.state, Math.max(0, Math.floor(milliseconds)));
    return raceWithin(changed, timerFor(edges.startTimer, milliseconds + pollMs));
  }
  return raceWithin(edges.read(), timerFor(edges.startTimer, Math.max(pollMs, milliseconds)));
}

/** What the wait comes to when a read timed out: the newest row read if there was one, or nothing at all. */
function timedOutOutcome(last: DeliveryStatusResult | undefined, deadlineMs: number): WaitOutcome {
  if (last === undefined) {
    return {
      kind: "unreadable",
      failure: transportFailure(
        `seatd did not answer the delivery status read within ${deadlineMs / MS_PER_SECOND} s`,
      ),
    };
  }
  return { kind: "unsettled", last };
}

/**
 * What the wait comes to when a read failed. The last row is what the caller is owed whenever one was read,
 * as at the deadline.
 */
function lostReadOutcome(last: DeliveryStatusResult | undefined, failure: ClientFailure): WaitOutcome {
  if (last === undefined) {
    return { kind: "unreadable", failure };
  }
  return { kind: "unsettled", last, lostRead: failure };
}

/** Milliseconds in a second, as the wait reports its times. */
export const MS_PER_SECOND = 1000;

/**
 * How long `sendMessage --wait` waits for a verdict (15-fleet-commands.md §7), counted from submission.
 * The daemon's own clock starts later: it holds a message for up to 20 s while the seat shows a modal
 * (§4.5), and only then pastes it. It accepts a transcript match for 180 s after the paste (§4.2), and its
 * pump runs once a second, backing off to 10 s while its cycles fail. So the wait covers the whole path,
 * 20 s of hold, 180 s of confirm window and 10 s for the pump and the submit, and the daemon has the last
 * word on every message it can still confirm.
 */
export const WAIT_DEADLINE_MS = 210_000;
/** How often the row is read. The daemon moves a row once a second, so faster would only repeat itself. */
export const WAIT_POLL_MS = 500;

export function isTerminalState(state: DeliveryState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** A timer one read is raced against. */
export interface WaitTimer {
  /** Resolves once the time runs out. */
  readonly expired: Promise<void>;
  /** Stops the timer, so none outlives the read it bounded. */
  stop(): void;
}

/** What a piece of work raced against a timer came to: its own value, or the time running out first. */
export type Raced<T> = { readonly kind: "answered"; readonly value: T } | { readonly kind: "timedOut" };

/** A real timer of `milliseconds`: the one every bounded wait of the CLI is raced against, unless a test brings its own. */
export function startRealTimer(milliseconds: number): WaitTimer {
  const expired = Promise.withResolvers<void>();
  const pending = setTimeout(expired.resolve, milliseconds);
  return { expired: expired.promise, stop: (): void => clearTimeout(pending) };
}

/** The timer that bounds one wait: the edges' own when they bring one, a real one otherwise. */
export function timerFor(
  startTimer: ((milliseconds: number) => WaitTimer) | undefined,
  milliseconds: number,
): WaitTimer {
  if (startTimer === undefined) {
    return startRealTimer(milliseconds);
  }
  return startTimer(milliseconds);
}

/**
 * `work` raced against `timer`, which is stopped however the race ends, so none outlives the wait it bounded. A
 * reply the client would give later is the caller's to drop, by closing the connection the work was on.
 */
export async function raceWithin<T>(work: Promise<T>, timer: WaitTimer): Promise<Raced<T>> {
  try {
    return await Promise.race([
      work.then((value: T): Raced<T> => ({ kind: "answered", value })),
      timer.expired.then((): Raced<T> => ({ kind: "timedOut" })),
    ]);
  } finally {
    timer.stop();
  }
}

/** The edges the wait stands on, so a test can supply its own clock. */
export interface WaitEdges {
  /** Reads the message's outbox row now. */
  read(): Promise<Result<DeliveryStatusResult, ClientFailure>>;
  /** A conditional read that wakes on a committed outbox transition. */
  change?(afterState: string, timeoutMs: number): Promise<Result<DeliveryStatusResult, ClientFailure>>;
  /** A monotonic time in milliseconds. */
  now(): number;
  sleep(milliseconds: number): Promise<void>;
  /** Starts the timer that bounds one read. Left out, it is a real one. */
  startTimer?(milliseconds: number): WaitTimer;
  /** Told each row a read answered, so a person can see the state the message has reached. */
  observe?(row: DeliveryStatusResult): void;
}

export type WaitOutcome =
  /** The row reached a terminal state. */
  | { readonly kind: "settled"; readonly row: DeliveryStatusResult }
  /**
   * The row did not settle: the deadline passed with it still moving, or with the daemon no longer
   * answering, or a read failed after an earlier one had been answered. `last` is the newest row read.
   * `lostRead` is the failure of the read that ended the wait early, and is left out when the deadline did.
   */
  | {
      readonly kind: "unsettled";
      readonly last: DeliveryStatusResult;
      readonly lostRead?: ClientFailure;
    }
  /**
   * No read was ever answered, so there is no row to report, only the receipt: the first read failed, or the
   * daemon never answered one before the deadline.
   */
  | { readonly kind: "unreadable"; readonly failure: ClientFailure };

/**
 * Reads the row until it is terminal or the deadline passes. Every read is raced against the time left,
 * so the deadline holds even when the daemon stops answering. The row is always read once more at the
 * deadline, with one poll's time to answer, so a message that settled during the last sleep is not
 * reported as unsettled. A read that loses its race is never followed by another on the connection, so its
 * late reply cannot be taken for a later request's.
 */
export async function waitForVerdict(input: {
  readonly edges: WaitEdges;
  readonly deadlineMs?: number;
  readonly pollMs?: number;
}): Promise<WaitOutcome> {
  const { edges } = input;
  const deadlineMs = input.deadlineMs ?? WAIT_DEADLINE_MS;
  const pollMs = input.pollMs ?? WAIT_POLL_MS;
  const deadline = edges.now() + deadlineMs;
  let last: DeliveryStatusResult | undefined;
  for (;;) {
    const bounded = await readWithin(edges, deadline - edges.now(), last, pollMs);
    if (bounded.kind === "timedOut") {
      return timedOutOutcome(last, deadlineMs);
    }
    const read = bounded.value;
    if (!read.ok) {
      return lostReadOutcome(last, read.error);
    }
    edges.observe?.(read.value);
    if (isTerminalState(read.value.state)) {
      return { kind: "settled", row: read.value };
    }
    last = read.value;
    const remaining = deadline - edges.now();
    if (remaining <= 0) {
      return { kind: "unsettled", last };
    }
    if (!canFollow(edges, last)) {
      await edges.sleep(Math.min(pollMs, remaining));
    }
  }
}
