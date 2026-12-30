import { expect, test } from "bun:test";
import { parseJsonRecordLine } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { TranscriptSource } from "../../adapters/agy-state/agy-state.types.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { project, received } from "./_desktop-stdio.adapter.ts";
import { ChildWire } from "./agy-direct-child.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { DirectOutput } from "./agy-direct-output.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

function childRows(): JsonRecord[] {
  return [
    {
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: "EXCLUDE",
      [wireNames.stepIndex]: 0,
    },
    {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      [wireNames.stepIndex]: 1,
      status: "DONE",
      content: "VISIBLE",
      thinking: "EXCLUDE",
    },
  ];
}
function sourceOf(supplied: JsonRecord[], addresses: string[]): Pick<TranscriptSource, "readTranscript"> {
  return {
    readTranscript(
      id: string,
      range: Parameters<TranscriptSource["readTranscript"]>[1],
    ): Promise<{ from: number; bytes: Uint8Array<ArrayBuffer> }> {
      addresses.push(id);
      if (!("from" in range)) {
        throw new Error("unexpected tail");
      }
      const text = `${supplied.map((v) => JSON.stringify(v)).join("\n")}\n{`;
      return Promise.resolve({
        from: range.from,
        bytes: new TextEncoder().encode(text).slice(range.from),
      });
    },
  };
}
test("child wire scopes visible text and exact tool result to the launcher, excluding sibling, system and reasoning", async () => {
  const wire = new ChildWire();
  const frames: JsonRecord[] = [];
  const desktop = desktopOperations({ sessionId: "root", uuid: () => crypto.randomUUID() }, (line): void => {
    const frame = parseJsonRecordLine(line);
    if (!frame) {
      throw new Error("unreadable child frame");
    }
    frames.push(frame);
  });
  const supplied = childRows();
  const addresses: string[] = [];
  async function transfer(payload: JsonRecord): Promise<void> {
    const run = hookRunOf({
      payload: { conversationId: "test-child", rootConversationId: "root", ...payload },
      gone: Promise.resolve(),
      answer: () => {
        throw new Error("no dispatch");
      },
    });
    if (!run) {
      throw new Error("invalid hook");
    }
    await wire.atHook(run, "launcher", sourceOf(supplied, addresses), (event): void => desktop.tell(event));
  }
  await transfer({
    hookEventName: "PreToolUse",
    stepIdx: 2,
    toolCall: { id: "file-call", name: "read_file", args: { [wireNames.path]: "a.txt" } },
  });
  supplied.push(
    { source: "MODEL", type: "GENERIC", [wireNames.stepIndex]: 3, status: "DONE", content: "EXCLUDE" },
    { source: "MODEL", type: "GENERIC", [wireNames.stepIndex]: 2, status: "DONE", content: "FILE-CONTENT" },
  );
  await transfer({ hookEventName: "PreInvocation" });
  await transfer({ hookEventName: "Stop", fullyIdle: true });
  expect(addresses.length).toBeGreaterThan(0);
  expect([...new Set(addresses)]).toEqual(["test-child"]);
  expect(frames.map((v) => v.type)).toEqual(["assistant", "assistant", "user"]);
  expect(
    frames.every(
      (v) => v.agent_id === "test-child" && v.parent_tool_use_id === "launcher" && v.session_id === "root",
    ),
  ).toBe(true);
  const json = JSON.stringify(received(frames));
  expect(json).not.toContain("EXCLUDE");
  expect(json).toContain("VISIBLE");
  expect(json).toContain("FILE-CONTENT");
  expect(json).toContain('"tool_use_id":"file-call"');
  expect(wire.cursors.size).toBe(0);
});

test("A late addressed task completion survives an idle parent without ending a second turn", () => {
  const observed: Observation[] = [];
  const hooks = new DirectHooks((event) => {
    observed.push(event);
  });
  const output = new DirectOutput({
    binary: "unused",
    hookDirectory: "",
    uuid: () => crypto.randomUUID(),
    opening: { conversation: undefined },
    capture: () => {
      throw new Error("unexpected action");
    },
  });
  output.identity = { conversation: "root", model: undefined };
  output.routes = hooks;
  const task = "root/task-12";
  hooks.tasks.shell.set(task, { category: "command", root: "root", task, call: "launch" });
  const finish = (source: string): void =>
    output.line(
      JSON.stringify({
        event: "step_update",
        [wireNames.stepUpdate]: {
          [wireNames.stepIndex]: 12,
          [wireNames.conversationId]: source,
          state: "DONE",
          [wireNames.stepType]: "tool",
          [wireNames.toolName]: "run_command",
        },
      }),
      hooks.observe,
    );
  finish("foreign");
  expect(observed).toEqual([]);
  finish("root");
  finish("root");
  expect(observed.map((e) => e.kind)).toEqual(["taskEnded"]);
  expect(project(observed)).toMatchObject([{ subtype: "task_notification", [wireNames.taskId]: task }]);
});
