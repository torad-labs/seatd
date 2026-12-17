import { describe, expect, test } from "bun:test";
import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { attach, HOST_ONLY, OPEN, OWN_SEAT, other, own, roleOf, seat } from "./_authorization-fixtures.ts";
import { authorize } from "./authorization.policy.ts";
import type { AuthorizationDecision, CallAccess } from "./authorization.types.ts";

const reasonRows: readonly {
  readonly name: string;
  readonly principal: Principal;
  readonly verb: string;
  readonly access: CallAccess;
  readonly target: SeatName | undefined;
  readonly decision: AuthorizationDecision;
}[] = [
  {
    name: "a role is unrestricted",
    principal: roleOf("gym"),
    verb: "list",
    access: OPEN,
    target: undefined,
    decision: { kind: "allowed", reason: "gym principal is unrestricted" },
  },
  {
    name: "a seat may start another seat",
    principal: seat,
    verb: "spawn",
    access: OPEN,
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may stop another seat",
    principal: seat,
    verb: "kill",
    access: OPEN,
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may read another seat's screen",
    principal: seat,
    verb: "readScreen",
    access: OWN_SEAT,
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may subscribe to another seat's events",
    principal: seat,
    verb: "subscribe",
    access: OPEN,
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may send a message",
    principal: seat,
    verb: "sendMessage",
    access: OPEN,
    target: other,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "a seat may list every seat",
    principal: seat,
    verb: "list",
    access: OPEN,
    target: undefined,
    decision: { kind: "allowed", reason: "seat:builder-a principal is unrestricted" },
  },
  {
    name: "an attach principal writing to its own seat is its whole scope",
    principal: attach,
    verb: "write",
    access: OWN_SEAT,
    target: own,
    decision: { kind: "allowed", reason: "write on its own seat is the attach: principal's whole scope" },
  },
  {
    name: "an attach principal cannot submit, the reward path",
    principal: attach,
    verb: "submit",
    access: OPEN,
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
    access: OPEN,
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
    access: OPEN,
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
    access: OPEN,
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
    access: OWN_SEAT,
    target: other,
    decision: {
      kind: "denied",
      denial: "attachOtherSeat",
      reason: "attach: principal may only address its own seat",
    },
  },
  {
    name: "the host may call a verb open to it alone",
    principal: { kind: "host" },
    verb: "spawnIsolated",
    access: HOST_ONLY,
    target: undefined,
    decision: { kind: "allowed", reason: "host principal is unrestricted" },
  },
  {
    name: "a role is refused a verb open to the host alone",
    principal: roleOf("gym"),
    verb: "spawnIsolated",
    access: HOST_ONLY,
    target: undefined,
    decision: { kind: "denied", denial: "hostOnly", reason: "spawnIsolated is open to the local host only" },
  },
  {
    name: "a seat is refused a verb open to the host alone",
    principal: seat,
    verb: "attemptLeases",
    access: HOST_ONLY,
    target: undefined,
    decision: { kind: "denied", denial: "hostOnly", reason: "attemptLeases is open to the local host only" },
  },
];

describe("the decision's reason names who was allowed, and is the legacy's text for an attach principal", () => {
  for (const row of reasonRows) {
    test(`${row.name}`, () => {
      const { principal, verb, access, target } = row;
      expect(authorize({ principal, verb, access, target })).toEqual(row.decision);
    });
  }
});
