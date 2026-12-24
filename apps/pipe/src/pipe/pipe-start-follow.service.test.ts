import { expect, test } from "bun:test";
import {
  leaveClaim,
  leaveStartedMark,
  replyText,
  createFollowScene as sceneWith,
} from "./_pipe-start-follow-scene.ts";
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

test("another session's mark does not end the wait; an arriving claim records model then effort", async () => {
  const scene = sceneWith();
  const mark = leaveStartedMark(scene.store, OTHER_CHILD);
  const waiting = scene.follow.outcomeOf(CHILD);
  leaveClaim(scene.store, { setEffort: "low" });
  const outcome = await waiting;

  expect(outcome?.claim.child).toBe(CHILD);
  expect(outcome?.claim.setEffort).toBe("low");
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
        ["effort", "low"],
      ]),
    },
  ]);
  expect(scene.store.names()).toEqual([mark]);
});

test("a launcher with no record store has no outcome to wait for", async () => {
  const scene = sceneWith({ hasNoStore: true });

  expect(scene.follow.hasStarted(CHILD)).toBe(false);
  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();
});

test("recording reports the failed change without skipping effort, inventing an answer or writing unchanged settings", async () => {
  const refused = 'Unknown model "x"';
  const model = "set_session_model";
  for (const [why, claim, reply, tools, problem] of [
    [
      "unchanged",
      { setModel: undefined, setEffort: undefined, canApply: false },
      replyText("done", false),
      [],
      undefined,
    ],
    [
      "model refused",
      { setEffort: "high", canApply: true },
      replyText(refused, true),
      [model, "set_session_effort"],
      refused,
    ],
    ["no answer", { canApply: true }, undefined, [model], expect.stringContaining(model)],
  ] as const) {
    const scene = sceneWith({
      answer: (tool: string) => {
        if (tool === model) {
          return reply;
        }
        return replyText("done", false);
      },
    });
    leaveClaim(scene.store, claim);
    const outcome = await scene.follow.outcomeOf(CHILD);
    expect(outcome?.claim, why).toMatchObject({ child: CHILD, canApply: claim.canApply });
    expect(outcome?.unrecorded, why).toEqual(problem);
    expect(
      scene.calls.map((call) => call.tool),
      why,
    ).toEqual([...tools]);
    expect(scene.store.names(), why).toEqual([]);
  }
});

test("the watch records existing and arriving claims once, leaving later claims alone after stop", async () => {
  const scene = sceneWith();
  leaveClaim(scene.store, { child: OTHER_CHILD });
  scene.follow.watchLater();
  await scene.called(1);
  expect((await scene.follow.outcomeOf(OTHER_CHILD))?.claim.child).toBe(OTHER_CHILD);
  expect(scene.store.names()).toEqual([]);

  leaveClaim(scene.store, { setModel: "claude-opus-5-5[1m]", insteadOf: NEON });
  await scene.called(2);
  expect((await scene.follow.outcomeOf(CHILD))?.claim.child).toBe(CHILD);
  expect(scene.calls).toEqual([
    {
      serverName: "ccd_session_mgmt",
      tool: "set_session_model",
      args: wireOf([
        ["session_id", OTHER_CHILD],
        ["model", NEON],
      ]),
    },
    {
      serverName: "ccd_session_mgmt",
      tool: "set_session_model",
      args: wireOf([
        ["session_id", CHILD],
        ["model", OPUS],
      ]),
    },
  ]);
  expect(scene.store.names()).toEqual([]);
  const waiting = scene.follow.outcomeOf(OTHER_ASKER);
  scene.follow.stop();
  expect(await waiting).toBeUndefined();
  const name = leaveClaim(scene.store, { child: OTHER_ASKER });
  await Promise.resolve();
  await Promise.resolve();
  expect(scene.store.names()).toEqual([name]);
  expect(scene.calls).toHaveLength(2);
});

test("a timed-out wait cannot consume another asker's claim or return a sibling's result", async () => {
  const scene = sceneWith({ isSleepless: true, claimWaitMs: 600 });
  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();
  expect(scene.calls).toEqual([]);
  const name = leaveClaim(scene.store, { asker: OTHER_ASKER, child: OTHER_CHILD });

  expect(await scene.follow.outcomeOf(OTHER_CHILD)).toBeUndefined();

  expect(scene.store.names()).toEqual([name]);
  expect(scene.calls).toEqual([]);
  leaveClaim(scene.store, { child: OTHER_CHILD });

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();

  expect((await scene.follow.outcomeOf(OTHER_CHILD))?.claim.child).toBe(OTHER_CHILD);
  expect(scene.store.names()).toEqual([name]);
});

test("a record that is no claim is left where it is and never recorded", async () => {
  const scene = sceneWith({ isSleepless: true, claimWaitMs: 300 });
  const name = recordNameOf("claim", ASKER, CHILD);
  scene.store.write(name, "not json");

  expect(await scene.follow.outcomeOf(CHILD)).toBeUndefined();

  expect(scene.store.names()).toEqual([name]);
  expect(scene.calls).toEqual([]);
});
