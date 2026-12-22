import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import {
  REAP_DEADLINE_MS,
  sendWake,
  startWhenSettled,
  waitUntilReaped,
} from "./declarations-admission.service.ts";
import { admissionFailure, type DeclarationsFailure } from "./declarations-failure.service.ts";
import { plannedLaunch, resumeLaunch } from "./declarations-launch.service.ts";
import { type DeclarationsState, withRunningSession } from "./declarations-state.service.ts";
import { parseNewSeat, readDeclaration, validateSessionId } from "./declarations-validation.service.ts";
import type { ResumeInput } from "./declarations-verbs.types.ts";
import type { SeatStartOutcome } from "./seat-control.port.ts";
import { isGivenSessionId } from "./session-id.policy.ts";

/** The seat a resume or restart names, and the declaration it was declared with. */
interface DeclaredSeat {
  readonly seat: SeatName;
  readonly existing: StoredDeclaration;
}

/**
 * The seat and declaration a resume or restart works on, refused when the call or the row is not fit for it.
 * The name is checked as sent, as a new seat's: the launch takes the row's name, and a row stored with a lone
 * surrogate reads back with U+FFFD in its place, which the spawn's own check lets through.
 */
function declaredSeatOf(
  state: DeclarationsState,
  input: ResumeInput,
): Result<DeclaredSeat, DeclarationsFailure> {
  const seatResult = parseNewSeat(input.seat, state.nameMaxBytes);
  if (!seatResult.ok) {
    return seatResult;
  }
  const seat = seatResult.value;

  const sessionCheck = validateSessionId(input.sessionId);
  if (!sessionCheck.ok) {
    return sessionCheck;
  }

  const existingRead = readDeclaration(state.repository, seat);
  if (!existingRead.ok) {
    return existingRead;
  }
  const existing = existingRead.value;
  if (existing === undefined) {
    return err({ kind: "malformed", reason: "not declared and no --provider/--work-dir" });
  }
  return ok({ seat, existing });
}

/**
 * The declaration a restart plans from. A live seat whose harness pins no session is asked for the one it
 * runs before the plan, while its process still runs, so the resume continues the conversation it is in. A
 * session id given on the call needs no asking.
 */
function restartBasis(
  state: DeclarationsState,
  existing: StoredDeclaration,
  options: { readonly isLive: boolean; readonly sessionId: string | undefined },
): StoredDeclaration {
  const isRunningSessionAsked =
    state.harnesses.harnessOf(existing.provider)?.sessions.isRunningSessionAsked === true;
  if (options.isLive && isRunningSessionAsked && !isGivenSessionId(options.sessionId)) {
    return withRunningSession(state, existing);
  }
  return existing;
}

/**
 * Kills the seat if it was live, then waits for its exit. A stop answers after the first scope stop, while
 * the seat stays alive until its process exit is seen, and a start in that gap is refused alreadyLive. A
 * seatGone answer means the seat left on its own, which is what restart wants; a stop refused fails the restart, the
 * seat still running. Answers the deadline the start that follows waits to.
 */
async function stopForRestart(
  state: DeclarationsState,
  seat: SeatName,
  isLive: boolean,
): Promise<Result<number, DeclarationsFailure>> {
  const pid = state.seats.pidOf(seat);
  if (isLive) {
    const stopped = await state.seats.stop(seat);
    if (!stopped.ok && stopped.error.kind === "stopRefused") {
      return err({ kind: "launchFailed", reason: stopped.error.reason });
    }
  }
  const deadline = state.clock.monotonicMs() + REAP_DEADLINE_MS;
  if (isLive && !(await waitUntilReaped(state, seat, { deadline, pid }))) {
    return err({ kind: "launchFailed", reason: `seat ${seat} did not exit after stop` });
  }
  return ok(deadline);
}

export async function resume(
  state: DeclarationsState,
  input: ResumeInput,
): Promise<Result<SeatStartOutcome, DeclarationsFailure>> {
  const found = declaredSeatOf(state, input);
  if (!found.ok) {
    return found;
  }
  const { seat, existing } = found.value;
  if (state.seats.isAlive(seat)) {
    return err({ kind: "alreadyLive", seat });
  }

  const planned = resumeLaunch(state, existing, { requestedSessionId: input.sessionId, mode: "resume" });
  if (!planned.ok) {
    return planned;
  }
  const { sessionId } = planned.value;
  if (sessionId !== undefined) {
    const holder = state.sessionRegistry.holderOf(existing.provider, sessionId);
    if (holder !== undefined) {
      return err({
        kind: "resumeRefused",
        reason: `session ${sessionId} is already held by live process ${holder.pid}`,
      });
    }
  }

  const result = await startWhenSettled(state, seat, {
    deadline: state.clock.monotonicMs() + REAP_DEADLINE_MS,
    launchFrom: plannedLaunch(planned.value, "resume"),
  });
  if (!result.ok) {
    return err(admissionFailure(result.error, { seat, name: "resume" }));
  }
  const { outcome, warnings: planWarnings } = result.value;
  // The resume argv's warnings come first, then the seat service's.
  const warnings = [...planWarnings, ...outcome.warnings];
  return ok({ ...outcome, isWakeSent: sendWake(state, { seat, provider: existing.provider }), warnings });
}

export async function restart(
  state: DeclarationsState,
  input: ResumeInput,
): Promise<Result<SeatStartOutcome, DeclarationsFailure>> {
  const found = declaredSeatOf(state, input);
  if (!found.ok) {
    return found;
  }
  const { seat, existing } = found.value;

  const isLive = state.seats.isAlive(seat);
  const declaration = restartBasis(state, existing, { isLive, sessionId: input.sessionId });

  // The resume argv is worked out before the kill: a restart the provider cannot resume is
  // refused with the seat still running, never after it has been stopped.
  const planned = resumeLaunch(state, declaration, { requestedSessionId: input.sessionId, mode: "restart" });
  if (!planned.ok) {
    return planned;
  }

  const stopped = await stopForRestart(state, seat, isLive);
  if (!stopped.ok) {
    return stopped;
  }

  // The row is read again before each attempt, the first one too: the kill is awaited, and a row
  // undeclared or re-declared meanwhile is not restarted from the plan made before it.
  const result = await startWhenSettled(state, seat, {
    deadline: stopped.value,
    launchFrom: plannedLaunch(planned.value, "restart"),
  });
  if (!result.ok) {
    return err(admissionFailure(result.error, { seat, name: "restart" }));
  }
  const { outcome, warnings: planWarnings } = result.value;
  const warnings = [...planWarnings, ...outcome.warnings];
  return ok({ ...outcome, isWakeSent: sendWake(state, { seat, provider: declaration.provider }), warnings });
}
