import { expect, test } from "bun:test";
import type { FleetTask } from "@seatd/protocol/fleet";
import { plainText } from "../style/paint.policy.ts";
import { taskWorklist } from "./fleet-task-view.policy.ts";

const task: FleetTask = {
  id: "package",
  seat: "worker",
  seatId: "seat_7",
  attempt: 1,
  state: "assigned",
  goal: "build",
  criteria: "ci",
  dependsOn: [],
  createdAt: 1,
  updatedAt: 1,
  workingMs: 0,
  blockedMs: 0,
  corrections: 0,
};

function render(row: FleetTask, isAttention = false): string {
  return taskWorklist([row], { now: 1, isAttention }).map(plainText).join("\n");
}

test("show and attention explain a gap without treating missing evidence as a stopped worker", () => {
  for (const recovery of ["interrupted", "unavailable"] as const) {
    const row = { ...task, recovery };
    expect(render(row)).toContain(recovery);
    const text = render(row, true);
    expect(text).toContain("seat_7");
    expect(text).toContain("seatd fleet show package 1");
    expect(text).not.toContain("retry");
    expect(text).not.toContain("owner lost");
    expect(text).not.toContain("seatd status worker");
  }
});

test("an outstanding brief or possible prior execution calls for reconciliation, not another attempt", () => {
  for (const deliveryState of ["queued", "actuating", "actuated", "unverifiable", "confirmed", "unknown"]) {
    const row = { ...task, deliveryState, messageId: "receipt" };
    const text = render({ ...row, recovery: "replaced" }, true);
    expect(text).toContain("replaced");
    expect(text).toContain("receipt");
    expect(text).toContain("Do not resend");
    expect(text).not.toContain("seatd status worker");
    expect(text).not.toContain("retry");
    expect(render({ ...row, recovery: "exited" })).not.toContain("retry");
  }
});

test("a failed delivery is not an exit or proof the worker did nothing", () => {
  const failed = render({ ...task, recovery: "exited", deliveryState: "failed", messageId: "receipt" });
  expect(failed).toContain("seatd delivery-status receipt");
  expect(failed).toContain("check for prior work");
  expect(failed).not.toContain("retry");
  const missing = render({ ...task, recovery: "replaced" });
  expect(missing).toContain("No receipt");
  expect(missing).not.toContain("retry");
});

test("a receipt with no delivery state, and a state with no receipt, each still show the delivery", () => {
  const receiptOnly = render({ ...task, messageId: "receipt" });
  expect(receiptOnly).toContain("delivery unknown");
  expect(receiptOnly).toContain("seatd delivery-status receipt");
  const stateOnly = render({ ...task, deliveryState: "failed" });
  expect(stateOnly).toContain("delivery failed");
  expect(stateOnly).not.toContain("seatd delivery-status");
});

test("lost pending claims keep the remaining dependency decision ahead of a new assignment", () => {
  const text = render(
    {
      ...task,
      state: "pending",
      recovery: "exited",
      dependsOn: ["build", "lint"],
      pendingOn: ["lint"],
    },
    true,
  );
  expect(text).toContain("exited");
  expect(text).toContain("awaiting verification: lint");
  expect(text).toContain("seatd fleet list");
  expect(text).not.toContain("retry");
});

test("continuity is visible without a spurious alert; inspect the exact live generation when blocked", () => {
  for (const recovery of ["reconnected", "survived"] as const) {
    const row = { ...task, recovery };
    expect(render(row)).toContain(recovery);
    expect(render(row, true)).toBe("");
    expect(render({ ...row, deliveryState: "queued", messageId: "receipt" })).toContain("Do not resend");
    const blocked = render({ ...row, state: "blocked", reason: "needs access" }, true);
    expect(blocked).toContain("needs access");
    expect(blocked).toContain("seatd status seat_7");
    expect(blocked).not.toContain("retry");
  }
});

test("only a structured check distinguishes checked work from a manual or legacy attestation", () => {
  const commitLength = 40;
  const digestLength = 64;
  const commit = "a".repeat(commitLength);
  const digest = "b".repeat(digestLength);
  const verified = {
    ...task,
    state: "verified",
    artifact: commit,
    verifier: `git:${commit} exit:0 sha256:${digest}`,
  } as const;
  expect(render(verified)).toContain("attested (manual or legacy)");
  expect(render(verified)).not.toContain("checked");
  const checked = render({ ...verified, verifier: "ci", check: { commit, digest } });
  expect(checked).toContain("verified / checked");
  expect(checked).toContain(commit);
  expect(checked).toContain(digest);
  expect(checked).not.toContain("attested (manual or legacy)");
});
