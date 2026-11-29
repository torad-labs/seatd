import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * The token store (05-ports.md). Memory only: tokens die with the daemon, and the next run mints
 * fresh ones (08-repositories-and-storage.md). It holds no clock, so it never judges expiry itself —
 * `expiresAt` marks a grant as single use, and the attach-token machine decides when that grant's
 * time is up and tells the repository to drop it (`server/auth/Auth.kt:88-101`).
 */
export interface TokenRepository {
  /**
   * Stores the grant, retiring whatever token its principal held before, so a reissue leaves exactly
   * one live token per principal (`Auth.kt:145-151`). `expiresAt` is wall time in ms, set only for a
   * minted attach token; a host or seat grant has none and lives until it is revoked or replaced.
   */
  issue(
    token: string,
    grant: { readonly principal: Principal; readonly expiresAt: number | undefined },
  ): void;
  /** Who the token authenticates, without spending it. */
  resolve(token: string): Principal | undefined;
  /**
   * Spends a single-use grant: one with an `expiresAt` resolves once and is gone. A grant without
   * one is never consumed, so presenting a host or seat token does not retire it (`Auth.kt:283-294`).
   */
  consume(token: string): Principal | undefined;
  /**
   * Drops the seat's own grant and every attach grant minted for it, and returns their principals so
   * the connections they authenticated can be destroyed (05-ports.md, `SeatCredentials.revoke`).
   */
  revokeSeat(seat: SeatName): readonly Principal[];
}
