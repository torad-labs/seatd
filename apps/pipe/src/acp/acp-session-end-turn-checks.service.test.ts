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
const ASK: TraceEvent = { kind: "ask", launch: 0, id: 1001, method: "fs/read_text_file" };
const REPLY: TraceEvent = { kind: "reply", launch: 0, id: 1001, answers: undefined };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };

const END_TURN_ASSISTANT = frame({
  type: "assistant",
  message: wireObject([
    ["role", "assistant"],
    ["stop_reason", "end_turn"],
    ["content", [{ type: "text", text: "Premature." }]],
  ]),
});

test("mid-turn end_turn fires at settled operation boundaries before session end", () => {
  const unclosed: Trace = [USER_1, PROMPT_1, END_TURN_ASSISTANT];
  const invariants = violationsOf(unclosed, { isEnd: false }).map((violation) => violation.invariant);
  expect(invariants).toContain(INVARIANT);
});

test("mid-turn end_turn fires across intervening permission cards and steered user echoes", () => {
  const withCard: Trace = [
    USER_1,
    PROMPT_1,
    END_TURN_ASSISTANT,
    ASK,
    REPLY,
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  const withEcho: Trace = [
    USER_1,
    PROMPT_1,
    USER_2,
    PROMPT_2,
    END_TURN_ASSISTANT,
    echo("user-2"),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect(violationsOf(withCard, { isEnd: true }).map((violation) => violation.invariant)).toContain(
    INVARIANT,
  );
  expect(violationsOf(withEcho, { isEnd: true }).map((violation) => violation.invariant)).toContain(
    INVARIANT,
  );
});
