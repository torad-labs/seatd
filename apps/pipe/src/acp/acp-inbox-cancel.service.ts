import type { AgentAnswer } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { type PromptRead, withRead } from "./acp-prompt-reads.policy.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";
import { queueOperationLineOf } from "./acp-transcript.policy.ts";
import type { QueueOperationRecord } from "./acp-turn-drawer.types.ts";
import { isNativeEndTurn } from "./acp-turn-end.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

const DEFAULT_READ_SETTLE_MS = 1000;

function isInboxEntry(entry: QueuedUserAction): boolean {
  return entry.line.seatdInbox === true && entry.peerDelivery === undefined;
}

function watchInboxPrompt(state: AcpSessionState, entry: QueuedUserAction): InboxPrompt | undefined {
  if (!isInboxEntry(entry)) {
    return undefined;
  }
  const pending: InboxPrompt = { uuid: entry.uuid, cancels: [], onTaken: undefined };
  state.steer.inboxPrompts.set(entry.uuid, pending);
  return pending;
}

/** A not-yet-submitted inbox prompt can be withdrawn while the bridge opens the session or runs admission hooks. */
function stillAdmitted(state: AcpSessionState, pending: InboxPrompt | undefined): boolean {
  return pending === undefined || state.steer.inboxPrompts.get(pending.uuid) === pending;
}

function replyWithdrawn(state: AcpSessionState, requestId: string, uuid: string): void {
  state.deps.writeLine(
    controlOk(
      requestId,
      wireObject([
        ["cancelled", true],
        ["message_uuid", uuid],
      ]),
    ),
  );
}

function recordInboxOutcome(live: LiveSession | undefined, uuid: string, reason: string): void {
  live?.drawer.recordQueueOperation({
    operation: "remove",
    commandUuid: uuid,
    content: undefined,
    reason,
  });
}

interface InboxDrop {
  readonly live: LiveSession | undefined;
  readonly uuid: string;
  readonly reason: "inbox_rejected" | "cleared_on_cancel";
}

