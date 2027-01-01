import { expect, test } from "bun:test";

import { normalizeTranscriptArgs } from "./acp-subagent-transcript.policy.ts";

/*
 * Behavior tests for live `agy` subagent transcript parsing: conversationId extraction, prompt-head matching,
 * `PLANNER_RESPONSE` tool/thought step parsing, and `parent_tool_use_id`-scoped Desktop frame emission.
 */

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
