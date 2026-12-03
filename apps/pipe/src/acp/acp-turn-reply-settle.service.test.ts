import { expect, test } from "bun:test";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import {
  createSteerableAgy,
  emitReply,
  promptCalls,
  queueFollowUp,
  SETTLE_MS,
  type SteerWorld,
  sessionStates,
  startTurn,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Behavior tests for `agy` holding `session/prompt` open after a no-tool-call reply when the drawer has no tracked
 * background task (for example, `send_message` waking a subagent spawned in a prior process, a scheduled timer, or a
 * background task surviving `session/resume` — the llama-lead 985s inactivity kill sequence of November 24, 2026).
 */

const FAST_REPLY_SETTLE_MS = 25;
const LONG_REPLY_SETTLE_MS = 50;
const PAST_SETTLE_MS = 75;
const TWO_TURNS = 2;

function resultsOf(world: SteerWorld): readonly JsonRecord[] {
  return world.harness.emitted.filter((line) => line.type === "result");
}

function assistantFramesWith(world: SteerWorld, text: string): readonly JsonRecord[] {
  return world.harness.emitted.filter(
    (line) => line.type === "assistant" && JSON.stringify(line).includes(text),
  );
}

test("ends the turn after replySettleMs when agy holds session/prompt open for untracked background work (e.g. send_message to a prior subagent)", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    return secondPrompt.promise;
  });
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: FAST_REPLY_SETTLE_MS,
  });

  // No invoke_subagent or backgrounded run_command in this process; agy replies and holds session/prompt open.
  const reply = "Woke existing subagent; waiting on its update.";
  await emitReply(world, reply);
  await waitUntil(() => resultsOf(world).length === 1);

  // Desktop received result + idle with no duplicate assistant message, and the next message starts a fresh turn.
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === TWO_TURNS);
  secondPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(world).length === TWO_TURNS);
  world.stdin.end();
  await world.running;

  expect(resultsOf(world)).toHaveLength(TWO_TURNS);
  expect(assistantFramesWith(world, reply)).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
});

test("cancels the reply-settle timer if agy starts a new tool call or thought before the grace window expires", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: LONG_REPLY_SETTLE_MS,
  });

  await emitReply(world, "Checking one more thing.");
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-late",
      title: "git status",
      kind: "execute",
    }),
  );
  await waitUntil(() => wasDrawn(world, "cmd-late"));
  await Bun.sleep(PAST_SETTLE_MS);
  const resultsWhileRunningTool = resultsOf(world).length;

  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-late",
      status: "completed",
      rawOutput: "clean",
    }),
  );
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(world).length === 1);
  world.stdin.end();
  await world.running;

  expect(resultsWhileRunningTool).toBe(0);
  expect(resultsOf(world)).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("does not duplicate text when ACP streams the final reply chunk shortly after the transcript reply step", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: FAST_REPLY_SETTLE_MS,
  });

  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " Woke subagent" },
    }),
  );
  await waitUntil(() => wasDrawn(world, " Woke subagent"));
  // Transcript writes the complete reply step before ACP delivers the tail chunk.
  world.wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Suite started. Woke subagent cleanly.",
    toolCalls: [],
    usage: undefined,
  });
  await Bun.sleep(SETTLE_MS);
  world.agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " cleanly." } }),
  );
  await waitUntil(() => resultsOf(world).length === 1);
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;

  expect(resultsOf(world)).toHaveLength(1);
  expect(assistantFramesWith(world, "cleanly.")).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
});

