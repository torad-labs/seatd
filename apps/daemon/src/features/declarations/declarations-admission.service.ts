import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { SESSION_NOT_RECORDED_WARNING } from "./declaration.types.ts";
import { corruptFailure, type DeclarationsFailure, type Undeclared } from "./declarations-failure.service.ts";
import {
  type DeclarationsState,
  type Launch,
  type Launched,
  type LaunchFrom,
  recordLaunchedSession,
} from "./declarations-state.service.ts";

/** What ends the wake turn, typed after the harness's wake text so the seat submits it (§3.3). */
const WAKE_SUBMIT = "\r";

/** What to start the row as it stands now from. A row removed by now is `undeclared`, and a damaged one is refused. */
function currentLaunch(
  state: DeclarationsState,
  seat: SeatName,
  options: { readonly launchFrom: LaunchFrom },
): Result<Launch, DeclarationsFailure | Undeclared> {
  const read = state.repository.get(seat);
  if (read === undefined) {
    return err({ kind: "undeclared" });
  }
  if (!read.ok) {
    return err(corruptFailure(read.error));
  }
  return options.launchFrom(read.value);
}

/**
 * Records the session a seat that started runs onto its declaration, and answers the warnings its start carries. The
 * seat is running whatever the store does, so a write the store refuses is logged and carried as a warning, never
 * answered as a failed start, which would invite a second start of a seat that is up.
 */
function recordedWarnings(
  state: DeclarationsState,
  started: { readonly launch: Launch; readonly process: { readonly pid: number } },
): readonly string[] {
  const { launch, process } = started;
  try {
    recordLaunchedSession(state, launch, process);
  } catch (recordError) {
    state.logger.warn("a started seat's session could not be recorded in its declaration", {
      seat: launch.declaration.seat,
      error: recordError,
    });
    return [...launch.warnings, SESSION_NOT_RECORDED_WARNING];
  }
  return launch.warnings;
}

/**
 * Lets a start or resume of `seat` go on once nothing runs under it: a seat that is ending is waited for, and one that
 * runs refuses. A start whose caller has gone meanwhile starts nothing.
 */
export async function waitUntilStartable(
  state: DeclarationsState,
  seat: SeatName,
  options: { readonly connectionLost: AbortSignal | undefined },
): Promise<Result<void, DeclarationsFailure>> {
  const ended = await state.seats.untilEnded(seat, options);
  if (!ended.ok) {
    return ended;
  }
  if (state.seats.isAlive(seat)) {
    return err({ kind: "alreadyLive", seat });
  }
  return ok();
}

/**
 * Types the wake turn into a seat that just started (§3.3) and says whether it reached the seat: its
 * harness's wake text, then a carriage return. A harness with no wake text is skipped, and so is
 * every seat trust started as a shell, because typing into a shell prompt executes. A failed write
 * degrades to false, never to a verb failure: the seat is already running and a failure would
 * invite a retry.
 */
export function sendWake(
  state: DeclarationsState,
  target: { readonly seat: SeatName; readonly provider: string },
): boolean {
  const { seat } = target;
  const wakeText = state.harnesses.harnessOf(target.provider)?.wakeText;
  if (wakeText === undefined || state.seats.isShellSeat(seat)) {
    return false;
  }
  try {
    return state.seats.write(seat, new TextEncoder().encode(`${wakeText}${WAKE_SUBMIT}`)).ok;
  } catch (wakeError) {
    state.logger.warn("the wake turn could not be written to a started seat", { seat, error: wakeError });
    return false;
  }
}

/**
 * Starts the seat from its row, as every start verb does once nothing is ending under its name (`untilEnded`). That
 * wait is long enough for another connection to undeclare or re-declare the seat, so the row is read as it stands
 * after it: a row removed by then is `undeclared`, a damaged one is refused, and `launchFrom` says what a changed one
 * starts. Once the seat is up, its session is recorded onto the declaration it was launched from, and onto no other; a
 * record the store refuses leaves the start a success with `SESSION_NOT_RECORDED_WARNING`.
 */
export async function startDeclared(
  state: DeclarationsState,
  seat: SeatName,
  options: { readonly launchFrom: LaunchFrom },
): Promise<Result<Launched, DeclarationsFailure | Undeclared>> {
  const launch = currentLaunch(state, seat, options);
  if (!launch.ok) {
    return launch;
  }
  const { declaration, request } = launch.value;
  const result = await state.seats.start(request);
  if (!result.ok) {
    return result;
  }
  const warnings = recordedWarnings(state, { launch: launch.value, process: result.value });
  return ok({ outcome: result.value, declaration, warnings });
}
