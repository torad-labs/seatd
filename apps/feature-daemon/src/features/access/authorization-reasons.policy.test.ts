import { describe, expect, test } from "bun:test";
import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { attach, other, own, roleOf, seat } from "./_authorization-fixtures.ts";
import { authorize } from "./authorization.policy.ts";
import type { AuthorizationDecision, VerbClass } from "./authorization.types.ts";

const reasonRows: readonly {
  readonly name: string;
  readonly principal: Principal;
  readonly verb: string;
  readonly verbClass: VerbClass;
  readonly target: SeatName | undefined;
  readonly decision: AuthorizationDecision;
}[] = [
  {
    name: "a role is unrestricted",
    principal: roleOf("gym"),
    verb: "list",
    verbClass: "reserved",
    target: undefined,
    decision: { kind: "allowed", reason: "gym principal is unrestricted" },
  },
  {
    name: "a seat may start another seat",
    principal: seat,
    verb: "spawn",
    verbClass: "reserved",
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may stop another seat",
    principal: seat,
    verb: "kill",
    verbClass: "selfOnly",
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may read another seat's screen",
    principal: seat,
    verb: "readScreen",
    verbClass: "ordinary",
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may subscribe to another seat's events",
    principal: seat,
    verb: "subscribe",
    verbClass: "selfOnly",
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may send a message",
    principal: seat,
    verb: "sendMessage",
    verbClass: "reserved",
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may list every seat",
    principal: seat,
    verb: "list",
    verbClass: "reserved",
    target: undefined,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "an attach principal writing to its own seat is its whole scope",
    principal: attach,
    verb: "write",
    verbClass: "ordinary",
    target: own,
    decision: { kind: "allowed", reason: "write on its own seat is the attach: principal's whole scope" },
  },
  {
    name: "an attach principal cannot submit, the reward path",
    principal: attach,
    verb: "submit",
    verbClass: "ordinary",
    target: own,
    decision: {
      kind: "denied",
      denial: "outsideAttachVerbs",
      reason: "attach: principal is seat-scoped interactive — submit is outside its verb set",
    },
  },
  {
    name: "an attach principal cannot mint more attach tokens",
    principal: attach,
    verb: "attach_token_mint",
    verbClass: "reserved",
    target: own,
    decision: {
      kind: "denied",
      denial: "outsideAttachVerbs",
      reason: "attach: principal is seat-scoped interactive — attach_token_mint is outside its verb set",
    },
  },
  {
    name: "an attach principal cannot ask for status, even on its own seat",
    principal: attach,
    verb: "status",
    verbClass: "ordinary",
    target: own,
    decision: {
      kind: "denied",
      denial: "outsideAttachVerbs",
      reason: "attach: principal is seat-scoped interactive — status is outside its verb set",
    },
  },
  {
    name: "an attach principal cannot start the seat it is attached to",
    principal: attach,
    verb: "start",
    verbClass: "reserved",
    target: own,
    decision: {
      kind: "denied",
      denial: "outsideAttachVerbs",
      reason: "attach: principal is seat-scoped interactive — start is outside its verb set",
    },
  },
  {
    name: "an attach principal cannot reach another seat",
    principal: attach,
    verb: "readScreen",
    verbClass: "ordinary",
    target: other,
    decision: {
      kind: "denied",
      denial: "attachOtherSeat",
      reason: "attach: principal may only address its own seat",
    },
  },
];

describe("the decision's reason names who was allowed, and is the legacy's text for an attach principal", () => {
  for (const row of reasonRows) {
    test(`${row.name}`, () => {
      const { principal, verb, verbClass, target } = row;
      expect(authorize({ principal, verb, verbClass, target })).toEqual(row.decision);
    });
  }
});
