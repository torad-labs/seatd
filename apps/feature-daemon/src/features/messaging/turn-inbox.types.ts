import type { SenderEvidence } from "#kernel/launcher.repository.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";

const DAY_MS = 86_400_000;
const KEPT_DAYS = 7;

/** Wall ms from the daemon's Clock. */
export type WallMs = number;

/**
 * How long a message that is over stays in the store, from its `finalAt` (35-durable-turn-inbox.md section 3.3):
 * the longest any caller keeps a record of an id. Pruning at `now` deletes what was over at `now - TURN_INBOX_KEPT_MS`
 * or before.
 */
export const TURN_INBOX_KEPT_MS: WallMs = KEPT_DAYS * DAY_MS;

/** Where a message stands, as the queue's `MessageStatus` names it (35-durable-turn-inbox.md section 3.1). */
export type TurnInboxStage = "waiting" | "entering" | "afterEnter" | "entered" | "returned" | "final";

/** Which door a message came in by: a line on the seat's inbox socket, or the `sendMessage` verb (section 9). */
export type TurnInboxOrigin = "socket" | "verb";

/** A file sent with his words: a reference the sender keeps, never its bytes (section 7). */
export interface TurnAttachment {
  /** Absolute, on the machine seatd runs on. */
  readonly path: string;
  /** What a surface shows, when the sender gave one. */
  readonly name?: string | undefined;
}

/**
 * His words and files as sent (section 6.2). The text that is entered is the row's `text`, composed from these.
 * A message that is over holds `NO_TURN_ITEM`.
 */
export interface TurnItem {
  readonly text: string;
  readonly attachments: readonly TurnAttachment[];
}

/** The item of a message that is over: no words and no files. The store keeps it as `{}`. */
export const NO_TURN_ITEM: TurnItem = { text: "", attachments: [] };

/** What a terminal seat's queue keeps of its seam, so the next daemon knows how far an entry can have got (section 4). */
export interface TerminalFacts {
  readonly kind: "terminal";
  /** 0, or its place among those he sent ahead. */
  readonly nowOrder: number;
  /** The running turn was stopped for it already. */
  readonly isInterrupted: boolean;
  /** Pieces a dialog left in the box. */
  readonly typedPieces: number;
  /** How many times typing began. */
  readonly attempts: number;
  /** An attempt is in flight, since when. */
  readonly typingAt?: WallMs | undefined;
  /** The one Enter was about to be pressed, when. */
  readonly enterAt?: WallMs | undefined;
  /** Entered at. */
  readonly watchFrom?: WallMs | undefined;
  /** The first later look that saw the box clear. */
  readonly boxClearedAt?: WallMs | undefined;
}

/** Where a pipe session's transcript ended before a message's line went. */
export interface TranscriptMark {
  readonly path: string | undefined;
  readonly offset: number;
}

/** A cancel or Send now of a pipe message that is being judged. */
export interface PipeCancel {
  readonly intent: "cancel" | "now";
  readonly isWritten: boolean;
  readonly judgeAt?: WallMs | undefined;
}

/** What a pipe seat's queue keeps of its seam (section 4). */
export interface PipeFacts {
  readonly kind: "pipe";
  /** The uuid its line goes in under. */
  readonly uuid: string;
  readonly target?: PipeTarget | undefined;
  /** The replacement generation whose fresh target this message waits for, if it was admitted while one was pending. */
  readonly targetGeneration?: number | undefined;
  readonly phase: "waiting" | "sending" | "inSession" | "cancelling" | "done";
  readonly isNow: boolean;
  /** A program wrote the message. Absent: a person did, or an earlier daemon stored it. */
  readonly isProgram?: boolean | undefined;
  readonly mark?: TranscriptMark | undefined;
  readonly write: "none" | "handed" | "written" | "unconfirmed";
  readonly cancel?: PipeCancel | undefined;
}

/** The facts of the seam that carries a message. Read back only by the queue that wrote them, never queried. */
export type TurnSeamFacts = TerminalFacts | PipeFacts;

/**
 * One answer about a message as it was written: the JSON text of one object, as `JSON.stringify` writes it. The
 * store keeps answers as they are on disk and never reads them; the queue maps them to and from the wire's
 * `InboxMessageAnswer` (`turn-inbox-answers.service.ts`), since a domain file does not import the protocol.
 */
export type StoredAnswer = string;

/** One row of `turn_inbox`: one message of a person's own turn to one run of a seat (section 3.1). */
export interface StoredTurnMessage {
  /** seatd's uuid for the message, which `sendMessage` answers with. Unique across the store. */
  readonly messageId: string;
  /** The name the seat's process was launched under. */
  readonly seat: SeatName;
  /** The caller's idempotency key. Unique within the seat. */
  readonly id: string;
  readonly origin: TurnInboxOrigin;
  /** The line's `from`, or the verb's principal: a label, never an authority. */
  readonly sender: string;
  /** Original live socket peer, never the caller-supplied label or a grant. */
  readonly senderPeer?: SenderEvidence;
  /** What is entered. `''` once the message is over: the store keeps no words of a message that is over. */
  readonly text: string;
  /** His words and files as sent, the `item` column; `NO_TURN_ITEM` once the message is over. */
  readonly sent: TurnItem;
  /** SHA-256 of his words and his files' paths as admitted, kept after the words go, for `id-conflict`. */
  readonly textHash: string;
  /** The start of the run of the seat it was sent to (section 5.3). */
  readonly run: WallMs;
  readonly stage: TurnInboxStage;
  /** Every answer so far, as it was written, oldest first. */
  readonly answers: readonly StoredAnswer[];
  readonly seam: TurnSeamFacts;
  readonly admittedAt: WallMs;
  readonly updatedAt: WallMs;
  /** When the message was over; undefined while it is not. A message that is over does not open again. */
  readonly finalAt: WallMs | undefined;
}
