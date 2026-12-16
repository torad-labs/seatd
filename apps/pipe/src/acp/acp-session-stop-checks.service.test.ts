import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { result, stop, stoppedResult } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";

/*
 * The session model's checker on what a Stop owes the messages sent before it (`_acp-session-stop-checks.ts`), on
 * hand-built traces: each invariant's breaking trace is in `acp-session-model-checks.service.test.ts`; these show what
 * breaks none, and that a stopped answer is one result.
 */

const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const USER_2: TraceEvent = { kind: "user", uuid: "user-2" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };

function brokenBy(trace: Trace): readonly string[] {
  return [...new Set(violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant))];
}

test("a message a Stop reached while agy opened, answered once as stopped, and one sent after the Stop that runs", () => {
  expect(
    brokenBy([
      USER_1,
      ...stop("d-2"),
      USER_2,
      stoppedResult("user-1"),
      { kind: "prompt", launch: 0, prompt: 1, message: "user-2" },
      { kind: "prompt_end", prompt: 1, ending: "done" },
      result("user-2"),
      SETTLED,
    ]),
  ).toEqual([]);
});

test("a stopped message answered twice breaks the one-result rule", () => {
  expect(
    brokenBy([USER_1, ...stop("d-2"), stoppedResult("user-1"), stoppedResult("user-1"), SETTLED]),
  ).toEqual(["each Desktop turn ends with one result, naming the message that opened it"]);
});

test("with an agy open, answering a message a Stop reached is allowed and not owed: a turn agy began may be the Stop's", () => {
  const whileOpen: readonly TraceEvent[] = [{ kind: "opened", launch: 0 }, USER_1, ...stop("d-2")];
  const ran: Trace = [
    ...whileOpen,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect([[...whileOpen, stoppedResult("user-1"), SETTLED], ran].map(brokenBy)).toEqual([[], []]);
});
