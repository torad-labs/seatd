import type { SeatState } from "./seat.types.ts";

/**
 * The pid a seat started in its scope, while that process may still run, which a scope's stop is given: a containment
 * that places processes by evidence (macOS's session containment) finds a leader whose environment it cannot read, a
 * plain shell's, only through it (.dev/plans/macos-support, milestone 10). Undefined once the leader has exited, but
 * where a pipe seat's caller has started another since.
 */
export function liveLeaderOf(state: SeatState | undefined): number | undefined {
  switch (state?.kind) {
    case "live":
    case "killing":
    case "exitedAwaitingScope":
    case "stuck":
      return state.pid;
    default:
      return undefined;
  }
}
