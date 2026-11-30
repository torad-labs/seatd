import type { AcpConnection, JsonRecord } from "./acp.types.ts";
import { permissionOutcomeOf } from "./acp-control.policy.ts";
import { controlCancelRequest, controlError, controlOk } from "./acp-control-frames.policy.ts";
import { settleElicitationCard } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { binaryVersionResponse, sessionUsageResponse } from "./acp-frames.policy.ts";
import {
  cancelInboxPrompt,
  isInboxEntry,
  recordWithdrawal,
  replyInboxWithdrawal,
  replyWithdrawn,
} from "./acp-inbox-cancel.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { writeMcpStatus } from "./acp-mcp-status.service.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";
import { reloadSkills } from "./acp-session-commands.service.ts";
import { contextWindowOf, writeContextUsage } from "./acp-session-context.service.ts";
import { type AcpSessionState, settlePendingMcpCalls } from "./acp-session-mcp.service.ts";
import { handleStopTaskControl } from "./acp-session-stop.service.ts";

/*
 * Immediate (non-queued) control-plane handlers for `seatd-pipe --acp`: `get_binary_version`, `get_usage`,
 * `get_context_usage`, `mcp_status`, `interrupt`, `cancel_async_message`, `stop_task`, `background_tasks`,
 * `set_permission_mode` and `reload_skills`. These answer immediately even before `initialize` finishes or
 * mid-turn.
 */

function dropPendingPermissions(state: AcpSessionState): void {
  for (const [questionId, pending] of state.pendingPermissions.entries()) {
    if (pending.kind === "elicitation") {
      settleElicitationCard(state.live, pending, "Cancelled.");
      state.live?.connection.respond(pending.agyRequestId, { action: "cancel" });
    } else {
      state.live?.connection.respond(pending.agyRequestId, permissionOutcomeOf(undefined));
    }
    state.deps.writeLine(controlCancelRequest(questionId));
  }
  state.pendingPermissions.clear();
}

/** Stops the running turn or held background prompt, disarms reply-end, cancels `agy`, and resets wakeup state. */
function interruptAcpTurn(state: AcpSessionState): void {
  dropPendingPermissions(state);
  state.steer.replied = undefined;
  if (!state.isTurnRunning && state.steer.heldPrompt !== undefined) {
    const cancelling = state.steer.heldPrompt.answer;
    state.steer.cancellingPrompt = cancelling;
    const clear = (): void => {
      if (state.steer.cancellingPrompt === cancelling) {
        state.steer.cancellingPrompt = undefined;
      }
    };
    void cancelling.then(clear, clear);
  }
  state.live?.connection.notify("session/cancel", { sessionId: state.live.acpSessionId });
  state.wakeup?.onInterrupt();
}

/** Lets go of a dead `agy`: refuses its open permission questions and MCP calls and forgets the live session. */
function detachDeadAcpSession(state: AcpSessionState, connection: AcpConnection): void {
  if (state.isClosed || state.live?.connection !== connection) {
    return;
  }
  dropPendingPermissions(state);
  settlePendingMcpCalls(state);
  state.steer.cancellingPrompt = undefined;
  state.live.drawer.close();
  state.live = undefined;
}

async function cancelQueuedMessage(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const messageUuid = stringField(request, "message_uuid");
  if (messageUuid === undefined || messageUuid.length === 0) {
    state.deps.writeLine(controlError(requestId, "cancel_async_message: message_uuid must be a string"));
    return;
  }
  const matchIndex = state.queuedActions.findIndex(
    (entry) => entry.kind === "user" && entry.uuid === messageUuid,
  );
  if (matchIndex === -1) {
    if (!(await cancelInboxPrompt(state, messageUuid, requestId))) {
      state.deps.writeLine(controlOk(requestId, { cancelled: false }));
    }
    return;
  }
  const [cancelled] = state.queuedActions.splice(matchIndex, 1);
  if (cancelled?.kind === "user" && isInboxEntry(cancelled)) {
    await replyInboxWithdrawal(state, { live: state.live, uuid: messageUuid, requests: [requestId] });
    return;
  }
  if (cancelled?.kind === "user" && cancelled.peerDelivery !== undefined) {
    cancelled.peerDelivery.drop("message cancelled");
  } else {
    recordWithdrawal(state, messageUuid);
  }
  replyWithdrawn(state, requestId, messageUuid);
}

