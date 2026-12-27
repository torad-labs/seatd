import type { SeatName } from "#kernel/seat-name.ts";
import type { StoredTurnMessage, WallMs } from "./turn-inbox.types.ts";

/**
 * The turn inbox's messages (35-durable-turn-inbox.md section 3): one row per message of a person's own turn,
 * kept from before its first receipt until seven days after it is over. Synchronous; each operation is one
 * statement and commits its row on its own.
 *
 * A row's `seat`, `id`, `messageId`, `origin`, `sender`, `textHash`, `run` and `admittedAt` are fixed at the insert.
 * Whenever a row is written with `finalAt`, it is stored with `text` `''` and `sent` `NO_TURN_ITEM`, whatever it was
 * handed: the store never keeps the words of a message that is over.
 */
export interface TurnInboxRepository {
  /** Stores a new message. Throws when its `messageId`, or its `id` within its seat, is already stored. */
  insert(message: StoredTurnMessage): void;
  /**
   * Rewrites the stored message with the same `messageId`: its `stage`, `answers`, `seam`, `text`, `sent`,
   * `updatedAt` and `finalAt`. Throws when no such message is stored, and when it is over and `finalAt` is
   * not given.
   */
  update(message: StoredTurnMessage): void;
  /** Every message of the seat that is not over, in the order they came in. */
  openOf(seat: SeatName): readonly StoredTurnMessage[];
  /** Every unfinished message, including those whose seat does not have a socket. In admission order. */
  listOpen(): readonly StoredTurnMessage[];
  /** The message the seat holds under this id, over or not. */
  find(seat: SeatName, id: string): StoredTurnMessage | undefined;
  /** The message with this `messageId`, over or not. */
  findByMessageId(messageId: string): StoredTurnMessage | undefined;
  /**
   * Deletes every message whose `finalAt` is `overBy` or earlier, and answers how many. A message that is not
   * over is never deleted, however old. The daemon prunes at `now - TURN_INBOX_KEPT_MS`.
   */
  prune(overBy: WallMs): number;
}
