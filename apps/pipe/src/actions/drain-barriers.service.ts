import type { Entry, Ledger } from "./action-ledger.machine.ts";
import { barriers, type DrainState } from "./drain-barriers.machine.ts";

// A drain inspects the receiver, never waits in its queue. An unresolved
// fence may have been written, so it cannot prove transport empty.
function inspectDrain(ledger: Ledger, drain: DrainState, request: Entry): ReturnType<typeof barriers> {
  const pending = ledger.rows.some(
    (row) =>
      row !== request &&
      row.receipt.generation === ledger.generation &&
      row.action.kind !== "drain" &&
      (row.receipt.outcome === "accepted" || row.receipt.outcome === "uncertain"),
  );
  return barriers(drain, pending || drain.generation !== ledger.generation || ledger.isRetired);
}

export { inspectDrain };
