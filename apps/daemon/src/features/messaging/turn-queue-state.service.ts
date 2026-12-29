import type { InboxAnswer, InboxMessageAnswer, InboxRequest } from "@seatd/protocol/inbox";
import type { Clock } from "#kernel/clock.port.ts";
import type { SenderEvidence } from "#kernel/launcher.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { TurnEntry } from "./turn-entry.port.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import type { StoredTurnMessage, TurnSeamFacts, WallMs } from "./turn-inbox.types.ts";

/** Whoever listens to a message's answers: a connection, for as long as it stays open. */
export interface InboxFollower {
  senderPeer?(): SenderEvidence | undefined;
  write(answer: InboxAnswer): void;
}

/**
 * Where a message is. `waiting` is in seatd's queue (held or not), `entering` is being typed now, `afterEnter` had
 * Enter pressed and a dialog opened instead of the program taking it, `entered` was taken by the program,
 * `returned` was moved back into the box unsent, `final` ended refused, cancelled or handled at the desk.
 */
export type MessageStatus = "waiting" | "entering" | "afterEnter" | "entered" | "returned" | "final";

/** The reason a message waits, and since when (ms). */
export interface MessageHold {
  readonly reason: string;
  readonly since: string;
}

/** What the store fixed of a message when it was admitted (35-durable-turn-inbox.md section 3.1). */
export interface StoredIdentity {
  readonly senderPeer?: SenderEvidence | undefined;
  /** seatd's uuid for the message: its row's key. */
  readonly messageId: string;
  /** SHA-256 of his words as admitted, kept after the words go, for `id-conflict`. */
  readonly textHash: string;
  readonly admittedAt: WallMs;
}

/**
 * What every queue keeps of a message to answer for it and to store it: where it is, its answers, who listens, and
 * the facts of its seam (section 4), which the queue that holds it reads from it.
 */
export interface AnsweredMessage {
  readonly id: string;
  readonly text: string;
  readonly from: string;
  readonly stored: StoredIdentity;
  /** When it was over, once the store has it so; undefined until then. */
  finalAt: WallMs | undefined;
  status: MessageStatus;
  /** Its answers so far: accepted, its latest hold, then entered, returned and its final one. */
  answers: InboxMessageAnswer[];
  readonly followers: Set<InboxFollower>;
  hold: MessageHold | undefined;
  /** Entered, and still watched: it is not settled until the watch ends. */
  isWatched: boolean;
  /** The facts of the seam that carries it, as its row keeps them. */
  seam(): TurnSeamFacts;
}

/** Where a queue keeps its messages, so a restart of seatd loses none of them (35-durable-turn-inbox.md). */
export interface StoringDeps {
  /** Every message's row is written before what it records is sent to a connection or reaches the seat. */
  readonly inbox: TurnInboxRepository;
  /** The run of the seat its messages are sent to (section 5.3). */
  readonly run: WallMs;
  readonly waiting?: readonly StoredTurnMessage[] | undefined;
  isCurrent?(): boolean;
  /** Whether the run recorded its Done and is stopping, so a new message is refused rather than queued. */
  isClosing?(): boolean;
  /**
   * The queue stored and accepted a new message: the run's latest input, which ends any work an earlier message's
   * work id named (`seat-done`). A replay of a message the queue already took is not new input.
   */
  onAccepted?(): void;
  /** A new uuid: each message's `messageId`, and a pipe seat's lines and requests. */
  newId(): string;
  /** SHA-256 of a text, as lowercase hex. The edge computes it, since runtime APIs live in adapters. */
  sha256(text: string): string;
}

/**
 * What a queue answers through: its seat, its log and clock, its store, and the connections that follow the whole
 * seat.
 */
export interface AnsweringState extends StoringDeps {
  readonly seat: SeatName;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly seatFollowers: Set<InboxFollower>;
}

/** One message of the seat, with the answers it has had and everyone listening to it. */
export interface QueuedMessage extends AnsweredMessage {
  readonly id: string;
  /** The text without whitespace, which is how the box is searched for it. */
  readonly squeezed: string;
  status: MessageStatus;
  /** Its answers so far: accepted, its latest hold, then entered, returned and its final one. */
  answers: InboxMessageAnswer[];
  readonly followers: Set<InboxFollower>;
  hold: MessageHold | undefined;
  /** The owner asked to send it ahead of the running turn; larger is later. 0 when he did not. */
  nowOrder: number;
  /** The running turn was stopped for it already, once. */
  isInterrupted: boolean;
  /**
   * How many of its pieces are in the box (an entry a dialog interrupted), 0 for none: its next entry resumes from
   * there, and cancelling it takes them back.
   */
  typedPieces: number;
  /** Entered, and not yet seen idle with an empty box: any of Up, Escape or a rejected request can bring it back. */
  isWatched: boolean;
  /** When it was entered, ms: the watch cannot end on a look taken in that same instant, before the program moved. */
  watchFrom: number;
  /**
   * The first look later than the enter that saw the box clear again, ms; undefined while no look has. Once one
   * has, the message is never `unconfirmed`: the box cleared, and only the idle-with-empty-box settle is left.
   */
  boxClearedAt: number | undefined;
  /** How many times typing began for it. */
  attempts: number;
  /** An attempt is in flight, since when: stored before its first key. */
  typingAt: number | undefined;
  /** The one Enter was about to be pressed, when: stored before it. */
  enterAt: number | undefined;
}

export interface TurnQueueDeps extends StoringDeps {
  readonly seat: SeatName;
  readonly entry: TurnEntry;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Whether the daemon serves: nothing is entered while it does not. */
  isReady(): boolean;
}

/** Everything the queue's parts work on. The parts are functions of this state, so each can be read alone. */
export interface QueueState extends TurnQueueDeps {
  readonly messages: QueuedMessage[];
  readonly byId: Map<string, QueuedMessage>;
  /** Connections that asked `pending`: they hear every message of the seat. */
  readonly seatFollowers: Set<InboxFollower>;
  /** The pass in flight, which a cancel waits for, and whether something asked for another when it ended. */
  busy: Promise<void> | undefined;
  isDirty: boolean;
  isEnded: boolean;
  isDetached: boolean;
  /** Aborts when the queue ends, which stops every entry that has not finished typing. */
  readonly lifetime: AbortController;
  nowCount: number;
}

/** One seat's in-memory queue of messages, spoken only through the inbox socket (docs/harness-profiles.md). */
export interface TurnQueue {
  /** Takes one request a connection read, answering it and everything that follows from it to `follower`. */
  receive(request: InboxRequest, follower: InboxFollower): void;
  /** A connection closed: nothing is lost, its messages stay queued. */
  drop(follower: InboxFollower): void;
  /** Once a second: the head tries again, and the box is looked at for messages that came back. */
  tick(): void;
  ready(): void;
  /**
   * The seat ended or lost its input box: every message not yet final is refused with `reason`, and so is every action
   * not yet answered. All of it is written before this returns, so the connections can be ended right after.
   */
  seatEnded(reason: string): void;
  /** Stops work without writing any ending. */
  detach(): void;
  forgetOver(cutoff: WallMs): void;
  /** Settles once the pass in flight has, for the tests and the daemon's shutdown. */
  settled(): Promise<void>;
}
