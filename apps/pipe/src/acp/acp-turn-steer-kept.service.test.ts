import { expect, test } from "bun:test";
import { parsedRecord } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  END_TURN,
  promptsOf,
  promptTextOf,
  type ReadScene,
  type SeenAgy,
  startReadScene,
} from "./_acp-steer-read-scene.ts";
import { isEchoOf, queueRecordsOf } from "./_acp-steer-read-shown.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * What a person sees of a message they type while `agy` works, which stays as it is however Desktop is told the
 * message was taken in: it is given to `agy` as it arrives, Send now and a withdrawal are answered at once and stop
 * nothing, a command's result is drawn before a message steered during it, and the turn ends at `agy`'s reply only
 * once `agy` has read the message.
 */

const TASK = "mac/task-7";
const THIRD_PROMPT = 3;
const FOURTH_PROMPT = 4;
/** An inbox message that stops the turn and runs next. */
const INBOX_NOW: JsonRecord = {
  uuid: "i-1",
  priority: "now",
  seatdInbox: true,
  message: { role: "user", content: "Ship it" },
};

function answerOf(reply: JsonRecord | undefined): JsonRecord | undefined {
  return recordField(recordField(reply, "response"), "response");
}

function agyOf(scene: ReadScene): SeenAgy {
  const [seen] = scene.agys;
  if (seen === undefined) {
    throw new Error("the scene has no agy");
  }
  return seen;
}

function stopsOf(seen: SeenAgy): number {
  return seen.agy.calls.filter((call) => call.method === "stop").length;
}

function resultCount(scene: ReadScene): number {
  return scene.harness.emitted.filter((line) => line.type === "result").length;
}

async function steeredScene(): Promise<ReadScene> {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Run the suite" });
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptsOf(agyOf(scene).agy).length === 2, "u-2 given");
  return scene;
}

test("a message typed while agy works is given to agy as it arrives, recorded as queued at once, and stops nothing", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Run the suite" });
  const seen = agyOf(scene);
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptsOf(seen.agy).length === 2, "the typed message given to agy");
  const recordsAtHandover = queueRecordsOf(scene);
  scene.read(0, 2);
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  expect(promptTextOf(seen.agy, 2)).toContain("Also check linux");
  expect(recordsAtHandover).toContain("enqueue u-2");
  expect(seen.agy.calls.map((call) => call.method)).not.toContain("stop");
});

test("Send now on a message agy was given, or its withdrawal, is answered at once as too late, sends agy nothing, and the message stays agy's", async () => {
  for (const [subtype, fields, answer] of [
    ["update_queued_message", [["priority", "now"]], { outcome: "too_late" }],
    ["cancel_async_message", [], { cancelled: false }],
  ] as const) {
    const scene = await steeredScene();
    const seen = agyOf(scene);
    const callsBefore = seen.agy.calls.length;
    const request = wireObject([["subtype", subtype], ["message_uuid", "u-2"], ...fields]);
    const reply = await scene.control("late-1", request);
    await scene.quiet();
    const callsAfter = seen.agy.calls.length;
    scene.read(0, 2);
    seen.finish(2, END_TURN);
    await waitUntil(() => resultCount(scene) === 1, "the turn's result");
    await scene.end();

    expect(answerOf(reply), subtype).toEqual(answer);
    expect(callsAfter, subtype).toBe(callsBefore);
    expect(scene.harness.emitted.filter(isEchoOf("u-2")), subtype).toHaveLength(1);
    expect(stopsOf(seen), subtype).toBe(0);
  }
});

test("a message steered while a command runs is shown after that command's result and agy's read, never between the call and its result", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Run the suite" });
  const seen = agyOf(scene);
  seen.agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("cmd-1"), "the command drawn");
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptsOf(seen.agy).length === 2, "the message given to agy");
  const shownWhileRunning = scene.harness.emitted.filter(isEchoOf("u-2"));
  seen.agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      rawOutput: "ok",
    }),
  );
  await waitUntil(
    () => JSON.stringify(scene.harness.emitted).includes('"tool_use_id":"cmd-1"'),
    "the command's result drawn",
  );
  const shownBeforeTheRead = scene.harness.emitted.filter(isEchoOf("u-2"));
  scene.read(0, 2);
  await waitUntil(() => scene.harness.emitted.some(isEchoOf("u-2")), "the message shown");
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  const records = scene.harness.transcriptLines.map((line) => parsedRecord(line));
  const spoken = records.filter((line) => line?.type === "user" || line?.type === "assistant");
  const callAt = spoken.findIndex((line) => JSON.stringify(line?.message ?? null).includes('"id":"cmd-1"'));
  const resultAt = spoken.findIndex((line) =>
    JSON.stringify(line?.message ?? null).includes('"tool_use_id":"cmd-1"'),
  );
  const messageAt = spoken.findIndex((line) => line?.uuid === "u-2");
  expect([...shownWhileRunning, ...shownBeforeTheRead]).toEqual([]);
  expect(callAt).toBeGreaterThanOrEqual(0);
  expect(resultAt).toBe(callAt + 1);
  expect(messageAt).toBeGreaterThan(resultAt);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
  expect(stopsOf(seen)).toBe(0);
});

