import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { binaryVersionResponse, sessionUsageResponse } from "./acp-frames.policy.ts";
import {
  cancelInboxPrompt,
  isInboxEntry,
  persistInboxDrop,
  recordWithdrawal,
  replyWithdrawn,
} from "./acp-inbox-cancel.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { writeMcpStatus } from "./acp-mcp-status.service.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";
import { reloadSkills } from "./acp-session-commands.service.ts";
import { contextWindowOf, writeContextUsage } from "./acp-session-context.service.ts";
import { detachDeadAcpSession, interruptAcpTurn } from "./acp-session-detach.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { handleStopTaskControl } from "./acp-session-stop.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Immediate (non-queued) control-plane handlers for `seatd-pipe --acp`: `get_binary_version`, `get_usage`,
 * `get_context_usage`, `mcp_status`, `interrupt`, `cancel_async_message`, `stop_task`, `background_tasks`,
 * `set_permission_mode` and `reload_skills`. These answer immediately even before `initialize` finishes or
 * mid-turn.
 */

/** How long shutdown lingers for an immediate reply still being prepared, once the session is fully withdrawn. */
const IMMEDIATE_REPLY_GRACE_MS = 1000;

async function cancelQueuedInboxMessage(
  state: AcpSessionState,
  matched: QueuedUserAction,
  requestId: string,
): Promise<void> {
  const messageUuid = matched.uuid;
  const existing = state.cancellingMessageUuids.get(messageUuid);
  if (existing !== undefined) {
    existing.push(requestId);
    return;
  }
  const requests = [requestId];
  state.cancellingMessageUuids.set(messageUuid, requests);
  try {
    const isRecorded = await persistInboxDrop(state, {
      live: state.live,
      uuid: messageUuid,
      reason: "cleared_on_cancel",
    });
    if (isRecorded) {
      const currentIndex = state.queuedActions.indexOf(matched);
      if (currentIndex >= 0) {
        state.queuedActions.splice(currentIndex, 1);
      }
      if (!state.isClosed) {
        for (const id of requests) {
          replyWithdrawn(state, id, messageUuid);
        }
      }
      return;
    }
    if (!state.isClosed) {
      for (const id of requests) {
        state.deps.writeLine(controlError(id, "cancel_async_message: withdrawal could not be recorded"));
      }
    }
  } finally {
    state.cancellingMessageUuids.delete(messageUuid);
    state.kickActions();
  }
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
    if (!((await cancelInboxPrompt(state, messageUuid, requestId)) || state.isClosed)) {
      state.deps.writeLine(controlOk(requestId, { cancelled: false }));
    }
    return;
  }
  const matched = state.queuedActions[matchIndex];
  if (matched?.kind === "user" && isInboxEntry(matched)) {
    await cancelQueuedInboxMessage(state, matched, requestId);
    return;
  }
  const [cancelled] = state.queuedActions.splice(matchIndex, 1);
  if (cancelled?.kind === "user" && cancelled.peerDelivery !== undefined) {
    cancelled.peerDelivery.drop("message cancelled");
  } else {
    recordWithdrawal(state, messageUuid);
  }
  if (!state.isClosed) {
    replyWithdrawn(state, requestId, messageUuid);
  }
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

async function writeSessionUsage(state: AcpSessionState, requestId: string): Promise<void> {
  await state.wakeup?.reconcileNow().catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not reconcile before get_usage: ${describeError(error)}`);
  });
  if (state.isClosed) {
    return;
  }
  state.deps.writeLine(
    sessionUsageResponse(requestId, {
      usage: state.lastUsage,
      model: state.currentModel,
      contextWindow: contextWindowOf(state),
    }),
  );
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
    trackImmediate(state, writeSessionUsage(state, requestId), { requestId });
    return true;
  }
  const isInitialized =
    state.live !== undefined || state.hasEmittedSystemInit || state.unusableReason !== undefined;
  if (subtype === "get_context_usage" && isInitialized) {
    trackImmediate(state, writeContextUsage(state, requestId, request), { requestId });
    return true;
  }
  if (subtype === "mcp_status" && isInitialized) {
    trackImmediate(state, writeMcpStatus(state, requestId), { requestId });
    return true;
  }
  if (subtype === "host_sleep_notice") {
    void state.wakeup?.reconcileNow().catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: could not reconcile on host_sleep_notice: ${describeError(error)}`);
    });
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

async function reviveAfterEndedMode(state: AcpSessionState, requestId: string, mode: string): Promise<void> {
  state.permissionMode = mode;
  const revived = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed) {
    return;
  }
  if (revived === undefined) {
    state.deps.writeLine(controlError(requestId, state.unusableReason ?? "agy is unavailable"));
    return;
  }
  state.deps.writeLine(controlOk(requestId));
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
    if (answer.kind === "ended") {
      detachDeadAcpSession(state, live.connection);
      await reviveAfterEndedMode(state, requestId, mode);
      return;
    }
    if (answer.kind !== "result") {
      if (!state.isClosed) {
        state.deps.writeLine(
          controlError(requestId, `set_permission_mode: agy did not take mode ${agyMode}`),
        );
      }
      return;
    }
  }
  state.permissionMode = mode;
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId));
  }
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
    trackImmediate(state, cancelQueuedMessage(state, requestId, request), { requestId });
    return true;
  }
  if (subtype === "stop_task") {
    trackImmediate(state, handleStopTaskControl(state, requestId, request), { requestId });
    return true;
  }
  if (subtype === "background_tasks") {
    handleBackgroundTasksControl(state, requestId, request);
    return true;
  }
  if (subtype === "set_permission_mode") {
    trackImmediate(state, handleSetPermissionMode(state, requestId, request), { requestId });
    return true;
  }
  if (subtype === "reload_skills") {
    trackImmediate(state, reloadSkills(state, requestId), { requestId });
    return true;
  }
  return false;
}

export { finishImmediateControls, handleImmediateControl };
