import type { SeatTable } from "./seat-reader.types.ts";
import type { Pending, Reader, ReaderState } from "./seat-reader-state.types.ts";

/*
 * How a batch of orders reaches one of the daemon's seat readers (seat-reader.adapter.ts): the reader is told the
 * seat table when a transcript is read, and is owed each order's answer from then on.
 */

/** The batch a reader is sent, with the table its transcript orders need. A table that cannot be read drops them. */
function sendBatch(state: ReaderState, reader: Reader, batch: readonly Pending[]): void {
  let orders = batch;
  let table: SeatTable | undefined;
  if (orders.some((pending) => pending.order.kind === "transcript")) {
    try {
      table = state.deps.tableOf();
    } catch (error) {
      state.deps.logger.warn("the seat table could not be read; transcripts are not read this time", {
        error,
      });
      for (const pending of orders.filter((each) => each.order.kind === "transcript")) {
        pending.settle(undefined);
      }
      orders = orders.filter((each) => each.order.kind !== "transcript");
    }
  }
  if (orders.length === 0) {
    return;
  }
  if (reader.sent.length === 0) {
    reader.headSince = performance.now();
  }
  clearTimeout(reader.idle);
  reader.idle = undefined;
  for (const pending of orders) {
    pending.owner = reader;
  }
  reader.sent.push(...orders);
  reader.child.send({ kind: "read", table, orders: orders.map((pending) => pending.order) });
}

export { sendBatch };
