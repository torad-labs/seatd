import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import {
  commandHook,
  type HookAnswer,
  type HooksScene,
  INITIALIZE,
  settingsOf,
  startHooksScene,
  userLine,
} from "./_acp-hooks-scene.ts";
import {
  agyReads,
  BACKGROUND_TASK,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  promptCalls,
  startTurn,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression tests for pre-turn yield ordering and unsolicited self-turn edges around Send now:
 * 1. A queued control sitting ahead of `priority: "now"` while a normal prompt opens never livelocks `yieldToWaitingNow`.
 * 2. A hook-held `priority: "now"` during an active `selfTurn` neither kills the `selfTurn` when blocked nor skips
 *    `session/cancel` when allowed.
 * 3. Trailing ACP chunks emitted while `waitForCancellingPrompt` awaits `session/cancel` never open a phantom
 *    `selfTurn` whose `acpIdleTimer` later ends the `priority: "now"` turn mid-turn.
 * 4. A standalone `interrupt` during a `selfTurn` clears `cancellingPrompt` on settlement so later wakeups render.
 */

const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const GATE_HOOK = "/state/gate-hook.sh";
const GATE_SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(GATE_HOOK)]]]);
const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const SHORT_IDLE_MS = 25;
const PAST_IDLE_MS = 80;

function inboxPrompt(uuid: string, priority: "next" | "now", content: string): JsonRecord {
  return { type: "user", uuid, priority, seatdInbox: true, message: { role: "user", content } };
}

function textChunk(text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function gateHookAnswer(payload: JsonRecord, allowGate: PromiseWithResolvers<void>): HookAnswer {
  const prompt = stringField(payload, "prompt");
  if (prompt === "/login") {
    return { stdout: JSON.stringify({ decision: "block", reason: "Blocked by login hook." }) };
  }
  if (prompt === "Allow me now") {
    return { until: allowGate.promise };
  }
  return { stdout: "" };
}

/**
 * `agy` begins a step of its own: it announces `callId` over ACP, and its transcript records the step, which opens
 * the turn (ACP alone opens none).
 */
async function ownStepBegins(
  agy: FakeAgy,
  transcript: { emit(step: WakeupTranscriptStep): void },
  callId: string,
): Promise<void> {
  agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId: callId, title: "lint", kind: "execute" }),
  );
  await linesRead();
  const call = { name: "run_command", input: wireObject([["CommandLine", "bun run lint"]]) };
  transcript.emit({ kind: "planner", thinking: "", content: "", toolCalls: [call], usage: undefined });
}

