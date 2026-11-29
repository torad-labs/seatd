import type { SeatName } from "#kernel/seat-name.ts";

/** What seats needs from access: a seat's own token. */
export interface SeatCredentials {
  /** The seat's 64-hex token. */
  mint(seat: SeatName): string;
  /**
   * The seat takes again the token it was minted at spawn, as its adopted terminal's tag holds it,
   * since its process still carries that token (20-terminal-holder.md section 6.2).
   */
  restore(seat: SeatName, token: string): void;
  /** Whether the seat may take the token again: no other principal holds it. */
  isFree(seat: SeatName, token: string): boolean;
  /** Also closes that seat's attach tokens. */
  revoke(seat: SeatName): void;
}
