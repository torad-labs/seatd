import { expect, test } from "bun:test";
import { BROKEN, createBrokenStore } from "./_pipe-start-broken-store.ts";
import {
  leaveClaim,
  leaveStartedMark,
  replyText,
  createFollowScene as sceneWith,
} from "./_pipe-start-follow-scene.ts";
import { CHILD } from "./_pipe-start-scene.ts";

/*
 * What the launcher of a session that started another does with a claim and with the mark that the session's first
 * launch is over (32-pipe-seats.md section 2.1): the claim stays until Desktop has answered, a mark with no claim
 * ends the wait, and a store that fails is said.
 */

const OTHER_CHILD = "local_9b9b9b9b-5555-4666-8777-888888888888";

test("a claim stays where it is until Desktop has answered what it was asked to record, then goes", async () => {
  const scene = sceneWith({ isHolding: true });
  const name = leaveClaim(scene.store);

  const waiting = scene.follow.outcomeOf(CHILD);
  await scene.called(1);

  expect(scene.store.names()).toEqual([name]);

  scene.release();
  const outcome = await waiting;

  expect(outcome?.claim.child).toBe(CHILD);
  expect(scene.store.names()).toEqual([]);
});

test("a claim Desktop answered with a failure is removed all the same, for it is read once", async () => {
  const scene = sceneWith({ answer: () => replyText("No such session", true) });
  leaveClaim(scene.store);

  const outcome = await scene.follow.outcomeOf(CHILD);

  expect(outcome?.unrecorded).toBe("No such session");
  expect(scene.store.names()).toEqual([]);
});

test("a claim read twice while Desktop is still answering is recorded with Desktop once", async () => {
  const scene = sceneWith({ isHolding: true });
  leaveClaim(scene.store);

  const first = scene.follow.outcomeOf(CHILD);
  await scene.called(1);
  const second = scene.follow.outcomeOf(CHILD);
  scene.release();

  expect(await second).toBe(await first);
  expect(scene.calls).toHaveLength(1);
});

test("a session whose first launch is over and left no claim has no outcome, and the wait ends at once", async () => {
  const scene = sceneWith();
  leaveStartedMark(scene.store);

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();
  expect(scene.calls).toEqual([]);
});

test("a session whose first launch is over and left its claim has its outcome, the claim read before the mark", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store);
  leaveStartedMark(scene.store);

  const outcome = await scene.follow.outcomeOf(CHILD);

  expect(outcome?.claim.child).toBe(CHILD);
  expect(scene.calls).toHaveLength(1);
});

test("the mark of another session's first launch does not end this session's wait", async () => {
  const scene = sceneWith({ isSleepless: true, claimWaitMs: 600 });
  leaveStartedMark(scene.store, OTHER_CHILD);

  const waiting = scene.follow.outcomeOf(CHILD);
  leaveClaim(scene.store);

  expect((await waiting)?.claim.child).toBe(CHILD);
});

test("a session's first launch is over only when its launcher left the mark", () => {
  const scene = sceneWith();

  expect(scene.follow.hasStarted(CHILD)).toBe(false);

  leaveStartedMark(scene.store, OTHER_CHILD);
  expect(scene.follow.hasStarted(CHILD)).toBe(false);
  expect(scene.follow.hasStarted(OTHER_CHILD)).toBe(true);

  leaveStartedMark(scene.store);
  expect(scene.follow.hasStarted(CHILD)).toBe(true);
});

test("a launcher with no record store knows no session's first launch to be over", () => {
  expect(sceneWith({ hasNoStore: true }).follow.hasStarted(CHILD)).toBe(false);
});

test("a store that fails gives no outcome and no mark, and each failure is said", async () => {
  const scene = sceneWith({ store: createBrokenStore(), isSleepless: true, claimWaitMs: 300 });

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();
  expect(scene.follow.hasStarted(CHILD)).toBe(false);
  scene.follow.watchLater();

  expect(scene.errors.length).toBeGreaterThan(0);
  for (const line of scene.errors) {
    expect(line).toContain("the start records could not be used");
    expect(line).toContain(BROKEN);
  }
  expect(scene.calls).toEqual([]);
});
