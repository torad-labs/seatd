import { describeError } from "./acp-error.policy.ts";
import { STOP_SETTLE_MS } from "./acp-session-stop.policy.ts";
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
 */

const INTERRUPTED_END_TEXT = "Ended after the turn was interrupted; its exit status was not reported.";

/** Who saw the launch's group gone: the watch begun at the interrupt, or a Desktop stop with nothing to signal. */
type SeenBy = "watch" | "stop";

/**
 * Ends the row of a command not seen to end since its turn was interrupted, now that its launch was seen gone. True
 * when it ended here. Any other row is left alone: what `agy` reports of it is the command's own outcome.
 */
function endUnconfirmedCommand(state: DrawerState, taskId: string, seenBy: SeenBy): boolean {
  const record = lifecycleOfName(state, taskId);
  if (record?.phase !== "unconfirmed" || isDrawerClosed(state)) {
    return false;
  }
  if (!completeTrackedTask(state, taskId, { status: "stopped", summary: INTERRUPTED_END_TEXT })) {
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
  // Still in the foreground when it was interrupted, the call has no task name: its launch is under its own id.
  const seen = state.deps.watchLaunch?.(toolCallId);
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
