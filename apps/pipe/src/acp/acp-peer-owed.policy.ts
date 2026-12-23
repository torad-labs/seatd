import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What a conversation opened after a crash still owes `agy` of the peer messages the transcript records. That is two
 * questions, and they have different answers.
 *
 * A queued message is an `enqueue` record (Claude Code's own), then a `dequeue` when it is taken, then its `user` line
 * when it is shown, or a `remove` when it is taken back. The bridge writes a peer message's `dequeue` before it gives
 * the message to `agy`, and its receipt says `delivered` only once it was given, as the Kotlin bridge's does: so a peer
 * message with a `dequeue` and no `user` line was given to `agy` and never shown. One with only its `enqueue` was still
 * waiting (queued, or held by an open permission) and its sender was never told it was delivered; one taken back was
 * removed. Neither is owed to anyone.
 *
 * Once `agy`'s own transcript shows it read such a message, the bridge writes the `remove` Claude Code writes for a
 * queued message a running turn took in, reason `absorbed_mid_turn`, which is what happened; the seat inbox reads that
 * as absorbed, so no reader meets a record it does not already understand. A conversation `agy` took back by
 * `session/resume` holds everything `agy` read, so it is owed only the messages without that mark. A conversation `agy`
 * refused holds nothing at all, however well `agy` read the message before the crash, so it is owed every message that
 * was given. Both answers come from the transcript alone, so a lost session map loses none.
 *
 * A message is owed until it has been answered. When a turn of the conversation that read it ends with `agy`'s reply,
 * be it the turn that was handed the message or a later one, the read mark the bridge writes says `answered`, and from
 * then on the message is history to every conversation: one `agy` refuses reads its words in the place it arrived, and
 * none is told again that it waits for an answer.
 */

const QUEUE_OPERATION = "queue-operation";
/** Claude Code's own reason for a queued message a running turn took in; here, one `agy` showed it read. */
const PEER_READ_REASON = "absorbed_mid_turn";

/** A peer message given to `agy` and never shown: its uuid and its text. */
interface OwedPeerMessage {
  readonly uuid: string;
  readonly content: string;
}

/**
 * What the transcript says of each peer message: its text, whether it was shown, is settled, read or answered, and
 * the order the messages were taken in.
 */
interface PeerMarks {
  readonly content: Map<string, string>;
  readonly shown: Set<string>;
  readonly settled: Set<string>;
  readonly read: Set<string>;
  readonly answered: Set<string>;
  readonly taken: readonly string[];
}

function isPeerOrigin(record: JsonRecord): boolean {
  return stringField(recordField(record, "origin"), "kind") === "peer";
}

/** What one record says of a message, or nothing when it says nothing of one. */
type PeerMark =
  | { readonly kind: "shown"; readonly uuid: string }
  | { readonly kind: "settled"; readonly uuid: string }
  | { readonly kind: "answered"; readonly uuid: string }
  | { readonly kind: "read"; readonly uuid: string; readonly agySessionId: string | undefined }
  | { readonly kind: "queued"; readonly uuid: string; readonly content: string }
  | { readonly kind: "taken"; readonly uuid: string };

/** A read says which conversation read the message; one marked `answered` says the message has its answer. */
function readMarkOf(uuid: string, origin: JsonRecord | undefined): PeerMark {
  if (origin?.answered === true) {
    return { kind: "answered", uuid };
  }
  return { kind: "read", uuid, agySessionId: stringField(origin, "agySessionId") };
}

function markOf(record: JsonRecord, isQueuedPeer: (uuid: string) => boolean): PeerMark | undefined {
  const kind = stringField(record, "type");
  if (kind === "user") {
    return { kind: "shown", uuid: stringField(record, "uuid") ?? "" };
  }
  if (kind !== QUEUE_OPERATION) {
    return undefined;
  }
  const uuid = stringField(record, "commandUuid") ?? "";
  const operation = stringField(record, "operation");
  if (operation === "remove") {
    // Only a peer message's `absorbed_mid_turn` is a read mark; a typed one's is Claude Code's own and settles it,
    // since a `remove` carries no origin of its own. The `enqueue` before it is what says whose the message is.
    if (isQueuedPeer(uuid) && stringField(record, "reason") === PEER_READ_REASON) {
      return readMarkOf(uuid, recordField(record, "origin"));
    }
    return { kind: "settled", uuid };
  }
  if (operation === "enqueue" && isPeerOrigin(record)) {
    return { kind: "queued", uuid, content: stringField(record, "content") ?? "" };
  }
  if (operation === "dequeue" && isQueuedPeer(uuid)) {
    return { kind: "taken", uuid };
  }
  return undefined;
}

function peerMarksOf(records: readonly JsonRecord[], agySessionId?: string): PeerMarks {
  const content = new Map<string, string>();
  const shown = new Set<string>();
  const settled = new Set<string>();
  const read = new Set<string>();
  const answered = new Set<string>();
  const taken: string[] = [];
  for (const record of records) {
    const mark = markOf(record, (uuid: string): boolean => content.has(uuid));
    if (mark?.kind === "queued") {
      content.set(mark.uuid, mark.content);
    } else if (mark?.kind === "shown") {
      shown.add(mark.uuid);
    } else if (mark?.kind === "settled") {
      settled.add(mark.uuid);
    } else if (mark?.kind === "answered") {
      answered.add(mark.uuid);
    } else if (mark?.kind === "read" && mark.agySessionId === agySessionId) {
      read.add(mark.uuid);
    } else if (mark?.kind === "taken") {
      taken.push(mark.uuid);
    }
  }
  return { content, shown, settled, read, answered, taken };
}

/** True of a message that was shown, taken back or answered: no conversation is owed it as one still to answer. */
function isDone(marks: PeerMarks, uuid: string): boolean {
  return marks.shown.has(uuid) || marks.settled.has(uuid) || marks.answered.has(uuid);
}

function messagesOf(marks: PeerMarks, isOwed: (uuid: string) => boolean): readonly OwedPeerMessage[] {
  return [...new Set(marks.taken)]
    .filter(isOwed)
    .map((uuid) => ({ uuid, content: marks.content.get(uuid) ?? "" }));
}

/** The peer messages a conversation `agy` refused is owed: every one it was given and never answered, in that order. */
function owedPeerMessagesOf(records: readonly JsonRecord[]): readonly OwedPeerMessage[] {
  const marks = peerMarksOf(records);
  return messagesOf(marks, (uuid) => !isDone(marks, uuid));
}

/** The peer messages a conversation `agy` took back is owed: those it never showed it read, in the order taken. */
function unreadPeerMessagesOf(
  records: readonly JsonRecord[],
  agySessionId: string,
): readonly OwedPeerMessage[] {
  const marks = peerMarksOf(records, agySessionId);
  return messagesOf(marks, (uuid) => !(isDone(marks, uuid) || marks.read.has(uuid)));
}

/** The peer messages a conversation `agy` took back has read and not answered: it holds them, so is not handed them. */
function heldPeerUuidsOf(records: readonly JsonRecord[], agySessionId: string): readonly string[] {
  const marks = peerMarksOf(records, agySessionId);
  return messagesOf(marks, (uuid) => marks.read.has(uuid) && !isDone(marks, uuid)).map(({ uuid }) => uuid);
}

/** The records with each of these messages read as the user's turn at its `dequeue`, where `agy` was given it. */
function withPeerTurns(
  records: readonly JsonRecord[],
  messages: readonly OwedPeerMessage[],
): readonly JsonRecord[] {
  const due = new Map(messages.map((message) => [message.uuid, message.content]));
  return records.map((record): JsonRecord => {
    const command = stringField(record, "commandUuid") ?? "";
    const content = due.get(command);
    if (
      content === undefined ||
      stringField(record, "type") !== QUEUE_OPERATION ||
      stringField(record, "operation") !== "dequeue"
    ) {
      return record;
    }
    due.delete(command);
    return { type: "user", uuid: command, message: { role: "user", content } };
  });
}

/**
 * The records as turns, a peer message `agy` was given and never shown read as the user's turn, at its `dequeue`,
 * where `agy` read it. For a conversation `agy` refused, which is the only one handed the records themselves.
 */
function withOwedPeerTurns(records: readonly JsonRecord[]): readonly JsonRecord[] {
  return withPeerTurns(records, owedPeerMessagesOf(records));
}

/**
 * The records as turns, a peer message that was answered and never shown read as the user's turn in the place it
 * arrived. No line of its own says its words, so without this a conversation `agy` refused would read the answer and
 * never the message it answers.
 */
function withAnsweredPeerTurns(records: readonly JsonRecord[]): readonly JsonRecord[] {
  const marks = peerMarksOf(records);
  const answered = messagesOf(
    marks,
    (uuid) => marks.answered.has(uuid) && !(marks.shown.has(uuid) || marks.settled.has(uuid)),
  );
  return withPeerTurns(records, answered);
}

export type { OwedPeerMessage };
export {
  heldPeerUuidsOf,
  owedPeerMessagesOf,
  PEER_READ_REASON,
  unreadPeerMessagesOf,
  withAnsweredPeerTurns,
  withOwedPeerTurns,
};
