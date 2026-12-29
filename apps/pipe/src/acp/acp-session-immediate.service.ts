import type { JsonRecord } from "./acp.types.ts";
import { answerSideQuestion, writeGeneratedTitle } from "./acp-aside.service.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { UNSUPPORTED_CODE } from "./acp-desktop-commands.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { namingEvery, readerOf } from "./acp-every-name.policy.ts";
import { binaryVersionResponse, sessionUsageResponse } from "./acp-frames.policy.ts";
import {
  cancelInboxPrompt,
  isInboxEntry,
  persistInboxDrop,
  recordWithdrawal,
  replyWithdrawn,
} from "./acp-inbox-cancel.service.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import type { ServedOn } from "./acp-request-decisions.policy.ts";
import { withdrawFromQueue } from "./acp-scheduler.service.ts";
import { handleUpdateQueuedControl } from "./acp-send-now.service.ts";
import { answerRewindFiles, reloadSkills } from "./acp-session-commands.service.ts";
import { contextWindowOf } from "./acp-session-context.service.ts";
import { interruptAgyTurn, waitForFinalization } from "./acp-session-detach.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { scheduleMode } from "./acp-session-mode.service.ts";
import { handleStopTaskControl } from "./acp-session-stop.service.ts";
import {
  writeExport,
  writeMemoryDialog,
  writeSkillsDialog,
  writeTaskOutput,
} from "./acp-session-views.service.ts";
import { recallWaitingSteer } from "./acp-steer-recall.service.ts";
import { stopUnsentMessages } from "./acp-stop-unsent.service.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Immediate (non-queued) control-plane handlers for `seatd-pipe --agy`: the requests the decision table serves
 * `at-once` (`acp-request-decisions.policy.ts`), answered even before `initialize` finishes or mid-turn.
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
      withdrawFromQueue(state, matched);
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
  recallWaitingSteer(state, messageUuid, "withdraw");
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
  const cancelled = matched;
  if (cancelled !== undefined) {
    withdrawFromQueue(state, cancelled);
  }
  state.stoppedMessages?.delete(messageUuid);
  state.interaction.settleInput(messageUuid, { status: "withdrawn", reason: "cancelled" });
  if (cancelled?.kind === "user" && cancelled.peerDelivery !== undefined) {
    cancelled.peerDelivery.drop("message cancelled");
  } else {
    recordWithdrawal(state, messageUuid);
  }
  if (!state.isClosed) {
    replyWithdrawn(state, requestId, messageUuid);
    state.wakeup?.onTurnReadyToEnd();
    state.kickActions();
  }
}

/**
 * Answers Desktop's request to move running work to the background. Nothing makes `agy` let go of a
 * call it holds in the foreground, so nothing is moved here and no row is changed: the answer is `backgrounded: true`
 * only for work `agy` has itself released, and otherwise an explicit `backgrounded: false` with the reason, in the
 * terms of a request this session does not serve. Desktop reads a missing `backgrounded` as true, so it is never left
 * out. Whether the turn can end, and a prompt `agy` still holds, are decided by what `agy` does
 * (`acp-turn-end.service.ts`), never by this request.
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

/** Desktop's Stop: what has not reached `agy` is stopped here, and `agy` is told to cancel what it runs. */
function interruptNow(state: AcpSessionState, requestId: string): void {
  stopUnsentMessages(state);
  interruptAgyTurn(state);
  state.deps.writeLine(controlOk(requestId));
  // One held behind a change `agy` has yet to take waits for nothing now: the runner answers it as stopped.
  state.kickActions();
}

function answerMessageWaiting(state: AcpSessionState, requestId: string, request: JsonRecord): void {
  if (typeof request.waiting !== "boolean") {
    state.deps.writeLine(
      controlError(requestId, "Invalid set_message_waiting: waiting must be true or false"),
    );
    return;
  }
  state.wakeup?.onHostMessageWaiting(request.waiting);
  state.deps.writeLine(controlOk(requestId));
}

/**
 * Settles once every immediate reply already under way has landed, or the grace runs out: a read that never
 * finishes (a skill folder on a stuck mount, say) never holds shutdown.
 */
