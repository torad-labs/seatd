import { err, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit, SeatGone, SeatLifecycleEvent, SeatRunsDaemon, SeatState } from "./seat.types.ts";

/** The process id a live or killing seat holds, and nothing for any other state. */
export function pidOf(state: SeatState): number | undefined {
  if (state.kind === "live" || state.kind === "killing") {
    return state.pid;
  }
  return undefined;
}

export function scopeOf(state: SeatState): ScopeName | undefined {
  switch (state.kind) {
    case "live":
    case "killing":
      return state.scope;
    case "exitedAwaitingScope":
    case "stuck":
      return state.scope;
    default:
      return undefined;
  }
}

export function exitOf(state: SeatState): SeatExit | undefined {
  switch (state.kind) {
    case "exitedAwaitingScope":
    case "settled":
    case "stuck":
      return state.exit;
    default:
      return undefined;
  }
}

export function hasExited(state: SeatState): boolean {
  return exitOf(state) !== undefined;
}

/**
 * The leader completed before shutdown; scope cleanup still decides its final stamp: natural or fault, or `killed`
 * when the exit followed a kill that a stop is yet to prove.
 */
export function isEndPending(state: SeatState): boolean {
  return state.kind === "exitedAwaitingScope" && state.deferredStamp !== undefined;
}

/** Whether the event has a seat in this state killed: a live one, or by a request one whose scope is being stopped. */
export function isKillEvent(state: SeatState, event: SeatLifecycleEvent): boolean {
  if (state.kind === "exitedAwaitingScope") {
    return event.kind === "killRequested";
  }
  return state.kind === "live" && (event.kind === "killRequested" || event.kind === "backlogHardCap");
}

export function seatRunsDaemon(seat: SeatName): Result<never, SeatRunsDaemon> {
  return err({ kind: "seatRunsDaemon", seat });
}

export function seatGone(seat: SeatName): Result<never, SeatGone> {
  return err({ kind: "seatGone", seat });
}
