import type { JsonRecord } from "./acp.types.ts";
import { isHeldByHooks } from "./acp-hook-admission.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { keepsOrderWithMessages } from "./acp-request-decisions.policy.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/* Which queued message may be steered into the running `agy` turn (`steerQueuedUser`). */

/** Only "next" (the default) joins a running turn; "now" interrupts it and "later" waits for its end. */
function isSteerablePriority(line: JsonRecord): boolean {
  const priority = stringField(line, "priority");
  return priority === undefined || priority === "next";
}

/**
 * Whether a queued request holds the messages behind it out of the running turn: a change the person made before them
 * that they are written for (`shouldKeepOrder` in `acp-request-decisions.policy.ts`, and a mode change), unless it is
 * the same request sent again while the first was served (`queuedControlOf`). Any other only waits for the turn to
 * end, and holds nothing.
 */
function holdsLaterMessages(action: Extract<QueuedAction, { readonly kind: "control" }>): boolean {
  return (
    action.isRepeat !== true && (action.beginMode !== undefined || keepsOrderWithMessages(action.request))
  );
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
    !state.steer.isOpenerRefused &&
    state.steer.activePrompt !== undefined &&
    state.steer.replied !== undefined;
  if (!canSteer) {
    return undefined;
  }
  for (const action of state.queuedActions) {
    const verdict = steerVerdictOf(state, action, isFreshOnly);
    if (verdict === "steer" && action.kind === "user") {
      return action;
    }
    if (verdict === "hold") {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Whether `action` is a steer `agy` refused in the running turn, which is tried again only once a step of that turn
 * ends or a question in it is answered. One refused in an earlier turn is a message like any other in this one, so it
 * joins it in its place, and never holds a message sent after it out of a turn that message can join.
 */
function isRefusedInThisTurn(
  state: AcpSessionState,
  action: Extract<QueuedAction, { readonly kind: "user" }>,
): boolean {
  return action.steerOrder !== undefined && action.steerOrder > (state.promptStop?.steersFrom ?? 0);
}

/**
 * What a queued action means for steering the messages from it on: `steer` it now, `hold` it and everything after
 * it, or `pass` it by (a request that only waits for the turn to end, a message being withdrawn, one `agy` already
 * holds, or one whose hooks have not admitted it yet).
 */
function steerVerdictOf(
  state: AcpSessionState,
  action: QueuedAction,
  isFreshOnly: boolean,
): "steer" | "hold" | "pass" {
  if (action.kind === "control") {
    if (holdsLaterMessages(action)) {
      return "hold";
    }
    return "pass";
  }
  // One `agy` kept unread at a Stop reaches it with the turn's prompt; it waits for that read, or its own turn.
  if (state.cancellingMessageUuids.has(action.uuid) || action.isHeldByAgy === true) {
    return "pass";
  }
  const isIneligible =
    !isSteerablePriority(action.line) ||
    (isFreshOnly && isRefusedInThisTurn(state, action)) ||
    state.stoppedMessages?.has(action.uuid) === true;
  if (isIneligible) {
    return "hold";
  }
  if (isHeldByHooks(state.hookState, action.line)) {
    return "pass";
  }
  return "steer";
}

export { steerableHead };
