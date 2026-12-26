import { faceOf, noteCallOver, noteLeaveGiven, noteLeaveRefused } from "./acp-task-lifecycle.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { emitToolResultFrame } from "./acp-turn-results.service.ts";
import { emitBackgroundTasksSnapshot } from "./acp-turn-stream.service.ts";
import { retireTrackedTask } from "./acp-turn-tasks.service.ts";

/*
 * What the session tells the turn drawer of the leave `agy` asked to run a call: `agy` runs a call only once it is
 * told it may, so a call it was told it may not run was never run: `agy`'s word on it ends its row as one that never
 * ran (`endRefusedCall`), and so does its turn's end, where it keeps the row of a call that may be running
 * (`settleUnfinishedCall`).
 */

interface DrawerLeaveMethods {
  /** `agy` is told it may run the call Desktop knows by `toolUseId`: from here the call may be running. */
  noteLeaveGiven(toolUseId: string): void;
  /**
   * `agy` is told it may not run the call Desktop knows by `toolUseId`: Desktop refused its card, or the card was
   * withdrawn. Only a call whose card is open in the turn shown is marked: of any other nothing is known. `declined` is
   * the call's result as Desktop is shown it, when the person declined the call.
   */
  noteLeaveRefused(toolUseId: string, declined?: string): void;
  /**
   * `agy` asked leave to run the call it knows by `callId`, and was answered here with no card drawn, by a permission
   * mode or a rule: told it may, the call may be running from here, and told it may not, it was never run, as if
   * Desktop had refused its card. Only a call whose card is open in the turn shown is marked: of any other nothing
   * is known, and it is kept.
   */
  noteLeaveAnswered(callId: string, isGiven: boolean): void;
}

function leaveMethodsOf(state: DrawerState): DrawerLeaveMethods {
  return {
    noteLeaveGiven: (toolUseId: string): void => noteLeaveGiven(state, toolUseId),
    noteLeaveRefused: (toolUseId: string, declined?: string): void =>
      noteLeaveRefused(state, toolUseId, declined),
    noteLeaveAnswered: (callId: string, isGiven: boolean): void => {
      const faceId = faceOf(state, callId);
      if (isGiven) {
        noteLeaveGiven(state, faceId);
      } else {
        noteLeaveRefused(state, faceId);
      }
    },
  };
}

/** A command that needed permission and never got it has no launch to keep, even when the session closes. */
function isUngrantedCommand(state: DrawerState, faceId: string): boolean {
  const leave = state.lifecycle.byFace.get(faceId)?.leave;
  const needsLeave = leave === "asked" || leave === "refused";
  return needsLeave && state.trackedTasks.get(faceId)?.taskType === "local_bash";
}

/**
 * `agy` said `text` of a call it was told it may not run, which is how it reports the refusal: true when the call is
 * such a one, and over with this. Claude Code starts no task for a call that is refused, so nothing says that one
 * failed: the row leaves the list of what runs, and only the call's result says what became of it.
 */
function endRefusedCall(state: DrawerState, faceId: string, text: string): boolean {
  const record = state.lifecycle.byFace.get(faceId);
  if (record?.leave !== "refused") {
    return false;
  }
  state.pendingSubagentKills.delete(faceId);
  emitToolResultFrame(state, faceId, { text: record.declined ?? text, isError: true });
  const row = retireTrackedTask(state, faceId);
  if (row === undefined) {
    state.completedTools.add(faceId);
    noteCallOver(state, faceId);
  } else {
    emitBackgroundTasksSnapshot(state, row.taskType === "local_agent" || row.isBackgrounded);
  }
  return true;
}

export type { DrawerLeaveMethods };
export { endRefusedCall, isUngrantedCommand, leaveMethodsOf };
