import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeSubagentWatch, type FakeSubagentControl } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AcpAnswer,
  JsonRecord,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
} from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavioral lifecycle tests for async `agy` subagents (`local_agent`):
 * - N1: `[Message]` completions during a user turn or in the `afterUserTurn` resume drain close the card without
 *   falsely arming a reactive self-turn;
 * - N3/N7: spawns completing without an id or timing out discovery close cleanly, and out-of-turn spawns match in-turn;
 * - N4: authoritative `conversationId` overrides discovery and prevents another watcher from stealing a claimed id;
 * - N6: `stop_task` on a running `local_agent` cancels that subagent's own `agy` conversation alone and ends its task
 *   as stopped (required since November 24, 2026: stopping a subagent through Desktop must work on agy).
 */

const SUB_CONV_A = "11111111-1111-4111-8111-111111111111";
const SUB_CONV_B = "22222222-2222-4222-8222-222222222222";
const SUB_CONV_C = "33333333-3333-4333-8333-333333333333";
const DRAIN_TICKS = 16;

async function drainMicrotasks(): Promise<void> {
  for (let tick = 0; tick < DRAIN_TICKS; tick += 1) {
    await Promise.resolve();
  }
}

function subagentCall(toolCallId: string, prompt: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId,
    name: "invoke_subagent",
    title: "Reviewer",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", prompt],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
}

function subagentUpdate(toolCallId: string, text: string): JsonRecord {
  const content: JsonRecord[] = [];
  if (text.length > 0) {
    content.push({ type: "content", content: { type: "text", text } });
  }
  return updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content });
}

function taskNotificationsFor(emitted: readonly JsonRecord[], taskId: string): readonly JsonRecord[] {
  return emitted.filter(
    (line) =>
      line.type === "system" &&
      line.subtype === "task_notification" &&
      stringField(line, "task_id") === taskId,
  );
}

interface DrainableWakeup {
  readonly port: WakeupWatchPort;
  emitNow(step: WakeupTranscriptStep): void;
  queueForResumeDrain(step: WakeupTranscriptStep): void;
}

function createDrainableWakeupPort(): DrainableWakeup {
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  const queuedDrain: WakeupTranscriptStep[] = [];
  return {
    emitNow: (step: WakeupTranscriptStep): void => sink?.(step),
    queueForResumeDrain: (step: WakeupTranscriptStep): void => {
      queuedDrain.push(step);
    },
    port: {
      watch: (options: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        sink = options.onStep;
        return {
          pause: (): void => undefined,
          resumeFromEnd: (): Promise<void> => {
            for (const step of queuedDrain.splice(0)) {
              sink?.(step);
            }
            return Promise.resolve();
          },
          stop: (): void => {
            sink = undefined;
          },
        };
      },
    },
  };
}

function createMidTurnAgy(
  turnTwoGate: PromiseWithResolvers<AcpAnswer>,
  onPrompt: (count: number) => void,
): FakeAgy {
  let promptCount = 0;
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    promptCount += 1;
    onPrompt(promptCount);
    if (promptCount === 1) {
      self.emit(subagentCall("sub-mid", "Audit A"));
      self.emit(subagentUpdate("sub-mid", `Created: {"conversationId":"${SUB_CONV_A}"}`));
      self.emit(subagentCall("sub-gap", "Audit B"));
      self.emit(subagentUpdate("sub-gap", `Created: {"conversationId":"${SUB_CONV_B}"}`));
      await drainMicrotasks();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    self.emit(
      updateEnvelope({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Turn two done." },
      }),
    );
    return await turnTwoGate.promise;
  });
}

function wakeupMsg(sender: string, status: "completed" | "failed", summary: string): WakeupTranscriptStep {
  return { kind: "wakeup_message", sender, taskId: undefined, status, summary };
}

async function runMidTurnScenario(): Promise<{
  readonly harness: SessionHarness;
  readonly subWatch: FakeSubagentControl;
}> {
  const turnTwoGate = Promise.withResolvers<AcpAnswer>();
  let promptCount = 0;
  const agy = createMidTurnAgy(turnTwoGate, (count) => {
    promptCount = count;
  });
  const subWatch = createFakeSubagentWatch();
  const wakeup = createDrainableWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    subagentWatch: subWatch.port,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Spawn two" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Keep working" } });
  await waitUntil(() => promptCount === 2);
  wakeup.emitNow(wakeupMsg(SUB_CONV_A, "completed", "Audit A complete mid-turn"));
  wakeup.queueForResumeDrain(wakeupMsg(SUB_CONV_B, "failed", "Subagent B failed in gap"));
  await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes("Turn two done.")));
  turnTwoGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => taskNotificationsFor(harness.emitted, "sub-gap").length === 1);
  wakeup.emitNow({
    kind: "planner",
    thinking: "",
    content: "Turn two done.",
    toolCalls: [],
    usage: undefined,
  });
  stdin.end();
  await running;
  return { harness, subWatch };
}

