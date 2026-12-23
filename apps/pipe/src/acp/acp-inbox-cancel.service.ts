import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { type PromptRead, withPromptSent, withRead } from "./acp-prompt-reads.policy.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";
import { queueOperationLineOf } from "./acp-transcript.policy.ts";
import type { QueueOperationRecord } from "./acp-turn-drawer.types.ts";
import { isNativeEndTurn } from "./acp-turn-end.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

// JSON-RPC method dispatch/parameter rejection attests the prompt never ran.
const METHOD_NOT_FOUND = -32_601;
const INVALID_PARAMS = -32_602;
/**
 * How `agy` ends its refusal of a prompt it turns away at the door, because the running prompt waits for a permission
 * or question answer or is being stopped: its own word that it does not have the prompt. Seen live from agy 1.5.17
 * for a prompt it was stopping, behind "Can't add this prompt to session …:", and held in its binary for an open
 * permission. The code sent with it is -32603, that of any internal error, so only the words tell.
 */
const SEND_AGAIN = "then send this prompt again";
const DEFAULT_READ_SETTLE_MS = 1000;

/** True when `agy`'s answer says it never took the prompt, which is the only thing that lets it be given again. */
function isPromptNotAdmitted(answer: AcpAnswer): boolean {
  return (
    answer.kind === "refused" &&
    (answer.code === METHOD_NOT_FOUND ||
      answer.code === INVALID_PARAMS ||
      answer.message.includes(SEND_AGAIN))
  );
}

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

/** `agy` is being given this prompt: the text its read will hold is kept until that read is seen. */
function notePromptSent(
  state: AcpSessionState,
  uuid: string,
  prompt: readonly JsonRecord[],
  joined: readonly string[] = [],
): void {
  state.steer.reads = withPromptSent(state.steer.reads, uuid, prompt, {
    joined,
    isPlanMode: state.permissionMode === "plan",
  });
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
    lost: state.steer.lostCopies,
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
async function readSettled(state: AcpSessionState, answer: AcpAnswer, until?: Promise<void>): Promise<void> {
  if (answer.kind !== "ended" && !state.isClosed && state.pendingDeadConnection === undefined) {
    const wait = waitOnTimer(timerOf(state.deps), state.deps.readSettleMs ?? DEFAULT_READ_SETTLE_MS);
    try {
      if (until === undefined) {
        await wait.done;
      } else {
        await Promise.race([wait.done, until]);
      }
    } finally {
      wait.cancel();
    }
  }
  await state.wakeup?.reconcileNow();
}

/** The request's answer decides a message no read has settled, or already had. */
function finishInboxPrompt(
  state: AcpSessionState,
  pending: InboxPrompt,
  outcome: { readonly live: LiveSession; readonly isRejected: boolean },
): void {
  if (!stillAdmitted(state, pending)) {
    return;
  }
  state.steer.inboxPrompts.delete(pending.uuid);
  if (outcome.isRejected) {
    if (pending.cancels.length > 0) {
      trackImmediate(
        state,
        replyInboxWithdrawal(state, { live: outcome.live, uuid: pending.uuid, requests: pending.cancels }),
      );
      return;
    }
    state.interaction.settleInput(pending.uuid, { status: "dropped", reason: "refused by agy" });
    recordInboxOutcome(outcome.live, pending.uuid, "inbox_rejected");
    return;
  }
  recordInboxOutcome(outcome.live, pending.uuid, "inbox_unconfirmed");
  for (const requestId of pending.cancels) {
    state.deps.writeLine(controlOk(requestId, { cancelled: false }));
  }
}

/**
 * Settles a message that began a turn of its own when no read has done so by the time `agy` answers its request. The
 * turn's own end says it was taken, and `agy`'s word that it never took the prompt says it was not. Any other answer,
 * a stopped turn's too, says neither: the message is taken if its read then shows, and is left unsettled if not.
 */
async function settleOwnTurnPrompt(
  state: AcpSessionState,
  pending: InboxPrompt,
  request: { readonly live: LiveSession; readonly answered: Promise<AcpAnswer> },
): Promise<void> {
  const answer = await request.answered;
  if (!stillAdmitted(state, pending)) {
    return;
  }
  // The opener's handoff can resurface as the result after a later steer failed.
  // Only the final native acknowledgment can confirm it, just as for a steer.
  if (isNativeEndTurn(answer) && state.steer.readAtFinish.has(pending.uuid)) {
    confirmInboxPrompt(state, pending.uuid);
    return;
  }
  const isTurnedAway = isPromptNotAdmitted(answer);
  if (!isTurnedAway) {
    await readSettled(state, answer);
  }
  finishInboxPrompt(state, pending, { live: request.live, isRejected: isTurnedAway });
}

function watchInboxResult(
  state: AcpSessionState,
  pending: InboxPrompt,
  request: { readonly live: LiveSession; readonly answered: Promise<AcpAnswer> },
): void {
  settleOwnTurnPrompt(state, pending, request).catch((error: unknown): void =>
    state.deps.log(
      `seatd-pipe: could not settle a message that began a turn of its own: ${describeError(error)}`,
    ),
  );
}

export {
  cancelInboxPrompt,
  confirmInboxPrompt,
  finishInboxPrompt,
  isInboxEntry,
  isPromptNotAdmitted,
  notePromptSent,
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
