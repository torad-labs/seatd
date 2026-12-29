import { expect, test } from "bun:test";
import { heldNotices, stillHeldMessage, waitingNotice } from "./cleanup-notice.policy.ts";

const holder = {
  run: "first",
  workspace: "/work",
  reason: "release refused",
  tools: [{ tool: "worker", seat: "worker", state: "alive" }],
};

test("a run that waits is told what holds its workspace, in what state, and the three things it can do", () => {
  expect(waitingNotice("second", { id: "second", waitingOn: [holder] }, " --root /store")).toBe(
    "second cannot go on yet. Failed cleanups still hold what it needs:\n" +
      "  workspace /work, held by run first: release refused\n" +
      "    worker (seat worker): still running\n" +
      "It is waiting and goes on by itself as soon as that is free.\n" +
      "To stop those tools and go on now: seatd take second --root /store\n" +
      "To give up: seatd cancel second --root /store\n",
  );
  expect(waitingNotice("second", { cut: { disposition: "success" } }, "")).toBe("");
  expect(waitingNotice("second", { waitingOn: [] }, "")).toBe("");
});

test("a batch that waits is told which slot holds the place", () => {
  const place = {
    batch: "pages",
    slot: "0",
    run: "batch:1",
    reason: "release refused",
    tools: [{ tool: "worker" }],
  };
  expect(waitingNotice("pages", { waitingOn: [place] }, "")).toContain(
    "  slot 0 of batch pages (run batch:1): release refused\n    worker\n",
  );
});

test("a take that left something held says what still holds and the way that is left", () => {
  expect(stillHeldMessage("second", { waitingOn: [{ ...holder, tools: [] }] })).toBe(
    "second is still held. These tools could not be stopped:\n" +
      "  workspace /work, held by run first: release refused\n" +
      "Stop them by hand, then free a workspace with: seatd reset-workspace ABSOLUTE_PATH",
  );
  expect(stillHeldMessage("second", { cut: {} })).toBe("");
});

test("a finished answer says what it took, what its own cleanup left, and which batch places stay charged", () => {
  const took = { workspace: "/work", run: "first", reason: "release refused" };
  expect(heldNotices("second", { took: [took] }, "")).toBe(
    "Took workspace /work, left by run first: release refused\n",
  );
  const cleanupFault = {
    reason: "release refused",
    held: [{ tool: "worker", seat: "worker", workspace: "/work" }],
  };
  expect(heldNotices("second", { cleanupFault }, "")).toBe(
    "Cleanup failed after run second closed: release refused\n" +
      "The run's result stands. Its tools may still be running or holding their workspace:\n" +
      "  worker (seat worker, workspace /work)\n",
  );
  const held = [{ batch: "pages", slot: "0", run: "batch:1", reason: "release refused", tools: [] }];
  expect(heldNotices("pages", { held }, " --root /store")).toBe(
    "Batch pages: failed cleanups keep these places charged:\n" +
      "  slot 0 of batch pages (run batch:1): release refused\n" +
      "To stop their tools and free the places: seatd take pages --root /store\n",
  );
  expect(heldNotices("second", { cut: { disposition: "success" } }, "")).toBe("");
  expect(heldNotices("second", "not an object", "")).toBe("");
});
