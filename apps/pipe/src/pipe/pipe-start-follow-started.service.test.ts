import { expect, test } from "bun:test";
import { BROKEN, createBrokenStore } from "./_pipe-start-broken-store.ts";
import {
  leaveClaim,
  leaveStartedMark,
  replyText,
  createFollowScene as sceneWith,
} from "./_pipe-start-follow-scene.ts";
import { CHILD, NEON } from "./_pipe-start-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";

/*
 * What the launcher of a session that started another does with a claim and with the mark that the session's first
 * launch is over (32-pipe-seats.md section 2.1): the claim stays until Desktop has answered, a mark with no claim
 * ends the wait, and a store that fails is said.
 */

const OTHER_CHILD = "local_9b9b9b9b-5555-4666-8777-888888888888";
test("one claim serves concurrent and later readers and stays on disk until Desktop answers, a failure too", async () => {
  const scene = sceneWith({ isHolding: true });
  const name = leaveClaim(scene.store);

  const waiting = scene.follow.outcomeOf(CHILD);
  await scene.called(1);

  const second = scene.follow.outcomeOf(CHILD);
  expect(scene.store.names()).toEqual([name]);

  scene.release();
  const outcome = await waiting;
  expect(await second).toBe(outcome);
  expect(await scene.follow.outcomeOf(CHILD)).toBe(outcome);
  expect(outcome?.claim.child).toBe(CHILD);
  expect(outcome?.unrecorded).toBeUndefined();
  expect(scene.calls).toEqual([
    {
      serverName: "ccd_session_mgmt",
      tool: "set_session_model",
      args: wireOf([
        ["session_id", CHILD],
        ["model", NEON],
      ]),
    },
  ]);
  expect(scene.store.names()).toEqual([]);

  const failing = sceneWith({ answer: () => replyText("No such session", true) });
  leaveClaim(failing.store);
  expect((await failing.follow.outcomeOf(CHILD))?.unrecorded).toBe("No such session");
  expect(failing.store.names()).toEqual([]);
});

test("only this session's mark ends a wait, and a matching claim takes precedence over its mark", async () => {
  const scene = sceneWith();
  expect(scene.follow.hasStarted(CHILD)).toBe(false);
  leaveStartedMark(scene.store, OTHER_CHILD);
  expect(scene.follow.hasStarted(CHILD)).toBe(false);
  expect(scene.follow.hasStarted(OTHER_CHILD)).toBe(true);
  leaveClaim(scene.store);
  leaveStartedMark(scene.store);
  expect(scene.follow.hasStarted(CHILD)).toBe(true);

  const outcome = await scene.follow.outcomeOf(CHILD);
  expect(outcome?.claim.child).toBe(CHILD);
  expect(await scene.follow.outcomeOf(OTHER_CHILD)).toBeUndefined();
  expect(scene.calls).toHaveLength(1);
});

test("a store that fails gives no outcome and no mark, each failure said; no store at all gives no mark either", async () => {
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
  expect(sceneWith({ hasNoStore: true }).follow.hasStarted(CHILD)).toBe(false);
});
