import { expect, test } from "bun:test";
import { DONE, DROP, FIRST_DELAY, gaveUp, type Scene, startSession } from "./_acp-backend-drop-scene.ts";
import { assistantTexts, replayUuids } from "./_acp-end-turn-helpers.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { askPermission } from "./_acp-interaction-scene.ts";
import { promptsOf, promptTextOf } from "./_acp-steer-read-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

const RETRIES = 6;
const TWO_MINUTES = 120_000;
const MULTIPLIER = 2;

test("agy is asked to go on past a dropped call, without a replay or a second Desktop turn", async () => {
  const scene = await startSession();
  const { agy, harness, clock, results } = scene;
  await scene.finish(gaveUp());
  expect(results()).toEqual([]);
  expect(harness.records.at(-1)?.isBusy).toBe(true);
  expect(JSON.stringify(harness.emitted)).not.toContain(DROP);
  clock.advance(FIRST_DELAY - 1);
  expect(promptsOf(agy)).toHaveLength(1);
  await scene.goOn(1);
  expect(promptTextOf(agy, 2)).toContain("Continue");
  expect(promptTextOf(agy, 2)).not.toContain("Do this exactly once");
  await scene.reply("Recovered");
  await scene.close();
  expect(results()).toHaveLength(1);
  expect(results()[0]?.user_message_uuid).toBe("first");
  expect(results()[0]?.is_error).toBe(false);
  expect(assistantTexts(harness.emitted)).toEqual(["Recovered"]);
  expect(replayUuids(harness.emitted)).toEqual(["first"]);
  expect(harness.transcriptLines.filter((line) => line.includes("Do this exactly once"))).toHaveLength(1);
  expect(harness.transcriptLines.join("")).not.toContain(DROP);
});

test("exponential waits span a two-minute outage, then report one failure and release the turn", async () => {
  const scene = await startSession();
  const exhaust = async (index: number): Promise<void> => {
    await scene.finish(gaveUp());
    if (index === RETRIES) {
      return;
    }
    expect(scene.results()).toEqual([]);
    expect(JSON.stringify(scene.harness.emitted)).not.toContain(DROP);
    await scene.goOn(FIRST_DELAY * MULTIPLIER ** index);
    await exhaust(index + 1);
  };
  await exhaust(0);
  await scene.close();
  expect(scene.clock.now()).toBeGreaterThanOrEqual(TWO_MINUTES);
  expect(scene.clock.pending()).toBe(0);
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.user_message_uuid).toBe("first");
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.results()[0]?.result).toContain(DROP);
  expect(scene.facts.findLast((fact) => fact.kind === "turn")).toMatchObject({ outcome: "failed" });
  expect(replayUuids(scene.harness.emitted)).toEqual(["first"]);
  expect(scene.harness.records.at(-1)?.isBusy).toBe(false);
});

test("a drop after a completed tool keeps the tool pair and the person's message exactly once", async () => {
  const scene = await startSession();
  const { agy, harness } = scene;
  agy.emit(updateOf({ sessionUpdate: "tool_call", toolCallId: "call", title: "read_file", kind: "read" }));
  agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed" }));
  await waitUntil(() => JSON.stringify(harness.emitted).includes("tool_result"));
  await scene.finish(gaveUp());
  expect(scene.results()).toEqual([]);
  await scene.goOn();
  await scene.reply("Already read");
  await scene.close();
  expect(harness.transcriptLines.filter((line) => line.includes('"type":"tool_use"'))).toHaveLength(1);
  expect(harness.transcriptLines.filter((line) => line.includes('"type":"tool_result"'))).toHaveLength(1);
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.user_message_uuid).toBe("first");
  expect(scene.results()[0]?.is_error).toBe(false);
});

test("Stop ends the wait at once, and its timer cannot prompt into the next turn", async () => {
  const scene = await startSession();
  const { clock, stdin, agy, results } = scene;
  await scene.finish(gaveUp());
  expect(results()).toEqual([]);
  stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => results().length === 1);
  expect(results()[0]?.user_message_uuid).toBe("first");
  expect(results()[0]?.stop_reason).toBe("cancelled");
  expect(clock.pending()).toBe(0);
  stdin.push({ type: "user", uuid: "next", message: { role: "user", content: "A new turn" } });
  await waitUntil(() => scene.turns.length === 2);
  clock.advance(TWO_MINUTES);
  expect(promptTextOf(agy, 2)).toContain("A new turn");
  await scene.finish(DONE);
  await scene.close();
  expect(results()[1]?.user_message_uuid).toBe("next");
  expect(results()[1]?.is_error).toBe(false);
  expect(promptsOf(agy)).toHaveLength(2);
});

