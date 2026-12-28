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
 * drawn as a trigger line. Any other line is a bubble of the person's. It is their own turn when it has no `origin`
 * at all, or the origin kind `human` with `promptSource` `sdk`, which is how Claude Code records a message typed
 * through the SDK: an origin of any other kind, or of no kind, counts as not typed.
 *
 * What seatd notes on the row of a message its inbox delivered (`InboxNote`) is in the row's `origin`, where the
 * daemon reads it (`pipeInbox.records.provisional` matches `origin.inboxIntake`), a daemon older than this launcher
 * included. So that row is written as a typed message that came through the SDK, and Desktop counts it as the
 * person's own (`inboxAuthorOf`). The row's inbox origin is made here and read here (`inboxNoteOf`), nowhere else.
 *
 * The frame is always the line itself.
 *
 *  author                         the line                         the row
 *  the person, in Desktop         no mark                          no mark
 *  the person, by the seat inbox  seatdInbox                       origin human with the inbox note, promptSource sdk
 *  a program's notice             isSynthetic                      isMeta, origin unclassified
 *  Desktop itself                 isSynthetic and its origin       isMeta, that origin
 *  another session                origin peer, isMeta or not       isMeta, that origin
 *  a schedule's wake-up           isMeta, wakeupSource, no origin  isMeta, wakeupSource, no origin
 *  a stop request for `agy`       isSynthetic, origin seatd_stop   isMeta, that origin
 */

/** What Claude Code names the source of a wake-up a schedule made. */
const SCHEDULE_WAKEUP = "schedule_wakeup";
/** The origin kind of a message the person typed, and how Claude Code says one came through the SDK. */
const HUMAN_ORIGIN = "human";
const SDK_PROMPT = "sdk";
/** The origin of a message that has `agy` end a task, in the queue while no `agy` is open to be told at once. */
const STOP_ORIGIN = "seatd_stop";

/** Who a message's transcript row says wrote it. */
interface RecordedAuthor {
  readonly origin?: JsonRecord | undefined;
  readonly isMeta?: boolean | undefined;
  readonly wakeupSource?: string | undefined;
  readonly promptSource?: string | undefined;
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

/** The wake-up source a line names, when it is a wake-up as Desktop draws one: an `isMeta` line with no origin. */
function wakeupSourceOf(line: JsonRecord): string | undefined {
  if (line.isMeta !== true || line.origin !== undefined) {
    return undefined;
  }
  return stringField(line, "wakeupSource");
}

/**
 * Who a message's transcript row says wrote it, read from its line. `isSynthetic` itself is never written down, so a
 * line that carries it is recorded as Claude Code records a message no person wrote: `isMeta`, and the origin kind
 * `unclassified` where the line names none. Another session's message is recorded under `isMeta` too, whether its
 * line came with the mark (a peer's over the socket) or without (Desktop's own line and the daemon's). A wake-up is
 * recorded with the marks its frame has. Anything else is the person's, and is recorded with the origin its line
 * has (the kind `human` among them), or none.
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

/** The note as an origin holds it. */
function notedOrigin(note: InboxNote): JsonRecord {
  let inboxIntake: string | undefined;
  if (note.isIntakePending) {
    inboxIntake = "pending";
  }
  return wireObject([
    ["seatdInbox", true],
    ["agySessionId", note.agySessionId],
    ["inboxIntake", inboxIntake],
  ]);
}

/**
 * Who the row of a message seatd's inbox delivered says wrote it, with seatd's note in its origin. The person's
 * message, whose line bears no author's mark, is recorded as Claude Code records one typed through the SDK: the
 * origin kind `human` and `promptSource` `sdk`, which Desktop counts as the person's own turn. A message of another
 * author keeps the marks its line gives it.
 */
function inboxAuthorOf(line: JsonRecord, note: InboxNote): RecordedAuthor {
  const author = recordedAuthorOf(line);
  if (author.isMeta === true) {
    return { ...author, origin: { ...author.origin, ...notedOrigin(note) } };
  }
  const origin = { kind: HUMAN_ORIGIN, ...author.origin, ...notedOrigin(note) };
  return { origin, promptSource: SDK_PROMPT };
}

/**
 * The origin of the queue record of a message seatd's inbox delivered while a turn ran: the line's own, marked as
 * the inbox's, which the daemon reads there.
 */
function inboxQueuedOrigin(origin: JsonRecord | undefined): JsonRecord {
  return { ...origin, seatdInbox: true };
}

/**
 * The note on a transcript's user row, if seatd's inbox delivered its message. It is read from the origin whatever
 * kind the origin names: rows written before the kind was hold the note with none.
 */
function inboxNoteOf(record: JsonRecord): InboxNote | undefined {
  const origin = recordField(record, "origin");
  if (origin === undefined || origin.seatdInbox !== true) {
    return undefined;
  }
  return {
    agySessionId: stringField(origin, "agySessionId"),
    isIntakePending: origin.inboxIntake === "pending",
  };
}

export type { OwnMessage, RecordedAuthor };
export {
  inboxAuthorOf,
  inboxNoteOf,
  inboxQueuedOrigin,
  ownShownLine,
  ownShownOf,
  ownUserLine,
  recordedAuthorOf,
  STOP_ORIGIN,
  userReplayFrame,
};