async function finishImmediateControls(state: AcpSessionState): Promise<void> {
  const landed = Promise.allSettled([...state.pendingImmediate]);
  const grace = waitOnTimer(timerOf(state.deps), IMMEDIATE_REPLY_GRACE_MS);
  await Promise.race([landed, grace.done]);
  grace.cancel();
}

interface Asked {
  readonly requestId: string;
  readonly request: JsonRecord;
}

type AtOnce = (state: AcpSessionState, asked: Asked) => void;

/** A request whose answer takes a while, and holds nothing meanwhile. */
function answeredBy(
  answer: (state: AcpSessionState, requestId: string, request: JsonRecord) => Promise<void>,
): AtOnce {
  return (state: AcpSessionState, { requestId, request }: Asked): void => {
    trackImmediate(state, answer(state, requestId, request), { requestId });
  };
}

/** How each request the table serves `at-once` is served (`acp-request-decisions.policy.ts`). */
const AT_ONCE = readerOf<ServedOn<"at-once">, AtOnce>(
  namingEvery<ServedOn<"at-once">, AtOnce>()([
    [
      "get_binary_version",
      (state: AcpSessionState, { requestId }: Asked): void => {
        state.deps.writeLine(binaryVersionResponse(requestId, state.deps.launch.version));
      },
    ],
    ["get_usage", answeredBy(writeSessionUsage)],
    [
      "host_sleep_notice",
      (state: AcpSessionState, { requestId }: Asked): void => {
        void state.wakeup?.reconcileNow().catch((error: unknown): void => {
          state.deps.log(`seatd-pipe: could not reconcile on host_sleep_notice: ${describeError(error)}`);
        });
        state.deps.writeLine(controlOk(requestId));
      },
    ],
    [
      "set_message_waiting",
      (state: AcpSessionState, { requestId, request }: Asked): void =>
        answerMessageWaiting(state, requestId, request),
    ],
    ["interrupt", (state: AcpSessionState, { requestId }: Asked): void => interruptNow(state, requestId)],
    ["cancel_async_message", answeredBy(cancelQueuedMessage)],
    [
      "update_queued_message",
      (state: AcpSessionState, { requestId, request }: Asked): void => {
        // An answered prompt cannot be stopped. Decide Send now once its result has reached Desktop,
        // before the runner takes the next message, including any steer returned by the finalizer.
        if (state.isFinalizingTurn) {
          const work = waitForFinalization(state).then((): void => {
            if (!state.isClosed) {
              handleUpdateQueuedControl(state, requestId, request);
            }
          });
          trackImmediate(state, work, { requestId });
          return;
        }
        handleUpdateQueuedControl(state, requestId, request);
      },
    ],
    ["stop_task", answeredBy(handleStopTaskControl)],
    [
      "background_tasks",
      (state: AcpSessionState, { requestId, request }: Asked): void =>
        handleBackgroundTasksControl(state, requestId, request),
    ],
    [
      "get_hooks_listing",
      (state: AcpSessionState, { requestId }: Asked): void =>
        state.deps.writeLine(controlOk(requestId, state.deps.hooksListing)),
    ],
    [
      "set_permission_mode",
      (state: AcpSessionState, { requestId, request }: Asked): void =>
        scheduleMode(state, requestId, request),
    ],
    ["reload_skills", answeredBy(reloadSkills)],
    ["get_task_output", answeredBy(writeTaskOutput)],
    ["get_skills_dialog", answeredBy(writeSkillsDialog)],
    ["get_memory_dialog", answeredBy(writeMemoryDialog)],
    ["export_conversation", answeredBy(writeExport)],
    ["side_question", answeredBy(answerSideQuestion)],
    ["generate_session_title", answeredBy(writeGeneratedTitle)],
    [
      "rewind_files",
      (state: AcpSessionState, { requestId }: Asked): void => answerRewindFiles(state, requestId),
    ],
  ]),
);

/** Serves a request the table serves `at-once`, in any state of the session. */
function serveAtOnce(state: AcpSessionState, name: ServedOn<"at-once">, asked: Asked): void {
  AT_ONCE(name)(state, asked);
}

export type { Asked };
export { finishImmediateControls, serveAtOnce };
