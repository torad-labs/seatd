import { describe, expect, test } from "bun:test";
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

describe("authorization by the access a verb's row gives it", () => {
  for (const row of matrix) {
    test(`a verb ${row.name}`, () => {
      const { access } = row;
      const verb = "probe";
      for (const target of targets) {
        expect(verdictOf(authorize({ principal: { kind: "host" }, verb, access, target }))).toBe(row.host);
        for (const principal of ROLES_AND_SEATS) {
          expect(verdictOf(authorize({ principal, verb, access, target }))).toBe(row.roleAndSeat);
        }
      }
      expect(verdictOf(authorize({ principal: attach, verb, access, target: own }))).toBe(row.attachSelf);
      expect(verdictOf(authorize({ principal: attach, verb, access, target: other }))).toBe(row.attachOther);
      expect(verdictOf(authorize({ principal: attach, verb, access, target: undefined }))).toBe(
        row.attachNone,
      );
    });
  }
});

describe("the verb's name decides nothing", () => {
  test("an attach principal is refused a verb its row closes to it, even one named like its own", () => {
    expect(authorize({ principal: attach, verb: "write", access: OPEN, target: own })).toEqual({
      kind: "denied",
      denial: "outsideAttachVerbs",
      reason: "attach: principal is seat-scoped interactive — write is outside its verb set",
    });
  });
});
