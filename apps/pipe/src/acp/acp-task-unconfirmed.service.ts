import { GONE_SUMMARY } from "./acp-carried-launches.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { STOP_SETTLE_MS } from "./acp-session-stop.policy.ts";
import { launchOf } from "./acp-task-launch.service.ts";
import { lifecycleOfName, logLifecycle } from "./acp-task-lifecycle.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { isDrawerClosed } from "./acp-turn-stop.service.ts";
import { completeTrackedTask } from "./acp-turn-tasks.service.ts";

/*
 * The end of a command whose turn was interrupted from under it (`keepInterruptedCommand`,
 * `acp-task-release.service.ts`). The interrupt showed no exit, so the row was told none and stays listed. It ends
 * once: with what `agy` reports, with a Desktop stop seen to take effect, or here, when every process of the
 * command's launch is seen gone, by the watch begun at the interrupt or by a later stop that found nothing running.
 * Nothing here signals anything, and only the launch's group seen gone is taken for an end.
 *
 * An end seen here is one nobody reported: how the command ended is not known, so its row is told no terminal status.
 * It is told that it no longer runs and leaves the list of running rows, as the row of a command an earlier
 * connection started is (`acp-carried-launches.service.ts`). It is called stopped only when a Stop of this session
 * signalled it first and its exit was then seen.
 */

/** Who saw the launch's group gone: the watch begun at the interrupt, or a Desktop stop with nothing to signal. */
type SeenBy = "watch" | "stop";

/**
 * Retires the row of a command not seen to end since its turn was interrupted, now that its launch was seen gone.
 * True when it ended here. Any other row is left alone: what `agy` reports of it is the command's own outcome.
 */
function endUnconfirmedCommand(state: DrawerState, taskId: string, seenBy: SeenBy): boolean {
  const record = lifecycleOfName(state, taskId);
  if (record?.phase !== "unconfirmed" || isDrawerClosed(state)) {
    return false;
  }
  if (!completeTrackedTask(state, taskId, { status: "unreported", summary: GONE_SUMMARY })) {
    return false;
  }
  logLifecycle(state, { record, outcome: `interrupted_exit_seen_by_${seenBy}` });
  return true;
}

/**
 * Watches the launch of a command just left unconfirmed by an interrupt, through the connection's own witness and
 * with no signal. Once its group is seen gone, `agy` is left a moment to report the command's own outcome, and the
 * row then ends if it is still the same row and still unconfirmed. A launch the witness cannot verify is not watched:
 * the row stays listed until `agy` reports it or a stop of it finds it gone.
 */
function watchInterruptedCommand(state: DrawerState, toolCallId: string): void {
  const rowId = state.trackedTasks.get(toolCallId)?.rowId;
  if (lifecycleOfName(state, toolCallId)?.phase !== "unconfirmed" || rowId === undefined) {
    return;
  }
  // The launch the call's invocation is bound to, and never one found by the id Desktop knows the call by.
  const token = launchOf(state, lifecycleOfName(state, toolCallId));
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
    await Bun.sleep(state.deps.stopSettleMs ?? STOP_SETTLE_MS);
    if (state.trackedTasks.get(toolCallId)?.rowId === rowId) {
      endUnconfirmedCommand(state, toolCallId, "watch");
    }
  };
  void seen.then(endOnceGone).catch((error: unknown): void => {
    state.deps.log?.(`seatd-pipe: the end of an interrupted command was not drawn (${describeError(error)})`);
  });
}

export { endUnconfirmedCommand, watchInterruptedCommand };
