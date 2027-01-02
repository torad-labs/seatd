import { expect, test } from "bun:test";
import records from "../../../../fixtures/acp-steer-records/records.json" with { type: "json" };
import { runAgyDesktop } from "../stream/pipe-agy-desktop.service.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { askOf, createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import {
  agyReads,
  createSteerableAgy,
  promptCalls,
  type SteerWorld,
  startTurn,
  transcriptRecords,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

const CANCEL = "seatd-cancel-1";
const SEND_NOW_UUID = "5eed0000-0000-4000-8000-000000000099";

function inboxLine(options: { readonly uuid?: string; readonly priority?: "next" | "now" } = {}): JsonRecord {
  return wireObject([
    ["type", "user"],
    ["message", { role: "user", content: records.words }],
    ["parent_tool_use_id", null],
    ["priority", options.priority ?? "next"],
    ["uuid", options.uuid ?? records.uuid],
    ["seatdInbox", true],
  ]);
}

function cancelLine(uuid = records.uuid): JsonRecord {
  return controlLine(
    CANCEL,
    wireObject([
      ["subtype", "cancel_async_message"],
      ["message_uuid", uuid],
    ]),
  );
}

/** The transcript's queue records as the fixture holds them, without their time and session. */
function queueRecords(world: SteerWorld): readonly JsonRecord[] {
  return transcriptRecords(world)
    .filter((line) => line.type === "queue-operation")
    .map(({ timestamp: _timestamp, sessionId: _sessionId, ...rest }) => rest);
}

function cancelAnswer(world: SteerWorld): JsonRecord | undefined {
  return recordField(recordField(findControlReply(world.harness.emitted, CANCEL), "response"), "response");
}

function userLines(world: SteerWorld, uuid = records.uuid): number {
  return transcriptRecords(world).filter((line) => line.type === "user" && line.uuid === uuid).length;
}

async function openTool(world: SteerWorld): Promise<void> {
  world.agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  await waitUntil(() => JSON.stringify(world.harness.emitted).includes("cmd-1"));
}

/** Another input round trip shows the bridge has handled the cancel without blocking input. */
async function cancelThenBarrier(world: SteerWorld): Promise<void> {
  const barrier = "status-after-cancel";
  world.stdin.push(cancelLine());
  world.stdin.push(controlLine(barrier, { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(world.harness.emitted, barrier) !== undefined);
}

test("two identical inbox messages read across a foreground tool boundary are each absorbed once", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const third = 3;
  const nextUuid = "5eed0000-0000-4000-8000-000000000002";
  const end: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
  const agy = createSteerableAgy(firstPrompt, () => end);
  const world = await startTurn(agy, { firstPrompt });
  await openTool(world);
  world.stdin.push(inboxLine());
  await waitUntil(() => promptCalls(agy).length === 2);
  agyReads(world, 2);
  agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "completed" }));
  await waitUntil(() => userLines(world) === 1);
  expect(queueRecords(world)).toEqual(records.steeredDuringTool);

  world.stdin.push(inboxLine({ uuid: nextUuid }));
  await waitUntil(() => promptCalls(agy).length === third);
  agyReads(world, third);
  await waitUntil(() => userLines(world, nextUuid) === 1);
  firstPrompt.resolve(end);
  await waitUntil(() => world.harness.emitted.filter((line) => line.type === "result").length === 1);
  world.stdin.end();
  await world.running;

  expect(
    promptCalls(agy)
      .slice(1)
      .map((call) => JSON.stringify(call.prompt)),
  ).toEqual([expect.stringContaining(records.words), expect.stringContaining(records.words)]);
  expect(queueRecords(world)).toEqual([
    ...records.steeredDuringTool,
    ...records.steeredDuringTool.map((record) => ({ ...record, commandUuid: nextUuid })),
  ]);
  expect(userLines(world)).toBe(1);
  expect(userLines(world, nextUuid)).toBe(1);
});

