import type { NamedSeatsFailure } from "#kernel/named-seats.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ScopeUsage, ScopeUse } from "./scope-usage.port.ts";

/*
 * `seatUsage` (28-seat-groups.md): what each seat's own scope uses, read from its containment for a seat in
 * a group and a seat in none alike. A seat whose figures cannot be read answers why in their place, so one seat
 * never fails the call for the others.
 */

const EXITED = "the seat has exited, and its scope ended with it";
const UNSCOPED = "the seat runs in no scope of its own";
const CHANGED_SCOPE = "the seat's program moved to another scope, whose use is not the seat's alone";

/** A seat as usage reads it from the daemon's list: its leader, and the scope it was started in. */
interface UsageSeat {
  readonly seat: SeatName;
  readonly pid: number | undefined;
  readonly scope: ScopeName | undefined;
  readonly hasExited: boolean;
}

type SeatUsageReading =
  | { readonly seat: SeatName; readonly scope: ScopeName; readonly use: ScopeUse }
  | { readonly seat: SeatName; readonly reason: string };

type SeatUsageFailure = NamedSeatsFailure;

/** The daemon's seats, as a call names them. */
interface UsageSeats {
  /** Every seat the daemon lists when none is named, else each named seat once, in the order first named. */
  named(names: readonly string[] | undefined): Result<readonly UsageSeat[], NamedSeatsFailure>;
  /** Whether the seat's program runs in another scope than the seat's own. */
  hasChangedScope(seat: SeatName): boolean;
}

interface SeatUsageDeps {
  readonly seats: UsageSeats;
  readonly scopes: ScopeUsage;
}

interface SeatUsageService {
  /** `summed` where a seat's use is added up over the processes seen, so its CPU time can fall. */
  readonly accounting: "accounted" | "summed";
  /** Every listed seat's reading, or only the named seats', in the order named; a name no seat has is refused. */
  usageOf(
    names: readonly string[] | undefined,
  ): Promise<Result<readonly SeatUsageReading[], SeatUsageFailure>>;
}

async function readingOf(deps: SeatUsageDeps, row: UsageSeat): Promise<SeatUsageReading> {
  const { seat, pid, scope } = row;
  if (row.hasExited) {
    return { seat, reason: EXITED };
  }
  if (pid === undefined || scope === undefined) {
    return { seat, reason: UNSCOPED };
  }
  if (deps.seats.hasChangedScope(seat)) {
    return { seat, reason: CHANGED_SCOPE };
  }
  const use = await deps.scopes.read({ pid, scope });
  if (!use.ok) {
    return { seat, reason: `the seat's scope cannot be read: ${use.error}` };
  }
  return { seat, scope, use: use.value };
}

function createSeatUsageService(deps: SeatUsageDeps): SeatUsageService {
  return {
    accounting: deps.scopes.accounting ?? "accounted",
    usageOf: async (
      names: readonly string[] | undefined,
    ): Promise<Result<readonly SeatUsageReading[], SeatUsageFailure>> => {
      const chosen = deps.seats.named(names);
      if (!chosen.ok) {
        return chosen;
      }
      return ok(await Promise.all(chosen.value.map((row) => readingOf(deps, row))));
    },
  };
}

export type { SeatUsageDeps, SeatUsageFailure, SeatUsageReading, SeatUsageService, UsageSeat, UsageSeats };
export { createSeatUsageService };
