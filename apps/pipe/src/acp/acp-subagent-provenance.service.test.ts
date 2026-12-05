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
import { createFakeSubagentWatch, createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const SIBLING = "22222222-2222-4222-8222-222222222222";

function emitUnownedSpawn(
  source: string,
  agy: FakeAgy,
  wake: ReturnType<typeof createFakeWakeupWatch>,
): void {
  const rawInput = wireObject([
    ["Prompt", "Review"],
    ["Role", "Reviewer"],
  ]);
  if (source === "transcript") {
    const call = { name: "invoke_subagent", input: rawInput };
    wake.emit({ kind: "planner", content: "", thinking: "", usage: undefined, toolCalls: [call, call] });
    wake.emit({
      kind: "tool_result",
      status: "DONE",
      content: JSON.stringify({ conversationId: SIBLING }),
      backgroundTaskId: undefined,
      backgroundDescription: undefined,
    });
  } else {
    agy.emit(
      updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "card", name: "other_tool", rawInput }),
    );
    agy.emit(
      updateEnvelope({
        sessionUpdate: "tool_call_update",
        toolCallId: "card",
        status: "in_progress",
        rawOutput: { conversationId: SIBLING },
      }),
    );
  }
}

for (const source of ["transcript", "lookalike"]) {
  test(`a ${source} subagent card can report completion but cannot cancel a conversation`, async () => {
    const wake = createFakeWakeupWatch();
    const watch = createFakeSubagentWatch();
    const agy = createFakeAgy((method) => {
      if (method === "session/new") {
        return { kind: "result", result: ROSTER_RESULT };
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    });
    const harness = createSessionHarness({
      argv: [],
      agy,
      subagentWatch: watch.port,
      wakeupWatch: wake.port,
    });
    const input = createLineStream();
    const running = runAcpSession(harness.deps, input.iterable);
    try {
      input.push({ type: "user", uuid: "u", message: { role: "user", content: "Ready" } });
      await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
      emitUnownedSpawn(source, agy, wake);
      await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_started"));
      const card = harness.emitted.find((line) => line.subtype === "task_started");
      input.push(
        controlLine(
          "stop",
          wireObject([
            ["subtype", "stop_task"],
            ["task_id", card?.task_id],
          ]),
        ),
      );
      await waitUntil(() => findControlReply(harness.emitted, "stop") !== undefined);
      expect(findControlReply(harness.emitted, "stop")).toMatchObject({ response: { subtype: "error" } });
      expect(agy.calls.filter((call) => call.method === "session/cancel")).toEqual([]);
      if (typeof card?.tool_use_id !== "string") {
        throw new Error("no tracked subagent");
      }
      watch.discover(card.tool_use_id, SIBLING);
      wake.emit({
        kind: "wakeup_message",
        sender: SIBLING,
        taskId: undefined,
        status: "completed",
        summary: "Review complete",
      });
      expect(harness.emitted).toContainEqual(
        expect.objectContaining({
          subtype: "task_notification",
          ...wireObject([["task_id", card.task_id]]),
          summary: "Review complete",
          status: "completed",
        }),
      );
    } finally {
      input.end();
      await running;
    }
  });
}
