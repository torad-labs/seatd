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
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const SIBLING = "22222222-2222-4222-8222-222222222222";

async function emitUnownedSpawn(
  source: string,
  agy: FakeAgy,
  wake: ReturnType<typeof createFakeWakeupWatch>,
): Promise<void> {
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
    // ACP alone opens no turn: the transcript records the step the card is of.
    await linesRead();
    const call = { name: "other_tool", input: rawInput };
    wake.emit({ kind: "planner", content: "", thinking: "", usage: undefined, toolCalls: [call] });
  }
}

interface UnownedScene {
  readonly agy: FakeAgy;
  readonly wake: ReturnType<typeof createFakeWakeupWatch>;
  readonly watch: ReturnType<typeof createFakeSubagentWatch>;
  readonly emitted: readonly JsonRecord[];
  readonly logs: readonly string[];
  readonly input: ReturnType<typeof createLineStream>;
  readonly running: Promise<unknown>;
}

/** A session whose first turn is over, so what `agy` spawns next is read outside a turn. */
async function openIdleSession(): Promise<UnownedScene> {
  const wake = createFakeWakeupWatch();
  const watch = createFakeSubagentWatch();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const harness = createSessionHarness({ argv: [], agy, subagentWatch: watch.port, wakeupWatch: wake.port });
  const logs: string[] = [];
  const log = (line: string): void => {
    logs.push(line);
  };
  const input = createLineStream();
  const running = runAcpSession({ ...harness.deps, log }, input.iterable);
  input.push({ type: "user", uuid: "u", message: { role: "user", content: "Ready" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  return { agy, wake, watch, emitted: harness.emitted, logs, input, running };
}

/*
 * A card `agy` never named a conversation for over ACP: two alike spawns read from the parent's transcript with one
 * acknowledgement between them, or a card that only looks like a spawn. Neither can cancel a conversation, and a
 * transcript drawn under one because its prompt matched does not make that conversation's report the card's end.
 */
for (const source of ["transcript", "lookalike"]) {
  test(`a ${source} subagent card cannot cancel a conversation, and a report from one only its prompt matched does not end it`, async () => {
    const { agy, wake, watch, emitted, logs, input, running } = await openIdleSession();
    try {
      await emitUnownedSpawn(source, agy, wake);
      await waitUntil(() => emitted.some((line) => line.subtype === "task_started"));
      const card = emitted.find((line) => line.subtype === "task_started");
      input.push(
        controlLine(
          "stop",
          wireObject([
            ["subtype", "stop_task"],
            ["task_id", card?.task_id],
          ]),
        ),
      );
      await waitUntil(() => findControlReply(emitted, "stop") !== undefined);
      expect(findControlReply(emitted, "stop")).toMatchObject({ response: { subtype: "error" } });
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
      expect(emitted.filter((line) => line.subtype === "task_notification")).toEqual([]);
      const last = emitted.findLast((line) => line.subtype === "background_tasks_changed");
      expect(arrayField(last, "tasks")).toContainEqual(
        expect.objectContaining(wireObject([["task_id", card.task_id]])),
      );
      expect(logs).toEqual([
        `seatd-pipe: stop_task answered (request=stop generation=unknown task=${card.tool_use_id} owner=subagent outcome=unnamed reply=error)`,
        "seatd-pipe: an agy message changed no task (request=unnumbered generation=unknown kind=report:completed result=unbound)",
      ]);
    } finally {
      input.end();
      await running;
    }
  });
}
