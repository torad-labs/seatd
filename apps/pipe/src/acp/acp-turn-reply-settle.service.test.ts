import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { settled } from "./_acp-background-turn-world.ts";
import { controlLine, findControlReply, taskRowId } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  assistantFramesWith,
  createSteerableAgy,
  emitReply,
  promptCalls,
  queueFollowUp,
  resultsOf,
  SETTLE_MS,
  type SteerWorld,
  sessionStates,
  startTurn,
  wasDrawn,
} from "./_acp-steer-scene.ts";
import { stopOutcomeIn } from "./_acp-stop-outcome.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Behavior tests for `agy` holding its turn open after a no-tool-call reply when the drawer has no tracked
 * background task (for example, `send_message` waking a subagent spawned in a prior process, a scheduled timer, or a
 * background task surviving a resume).
 */

const FAST_REPLY_SETTLE_MS = 25;
const LONG_REPLY_SETTLE_MS = 50;
const PAST_SETTLE_MS = 75;
const TWO_TURNS = 2;
const END_TURN: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };

test("a held reply settles once despite a late tail, freeing the next message to start a fresh turn", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const world = await startTurn(agy, {
    firstPrompt,
    replySettleMs: FAST_REPLY_SETTLE_MS,
  });

  // No invoke_subagent or backgrounded run_command in this process; agy replies and holds its turn open.
  world.agy.emit(
    updateOf({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " Woke subagent" },
    }),
  );
  await waitUntil(() => wasDrawn(world, " Woke subagent"));
  // Transcript writes the complete reply step before the tail of its text arrives.
  world.wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Suite started. Woke subagent cleanly.",
    toolCalls: [],
    usage: undefined,
  });
  await Bun.sleep(SETTLE_MS);
  world.agy.emit(
    updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " cleanly." } }),
  );
  await waitUntil(() => resultsOf(world).length === 1);

  // Desktop received result + idle with no duplicate assistant message, and the next message starts a fresh turn.
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === TWO_TURNS);
  firstPrompt.resolve(END_TURN);
  await waitUntil(() => resultsOf(world).length === TWO_TURNS);
  world.stdin.end();
  await world.running;

  expect(resultsOf(world)).toHaveLength(TWO_TURNS);
  expect(assistantFramesWith(world, "Woke subagent")).toHaveLength(1);
  expect(assistantFramesWith(world, "cleanly.")).toHaveLength(1);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
});

test("a tool call and a thought agy streams after its reply put the turn's end off by the settle wait, once in all, and the turn then ends", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const turnTimer = manualPipeTimer();
  const world = await startTurn(agy, {
    firstPrompt,
    replySettleMs: LONG_REPLY_SETTLE_MS,
    turnTimer,
  });

  await emitReply(world, "Checking one more thing.");
  await settled(world);
  turnTimer.advance(LONG_REPLY_SETTLE_MS - 1);
  world.agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-late",
      title: "git status",
      kind: "execute",
    }),
  );
  world.agy.emit(updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hm." } }));
  await settled(world);
  turnTimer.advance(LONG_REPLY_SETTLE_MS - 1);
  await settled(world);
  const resultsInsideTheDelay = resultsOf(world).length;
  turnTimer.advance(1);
  await settled(world);
  const resultsAfterIt = resultsOf(world).length;
  firstPrompt.resolve(END_TURN);
  world.stdin.end();
  await world.running;

  expect([resultsInsideTheDelay, resultsAfterIt]).toEqual([0, 1]);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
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
    (line) =>
      line.type === "system" && line.subtype === "task_notification" && line.tool_use_id === CRON_TASK_ID,
  );
}

async function requestNativeScheduleStop(world: SteerWorld): Promise<void> {
  world.stdin.push(
    controlLine(
      "stop-cron",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", taskRowId(world.harness.emitted, CRON_TASK_ID)],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(world.harness.emitted, "stop-cron") !== undefined);
}

test("Desktop gets its next turn while an agy cron is still scheduled", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END_TURN);
  const world = await startTurn(agy, {
    firstPrompt,
    replySettleMs: FAST_REPLY_SETTLE_MS,
  });
  try {
    world.agy.emit(
      updateOf({ sessionUpdate: "tool_call", toolCallId: "cron-1", name: "schedule", kind: "other" }),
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
      response: { subtype: "success" },
    });
    expect(stopOutcomeIn(world.harness.logs, "stop-cron")).toBe("asked");
    expect(agy.calls.filter((call) => call.method === "act")).toEqual([
      { method: "act", params: { text: expect.stringContaining(`TaskId "${CRON_TASK_ID}"`) } },
    ]);
    expect(cronCompletionOf(world)).toBeUndefined();

    queueFollowUp(world);
    await waitUntil(() => promptCalls(agy).length === TWO_TURNS);
    firstPrompt.resolve(END_TURN);
    await waitUntil(() => resultsOf(world).length === TWO_TURNS);
    expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
  } finally {
    firstPrompt.resolve(END_TURN);
    world.stdin.end();
    await world.running;
  }
});
