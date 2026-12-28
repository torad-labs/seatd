import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Who wrote a user message, as Claude Desktop is told it twice: on the frame it is shown while the session runs, and
 * on the row of the Claude transcript, which it reads when the session is opened again or forked. Desktop draws both
 * by one rule, so both must say the same of the author. Every user line passes here, for Gemini and Codex alike: the
 * frame is the line itself (`userReplayFrame`), and the row's marks are read from the same line
 * (`recordedAuthorOf`). A line seatd writes itself is made here too (`ownUserLine`), with the marks both read.
 *
 * Desktop's rule, from its renderer: a line marked `isSynthetic` or `isMeta` is not drawn, except another session's
 * message (origin kind `peer`), drawn as received, and a wake-up (`isMeta` and `wakeupSource` with no `origin`),
 * drawn as a trigger line. Any other line is a bubble of the person's, and their own turn only when it has no
 * `origin` at all: an origin of a kind Desktop does not know, or of no kind, counts as not typed. So what seatd
 * itself notes on a row is never put in `origin`; it has a field of its own, `seatd` (`inboxNote`).
 *
 *   author                         the line                          the frame      the row
 *   the person, in Desktop         no mark                           the line       no mark
 *   the person, by the seat inbox  seatdInbox                        the line       no mark, and the seatd note
 *   a program's notice             isSynthetic                       the line       isMeta, origin unclassified
 *   Desktop itself                 isSynthetic and its origin        the line       isMeta, that origin
 *   another session                origin peer, isMeta or not        the line       isMeta, that origin
 *   a schedule's wake-up           isMeta, wakeupSource, no origin   the line       isMeta, wakeupSource, no origin
 *   a stop request for `agy`       isSynthetic, origin seatd_stop    the line       isMeta, that origin
 */

/** What Claude Code names the source of a wake-up a schedule made. */
const SCHEDULE_WAKEUP = "schedule_wakeup";
/** The origin of a message that has `agy` end a task, in the queue while no `agy` is open to be told at once. */
const STOP_ORIGIN = "seatd_stop";

/** Who a message's transcript row says wrote it. */
interface RecordedAuthor {
  readonly origin?: JsonRecord | undefined;
  readonly isMeta?: boolean | undefined;
  readonly wakeupSource?: string | undefined;
}

/** A message seatd has for the agent that came by no line of Desktop's. */
type OwnMessage =
  | { readonly author: "peer"; readonly content: string; readonly origin: JsonRecord }
  | { readonly author: "wakeup"; readonly content: string }
  | { readonly author: "stop"; readonly content: string };

/** What seatd notes on the row of a message its inbox delivered. */
interface InboxNote {
  /** The `agy` conversation that was given the message, which holds its words already. */
  readonly agySessionId?: string | undefined;
  /** Whether `agy` has yet to show that it took the message in. */
  readonly isIntakePending: boolean;
}

/** The wake-up source a line names, when it is a wake-up as Desktop draws one: a line with no origin. */
function wakeupSourceOf(line: JsonRecord): string | undefined {
  if (line.origin !== undefined) {
    return undefined;
  }
  return stringField(line, "wakeupSource");
}

/**
 * Who a message's transcript row says wrote it, read from its line. `isSynthetic` itself is never written down, so a
 * line that carries it is recorded as Claude Code records a message no person wrote: `isMeta`, and the origin kind
 * `unclassified` where the line names none. Another session's message is recorded under `isMeta` too, whether its
 * line came with the mark (a peer's over the socket) or without (Desktop's own line and the daemon's). A wake-up is
 * recorded with the marks its frame has. Anything else is recorded with the origin its line has, or none.
 */
function recordedAuthorOf(line: JsonRecord): RecordedAuthor {
  const origin = recordField(line, "origin");
  const wakeupSource = wakeupSourceOf(line);
  if (wakeupSource !== undefined) {
    return { isMeta: true, wakeupSource };
  }
  if (line.isSynthetic === true) {
    return { origin: { kind: "unclassified", ...origin }, isMeta: true };
  }
  if (line.isMeta === true || origin?.kind === "peer") {
    return { origin, isMeta: true };
  }
  return { origin };
}

/**
 * The frame Claude Desktop is shown for a user line while the session runs: the line, as a replay under `uuid`. The
 * session's own lines and the ones a translator read off its wire are framed alike.
 */
