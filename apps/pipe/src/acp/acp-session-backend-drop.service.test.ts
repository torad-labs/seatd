import { expect, test } from "bun:test";
import { DONE, DROP, FIRST_DELAY, type Scene, startSession } from "./_acp-backend-drop-scene.ts";
import { assistantTexts, emitText, replayUuids } from "./_acp-end-turn-helpers.ts";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import { askPermission } from "./_acp-interaction-scene.ts";
import { promptsOf, promptTextOf } from "./_acp-steer-read-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { WakeupTranscriptStep } from "./acp.types.ts";

test("a terminal agy 404 resumes in the same conversation without replay or a second Desktop turn", async () => {
  const scene = await startSession();
  const { agy, harness, clock, results } = scene;
  await scene.finish(DROP);
  expect(results()).toEqual([]);
  expect(harness.records.at(-1)?.isBusy).toBe(true);
  expect(JSON.stringify(harness.emitted)).not.toContain("NOT_FOUND");
  clock.advance(FIRST_DELAY - 1);
  expect(promptsOf(agy)).toHaveLength(1);
  clock.advance(1);
  await waitUntil(() => promptsOf(agy).length === 2);
  expect(promptsOf(agy)[1]?.sessionId).toBe(promptsOf(agy)[0]?.sessionId);
  expect(promptTextOf(agy, 2)).toContain("Continue");
  expect(promptTextOf(agy, 2)).not.toContain("Do this exactly once");
  await scene.finish("Recovered");
  await scene.close();
  expect(results()).toHaveLength(1);
  expect(results()[0]?.user_message_uuid).toBe("first");
  expect(results()[0]?.is_error).toBe(false);
  expect(assistantTexts(harness.emitted)).toEqual(["Recovered"]);
  expect(replayUuids(harness.emitted)).toEqual(["first"]);
  expect(harness.transcriptLines.filter((line) => line.includes("Do this exactly once"))).toHaveLength(1);
  expect(harness.transcriptLines.join("")).not.toContain("NOT_FOUND");
});

/** The step `agy` records as it is told to end. */
const CANCELLED_STEP: WakeupTranscriptStep = {
  kind: "planner",
  isCancelled: true,
  thinking: "",
  content: "",
  toolCalls: [],
  usage: undefined,
};
const UNAVAILABLE = "\n⚠ UNAVAILABLE (code 503): backend unavailable\n";
const RETRIES = 6;
const TWO_MINUTES = 120_000;
const MULTIPLIER = 2;

test("exponential waits span a two-minute outage, then report one failure and release the turn", async () => {
  const scene = await startSession();
  const exhaust = async (index: number): Promise<void> => {
    await scene.finish(UNAVAILABLE);
    if (index === RETRIES) {
      return;
    }
    expect(scene.results()).toEqual([]);
    expect(JSON.stringify(scene.harness.emitted)).not.toContain("UNAVAILABLE");
    const before = scene.answers.length;
    scene.clock.advance(FIRST_DELAY * MULTIPLIER ** index);
    await waitUntil(() => scene.answers.length > before);
    await exhaust(index + 1);
  };
  await exhaust(0);
  await scene.close();
  expect(scene.clock.now()).toBeGreaterThanOrEqual(TWO_MINUTES);
  expect(scene.clock.pending()).toBe(0);
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.user_message_uuid).toBe("first");
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.results()[0]?.result).toContain("UNAVAILABLE");
  expect(scene.facts.findLast((fact) => fact.kind === "turn")).toMatchObject({ outcome: "failed" });
  expect(assistantTexts(scene.harness.emitted)).toEqual([UNAVAILABLE]);
  expect(replayUuids(scene.harness.emitted)).toEqual(["first"]);
  expect(scene.harness.records.at(-1)?.isBusy).toBe(false);
});

test("a 500 after a completed tool keeps the tool pair and original user entry exactly once", async () => {
  const scene = await startSession();
  const { agy, harness, clock } = scene;
  agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "call", title: "read_file", kind: "read" }),
  );
  agy.emit(updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed" }));
  await waitUntil(() => JSON.stringify(harness.emitted).includes("tool_result"));
  await scene.finish("\n⚠ INTERNAL (code 500): routing failed\n");
  expect(scene.results()).toEqual([]);
  clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.answers.length === 2);
  await scene.finish("Already read");
  await scene.close();
  expect(harness.transcriptLines.filter((line) => line.includes('"type":"tool_use"'))).toHaveLength(1);
  expect(harness.transcriptLines.filter((line) => line.includes('"type":"tool_result"'))).toHaveLength(1);
  expect(harness.transcriptLines.join("")).not.toContain("INTERNAL");
  expect(scene.results()).toHaveLength(1);
  expect(scene.results()[0]?.user_message_uuid).toBe("first");
  expect(scene.results()[0]?.is_error).toBe(false);
});

test("Stop ends backoff immediately and the old timer cannot prompt into the next turn", async () => {
  const scene = await startSession();
  const { clock, stdin, agy, results } = scene;
  await scene.finish("\n⚠ DEADLINE_EXCEEDED (code 504): upstream timeout\n");
  expect(results()).toEqual([]);
  stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => results().length === 1);
  expect(results()[0]?.user_message_uuid).toBe("first");
  expect(results()[0]?.stop_reason).toBe("cancelled");
  expect(clock.pending()).toBe(0);
  stdin.push({ type: "user", uuid: "next", message: { role: "user", content: "A new turn" } });
  await waitUntil(() => scene.answers.length === 2);
  clock.advance(TWO_MINUTES);
  expect(promptTextOf(agy, 2)).toContain("A new turn");
  scene.answers.at(-1)?.resolve(DONE);
  await scene.close();
  expect(results()[1]?.user_message_uuid).toBe("next");
  expect(results()[1]?.is_error).toBe(false);
  expect(promptsOf(agy)).toHaveLength(2);
});

