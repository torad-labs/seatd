import { seatNamed } from "#kernel/_seat-names.ts";
import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AuthorizationDecision, CallAccess, Denial } from "./authorization.types.ts";

export type Verdict = "allowed" | Denial;

/** A verb open to every caller but an attach one. */
export const OPEN: CallAccess = {
  callers: "everyone",
  attach: "never",
  mode: "exclusive",
  targetRelations: ["self", "owned-child", "granted"],
};
/** A verb open to every caller, an attach one on its own seat. */
export const OWN_SEAT: CallAccess = {
  callers: "everyone",
  attach: "ownSeat",
  mode: "observe",
  targetRelations: ["self", "owned-child", "granted"],
};
/** A verb open to the host alone. */
export const HOST_ONLY: CallAccess = {
  callers: "hostOnly",
  attach: "never",
  mode: "admin",
  targetRelations: ["host"],
};
/** A verb open to a running seat alone. */
export const SEAT_ONLY: CallAccess = {
  callers: "seatOnly",
  attach: "never",
  mode: "observe",
  targetRelations: ["self"],
};

export const own = seatNamed("builder-a");
export const other = seatNamed("builder-b");
export const seat: Principal = { kind: "seat", seat: own };
export const attach: Principal = { kind: "attach", seat: own, mintId: "0000000000000001" };
/** What an unrestricted principal may address: the seat's own seat, another seat, and no seat. */
export const targets: readonly (SeatName | undefined)[] = [own, other, undefined];

export function verdictOf(decision: AuthorizationDecision): Verdict {
  if (decision.kind === "allowed") {
    return "allowed";
  }
  return decision.denial;
}
