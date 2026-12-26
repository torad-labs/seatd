import type { SeatName } from "#kernel/seat-name.ts";
import { killSeat } from "./seat-control.service.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { awaitSpawns, stopLaunches } from "./seat-launches.service.ts";
import { seatKeyOf } from "./seat-names.service.ts";

interface Controls {
  isIsolated(seat: SeatName): boolean;
  stopIsolated(name: SeatName): Promise<boolean> | undefined;
}

export function isolationControls(core: SeatCore): Controls {
  const { deps } = core;
  return {
    isIsolated: (seat: SeatName): boolean =>
      core.runtimes.get(seatKeyOf(core, seat))?.request?.isolation !== undefined ||
      deps.isolation?.pending(seat) === true,
    stopIsolated(name: SeatName): Promise<boolean> | undefined {
      const seat = seatKeyOf(core, name);
      const owner = core.runtimes.get(seat);
      const id = deps.isolation?.cancel(seat);
      if (id !== undefined) {
        // An incumbent is the caller's target, not a conflicting launch and never a later replacement.
        if (owner !== undefined && owner.request?.isolation?.resourceId !== id) {
          return killSeat(core, { seat, episodeLabel: undefined }).then((outcome) => outcome.ok);
        }
        stopLaunches(core, seat);
        return awaitSpawns(core, seat).then(async () => {
          if (core.runtimes.get(seat)?.request?.isolation?.resourceId === id) {
            await killSeat(core, { seat, episodeLabel: undefined });
          }
          return true;
        });
      }
      if (owner?.request?.isolation === undefined) {
        return;
      }
      return killSeat(core, { seat, episodeLabel: undefined }).then((outcome) => outcome.ok);
    },
  };
}