function handleBackgroundTasksControl(state: AcpSessionState, requestId: string, request: JsonRecord): void {
  const toolUseId = stringField(request, "tool_use_id");
  const isCancelling =
    (state.isTurnRunning && state.steer.replied === undefined) || state.steer.cancellingPrompt !== undefined;
  const isBackgrounded = !isCancelling && (state.live?.drawer.backgroundTasks(toolUseId) ?? false);
  if (toolUseId === undefined) {
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  state.deps.writeLine(controlOk(requestId, { backgrounded: isBackgrounded }));
}

function handleStatusImmediateControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): boolean {
  const subtype = stringField(request, "subtype");
  if (subtype === "get_binary_version") {
    state.deps.writeLine(binaryVersionResponse(requestId, state.deps.launch.version));
    return true;
  }
  if (subtype === "get_usage") {
    void state.wakeup?.reconcileNow();
    state.deps.writeLine(
      sessionUsageResponse(requestId, {
        usage: state.lastUsage,
        model: state.currentModel,
        contextWindow: contextWindowOf(state),
      }),
    );
    return true;
  }
  const isInitialized =
    state.live !== undefined || state.hasEmittedSystemInit || state.unusableReason !== undefined;
  if (subtype === "get_context_usage" && isInitialized) {
    trackImmediate(state, writeContextUsage(state, requestId, request));
    return true;
  }
  if (subtype === "mcp_status" && isInitialized) {
    trackImmediate(state, writeMcpStatus(state, requestId));
    return true;
  }
  if (subtype === "host_sleep_notice") {
    void state.wakeup?.reconcileNow();
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  if (subtype === "set_message_waiting") {
    if (typeof request.waiting !== "boolean") {
      state.deps.writeLine(
        controlError(requestId, "Invalid set_message_waiting: waiting must be true or false"),
      );
      return true;
    }
    if (request.waiting === true) {
      state.wakeup?.onHostMessageWaiting();
    }
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  return false;
}

/** Sets the mode, and the `agy` mode that goes with it (`agyModeOf`); a mode `agy` refuses is not set. */
async function handleSetPermissionMode(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const mode = stringField(request, "mode");
  if (mode === undefined || mode.length === 0) {
    state.deps.writeLine(controlError(requestId, "set_permission_mode: mode must be a string"));
    return;
  }
  const agyMode = agyModeOf(mode);
  const { live } = state;
  if (live !== undefined && agyMode !== undefined) {
    const answer = await live.connection.request("session/set_mode", {
      sessionId: live.acpSessionId,
      modeId: agyMode,
    });
    if (answer.kind !== "result") {
      state.deps.writeLine(controlError(requestId, `set_permission_mode: agy did not take mode ${agyMode}`));
      return;
    }
  }
  state.permissionMode = mode;
  state.deps.writeLine(controlOk(requestId));
}

/** How long shutdown lingers for an immediate reply still being prepared, once the session is fully withdrawn. */
const IMMEDIATE_REPLY_GRACE_MS = 1000;

/** Keeps an immediate reply under way on the session, so close can give it a bounded grace to be written. */
function trackImmediate(state: AcpSessionState, work: Promise<void>): void {
  state.pendingImmediate.add(work);
  void work.then(
    (): void => {
      state.pendingImmediate.delete(work);
    },
    (error: unknown): void => {
      state.pendingImmediate.delete(work);
      state.deps.log(`seatd-pipe: immediate control failed: ${describeError(error)}`);
    },
  );
}

/**
 * Settles once every immediate reply already under way has landed, or the grace runs out: a read that never
 * finishes (a skill folder on a stuck mount, say) never holds shutdown.
 */
async function finishImmediateControls(state: AcpSessionState): Promise<void> {
  const landed = Promise.allSettled([...state.pendingImmediate]);
  await Promise.race([landed, Bun.sleep(IMMEDIATE_REPLY_GRACE_MS)]);
}

function handleImmediateControl(state: AcpSessionState, requestId: string, request: JsonRecord): boolean {
  if (handleStatusImmediateControl(state, requestId, request)) {
    return true;
  }
  const subtype = stringField(request, "subtype");
  if (subtype === "interrupt") {
    interruptAcpTurn(state);
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  if (subtype === "cancel_async_message") {
    trackImmediate(state, cancelQueuedMessage(state, requestId, request));
    return true;
  }
  if (subtype === "stop_task") {
    void handleStopTaskControl(state, requestId, request);
    return true;
  }
  if (subtype === "background_tasks") {
    handleBackgroundTasksControl(state, requestId, request);
    return true;
  }
  if (subtype === "set_permission_mode") {
    void handleSetPermissionMode(state, requestId, request);
    return true;
  }
  if (subtype === "reload_skills") {
    trackImmediate(state, reloadSkills(state, requestId));
    return true;
  }
  return false;
}

export {
  detachDeadAcpSession,
  dropPendingPermissions,
  finishImmediateControls,
  handleImmediateControl,
  interruptAcpTurn,
  trackImmediate,
};
