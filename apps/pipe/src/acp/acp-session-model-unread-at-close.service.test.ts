import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";

/*
 * Something `agy` asked that the session first read after it closed `agy`'s connection is owed no answer, since none
 * can reach `agy`; that holds for that one ask alone, not for another left open beside it (the review of #423).
 */

const OWED = "an agent request is answered by the end";

function ask(id: string): TraceEvent {
  return { kind: "ask", launch: 0, id, ask: "leave" };
}

/** `agy` asks twice; the session reads the first, and the second only once it has closed `agy`. */
function owedAfter(replies: readonly TraceEvent[]): readonly (string | undefined)[] {
  const trace: Trace = [
    { kind: "control", id: "d-1", request: { subtype: "initialize" } },
    answer("d-1"),
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    ask("read"),
    ask("unread"),
    ...replies,
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    { kind: "input_closed" },
    { kind: "closed", launch: 0, unread: ["unread"] },
    { kind: "settled", failure: undefined },
  ];
  return violationsOf(trace, { isEnd: true })
    .filter((violation) => violation.invariant === OWED)
    .map((violation) => violation.about);
}

test("of two asks, the one read before the close is owed its answer: none is a violation", () => {
  const owed = owedAfter([]);
  expect(owed).toHaveLength(1);
  expect(owed[0]).toContain("read");
  expect(owed[0]).not.toContain("unread");
});

test("of two asks, the one read before the close answered and the other unread owes nothing", () => {
  expect(owedAfter([{ kind: "reply", launch: 0, id: "read", decision: "allow" }])).toEqual([]);
});
