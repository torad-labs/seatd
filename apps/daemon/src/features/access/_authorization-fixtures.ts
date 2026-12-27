import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { AuthorizationDecision, CallAccess, Denial } from "./authorization.types.ts";

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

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

/** A configured role's principal, by the name `SEATD_ROLES` would give it. */
export function roleOf(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

export const own = seatName("builder-a");
export const other = seatName("builder-b");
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
