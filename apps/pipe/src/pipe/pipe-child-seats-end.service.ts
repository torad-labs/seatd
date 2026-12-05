import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import {
  childBackgroundTasksLine,
  childTaskNotificationLine,
  childTaskProgressLine,
  type ExitOutcome,
  exitOutcomeOfSeat,
  type TrackedChildSeat,
  UNREPORTED_END_SUMMARY,
} from "./pipe-child-seats.policy.ts";
import type { WatcherState } from "./pipe-child-seats.types.ts";

/*
 * How a Desktop child task ends. It ends once, on an exit someone observed, from whichever source tells of it first:
 * the roster, or the daemon's answer to Desktop's Stop. The answer matters because a seat reaped the moment it ends
 * leaves no roster row to tell of its exit.
 */

/** Ends a task once: with the notice its exit allows, or a progress line saying how little is known. */
function endTask(
  state: WatcherState,
  ending: {
    readonly sessionId: string;
    readonly key: string;
    readonly tracked: TrackedChildSeat;
    readonly outcome: ExitOutcome | undefined;
  },
): void {
  const { sessionId, key, tracked, outcome } = ending;
  state.active.delete(key);
  if (outcome === undefined) {
    const meta = { sessionId, uuid: state.uuid(), summary: UNREPORTED_END_SUMMARY };
    state.stdout.insertLine(childTaskProgressLine(tracked, meta));
    return;
  }
  state.stdout.insertLine(
    childTaskNotificationLine({ seat: key, ...outcome, sessionId, uuid: state.uuid() }),
  );
}

/**
 * The daemon's answer to a Stop told how the seat ended. That is the task's end if the roster did not tell it first:
 * the same task is not ended twice, and a task the roster already ended is left alone. A key names one episode for
 * good, so a replacement seat never shares it.
 */
function endTaskByAnswer(
  state: WatcherState,
  answer: { readonly key: string; readonly exit: ObservedExit | undefined },
): void {
  const { key, exit } = answer;
  const outcome = exitOutcomeOfSeat(exit);
  const tracked = state.active.get(key);
  const sessionId = state.stdout.sessionId();
  if (state.isStopped || outcome === undefined || sessionId === undefined || tracked === undefined) {
    return;
  }
  endTask(state, { sessionId, key, tracked, outcome });
  state.endedByAnswer.add(key);
  state.stdout.insertLine(
    childBackgroundTasksLine([...state.active.values()], { sessionId, uuid: state.uuid() }),
  );
}

export { endTask, endTaskByAnswer };