test("a timer agy sets before its reply does not hold the turn open: the reply ends it", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => {
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    return secondPrompt.promise;
  });
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: LONG_REPLY_SETTLE_MS,
  });

  // The steps are research-lead's of November 24, 2026: a schedule call, the transcript's running `Timer:` step, the
  // reply. The title and kind agy gives the call were not captured, so the kind here is on purpose not a command's.
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "sched-1",
      name: "schedule",
      title: "Timer",
      kind: "other",
    }),
  );
  await waitUntil(() => wasDrawn(world, "sched-1"));
  world.wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content:
      "Tool is running as a background task with task id: conv/task-1985\nTask Description: Timer: 4m, Prompt: Check Step 0",
    backgroundTaskId: "conv/task-1985",
    backgroundDescription: "Timer: 4m, Prompt: Check Step 0",
  });
  await emitReply(world, "Stage A is live on GPU 0; checking in ~4 minutes.");
  await waitUntil(() => resultsOf(world).length === 1);

  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === TWO_TURNS);
  secondPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(world).length === TWO_TURNS);
  world.stdin.end();
  await world.running;

  expect(resultsOf(world)).toHaveLength(TWO_TURNS);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
  const schedAnswers = world.harness.emitted.filter(
    (line) => line.type === "user" && JSON.stringify(line).includes('"tool_use_id":"sched-1"'),
  );
  expect(schedAnswers).toHaveLength(1);
});

const CRON_RESULT = JSON.stringify({
  type: "GENERIC",
  source: "MODEL",
  status: "RUNNING",
  content: [
    "Created At: 2026-12-02T19:21:10Z",
    "Tool is running as a background task with task id: agy-sess-1/task-cron",
    "Task Description: Cron: 25 * * * *, Prompt: Check progress",
    "Task logs are available at: task-cron.log",
  ].join("\n"),
});

const CRON_TASK_ID = "agy-sess-1/task-cron";

function cronCompletionOf(world: SteerWorld): JsonRecord | undefined {
  return world.harness.emitted.find(
    (line) => line.type === "system" && line.subtype === "task_notification" && line.task_id === CRON_TASK_ID,
  );
}

async function requestNativeScheduleStop(world: SteerWorld): Promise<void> {
  world.stdin.push(
    controlLine(
      "stop-cron",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", CRON_TASK_ID],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(world.harness.emitted, "stop-cron") !== undefined);
}

async function drawTaskResult(world: SteerWorld, toolCallId: string, name: string): Promise<void> {
  world.agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId,
      name,
      status: "completed",
      rawOutput: `Task "${CRON_TASK_ID}" cancelled.`,
    }),
  );
  await waitUntil(() => wasDrawn(world, toolCallId));
}

test("Desktop gets its next turn while an agy cron is still scheduled", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, {
    firstPrompt,
    canSteerTurns: true,
    replySettleMs: FAST_REPLY_SETTLE_MS,
  });
  try {
    world.agy.emit(
      updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "cron-1", name: "schedule", kind: "other" }),
    );
    await waitUntil(() => wasDrawn(world, "cron-1"));
    for (const step of parseWakeupStepsFromChunk(CRON_RESULT)) {
      world.wakeup.emit(step);
    }
    await emitReply(world, "The next sweep is scheduled.");
    // Desktop holds the next message itself until it receives idle.
    await Bun.sleep(PAST_SETTLE_MS);
    expect(sessionStates(world)).toEqual(["running", "idle"]);
    expect(resultsOf(world)).toHaveLength(1);

    await requestNativeScheduleStop(world);
    expect(findControlReply(world.harness.emitted, "stop-cron")).toMatchObject({
      response: {
        subtype: "error",
        error: expect.stringContaining(`Ask Gemini to stop schedule ${CRON_TASK_ID}`),
      },
    });
    expect(cronCompletionOf(world)).toBeUndefined();

    queueFollowUp(world);
    await waitUntil(() => promptCalls(agy).length === TWO_TURNS);
    await drawTaskResult(world, "unrelated-command", "run_command");
    expect(cronCompletionOf(world)).toBeUndefined();
    await drawTaskResult(world, "native-kill", "manage_task");
    expect(cronCompletionOf(world)).toMatchObject({ status: "stopped" });
    secondPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => resultsOf(world).length === TWO_TURNS);
    expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
  } finally {
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    secondPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    world.stdin.end();
    await world.running;
  }
});
