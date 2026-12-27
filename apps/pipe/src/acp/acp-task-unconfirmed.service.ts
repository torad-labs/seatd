import type { TurnEnd } from "./acp.types.ts";
import { GONE_SUMMARY } from "./acp-carried-launches.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { STOP_SETTLE_MS } from "./acp-session-stop.policy.ts";
import { launchOf } from "./acp-task-launch.service.ts";
import { isOwnRow, lifecycleOfName, logLifecycle, siblingRowOf } from "./acp-task-lifecycle.service.ts";
import type { TaskLifecycle, TurnEnding } from "./acp-task-lifecycle.types.ts";
import { keepUnfinishedCommand } from "./acp-task-release.service.ts";
import { endCallReportedLate, keepUnreportedEnd, owedUsesOf } from "./acp-task-unreported.service.ts";
import { sleepOnTimer, timerOf } from "./acp-timer.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { isUngrantedCommand } from "./acp-turn-leave.service.ts";
import { isDrawerClosed } from "./acp-turn-stop.service.ts";
import { completeTrackedTask, retireTrackedTask, taskStatusOf } from "./acp-turn-tasks.service.ts";
import { backgroundTaskFromText } from "./acp-wakeup.policy.ts";

/*
 * The end of a command whose turn ended from under it, at an interrupt or by itself (`keepUnfinishedCommand`,
 * `acp-task-release.service.ts`). The turn's end showed no exit, so the row was told none and stays listed. It ends
 * once: with what `agy` reports, with a Desktop stop seen to take effect, or here, when every process of the
 * command's launch is seen gone, by the watch begun at the turn's end or by a later stop that found nothing running.
 * Nothing here signals anything, and only the launch's group seen gone is taken for an end.
 *
 * A command `agy` left running of its own accord ends here too, when a stop of it finds its launch gone and `agy`
 * reports nothing of it within a moment: a row verified to run nothing is not left listed for good.
 *
 * An end seen here is one nobody reported: how the command ended is not known, so its row is told no terminal status.
 * It is told that it no longer runs and leaves the list of running rows, as the row of a command an earlier
 * connection started is (`acp-carried-launches.service.ts`). It is called stopped only when a Stop of this session
 * signalled it first and its exit was then seen.
 */

/** Who saw the launch's group gone: the watch begun at the turn's end, or a Desktop stop with nothing to signal. */
type SeenBy = "watch" | "stop";

/**
 * Ends the row as one whose command no longer runs and whose outcome nobody reported: no terminal status. What `agy`
 * reports of it later is still its end (`acp-task-unreported.service.ts`).
 */
function endUnreported(state: DrawerState, taskId: string, outcome: string): boolean {
  const record = lifecycleOfName(state, taskId);
  const end = { status: "unreported", summary: GONE_SUMMARY } as const;
  keepUnreportedEnd(state, taskId, end);
  if (!completeTrackedTask(state, taskId, end)) {
    return false;
  }
  logLifecycle(state, { record, outcome });
  return true;
}

/**
 * A command `agy` left running was seen gone by a stop that found nothing to signal, and `agy` has reported no end
 * of it. `agy` is left a moment to report the command's own outcome, which ends the row as that. If none comes, the
 * row ends here with no terminal status, when it is still the same row of the same invocation, bound to the same
 * launch and still not ended.
 */
async function endReleasedUnlessReported(state: DrawerState, taskId: string): Promise<void> {
  const record = lifecycleOfName(state, taskId);
  const rowId = state.trackedTasks.get(taskId)?.rowId;
  const launch = record?.launch;
  if (record === undefined || rowId === undefined) {
    return;
  }
  await sleepOnTimer(timerOf(state.deps), state.deps.stopSettleMs ?? STOP_SETTLE_MS);
  const isSame =
    lifecycleOfName(state, taskId) === record &&
    state.trackedTasks.get(taskId)?.rowId === rowId &&
    record.launch === launch &&
    record.phase === "released";
  if (isSame && !isDrawerClosed(state)) {
    endUnreported(state, taskId, "released_exit_seen_by_stop");
  }
}

/**
 * Retires the row of a command whose launch was seen gone with no end reported. A command not seen to end since its
 * turn ended from under it ends at once: true when it ended here. A command `agy` left running, seen gone by a stop, ends
 * after `agy` was left a moment to report it (`endReleasedUnlessReported`). Any other row is left alone: what `agy`
 * reports of it is the command's own outcome.
 */
