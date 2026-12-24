import { expect, test } from "bun:test";
import { outstandingAfter } from "./_acp-model-questions.ts";
import { cardIdOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { runModel } from "./_acp-session-model-exceptions.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What `agy` still waits on (`_acp-model-questions.ts`): the transition table of the asks outstanding, one row per way
 * an ask can end or not; the join check, which an open ask holds; and the order the translator reads `agy`'s asks in.
 */

function ask(id: string, launch = 0): TraceEvent {
  return { kind: "ask", launch, id, ask: "leave" };
}

function reply(id: string): TraceEvent {
  return { kind: "reply", launch: 0, id, decision: "allow" };
}

const ROWS: readonly (readonly [name: string, trace: Trace, outstanding: readonly string[]])[] = [
  ["an answer ends the ask it names, not the one before it", [ask("a"), ask("b"), reply("b")], ["a"]],
  [
    "an ask agy waits on no more is over",
    [ask("a"), ask("b"), { kind: "withdrawn", launch: 0, id: "a" }],
    ["b"],
  ],
  ["an answer under another id ends nothing", [ask("a"), reply("c")], ["a"]],
  ["an answer on another launch ends nothing", [ask("a", 1), reply("a")], ["a"]],
];

test("an answer or a withdrawal ends just the ask it names, on its own launch", () => {
  for (const [name, trace, outstanding] of ROWS) {
    expect(
      outstandingAfter(trace).map(({ id }) => id),
      name,
    ).toEqual([...outstanding]);
  }
});

/** A message typed in a running turn, `asked` first, and given only after the turn's result. */
function givenLate(asked: readonly TraceEvent[], answered: readonly TraceEvent[]): Trace {
  return [
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    ...asked,
    { kind: "user", uuid: "user-2" },
    ...answered,
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    { kind: "settled", failure: undefined },
  ];
}

test("an open ask holds a message out of the turn; one answered before the message does not", () => {
  const broken = [givenLate([ask("a")], [reply("a")]), givenLate([ask("a"), reply("a")], [])].map((trace) =>
    violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant),
  );
  expect(broken).toEqual([
    [],
    ["a person's message that can join the running turn is given to agy before that turn ends"],
  ]);
});

test("an ask told after one not read yet reaches Desktop after it", async () => {
  const { trace, violations } = await runModel([
    { kind: "user" },
    { kind: "ask", ask: "leave", isUnread: true },
    { kind: "ask", ask: "leave" },
    { kind: "deliver" },
  ]);
  const asked = trace.flatMap((event) => {
    if (event.kind === "ask") {
      return [event.id];
    }
    return [];
  });
  const shown = trace.flatMap((event) => {
    if (event.kind !== "frame" || cardIdOf(event.line) === undefined) {
      return [];
    }
    return [stringField(recordField(event.line, "request"), "tool_use_id")];
  });
  expect(asked).toHaveLength(2);
  expect(shown).toEqual(asked);
  expect(violations).toEqual([]);
});
