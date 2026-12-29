import type { SeatName } from "#kernel/seat-name.ts";

/**
 * How the engine's query answers reach the seat's own process when no chunk is there to carry them.
 *
 * Replies produced while a chunk is being fed go back through `SeatScreens.feed`'s return value, and
 * the seat service writes them. A synchronized update flushed by its deadline has no feed to return
 * through, and the engine holds its replies until that flush, so this one edge exists for it. The
 * composition root satisfies it with the seat service's write.
 */
export interface SeatReplies {
  send(seat: SeatName, bytes: Uint8Array): void;
}
