import type { SeatName } from "#kernel/seat-name.ts";

/**
 * How the engine's query answers reach the seat's own process when no chunk is there to carry them.
 *
 * Replies produced while a chunk is being fed go back through `SeatScreens.feed`'s return value, and
 * the seat service writes them. A synchronized update flushed by its deadline has no feed to return
 * through, and the engine holds its replies until that flush, so this one edge exists for it. The
 * composition root satisfies it with the seat service's write.
 *
 * 03-layers-and-boundaries.md and 05-ports.md say there is no port from screen back into seats,
 * which held while the only reply path was `feed`'s return value. The deadline flush is the case
 * that needs one, and this is it.
 */
export interface SeatReplies {
  send(seat: SeatName, bytes: Uint8Array): void;
}
