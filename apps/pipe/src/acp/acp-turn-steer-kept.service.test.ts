import { expect, test } from "bun:test";
import { controlLine, parsedRecord, updateEnvelope } from "./_acp-fake.ts";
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
  return seen.agy.calls.filter((call) => call.method === "session/cancel").length;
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
  expect(promptsOf(seen.agy)[1]?.sessionId).toBe(promptsOf(seen.agy)[0]?.sessionId);
  expect(recordsAtHandover).toContain("enqueue u-2");
  expect(seen.agy.calls.map((call) => call.method)).not.toContain("session/cancel");
});

test("Send now on a message agy was given answers too_late at once and sends agy nothing", async () => {
  const scene = await steeredScene();
  const seen = agyOf(scene);
  const callsBefore = seen.agy.calls.length;
  const reply = await scene.control(
    "now-1",
    wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", "u-2"],
      ["priority", "now"],
    ]),
  );
  await scene.quiet();
  const callsAfter = seen.agy.calls.length;
  scene.read(0, 2);
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  expect(answerOf(reply)).toEqual({ outcome: "too_late" });
  expect(callsAfter).toBe(callsBefore);
});

test("a withdrawal of a message agy was given is answered at once as not withdrawn, and the message stays agy's", async () => {
  const scene = await steeredScene();
  const seen = agyOf(scene);
  const reply = await scene.control(
    "cancel-1",
    wireObject([
      ["subtype", "cancel_async_message"],
      ["message_uuid", "u-2"],
    ]),
  );
  await scene.quiet();
  scene.read(0, 2);
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  expect(answerOf(reply)).toEqual({ cancelled: false });
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
  expect(seen.agy.calls.map((call) => call.method)).not.toContain("session/cancel");
});

test("a command's result is drawn before a message steered while it ran", async () => {
  const scene = await startReadScene(1, { uuid: "u-1", text: "Run the suite" });
  const seen = agyOf(scene);
  seen.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("cmd-1"), "the command drawn");
  scene.send("u-2", "Also check linux");
  await waitUntil(() => promptsOf(seen.agy).length === 2, "the message given to agy");
  seen.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      rawOutput: "ok",
    }),
  );
  scene.read(0, 2);
  await waitUntil(() => scene.harness.emitted.some(isEchoOf("u-2")), "the message shown");
  seen.finish(2, END_TURN);
  await waitUntil(() => resultCount(scene) === 1, "the turn's result");
  await scene.end();

  const records = scene.harness.transcriptLines.map((line) => parsedRecord(line));
  const resultAt = records.findIndex((line) =>
    JSON.stringify(line?.message ?? null).includes('"tool_use_id":"cmd-1"'),
  );
  const messageAt = records.findIndex((line) => line?.type === "user" && line.uuid === "u-2");
  expect(resultAt).toBeGreaterThanOrEqual(0);
  expect(messageAt).toBeGreaterThan(resultAt);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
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

test("a message agy was stopped holding unread, waiting behind an inbox message's turn, is shown when agy finishes that turn and not given again", async () => {
  const scene = await steeredScene();
  const seen = agyOf(scene);
  // An inbox message sent now stops the turn with `u-2` unread; it runs first, in a prompt of its own, and `agy`
  // reads the copy of `u-2` it kept with it (agy 1.5.32).
  scene.sendLine({
    uuid: "i-1",
    priority: "now",
    seatdInbox: true,
    message: { role: "user", content: "Ship it" },
  });
  await waitUntil(() => promptsOf(seen.agy).length === THIRD_PROMPT, "the inbox message given to agy");
  scene.read(0, THIRD_PROMPT);
  seen.finish(THIRD_PROMPT, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the inbox message's result");
  await scene.quiet();
  const given = promptsOf(seen.agy).length;
  for (let nth = THIRD_PROMPT + 1; nth <= given; nth += 1) {
    seen.finish(nth, END_TURN);
  }
  await scene.quiet();
  await scene.end();

  expect(promptTextOf(seen.agy, THIRD_PROMPT)).not.toContain("Also check linux");
  expect(given).toBe(THIRD_PROMPT);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
});

test("Send now on a message agy was stopped holding unread, waiting with a mode change queued behind it, answers too_late and stops nothing", async () => {
  const scene = await steeredScene();
  const seen = agyOf(scene);
  // The inbox message stops the turn with `u-2` unread, so `u-2` waits in the queue, held by `agy`, while that
  // message's turn runs; the person then changes the mode and presses Send now on `u-2`.
  scene.sendLine({
    uuid: "i-1",
    priority: "now",
    seatdInbox: true,
    message: { role: "user", content: "Ship it" },
  });
  await waitUntil(() => promptsOf(seen.agy).length === THIRD_PROMPT, "the inbox message given to agy");
  scene.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await scene.quiet();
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
  scene.read(0, THIRD_PROMPT);
  seen.finish(THIRD_PROMPT, END_TURN);
  await waitUntil(() => resultCount(scene) === 2, "the inbox message's result");
  await scene.quiet();
  const given = promptsOf(seen.agy).length;
  for (let nth = THIRD_PROMPT + 1; nth <= given; nth += 1) {
    seen.finish(nth, END_TURN);
  }
  await scene.quiet();
  await scene.end();

  expect(answerOf(reply)).toEqual({ outcome: "too_late" });
  expect(stopsAfter).toBe(stopsBefore);
  expect(given).toBe(THIRD_PROMPT);
  expect(scene.harness.emitted.filter(isEchoOf("u-2"))).toHaveLength(1);
});

test("Send now on a message an exited agy held unread, taken for the agy opening in its place, answers too_late and stops nothing", async () => {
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
  expect(answerOf(reply)).toEqual({ outcome: "too_late" });
  expect(stopsOf(first) + stopsOf(second)).toBe(0);
  expect(carrying).toHaveLength(1);
});
