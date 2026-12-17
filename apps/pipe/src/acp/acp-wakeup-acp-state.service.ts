import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { openToolOf } from "./acp-open-tools.policy.ts";
import type { WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * What a turn `agy` began on its own over ACP has under way (`acp-wakeup.service.ts`): the calls it holds open, whether
 * it said text since its last call, by which the turn's quiet end is judged (`armAcpIdleTimer`), and the text no step
 * records yet.
 */

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Follows which `agy` tool calls are open and what text the unsolicited step has said so far. */
function trackAcpUpdateState(state: WakeupState, kind: string, update: JsonRecord): void {
  const toolCallId = stringField(update, "toolCallId");
  const status = stringField(update, "status") ?? "";
  if (kind === "tool_call" && toolCallId !== undefined) {
    state.openAcpTools.set(toolCallId, openToolOf(update));
    state.hasAcpTextOutput = false;
    state.acpStepText = "";
    return;
  }
  if (
    kind === "tool_call_update" &&
    toolCallId !== undefined &&
    TERMINAL_STATUSES.has(status) &&
    state.openAcpTools.delete(toolCallId)
  ) {
    // What `agy` said while the call ran is in no step yet: a later step records it.
    state.hasAcpTextOutput = false;
    return;
  }
  if (kind === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    if (text.length > 0) {
      state.hasAcpTextOutput = true;
      state.acpStepText += text;
      state.acpTurnText += text;
    }
  }
}

export { trackAcpUpdateState };
