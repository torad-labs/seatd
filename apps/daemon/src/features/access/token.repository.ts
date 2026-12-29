import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * The token store. Memory only: tokens die with the daemon, and the next run mints fresh ones
 * (docs/architecture.md). It holds no clock and never judges expiry: the attach-token machine
 * decides when an attach grant's time is up and tells the repository to drop it
 * (`server/auth/Auth.kt:88-101`).
 */
export interface TokenRepository {
  /**
   * Stores the grant, retiring whatever token its principal held before, so a reissue leaves exactly
   * one live token per principal (`Auth.kt:145-151`).
   */
  issue(token: string, principal: Principal): void;
  /** Who the token authenticates, without spending it. */
  resolve(token: string): Principal | undefined;
  /** Spends an attach grant, which then resolves no more (`Auth.kt:283-294`). */
  consume(token: string): Principal | undefined;
  /**
   * Drops the seat's own grant and every attach grant minted for it, and returns their principals so
   * the connections they authenticated can be destroyed.
   */
  revokeSeat(seat: SeatName): readonly Principal[];
}
