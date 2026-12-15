import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { INVARIANTS, type Invariant } from "./_acp-session-invariants.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { EXCEPTIONS } from "./_acp-session-model-exceptions.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The session model's checker, tested on its own: for each invariant a hand-built trace that breaks it and nothing
 * else, so every invariant is shown able to fire without depending on the translator to misbehave, and a trace of a
 * clean session that breaks none; and the exceptions, shown to excuse nothing outside the state that produces them.
 */

function frame(line: JsonRecord): TraceEvent {
  return { kind: "frame", line };
}

function answer(id: string, body: JsonRecord = {}): TraceEvent {
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", id],
    ["response", body],
  ]);
  return frame({ type: "control_response", response });
}

function result(uuid: string | null, isError = false): TraceEvent {
  return frame(
    wireObject([
      ["type", "result"],
      ["subtype", "success"],
      ["user_message_uuid", uuid],
      ["is_error", isError],
    ]),
  );
}

function drawn(text: string): TraceEvent {
  return frame({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  });
}

function card(id: string): TraceEvent {
  return frame(
    wireObject([
      ["type", "control_request"],
      ["request_id", id],
      ["request", { subtype: "can_use_tool" }],
    ]),
  );
}

function withdrawal(id: string, uuid: string): readonly TraceEvent[] {
  const request = wireObject([
    ["subtype", "cancel_async_message"],
    ["message_uuid", uuid],
  ]);
  const body = wireObject([
    ["cancelled", true],
    ["message_uuid", uuid],
  ]);
  return [{ kind: "control", id, request }, answer(id, body)];
}

const INITIALIZE: TraceEvent = { kind: "control", id: "d-1", request: { subtype: "initialize" } };
const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const USER_2: TraceEvent = { kind: "user", uuid: "user-2" };
const PROMPT_1: TraceEvent = { kind: "prompt", launch: 0, prompt: 1, message: "user-1" };
const PROMPT_2: TraceEvent = { kind: "prompt", launch: 0, prompt: 2, message: "user-2" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const ASK: TraceEvent = { kind: "ask", launch: 0, id: 1001, method: "fs/read_text_file" };
const REPLY: TraceEvent = { kind: "reply", launch: 0, id: 1001 };

/** One message answered, a question asked and answered, a text streamed and drawn, then a clean close. */
const CLEAN: Trace = [
  INITIALIZE,
  answer("d-1"),
  USER_1,
  PROMPT_1,
  ASK,
  REPLY,
  { kind: "said", launch: 0, text: "[said 1]" },
  drawn("[said 1]"),
  { kind: "prompt_end", prompt: 1, ending: "result" },
  result("user-1"),
  { kind: "input_closed" },
  SETTLED,
];

const BROKEN: ReadonlyMap<Invariant, Trace> = new Map<Invariant, Trace>([
  ["a Desktop control request is answered at most once", [INITIALIZE, answer("d-1"), answer("d-1"), SETTLED]],
  ["a Desktop control request is answered by the end", [INITIALIZE, SETTLED]],
  ["no answer names a request Desktop never sent", [answer("d-9"), SETTLED]],
  ["an agent request is answered at most once", [ASK, REPLY, REPLY, SETTLED]],
  ["an agent request is answered by the end", [ASK, SETTLED]],
  ["every frame Desktop is sent is in the contract", [frame({ type: "future_frame" }), SETTLED]],
  ["every control request sent to Desktop has an id of its own", [card("c-1"), card("c-1"), SETTLED]],
  ["the session settles after its input closes, without rejecting", [{ kind: "input_closed" }]],
  ["nothing is written after the session settles", [SETTLED, frame({ type: "keep_alive" })]],
  [
    "every prompt agy is given carries a message Desktop sent",
    [{ kind: "prompt", launch: 0, prompt: 1, message: undefined }, SETTLED],
  ],
  ["every Desktop message reaches agy, unless Desktop withdrew it", [USER_1, SETTLED]],
  [
    "a withdrawn message never reaches agy",
    [
      USER_1,
      ...withdrawal("d-2", "user-1"),
      PROMPT_1,
      { kind: "prompt_end", prompt: 1, ending: "result" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "a message reaches agy again only after agy refused or lost it",
    [
      USER_1,
      PROMPT_1,
      { kind: "prompt", launch: 0, prompt: 2, message: "user-1" },
      { kind: "prompt_end", prompt: 1, ending: "result" },
      { kind: "prompt_end", prompt: 2, ending: "result" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "messages first reach agy in the order Desktop sent them",
    [
      USER_1,
      USER_2,
      PROMPT_2,
      { kind: "prompt_end", prompt: 2, ending: "result" },
      result("user-2"),
      PROMPT_1,
      { kind: "prompt_end", prompt: 1, ending: "result" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "each Desktop turn ends with one result, naming the message that opened it",
    [USER_1, PROMPT_1, { kind: "prompt_end", prompt: 1, ending: "result" }, SETTLED],
  ],
  [
    "a message agy lost is sent again, or its turn's result says it failed",
    [USER_1, PROMPT_1, { kind: "prompt_end", prompt: 1, ending: "ended" }, result("user-1"), SETTLED],
  ],
  [
    "every text agy streams reaches Desktop once, in order",
    [{ kind: "said", launch: 0, text: "[said 1]" }, SETTLED],
  ],
]);

function brokenBy(trace: Trace): readonly Invariant[] {
  return [...new Set(violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant))];
}

test("a clean session's trace breaks no invariant", () => {
  expect(brokenBy(CLEAN)).toEqual([]);
});

test("every invariant has a trace that breaks it alone", () => {
  expect([...BROKEN.keys()].toSorted()).toEqual([...INVARIANTS].toSorted());
  for (const [invariant, trace] of BROKEN) {
    expect({ invariant, broken: brokenBy(trace) }).toEqual({ invariant, broken: [invariant] });
  }
});

test("a message given again after agy lost it, and a turn that says it failed, break nothing", () => {
  const resent: Trace = [
    USER_1,
    PROMPT_1,
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    { kind: "prompt", launch: 1, prompt: 2, message: "user-1" },
    { kind: "prompt_end", prompt: 2, ending: "result" },
    result("user-1"),
    SETTLED,
  ];
  const failed: Trace = [
    USER_1,
    PROMPT_1,
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    result("user-1", true),
    SETTLED,
  ];
  expect([brokenBy(resent), brokenBy(failed)]).toEqual([[], []]);
});

test("texts drawn out of order, or twice, break the text invariant", () => {
  const said: Trace = [
    { kind: "said", launch: 0, text: "[said 1]" },
    { kind: "said", launch: 0, text: "[said 2]" },
  ];
  const subjects = [
    [...said, drawn("[said 2]"), drawn("[said 1]"), SETTLED],
    [...said, drawn("[said 1]"), drawn("[said 1]"), drawn("[said 2]"), SETTLED],
  ].map((trace) => violationsOf(trace, { isEnd: true }).map((violation) => violation.subject));
  expect(subjects).toEqual([["texts drawn out of order"], ["a text drawn twice"]]);
});

test("no exception holds outside the state that produces it: an idle session's unanswered drain is not excused", () => {
  const idleDrain: Trace = [
    { kind: "control", id: "d-1", request: { subtype: "seatd_drain_before_replace" } },
    { kind: "input_closed" },
    SETTLED,
  ];
  const excusing = EXCEPTIONS.filter((exception) => exception.holdsIn(idleDrain) || exception.holdsIn(CLEAN));
  expect(excusing.map((exception) => exception.subject)).toEqual([]);
  expect(brokenBy(idleDrain)).toEqual(["a Desktop control request is answered by the end"]);
});
