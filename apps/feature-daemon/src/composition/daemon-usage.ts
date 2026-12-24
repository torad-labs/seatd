import type { ScopeUsage } from "#features/usage/scope-usage.port.ts";
import {
  createSeatUsageService,
  type SeatUsageService,
  type UsageSeat,
} from "#features/usage/seat-usage.service.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createNamedSeatsBridge } from "./reading-bridges.ts";

/**
 * Seat usage over the daemon's seats, as a call names them, and what their scopes use (28-seat-groups.md). The root
 * and the server's test world both build it here.
 */
export function buildUsage(deps: {
  readonly seats: {
    list(): readonly UsageSeat[];
    seatOf?(name: SeatName): SeatName;
    hasChangedScope(seat: SeatName): boolean;
  };
  readonly scopes: ScopeUsage;
}): SeatUsageService {
  const { named } = createNamedSeatsBridge(deps.seats);
  return createSeatUsageService({
    seats: { named, hasChangedScope: (seat: SeatName) => deps.seats.hasChangedScope(seat) },
    scopes: deps.scopes,
  });
}
