import type { SeatName } from "#kernel/seat-name.ts";
import type { ExtensionWaits, SeatView, WaitOutcome } from "#server/verb-extension.port.ts";
import type { Registration } from "./managed.port.ts";
import { retire } from "./managed-launch.service.ts";
import { isTerminalGone, terminalOf } from "./managed-terminal.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/*
 * The end of a launch whose session another launch takes over, waited for inside that launch's own call
 * (`managed-holder.service.ts`): the wait is on the seats of the launch that is ended, and ends with the call.
 */

/** The seats of a launch that is being ended which are not gone yet: its own, and its terminal's beside it. */
function seatsLeft(deps: ManagedDeps, record: Registration): SeatName[] {
  const { seats } = deps.features;
  const { episode } = record.receipt;
  const own = seats.summary(record.seat);
  const isOwnLeft = own !== undefined && own.id === episode && (!own.hasExited || own.scope !== undefined);
  const left: SeatName[] = [];
  if (episode !== undefined && isOwnLeft) {
    left.push(record.seat);
  }
  if (!isTerminalGone(seats, record)) {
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
/**
 * Ends a launch, and answers it as it is once it is released, or once nothing more is to be waited for: the call has
 * ended, or what holds the launch is no seat of its own. `retire` is asked again at each change to a seat that is left,
 * so the wait ends with the call and no time passes between the seat's end and the answer.
 */
async function released(tools: Ending, holder: Registration, isLastLook: boolean): Promise<Registration> {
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
    // Its seats went while it was asked. What else it waited for then is asked for once more.
    return await released(tools, ended, true);
  }
  const outcome = await Promise.race(left.map((seat) => nextChange(waits, seat)));
  if (outcome.kind === "ended") {
    return ended;
  }
  return await released(tools, ended, false);
}

export { released };