for (const message of [
  "INVALID_ARGUMENT (code 400)",
  "UNAUTHENTICATED (code 401)",
  "PERMISSION_DENIED (code 403)",
  "RESOURCE_EXHAUSTED (code 429): quota exceeded",
  "INTERNAL (code 500): PERMISSION_DENIED (code 403)",
  "NOT_FOUND (code 404): invalid model name",
]) {
  test(`no retry for ${message}`, async () => {
    const scene = await startSession();
    await scene.finish(`\n⚠ ${message}\n`);
    expect(scene.clock.pending()).toBe(0);
    await scene.close();
    expect(assistantTexts(scene.harness.emitted)).toEqual([`\n⚠ ${message}\n`]);
    expect(scene.results()).toHaveLength(1);
  });
}

test("agy goes on past a notice by itself: both are kept; another ACP server's output is untouched", async () => {
  const scene = await startSession();
  emitText(scene.agy, DROP);
  await scene.finish("That was an example.");
  await scene.close();
  expect(assistantTexts(scene.harness.emitted)).toEqual([DROP, "That was an example."]);
  const other = await startSession({ canRetryAgyDrops: false });
  await other.finish(DROP);
  expect(other.clock.pending()).toBe(0);
  await other.close();
  expect(assistantTexts(other.harness.emitted)).toEqual([DROP]);
});

test("a cancelled native answer never retries", async () => {
  const scene = await startSession();
  await scene.finish(DROP, { kind: "result", result: { stopReason: "cancelled" } });
  expect(scene.clock.pending()).toBe(0);
  await scene.close();
  expect(scene.results()[0]?.stop_reason).toBe("cancelled");
});

const ASK = 7;

/** `agy` calls a command, and its backend drops the call that would have gone on from it. */
async function droppedAfterCommand(): Promise<Scene> {
  const scene = await startSession();
  scene.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "tool",
      name: "run_command",
      title: "make lint",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("tool_use"));
  await scene.finish(DROP);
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
  askPermission(scene.agy, ASK, "edit");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("can_use_tool"));
  await scene.finish(DROP);
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.results().length + promptsOf(scene.agy).length > 1);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
  expect(scene.results()[0]?.is_error).toBe(true);
});

test("a command agy's transcript shows in the background only after the drop does not keep the turn from going on", async () => {
  const scene = await droppedAfterCommand();
  scene.wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: "Tool is running as a background task with task id: agy-sess-1/task-3",
    backgroundTaskId: "agy-sess-1/task-3",
    backgroundDescription: "make lint",
  });
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.answers.length + scene.results().length > 1);
  expect(scene.results()).toEqual([]);
  await scene.finish("Lint runs in the background.");
  await scene.close();
  expect(scene.results().map((line) => line.is_error)).toEqual([false]);
});

test("a stream reset can recover, but Stop while continuing wins over a second normal answer", async () => {
  const scene = await startSession();
  await scene.finish("\n⚠ upstream stream reset by peer\n", { kind: "result", result: {} });
  expect(scene.results()).toEqual([]);
  scene.clock.advance(FIRST_DELAY);
  await waitUntil(() => scene.answers.length === 2);
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop") !== undefined);
  await scene.finish(DROP);
  expect(scene.clock.pending()).toBe(0);
  await scene.close();
  expect(scene.results()[0]?.stop_reason).toBe("cancelled");
  expect(promptsOf(scene.agy)).toHaveLength(2);
});

test("a lost connection retires a pending retry without replaying the original prompt", async () => {
  const scene = await startSession();
  await scene.finish(DROP);
  expect(scene.results()).toEqual([]);
  scene.agy.closeIncoming();
  await waitUntil(() => scene.results().length > 0);
  expect(scene.clock.pending()).toBe(0);
  scene.clock.advance(TWO_MINUTES);
  await scene.close();
  expect(promptsOf(scene.agy)).toHaveLength(1);
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.results()[0]?.result).toContain("NOT_FOUND");
});

test("a turn that ends on a newer notice says that one in its result, and nothing agy said before it", async () => {
  const scene = await startSession();
  emitText(scene.agy, "Looking.");
  await scene.finish(DROP);
  emitText(scene.agy, UNAVAILABLE);
  await Bun.sleep(0);
  scene.agy.closeIncoming();
  await waitUntil(() => scene.results().length > 0);
  await scene.close();
  expect(assistantTexts(scene.harness.emitted)).toEqual([`Looking.${UNAVAILABLE}`]);
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(scene.results()[0]?.result).toBe(UNAVAILABLE.trim());
});

test.each([
  { end: "gone", seen: (scene: Scene): void => scene.agy.closeIncoming() },
  { end: "told to end", seen: (scene: Scene): void => scene.wakeup.emit(CANCELLED_STEP) },
])("agy $end as its call is dropped is not waited for, nor asked to go on", async ({ seen }) => {
  const scene = await startSession();
  emitText(scene.agy, DROP);
  seen(scene);
  scene.answers[0]?.resolve(DONE);
  // The clock never moves: a wait begun now would never be over.
  await waitUntil(() => scene.results().length > 0);
  await scene.close();
  expect(scene.results()[0]?.is_error).toBe(true);
  expect(promptsOf(scene.agy)).toHaveLength(1);
});