async function openHookedSelfTurn(
  firstPrompt: PromiseWithResolvers<AcpAnswer>,
  allowGate: PromiseWithResolvers<void>,
): Promise<HooksScene> {
  const wakeup = createFakeWakeupWatch();
  const scene = startHooksScene({
    settings: GATE_SETTINGS,
    canSteer: true,
    wakeupWatch: wakeup.port,
    answers: { [GATE_HOOK]: (payload: JsonRecord) => gateHookAnswer(payload, allowGate) },
    turnUpdates: [[{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started." } }]],
    prompt: (index: number) => {
      if (index === 0) {
        return firstPrompt.promise;
      }
      return END;
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "Run background"));
  await waitUntil(() => scene.harness.emitted.some((line) => JSON.stringify(line).includes("Started.")));
  wakeup.emit({ kind: "user_input", content: "<USER_REQUEST>\nRun background\n</USER_REQUEST>" });
  wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${BACKGROUND_TASK}`,
    backgroundTaskId: BACKGROUND_TASK,
    backgroundDescription: "suite",
  });
  wakeup.emit({ kind: "planner", thinking: "", content: "Waiting.", toolCalls: [], usage: undefined });
  await waitUntil(() => countOf(scene.harness.emitted, (line) => line.type === "result") === 1);
  await ownStepBegins(scene.agy, wakeup, "self-tool");
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("self-tool"));
  return scene;
}

test("priority now behind a queued control while a normal prompt opens runs cleanly without livelock", async () => {
  const opening = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return opening.promise;
    }
    return END;
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(inboxPrompt("u-first", "next", "Opened first"));
  await waitUntil(() => agy.calls.some((call) => call.method === "session/new"));
  // Queued before live exists, so this control sits ahead of the incoming priority: "now" prompt.
  stdin.push(controlLine("ctx-preopen", { subtype: "get_context_usage" }));
  stdin.push(inboxPrompt("u-now", "now", "Preempt behind control"));
  opening.resolve({ kind: "result", result: ROSTER_RESULT });
  await waitUntil(() => findControlReply(harness.emitted, "ctx-preopen") !== undefined);
  await waitUntil(() => promptCalls(agy).length === SECOND);
  stdin.end();
  await running;

  const given = promptCalls(agy).map((call) => JSON.stringify(call.prompt));
  expect(given).toHaveLength(SECOND);
  expect(given[0]).toContain("Preempt behind control");
  expect(given[1]).toContain("Opened first");
});

test("a hook-held priority now during a selfTurn keeps the selfTurn alive when blocked and cancels it when allowed", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const allowGate = Promise.withResolvers<void>();
  const scene = await openHookedSelfTurn(firstPrompt, allowGate);
  scene.stdin.push(userLine("u-block", "/login", { priority: "now" }));
  scene.stdin.push(userLine("u-allow", "Allow me now", { priority: "now" }));
  await waitUntil(() => scene.runs.some((run) => run.payload.prompt === "Allow me now"));
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const cancelsWhileHeld = scene.agy.calls.filter((call) => call.method === "session/cancel").length;
  const resultsWhileHeld = countOf(scene.harness.emitted, (line) => line.type === "result");
  allowGate.resolve();
  await waitUntil(() => scene.agy.calls.some((call) => call.method === "session/cancel"));
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const promptsBeforeCancelSettled = promptCalls(scene.agy).length;
  firstPrompt.resolve(CANCELLED);
  await waitUntil(() => countOf(scene.harness.emitted, (line) => line.type === "result") === FOURTH);
  scene.stdin.end();
  await scene.running;

  expect(cancelsWhileHeld).toBe(0);
  expect(resultsWhileHeld).toBe(1);
  expect(promptsBeforeCancelSettled).toBe(1);
  const given = promptCalls(scene.agy).map((call) => JSON.stringify(call.prompt));
  expect(given).toHaveLength(SECOND);
  expect(given[1]).toContain("Allow me now");
  expect(given.join()).not.toContain("/login");
});

test("trailing ACP chunks while awaiting session/cancel never open a phantom selfTurn that cuts off priority now", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => secondPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, unsolicitedIdleMs: SHORT_IDLE_MS });
  backgroundTheSuite(world);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === 1);
  await ownStepBegins(agy, world.wakeup, "self-work");
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("self-work"));
  world.stdin.push(inboxPrompt("u-now", "now", "Interrupt cleanly"));
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  // Trailing chunks arrive from the dying self-turn before heldPrompt finishes cancelling.
  agy.emit(textChunk("Trailing"));
  agy.emit(updateEnvelope({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" } }));
  await Bun.sleep(UNSTEERED_WAIT_MS);
  firstPrompt.resolve(CANCELLED);
  await waitUntil(() => promptCalls(agy).length === SECOND);
  agyReads(world, SECOND);
  // Wait well past unsolicitedIdleMs while u-now is still running; no phantom idle timer may end it early.
  await Bun.sleep(PAST_IDLE_MS);
  const resultsWhileRunning = countOf(world.harness.emitted, (line) => line.type === "result");
  agy.emit(textChunk("Real reply"));
  secondPrompt.resolve(END);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === THIRD);
  world.stdin.end();
  await world.running;

  expect(resultsWhileRunning).toBe(SECOND);
  expect(JSON.stringify(world.harness.emitted)).toContain("Real reply");
  expect(JSON.stringify(world.harness.emitted)).not.toContain("Trailing");
});

test("a standalone interrupt during a selfTurn clears cancellingPrompt once settled so later wakeups still render", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, unsolicitedIdleMs: SHORT_IDLE_MS });
  backgroundTheSuite(world);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === 1);
  await ownStepBegins(agy, world.wakeup, "self-stop");
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("self-stop"));
  world.stdin.push(controlLine("stop-only", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(world.harness.emitted, "stop-only") !== undefined);
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  firstPrompt.resolve(CANCELLED);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  // A later unsolicited wakeup after cancellation settled must still reach Desktop.
  world.wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Later background update.",
    toolCalls: [],
    usage: undefined,
  });
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("Later background update."));
  world.stdin.end();
  await world.running;

  expect(JSON.stringify(world.harness.emitted)).toContain("Later background update.");
});

test("a queued mode during a self-turn cannot pass an earlier hook-held prompt", async () => {
  const first = Promise.withResolvers<AcpAnswer>();
  const hook = Promise.withResolvers<void>();
  const scene = await openHookedSelfTurn(first, hook);
  try {
    scene.stdin.push(userLine("held", "Allow me now"));
    await waitUntil(() => scene.runs.some((run) => run.payload.prompt === "Allow me now"));
    scene.stdin.push(controlLine("mode", { subtype: "set_permission_mode", mode: "plan" }));
    scene.stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
    await waitUntil(() => findControlReply(scene.harness.emitted, "ping") !== undefined);
    const overtook = scene.agy.calls.some((call) => call.params.modeId === "plan");
    hook.resolve();
    await waitUntil(() => promptCalls(scene.agy).length === SECOND);
    await waitUntil(() => findControlReply(scene.harness.emitted, "mode") !== undefined);
    expect(overtook).toBe(false);
    const sent = scene.agy.calls.filter(
      (call) => call.method === "session/prompt" || call.params.modeId === "plan",
    );
    expect(sent.map((call) => call.method)).toEqual(["session/prompt", "session/prompt", "session/set_mode"]);
  } finally {
    hook.resolve();
    first.resolve(END);
    scene.stdin.end();
    await scene.running;
  }
});
