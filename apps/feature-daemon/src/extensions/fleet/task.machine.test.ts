import { expect, test } from "bun:test";
import { isClaimed, nextTaskState, scheduleClaim, type TaskAction, type TaskState } from "./task.machine.ts";

const actions: readonly TaskAction[] = [
  "work",
  "block",
  "report",
  "verify",
  "fail",
  "cancel",
  "retry",
  "archive",
];

// Read across in action order. A dash refuses the event; the same state is a replay or archive.
const rows: readonly [TaskState, string][] = [
  ["pending", "- - - - failed cancelled pending -"],
  ["assigned", "working blocked reported - failed cancelled assigned -"],
  ["working", "working blocked reported - failed cancelled assigned -"],
  ["blocked", "working blocked reported - failed cancelled assigned -"],
  ["reported", "- - reported verified failed cancelled - -"],
  ["verified", "- - - verified - - - verified"],
  ["failed", "- - - - failed - assigned failed"],
  ["cancelled", "- - - - - cancelled assigned cancelled"],
];

test("the reservation holds the seat before and after the last prerequisite clears", () => {
  const waiting = scheduleClaim(["build"]);
  expect(waiting).toEqual({ state: "pending", pendingOn: ["build"] });
  expect(isClaimed(waiting.state)).toBe(true);
  const ready = scheduleClaim([]);
  expect(ready).toEqual({ state: "assigned" });
  expect(isClaimed(ready.state)).toBe(true);
});

test("a task holds its worker's seat while it waits, is assigned, works or is blocked, and lets the seat go once it is reported, verified, failed or cancelled", () => {
  const held: readonly TaskState[] = ["pending", "assigned", "working", "blocked"];
  const released: readonly TaskState[] = ["reported", "verified", "failed", "cancelled"];
  expect(held.map((state) => isClaimed(state))).toEqual([true, true, true, true]);
  expect(released.map((state) => isClaimed(state))).toEqual([false, false, false, false]);
});

for (const [state, row] of rows) {
  test(`task transitions from ${state}`, () => {
    expect(actions.map((action) => nextTaskState(state, action) ?? "-").join(" ")).toBe(row);
  });
}
