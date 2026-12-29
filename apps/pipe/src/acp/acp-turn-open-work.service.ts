import { bindAtTurnEnd } from "./acp-task-launch.service.ts";
import { type HowEnded, settleUnfinishedCall } from "./acp-task-unconfirmed.service.ts";
import { endCompactingShown } from "./acp-turn-compaction.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { tellAfterTurn } from "./acp-turn-model.service.ts";
import { emitToolResultFrame } from "./acp-turn-results.service.ts";
import { closeMessage } from "./acp-turn-stream.service.ts";

/* What a turn still has open for Desktop as it ends, or as its `agy` is lost: its calls and its message. */

/** What a call the turn ended on is answered with, for Desktop and for the session's hooks. */
const UNFINISHED_CALL_TEXT = "The turn ended while agy was still running this call.";
const LOST: HowEnded = { stopReason: undefined, error: "agy was lost" };
const STOPPED: HowEnded = { stopReason: "cancelled", error: undefined };

/**
 * A turn that ends while `agy` still runs a call (a new message or an interrupt closes its own turn) answers the call
 * first, so an ended turn never leaves a call without its result; the real result, if it comes, is not drawn again.
 * A session closed with its turn still going leaves the call as it stands, as Claude Code does when it is ended.
 * What the turn's end leaves of the call's row is `settleUnfinishedCall`'s to say (`acp-task-unconfirmed.service.ts`).
 */
function endOpenWork(state: DrawerState, end: HowEnded, messageEnd: string): void {
  for (const toolCallId of [...state.unansweredToolUses]) {
    // The call's id may be used again once its turn is over: what was witnessed under it until now is this call's,
    // and the id is asked for it no more while `agy` names it no task.
    bindAtTurnEnd(state, state.lifecycle.byFace.get(toolCallId));
    state.answeredAtTurnEnd.add(toolCallId);
    emitToolResultFrame(state, toolCallId, { text: UNFINISHED_CALL_TEXT, isError: false });
    settleUnfinishedCall(state, toolCallId, { end, summary: UNFINISHED_CALL_TEXT });
  }
  endCompactingShown(state, "over");
  closeMessage(state, messageEnd);
}

/**
 * The turn's message is given again, so Desktop is told no end of the turn: only what is open of it is closed. What
 * this `agy` wrote of the turn is all it will write, so what waited for the turn's end is told now (`tellAfterTurn`):
 * a model picked meanwhile is the one that writes the rest.
 */
function breakOff(state: DrawerState, how: { readonly isLost: boolean }): void {
  let end = STOPPED;
  if (how.isLost) {
    end = LOST;
  }
  endOpenWork(state, end, "pause_turn");
  tellAfterTurn(state);
}

export { breakOff, endOpenWork, UNFINISHED_CALL_TEXT };
