import { expect, test } from "bun:test";
import { leaveClaim, replyText, createFollowScene as sceneWith } from "./_pipe-start-follow-scene.ts";
import { ASKER, CHILD, NEON, OPUS } from "./_pipe-start-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";
import { recordNameOf } from "./pipe-start-intent.policy.ts";

/*
 * What the launcher of a session that started another does once that session's launcher says what it started on
 * (32-pipe-seats.md section 2.1): it reads the claim once and has Desktop record the model and effort, over a
 * Desktop that is a fake at the edge here.
 */

const OTHER_ASKER = "local_0a0a0a0a-1111-4222-8333-444444444444";
const OTHER_CHILD = "local_9b9b9b9b-5555-4666-8777-888888888888";

test("a claim already left is read, removed and has Desktop record the model asked on the new session", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store);

  const outcome = await scene.follow.outcomeOf(CHILD);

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
});

test("a claim that only put a window on the model Desktop launched has Desktop record nothing: it records that model already", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store, { setModel: "claude-opus-5-5[1m]", insteadOf: OPUS });

  const outcome = await scene.follow.outcomeOf(CHILD);

  expect(scene.calls).toEqual([]);
  expect(outcome?.unrecorded).toBeUndefined();
});

test("a claim that corrected the model's letter case still has Desktop record the exact listed id", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store, { setModel: OPUS, insteadOf: "Claude-Opus-5-5" });

  const outcome = await scene.follow.outcomeOf(CHILD);

  expect(outcome?.unrecorded).toBeUndefined();
  expect(scene.calls).toEqual([
    {
      serverName: "ccd_session_mgmt",
      tool: "set_session_model",
      args: wireOf([
        ["session_id", CHILD],
        ["model", OPUS],
      ]),
    },
  ]);
});

test("the model Desktop is told is the picker's form of the one the launcher set, without its window tag", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store, { setModel: "claude-opus-5-5[1m]", insteadOf: NEON });

  await scene.follow.outcomeOf(CHILD);

  expect(scene.calls.map((call) => call.args)).toEqual([
    wireOf([
      ["session_id", CHILD],
      ["model", OPUS],
    ]),
  ]);
});

test("a model and then an effort the launcher set are each recorded with Desktop, the model first", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store, { setEffort: "high" });

  const outcome = await scene.follow.outcomeOf(CHILD);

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
    {
      serverName: "ccd_session_mgmt",
      tool: "set_session_effort",
      args: wireOf([
        ["session_id", CHILD],
        ["effort", "high"],
      ]),
    },
  ]);
});

test("a claim that set neither model nor effort leaves Desktop's own record alone", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store, { setModel: undefined, setEffort: undefined, canApply: false });

  const outcome = await scene.follow.outcomeOf(CHILD);

  expect(outcome?.claim.canApply).toBe(false);
  expect(outcome?.unrecorded).toBeUndefined();
  expect(scene.calls).toEqual([]);
});

test("a claim that was read once is not recorded with Desktop again when its session is asked about again", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store);

  const first = await scene.follow.outcomeOf(CHILD);
  const second = await scene.follow.outcomeOf(CHILD);

  expect(second).toBe(first);
  expect(scene.calls).toHaveLength(1);
});

test("a claim that arrives during the wait is picked up when the records change", async () => {
  const scene = sceneWith();

  const waiting = scene.follow.outcomeOf(CHILD);
  leaveClaim(scene.store, { setEffort: "low" });
  const outcome = await waiting;

  expect(outcome?.claim.setEffort).toBe("low");
  expect(scene.calls.map((call) => call.tool)).toEqual(["set_session_model", "set_session_effort"]);
  expect(scene.store.names()).toEqual([]);
});

test("a claim that never arrives gives nothing once the wait is over", async () => {
  const scene = sceneWith({ isSleepless: true, claimWaitMs: 600 });

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();
  expect(scene.calls).toEqual([]);
});

test("a wait ends at once when the follow is stopped", async () => {
  const scene = sceneWith();

  const waiting = scene.follow.outcomeOf(CHILD);
  scene.follow.stop();

  expect(await waiting).toBeUndefined();
});

test("a launcher with no record store has no outcome to wait for", async () => {
  const scene = sceneWith({ hasNoStore: true });

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();
});

test("an answer from Desktop that says it failed is told as why the model was not recorded", async () => {
  const scene = sceneWith({
    answer: (tool: string) => {
      if (tool === "set_session_model") {
        return replyText('Unknown model "x"', true);
      }
      return replyText("done", false);
    },
  });
  leaveClaim(scene.store, { setEffort: "high" });

  const outcome = await scene.follow.outcomeOf(CHILD);

  expect(outcome?.unrecorded).toBe('Unknown model "x"');
  expect(outcome?.claim.child).toBe(CHILD);
  expect(scene.calls.map((call) => call.tool)).toEqual(["set_session_model", "set_session_effort"]);
});

test("a Desktop that gives no answer is told as unrecorded, naming the call it did not answer", async () => {
  const scene = sceneWith({ answer: () => undefined });
  leaveClaim(scene.store);

  const outcome = await scene.follow.outcomeOf(CHILD);

  expect(outcome?.unrecorded).toContain("set_session_model");
});

test("a claim that arrives with no call waiting is recorded with Desktop and remembered for the call that asks later", async () => {
  const scene = sceneWith();
  scene.follow.watchLater();

  leaveClaim(scene.store);
  await scene.called(1);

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
  expect((await scene.follow.outcomeOf(CHILD))?.claim.child).toBe(CHILD);
  expect(scene.store.names()).toEqual([]);
  expect(scene.calls).toHaveLength(1);
  scene.follow.stop();
});

test("a claim left before the later watch began is recorded when it begins", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store);

  scene.follow.watchLater();
  await scene.called(1);
  await scene.follow.outcomeOf(CHILD);

  expect(scene.store.names()).toEqual([]);
  scene.follow.stop();
});

test("a claim that arrives after the follow is stopped is left where it is", async () => {
  const scene = sceneWith();
  scene.follow.watchLater();
  scene.follow.stop();

  const name = leaveClaim(scene.store);
  await Promise.resolve();
  await Promise.resolve();

  expect(scene.store.names()).toEqual([name]);
  expect(scene.calls).toEqual([]);
});

test("a claim for another asking session is left alone for that session's launcher", async () => {
  const scene = sceneWith({ isSleepless: true, claimWaitMs: 600 });
  const name = leaveClaim(scene.store, { asker: OTHER_ASKER, child: OTHER_CHILD });

  expect(await scene.follow.outcomeOf(OTHER_CHILD)).toBeUndefined();

  expect(scene.store.names()).toEqual([name]);
  expect(scene.calls).toEqual([]);
});

test("a claim for another session of this asker is kept for that session's own call, not given to this one", async () => {
  const scene = sceneWith({ isSleepless: true, claimWaitMs: 600 });
  leaveClaim(scene.store, { child: OTHER_CHILD });

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();

  expect((await scene.follow.outcomeOf(OTHER_CHILD))?.claim.child).toBe(OTHER_CHILD);
});

test("a record that is no claim is left where it is and never recorded", async () => {
  const scene = sceneWith({ isSleepless: true, claimWaitMs: 300 });
  const name = recordNameOf("claim", ASKER, CHILD);
  scene.store.write(name, "not json");

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();

  expect(scene.store.names()).toEqual([name]);
  expect(scene.calls).toEqual([]);
});
