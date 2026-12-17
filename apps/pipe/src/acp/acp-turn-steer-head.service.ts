import type { JsonRecord } from "./acp.types.ts";
import { isHeldByHooks } from "./acp-hook-admission.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { keepsOrderWithMessages } from "./acp-queued-controls.policy.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/* Which queued message may be steered into the running `agy` turn (`steerQueuedUser`). */

/** Only "next" (the default) joins a running turn; "now" interrupts it and "later" waits for its end. */
function isSteerablePriority(line: JsonRecord): boolean {
  const priority = stringField(line, "priority");
  return priority === undefined || priority === "next";
}

/**
 * Whether a queued request holds the messages behind it out of the running turn: one the person made before them that
 * they are written for (`keepsOrderWithMessages`, a mode change). Any other only waits for the turn to end, and holds
 * nothing (`acp-queued-controls.policy.ts`).
 */
function holdsLaterMessages(action: Extract<QueuedAction, { readonly kind: "control" }>): boolean {
  return action.beginMode !== undefined || keepsOrderWithMessages(stringField(action.request, "subtype"));
}

/**
 * The first queued message that may join the running turn now, if any: none past one that may not, keeping the
 * order Desktop sent them in, nor past one a Stop reached (`acp-stop-unsent.service.ts`), whose result comes first,
 * nor past a request that keeps its order with the messages after it.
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
    if (action.kind === "control") {
      if (holdsLaterMessages(action)) {
        return undefined;
      }
    } else if (!state.cancellingMessageUuids.has(action.uuid)) {
      const isIneligible =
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
