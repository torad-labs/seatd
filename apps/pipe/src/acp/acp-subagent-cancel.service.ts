import { type PipeTimer, SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import { resolveTrackedTaskId } from "./acp-subagent-bindings.service.ts";
import { whenTaskEnds } from "./acp-subagent-stop.service.ts";
import { waitOnTimer } from "./acp-timer.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { completeTrackedTask, type ExternalTaskCompletion } from "./acp-turn-tasks.service.ts";

/*
 * A Desktop stop made of a subagent (`acp-session-stop.service.ts`): `agy` is told to end it at its next step, and is
 * then waited on to confirm, through the driver, that it ended. The wait has a deadline, the drawer's close ends it
 * too, and the stop is answered once, with whichever of these came first:
 * - `stopped`: the driver confirmed the subagent's end;
 * - `pending`: no end was confirmed when the deadline came or the drawer closed;
 * - `unsent`: `agy` runs no subagent in that conversation, so it was told nothing;
 * - `gone`: the subagent's row had ended before the stop was made. Only `stopped` is a success. The row's end, when
 *   the driver confirms it after its stop was answered, is the row's own (`lateEnd`).
 *
 * From the moment a stop is made of a subagent, only the driver ends its row: the end of its spawn's own call, or
 * `agy`'s own kill of it. `agy` writes a subagent's report to the parent's transcript when the subagent has finished
 * and when it asks for guidance and works on, and nothing tells the two apart. So a report read from then on ends
 * nothing (`completeReportedTask`): the row stays, and the stop is never called done on it. The marks the stop leaves
 * on the row hold it to that. A stop `agy` was told nothing of leaves none.
 */

/** What a stop that had a conversation to end came to, as `acp-session-stop.policy.ts` answers Desktop for it. */
type SubagentCancelOutcome = "stopped" | "pending" | "unsent" | "gone";

interface SubagentCancelled {
  readonly outcome: SubagentCancelOutcome;
  /** For a stop left waiting (`pending`): `true` once the row has ended, `false` when its drawer closed first. */
  readonly lateEnd?: Promise<boolean> | undefined;
}

/** A subagent's stop as the session hands it over: how `agy` is told, and how long its confirmation may take. */
interface SubagentCancelRequest {
  /** Tells `agy` to end the subagent at its next step; false when `agy` runs none in that conversation. */
  tell(): boolean;
  /** How long (ms) `agy`'s confirmation of the end may take. */
  readonly withinMs: number;
}

/** The marks a stop leaves on the row of its task, which the drawer keeps (`acp-turn-stop.service.ts`). */
interface SubagentStopMarks {
  /** `agy` was told: the end the driver confirms next is this stop. */
  noteTold(): void;
  /** The stop was not seen to take effect: the row stays, running as far as anything shows. */
  noteUnconfirmed(): void;
}

/** Whether the row ended before the deadline. */
async function hasEndedWithin(timer: PipeTimer, ms: number, ended: Promise<boolean>): Promise<boolean> {
  const wait = waitOnTimer(timer, ms);
  try {
    return await Promise.race([ended, wait.done.then((): boolean => false)]);
  } finally {
    wait.cancel();
  }
}

/** Makes a Desktop stop of a subagent of this drawer, and waits for the driver to confirm its end. */
async function cancelSubagent(
  state: DrawerState,
  taskId: string,
  stop: SubagentCancelRequest & SubagentStopMarks,
): Promise<SubagentCancelled> {
  if (!state.trackedTasks.has(taskId)) {
    return { outcome: "gone" };
  }
  const ended = whenTaskEnds(state, taskId);
  if (!stop.tell()) {
    return { outcome: "unsent" };
  }
  stop.noteTold();
  if (await hasEndedWithin(state.deps.turnTimer ?? SYSTEM_TIMER, stop.withinMs, ended)) {
    return { outcome: "stopped" };
  }
  stop.noteUnconfirmed();
  return { outcome: "pending", lateEnd: ended };
}

/** Whether a Desktop stop was made of the subagent this name is bound to and the driver has not confirmed its end. */
function isStopUnconfirmed(state: DrawerState, name: string): boolean {
  const tracked = state.trackedTasks.get(resolveTrackedTaskId(state, name) ?? "");
  return (
    tracked?.taskType === "local_agent" && (tracked.isStopped === true || tracked.isStopPending === true)
  );
}

/**
 * Ends a task on what `agy`'s transcript says of it: a task's own banner, or a conversation's report. Not a subagent
 * a stop was made of: its report may be a request for guidance, so only the driver ends that row.
 */
function completeReportedTask(state: DrawerState, name: string, completion: ExternalTaskCompletion): boolean {
  if (isStopUnconfirmed(state, name)) {
    return false;
  }
  return completeTrackedTask(state, name, completion);
}

export type { SubagentCancelled, SubagentCancelRequest };
export { cancelSubagent, completeReportedTask, hasEndedWithin, isStopUnconfirmed };
