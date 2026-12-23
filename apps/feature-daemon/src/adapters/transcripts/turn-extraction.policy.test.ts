import { expect, test } from "bun:test";
import { extractAssistantText, extractUserText } from "./turn-extraction.policy.ts";

/*
 * Which words of a transcript record are a turn's (15-fleet-commands.md §8): a model's reasoning and a tool's calls
 * and results are not, and an assistant record that calls a tool is a step of a turn still running, not its reply.
 */

const TOOL_CALLS_KEY = "tool_calls";
const FUNCTION_CALL_KEY = "function_call";
const CALL = { id: "call-1", type: "function", function: { name: "ls", arguments: "{}" } };

test("a GenAI model record's thought parts are no reply, and a record of thoughts alone is no turn", () => {
  const record = {
    role: "model",
    parts: [{ thought: true, text: "plan: read the repo" }, { text: "Final answer" }],
  };
  expect(extractAssistantText(record)).toBe("Final answer");
  expect(
    extractAssistantText({ role: "model", parts: [{ thought: true, text: "still thinking" }] }),
  ).toBeUndefined();
});

test("only spoken blocks survive in order across interleaved reasoning", () => {
  const record = {
    role: "assistant",
    content: [
      { type: "thinking", text: "internal" },
      { type: "text", text: "Checked" },
      { type: "reasoning", text: "internal step" },
      { type: "redacted_thinking", text: "hidden" },
      { type: "text", text: "done" },
    ],
  };
  expect(extractAssistantText(record)).toBe("Checked\ndone");
});

test("a user record that returns a tool's result holds no words of the person's, whatever text it carries", () => {
  const record = { role: "user", content: [{ type: "tool_result", text: "host: ship the fix" }] };
  expect(extractUserText(record)).toBeUndefined();
  expect(extractUserText({ role: "user", content: [{ type: "text", text: "host: ship the fix" }] })).toBe(
    "host: ship the fix",
  );
});

test("an assistant record that calls a tool beside its content is a step of a running turn, not its reply", () => {
  const preamble = "Checking files...";
  expect(
    extractAssistantText({ role: "assistant", content: preamble, [TOOL_CALLS_KEY]: [CALL] }),
  ).toBeUndefined();
  expect(
    extractAssistantText({ role: "assistant", content: preamble, [FUNCTION_CALL_KEY]: { name: "ls" } }),
  ).toBeUndefined();
  expect(
    extractAssistantText({
      type: "assistant",
      message: { role: "assistant", content: preamble, [TOOL_CALLS_KEY]: [CALL] },
    }),
  ).toBeUndefined();
  expect(
    extractAssistantText({
      role: "assistant",
      content: [
        { type: "text", text: preamble },
        { type: "tool_call", text: "ls" },
      ],
    }),
  ).toBeUndefined();
  expect(extractAssistantText({ role: "assistant", content: preamble, [TOOL_CALLS_KEY]: [] })).toBe(preamble);
});
