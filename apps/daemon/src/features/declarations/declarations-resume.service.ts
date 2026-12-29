import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import { sendWake, startDeclared, waitUntilStartable } from "./declarations-admission.service.ts";
import { admissionFailure, type DeclarationsFailure } from "./declarations-failure.service.ts";
import { resumeLaunch, resumeLaunchFrom } from "./declarations-launch.service.ts";
import {
  type DeclarationsState,
  type Launch,
  type LaunchFrom,
  withRunningSession,
} from "./declarations-state.service.ts";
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

/** A restart that stopped the seat owes it a start, however long its process takes to leave. */
const UNTIL_IT_ENDS: number = Number.POSITIVE_INFINITY;

/**
 * Kills the seat if it was live, and waits until nothing ends under its name. The wait begins with the kill, not once
 * the kill has answered, so a stop asked for from then on ends the restart. A seatGone answer means the seat left on
 * its own, which is what restart wants; a stop refused fails the restart, the seat still running. Only a stop asked for
 * meanwhile, or the daemon's end, leaves a seat this stopped down.
 */
async function stopForRestart(
  state: DeclarationsState,
  seat: SeatName,
  isLive: boolean,
): Promise<Result<void, DeclarationsFailure>> {
  if (!isLive) {
    return await state.seats.untilEnded(seat);
  }
  const stopping = state.seats.stop(seat);
  const ending = state.seats.untilEnded(seat, { deadline: UNTIL_IT_ENDS });
  const stopped = await stopping;
  if (!stopped.ok && stopped.error.kind === "stopRefused") {
    return err({ kind: "launchFailed", reason: stopped.error.reason });
  }
  return await ending;
}

/** A resume's launches, refused while a live process holds the session one would continue. */
function unheldLaunchFrom(state: DeclarationsState, launchFrom: LaunchFrom): LaunchFrom {
  return (declaration: StoredDeclaration): Result<Launch, DeclarationsFailure> => {
    const launch = launchFrom(declaration);
    if (!launch.ok || launch.value.sessionId === undefined) {
      return launch;
    }
    const { sessionId } = launch.value;
    const holder = state.sessionRegistry.holderOf(declaration.provider, sessionId);
    if (holder === undefined) {
      return launch;
    }
    return err({
      kind: "resumeRefused",
      reason: `session ${sessionId} is already held by live process ${holder.pid}`,
    });
  };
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
  const startable = await waitUntilStartable(state, seat, { connectionLost: input.connectionLost });
  if (!startable.ok) {
    return startable;
  }

  const launchFrom = resumeLaunchFrom(state, existing, {
    requestedSessionId: input.sessionId,
    mode: "resume",
  });
  const result = await startDeclared(state, seat, { launchFrom: unheldLaunchFrom(state, launchFrom) });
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
  const options = { requestedSessionId: input.sessionId, mode: "restart" } as const;
  const planned = resumeLaunch(state, declaration, options);
  if (!planned.ok) {
    return planned;
  }

  const stopped = await stopForRestart(state, seat, isLive);
  if (!stopped.ok) {
    return stopped;
  }

  // The row is read again: the kill is awaited, and a row undeclared or re-declared meanwhile is not restarted.
  const result = await startDeclared(state, seat, {
    launchFrom: resumeLaunchFrom(state, declaration, options),
  });
  if (!result.ok) {
    return err(admissionFailure(result.error, { seat, name: "restart" }));
  }
  const { outcome, warnings: planWarnings } = result.value;
  const warnings = [...planWarnings, ...outcome.warnings];
  return ok({ ...outcome, isWakeSent: sendWake(state, { seat, provider: declaration.provider }), warnings });
}
