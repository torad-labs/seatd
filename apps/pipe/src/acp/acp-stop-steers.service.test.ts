import { expect, test } from "bun:test";
import { userLine } from "./_acp-hooks-scene.ts";
import {
  CANCELLED,
  done,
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
import type { AcpAnswer } from "./acp.types.ts";

/*
 * A message the person steered into a turn that `agy` refused, when they stop that turn, on the real translator with
 * only its edges faked: whether the refusal came before the Stop or after it, the message gets one result of its own
 * saying it was stopped, after the turn's, and is never given to `agy` again; a message sent after the Stop runs. A
 * turn whose `agy` was lost and whose message was given again to the next is the same turn, its steers kept.
 */

const INTERNAL_ERROR = -32_603;
const REFUSAL: AcpAnswer = {
  kind: "refused",
  code: INTERNAL_ERROR,
  message: "Can't add this prompt: the running prompt is waiting for a permission or question answer",
};

/** Lets every answer already given settle before the next step: the translator's handling of it is promise work. */
function settled(): Promise<void> {
  return Bun.sleep(0);
}

test.each([
  ["before", false],
  ["after", true],
] as const)(
  "a steer agy refused %s the person stopped its turn is answered as stopped, never run",
  async (_when, isAfter) => {
    const refuses = Promise.withResolvers<void>();
    const cancels = Promise.withResolvers<void>();
    if (!isAfter) {
      refuses.resolve();
    }
    const agy = scriptedAgy(async (prompt: number): Promise<AcpAnswer> => {
      if (prompt === 1) {
        await cancels.promise;
        return CANCELLED;
      }
      if (prompt === 2) {
        await refuses.promise;
        return REFUSAL;
      }
      return TURN_END;
    });
    const scene = startReopenScene([agy], { first: userLine("u-1", "first task"), canSteer: true });
    await waitUntil(() => promptsOf(agy).length > 0, "agy given the first message");
    scene.stdin.push(userLine("u-2", "steered task"));
    await waitUntil(() => promptsOf(agy).length > 1, "the second message steered into the turn");
    await settled();
    await scene.pressStop();
    await waitUntil(() => methodsOf(agy).includes("session/cancel"), "agy told to cancel the turn");
    refuses.resolve();
    await settled();
    cancels.resolve();
    await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "the turn's and the steer's results");
    scene.stdin.push(userLine("u-3", "later task"));
    await waitUntil(() => resultsOf(scene.harness.emitted).length > 2, "the later message's result");
    scene.stdin.end();
    await scene.running;
    expect(promptsOf(agy)).toEqual([
      expect.stringContaining("first task"),
      expect.stringContaining("steered task"),
      expect.stringContaining("later task"),
    ]);
    expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), stopped("u-2"), done("u-3")]);
  },
);

test("a steer agy refused before agy was lost is stopped with the turn given again to the next agy", async () => {
  const loses = Promise.withResolvers<void>();
  const cancels = Promise.withResolvers<void>();
  const lost = scriptedAgy(async (prompt: number): Promise<AcpAnswer> => {
    if (prompt === 1) {
      await loses.promise;
      return LOST;
    }
    return REFUSAL;
  });
  const reopened = scriptedAgy(async (prompt: number): Promise<AcpAnswer> => {
    if (prompt === 1) {
      await cancels.promise;
      return CANCELLED;
    }
    return TURN_END;
  });
  const scene = startReopenScene([lost, reopened], { first: userLine("u-1", "first task"), canSteer: true });
  await waitUntil(() => promptsOf(lost).length > 0, "agy given the first message");
  scene.stdin.push(userLine("u-2", "steered task"));
  await waitUntil(() => promptsOf(lost).length > 1, "the second message steered into the turn");
  await settled();
  loses.resolve();
  await waitUntil(() => promptsOf(reopened).length > 0, "the first message given again to the next agy");
  await scene.pressStop();
  await waitUntil(() => methodsOf(reopened).includes("session/cancel"), "agy told to cancel the turn");
  cancels.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "the turn's and the steer's results");
  scene.stdin.push(userLine("u-3", "later task"));
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 2, "the later message's result");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(reopened)).toEqual([
    expect.stringContaining("first task"),
    expect.stringContaining("later task"),
  ]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), stopped("u-2"), done("u-3")]);
});
