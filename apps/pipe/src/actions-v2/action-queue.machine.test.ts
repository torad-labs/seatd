import { expect, test } from "bun:test";
import { empty, enqueue, message, rowAt } from "./_actions.ts";
import { fence, reconcile, retire } from "./action-ledger.machine.ts";
import { selectAction } from "./action-queue.machine.ts";

const waiting = enqueue(empty(), message);
const promoted: typeof message = { ...message, id: "next", kind: "send_now" };
test("only readiness releases ordinary work, one at a time", () => {
  expect(selectAction(empty(), true)).toBeUndefined();
  expect(selectAction(waiting, false)).toBeUndefined();
  expect(selectAction(retire(waiting), true)).toBeUndefined();
  expect(selectAction(waiting, true)?.action).toEqual(message);
  const blocked = enqueue(fence(waiting, rowAt(waiting)), promoted);
  expect(selectAction(blocked, true)).toBeUndefined();
  expect(
    selectAction(reconcile(blocked, { ...message, generation: 1, outcome: "entered" }), true)?.action,
  ).toEqual(promoted);
});
test("promotion stops at every configuration barrier", () => {
  expect(selectAction(enqueue(waiting, promoted), true)?.action).toEqual(promoted);
  for (const kind of ["set_model", "set_effort", "set_mode", "set_mcp"]) {
    const queue = enqueue(enqueue(waiting, { ...message, kind, id: "barrier" }), promoted);
    expect(selectAction(queue, true)?.action).toEqual(message);
    const pending = fence(queue, rowAt(queue));
    const next = reconcile(pending, { ...message, outcome: "entered", generation: 1 });
    expect(selectAction(next, true)?.action.kind).toBe(kind);
    expect(selectAction(fence(next, rowAt(next, 1)), true)).toBeUndefined();
  }
});
test("control bypasses even a blocked ordinary writer", () => {
  for (const kind of ["interrupt", "answer_prompt", "answer_question", "drain"]) {
    const next = enqueue(fence(waiting, rowAt(waiting)), { ...message, class: "control", kind, id: "pass" });
    expect(selectAction(next, false)?.action.kind).toBe(kind);
  }
});
test("what queues for itself never waits for the one before it, and still not for readiness", () => {
  const second = { ...message, id: "second" };
  const queue = enqueue(fence(waiting, rowAt(waiting)), second);
  expect(selectAction(queue, true)).toBeUndefined();
  expect(selectAction(queue, true, () => false)?.action).toEqual(second);
  expect(selectAction(queue, false, () => false)).toBeUndefined();
});
