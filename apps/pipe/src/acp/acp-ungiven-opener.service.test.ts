import { expect, test } from "bun:test";
import { emitText } from "./_acp-end-turn-helpers.ts";
import {
  CANCELLED,
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { shownOf } from "./_acp-steer-read-shown.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";

/*
 * A turn can end before `agy` was given the message that opened it: `agy` did not start for it, was stopped on the way,
 * or was still at work it began itself. What was to go in with that message was not given either, so the turn is no
 * reason to give up on it, and a lost `agy` is no reason not to give the message to the next one.
 */

const AGAIN = 4;
const ALONE = 5;
const FAILED: AgentAnswer = { kind: "refused", message: "agy could not start" };

function agyAt(scene: ReadScene, at: number): SeenAgy {
  const seen = scene.agys[at];
  if (seen === undefined) {
    throw new Error(`the scene has no agy ${at}`);
  }
  return seen;
}

function given(seen: SeenAgy, count: number): Promise<void> {
  return waitUntil(() => promptsOf(seen.agy).length === count, `${count} prompts given to agy`);
}

function results(scene: ReadScene, count: number): Promise<void> {
  return waitUntil(
    () => scene.harness.emitted.filter((line) => line.type === "result").length === count,
    `${count} results`,
  );
}

test.each([
  ["stopped", CANCELLED, "cancelled"],
  ["failed", FAILED, "error"],
] as const)(
  "a message joined to one agy was never given, its turn %s, is the next turn",
  async (_how, end, shown) => {
    const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" });
    const seen = agyAt(scene, 0);
    scene.send("u-2", "First aside");
    await given(seen, 2);
    scene.send("u-3", "Second aside");
    await given(seen, AGAIN - 1);
    seen.ungiven.add(AGAIN);
    await scene.control("stop-1", { subtype: "interrupt" });
    await given(seen, AGAIN);
    seen.finish(AGAIN, end);
    await given(seen, ALONE);
    scene.read(0, ALONE);
    seen.finish(ALONE, END_TURN);
    await results(scene, ALONE - 2);
    await scene.end();

    expect(promptTextOf(seen.agy, AGAIN)).toContain("Second aside");
    expect(promptTextOf(seen.agy, ALONE)).toBe("Second aside");
    expect(shownOf(scene)).toEqual([
      "echo u-1",
      "result u-1 cancelled",
      `result u-2 ${shown}`,
      "echo u-3",
      "result u-3 end_turn",
    ]);
  },
);

test("a message joined to one agy was never given is the next turn though no read of agy's can be seen", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" }, false);
  const seen = agyAt(scene, 0);
  seen.ungiven
    .add(2)
    .add(AGAIN - 1)
    .add(AGAIN);
  scene.send("u-2", "First aside");
  await given(seen, 2);
  scene.send("u-3", "Second aside");
  await given(seen, AGAIN - 1);
  await scene.control("stop-1", { subtype: "interrupt" });
  await given(seen, AGAIN);
  seen.finish(AGAIN, FAILED);
  await given(seen, ALONE);
  seen.finish(ALONE, END_TURN);
  await results(scene, ALONE - 2);
  await scene.end();

  expect(promptTextOf(seen.agy, AGAIN)).toContain("Second aside");
  expect(promptTextOf(seen.agy, ALONE)).toBe("Second aside");
  expect(shownOf(scene)).toEqual([
    "echo u-1",
    "echo u-2",
    "echo u-3",
    "result u-1 cancelled",
    "result u-2 error",
    "result u-3 end_turn",
  ]);
});

test("messages sent as agy worked on what it began itself are given to the next agy when that one is lost", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  const [lost, next] = [agyAt(scene, 0), agyAt(scene, 1)];
  lost.finish(1, END_TURN);
  await results(scene, 1);
  lost.ungiven.add(2).add(AGAIN - 1);
  scene.send("u-2", "How many are there?");
  await given(lost, 2);
  emitText(lost.agy, "The build is done.");
  scene.send("u-3", "And how many are square?");
  await given(lost, AGAIN - 1);
  lost.exit();
  await given(next, 1);
  scene.read(1, 1);
  next.finish(1, END_TURN);
  await given(next, 2);
  scene.read(1, 2);
  next.finish(2, END_TURN);
  await results(scene, AGAIN - 1);
  await scene.end();

  expect([1, 2].map((nth) => promptTextOf(next.agy, nth))).toEqual([
    "How many are there?",
    "And how many are square?",
  ]);
  expect(shownOf(scene)).toEqual([
    "echo u-1",
    "result u-1 end_turn",
    "echo u-2",
    "result u-2 end_turn",
    "echo u-3",
    "result u-3 end_turn",
  ]);
});
