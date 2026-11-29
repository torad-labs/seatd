import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { AuthorizationDecision, Denial } from "./authorization.types.ts";

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

export type Verdict = "allowed" | Denial;

/**
 * One row of the matrix: a verb, and the attach principal's verdict on its own seat, on another seat
 * and on no target. The host, a role and a seat have no column: each is allowed every verb on every
 * target (`unrestricted`).
 */
export interface MatrixRow {
  readonly verb: string;
  readonly attachSelf: Verdict;
  readonly attachOther: Verdict;
  readonly attachNone: Verdict;
}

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
/** Every principal with the host's rights: the host, two configured roles and a seat. */
export const unrestricted: readonly Principal[] = [
  { kind: "host" },
  roleOf("gym"),
  roleOf("orchestrator"),
  seat,
];
/** What an unrestricted principal may address: the seat's own seat, another seat, and no seat. */
export const targets: readonly (SeatName | undefined)[] = [own, other, undefined];

export function verdictOf(decision: AuthorizationDecision): Verdict {
  if (decision.kind === "allowed") {
    return "allowed";
  }
  return decision.denial;
}
