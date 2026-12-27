import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SeatForeground, SeatForegroundProcess } from "#features/seats/seat-foreground.port.ts";

/**
 * The real `SeatForeground`, over the host's process facts: the group the terminal a seat's process controls shows,
 * and that group leader's command name. A process with no terminal, or one that ended between the two reads, has no
 * foreground to name.
 */
export function createProcForeground(deps: { readonly facts: ProcessFacts }): SeatForeground {
  return {
    foregroundOf: (pid: number): Promise<SeatForegroundProcess | undefined> => {
      const seat = deps.facts.fact(pid);
      if (seat.kind !== "known" || seat.value.foregroundGroup <= 0) {
        return Promise.resolve(undefined);
      }
      const leader = deps.facts.fact(seat.value.foregroundGroup);
      if (leader.kind !== "known") {
        return Promise.resolve(undefined);
      }
      return Promise.resolve({ pid: seat.value.foregroundGroup, command: leader.value.command });
    },
  };
}