function userReplayFrame<Value>(
  sessionId: string,
  line: Readonly<Record<string, Value>>,
  options: { readonly uuid: string },
): Record<string, Value | JsonValue | undefined> {
  return {
    ...line,
    ...wireObject([
      ["type", "user"],
      ["uuid", options.uuid],
      ["session_id", sessionId],
      ["isReplay", true],
    ]),
  };
}

/**
 * The line of a message seatd has for the agent itself, marked so that its frame and its row say the same: another
 * session's message over the peer socket in Claude Code's shape, a schedule's wake-up as Claude Code marks one, and
 * a stop request as a message no person wrote.
 */
function ownUserLine(uuid: string, own: OwnMessage): JsonRecord {
  const message = { role: "user", content: own.content };
  if (own.author === "peer") {
    return wireObject([
      ["type", "user"],
      ["uuid", uuid],
      ["isMeta", true],
      ["parent_tool_use_id", null],
      ["priority", "next"],
      ["message", message],
      ["origin", { kind: "peer", ...own.origin }],
    ]);
  }
  if (own.author === "wakeup") {
    return wireObject([
      ["type", "user"],
      ["uuid", uuid],
      ["isMeta", true],
      ["wakeupSource", SCHEDULE_WAKEUP],
      ["parent_tool_use_id", null],
      ["message", message],
    ]);
  }
  return { type: "user", uuid, isSynthetic: true, origin: { kind: STOP_ORIGIN }, message };
}

/**
 * What a client that never sent a message needs to draw it, from its frame: a peer's came over the socket and a
 * wake-up from the session's own schedule, so no client holds either line. Nothing for a line a client sent.
 */
function ownShownOf(frame: JsonRecord): JsonRecord {
  const origin = recordField(frame, "origin");
  const content = stringField(recordField(frame, "message"), "content");
  if (frame.isMeta !== true || content === undefined) {
    return {};
  }
  if (wakeupSourceOf(frame) !== undefined) {
    return { wakeup: { content } };
  }
  if (origin?.kind === "peer") {
    return { peer: { origin, content } };
  }
  return {};
}

/** The line `ownShownOf` told of, for the client to frame under `uuid`; undefined when it told of none. */
function ownShownLine(uuid: string, shown: Readonly<Record<string, unknown>>): JsonRecord | undefined {
  const { peer, wakeup } = shown;
  if (isJsonRecord(wakeup)) {
    const words = stringField(wakeup, "content");
    if (words !== undefined) {
      return ownUserLine(uuid, { author: "wakeup", content: words });
    }
  }
  if (!isJsonRecord(peer)) {
    return undefined;
  }
  const origin = recordField(peer, "origin");
  const content = stringField(peer, "content");
  if (origin === undefined || origin.kind !== "peer" || content === undefined) {
    return undefined;
  }
  return ownUserLine(uuid, { author: "peer", content, origin });
}

/** seatd's note on a transcript record of a message its inbox delivered, under the record's `seatd` field. */
function inboxNote(note: InboxNote): JsonRecord {
  let inboxIntake: string | undefined;
  if (note.isIntakePending) {
    inboxIntake = "pending";
  }
  return wireObject([
    ["inbox", true],
    ["agySessionId", note.agySessionId],
    ["inboxIntake", inboxIntake],
  ]);
}

function noteIn(held: JsonRecord): InboxNote {
  return {
    agySessionId: stringField(held, "agySessionId"),
    isIntakePending: held.inboxIntake === "pending",
  };
}

/**
 * The note on a transcript's user row, if seatd's inbox delivered its message. A row written before the note had a
 * field of its own keeps it in `origin`, as `seatdInbox`, and transcripts on disk hold such rows.
 */
function inboxNoteOf(record: JsonRecord): InboxNote | undefined {
  const own = recordField(record, "seatd");
  if (own !== undefined && own.inbox === true) {
    return noteIn(own);
  }
  const origin = recordField(record, "origin");
  if (origin !== undefined && origin.seatdInbox === true) {
    return noteIn(origin);
  }
  return undefined;
}

export type { OwnMessage, RecordedAuthor };
export {
  inboxNote,
  inboxNoteOf,
  ownShownLine,
  ownShownOf,
  ownUserLine,
  recordedAuthorOf,
  STOP_ORIGIN,
  userReplayFrame,
};
