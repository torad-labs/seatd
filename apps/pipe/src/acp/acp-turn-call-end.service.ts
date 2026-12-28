import { isFailureWithheld } from "./acp-task-end.service.ts";
import { noteCallOver } from "./acp-task-lifecycle.service.ts";
import { showTaskOfResult } from "./acp-task-release.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { emitToolResultFrame } from "./acp-turn-results.service.ts";
import { completeKilledSubagents, completeTrackedTask, taskStatusOf } from "./acp-turn-tasks.service.ts";

/*
 * The end of a call `agy` ended, for `acp-turn.service.ts`: its result and its row's end, in the order Desktop draws
 * them.
 */

/**
 * Tells the result of a call `agy` ended and ends the call's row. A call that completed is answered first. One that
 * failed or was cancelled has its row end before its result: Desktop holds a failed or stopped end on a call with no
 * result yet and drops it when the result is an error, where an end that comes after the result is drawn as a
 * background command of its own beside the call. A failure that is not yet the row's end (`isFailureWithheld`)
 * leaves the row, so that call is answered first too.
 */
function endCall(
  state: DrawerState,
  toolCallId: string,
  call: { readonly status: string; readonly text: string; readonly isOutsideTurn: boolean },
): void {
  const { status, text } = call;
  const outcome = taskStatusOf(status);
  const isRowFirst = outcome === "stopped" || (outcome === "failed" && !isFailureWithheld(state, toolCallId));
  const answerCall = (): void => {
    if (!call.isOutsideTurn) {
      emitToolResultFrame(state, toolCallId, { text, isError: status !== "completed" });
    }
  };
  if (!isRowFirst) {
    answerCall();
  }
  // A turn's synthetic tool result settles the transcript, not the command. Register its replacement before
  // retiring the call, even if the answer arrived between prompts.
  if (status === "completed") {
    showTaskOfResult(state, { toolCallId, text });
  }
  completeKilledSubagents(state, toolCallId, status);
  if (!completeTrackedTask(state, toolCallId, { status: outcome, summary: text, shouldRetire: false })) {
    state.completedTools.add(toolCallId);
    noteCallOver(state, toolCallId);
  }
  if (isRowFirst) {
    answerCall();
  }
}

export { endCall };
