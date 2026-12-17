import type { JsonRecord } from "./acp.types.ts";
import { isHeldByHooks } from "./acp-hook-admission.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/* Which queued message may be steered into the running `agy` turn (`steerQueuedUser`). */

/** Only "next" (the default) joins a running turn; "now" interrupts it and "later" waits for its end. */
function isSteerablePriority(line: JsonRecord): boolean {
  const priority = stringField(line, "priority");
  return priority === undefined || priority === "next";
}

/**
 * The first queued message that may join the running turn now, if any: none past one that may not, keeping the
 * order Desktop sent them in, nor past one a Stop reached (`acp-stop-unsent.service.ts`), whose result comes first.
 */
function steerableHead(state: AcpSessionState, isFreshOnly = false): QueuedUserAction | undefined {
  const canSteer =
    state.deps.canSteerTurns === true &&
    state.isTurnRunning &&
    !state.isClosed &&
    state.pendingPermissions.size === 0 &&
    state.steer.activePrompt !== undefined &&
    state.steer.replied !== undefined;
  if (!canSteer) {
    return undefined;
  }
  for (const action of state.queuedActions) {
    if (action.kind !== "user" || !state.cancellingMessageUuids.has(action.uuid)) {
      const isIneligible =
        action.kind !== "user" ||
        !isSteerablePriority(action.line) ||
        (isFreshOnly && action.steerOrder !== undefined) ||
        state.stoppedMessages?.has(action.uuid) === true;
      if (isIneligible) {
        return undefined;
      }
      if (!isHeldByHooks(state.hookState, action.line)) {
        return action;
      }
    }
  }
  return undefined;
}

export { steerableHead };
