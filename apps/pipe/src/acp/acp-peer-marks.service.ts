import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import { PEER_READ_REASON } from "./acp-peer-owed.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { messageTextOf } from "./acp-transcript.policy.ts";
import { isNativeEndTurn } from "./acp-turn-end.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * What the bridge writes to the Claude transcript about a peer message's passage through a running turn, which is
 * what a conversation opened after a crash reads to know whether it still owes the message to `agy`
 * (`acp-peer-owed.policy.ts`). Each line is a required one: it settles on disk or it rejects, and a message is given
 * to `agy` only once its record is written, so a sender told `delivered` is never told it of a message no record
 * holds.
 */

/**
 * The peer's enqueue record and then its `dequeue`, the transcript's mark that `agy` is being given the message:
 * a message with both and no line of its own is the one a conversation opened after a crash still owes `agy`
 * (`acp-peer-owed.policy.ts`). It rejects when either could not be written, and then nothing is given.
 */
async function takenOf(live: LiveSession, entry: QueuedUserAction): Promise<void> {
  await enqueuedOf(live, entry);
  await live.drawer.persistQueueOperation({
    operation: "dequeue",
    commandUuid: entry.uuid,
    content: undefined,
    reason: undefined,
  });
}

/** The peer's enqueue record, written as it was queued or now; it rejects when it could not be written. */
function enqueuedOf(live: LiveSession, entry: QueuedUserAction): Promise<void> {
  return (
    entry.enqueued ??
    live.drawer.persistQueueOperation({
      operation: "enqueue",
      commandUuid: entry.uuid,
      content: messageTextOf(recordField(entry.line, "message")),
      reason: undefined,
      origin: recordField(entry.line, "origin"),
    })
  );
}

/**
 * `agy` has read a steered peer message whose own line is still due after a foreground tool's result. The transcript
 * records it as absorbed into the running turn, which is what it was, and a conversation `agy` takes back after a
 * crash is not handed it again, since `agy`'s own conversation now holds it (`acp-peer-owed.policy.ts`). With
 * `--agy-reads=off` the bridge sees no read at all, so nothing is marked and such a message is handed over once more
 * on a resume, which is the honest answer when nothing says `agy` kept it.
 */
function markPeerRead(state: AcpSessionState, uuid: string): void {
  const { live } = state;
  const entry = state.steer.unshown.find((unshown) => unshown.uuid === uuid);
  if (live === undefined || entry?.isTaken !== true) {
    return;
  }
  void persistPeerRead(state, live, { uuid, isAnswered: false }).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not record agy's receipt of a peer message: ${describeError(error)}`);
  });
}

/**
 * A read belongs to the native conversation that received the message, not to a future replacement. One marked
 * `answered` belongs to every conversation: the turn that was handed the message has ended with its reply.
 */
function persistPeerRead(
  state: AcpSessionState,
  live: LiveSession,
  mark: { readonly uuid: string; readonly isAnswered: boolean },
): Promise<void> {
  let origin: JsonRecord = { kind: "peer", agySessionId: live.acpSessionId };
  if (mark.isAnswered) {
    origin = { ...origin, answered: true };
  }
  return live.drawer
    .persistQueueOperation({
      operation: "remove",
      commandUuid: mark.uuid,
      content: undefined,
      reason: PEER_READ_REASON,
      origin,
    })
    .catch((error: unknown): void =>
      state.deps.log(`seatd-pipe: could not record agy's receipt of a peer message: ${describeError(error)}`),
    );
}

/**
 * True when the turn ended with `agy`'s reply: its own end, or the reply given while background work goes on. A turn
 * the backend dropped ends as `agy`'s own does, with no reply.
 */
function hasReplied(answer: AcpAnswer): boolean {
  return (
    answer.kind === "result" && answer.backendError === undefined && answer.result.stopReason === "end_turn"
  );
}

/**
 * Confirm the peer text actually carried in the first prompt. A later steer's success alone proves nothing
 * about the first prompt; only an observed read or the original prompt's successful completion does. A turn that
 * also ended with its reply has answered what it was handed, which is what stops a later conversation from being
 * handed the same messages as unanswered.
 */
async function settlePeerHandoff(
  state: AcpSessionState,
  live: LiveSession,
  sent: {
    readonly answer: AcpAnswer;
    readonly original: Promise<AcpAnswer>;
    readonly uuid: string;
    readonly handoff: Handoff | undefined;
  },
): Promise<void> {
  const ids = sent.handoff?.peerUuids ?? [];
  if (ids.length === 0) {
    return;
  }
  // A turn whose `agy` was lost tracks no prompt any more (`endSteerableTurn`): nothing says the prompt was read.
  // An opener refused at the door leaves `unreadPrompts` (`markOpenerRefused`) without `agy` having read it.
  const isTracked = state.steer.activePrompt !== undefined;
  const hasRead = isTracked && !state.steer.isOpenerRefused && !state.steer.unreadPrompts.includes(sent.uuid);
  const hasCompleted = state.steer.activePrompt?.answer === sent.original && isNativeEndTurn(sent.answer);
  if (hasRead || hasCompleted) {
    const isAnswered = hasReplied(sent.answer);
    await Promise.all(ids.map((uuid) => persistPeerRead(state, live, { uuid, isAnswered })));
  }
}

export { markPeerRead, settlePeerHandoff, takenOf };
