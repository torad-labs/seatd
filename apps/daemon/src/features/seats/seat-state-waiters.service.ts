import { releaseAfterChange } from "./seat-capacity.service.ts";
import type { SeatCore } from "./seat-core.service.ts";

/**
 * Tells the callers waiting on the seats' states that one changed: each settle waiter (a drain, a tool waiting for a
 * seat to settle) checks again, and the callers held for a seat slot are released once the admission test passes.
 */
export function notifyStateWaiters(core: SeatCore): void {
  for (const waiter of [...core.settleWaiters]) {
    waiter();
  }
  releaseAfterChange(core);
}
