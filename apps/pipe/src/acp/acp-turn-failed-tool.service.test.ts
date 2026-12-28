import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A tool call that failed and said nothing is still written as a result that says it failed. The Messages API
 * refuses an error result with empty content, so one such line made a whole conversation unusable on a Claude
 * model after it left `agy` (every turn and every compaction answered 400).
 */

function toolResults(lines: readonly (JsonRecord | undefined)[]): readonly unknown[][] {
  return lines
    .flatMap((line) => arrayField(recordField(line, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === "tool_result")
    .map((block) => [block.tool_use_id, block.is_error, block.content]);
}

test("Desktop and the transcript fill only the silent failure when two commands fail in one turn, each row ending before its result", async () => {
  const prompt = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "prompt"));
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "run_command",
      kind: "execute",
    }),
  );
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-2",
      title: "run_command",
      kind: "execute",
    }),
  );
  agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "failed" }));
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-2",
      status: "failed",
      rawOutput: "exit 2: no such file",
    }),
  );
  prompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.end();
  await running;
  const written = harness.transcriptLines.map((line) => parsedRecord(line));
  const shown = harness.emitted.filter((line) => line.type === "user");
  const expected = [
    ["cmd-1", true, "Tool failed"],
    ["cmd-2", true, "exit 2: no such file"],
  ];
  expect(toolResults(written)).toEqual(expected);
  expect(toolResults(shown)).toEqual(expected);
  // Each command's row ends before its call's error result. Desktop holds a failed end for a call that has no result
  // yet and drops it when the result is an error; one that came after the result it draws as a background command.
  const endAt = (call: string): number =>
    harness.emitted.findIndex((line) => line.subtype === "task_notification" && line.tool_use_id === call);
  const resultAt = (call: string): number =>
    harness.emitted.findIndex((line) => toolResults([line]).some(([id]) => id === call));
  const isRowEndedFirst = ["cmd-1", "cmd-2"].map((call) => endAt(call) > -1 && endAt(call) < resultAt(call));
  expect(isRowEndedFirst).toEqual([true, true]);
});