test("an inbox message held behind an open permission withdraws immediately on cancel and Send now forces it through once", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({
    kind: "result",
    result: { stopReason: "end_turn" },
  }));
  const world = await startTurn(agy, { firstPrompt });
  agy.emit(askOf({ toolCallId: "perm-1", title: "rm", kind: "execute" }));
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "control_request"));
  world.stdin.push(inboxLine());
  await Bun.sleep(UNSTEERED_WAIT_MS);
  const promptsBeforeCancel = promptCalls(agy).length;
  world.stdin.push(cancelLine());
  await waitUntil(() => cancelAnswer(world) !== undefined);
  const recordsAfterCancel = queueRecords(world);

  world.stdin.push(inboxLine({ uuid: SEND_NOW_UUID, priority: "now" }));
  await waitUntil(() => agy.calls.some((call) => call.method === "stop"));
  firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
  await waitUntil(() => promptCalls(agy).length === 2);
  agyReads(world, 2);
  await waitUntil(() => world.harness.emitted.filter((line) => line.type === "result").length === 2);
  world.stdin.end();
  await world.running;

  expect(promptsBeforeCancel).toBe(1);
  expect(cancelAnswer(world)).toEqual(
    wireObject([
      ["cancelled", true],
      ["message_uuid", records.uuid],
    ]),
  );
  expect(recordsAfterCancel).toEqual(records.cancelledInQueue);
  expect(promptCalls(agy)).toHaveLength(2);
  expect(userLines(world, records.uuid)).toBe(0);
  expect(userLines(world, SEND_NOW_UUID)).toBe(1);
});

for (const scenario of [
  {
    name: "a delayed read from the prior turn cannot confirm this prompt",
    hasLateRead: true,
  },
  {
    name: "an error after a tool ran does not prove the prompt was withdrawn",
    hasLateRead: false,
  },
]) {
  test(`an inbox verdict is not inferred: ${scenario.name}`, async () => {
    const prior = Promise.withResolvers<AgentAnswer>();
    const submitted = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(prior, () => submitted.promise);
    const world = await startTurn(agy, { firstPrompt: prior });
    prior.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"));
    world.stdin.push(inboxLine());
    await waitUntil(() => promptCalls(agy).length === 2);
    await cancelThenBarrier(world);
    if (scenario.hasLateRead) {
      const raw = JSON.stringify({ type: "USER_INPUT", content: "Run the mac suite" });
      for (const step of parseWakeupStepsFromChunk(raw)) {
        world.wakeup.emit(step);
      }
      submitted.resolve({ kind: "refused", message: "Internal error" });
    } else {
      await openTool(world);
      agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "completed" }));
      submitted.resolve({ kind: "refused", message: "Internal error after the tool ran" });
    }
    await waitUntil(() => cancelAnswer(world) !== undefined);
    world.stdin.end();
    await world.running;

    const row = transcriptRecords(world).find((line) => line.type === "user" && line.uuid === records.uuid);
    expect(row).toMatchObject({
      promptSource: "sdk",
      origin: { kind: "human", seatdInbox: true, inboxIntake: "pending" },
    });
    expect(promptCalls(agy)).toHaveLength(2);
    expect(cancelAnswer(world)?.cancelled).toBe(false);
    expect(queueRecords(world).map((record) => record.reason)).toEqual(["inbox_unconfirmed"]);
  });
}

test("priority now queued while initialize is still opening jumps ahead of earlier queued user messages", async () => {
  const opening = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return opening.promise;
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAgyDesktop(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => agy.calls.some((call) => call.method === "open"));
  stdin.push({
    type: "user",
    uuid: "u-normal",
    priority: "next",
    message: { role: "user", content: "Normal" },
  });
  stdin.push({ type: "user", uuid: "u-now", priority: "now", message: { role: "user", content: "Urgent" } });
  opening.resolve({ kind: "result", result: ROSTER_RESULT });
  stdin.end();
  await running;

  const given = promptCalls(agy).map((call) => JSON.stringify(call.prompt));
  expect(given).toHaveLength(2);
  expect(given[0]).toContain("Urgent");
  expect(given[1]).toContain("Normal");
});
