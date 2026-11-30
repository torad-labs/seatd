import { describe, expect, test } from "bun:test";
import { createInFlightTracker } from "./in-flight.service.ts";

/** Whether `promise` has settled once the microtasks queued so far have run. */
async function hasSettled(promise: Promise<void>): Promise<boolean> {
  let isSettled = false;
  let failure: unknown;
  let hasFailed = false;
  void promise.then(
    () => {
      isSettled = true;
    },
    (error: unknown) => {
      hasFailed = true;
      failure = error;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  if (hasFailed) {
    throw failure;
  }
  return isSettled;
}

describe("the verbs in flight", () => {
  test("counts the verbs running by name, and every verb that ever entered", () => {
    const tracker = createInFlightTracker();
    const leaveStatus = tracker.enter("status");
    tracker.enter("status");
    tracker.enter("waitFor");

    leaveStatus();

    expect(tracker.verbs()).toEqual({
      running: { status: 1, waitFor: 1 },
      entered: { status: 2, waitFor: 1 },
    });
  });

  test("a verb counted out twice is counted out once, and the other call of its name still runs", async () => {
    const tracker = createInFlightTracker();
    const leaveFirst = tracker.enter("list");
    tracker.enter("list");

    leaveFirst();
    leaveFirst();

    expect(tracker.verbs().running).toEqual({ list: 1 });
    expect(await hasSettled(tracker.settled())).toBe(false);
  });

  test("settled resolves at once when nothing runs, and otherwise when the last verb running leaves", async () => {
    const tracker = createInFlightTracker();
    expect(await hasSettled(tracker.settled())).toBe(true);
    const leaveList = tracker.enter("list");
    const leaveStatus = tracker.enter("status");
    const settled = tracker.settled();

    leaveList();
    expect(await hasSettled(settled)).toBe(false);
    leaveStatus();

    expect(await hasSettled(settled)).toBe(true);
    expect(tracker.verbs().running).toEqual({});
  });
});
