import type { Reader, ReaderState } from "./seat-reader-state.types.ts";

/*
 * Which of the daemon's seat readers takes the next orders (seat-reader.adapter.ts). A seat's orders go to one reader
 * at a time: while a reader holds an order of a seat, from the moment it is sent, no other reader is sent one of that
 * seat, so a seat whose files are slow, or never answer, keeps at most one reader busy however often it is asked for,
 * from the first moments of its read. A reader that has been on one order longer than HANDOFF_MS is held: it is sent
 * no new orders, and the orders of other seats it holds and has not begun go back to the queue for another reader, so
 * such a seat holds back only its own reads (10-hot-path-and-performance.md, A seat whose files do not answer).
 */

/** How long a reader may be on one order before the orders behind it go to another reader. */
const HANDOFF_MS = 250;

function isHeld(reader: Reader, now: number): boolean {
  return reader.sent.length > 0 && now - reader.headSince > HANDOFF_MS;
}

/** The seats a reader holds an order of, whose new orders wait for that reader. */
function busySeats(state: ReaderState): Set<string> {
  const seats = new Set<string>();
  for (const reader of state.readers) {
    for (const pending of reader.sent) {
      if (pending.owner === reader) {
        seats.add(pending.order.seat);
      }
    }
  }
  return seats;
}

/** Gives the orders of other seats a held reader has not begun back to the queue, first; answers whether it gave any. */
function handOff(state: ReaderState, reader: Reader, now: number): boolean {
  const [head, ...behind] = reader.sent;
  if (head === undefined || !isHeld(reader, now)) {
    return false;
  }
  const moving = behind.filter(
    (pending) => pending.owner === reader && pending.order.seat !== head.order.seat,
  );
  for (const pending of moving) {
    pending.owner = undefined;
  }
  state.queued.unshift(...moving);
  return moving.length > 0;
}

/** The ready reader that is not held and has the fewest orders, if any. */
function freeReader(state: ReaderState, now: number): Reader | undefined {
  let free: Reader | undefined;
  for (const reader of state.readers) {
    if (
      reader.isReady &&
      !isHeld(reader, now) &&
      (free === undefined || reader.sent.length < free.sent.length)
    ) {
      free = reader;
    }
  }
  return free;
}

export { busySeats, freeReader, handOff };
