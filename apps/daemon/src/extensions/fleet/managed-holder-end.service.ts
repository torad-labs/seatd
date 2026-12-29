import type { SeatName } from "#kernel/seat-name.ts";
import type { ExtensionWaits, SeatView, WaitOutcome } from "#server/verb-extension.port.ts";
import type { Registration } from "./managed.port.ts";
import { isSeatLeft, retire } from "./managed-launch.service.ts";
import { isTerminalGone, terminalOf } from "./managed-terminal.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

function seatsLeft(deps: ManagedDeps, record: Registration): SeatName[] {
  const left: SeatName[] = [];
  if (isSeatLeft(deps, record)) {
    left.push(record.seat);
  }
  if (!isTerminalGone(deps.features.seats, record)) {
    left.push(terminalOf(record.seat));
  }
  return left;
}
/** Resolves at the next change to a seat's record. The look that every wait takes at once is passed over. */
function nextChange(waits: ExtensionWaits, seat: SeatName): Promise<WaitOutcome<SeatView>> {
  let hasLooked = false;
  return waits.seat(seat, (): boolean => {
    const isChange = hasLooked;
    hasLooked = true;
    return isChange;
  });
}
interface Ending {
  readonly deps: ManagedDeps;
  readonly store: TaskStore;
  readonly waits: ExtensionWaits;
}
/** Retry retirement on each seat change, stopping when the call ends or no seat remains to wait on. */
async function released(tools: Ending, holder: Registration, isLastLook = false): Promise<Registration> {
  const { deps, store, waits } = tools;
  const ended = await retire(deps, store, store.launch(holder.request.launchKey) ?? holder);
  if (ended.receipt.status !== "retiring") {
    return ended;
  }
  const left = seatsLeft(deps, ended);
  if (left.length === 0) {
    if (isLastLook) {
      return ended;
    }
    // The seats may have exited during retire. Recheck once before reporting an incomplete stop.
    return await released(tools, ended, true);
  }
  const outcome = await Promise.race(left.map((seat) => nextChange(waits, seat)));
  if (outcome.kind === "ended") {
    return ended;
  }
  return await released(tools, ended);
}

export { released };