function endUnconfirmedCommand(state: DrawerState, taskId: string, seenBy: SeenBy): boolean {
  const record = lifecycleOfName(state, taskId);
  if (record === undefined || isDrawerClosed(state)) {
    return false;
  }
  if (record.phase === "unconfirmed") {
    return endUnreported(state, taskId, `${record.unconfirmedBy ?? "unconfirmed"}_exit_seen_by_${seenBy}`);
  }
  if (record.phase === "released" && record.owner === "launch" && seenBy === "stop") {
    endReleasedUnlessReported(state, taskId).catch((error: unknown): void => {
      state.deps.log?.(`seatd-pipe: the end of a released command was not drawn (${describeError(error)})`);
    });
  }
  return false;
}

/**
 * Watches the launch of a command just left unconfirmed by its turn's end, through the connection's own witness and
 * with no signal. Once its group is seen gone, `agy` is left a moment to report the command's own outcome, and the
 * row then ends if it is still the same row and still unconfirmed. A launch the witness cannot verify is not watched,
 * and neither is a command bound to no launch as its turn ended, which is bound to none by its call's id from then
 * on: the row stays listed until `agy` reports it or a stop of it finds it gone.
 */
function watchUnfinishedCommand(state: DrawerState, toolCallId: string): void {
  const rowId = state.trackedTasks.get(toolCallId)?.rowId;
  const record = lifecycleOfName(state, toolCallId);
  if (record?.phase !== "unconfirmed" || rowId === undefined) {
    return;
  }
  // The launch the call's invocation was bound to as its turn ended (`bindAtTurnEnd`), and never one found by the id
  // Desktop knows the call by, or one its call's id finds from here on.
  const token = launchOf(state, record);
  if (token === undefined || token === "ambiguous" || token === "conflict") {
    return;
  }
  const seen = state.deps.watchLaunch?.({ taskId: toolCallId, token });
  if (seen === undefined) {
    return;
  }
  const endOnceGone = async (isGone: boolean): Promise<void> => {
    if (!isGone) {
      return;
    }
    await sleepOnTimer(timerOf(state.deps), state.deps.stopSettleMs ?? STOP_SETTLE_MS);
    if (state.trackedTasks.get(toolCallId)?.rowId === rowId) {
      endUnconfirmedCommand(state, toolCallId, "watch");
    }
  };
  void seen.then(endOnceGone).catch((error: unknown): void => {
    state.deps.log?.(
      `seatd-pipe: the end of a command its turn left unfinished was not drawn (${describeError(error)})`,
    );
  });
}

/** What a turn's end says of how it ended. */
type HowEnded = Pick<TurnEnd, "stopReason" | "error">;

/**
 * How `agy` ended a turn over a call it still ran. Nothing for a turn that ended in an error: when `agy` is lost,
 * what becomes of its commands' rows is for whoever carries them to say (`acp-carried-launches.service.ts`).
 */
function endingOf(end: HowEnded): TurnEnding | undefined {
  if (end.stopReason === "cancelled") {
    return "interrupted";
  }
  if (end.error === undefined) {
    return "turn_end";
  }
  return undefined;
}

/**
 * A command never granted leave has no launch to watch. Only a cancelled turn sends its stopped notification;
 * otherwise Desktop infers the end of the foreground row at the turn's `result`. Retire it here either way.
 *
 * A command that may have run stays listed until its end is known. The list must precede the `result` so Desktop
 * takes the row out of the foreground before inferring which tasks stopped.
 */
function settleUnfinishedCall(
  state: DrawerState,
  toolCallId: string,
  turn: { readonly end: HowEnded; readonly summary: string },
): void {
  const how = endingOf(turn.end);
  if (isUngrantedCommand(state, toolCallId)) {
    if (how === "interrupted") {
      completeTrackedTask(state, toolCallId, { status: "stopped", summary: turn.summary });
    } else {
      retireTrackedTask(state, toolCallId);
    }
    return;
  }
  if (how !== undefined) {
    keepUnfinishedCommand(state, toolCallId, how);
    watchUnfinishedCommand(state, toolCallId);
  }
}