/** Before native open, the published process record already names the Desktop transcript. */
async function persistInboxDrop(state: AcpSessionState, drop: InboxDrop): Promise<boolean> {
  const { live, uuid, reason } = drop;
  let status: "withdrawn" | "dropped" = "dropped";
  if (reason === "cleared_on_cancel") {
    status = "withdrawn";
  }
  state.interaction.settleInput(uuid, { status, reason });
  const record: QueueOperationRecord = { operation: "remove", commandUuid: uuid, content: undefined, reason };
  try {
    if (live === undefined) {
      const { deps } = state;
      const sessionId = state.resumeSessionId ?? state.earlySessionId;
      const line = queueOperationLineOf({
        ...record,
        sessionId,
        timestamp: new Date(deps.now()).toISOString(),
      });
      await deps.openTranscript(sessionId).appendLine(line, { isRequired: true });
    } else {
      await live.drawer.persistQueueOperation(record);
    }
    return true;
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: could not record inbox outcome (${reason}): ${describeError(error)}`);
    return false;
  }
}

async function replyInboxWithdrawal(
  state: AcpSessionState,
  withdrawal: {
    readonly live: LiveSession | undefined;
    readonly uuid: string;
    readonly requests: readonly string[];
  },
): Promise<void> {
  const { live, uuid, requests } = withdrawal;
  const isRecorded = await persistInboxDrop(state, { live, uuid, reason: "cleared_on_cancel" });
  if (state.isClosed) {
    return;
  }
  for (const requestId of requests) {
    if (isRecorded) {
      replyWithdrawn(state, requestId, uuid);
    } else {
      state.deps.writeLine(controlError(requestId, "cancel_async_message: withdrawal could not be recorded"));
    }
  }
}

function recordWithdrawal(state: AcpSessionState, uuid: string): void {
  recordInboxOutcome(state.live, uuid, "cleared_on_cancel");
}

/** If this UUID left the queue for submission, the input loop holds only its request ID, never the input stream. */
async function cancelInboxPrompt(state: AcpSessionState, uuid: string, requestId: string): Promise<boolean> {
  const pending = state.steer.inboxPrompts.get(uuid);
  if (pending === undefined) {
    return false;
  }
  if (pending.onTaken === undefined) {
    state.steer.inboxPrompts.delete(uuid);
    await replyInboxWithdrawal(state, { live: state.live, uuid, requests: [requestId] });
  } else {
    pending.cancels.push(requestId);
  }
  return true;
}

/**
 * Publishes taken, once: when `agy`'s transcript shows it read the message, or when its request's answer says so,
 * whichever comes first. A message not yet given to `agy`, or already settled, is left as it is.
 */
function confirmInboxPrompt(state: AcpSessionState, uuid: string): void {
  const pending = state.steer.inboxPrompts.get(uuid);
  if (pending?.onTaken === undefined) {
    return;
  }
  state.steer.inboxPrompts.delete(uuid);
  pending.onTaken();
  for (const requestId of pending.cancels) {
    state.deps.writeLine(controlOk(requestId, { cancelled: false }));
  }
}

/**
 * `agy`'s transcript shows a read: the uuid of the prompt it is the read of, when it is exactly one prompt's, and the
 * messages given with it in that prompt. A seatd message read is taken from here on, whatever its request does later:
 * `agy`'s own conversation now holds it.
 */
function observePromptRead(
  state: AcpSessionState,
  step: { readonly content?: string | undefined; readonly isTruncated?: boolean | undefined },
): Omit<PromptRead, "reads"> {
  const seen = withRead(state.steer.reads, step, {
    isPlanMode: state.permissionMode === "plan",
  });
  state.steer.reads = seen.reads;
  if (seen.read !== undefined) {
    confirmInboxPrompt(state, seen.read);
  }
  return { read: seen.read, joined: seen.joined };
}

/**
 * Gives a message's read the time to show, after an answer that does not itself say what became of the message.
 * `agy` can write that it read a prompt after it answers the prompt's request (measured, agy 1.5.17: a prompt sent
 * as it stopped the running one was answered `cancelled` at once and read afterwards; a read reaches the transcript
 * about a tenth of a second after its prompt is sent), so the transcript is looked at only once that time has
 * passed. An `agy` that is gone writes no more, and is looked at as it is.
 */
async function readSettled(state: AcpSessionState, answer: AgentAnswer): Promise<void> {
  if (answer.kind !== "ended" && !state.isClosed && state.pendingDeadConnection === undefined) {
    const wait = waitOnTimer(timerOf(state.deps), state.deps.readSettleMs ?? DEFAULT_READ_SETTLE_MS);
    try {
      await wait.done;
    } finally {
      wait.cancel();
    }
  }
  await state.wakeup?.reconcileNow();
}

/** The request's answer decides a message no read has settled, or already had. */
function finishInboxPrompt(state: AcpSessionState, pending: InboxPrompt, live: LiveSession): void {
  if (!stillAdmitted(state, pending)) {
    return;
  }
  state.steer.inboxPrompts.delete(pending.uuid);
  recordInboxOutcome(live, pending.uuid, "inbox_unconfirmed");
  for (const requestId of pending.cancels) {
    state.deps.writeLine(controlOk(requestId, { cancelled: false }));
  }
}

/**
 * Native finishes are handoffs: notePromptAnswer and the final poll decide them together with steers. One `agy` gave
 * up before it was given it may be given yet (`recoverBackendDrop`), and is else settled at the turn's end.
 */
function watchInboxResult(
  state: AcpSessionState,
  pending: InboxPrompt,
  request: { readonly live: LiveSession; readonly answered: Promise<AgentAnswer> },
): void {
  const settle = (answer: AgentAnswer): void => {
    const mayBeGiven = answer.kind === "refused" && answer.isUngiven === true;
    if (!stillAdmitted(state, pending) || isNativeEndTurn(answer) || mayBeGiven) {
      return;
    }
    const reading = readSettled(state, answer).then(() => {
      finishInboxPrompt(state, pending, request.live);
    });
    // A stopped opener may still be read after Desktop gets its result.
    pending.settling = reading;
    trackImmediate(state, reading);
  };
  void request.answered.then(settle, (error: unknown): void => {
    state.deps.log(`seatd-pipe: prompt answer rejected while settling inbox: ${describeError(error)}`);
    settle({ kind: "ended" });
  });
}

export {
  cancelInboxPrompt,
  confirmInboxPrompt,
  finishInboxPrompt,
  isInboxEntry,
  observePromptRead,
  persistInboxDrop,
  readSettled,
  recordInboxOutcome,
  recordWithdrawal,
  replyInboxWithdrawal,
  replyWithdrawn,
  stillAdmitted,
  watchInboxPrompt,
  watchInboxResult,
};
