import { expect, test } from "bun:test";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  agyReads,
  BACKGROUND_TASK,
  createSteerableAgy,
  emitReply,
  isReplayOf,
  PEER_ORIGIN,
  promptCalls,
  queueFollowUp,
  SETTLE_MS,
  type SteerWorld,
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

/** A command of `agy`'s goes to the background with no planner step seen. */
async function sendToBackgroundUnplanned(world: SteerWorld): Promise<void> {
  world.agy.emit(
    updateOf({ sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "run_command", kind: "execute" }),
  );
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("cmd-1"));
  world.wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${BACKGROUND_TASK}`,
    backgroundTaskId: BACKGROUND_TASK,
    backgroundDescription: "mac suite",
  });
}

test("a message queued while a background command runs before agy replies steers the open turn, which ends once, a planner step seen or not", async () => {
  for (const goesToBackground of [sendSuiteToBackground, sendToBackgroundUnplanned]) {
    const label = goesToBackground.name;
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => END);
    const world = await startTurn(agy, { firstPrompt });
    await goesToBackground(world);
    queueFollowUp(world);
    await waitUntil(() => promptCalls(agy).length === 2);
    await Bun.sleep(SETTLE_MS);
    const resultsWhileSteered = world.harness.emitted.filter((line) => line.type === "result").length;
    firstPrompt.resolve(END);
    await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"));
    world.stdin.end();
    await world.running;

    expect(resultsWhileSteered, label).toBe(0);
    expect(JSON.stringify(promptCalls(agy)[1]?.prompt), label).toContain("Also check linux");
    expect(
      agy.calls.some((call) => call.method === "stop"),
      label,
    ).toBe(false);
    expect(world.harness.emitted.filter((line) => line.type === "result").length, label).toBe(1);
    expect(sessionStates(world), label).toEqual(["running", "idle"]);
    expect(world.harness.emitted.filter(isReplayOf("u-2")).length, label).toBe(1);
    const told = world.harness.emitted
      .filter((line) => line.type === "command_lifecycle")
      .map((line) => `${String(line.state)} ${String(line.command_uuid)}`);
    expect(told, label).toEqual(["queued u-1", "started u-1", "queued u-2"]);
    const operations = transcriptRecords(world).filter((line) => line.type === "queue-operation");
    expect(operations, label).toEqual([
      expect.objectContaining({
        operation: "enqueue",
        commandUuid: "u-2",
        content: "Also check linux",
        origin: PEER_ORIGIN,
      }),
      expect.objectContaining({ operation: "dequeue", commandUuid: "u-2" }),
    ]);
  }
});

test("two peer messages a failed turn left unread are given again in order, the second joining the turn the first opens", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const again = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => again.promise);
  const world = await startTurn(agy, { firstPrompt });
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
  await waitUntil(() => world.harness.emitted.filter((line) => line.type === "result").length === 2);
  world.stdin.end();
  await world.running;

  expect(world.harness.emitted.filter((line) => line.type === "result").length).toBe(2);
  const given = promptCalls(agy).map((call) => JSON.stringify(call.prompt));
  expect(given.slice(STEERED_TWICE).map((prompt) => prompt.includes("First peer"))).toEqual([true, false]);
  expect(given.slice(STEERED_TWICE).map((prompt) => prompt.includes("Second peer"))).toEqual([false, true]);
  expect(
    world.harness.emitted.filter((line) => line.type === "result" && line.is_error === true).length,
  ).toBe(1);
  expect(world.harness.emitted.filter(isReplayOf("t-1")).length).toBe(1);
  expect(world.harness.emitted.filter(isReplayOf("t-2")).length).toBe(1);
});

test("a peer message agy read and answered is not given again when agy fails after the turn ended at its reply", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => END);
  const world = await startTurn(agy, { firstPrompt, replySettleMs: SETTLE_MS });
  world.stdin.push({
    type: "user",
    uuid: "t-1",
    origin: PEER_ORIGIN,
    message: { role: "user", content: "First peer" },
  });
  await waitUntil(() => promptCalls(agy).length === 2);
  agyReads(world, 2);
  await emitReply(world, "Waiting on the background worker.");
  await waitUntil(() => world.harness.emitted.filter((line) => line.type === "result").length === 1);
  firstPrompt.resolve(FAILED);
  await Bun.sleep(UNSTEERED_WAIT_MS);
  world.stdin.end();
  await world.running;

  expect(promptCalls(agy)).toHaveLength(2);
  expect(world.harness.emitted.filter(isReplayOf("t-1")).length).toBe(1);
});
