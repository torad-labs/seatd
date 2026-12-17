import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { UNSUPPORTED_CODE } from "./acp-desktop-commands.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { binaryVersionResponse, sessionUsageResponse } from "./acp-frames.policy.ts";
import {
  cancelInboxPrompt,
  isInboxEntry,
  persistInboxDrop,
  recordWithdrawal,
  replyWithdrawn,
} from "./acp-inbox-cancel.service.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { writeMcpStatus } from "./acp-mcp-status.service.ts";
import { reloadSkills } from "./acp-session-commands.service.ts";
import { contextWindowOf, writeContextUsage } from "./acp-session-context.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { handleSendNowControl } from "./acp-send-now.service.ts";
import { scheduleMode } from "./acp-session-mode.service.ts";
import { handleStopTaskControl } from "./acp-session-stop.service.ts";
import { stopRefusedSteers } from "./acp-stop-steers.service.ts";
import { stopUnsentMessages } from "./acp-stop-unsent.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Immediate (non-queued) control-plane handlers for `seatd-pipe --acp`: `get_binary_version`, `get_usage`,
 * `get_context_usage`, `mcp_status`, `interrupt`, `cancel_async_message`, `update_queued_message` (Send now),
 * `stop_task`, `background_tasks`, `set_permission_mode` and `reload_skills`. These answer immediately even before
 * `initialize` finishes or mid-turn. Requests the session does not serve are answered at once too
 * (`acp-queued-controls.policy.ts`).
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
  state.stoppedMessages?.delete(messageUuid);
  if (cancelled?.kind === "user" && cancelled.peerDelivery !== undefined) {
    cancelled.peerDelivery.drop("message cancelled");
  } else {
    recordWithdrawal(state, messageUuid);
  }
  if (!state.isClosed) {
    replyWithdrawn(state, requestId, messageUuid);
    state.kickActions();
  }
}

/**
 * Answers Desktop's request to move running work to the background. No ACP request makes `agy` let go of a call it
 * holds in the foreground, so nothing is moved here and no row is changed: the answer is `backgrounded: true` only
 * for work `agy` has itself released, and otherwise an explicit `backgrounded: false` with the reason, in the terms
 * of a request this session does not serve. Desktop reads a missing `backgrounded` as true, so it is never left out.
 * Whether the turn can end, and a prompt `agy` still holds, are decided by what `agy` does (`acp-turn-end.service.ts`),
 * never by this request.
 */
function handleBackgroundTasksControl(state: AcpSessionState, requestId: string, request: JsonRecord): void {
  const toolUseId = stringField(request, "tool_use_id");
  let answer = state.live?.drawer.backgroundingOf({ requestId, toolUseId }) ?? {
    isReleased: false,
    reason: "the session has no agent connection",
    hasTask: false,
  };
  // A command that outlived its connection holds no turn: it is in the background, with an `agy` open or none.
  const carried = (state.deps.carriedLaunches?.rows() ?? []).filter(
    (row) => toolUseId === undefined || row.toolUseId === toolUseId,
  );
  if (!answer.hasTask && carried.length > 0) {
    answer = { isReleased: true, reason: "", hasTask: true };
  }
  if (answer.isReleased) {
    state.deps.writeLine(controlOk(requestId, { backgrounded: true }));
    return;
  }
  state.deps.writeLine(
    controlOk(
      requestId,
      wireObject([
        ["backgrounded", false],
        ["error_code", UNSUPPORTED_CODE],
        ["reason", `background_tasks: ${answer.reason}`],
      ]),
    ),
  );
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
    stopUnsentMessages(state);
    stopRefusedSteers(state);
    interruptAcpTurn(state);
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  if (subtype === "cancel_async_message") {
    trackImmediate(state, cancelQueuedMessage(state, requestId, request), { requestId });
    return true;
  }
  if (subtype === "update_queued_message") {
    handleSendNowControl(state, requestId, request);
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
    scheduleMode(state, requestId, request);
    return true;
  }
  if (subtype === "reload_skills") {
    trackImmediate(state, reloadSkills(state, requestId), { requestId });
    return true;
  }
  return false;
}

export { finishImmediateControls, handleImmediateControl };
