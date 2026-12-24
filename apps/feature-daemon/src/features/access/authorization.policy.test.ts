import { expect, test } from "bun:test";
import type { Principal } from "#kernel/principal.ts";
import {
  attach,
  HOST_ONLY,
  OPEN,
  OWN_SEAT,
  other,
  own,
  roleOf,
  seat,
  targets,
  type Verdict,
  verdictOf,
} from "./_authorization-fixtures.ts";
import { authorize } from "./authorization.policy.ts";
import type { CallAccess } from "./authorization.types.ts";

/**
 * One kind of access a verb's row can give, and each principal's verdict under it: the host's, a role's and a
 * seat's on any target, and an attach principal's on its own seat, on another seat and on no target.
 */
interface AccessRow {
  readonly name: string;
  readonly access: CallAccess;
  readonly host: Verdict;
  readonly roleAndSeat: Verdict;
  readonly attachSelf: Verdict;
  readonly attachOther: Verdict;
  readonly attachNone: Verdict;
}

const matrix: readonly AccessRow[] = [
  {
    name: "open to everyone but an attach principal",
    access: OPEN,
    host: "allowed",
    roleAndSeat: "allowed",
    attachSelf: "outsideAttachVerbs",
    attachOther: "outsideAttachVerbs",
    attachNone: "outsideAttachVerbs",
  },
  {
    name: "open to everyone, an attach principal on its own seat",
    access: OWN_SEAT,
    host: "allowed",
    roleAndSeat: "allowed",
    attachSelf: "allowed",
    attachOther: "attachOtherSeat",
    attachNone: "attachOtherSeat",
  },
  {
    name: "open to the host alone",
    access: HOST_ONLY,
    host: "allowed",
    roleAndSeat: "hostOnly",
    attachSelf: "outsideAttachVerbs",
    attachOther: "outsideAttachVerbs",
    attachNone: "outsideAttachVerbs",
  },
];

const ROLES_AND_SEATS: readonly Principal[] = [roleOf("gym"), roleOf("orchestrator"), seat];

test("the access row decides every principal and target combination independently of verb spelling", () => {
  const host: Principal = { kind: "host" };
  for (const row of matrix) {
    for (const verb of ["probe", "write"]) {
      for (const target of targets) {
        const why = `${row.name}: ${verb} on ${target ?? "no seat"}`;
        const verdict = (principal: Principal): Verdict =>
          verdictOf(authorize({ principal, verb, access: row.access, target }));
        expect(verdict(host), why).toBe(row.host);
        for (const principal of ROLES_AND_SEATS) {
          expect(verdict(principal), `${why} ${JSON.stringify(principal)}`).toBe(row.roleAndSeat);
        }
      }
      const scoped = [own, other, undefined].map((target) =>
        verdictOf(authorize({ principal: attach, verb, access: row.access, target })),
      );
      expect(scoped, `${row.name}: attach ${verb}`).toEqual([
        row.attachSelf,
        row.attachOther,
        row.attachNone,
      ]);
    }
  }
  expect(authorize({ principal: attach, verb: "write", access: OPEN, target: own })).toEqual({
    kind: "denied",
    denial: "outsideAttachVerbs",
    reason: "attach: principal is seat-scoped interactive — write is outside its verb set",
  });
});