test("a spent quota ends the turn with agy's words at once, including right after a completed tool result", async () => {
  const quota = "Individual quota reached. Resets in 38m51s.";
  const scene = await startSession();
  await scene.finish(gaveUp(quota));
  expect(scene.clock.pending()).toBe(0);
  await scene.close();
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.results()[0]?.result).toContain(quota);

  const afterToolQuota = "Individual quota reached. Resets in 55m9s.";
  const postTool = await startSession();
  postTool.agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "mcp-send",
      title: "mcp__ccd_session_mgmt__send_message",
      kind: "other",
    }),
  );
  postTool.agy.emit(
    updateOf({ sessionUpdate: "tool_call_update", toolCallId: "mcp-send", status: "completed" }),
  );
  await waitUntil(() => JSON.stringify(postTool.harness.emitted).includes("tool_result"));
  postTool.clock.advance(TWO_MINUTES);
  expect(postTool.results()).toEqual([]);
  expect(postTool.harness.records.at(-1)?.isBusy).toBe(true);
  await postTool.finish(gaveUp(afterToolQuota));
  expect(postTool.clock.pending()).toBe(0);
  expect(postTool.results()).toHaveLength(1);
  expect(postTool.results()[0]?.user_message_uuid).toBe("first");
  expect(postTool.results()[0]?.is_error).toBe(true);
  expect(postTool.results()[0]?.result).toContain(afterToolQuota);
  expect(postTool.harness.records.at(-1)?.isBusy).toBe(false);
  postTool.stdin.push({
    type: "user",
    uuid: "after-reset",
    message: { role: "user", content: "Resume work" },
  });
  await waitUntil(() => postTool.turns.length === MULTIPLIER);
  expect(promptTextOf(postTool.agy, MULTIPLIER)).toContain("Resume work");
  await postTool.finish(DONE);
  await postTool.close();
  const endings = postTool.harness.transcriptLines.filter((line) => line.includes('"turn_duration"'));
  expect(endings).toHaveLength(1);
  expect(JSON.parse(endings[0] ?? "")).toMatchObject({
    type: "system",
    subtype: "turn_duration",
    userMessageUuid: "first",
    error: expect.stringContaining(afterToolQuota),
  });
  expect(postTool.results()[1]?.user_message_uuid).toBe("after-reset");
  expect(postTool.results()[1]?.is_error).toBe(false);
});

/** `agy` calls a command, and its backend drops the call that would have gone on from it. */
async function droppedAfterCommand(): Promise<Scene> {
  const scene = await startSession();
  scene.agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "tool",
      name: "run_command",
      title: "make lint",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("tool_use"));
  await scene.finish(gaveUp());
  return scene;
}

test("a call still unanswered when the wait is over ends the turn, and is never repeated", async () => {
  const scene = await droppedAfterCommand();
  expect(scene.results()).toEqual([]);
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.results().length === 1);
  await scene.close();
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(promptsOf(scene.agy)).toHaveLength(1);
});

test("a card still open when the wait is over ends the turn, and agy is not asked to go on past it", async () => {
  const scene = await startSession();
  askPermission(scene.agy, "edit");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("can_use_tool"));
  await scene.finish(gaveUp());
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.results().length + promptsOf(scene.agy).length > 1);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
  expect(scene.results()[0]?.is_error).toBe(true);
});

test("a command the turn hears is in the background only after the drop does not keep it from going on", async () => {
  const scene = await droppedAfterCommand();
  scene.wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: "Tool is running as a background task with task id: agy-sess-1/task-3",
    backgroundTaskId: "agy-sess-1/task-3",
    backgroundDescription: "make lint",
  });
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.turns.length + scene.results().length > 1);
  expect(scene.results()).toEqual([]);
  await scene.reply("Lint runs in the background.");
  await scene.close();
  expect(scene.results().map((line) => line.is_error)).toEqual([false]);
});

test("Stop while agy goes on wins over a second drop", async () => {
  const scene = await startSession();
  await scene.finish(gaveUp());
  await scene.goOn();
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop") !== undefined);
  await scene.finish(gaveUp());
  expect(scene.clock.pending()).toBe(0);
  await scene.close();
  expect(scene.results()[0]?.stop_reason).toBe("cancelled");
  expect(promptsOf(scene.agy)).toHaveLength(2);
});

test("an agy whose background work died with the dropped turn is not asked to go on with it", async () => {
  const scene = await startSession();
  scene.turns[0]?.resolve(gaveUp());
  scene.agy.closeIncoming();
  await waitUntil(() => scene.results().length > 0);
  expect(scene.clock.pending()).toBe(0);
  scene.clock.advance(TWO_MINUTES);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.results()[0]?.result).toContain(DROP);
});
