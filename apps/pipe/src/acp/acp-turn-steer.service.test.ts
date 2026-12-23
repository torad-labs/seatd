import { expect, test } from "bun:test";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  agyReads,
  BACKGROUND_TASK,
  backgroundTheSuite,
  countOf,
  createSteerableAgy,
  emitReply,
  isReplayOf,
  PEER_ORIGIN,
  promptCalls,
  queueFollowUp,
  SETTLE_MS,
  sendSuiteToBackground,
  sessionStates,
  startTurn,
  transcriptRecords,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";

const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const FAILED: AgentAnswer = { kind: "refused", message: "Internal error" };
/** The prompts `agy` has been given once two peer messages were steered into its first turn, and the turns that follow. */
const STEERED_TWICE = 3;

/*
 * Behavior tests for steering a running `agy` turn: human, `seatd` inbox, and peer messages arriving while `agy`
 * works are given to `agy` at once, into the turn it is in, instead of waiting in a queue.
 */

test("a message queued while a background command runs before agy replies steers the open turn, which ends once", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  sendSuiteToBackground(world);
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === 2);
  await Bun.sleep(SETTLE_MS);
  const resultsWhileSteered = countOf(world.harness.emitted, (line) => line.type === "result");
  firstPrompt.resolve(END);
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"));
  world.stdin.end();
  await world.running;

  expect(resultsWhileSteered).toBe(0);
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Also check linux");
  expect(agy.calls.some((call) => call.method === "stop")).toBe(false);
  expect(countOf(world.harness.emitted, (line) => line.type === "result")).toBe(1);
  expect(sessionStates(world)).toEqual(["running", "idle"]);
  expect(countOf(world.harness.emitted, isReplayOf("u-2"))).toBe(1);
  const operations = transcriptRecords(world).filter((line) => line.type === "queue-operation");
  expect(operations).toEqual([
    expect.objectContaining({
      operation: "enqueue",
      commandUuid: "u-2",
      content: "Also check linux",
      origin: PEER_ORIGIN,
    }),
    expect.objectContaining({ operation: "dequeue", commandUuid: "u-2" }),
  ]);
});

test("two peer messages a failed turn left unread are given again in order, the second joining the turn the first opens", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const again = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => again.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  for (const [uuid, content] of [
    ["t-1", "First peer"],
    ["t-2", "Second peer"],
  ] as const) {
    world.stdin.push({ type: "user", uuid, origin: PEER_ORIGIN, message: { role: "user", content } });
  }
  await waitUntil(() => promptCalls(agy).length === STEERED_TWICE);
  firstPrompt.resolve(FAILED);
  await waitUntil(() => promptCalls(agy).length === STEERED_TWICE + 2, "both given again");
  again.resolve(END);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === 2);
  world.stdin.end();
  await world.running;

  expect(countOf(world.harness.emitted, (line) => line.type === "result")).toBe(2);
  const given = promptCalls(agy).map((call) => JSON.stringify(call.prompt));
  expect(given.slice(STEERED_TWICE).map((prompt) => prompt.includes("First peer"))).toEqual([true, false]);
  expect(given.slice(STEERED_TWICE).map((prompt) => prompt.includes("Second peer"))).toEqual([false, true]);
  expect(countOf(world.harness.emitted, (line) => line.type === "result" && line.is_error === true)).toBe(1);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
  expect(countOf(world.harness.emitted, isReplayOf("t-2"))).toBe(1);
});

test("a peer message agy read and answered is not given again when agy fails after the turn ended at its reply", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, replySettleMs: SETTLE_MS });
  world.stdin.push({
    type: "user",
    uuid: "t-1",
    origin: PEER_ORIGIN,
    message: { role: "user", content: "First peer" },
  });
  await waitUntil(() => promptCalls(agy).length === 2);
  agyReads(world, 2);
  await emitReply(world, "Waiting on the background worker.");
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === 1);
  firstPrompt.resolve(FAILED);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  world.stdin.end();
  await world.running;

  expect(promptCalls(agy)).toHaveLength(2);
  expect(countOf(world.harness.emitted, isReplayOf("t-1"))).toBe(1);
});

test("a message sent after a command went to the background steers the turn with no planner step seen", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("cmd-1"));
  world.wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${BACKGROUND_TASK}`,
    backgroundTaskId: BACKGROUND_TASK,
    backgroundDescription: "mac suite",
  });
  queueFollowUp(world);
  await waitUntil(() => promptCalls(agy).length === 2);
  firstPrompt.resolve(END);
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"));
  world.stdin.end();
  await world.running;

  expect(countOf(world.harness.emitted, (line) => line.type === "result")).toBe(1);
  expect(agy.calls.some((call) => call.method === "stop")).toBe(false);
});

test("an agent that cannot steer keeps the message queued until its turn ends", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: false });
  backgroundTheSuite(world);
  queueFollowUp(world);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const promptsWhileWaiting = promptCalls(agy).length;
  firstPrompt.resolve(END);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === 2);
  world.stdin.end();
  await world.running;

  expect(promptsWhileWaiting).toBe(1);
  expect(promptCalls(agy)).toHaveLength(2);
  expect(sessionStates(world)).toEqual(["running", "idle", "running", "idle"]);
});

test("a human message arriving while a turn runs steers immediately into agy without queueing", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  world.stdin.push({
    type: "user",
    uuid: "human-1",
    priority: "next",
    message: { role: "user", content: "Steer me right in" },
  });
  await waitUntil(() => promptCalls(agy).length === 2);
  firstPrompt.resolve(END);
  await waitUntil(() => countOf(world.harness.emitted, (line) => line.type === "result") === 1);
  world.stdin.end();
  await world.running;

  expect(promptCalls(agy)).toHaveLength(2);
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Steer me right in");
  expect(countOf(world.harness.emitted, isReplayOf("human-1"))).toBe(1);
});
