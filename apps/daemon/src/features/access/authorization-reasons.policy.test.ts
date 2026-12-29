import { expect, test } from "bun:test";
import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { roleOf } from "./_access-world.ts";
import { attach, HOST_ONLY, OPEN, OWN_SEAT, other, own, SEAT_ONLY } from "./_authorization-fixtures.ts";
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
    name: "a role is refused a verb open to the host alone",
    principal: roleOf("gym"),
    verb: "spawnIsolated",
    access: HOST_ONLY,
    target: undefined,
    decision: { kind: "denied", denial: "hostOnly", reason: "spawnIsolated is open to the local host only" },
  },
  {
    name: "the host is refused a verb that answers a seat about itself",
    principal: { kind: "host" },
    verb: "fleetCurrent",
    access: SEAT_ONLY,
    target: undefined,
    decision: { kind: "denied", denial: "seatOnly", reason: "fleetCurrent is open to a running seat only" },
  },
];

test("authorization explains the exact access restriction", () => {
  for (const { name, decision, ...request } of reasonRows) {
    expect(authorize(request), name).toEqual(decision);
  }
});
