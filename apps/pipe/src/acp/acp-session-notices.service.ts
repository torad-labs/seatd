import type { JsonRecord } from "./acp.types.ts";
import { usageOfSessionUpdate } from "./acp-control.policy.ts";
import { observeToolUpdate, observeTurnText } from "./acp-hook-tools.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { noteContextSize } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { observeTurnUpdate } from "./acp-turn-steer.service.ts";
import { isTerminalToolStatus } from "./acp-turn-tasks.service.ts";

/* What `agy` said, drawn in the person's turn it belongs to, or given to the turn `agy` begins on its own. */

function isDrawnTurnUpdate(update: JsonRecord): boolean {
  const kind = stringField(update, "sessionUpdate");
  if (kind === "tool_call" || kind === "tool_call_update") {
    return true;
  }
  return (stringField(recordField(update, "content"), "text")?.length ?? 0) > 0;
}

function handleSessionUpdate(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  live: LiveSession,
  update: JsonRecord,
): void {
  if (update.sessionUpdate === "usage_update") {
    const { usage } = usageOfSessionUpdate(update);
    if (usage !== undefined) {
      // The context size after agy's latest model call; a turn's spend comes from its prompt result.
      noteContextSize(state, usage);
    }
    return;
  }
  observeToolUpdate(state, update);
  const callId = stringField(update, "toolCallId");
  if (callId !== undefined && isTerminalToolStatus(stringField(update, "status"))) {
    // The leave of a call that ended without reaching the bridge is not left for a later call to use.
    state.desktopGrants.retireCall(callId);
  }
  if (!state.isTurnRunning) {
    wakeup.onUnsolicitedUpdate(update);
    return;
  }
  if (isDrawnTurnUpdate(update)) {
    state.hasTurnDrawnOutput = true;
  }
  wakeup.onTurnUpdate(update);
  live.drawer.onUpdate(update, "driver");
  observeTurnUpdate(state, update);
  observeTurnText(state, update);
}

export { handleSessionUpdate };