test("with a command in the background, the turn ends at agy's reply only once agy has read the typed message", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Run the suite" });
  const seen = agyOf(scene);
  scene.step({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${TASK}`,
    backgroundTaskId: TASK,
    backgroundDescription: "mac suite",
  });
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptsOf(seen.agy).length === 2, "the message given to agy");
  scene.step({
    kind: "planner",
    thinking: "",
    content: "Waiting for the suite.",
    toolCalls: [],
    usage: undefined,
  });
  await scene.quiet();
  const resultsBeforeTheRead = resultCount(scene);
  scene.read(0, 2);
  scene.step({ kind: "planner", thinking: "", content: "Linux too.", toolCalls: [], usage: undefined });
  await waitUntil(() => resultCount(scene) === 1, "the turn's end at agy's reply");
  seen.finish(2, END_TURN);
  await scene.end();

  expect(resultsBeforeTheRead).toBe(0);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
});

test("a message agy was stopped before it read, waiting behind an inbox message's turn, is given again after that turn and shown at agy's read", async () => {
  const scene = await steeredScene();
  const seen = agyOf(scene);
  // An inbox message sent now stops the turn with `u-2` unread; it runs first, in a prompt of its own.
  scene.sendLine(INBOX_NOW);
  await waitUntil(() => promptsOf(seen.agy).length === THIRD_PROMPT, "the inbox message given to agy");
  scene.read(0, THIRD_PROMPT);
  seen.finish(THIRD_PROMPT, END_TURN);
  await waitUntil(() => promptsOf(seen.agy).length === FOURTH_PROMPT, "the unread message given again");
  await scene.quiet();
  const echoesBeforeItsRead = scene.harness.emitted.filter(isEchoOf("u-2")).length;
  scene.read(0, FOURTH_PROMPT);
  seen.finish(FOURTH_PROMPT, END_TURN);
  await waitUntil(() => resultCount(scene) === THIRD_PROMPT, "the message's own turn's result");
  await scene.end();

  expect(promptTextOf(seen.agy, THIRD_PROMPT)).not.toContain("Also check linux");
  expect(promptTextOf(seen.agy, FOURTH_PROMPT)).toBe("Also check linux");
  expect(promptsOf(seen.agy)).toHaveLength(FOURTH_PROMPT);
  expect(echoesBeforeItsRead).toBe(0);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
});

test("Send now on a message agy was stopped before it read, waiting behind an inbox message's turn, stops that turn and the message runs next", async () => {
  const scene = await steeredScene();
  const seen = agyOf(scene);
  // The inbox message stops the turn with `u-2` unread, so `u-2` waits in the queue while that message's turn runs;
  // the person then presses Send now on `u-2`.
  scene.sendLine(INBOX_NOW);
  await waitUntil(() => promptsOf(seen.agy).length === THIRD_PROMPT, "the inbox message given to agy");
  const stopsBefore = stopsOf(seen);
  const reply = await scene.control(
    "now-1",
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", "u-2"],
      ["priority", "now"],
    ]),
  );
  await scene.quiet();
  const stopsAfter = stopsOf(seen);
  seen.finish(THIRD_PROMPT, END_TURN);
  await waitUntil(() => promptsOf(seen.agy).length === FOURTH_PROMPT, "the message sent now given to agy");
  scene.read(0, FOURTH_PROMPT);
  seen.finish(FOURTH_PROMPT, END_TURN);
  await scene.quiet();
  await scene.end();

  expect(answerOf(reply)).toEqual({ outcome: "applied" });
  expect(stopsAfter).toBe(stopsBefore + 1);
  expect(promptTextOf(seen.agy, FOURTH_PROMPT)).toBe("Also check linux");
  expect(promptsOf(seen.agy)).toHaveLength(FOURTH_PROMPT);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
});

test("Send now on a message agy exited before it read, taken for the agy opening in its place, is applied and stops nothing", async () => {
  const scene = await startReadScene(2, { uuid: "u-1", text: "Run the suite" });
  const [first, second] = scene.agys;
  if (first === undefined || second === undefined) {
    throw new Error("the scene has two agys");
  }
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptsOf(first.agy).length === 2, "u-2 given");
  // `agy` exits with `u-2` unread; the runner takes it for the `agy` opening in its place, which opens slowly.
  const hold = scene.holdNextStart();
  first.exit();
  await waitUntil(hold.isBegun, "the agy opening in place of the one that exited");
  const reply = await scene.control(
    "now-1",
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", "u-2"],
      ["priority", "now"],
    ]),
  );
  await scene.quiet();
  hold.release();
  await waitUntil(() => promptsOf(second.agy).length > 0, "a prompt given to the agy opened in its place");
  scene.read(1, 1);
  await scene.quiet();
  const given = promptsOf(second.agy).length;
  for (let nth = 1; nth <= given; nth += 1) {
    second.finish(nth, END_TURN);
  }
  await scene.quiet();
  await scene.end();

  const carrying = Array.from({ length: given }, (_, at) => promptTextOf(second.agy, at + 1)).filter((text) =>
    text.includes("Also check linux"),
  );
  expect(answerOf(reply)).toEqual({ outcome: "applied" });
  expect(stopsOf(first) + stopsOf(second)).toBe(0);
  expect(carrying).toHaveLength(1);
});
