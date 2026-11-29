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
  readonly seats: { list(): readonly UsageSeat[]; seatOf?(name: SeatName): SeatName };
  readonly scopes: ScopeUsage;
}): SeatUsageService {
  return createSeatUsageService({
    seats: createNamedSeatsBridge(deps.seats),
    scopes: deps.scopes,
  });
}
