import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { Handoff } from "./acp-open-handoff.policy.ts";
import { PEER_READ_REASON } from "./acp-peer-owed.policy.ts";
import { isAwaitingRead } from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { messageTextOf } from "./acp-transcript.policy.ts";
import { isNativeEndTurn } from "./acp-turn-end.service.ts";
import type { QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";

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
 * `answered` belongs to every conversation: a turn of the one that read the message has ended with its reply.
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
 * True when the turn ended with `agy`'s reply: the one given while background work goes on, or its own finish. A finish
 * that names no usage is no sign of a reply, as a killed `agy` gives it too (`settledAnswer`), and neither is one on
 * `agy`'s notice that it could not go on, its quota spent or a call dropped by its backend.
 */
function hasReplied({ nativeFinish, isNoticeLast }: TurnSteerState, answer: AcpAnswer): boolean {
  if (answer.kind !== "result" || answer.result.stopReason !== "end_turn" || isNoticeLast === true) {
    return false;
  }
  return nativeFinish === "with-usage" || !isNativeEndTurn(answer);
}

/** The peer messages a turn's first prompt carried, and what showed that `agy` read that prompt as it answered. */
interface CarriedPeers {
  readonly peerUuids: readonly string[];
  /** The message whose prompt carried them. */
  readonly uuid: string;
  /** `agy`'s transcript showed it read that prompt. */
  readonly hasRead: boolean;
  /** `agy` finished the turn on that prompt. */
  readonly hasFinished: boolean;
}

/**
 * The peer text actually carried in the first prompt. A later steer's success alone proves nothing about the first
 * prompt; only an observed read or the original prompt's successful completion does. Taken as `agy` answers, before
 * the turn lets go of its prompts (`endSteerableTurn`), and settled once the turn's end is known.
 */
function carriedPeersOf(
  state: AcpSessionState,
  sent: {
    readonly answer: AcpAnswer;
    readonly original: Promise<AcpAnswer>;
    readonly uuid: string;
    readonly handoff: Handoff | undefined;
  },
): CarriedPeers {
  const { activePrompt, isOpenerRefused, unreadPrompts } = state.steer;
  // A turn whose `agy` was lost tracks no prompt any more (`endSteerableTurn`): nothing says the prompt was read.
  // An opener refused at the door leaves `unreadPrompts` (`markOpenerRefused`) without `agy` having read it.
  const isTracked = activePrompt !== undefined;
  return {
    peerUuids: sent.handoff?.peerUuids ?? [],
    uuid: sent.uuid,
    hasRead: isTracked && !isOpenerRefused && !unreadPrompts.includes(sent.uuid),
    hasFinished: activePrompt?.answer === sent.original && isNativeEndTurn(sent.answer),
  };
}

/**
 * Confirms the carried messages by the answer the turn really ended with (`settledAnswer`), as a killed `agy` answers
 * at first like one that finished. A turn that ended with its reply has answered every message its conversation had
 * read by then, which is what stops a later conversation from being handed the same messages as unanswered.
 */
async function settlePeerHandoff(
  state: AcpSessionState,
  live: LiveSession,
  turn: { readonly carried: CarriedPeers; readonly answer: AcpAnswer },
): Promise<void> {
  const { peerUuids, uuid: opener, hasRead, hasFinished } = turn.carried;
  // `agy`'s transcript can show the read only after its answer. A finish shows one too, unless `agy` was killed on it.
  const isRead =
    hasRead || !isAwaitingRead(state.steer.reads, opener) || (hasFinished && turn.answer.kind !== "ended");
  let settled: readonly string[] = [];
  if (isRead) {
    settled = peerUuids;
  }
  for (const uuid of settled) {
    live.unansweredPeers.add(uuid);
  }
  const isAnswered = hasReplied(state.steer, turn.answer);
  if (isAnswered) {
    settled = [...live.unansweredPeers];
    live.unansweredPeers.clear();
  }
  await Promise.all(settled.map((uuid) => persistPeerRead(state, live, { uuid, isAnswered })));
}

export type { CarriedPeers };
export { carriedPeersOf, markPeerRead, settlePeerHandoff, takenOf };
