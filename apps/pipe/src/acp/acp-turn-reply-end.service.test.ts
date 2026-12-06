import { expect, test } from "bun:test";
import { controlLine, updateEnvelope } from "./_acp-fake.ts";
import { createFakeSubagentWatch } from "./_acp-fake-stores.ts";
import {
  BACKGROUND_TASK,
  backgroundTheSuite,
  createSteerableAgy,
  emitReply,
  promptCalls,
  queueFollowUp,
  SETTLE_MS,
  type SteerWorld,
  sendSuiteToBackground,
  sessionStates,
  startTurn,
  transcriptRecords,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, TurnUsage } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Behavior tests for where a Desktop turn on `agy` ends. `agy` keeps `session/prompt` open while work it started in
 * the background runs, though its reply is given; the Desktop turn ends at that reply, as a Claude Code turn ends when
 * Claude stops, so Desktop's next message goes in at once as a turn of its own and what `agy` does later is a turn of
 * its own. The research-lead sequence of November 24, 2026 is the first test.
 */

const VERIFIER_CONVERSATION = "3c61f2e4-cdd6-4ec3-9ac7-1a66bdbf60f3";
/** Usage on the answer of a prompt `agy` held open after its reply: Desktop was told the turn's usage already. */
const HELD_PROMPT_USAGE = { inputTokens: 424_242, outputTokens: 1, cachedReadTokens: 0 };
const TRANSCRIPT_USAGE: TurnUsage = {
  inputTokens: 16_880,
  outputTokens: 12,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
};
/** The research-lead sequence's turns: his, the message he sent next, and `agy`'s own when the verifier reports. */
const SEQUENCE_TURNS = 3;
const HELD_ANSWER: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: HELD_PROMPT_USAGE },
};

function resultsOf(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter((line) => line.type === "result");
}

async function startVerifier(world: SteerWorld): Promise<void> {
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "call-verifier",
      name: "invoke_subagent",
      title: "Verifier",
      kind: "other",
      rawInput: wireObject([
        ["Prompt", "Audit the five-file diff"],
        ["Role", "Verifier"],
      ]),
    }),
  );
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-verifier",
      status: "completed",
      content: [
        {
          type: "content",
          content: { type: "text", text: `Created: {"conversationId":"${VERIFIER_CONVERSATION}"}` },
        },
      ],
    }),
  );
  await waitUntil(() => wasDrawn(world, `"tool_use_id":"call-verifier"`));
}

test("the research-lead sequence: a turn ends at agy's reply while its subagent runs, and the next message goes in", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve(HELD_ANSWER);
    return secondPrompt.promise;
  });
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    subagentWatch: createFakeSubagentWatch().port,
    agyUsage: TRANSCRIPT_USAGE,
  });
  await startVerifier(world);
  await emitReply(world, "The verifier is auditing the diff.");
  await waitUntil(() => resultsOf(world).length === 1);
  const statesAtReply = [...sessionStates(world)];
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === 2);
  world.wakeup.emit({ kind: "user_input" });
  await emitReply(world, "Linux checked.");
  await waitUntil(() => resultsOf(world).length === 2);
  world.wakeup.emit({
    kind: "wakeup_message",
    sender: VERIFIER_CONVERSATION,
    taskId: undefined,
    status: "completed",
    summary: "0-ULP bit-exact; one HIGH bug caught",
  });
  await emitReply(world, "The verifier confirmed the patch.");
  await waitUntil(() => resultsOf(world).length === SEQUENCE_TURNS);
  secondPrompt.resolve(HELD_ANSWER);
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;

  expect(statesAtReply).toEqual(["running", "idle"]);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle", "running", "idle"]);
  expect(resultsOf(world)).toHaveLength(SEQUENCE_TURNS);
  expect(JSON.stringify(resultsOf(world)[0])).toContain(`"input_tokens":${TRANSCRIPT_USAGE.inputTokens}`);
  expect(JSON.stringify(world.harness.emitted)).not.toContain(String(HELD_PROMPT_USAGE.inputTokens));
  expect(promptCalls(agy)[1]?.sessionId).toBe(promptCalls(agy)[0]?.sessionId);
  expect(agy.calls.some((call) => call.method === "session/cancel")).toBe(false);
  const operations = transcriptRecords(world).filter((line) => line.type === "queue-operation");
  expect(operations).toEqual([]);
  const verifierEnds = world.harness.emitted.filter(
    (line) => line.subtype === "task_notification" && line.tool_use_id === "call-verifier",
  );
  expect(verifierEnds).toEqual([expect.objectContaining({ status: "completed" })]);
});

test("a turn with no background work ends on agy's answer, not on its reply step", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  await emitReply(world, "Nothing runs in the background.");
  await Bun.sleep(SETTLE_MS);
  const resultsBeforeAnswer = resultsOf(world).length;
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(world).length === 1);
  world.stdin.end();
  await world.running;

  expect(resultsBeforeAnswer).toBe(0);
  expect(resultsOf(world)).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("a reply step before agy has read a steered message does not end the turn; its reply to that message does", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    return secondPrompt.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  sendSuiteToBackground(world);
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === 2);
  await emitReply(world, "Waiting for the mac suite.");
  await Bun.sleep(SETTLE_MS);
  const resultsBeforeRead = resultsOf(world).length;
  world.wakeup.emit({ kind: "user_input" });
  await emitReply(world, "Linux checked too.");
  await waitUntil(() => resultsOf(world).length === 1);
  secondPrompt.resolve(HELD_ANSWER);
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;

  expect(resultsBeforeRead).toBe(0);
  expect(resultsOf(world)).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("a command sent to the background is answered before the turn ends, and its later end closes only its task", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  await waitUntil(() => wasDrawn(world, "cmd-1"));
  backgroundTheSuite(world);
  await waitUntil(() => resultsOf(world).length === 1);
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      rawOutput: "ok",
    }),
  );
  world.wakeup.emit({
    kind: "wakeup_message",
    sender: BACKGROUND_TASK,
    taskId: BACKGROUND_TASK,
    status: "completed",
    summary: "All tests passed.",
  });
  await waitUntil(() => wasDrawn(world, "All tests passed."));
  firstPrompt.resolve(HELD_ANSWER);
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;

  const { emitted } = world.harness;
  const isAnswerToCommand = (line: JsonRecord): boolean =>
    line.type === "user" && JSON.stringify(line).includes('"tool_use_id":"cmd-1"');
  const answersToCommand = emitted.filter(isAnswerToCommand);
  expect(answersToCommand).toHaveLength(1);
  expect(JSON.stringify(answersToCommand[0])).toContain("running as a background task");
  expect(emitted.findIndex(isAnswerToCommand)).toBeLessThan(
    emitted.findIndex((line) => line.type === "result"),
  );
  // The suite's end wakes agy, which works from that step on: its own turn, which drew nothing and gave no result.
  expect(resultsOf(world)).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
  const suiteEnds = emitted.filter(
    (line) => line.subtype === "task_notification" && line.tool_use_id === BACKGROUND_TASK,
  );
  expect(suiteEnds).toEqual([expect.objectContaining({ status: "completed" })]);
});

test("an interrupt after the turn ended at agy's reply still cancels what agy holds open", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  backgroundTheSuite(world);
  await waitUntil(() => resultsOf(world).length === 1);
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;

  expect(resultsOf(world)).toHaveLength(1);
});
