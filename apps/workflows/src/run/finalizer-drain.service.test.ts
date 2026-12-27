import { expect, test } from "bun:test";
import { isFinalizerSuccessOutcome } from "./finalizer-drain.service.ts";
import { beginCleanup, finishCleanup, handleDrainFinalizer } from "./finalizer.policy.ts";
import type { Cut } from "./reactions.types.ts";

test("a declared success is exact even when a negative outcome sounds successful", () => {
  expect(isFinalizerSuccessOutcome("Vacant", "Vacant")).toBe(true);
  expect(isFinalizerSuccessOutcome("still.dirty.ok", "Vacant")).toBe(false);
  expect(isFinalizerSuccessOutcome("check.passed", "Vacant")).toBe(false);
  expect(isFinalizerSuccessOutcome("cleanup.done")).toBe(true);
});

const requested: Cut = {
  phase: "closed",
  disposition: "graduated",
  event: "verified",
  cause: 1,
  deadline: 1,
  remaining: 0,
  state: {},
  finalizers: [
    { id: "workspace", action: "release", seq: 1, epoch: 1, status: "armed" },
    { id: "client", action: "close", seq: 2, epoch: 1, status: "armed" },
  ],
};

test("graduation waits for the whole LIFO stack and retirement, not the last application result", () => {
  const pending = beginCleanup(requested);
  expect(pending.disposition).toBe("settling");
  expect(() => handleDrainFinalizer(pending, "workspace")).toThrow("LIFO");
  const partial = handleDrainFinalizer(pending, "client");
  expect(() => finishCleanup(partial, "proven")).toThrow("Missing finalizer evidence");
  const drained = handleDrainFinalizer(partial, "workspace");
  expect(drained.disposition).toBe("settling");
  expect(finishCleanup(drained, "proven").disposition).toBe("graduated");
});

test("a failed cleanup retains the missing operation and fences a late drain", () => {
  const partial = handleDrainFinalizer(beginCleanup(requested), "client");
  const failed = finishCleanup(partial, "failed");
  expect(failed.disposition).toBe("failure");
  expect(failed.finalizers?.[0]).toMatchObject({ id: "workspace", status: "draining" });
  expect(() => handleDrainFinalizer(failed, "workspace")).toThrow();
  expect(() => finishCleanup(failed, "proven")).toThrow();
});
