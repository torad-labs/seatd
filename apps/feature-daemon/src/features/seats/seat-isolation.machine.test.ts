import { expect, test } from "bun:test";
import type { IsolationState } from "@seatd/protocol/isolation.types";
import { killing, liveScoped, SCOPE, STOPPED } from "./_seat-lifecycle-states.ts";
import { HOLDER_ENDED_CAUSE, type SeatLifecycleEvent } from "./seat.types.ts";
import { transitionResource } from "./seat-isolation.machine.ts";
import { retirementEvidence } from "./seat-isolation.policy.ts";
import type { RetirementEvidence } from "./seat-isolation.types.ts";
import { transitionSeat } from "./seat-lifecycle.machine.ts";

test("a leader outside its scope does not prove process exit even when the scope is empty", () => {
  const missing = transitionSeat(liveScoped, { kind: "leaderVanished" });
  const { state } = transitionSeat(missing.state, STOPPED);
  if (state.kind !== "settled") {
    throw new Error("expected a settled episode");
  }
  expect(retirementEvidence(state)).toBe("exit_unconfirmed");
});

/**
 * A killed seat whose leader vanished with no exit seen, whether a stop emptied its scope and whether the leader's
 * recorded life is proven ended, and what its resources' retirement is told.
 */
function evidenceOfUnseenEnd(proof: {
  readonly isScopeEmptied: boolean;
  readonly isLifeEnded: boolean;
}): RetirementEvidence {
  const { isScopeEmptied, isLifeEnded } = proof;
  const event: SeatLifecycleEvent = { kind: "leaderVanished", cause: HOLDER_ENDED_CAUSE, isLifeEnded };
  const killed = killing({
    scope: SCOPE,
    attempts: 1,
    isConfirmed: true,
    isStamped: isScopeEmptied,
    isScopeEmptied,
  });
  const { state } = transitionSeat(killed, event);
  if (state.kind !== "settled") {
    throw new Error("expected a settled episode");
  }
  return retirementEvidence(state);
}

test("a killed seat whose lost holder's leader is proven dead and whose stop emptied its scope has its resources cleaned", () => {
  expect(evidenceOfUnseenEnd({ isScopeEmptied: true, isLifeEnded: true })).toBe("confirmed");
});

test("a killed seat whose lost holder's leader is dead but whose scope no stop emptied keeps its resources quarantined", () => {
  expect(evidenceOfUnseenEnd({ isScopeEmptied: false, isLifeEnded: true })).toBe("exit_unconfirmed");
});

test("a killed seat whose stop emptied its scope but whose leader's life is not proven ended keeps its resources quarantined", () => {
  expect(evidenceOfUnseenEnd({ isScopeEmptied: true, isLifeEnded: false })).toBe("exit_unconfirmed");
});

const states: readonly IsolationState[] = [
  "reserved",
  "provisioning",
  "owned",
  "active",
  "retiring",
  "reconciling",
  "failed",
  "quarantined",
  "reclaimed",
];
const rows = [
  "provisioning reconciling failed quarantined",
  "owned retiring reconciling failed quarantined",
  "active retiring reconciling quarantined",
  "retiring reconciling quarantined",
  "reconciling quarantined reclaimed",
  "retiring quarantined",
  "reconciling quarantined",
  "reconciling",
  "",
];
for (const [index, from] of states.entries()) {
  test(`permitted transitions from ${from}`, () => {
    const accepted: string[] = [];
    for (const to of states) {
      try {
        transitionResource(from, to);
        accepted.push(to);
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith("invalid resource transition"))) {
          throw error;
        }
      }
    }
    expect(accepted.join(" ")).toBe(rows[index] ?? "missing");
  });
}
