import type { Clock } from "#kernel/clock.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { SESSION_NOT_RECORDED_WARNING } from "./declaration.types.ts";
import { corruptFailure, type DeclarationsFailure, type Undeclared } from "./declarations-failure.service.ts";
import {
  type DeclarationsState,
  isSameDeclaration,
  type Launch,
  type Launched,
  type LaunchFrom,
  recordLaunchedSession,
} from "./declarations-state.service.ts";

/** What ends the wake turn, typed after the harness's wake text so the seat submits it (§3.3). */
const WAKE_SUBMIT = "\r";

/** How often a verb looks for a seat to be reaped and admitted again (§3.3). */
const REAP_POLL_MS = 20;

/** What an admission waits with: when to give up, and how each attempt is built from the row. */
interface AdmissionOptions {
  readonly deadline: number;
  readonly launchFrom: LaunchFrom;
}

/** Resolves after one poll interval on the clock. */
function pause(clock: Clock): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimer(REAP_POLL_MS, resolve);
  });
}

/**
 * The attempt to start the row as it stands just before it. A row removed by now is `undeclared`, a damaged
 * one is refused, and `launchFrom` says what a changed one starts. The attempt is built again only when the
 * row changed, so a wait keeps one session pin.
 */
function nextLaunch(
  state: DeclarationsState,
  seat: SeatName,
  options: { readonly launchFrom: LaunchFrom; readonly current: Launch | undefined },
): Result<Launch, DeclarationsFailure | Undeclared> {
  const read = state.repository.get(seat);
  if (read === undefined) {
    return err({ kind: "undeclared" });
  }
  if (!read.ok) {
    return err(corruptFailure(read.error));
  }
  const { current } = options;
  if (current !== undefined && isSameDeclaration(read.value, current.declaration)) {
    return ok(current);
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
 * How long a verb waits for a seat to be reaped and admitted again (§3.3): restart for the seat it
 * stopped, and every start for a seat that exited while its scope stop is still pending.
 */
export const REAP_DEADLINE_MS = 10_000;

/** Waits until the killed generation is no longer alive; refused when it still is at the deadline. */
export async function waitUntilReaped(
  state: DeclarationsState,
  seat: SeatName,
  options: { readonly deadline: number; readonly pid: number | undefined },
): Promise<Result<void, DeclarationsFailure>> {
  // The killed generation is reaped once the seat is not alive, or once what is alive is another generation, one
  // someone else started after the exit, which the start that follows refuses as it stands.
  while (state.seats.isAlive(seat) && state.seats.pidOf(seat) === options.pid) {
    if (state.clock.monotonicMs() >= options.deadline) {
      return err({ kind: "launchFailed", reason: `seat ${seat} did not exit after stop` });
    }
    await pause(state.clock);
  }
  return ok();
}

/**
 * Lets a start or resume of `seat` go on once nothing runs under it. A seat someone stopped is alive until its process
 * exit is seen, so its end is waited for, as a restart waits for its own; a seat that runs refuses. Answers the
 * deadline the start that follows waits to.
 */
export async function waitUntilStartable(
  state: DeclarationsState,
  seat: SeatName,
): Promise<Result<number, DeclarationsFailure>> {
  const deadline = state.clock.monotonicMs() + REAP_DEADLINE_MS;
  if (state.seats.isEnding(seat)) {
    const reaped = await waitUntilReaped(state, seat, { deadline, pid: state.seats.pidOf(seat) });
    if (!reaped.ok) {
      return reaped;
    }
  }
  if (state.seats.isAlive(seat)) {
    return err({ kind: "alreadyLive", seat });
  }
  return ok(deadline);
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
 * Starts the seat once the seat service admits it, as every start verb does, so a dead-but-tracked
 * name starts cleanly (§3.3). A seat that exited while its scope stop is still pending is already
 * not alive, yet the seat service keeps its record and refuses a start `alreadyLive` until the
 * scope is proven empty and the record settles. Admission is the only answer to whether it has, so
 * that refusal is retried until the deadline. A seat that is alive again, or whose start by someone
 * else is under way, is refused as it stands: its name is held by a start that is not this one.
 *
 * The wait is long enough for another connection to undeclare or re-declare the seat, so each
 * attempt is built from the row as it stands just before it: a row removed by then is
 * `undeclared`, a damaged one is refused, and `launchFrom` says what a changed one starts. An
 * attempt is built again only when the row changed, so a wait keeps one session pin. Once the seat
 * is up, its session is recorded onto the declaration it was launched from, and onto no other; a record the store
 * refuses leaves the start a success with `SESSION_NOT_RECORDED_WARNING`.
 */
export async function startWhenSettled(
  state: DeclarationsState,
  seat: SeatName,
  options: AdmissionOptions,
): Promise<Result<Launched, DeclarationsFailure | Undeclared>> {
  let launch: Launch | undefined;
  for (;;) {
    const next = nextLaunch(state, seat, { launchFrom: options.launchFrom, current: launch });
    if (!next.ok) {
      return next;
    }
    launch = next.value;
    const result = await state.seats.start(launch.request);
    if (result.ok) {
      const warnings = recordedWarnings(state, { launch, process: result.value });
      return ok({ outcome: result.value, declaration: launch.declaration, warnings });
    }
    if (result.error.kind !== "alreadyLive" || state.seats.isNameHeld(seat)) {
      return result;
    }
    if (state.clock.monotonicMs() >= options.deadline) {
      return err({
        kind: "launchFailed",
        reason: `seat ${seat} has exited but its scope has not settled`,
      });
    }
    await pause(state.clock);
  }
}
