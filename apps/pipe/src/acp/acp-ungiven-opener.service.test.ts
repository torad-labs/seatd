import { expect, test } from "bun:test";
import { emitText } from "./_acp-end-turn-helpers.ts";
import { parsedRecord } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { openMessageViolations } from "./_acp-session-text-checks.ts";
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
import { arrayField, isJsonRecord, recordField } from "./acp-json.policy.ts";

/*
 * A turn can end before `agy` was given the message that opened it: `agy` did not start for it, was stopped on the way,
 * or was still at work it began itself. What was to go in with that message was not given either, so the turn is no
 * reason to give up on it, and a lost `agy` is no reason not to give the message to the next one.
 */

const AGAIN = 4;
const ALONE = 5;
const BOTH_ASIDES = /First aside.*Second aside/su;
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

/** The calls Desktop was shown a result of. */
function resultsOfCalls(scene: ReadScene): readonly unknown[] {
  return scene.harness.emitted
    .flatMap((line) => arrayField(recordField(line, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === "tool_result")
    .map((block) => block.tool_use_id);
}

function framesOf(scene: ReadScene): Trace {
  return scene.harness.emitted.map((line) => ({ kind: "frame", line }));
}

function results(scene: ReadScene, count: number): Promise<void> {
  return waitUntil(
    () => scene.harness.emitted.filter((line) => line.type === "result").length === count,
    `${count} results`,
  );
}

test("a message joined to one agy was never given is the next turn, whether its turn is stopped or fails", async () => {
  // The turn's own message was given before and let go of unread, so it is not given a third time. Stopped, it is
  // shown as the person's own before its result, with the line saying `agy` showed no read of it; past a failure
  // the result itself says it could not run.
  for (const [end, shown, own] of [
    [CANCELLED, "cancelled", ["echo u-2", "result u-2 cancelled"]],
    [FAILED, "error", ["result u-2 error"]],
  ] as const) {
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

    expect(promptTextOf(seen.agy, AGAIN), shown).toContain("Second aside");
    expect(promptTextOf(seen.agy, ALONE), shown).toBe("Second aside");
    expect(shownOf(scene), shown).toEqual([
      "echo u-1",
      "result u-1 cancelled",
      ...own,
      "echo u-3",
      "result u-3 end_turn",
    ]);
  }
});

test("messages agy was never given run next, in the order sent, though no read of agy's can be seen", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Count tilings" }, false);
  const seen = agyAt(scene, 0);
  seen.ungiven.add(2).add(AGAIN - 1);
  scene.send("u-2", "First aside");
  await given(seen, 2);
  scene.send("u-3", "Second aside");
  await given(seen, AGAIN - 1);
  await scene.control("stop-1", { subtype: "interrupt" });
  await given(seen, ALONE);
  seen.finish(ALONE, END_TURN);
  await results(scene, 2);
  await scene.end();

  expect([AGAIN, ALONE].map((nth) => promptTextOf(seen.agy, nth))).toEqual(["First aside", "Second aside"]);
  expect(shownOf(scene)).toEqual([
    "echo u-1",
    "echo u-2",
    "echo u-3",
    "result u-1 cancelled",
    "result u-2 end_turn",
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
  lost.agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "run_command" }));
  emitText(lost.agy, "Now the tests");
  scene.send("u-3", "And how many are square?");
  await given(lost, AGAIN - 1);
  lost.exit();
  await given(next, 2);
  scene.read(1, 1);
  scene.read(1, 2);
  next.finish(2, END_TURN);
  await results(scene, 2);
  await scene.end();

  expect([1, 2].map((nth) => promptTextOf(next.agy, nth))).toEqual([
    "How many are there?",
    "And how many are square?",
  ]);
  expect(openMessageViolations(framesOf(scene))).toEqual([]);
  expect(scene.harness.transcriptLines.join("")).toContain("Now the tests");
  expect(resultsOfCalls(scene)).toEqual(["call-1"]);
  expect(shownOf(scene)).toEqual([
    "echo u-1",
    "result u-1 end_turn",
    "echo u-2",
    "echo u-3",
    "result u-2 end_turn",
  ]);
});

test("an inbox message agy was never given is given to the next agy, and is told of once, as it enters", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  const [lost, next] = [agyAt(scene, 0), agyAt(scene, 1)];
  lost.finish(1, END_TURN);
  await results(scene, 1);
  lost.ungiven.add(2);
  scene.sendLine({
    uuid: "u-2",
    seatdInbox: true,
    message: { role: "user", content: "How many are there?" },
  });
  await given(lost, 2);
  lost.exit();
  await given(next, 1);
  scene.read(1, 1);
  next.finish(1, END_TURN);
  await results(scene, 2);
  await scene.end();

  const told = scene.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((line) => line?.operation === "remove")
    .map((line) => line?.reason);
  expect(told).toEqual(["inbox_entered"]);
  expect(shownOf(scene).at(-1)).toBe("result u-2 end_turn");
});

test("messages agy was never given are the next turn when no agy can be opened in place of the lost one", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Count tilings" });
  const [lost, next] = [agyAt(scene, 0), agyAt(scene, 1)];
  scene.send("u-2", "First aside");
  await given(lost, 2);
  scene.send("u-3", "Second aside");
  await given(lost, AGAIN - 1);
  lost.ungiven.add(AGAIN);
  await scene.control("stop-1", { subtype: "interrupt" });
  await given(lost, AGAIN);
  scene.failNextStart();
  lost.exit();
  await given(next, 1);
  scene.read(1, 1);
  next.finish(1, END_TURN);
  await results(scene, 2);
  await scene.end();

  expect(promptTextOf(next.agy, 1)).toMatch(BOTH_ASIDES);
  expect(shownOf(scene)).toEqual([
    "echo u-1",
    "result u-1 cancelled",
    "echo u-2",
    "echo u-3",
    "result u-2 end_turn",
  ]);
});
