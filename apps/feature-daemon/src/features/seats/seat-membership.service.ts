import type { Membership } from "@seatd/host/containment-membership.port";

/*
 * What the seat service's questions about a process take from where the host places it (`Membership`). Each table
 * names every answer, so an answer the host gains later is placed in each question on purpose, never by default.
 */

/**
 * Whether a live seat's leader is gone from its scope, freeing its slot: only a proof that it is outside. One still
 * entering its scope has not left it, and one the host cannot place is no reason to act.
 */
const PROVES_LEADER_GONE: Readonly<Record<Membership, boolean>> = {
  outside: true,
  inside: false,
  entering: false,
  unknown: false,
};

/**
 * Whether a process is in the scope it names, for adopting it, keeping its name and watching it run: one proven
 * there, and one the host cannot place, as before. A leader still entering its scope is not in it yet, so it does not
 * count.
 */
const COUNTS_AS_IN_SCOPE: Readonly<Record<Membership, boolean>> = {
  inside: true,
  unknown: true,
  entering: false,
  outside: false,
};

function provesLeaderGone(membership: Membership): boolean {
  return PROVES_LEADER_GONE[membership];
}

function countsAsInScope(membership: Membership): boolean {
  return COUNTS_AS_IN_SCOPE[membership];
}

export { countsAsInScope, provesLeaderGone };
