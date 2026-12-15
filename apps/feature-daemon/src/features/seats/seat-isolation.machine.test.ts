import { expect, test } from "bun:test";
import type { IsolationState } from "@seatd/protocol/isolation.types";
import { liveScoped, STOPPED } from "./_seat-lifecycle-states.ts";
import { transitionResource } from "./seat-isolation.machine.ts";
import { retirementEvidence } from "./seat-isolation.policy.ts";
import { transitionSeat } from "./seat-lifecycle.machine.ts";

test("a leader outside its scope does not prove process exit even when the scope is empty", () => {
  const missing = transitionSeat(liveScoped, { kind: "leaderVanished" });
  const { state } = transitionSeat(missing.state, STOPPED);
  if (state.kind !== "settled") {
    throw new Error("expected a settled episode");
  }
  expect(retirementEvidence(state)).toBe("exit_unconfirmed");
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
