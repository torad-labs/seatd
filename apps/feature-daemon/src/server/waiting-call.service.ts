import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { WAIT_ANSWER_GRACE_MS } from "@seatd/protocol/waits";
import type { InFlightTracker } from "#features/daemon/in-flight.service.ts";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Result } from "#kernel/result.ts";
import type { DispatchOutcome, DispatchRequest } from "./dispatch-outcome.types.ts";
import { createWaitSession, type WaitFeatures, type WaitSession } from "./extension-waits.service.ts";
import type { WaitEnding, WaitingExtensionCall } from "./verb-extension.port.ts";
import { type WaitCutShort, waitCutShortFailure } from "./wait-failures.policy.ts";

/** One waiting call while it runs: what it runs against, its session, its timers, and how it answers. */
interface RunningCall {
  readonly runtime: WaitingCallRuntime;
  readonly run: WaitingCallRun;
  readonly session: WaitSession;
  readonly settle: {
    resolve(outcome: DispatchOutcome): void;
    reject(error: unknown): void;
  };
  onLost(): void;
  /** Counts the call out of the verbs in flight. */
  leave(): void;
  isAnswered: boolean;
  deadline: TimerId | undefined;
  backstop: TimerId | undefined;
}

function outcomeOf(result: Result<JsonObject, WireFailure>): DispatchOutcome {
  if (result.ok) {
    return { kind: "reply", result: result.value };
  }
  return { kind: "refused", failure: result.error };
}

/** The daemon's own answer to a call it cut short. */
function cutShort(call: RunningCall, why: WaitCutShort): DispatchOutcome {
  return { kind: "refused", failure: waitCutShortFailure(call.run.request.verb, why) };
}

/** The call's own answer, as a promise even when its `wait` throws before it returns one. */
function waitOf(run: WaitingCallRun, session: WaitSession): Promise<Result<JsonObject, WireFailure>> {
  return new Promise<Result<JsonObject, WireFailure>>((resolve) => {
    resolve(run.call.wait(run.request.principal, session.waits));
  });
}

/** Stops everything the call holds: its timers, its connection's watch, its session and its count in flight. */
function finish(call: RunningCall): void {
  const { runtime, session } = call;
  call.isAnswered = true;
  for (const timer of [call.deadline, call.backstop]) {
    if (timer !== undefined) {
      runtime.clock.clearTimer(timer);
    }
  }
  call.run.request.connectionLost?.removeEventListener("abort", call.onLost);
  runtime.sessions.delete(session);
  session.end("answered");
  call.leave();
}

function answer(call: RunningCall, outcome: DispatchOutcome): void {
  if (call.isAnswered) {
    return;
  }
  finish(call);
  call.settle.resolve(outcome);
}

function fail(call: RunningCall, error: unknown): void {
  if (call.isAnswered) {
    call.runtime.logger.warn("a waiting verb failed after it was answered", {
      verb: call.run.request.verb,
      error,
    });
    return;
  }
  finish(call);
  call.settle.reject(error);
}

/** Past its deadline, the call has the grace to answer what its waits saw, and is refused after it. */
function armBackstop(call: RunningCall): void {
  const { clock, logger } = call.runtime;
  const { verb } = call.run.request;
  call.backstop = clock.setTimer(WAIT_ANSWER_GRACE_MS, (): void => {
    logger.warn("a waiting verb did not answer by its deadline", { verb, timeoutMs: call.run.timeoutMs });
    answer(call, cutShort(call, "unanswered"));
  });
}

function onEnding(call: RunningCall, ending: WaitEnding): void {
  switch (ending) {
    case "deadline":
      armBackstop(call);
      return;
    case "quiesced":
      answer(call, cutShort(call, "quiesced"));
      return;
    case "dropped":
      answer(call, cutShort(call, "dropped"));
      return;
    case "answered":
      return;
    default: {
      const unreachable: never = ending;
      throw new Error(`unreachable wait ending ${JSON.stringify(unreachable)}`);
    }
  }
}

function begin(call: RunningCall): void {
  const { runtime, run, session } = call;
  const lost = run.request.connectionLost;
  runtime.sessions.add(session);
  call.deadline = runtime.clock.setTimer(run.timeoutMs, (): void => {
    session.end("deadline");
  });
  lost?.addEventListener("abort", call.onLost, { once: true });
  if (lost?.aborted === true) {
    session.end("dropped");
    return;
  }
  waitOf(run, session).then(
    (result: Result<JsonObject, WireFailure>): void => {
      answer(call, outcomeOf(result));
    },
    (error: unknown): void => {
      fail(call, error);
    },
  );
}

/** What a waiting call runs against: the features its waits read, time, the log, and the dispatch's counts. */
export interface WaitingCallRuntime {
  readonly features: WaitFeatures;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly inFlight: InFlightTracker;
  /** Every waiting call's session while it runs, so the quiesce ends them all. */
  readonly sessions: Set<WaitSession>;
}

/** One waiting call that passed every check, and the deadline its arguments set. */
export interface WaitingCallRun {
  readonly request: DispatchRequest;
  readonly call: WaitingExtensionCall;
  readonly timeoutMs: number;
}

/**
 * Runs one waiting extension call (09-wire-protocol.md, Waiting verbs). It counts as in flight until it
 * answers, and answers once, with the first of:
 *
 * - the call's own reply, when a wait was met or ended at the deadline;
 * - `BACKEND_DENIED` when the call has not answered `WAIT_ANSWER_GRACE_MS` past its deadline;
 * - `BACKEND_DENIED` at once when the daemon quiesces, so the drain never waits out a deadline;
 * - a refusal no one hears, at once, when its connection drops.
 *
 * A call that throws or rejects first fails as any verb does. One that fails after it was answered is logged.
 */
export function runWaitingCall(runtime: WaitingCallRuntime, run: WaitingCallRun): Promise<DispatchOutcome> {
  return new Promise<DispatchOutcome>((resolve, reject) => {
    // The session ends only once `begin` runs, after `call` is built.
    const session = createWaitSession(runtime.features, (ending: WaitEnding): void => {
      onEnding(call, ending);
    });
    const call: RunningCall = {
      runtime,
      run,
      session,
      settle: { resolve, reject },
      onLost: (): void => {
        session.end("dropped");
      },
      leave: runtime.inFlight.enter(run.request.verb),
      isAnswered: false,
      deadline: undefined,
      backstop: undefined,
    };
    begin(call);
  });
}
