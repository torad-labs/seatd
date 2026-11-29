import type { NoInboxDetail, SeatIo } from "@seatd/protocol/verb-resolve-session";
import type { SeatName } from "#kernel/seat-name.ts";

/** A live seat as resolution reads it (35-durable-turn-inbox.md section 8). */
export interface ResolvableSeat {
  /** The name its process was launched under, which stays its key. */
  readonly seat: SeatName;
  /** The name it is called by now: `seat`, or the one a rename gave it while it runs. */
  readonly name: SeatName;
  /** The start of its process, epoch ms: its run (section 5.3). */
  readonly run: number;
  readonly io: SeatIo;
  /** The Claude Desktop session that started a pipe seat, `local_` and a uuid. */
  readonly desktopId: string | undefined;
  /** Its turn-inbox socket, when it has one. */
  readonly inbox: string | undefined;
  /** Why it has no socket, read when `inbox` is undefined. */
  readonly noInbox: NoInboxDetail;
  /** Stable episode-scoped identifier (`seat_<episode>`), when its generation opened an episode. */
  readonly id?: string | undefined;
}

/**
 * Which conversation a seat's program writes, as the session evidence reads it (26-session-identity.md): `known` only
 * where the inspection says `bound` or `known`, `ambiguous` with the sessions it could be writing, `unknown` otherwise.
 */
export type SeatSessionRead =
  | { readonly kind: "known"; readonly sessionId: string }
  | { readonly kind: "ambiguous"; readonly candidates: readonly string[] }
  | { readonly kind: "unknown" };

/** The seats resolution reads: seatd's own seat table and session evidence, nothing of the machine's. */
export interface SessionResolveSeats {
  /** Every live seat with a running process, in the order the daemon tracks them. */
  live(): readonly ResolvableSeat[];
  /** One seat's conversation, read now: an inspection, which costs a read of its evidence. */
  sessionOf(seat: SeatName): SeatSessionRead;
  /** Optional target alias/id lookup from the seat table (for example a re-registered pipe seat's original `seat_<n>`). */
  seatKeyOf?(name: string): SeatName | undefined;
}
