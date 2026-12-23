import { expect, test } from "bun:test";
import { userLine } from "./_acp-hooks-scene.ts";
import {
  CANCELLED,
  done,
  failingAgy,
  LOST,
  methodsOf,
  promptsOf,
  resultsOf,
  scriptedAgy,
  startReopenScene,
  stopped,
  TURN_END,
} from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";

/*
 * A Stop for a turn whose `agy` was lost holding its prompt, on the real translator with only its edges faked
 * (`reviveAndResendPrompt`, `stoppedAnswerOf`): whether the Stop came before the loss, while another `agy` opens to be
 * given the prompt again, or while that open fails, the turn ends with one result saying it was stopped, no `agy` is
 * given the prompt again, and the next message runs. A Stop once the new `agy` has the prompt is an ordinary turn's:
 * `agy` is told to cancel it.
 */

const FIRST = userLine("u-1", "first task");

test("a Stop while agy is reopened to be given a lost prompt again ends the turn as stopped; the next message runs", async () => {
  const first = scriptedAgy(() => LOST);
  const opens = Promise.withResolvers<void>();
  const next = scriptedAgy(() => TURN_END, { opens: opens.promise });
  const scene = startReopenScene([first, next], { first: FIRST });
  await scene.reopening;
  scene.stdin.push(userLine("u-2", "second task"));
  await scene.pressStop();
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(first)).toEqual([expect.stringContaining("first task")]);
  expect(promptsOf(next)).toEqual([expect.stringContaining("second task")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-2")]);
});

test("a Stop once the reopened agy has the prompt again is that turn's: agy is told to cancel it, and it ends stopped", async () => {
  const first = scriptedAgy(() => LOST);
  const given = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const next = scriptedAgy(async (): Promise<AgentAnswer> => {
    given.resolve();
    await cancelled.promise;
    return CANCELLED;
  });
  const scene = startReopenScene([first, next], { first: FIRST });
  await given.promise;
  await scene.pressStop();
  await waitUntil(() => methodsOf(next).includes("stop"), "agy told to cancel the prompt");
  cancelled.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the turn's result");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([expect.stringContaining("first task")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1")]);
});

test("a Stop, then agy lost before it answers the cancel: the turn ends stopped, no agy opens for it, the next message runs", async () => {
  const dies = Promise.withResolvers<void>();
  const first = scriptedAgy(async (): Promise<AgentAnswer> => {
    await dies.promise;
    return LOST;
  });
  const next = scriptedAgy(() => TURN_END);
  const scene = startReopenScene([first, next], { first: FIRST });
  await waitUntil(() => promptsOf(first).length > 0, "agy given the first message");
  await scene.pressStop();
  await waitUntil(() => methodsOf(first).includes("stop"), "agy told to cancel the prompt");
  dies.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the stopped turn's result");
  const hadReopened = scene.hasStartedAgain();
  scene.stdin.push(userLine("u-2", "second task"));
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "the next message's result");
  scene.stdin.end();
  await scene.running;
  expect(hadReopened).toBe(false);
  expect(promptsOf(first)).toEqual([expect.stringContaining("first task")]);
  expect(promptsOf(next)).toEqual([expect.stringContaining("second task")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-2")]);
});

test("a reopen of agy that fails after the Stop ends the turn as stopped, and the next message opens agy and runs", async () => {
  const first = scriptedAgy(() => LOST);
  const fails = Promise.withResolvers<void>();
  const third = scriptedAgy(() => TURN_END);
  const scene = startReopenScene([first, failingAgy(fails.promise), third], { first: FIRST });
  await scene.reopening;
  await scene.pressStop();
  fails.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the stopped turn's result");
  scene.stdin.push(userLine("u-2", "second task"));
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "the next message's result");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(third)).toEqual([expect.stringContaining("second task")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-2")]);
});
