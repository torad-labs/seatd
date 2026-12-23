import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { Entry, Ledger } from "./action-ledger.machine.ts";
import { configKey } from "./config-tickets.machine.ts";

// The ledger is the queue. An unanswered write holds its lane across restart, unless whoever wrote it
// queues for itself and only has its writes recorded.
// send_now can pass messages only as far as the nearest configuration barrier.
function promoted(rows: readonly Entry[]): Entry | undefined {
  for (const row of rows) {
    if (configKey(row.action.kind) !== undefined) {
      break;
    }
    if (row.action.kind === "send_now") {
      return row;
    }
  }
  return rows[0];
}
function selectAction(
  state: Ledger,
  isReady: boolean,
  holdsLane: (action: PipeAction) => boolean = (): boolean => true,
): Entry | undefined {
  if (state.isRetired) {
    return undefined;
  }
  const active = state.rows.filter((row) => row.receipt.generation === state.generation);
  const waiting = active.filter((row) => row.receipt.outcome === "accepted");
  const control = waiting.find((row) => row.action.class === "control");
  if (control !== undefined) {
    return control;
  }
  if (
    !isReady ||
    active.some(
      (row) =>
        row.action.class === "ordinary" && row.receipt.outcome === "uncertain" && holdsLane(row.action),
    )
  ) {
    return undefined;
  }
  return promoted(waiting);
}

export { selectAction };