/** How many uses of a call id still have a row shown to Desktop, by the call's id or by its task's name. */
function usesShownOf(state: DrawerState, callId: string): number {
  return [...state.lifecycle.byFace.values()].filter(
    (use) =>
      use.hasCall &&
      use.callId === callId &&
      [use.faceId, use.alias].some((name) => name !== undefined && isOwnRow(state, use, name)),
  ).length;
}

/** A later launch can reuse the raw id without a second row reaching Desktop. An unqualified
 * terminal word then cannot identify the background command. Its named report and Stop still work. */
function isOtherLaunchPossible(state: DrawerState, record: TaskLifecycle): boolean {
  if (!record.isTurnOver || record.owner !== "launch" || record.alias === undefined) {
    return false;
  }
  const binding = state.deps.launchBindings?.callBindingOf?.(record.callId);
  if (binding === "ambiguous" || binding === "unreadable") {
    return true;
  }
  return binding !== undefined && record.launch !== undefined && binding.token !== record.launch;
}

/**
 * After interruption even a denied later hook can reuse the call id without leaving a new launch record.
 * A bare result for that id cannot retire an earlier background command while its group still runs.
 * A named task report or Stop can settle it first. Never follow a reused task name to another row.
 */
function awaitOwnExit(state: DrawerState, record: TaskLifecycle, task: string): boolean {
  const row = state.trackedTasks.get(task)?.rowId;
  const token = launchOf(state, record);
  if (
    row === undefined ||
    token === undefined ||
    token === "conflict" ||
    token === "ambiguous" ||
    record.owner !== "launch" ||
    !record.isTurnOver
  ) {
    return false;
  }
  const seen = state.deps.watchLaunch?.({ taskId: task, token });
  if (seen === undefined) {
    return false;
  }
  void seen
    .then((gone): void => {
      if (
        gone &&
        !isDrawerClosed(state) &&
        state.trackedTasks.get(task)?.rowId === row &&
        record.phase !== "ended"
      ) {
        endUnreported(state, task, "late_result_exit_seen_by_watch");
      }
    })
    .catch((error: unknown): void => {
      state.deps.log?.(`seatd-pipe: could not confirm command exit: ${describeError(error)}`);
    });
  return true;
}

/**
 * `agy`'s word on a call whose row has already ended: the command's own outcome, and its end, whatever its status.
 * Where a row of the call's invocation ended here with its outcome unreported, as an interrupted command's does, it
 * is told as that row's one end (`acp-task-unreported.service.ts`). Where `agy` left the command running as a task,
 * the task's row ends with it now, whatever `agy`'s step is still doing: `agy`'s own notice of the task comes only
 * once that step has ended. It ends nothing when it only says again that the call was left running, or when the
 * drawer has closed.
 *
 * The word names no task, so which use of a call id `agy` used more than once it is of is decided here. A use owed
 * an end takes it before any row shown now, as a report of a name does (`acp-task-unreported.service.ts`): that
 * command ended before anything newer bore its call's id. With two uses owed, or none owed and two shown, it ends
 * nothing: it cannot say which command ended, and `agy`'s notice of the task, which names it, ends the right row.
 */
function endCallLate(
  state: DrawerState,
  word: {
    readonly toolCallId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly text: string;
  },
): void {
  const record = lifecycleOfName(state, word.toolCallId);
  const isLeftRunning = backgroundTaskFromText(word.text) !== undefined;
  if (record === undefined || isDrawerClosed(state) || isLeftRunning) {
    return;
  }
  const end = { status: taskStatusOf(word.status), summary: word.text };
  const owed = owedUsesOf(state, record.callId);
  if (owed.length > 1) {
    return;
  }
  const [owing] = owed;
  if (owing !== undefined) {
    endCallReportedLate(state, owing, end);
  }
  if ((owing !== undefined && owing !== record) || usesShownOf(state, record.callId) > 1) {
    return;
  }
  if (isOtherLaunchPossible(state, record)) {
    return;
  }
  const task = record.alias;
  if (
    task !== undefined &&
    siblingRowOf(state, word.toolCallId) === task &&
    !awaitOwnExit(state, record, task)
  ) {
    completeTrackedTask(state, task, end);
  }
}

export type { HowEnded };
export { endCallLate, endUnconfirmedCommand, endUnreported, settleUnfinishedCall };
