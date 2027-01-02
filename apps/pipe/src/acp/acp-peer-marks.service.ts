import { messageOf } from "@seatd/protocol/thrown-error";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { PEER_READ_REASON } from "./acp-peer-owed.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { messageTextOf } from "./acp-transcript.policy.ts";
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
 * crash is not handed it again, since `agy`'s own conversation now holds it (`acp-peer-owed.policy.ts`).
 */
function markPeerRead(state: AcpSessionState, uuid: string): void {
  const { live } = state;
  const entry = state.steer.unshown.find((unshown) => unshown.uuid === uuid);
  if (live === undefined || entry?.isTaken !== true) {
    return;
  }
  notePeerRead(state, live, uuid);
}

/** Records that the conversation holds the message, which waits for its reply; not waited for. */
function notePeerRead(state: AcpSessionState, live: LiveSession, uuid: string): void {
  void persistPeerRead(live, { uuid, isAnswered: false }).catch(unrecordedRead(state));
}

/** What is done when a read could not be recorded: it is logged, and the session goes on. */
function unrecordedRead(state: AcpSessionState): (error: unknown) => void {
  return (error: unknown): void =>
    state.deps.log(`seatd-pipe: could not record agy's receipt of a peer message: ${messageOf(error)}`);
}

/**
 * A read belongs to the native conversation that received the message, not to a future replacement. One marked
 * `answered` belongs to every conversation: a turn of the one that read the message has ended with its reply.
 */
function persistPeerRead(
  live: LiveSession,
  mark: { readonly uuid: string; readonly isAnswered: boolean },
): Promise<void> {
  let origin: JsonRecord = { kind: "peer", agySessionId: live.agySessionId };
  if (mark.isAnswered) {
    origin = { ...origin, answered: true };
  }
  return live.drawer.persistQueueOperation({
    operation: "remove",
    commandUuid: mark.uuid,
    content: undefined,
    reason: PEER_READ_REASON,
    origin,
  });
}

/**
 * True when the turn ended with `agy`'s reply: words it said last, and then finished on or left its background work
 * running after. `agy` can end a turn on a step with no words, as when it only waits for that work: that is no reply.
 */
function hasReplied(state: AcpSessionState, answer: AgentAnswer): boolean {
  const isEnd = answer.kind === "result" && answer.result.stopReason === "end_turn";
  return isEnd && state.wakeup?.hasSaidReply() === true;
}

/**
 * `agy` was told of the peer messages it was still owed: its conversation holds them from here on, and its next reply
 * answers them. That is not the end of the turn they were sent with, which can end before `agy` is told anything.
 */
function markPeersTold(state: AcpSessionState, live: LiveSession, uuids: readonly string[]): void {
  for (const uuid of uuids) {
    live.unansweredPeers.add(uuid);
    notePeerRead(state, live, uuid);
  }
}

/**
 * A turn that ended with its reply has answered every message its conversation had been told of by then, which is what
 * stops a later conversation from being handed the same messages as unanswered.
 */
async function settleAnsweredPeers(
  state: AcpSessionState,
  live: LiveSession,
  answer: AgentAnswer,
): Promise<void> {
  if (!hasReplied(state, answer)) {
    return;
  }
  const answered = [...live.unansweredPeers];
  live.unansweredPeers.clear();
  await Promise.all(
    answered.map((uuid) => persistPeerRead(live, { uuid, isAnswered: true }).catch(unrecordedRead(state))),
  );
}

export { markPeerRead, markPeersTold, settleAnsweredPeers, takenOf };
