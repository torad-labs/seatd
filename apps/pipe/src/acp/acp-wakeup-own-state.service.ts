import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { openToolOf } from "./acp-open-tools.policy.ts";
import { closeSelfTurn, settleOwnTool, type WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * What a turn `agy` began on its own through the driver has under way (`acp-wakeup.service.ts`): the calls it holds
 * open, whether it said text since its last call, by which the turn's quiet end is judged (`armIdleTimer`), the
 * text no step records yet, and whether all of the reply that ends the turn was told.
 */

const SYNTHETIC_DONE_STEP: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }> = {
  kind: "tool_result",
  status: "DONE",
  content: "",
  backgroundTaskId: undefined,
  backgroundDescription: undefined,
};

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Follows which `agy` tool calls are open and what text the unsolicited step has said so far. */
function trackOwnUpdate(state: WakeupState, kind: string, update: JsonRecord): void {
  const toolCallId = stringField(update, "toolCallId");
  const status = stringField(update, "status") ?? "";
  if (kind === "tool_call" && toolCallId !== undefined) {
    state.openOwnTools.set(toolCallId, openToolOf(update));
    state.hasOwnText = false;
    state.ownStepText = "";
    return;
  }
  if (
    kind === "tool_call_update" &&
    toolCallId !== undefined &&
    TERMINAL_STATUSES.has(status) &&
    state.openOwnTools.delete(toolCallId)
  ) {
    // What `agy` said while the call ran is in no step yet: a later step records it.
    state.hasOwnText = false;
    return;
  }
  if (kind === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    if (text.length > 0) {
      state.hasOwnText = true;
      state.ownStepText += text;
      state.ownTurnText += text;
    }
  }
}

/** Ends the turn at its recorded reply, once the driver has told all of it. */
function endAtToldReply(state: WakeupState): void {
  const { live } = state.session;
  if (live === undefined || state.awaitedReply === undefined || state.selfTurnSource !== "driver") {
    return;
  }
  if (state.ownTurnText.trimEnd().endsWith(state.awaitedReply.trim())) {
    for (const toolCallId of [...state.openOwnTools.keys()]) {
      settleOwnTool(state, live, toolCallId, SYNTHETIC_DONE_STEP);
    }
    // The transcript has it all: no later step records any of it.
    state.ownStepText = "";
    closeSelfTurn(state, "end_turn");
  }
}

export { endAtToldReply, trackOwnUpdate };
