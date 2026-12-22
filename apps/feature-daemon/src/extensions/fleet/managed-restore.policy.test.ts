import { expect, test } from "bun:test";
import {
  ARMED,
  afterLoss,
  begun,
  ended,
  isDue,
  MAX_STARTS,
  progressed,
  reserved,
  waiting,
} from "./managed-restore.policy.ts";

const LOST = { kind: "lost", reason: "its program exited with 3" } as const;
const ONCE = begun(ARMED);
const FIRST_WAIT = 2000;
const SECOND_WAIT = 8000;

test("a lost session waits to be started again, and one that finished, was stopped or never began does not", () => {
  expect(afterLoss(ONCE, LOST)).toEqual({ ...ONCE, state: "waiting", reason: LOST.reason });
  expect(afterLoss(ONCE, { kind: "finished" }).state).toBe("ended");
  expect(afterLoss(ONCE, { kind: "stopped" }).state).toBe("ended");
  expect(afterLoss(ONCE, { kind: "done" }).state).toBe("ended");
  expect(afterLoss(ARMED, { kind: "refused", reason: "no workspace" })).toMatchObject({
    state: "ended",
    reason: "no workspace",
  });
});

test("the limit counts starts in a row, and progress starts the count again", () => {
  let restore = ARMED;
  for (let start = 1; start <= MAX_STARTS; start += 1) {
    expect(restore.state).toBe("armed");
    restore = afterLoss(begun(restore), LOST);
    if (restore.state === "waiting") {
      restore = reserved(restore);
    }
  }
  expect(restore).toMatchObject({ state: "ended", starts: MAX_STARTS });
  expect(restore.reason).toContain(LOST.reason);
  const last = { ...ARMED, starts: MAX_STARTS };
  expect(afterLoss(progressed(last), LOST)).toMatchObject({ state: "waiting", starts: 0 });
});

test("an end is final", () => {
  const over = ended(ONCE, "it was retired");
  expect(ended(over, "another reason")).toBe(over);
  expect(waiting(over, "another reason")).toBe(over);
  expect(afterLoss(over, LOST)).toBe(over);
});

test("a session that fails at once waits longer each time, and one that ran for long does not wait", () => {
  const twice = begun(ONCE);
  expect(isDue(ONCE, { startedAt: 0, now: FIRST_WAIT - 1 })).toBe(false);
  expect(isDue(ONCE, { startedAt: 0, now: FIRST_WAIT })).toBe(true);
  expect(isDue(twice, { startedAt: 0, now: SECOND_WAIT - 1 })).toBe(false);
  expect(isDue(twice, { startedAt: 0, now: SECOND_WAIT })).toBe(true);
  expect(isDue(progressed(twice), { startedAt: 0, now: 0 })).toBe(true);
  expect(isDue(ARMED, { startedAt: undefined, now: 0 })).toBe(true);
  // A clock set back between two boots holds nothing up.
  expect(isDue(twice, { startedAt: SECOND_WAIT, now: 0 })).toBe(true);
});
