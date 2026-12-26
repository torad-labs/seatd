import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatState } from "./seat.types.ts";

/** The command an operator runs to end scopes by hand, as the host's containment writes it. */
type ReclaimCommand = (scopes: readonly ScopeName[]) => string;

function describeSurvivors(survivors: readonly ScopeName[], reclaim: ReclaimCommand): string {
  if (survivors.length === 0) {
    return "";
  }
  return ` + ${survivors.length} prior-generation scope(s) still live; reclaim with: ${reclaim(survivors)}`;
}

/**
 * Whether a seat holds a slot. A seat that exited but whose scope is not proven empty still does,
 * and so does a stuck one; a settled seat kept for `list` does not (`server/Dispatch.kt:790`).
 */
export function occupiesCapacity(state: SeatState): boolean {
  switch (state.kind) {
    case "spawning":
    case "live":
    case "killing":
    case "exitedAwaitingScope":
    case "stuck":
      return true;
    case "absent":
    case "settled":
    case "removed":
      return false;
    default: {
      const unreachable: never = state;
      throw new Error(`unhandled seat state: ${JSON.stringify(unreachable)}`);
    }
  }
}

export interface CapacityCount {
  /** This daemon's seats that occupy a slot. */
  readonly occupied: readonly SeatState[];
  /** Seat scopes alive on the host that belong to no seat of this daemon, such as a previous run's. */
  readonly survivors: readonly ScopeName[];
  readonly maxSeats: number;
  /** False until a complete scan proves how many prior-generation scopes exist. */
  readonly isSurvivorSetKnown?: boolean | undefined;
  /** Why no scan on this host can prove it. */
  readonly scanImpossible?: string | undefined;
}

/** Survivors count toward the ceiling and are never adopted (`server/Dispatch.kt:847-865`). */
export function isCapacityOpen(count: CapacityCount): boolean {
  return (
    count.isSurvivorSetKnown !== false && count.occupied.length + count.survivors.length < count.maxSeats
  );
}

/** The refusal's journal detail, which names the reclaim command for survivors (`server/Dispatch.kt:893-911`). */
export function describeCapacityRefusal(count: CapacityCount, reclaim: ReclaimCommand): string {
  if (count.isSurvivorSetKnown === false && count.scanImpossible !== undefined) {
    return `SEAT_CAPACITY_EXHAUSTED: the seats an earlier seatd left running cannot be counted here: ${count.scanImpossible}`;
  }
  const live = count.occupied.filter(
    (state) => state.kind !== "exitedAwaitingScope" && state.kind !== "stuck",
  ).length;
  const survivorDetail = describeSurvivors(count.survivors, reclaim);
  return (
    `SEAT_CAPACITY_EXHAUSTED: ${count.occupied.length}/${count.maxSeats} seats occupied ` +
    `(${live} live, ${count.occupied.length - live} exited-with-pending-scope)${survivorDetail}`
  );
}