test("N1: closes subagent tasks completing mid-turn and during afterUserTurn drain without arming stray self-turns", async () => {
  const { harness, subWatch } = await runMidTurnScenario();
  expect(taskNotificationsFor(harness.emitted, "sub-mid")).toEqual([
    expect.objectContaining({ status: "completed", summary: "Audit A complete mid-turn" }),
  ]);
  expect(taskNotificationsFor(harness.emitted, "sub-gap")).toEqual([
    expect.objectContaining({ status: "failed", summary: "Subagent B failed in gap" }),
  ]);
  expect(subWatch.isStopped("sub-mid")).toBe(true);
  expect(subWatch.isStopped("sub-gap")).toBe(true);
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(2);
});

function createGuardScenarioAgy(): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(subagentCall("sub-err", "Broken spawn"));
      self.emit(subagentUpdate("sub-err", "Unknown subagent type: broken"));
      self.emit(subagentCall("sub-timeout", "Ghost spawn"));
      self.emit(subagentUpdate("sub-timeout", ""));
      self.emit(subagentCall("sub-1", "Same prompt"));
      self.emit(subagentUpdate("sub-1", `Created: {"conversationId":"${SUB_CONV_A}"}`));
      self.emit(subagentCall("sub-2", "Same prompt"));
      self.emit(subagentUpdate("sub-2", ""));
      self.emit(subagentCall("sub-out", "Out of turn spawn"));
      await drainMicrotasks();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

async function runGuardScenario(): Promise<{
  readonly harness: SessionHarness;
  readonly subWatch: FakeSubagentControl;
  readonly isFirstConvClaimed: boolean;
  readonly staleSecondCount: number;
  readonly isSubOneStoppedAfterRefusal: boolean;
  readonly agy: FakeAgy;
}> {
  const agy = createGuardScenarioAgy();
  const subWatch = createFakeSubagentWatch();
  const wakeup = createDrainableWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    subagentWatch: subWatch.port,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run checks" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  subWatch.timeout("sub-timeout");
  const isFirstConvClaimed = subWatch.isClaimed("sub-2", SUB_CONV_A);
  subWatch.discover("sub-2", SUB_CONV_A);
  subWatch.discover("sub-2", SUB_CONV_B);
  agy.emit(subagentUpdate("sub-2", `Created: {"conversationId":"${SUB_CONV_C}"}`));
  await waitUntil(() => subWatch.boundId("sub-2") === SUB_CONV_C);
  wakeup.emitNow({
    kind: "wakeup_message",
    sender: SUB_CONV_B,
    taskId: undefined,
    status: "completed",
    summary: "Stale B",
  });
  const staleSecondCount = taskNotificationsFor(harness.emitted, "sub-2").length;
  wakeup.emitNow({
    kind: "wakeup_message",
    sender: SUB_CONV_C,
    taskId: undefined,
    status: "completed",
    summary: "Real C",
  });
  agy.emit(subagentUpdate("sub-out", `Created: {"conversationId":"${SUB_CONV_B}"}`));
  await waitUntil(() => subWatch.boundId("sub-out") === SUB_CONV_B);
  stdin.push(
    controlLine(
      "stop-sub",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "sub-1"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-sub") !== undefined);
  const isSubOneStoppedAfterRefusal = subWatch.isStopped("sub-1");
  stdin.end();
  await running;
  return { harness, subWatch, isFirstConvClaimed, staleSecondCount, isSubOneStoppedAfterRefusal, agy };
}

test("N3/N4/N6/N7: stops a subagent alone through its own conversation, overrides discovery authoritatively, and closes unbound spawns", async () => {
  const { harness, isFirstConvClaimed, staleSecondCount, isSubOneStoppedAfterRefusal, agy } =
    await runGuardScenario();
  expect(taskNotificationsFor(harness.emitted, "sub-err")).toEqual([
    expect.objectContaining({ status: "completed", summary: "Unknown subagent type: broken" }),
  ]);
  expect(taskNotificationsFor(harness.emitted, "sub-timeout")).toEqual([
    expect.objectContaining({ status: "completed", summary: "Subagent finished" }),
  ]);
  expect(isFirstConvClaimed).toBe(true);
  expect(staleSecondCount).toBe(0);
  expect(taskNotificationsFor(harness.emitted, "sub-2")).toEqual([
    expect.objectContaining({ status: "completed", summary: "Real C" }),
  ]);
  expect(taskNotificationsFor(harness.emitted, "sub-out")).toHaveLength(0);
  expect(findControlReply(harness.emitted, "stop-sub")).toMatchObject({ response: { subtype: "success" } });
  const cancels = agy.calls.filter((call) => call.method === "session/cancel");
  expect(cancels.map((call) => call.params.sessionId)).toEqual([SUB_CONV_A]);
  expect(taskNotificationsFor(harness.emitted, "sub-1")).toEqual([
    expect.objectContaining({ status: "stopped" }),
  ]);
  expect(isSubOneStoppedAfterRefusal).toBe(true);
});
