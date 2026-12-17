import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, card, drawn, echo, frame, result, stop, withdrawal } from "./_acp-model-trace-lines.ts";
import { MORE_BROKEN } from "./_acp-session-broken.ts";
import { INVARIANTS, type Invariant } from "./_acp-session-invariants.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { EXCEPTIONS, isExcepted } from "./_acp-session-model-exceptions.ts";

/*
 * The session model's checker, tested on its own: for each invariant a hand-built trace that breaks it and nothing
 * else, so every invariant is shown able to fire without depending on the translator to misbehave, and a trace of a
 * clean session that breaks none; and the exceptions, shown to excuse nothing outside the state that produces them,
 * nor any request or message but the one they concern.
 */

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
  { kind: "prompt_end", prompt: 1, ending: "done" },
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
      { kind: "prompt_end", prompt: 1, ending: "done" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "a message a Stop reached before agy was given it never reaches agy",
    [
      USER_1,
      ...stop("d-2"),
      PROMPT_1,
      { kind: "prompt_end", prompt: 1, ending: "done" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "a message a Stop reached while agy was idle gets one result saying it was stopped",
    [USER_1, ...stop("d-2"), SETTLED],
  ],
  [
    "a Stop during a turn ends it: its message is not given to agy again, and its result says stopped if agy was lost",
    [
      USER_1,
      PROMPT_1,
      { kind: "prompt_end", prompt: 1, ending: "ended" },
      ...stop("d-2"),
      { kind: "prompt", launch: 1, prompt: 2, message: "user-1" },
      { kind: "prompt_end", prompt: 2, ending: "done" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "a steered message agy refused in a turn a Stop ended is answered once as stopped and never given to agy again",
    [
      USER_1,
      USER_2,
      PROMPT_1,
      PROMPT_2,
      { kind: "prompt_end", prompt: 2, ending: "refused" },
      ...stop("d-3"),
      { kind: "prompt_end", prompt: 1, ending: "done" },
      result("user-1"),
      { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
      { kind: "prompt_end", prompt: 3, ending: "done" },
      result("user-2"),
      SETTLED,
    ],
  ],
  [
    "a message reaches agy again only after agy refused or lost it, or was stopped before reading it",
    [
      USER_1,
      PROMPT_1,
      { kind: "prompt", launch: 0, prompt: 2, message: "user-1" },
      { kind: "prompt_end", prompt: 1, ending: "done" },
      { kind: "prompt_end", prompt: 2, ending: "done" },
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
      { kind: "prompt_end", prompt: 2, ending: "done" },
      result("user-2"),
      PROMPT_1,
      { kind: "prompt_end", prompt: 1, ending: "done" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "each Desktop turn ends with one result, naming the message that opened it",
    [USER_1, PROMPT_1, { kind: "prompt_end", prompt: 1, ending: "done" }, SETTLED],
  ],
  [
    "Desktop is told a message could not run only when agy could not start",
    [USER_1, result("user-1", true), SETTLED],
  ],
  [
    "a message agy refused or lost is given to it again, or its turn's result is an error",
    [USER_1, PROMPT_1, { kind: "prompt_end", prompt: 1, ending: "ended" }, result("user-1"), SETTLED],
  ],
  [
    "a turn agy stopped ends with an error result, as Claude Code's does",
    [USER_1, PROMPT_1, { kind: "prompt_end", prompt: 1, ending: "cancelled" }, result("user-1"), SETTLED],
  ],
  [
    "a turn agy finished ends with a success result",
    [USER_1, PROMPT_1, { kind: "prompt_end", prompt: 1, ending: "done" }, result("user-1", true), SETTLED],
  ],
  [
    "a turn's result comes only once agy has answered every prompt of the turn",
    [USER_1, PROMPT_1, result("user-1"), { kind: "prompt_end", prompt: 1, ending: "done" }, SETTLED],
  ],
  [
    "a message agy was lost holding is given again only if none of its turn's work reached Desktop",
    [
      USER_1,
      PROMPT_1,
      frame({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Done half." }] },
      }),
      { kind: "exited", launch: 0 },
      { kind: "prompt_end", prompt: 1, ending: "ended" },
      { kind: "prompt", launch: 1, prompt: 2, message: "user-1" },
      { kind: "prompt_end", prompt: 2, ending: "done" },
      result("user-1"),
      SETTLED,
    ],
  ],
  [
    "every text agy streams reaches Desktop once, in order",
    [{ kind: "said", launch: 0, text: "[said 1]" }, SETTLED],
  ],
  ...MORE_BROKEN,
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

const STEERED: TraceEvent = { kind: "prompt", launch: 0, prompt: 2, message: "user-2" };

test("a message given again after agy lost or refused it, or one Desktop was told failed, breaks nothing", () => {
  const resent: Trace = [
    USER_1,
    PROMPT_1,
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    { kind: "prompt", launch: 1, prompt: 2, message: "user-1" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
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
  const requeued: Trace = [
    USER_1,
    PROMPT_1,
    USER_2,
    STEERED,
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const unstarted: Trace = [USER_1, { kind: "start_failed" }, result("user-1", true), SETTLED];
  expect([resent, failed, requeued, unstarted].map(brokenBy)).toEqual([[], [], [], []]);
});

test("a refused message never given again is told apart as the turn's opening one or a steered one", () => {
  const refused = (prompt: number, other: number): Trace => [
    USER_1,
    PROMPT_1,
    USER_2,
    STEERED,
    { kind: "prompt_end", prompt, ending: "refused" },
    { kind: "prompt_end", prompt: other, ending: "done" },
    echo("user-2"),
    result("user-1"),
    SETTLED,
  ];
  const outcomes = [refused(1, 2), refused(2, 1)].map((trace) =>
    violationsOf(trace, { isEnd: true }).map(({ subject, about }) => ({ subject, about })),
  );
  expect(outcomes).toEqual([
    [{ subject: "the opening message agy refused, in a turn that ended as a success", about: "user-1" }],
    [{ subject: "a steered message agy refused, in a turn that ended as a success", about: "user-2" }],
  ]);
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

const DRAIN = { subtype: "seatd_drain_before_replace" };

test("no exception holds outside the state that produces it: an idle session's unanswered drain is not excused", () => {
  const idleDrain: Trace = [
    { kind: "control", id: "d-1", request: DRAIN },
    { kind: "input_closed" },
    SETTLED,
  ];
  const excusing = EXCEPTIONS.filter(
    (exception) => exception.holdsFor(idleDrain, "d-1") || exception.holdsFor(CLEAN, "user-1"),
  );
  expect(excusing.map((exception) => exception.subject)).toEqual([]);
  expect(brokenBy(idleDrain)).toEqual(["a Desktop control request is answered by the end"]);
});

test("an exception excuses only the request it concerns: a drain sent before agy's own turn began is not excused", () => {
  const twoDrains: Trace = [
    { kind: "control", id: "d-1", request: DRAIN },
    { kind: "update", launch: 0, update: "agent_message_chunk" },
    { kind: "control", id: "d-2", request: DRAIN },
    { kind: "input_closed" },
    result(null),
    SETTLED,
  ];
  const owed = violationsOf(twoDrains, { isEnd: true });
  expect(owed.map((violation) => [violation.about, isExcepted(violation, twoDrains)])).toEqual([
    ["d-1", false],
    ["d-2", true],
  ]);
});
