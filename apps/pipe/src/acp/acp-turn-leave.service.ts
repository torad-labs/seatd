import { faceOf, noteLeaveGiven, noteLeaveRefused } from "./acp-task-lifecycle.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * What the session tells the turn drawer of the leave `agy` asked to run a call: `agy` runs a call only once it is
 * told it may, so a call it was told it may not run was never run, and its turn's end ends its row where it keeps the
 * row of a call that may be running (`settleUnfinishedCall`).
 */

interface DrawerLeaveMethods {
  /** `agy` is told it may run the call Desktop knows by `toolUseId`: from here the call may be running. */
  noteLeaveGiven(toolUseId: string): void;
  /**
   * `agy` is told it may not run the call Desktop knows by `toolUseId`: Desktop refused its card, or the card was
   * withdrawn. Only a call whose card is open in the turn shown is marked: of any other nothing is known.
   */
  noteLeaveRefused(toolUseId: string): void;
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
    noteLeaveRefused: (toolUseId: string): void => noteLeaveRefused(state, toolUseId),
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

export type { DrawerLeaveMethods };
export { isUngrantedCommand, leaveMethodsOf };
