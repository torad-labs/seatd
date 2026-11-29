import { expect, test } from "bun:test";
import { builtInProfileOf } from "./configured-profile.policy.ts";
import { pipeTurnLine, readPipeTurn } from "./pipe-turn.policy.ts";

test("Claude's turn line is Desktop's message line, one line whatever newlines the words hold", () => {
  const turn = builtInProfileOf("claude").pipeTurn;
  if (turn === undefined) {
    throw new Error("Claude's profile names no pipeTurn");
  }
  const line = pipeTurnLine(turn, 'two\nlines and a "quote"');
  expect(line.includes("\n")).toBe(false);
  expect(line).toBe(
    '{"type":"user","message":{"role":"user","content":"two\\nlines and a \\"quote\\""},"parent_tool_use_id":null,"priority":"next"}',
  );
});

test.each([
  ["no place for the words", { type: "user" }],
  ["two places for the words", { a: "{text}", b: ["{text}"] }],
  ["not an object", ["{text}"]],
])("a pipeTurn with %s is refused", (_what, raw) => {
  expect(readPipeTurn(raw).ok).toBe(false);
});
