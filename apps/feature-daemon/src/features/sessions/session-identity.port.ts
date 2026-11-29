import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import type { SeatName } from "#kernel/seat-name.ts";

/** A live selection is distinct from an explicit binding that cannot currently be trusted. */
export type SessionTarget =
  | { readonly kind: "unbound" }
  | { readonly kind: "selected"; readonly sessionId: string; readonly selection: string }
  | { readonly kind: "blocked"; readonly reason: string };

export interface SessionIdentity {
  inspectSession(seat: SeatName): SessionInspection;
  sessionTarget(seat: SeatName): SessionTarget;
  bindSession(
    seat: SeatName,
    options: { readonly selection: string; readonly sessionId?: string | undefined },
  ):
    | { readonly ok: true; readonly result: SessionInspection }
    | { readonly ok: false; readonly reason: string };
}
