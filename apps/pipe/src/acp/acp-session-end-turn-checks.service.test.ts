import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { echo, frame, result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

/* Targeted tests for `_acp-session-end-turn-checks.ts` at settled boundaries and across mid-turn events. */

const INVARIANT = "Desktop is never given stop_reason end_turn while a turn stays open";
const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const USER_2: TraceEvent = { kind: "user", uuid: "user-2" };
const PROMPT_1: TraceEvent = { kind: "prompt", launch: 0, prompt: 1, message: "user-1" };
const PROMPT_2: TraceEvent = { kind: "prompt", launch: 0, prompt: 2, message: "user-2" };
const ASK: TraceEvent = { kind: "ask", launch: 0, id: "ask-1", ask: "leave" };
const REPLY: TraceEvent = { kind: "reply", launch: 0, id: "ask-1", decision: "refuse" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };

const END_TURN_ASSISTANT = frame({
  type: "assistant",
  message: wireObject([
    ["role", "assistant"],
    ["stop_reason", "end_turn"],
    ["content", [{ type: "text", text: "Premature." }]],
  ]),
});

test("a premature end_turn is visible immediately and stays wrong across a card or steer echo", () => {
  const opener = [USER_1, PROMPT_1];
  const done: TraceEvent = { kind: "prompt_end", prompt: 1, ending: "done" };
  const cases: readonly [string, Trace, Trace][] = [
    ["permission card", opener, [ASK, REPLY, done]],
    [
      "steer echo",
      [...opener, USER_2, PROMPT_2],
      [echo("user-2"), done, { kind: "prompt_end", prompt: 2, ending: "done" }],
    ],
  ];
  for (const [label, prefix, events] of cases) {
    const early = [...prefix, END_TURN_ASSISTANT];
    const settled = [...early, ...events, result("user-1"), SETTLED];
    for (const [trace, isEnd] of [
      [early, false],
      [settled, true],
    ] as const) {
      const violations = violationsOf(trace, { isEnd });
      expect(
        violations.map((found) => found.invariant),
        `${label}, settled: ${isEnd}`,
      ).toContain(INVARIANT);
    }
  }
});
