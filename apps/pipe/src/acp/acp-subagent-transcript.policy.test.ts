import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { isTranscriptForPrompt } from "./acp-subagent-prompt-match.policy.ts";
import {
  conversationIdFromUpdate,
  normalizeTranscriptArgs,
  subagentConversationIdFromText,
  subagentStepFramesOf,
  subagentStepsFromChunk,
} from "./acp-subagent-transcript.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Behavior tests for live `agy` subagent transcript parsing: conversationId extraction, prompt-head matching,
 * `PLANNER_RESPONSE` tool/thought step parsing, and `parent_tool_use_id`-scoped Desktop frame emission.
 */

test("extracts conversationId from updates/text and matches USER_INPUT or SYSTEM_MESSAGE prompt head", () => {
  const id = "12345678-1234-4123-8123-123456789abc";
  expect(conversationIdFromUpdate({ rawOutput: { conversationId: id } })).toBe(id);
  expect(
    conversationIdFromUpdate({
      content: [{ type: "content", content: { type: "text", text: `Launched conversationId: ${id}` } }],
    }),
  ).toBe(id);
  expect(subagentConversationIdFromText(`Created the following subagent:\n{"conversationId":"${id}"}`)).toBe(
    id,
  );
  const realAgyEnvelope = [
    "Created At: 2026-12-11T14:47:56-06:00",
    "Completed At: 2026-12-11T14:47:59-06:00",
    "Created the following subagent:",
    "{",
    `  "conversationId":  "${id}",`,
    `  "logAbsoluteUri":  "file:///tmp/brain/${id}/transcript.jsonl"`,
    "}",
    "The subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.",
  ].join("\n");
  expect(subagentConversationIdFromText(realAgyEnvelope)).toBe(id);
  expect(subagentConversationIdFromText(`Command exited with code 0.\n${id}`)).toBeUndefined();
  expect(subagentConversationIdFromText(`{"conversationId":"${id}"}`)).toBeUndefined();
  const head = JSON.stringify({ type: "USER_INPUT", content: "Inspect pipe-run.service.ts for bugs" });
  expect(isTranscriptForPrompt(head, "Inspect pipe-run.service.ts for bugs")).toBe(true);
  expect(isTranscriptForPrompt(head, "Different task entirely")).toBe(false);
  const systemHead = JSON.stringify({
    type: "SYSTEM_MESSAGE",
    content:
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-22T21:07:07Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Perform a rigorous code review of scripts/check-output\n</SYSTEM_MESSAGE>",
  });
  expect(
    isTranscriptForPrompt(systemHead, "Perform a rigorous code review of scripts/check-output", "parent-1"),
  ).toBe(true);
  expect(
    isTranscriptForPrompt(systemHead, "Perform a rigorous code review of scripts/check-output", "parent-2"),
  ).toBe(false);
});

test("parses PLANNER_RESPONSE tool_calls and thinking into task_progress and parent-scoped tool cards", () => {
  const chunk = [
    JSON.stringify(
      wireObject([
        ["type", "PLANNER_RESPONSE"],
        [
          "tool_calls",
          [
            { name: "read_file", arguments: wireObject([["Path", "/repo/apps/cli/src/pipe/main.ts"]]) },
            { name: "run_command", arguments: wireObject([["CommandLine", "git status"]]) },
          ],
        ],
      ]),
    ),
    JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "Checking whether the relay closes cleanly" }),
  ].join("\n");

  const steps = subagentStepsFromChunk(chunk, []);
  expect(steps).toHaveLength(2);
  expect(steps[0]?.summary).toBe("Read main.ts · Running git status");
  expect(steps[0]?.toolCards.map((card) => card.name)).toEqual(["Read", "Bash"]);
  expect(steps[1]?.summary).toBe("Checking whether the relay closes cleanly");

  let counter = 1;
  const frames = subagentStepFramesOf(
    {
      sessionId: "sess-1",
      uuid: () => {
        const next = `u-${counter}`;
        counter += 1;
        return next;
      },
    },
    {
      taskId: "review-row",
      toolUseId: "sub-call-1",
      description: "Codebase Researcher",
      isBackgrounded: false,
      model: "claude-antigravity--gem-4-neon",
      step: steps[0] ?? { summary: "", toolCards: [] },
    },
  );
  expect(frames).toHaveLength(2);
  expect(frames[0]).toMatchObject(
    wireObject([
      ["type", "system"],
      ["subtype", "task_progress"],
      ["task_id", "review-row"],
      ["tool_use_id", "sub-call-1"],
      ["summary", "Read main.ts · Running git status"],
    ]),
  );
  expect(frames[1]).toMatchObject(
    wireObject([
      ["type", "assistant"],
      ["parent_tool_use_id", "sub-call-1"],
    ]),
  );
});

test("extracts subagentConversationId from agy timestamped GENERIC DONE spawn steps", () => {
  const id = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
  const line = JSON.stringify({
    type: "GENERIC",
    source: "MODEL",
    status: "DONE",
    content: [
      "Created At: 2026-12-11T14:47:56-06:00",
      "Completed At: 2026-12-11T14:47:59-06:00",
      "Created the following subagent:",
      `{\n  "conversationId":  "${id}"\n}`,
      "The subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.",
    ].join("\n"),
  });
  expect(parseWakeupStepsFromChunk(line)).toMatchObject([
    { kind: "tool_result", status: "DONE", subagentConversationId: id },
  ]);
});

test("a tool argument `agy` wrote as JSON text is read as the value it holds, `null` and nulls inside included", () => {
  const args = normalizeTranscriptArgs({
    nothing: "null",
    list: '[1, null, "a"]',
    count: "7",
    flag: "true",
    words: "plain text",
    kept: 'not "closed',
  });
  expect(args).toEqual({
    nothing: null,
    list: [1, null, "a"],
    count: 7,
    flag: true,
    words: "plain text",
    kept: 'not "closed',
  });
});
