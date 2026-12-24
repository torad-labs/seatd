import type { SeatState } from "./seat.types.ts";

/**
 * The pid a seat started in its scope, while that process may still run, which a scope's stop is given: a containment
 * that places processes by evidence (macOS's session containment) finds a leader whose environment it cannot read, a
 * plain shell's, only through it (.dev/plans/macos-support, milestone 10). Undefined once the leader has exited.
 */
export function liveLeaderOf(state: SeatState | undefined): number | undefined {
  if (state?.kind === "live" || state?.kind === "killing" || state?.kind === "stuck") {
    return state.pid;
  }
  return undefined;
}
