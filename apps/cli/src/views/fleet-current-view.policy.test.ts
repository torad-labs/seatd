import { expect, test } from "bun:test";
import type { FleetCurrentWork } from "@seatd/protocol/fleet-current";
import { fleetCurrentLines } from "./fleet-current-view.policy.ts";

const WITH_BOTH = 5;
const WORK: FleetCurrentWork = {
  id: "build",
  seatId: "seat_7",
  attempt: 2,
  revision: 3,
  updatedAt: 5,
  goal: "parser changes",
  criteria: "parser tests",
  state: "working",
  pendingCount: 0,
  failedCount: 0,
  budgetExhausted: false,
};

test("a seat reads the name its commands take, the state and both labels, and not its pin", () => {
  expect(fleetCurrentLines(WORK)).toEqual([
    "build#2 working (revision 3)",
    "  goal: parser changes",
    "  criteria: parser tests",
  ]);
  expect(fleetCurrentLines(WORK).join("\n")).not.toContain("seat_7");
});

test("failed or cancelled prerequisites are a subset of those still unverified", () => {
  const lines = fleetCurrentLines({ ...WORK, state: "pending", pendingCount: 2, failedCount: 1 });
  expect(lines.at(-1)).toBe("  waiting on 2 unverified prerequisite(s); 1 failed or cancelled");
});

test("a waiting task and an exhausted budget each say so, once", () => {
  const lines = fleetCurrentLines({ ...WORK, state: "pending", pendingCount: 2, budgetExhausted: true });
  const [, , , waiting, budget] = lines;
  expect(lines).toHaveLength(WITH_BOTH);
  expect(waiting).toContain("2 unverified");
  expect(budget).toContain("budget used up");
});
