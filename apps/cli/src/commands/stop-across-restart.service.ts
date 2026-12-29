import { type ClientFailure, transportFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { Result } from "@seatd/protocol/protocol-result";
import type { KillResult } from "@seatd/protocol/verb-results-seat-input";
import { MS_PER_SECOND, raceWithin, timerFor, type WaitTimer } from "../cli/delivery-wait.service.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";

/*
 * A stop that outlasts a restart of the feature daemon alone (docs/cli-reference.md section 7). The terminal
 * holder keeps every seat running through that restart and hands it to the next daemon (docs/architecture.md
 * section 6.3), so a stop the old daemon never ran leaves its seat running. A stop is idempotent, so one that
 * meets a daemon on its way out, or none at all, is sent again until a daemon answers it.
 */

/** How long the stop waits for a daemon, and how its tries are paced. */
interface StopWaitTiming {
  readonly deadlineMs: number;
  readonly firstDelayMs: number;
  readonly maxDelayMs: number;
}

/**
 * How long a stop waits for a daemon to answer: the old daemon's drain, up to 15 s, and the next one's start, which
 * the service manager begins after its restart spacing (2 s in both seatd.service and the launchd plist) and lets run
 * up to 45 s on systemd. The tries are paced as an attach paces its reconnects.
 */
const STOP_WAIT: StopWaitTiming = Object.freeze({ deadlineMs: 60_000, firstDelayMs: 250, maxDelayMs: 1000 });

/**
 * One try: the daemon's answer, which ends the stop, or a failure that passes once the next daemon serves.
 * `isReplyLost` says the stop reached a daemon that went away before it answered, which may have run it.
 */
type Try =
  | { readonly kind: "ended"; readonly end: StopEnd }
  | { readonly kind: "passing"; readonly failure: CliFailure; readonly isReplyLost: boolean };

/**
 * A daemon that cannot be reached, as between two daemons, or that refuses the token, as the next one does
 * until it has taken its seats over and written this run's host token (06-state-machines.md section 2).
 */
function isPassingConnectFailure(failure: CliFailure): boolean {
  return (
    failure.error === "UNREACHABLE" ||
    (failure.error === ERROR_CODE.principalDenied && failure.reason === REFUSAL_REASON.invalidToken)
  );
}

/** A daemon that went away after the stop was sent and before it answered, which may have run the stop. */
function isReplyLost(failure: ClientFailure): boolean {
  return failure.kind === "transport" || failure.kind === "closed";
}

/** A daemon that quiesced, or that went away before it answered. Any other refusal is the daemon's answer. */
function isPassingStopFailure(failure: ClientFailure): boolean {
  if (isReplyLost(failure)) {
    return true;
  }
  return (
    failure.kind === "refused" &&
    failure.error === ERROR_CODE.backendDenied &&
    failure.reason === REFUSAL_REASON.quiesced
  );
}

/** The next daemon does not know the seat: an undeclared seat a daemon before it stopped and reaped. */
function isUnknownSeat(end: StopEnd): boolean {
  return (
    end.kind === "answered" &&
    !end.outcome.ok &&
    end.outcome.error.kind === "refused" &&
    end.outcome.error.error === ERROR_CODE.unknownSeat
  );
}

/** The time left to `deadline`: every step of a try, the handshake included, runs within it and none past it. */
function timeLeft(input: StopAcrossRestartInput, deadline: number): number {
  return deadline - input.edges.now();
}

/** A try the minute ran out on: before the stop was sent, or after, when it may have run. */
function outOfTime(seat: string, when: "beforeSend" | "afterSend"): Try {
  const failure = transportFailure(`the stop of ${seat} ran out of its minute`);
  return { kind: "passing", failure: failureOf(failure), isReplyLost: when === "afterSend" };
}

/**
 * The stop sent on `client` when time is left, and answered within it. The client gives a reply five minutes, so a
 * daemon that takes the stop and never answers would otherwise hold it far past its minute. Unanswered in time, the
 * stop may have run, as with a daemon that went away.
 */
async function sentWithin(
  input: StopAcrossRestartInput,
  sent: { readonly client: SeatdClient; readonly deadline: number },
): Promise<Try> {
  const left = timeLeft(input, sent.deadline);
  if (left <= 0) {
    return outOfTime(input.seat, "beforeSend");
  }
  const raced = await raceWithin(input.send(sent.client), timerFor(input.edges.startTimer, left));
  if (raced.kind === "timedOut") {
    return outOfTime(input.seat, "afterSend");
  }
  const { outcome, wasSent } = raced.value;
  if (!outcome.ok && isPassingStopFailure(outcome.error)) {
    return {
      kind: "passing",
      failure: failureOf(outcome.error),
      isReplyLost: wasSent && isReplyLost(outcome.error),
    };
  }
  return { kind: "ended", end: { kind: "answered", outcome } };
}

/** Connects within the time left. A connection that comes too late is closed when it comes, and nothing is sent on it. */
async function connectedWithin(
  input: StopAcrossRestartInput,
  deadline: number,
): Promise<Result<SeatdClient, CliFailure> | undefined> {
  const left = timeLeft(input, deadline);
  if (left <= 0) {
    return undefined;
  }
  const connecting = input.connect();
  const raced = await raceWithin(connecting, timerFor(input.edges.startTimer, left));
  if (raced.kind === "timedOut") {
    void connecting.then(
      (late: Result<SeatdClient, CliFailure>): void => {
        if (late.ok) {
          late.value.close();
        }
      },
      (error: unknown): void => {
        let detail = String(error);
        if (error instanceof Error && error.message.length > 0) {
          detail = error.message;
        }
        input.onWait?.(failureOf(transportFailure(`late stop connection failed: ${detail}`)));
      },
    );
    return undefined;
  }
  return raced.value;
}

async function tryOnce(input: StopAcrossRestartInput, deadline: number): Promise<Try> {
  const connected = await connectedWithin(input, deadline);
  if (connected === undefined) {
    return outOfTime(input.seat, "beforeSend");
  }
  if (!connected.ok) {
    if (isPassingConnectFailure(connected.error)) {
      return { kind: "passing", failure: connected.error, isReplyLost: false };
    }
    return { kind: "ended", end: { kind: "failed", failure: connected.error } };
  }
  const client = connected.value;
  try {
    return await sentWithin(input, { client, deadline });
  } finally {
    client.close();
  }
}

/** No daemon answered in time: exit 4, with the last try's code and why it did not get through. */
function unansweredFailure(seat: string, last: CliFailure): CliFailure {
  return {
    exitCode: EXIT_CODE.refused,
    error: last.error,
    reason: `no seatd answered the stop of ${seat} within ${STOP_WAIT.deadlineMs / MS_PER_SECOND} s, so it may still run; the last try: ${last.reason}`,
  };
}

/**
 * Where the tries stand: when they give up, how long the next wait is, why the last one did not get through, and
 * whether one of them reached a daemon that went away before it answered.
 */
interface Tries {
  readonly deadline: number;
  readonly delayMs: number;
  readonly last: CliFailure;
  readonly isReplyLost: boolean;
}

/** Waits, then tries again, until a daemon answers or the next wait would end at or past the deadline. */
async function tryAgain(input: StopAcrossRestartInput, tries: Tries): Promise<StopEnd> {
  const { edges, seat } = input;
  if (edges.now() + tries.delayMs >= tries.deadline) {
    return { kind: "failed", failure: unansweredFailure(seat, tries.last) };
  }
  await edges.sleep(tries.delayMs);
  const next = await tryOnce(input, tries.deadline);
  if (next.kind === "ended") {
    // A daemon that went away with the stop in hand may have run it: an undeclared seat it killed is reaped, and the
    // next daemon, which never knew it, answers that it does not know the seat.
    if (tries.isReplyLost && isUnknownSeat(next.end)) {
      return { kind: "stoppedUnanswered" };
    }
    return next.end;
  }
  const delayMs = Math.min(tries.delayMs * 2, STOP_WAIT.maxDelayMs);
  return await tryAgain(input, {
    deadline: tries.deadline,
    delayMs,
    last: next.failure,
    isReplyLost: tries.isReplyLost || next.isReplyLost,
  });
}

/** The clock the tries are paced by. */
export interface StopWaitEdges {
  now(): number;
  sleep(milliseconds: number): Promise<void>;
  /** Starts the timer one stop's answer is raced against. Left out, it is a real one. */
  startTimer?(milliseconds: number): WaitTimer;
}

/**
 * How the stop ended: a daemon answered it, with its result or a refusal that is its answer, such as an unknown
 * seat; or it failed, because no daemon answered in time or because connecting failed for a reason that does
 * not pass, such as no token at all.
 */
export type StopEnd =
  | { readonly kind: "answered"; readonly outcome: Result<KillResult, ClientFailure> }
  /**
   * A daemon took the stop and went away before it answered, and the next one does not know the seat: the stop ran,
   * since a daemon knows every seat that runs and every declared one, and only a stop ends an undeclared seat early.
   */
  | { readonly kind: "stoppedUnanswered" }
  | { readonly kind: "failed"; readonly failure: CliFailure };

/** What one connection answered the stop. */
export interface StopAnswer {
  readonly outcome: Result<KillResult, ClientFailure>;
  /** False for a failure that came before the stop was sent, so nothing was stopped. */
  readonly wasSent: boolean;
}

export interface StopAcrossRestartInput {
  readonly seat: string;
  /** Finds the daemon and connects to it, reading the token again each time, since each run writes its own. */
  connect(): Promise<Result<SeatdClient, CliFailure>>;
  /** The stop itself, on a connection just opened: `stop`, `kill` with an episode label, or a program run's cancel. */
  send(client: SeatdClient): Promise<StopAnswer>;
  /** Told once, before the first wait, why the stop waits. */
  onWait?(failure: CliFailure): void;
  readonly edges: StopWaitEdges;
}

/**
 * Sends the stop until a daemon answers it, for up to a minute. A quiesced daemon, a connection that ends
 * before the answer, a socket nobody listens on and a token the next daemon has not issued yet are each tried
 * again on a fresh connection; the first answer a daemon gives, whatever it is, ends the stop, but for an unknown seat
 * after a daemon went away with the stop in hand, which says the stop ran.
 */
export async function stopAcrossRestart(input: StopAcrossRestartInput): Promise<StopEnd> {
  const deadline = input.edges.now() + STOP_WAIT.deadlineMs;
  const first = await tryOnce(input, deadline);
  if (first.kind === "ended") {
    return first.end;
  }
  if (timeLeft(input, deadline) <= 0) {
    return { kind: "failed", failure: unansweredFailure(input.seat, first.failure) };
  }
  input.onWait?.(first.failure);
  return await tryAgain(input, {
    deadline,
    delayMs: STOP_WAIT.firstDelayMs,
    last: first.failure,
    isReplyLost: first.isReplyLost,
  });
}
