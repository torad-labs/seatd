import { expect, test } from "bun:test";
import { DEFAULT_FLAGS, MODEL_WAIT_MS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { answeredIdOf, echoedOf, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { frame, refusal, result } from "./_acp-model-trace-lines.ts";
import { pickerRepliesOf } from "./_acp-session-config-ledger.ts";
import { GIVEN_BACK_EXCEPTIONS } from "./_acp-session-given-back-exceptions.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { isReadAfterOwnCancelThenFailed } from "./_acp-session-model-conditions.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { CLOSED_BEFORE_ANSWER } from "./acp-control.policy.ts";

const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const USER_2: TraceEvent = { kind: "user", uuid: "user-2" };
const PROMPT_1: TraceEvent = { kind: "prompt", launch: 0, prompt: 1, message: "user-1" };
const STEERED: TraceEvent = { kind: "prompt", launch: 0, prompt: 2, message: "user-2" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };

/** The invariants a hand-built trace breaks, for the session model's checker counterexamples. */
function brokenBy(trace: Trace): readonly string[] {
  return [...new Set(violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant))];
}

test("a refused opener whose agy exited with no later steer lost stays open for its error result", () => {
  const refusedAtExit: Trace = [
    USER_1,
    PROMPT_1,
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    USER_2,
    STEERED,
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: "cancelled" },
    result("user-1", true),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 3, ending: "refused" },
    result("user-2", true),
    SETTLED,
  ];
  expect(brokenBy(refusedAtExit)).toEqual([]);
});

test("work a turn shows while an earlier utterance streams is its own, so its resend after loss is flagged", () => {
  const attributed: Trace = [
    USER_1,
    PROMPT_1,
    frame({ type: "stream_event", event: { type: "message_start" } }),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    USER_2,
    STEERED,
    frame({
      type: "system",
      subtype: "informational",
      level: "notice",
      content: "[in_progress] Check tests",
    }),
    frame({ type: "assistant", message: { role: "assistant", content: [] } }),
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 2, ending: "ended" },
    { kind: "prompt", launch: 1, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  expect(brokenBy(attributed)).toEqual([
    "a message agy was lost holding is given again only if none of its turn's work reached Desktop",
  ]);
});
test("a retained read after a later turn gives C alone again does not clear the give-back owed for a superseded B", () => {
  const delayed: Trace = [
    USER_1,
    PROMPT_1,
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    USER_2,
    STEERED,
    { kind: "user", uuid: "user-3" },
    { kind: "prompt", launch: 0, prompt: 3, message: "user-3" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    { kind: "prompt_end", prompt: 3, ending: "cancelled" },
    result("user-1", true),
    { kind: "prompt", launch: 0, prompt: 4, message: "user-3" },
    { kind: "read", launch: 0, prompt: 2, isCut: false },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-3"),
    SETTLED,
  ];
  expect(brokenBy(delayed)).toEqual(["a message agy let go of unread is given to agy again"]);
  expect(unexcused({ violations: violationsOf(delayed, { isEnd: true }), trace: delayed })).toContain(
    "a message agy let go of unread is given to agy again: a message agy held only as the copy it kept, which it reads and does not act on (user-2)",
  );
});

const LATE_STEER_OPS: readonly ModelOp[] = [
  { kind: "user" },
  { kind: "read", isCut: false },
  { kind: "user" },
  { kind: "exit", isPromptFirst: false },
  { kind: "user" },
  { kind: "ask", method: "elicitation/create", isIdReused: false, isUnread: false },
  { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
  { kind: "mode", mode: "dontAsk" },
  { kind: "withdraw", pick: 0 },
  { kind: "finish", end: "failed" },
];

test("a duplicated result of the late-steer turn is not excused", async () => {
  const run = await runModel(LATE_STEER_OPS, {
    ...DEFAULT_FLAGS,
    effort: undefined,
    agentVariant: "steer_cancelled",
  });
  expect(unexcused(run)).toEqual([]);
  const lastResult: TraceEvent | undefined = run.trace.findLast(
    (event) => event.kind === "frame" && resultOf(event.line) !== undefined,
  );
  if (lastResult === undefined) {
    throw new Error("the run wrote no result");
  }
  const duplicateEvents: TraceEvent[] = [];
  for (const event of run.trace) {
    duplicateEvents.push(event);
    if (event === lastResult) {
      duplicateEvents.push(event);
    }
  }
  const found = { violations: violationsOf(duplicateEvents, { isEnd: true }), trace: duplicateEvents };
  expect(unexcused(found).length).toBeGreaterThan(0);
});

function resultBeforeOpsEnd(trace: Trace): boolean {
  const endAt = trace.findIndex((event) => event.kind === "ops_end");
  const resultAt = trace.findIndex((event) => event.kind === "frame" && resultOf(event.line)?.uuid === null);
  return resultAt >= 0 && resultAt < endAt;
}

test("time passing for the idle wait ends a turn agy began itself over ACP", async () => {
  const withAdvance = await runModel([
    { kind: "initialize" },
    { kind: "update", update: "agent_message_chunk" },
    { kind: "advance", milliseconds: MODEL_WAIT_MS },
  ]);
  expect(withAdvance.violations).toEqual([]);
  expect(resultBeforeOpsEnd(withAdvance.trace)).toBe(true);

  const withoutAdvance = await runModel([
    { kind: "initialize" },
    { kind: "update", update: "agent_message_chunk" },
  ]);
  expect(withoutAdvance.violations).toEqual([]);
  expect(resultBeforeOpsEnd(withoutAdvance.trace)).toBe(false);
});

test("a failed open closing after EOF does not excuse a change the next launch answered", async () => {
  for (const isOffered of [true, false]) {
    const found = await runModel(
      [
        { kind: "slow_open", isSlow: true },
        { kind: "initialize" },
        { kind: "set_model", isOffered, pick: 0 },
        { kind: "close_input" },
        { kind: "deliver" },
        { kind: "deliver" },
      ],
      { ...DEFAULT_FLAGS, model: UNOFFERED_MODEL, effort: undefined },
    );
    expect(unexcused(found)).toEqual([]);
    const last = pickerRepliesOf(found.trace).at(-1);
    if (last === undefined) {
      throw new Error("the run answered no picker change");
    }
    expect(last.hasClosedBeforeAnswer).toBe(false);
    const at = found.trace.findIndex(
      (event) => event.kind === "frame" && answeredIdOf(event.line) === last.id,
    );
    const changed = found.trace.toSpliced(at, 1, refusal(last.id, CLOSED_BEFORE_ANSWER));
    const violations = violationsOf(changed, { isEnd: true });
    expect(unexcused({ violations, trace: changed }).length).toBeGreaterThan(0);
  }
});

test("a separate late-steer turn appended after a lost steer does not excuse the lost message", () => {
  const delayed: Trace = [
    USER_1,
    PROMPT_1,
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    USER_2,
    STEERED,
    { kind: "user", uuid: "user-3" },
    { kind: "prompt", launch: 0, prompt: 3, message: "user-3" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    { kind: "prompt_end", prompt: 3, ending: "cancelled" },
    result("user-1", true),
    { kind: "prompt", launch: 0, prompt: 4, message: "user-3" },
    { kind: "read", launch: 0, prompt: 2, isCut: false },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-3"),
    { kind: "prompt", launch: 0, prompt: 5, message: "user-4" },
    { kind: "prompt_end", prompt: 5, ending: "cancelled" },
    { kind: "prompt", launch: 0, prompt: 6, message: "user-4" },
    { kind: "prompt_end", prompt: 6, ending: "done" },
    result("user-4"),
    SETTLED,
  ];
  const violations = violationsOf(delayed, { isEnd: true });
  expect(unexcused({ violations, trace: delayed })).toContain(
    "a message agy let go of unread is given to agy again: a message agy held only as the copy it kept, which it reads and does not act on (user-2)",
  );
});

test("a result for a joined message beside the opener's result is not excused", async () => {
  const exception = GIVEN_BACK_EXCEPTIONS.find(
    (candidate) => candidate.holdsFor.name === "isLateSteerJoinedUnread",
  );
  if (exception === undefined) {
    throw new Error("the joined late-steer exception is missing");
  }
  const found = await runModel(exception.minimal, exception.flags);
  expect(unexcused(found)).toEqual([]);
  const carrier = found.trace.find(
    (event): event is Extract<TraceEvent, { readonly kind: "prompt" }> =>
      event.kind === "prompt" && (event.joined?.length ?? 0) > 0,
  );
  const joined = carrier?.joined?.[0];
  if (joined === undefined) {
    throw new Error("the run gave no joined message");
  }
  const resultAt = found.trace.findLastIndex(
    (event) => event.kind === "frame" && resultOf(event.line) !== undefined,
  );
  for (const isError of [false, true]) {
    const extra = found.trace.toSpliced(resultAt + 1, 0, result(joined, isError));
    const violations = violationsOf(extra, { isEnd: true });
    expect(unexcused({ violations, trace: extra }).length).toBeGreaterThan(0);
  }
});

test("a turn after the late-refused-steer turn closes normally and a missing result names that turn", async () => {
  const joined = GIVEN_BACK_EXCEPTIONS.find(
    (candidate) => candidate.holdsFor.name === "isLateSteerJoinedUnread",
  );
  if (joined === undefined) {
    throw new Error("the joined late-steer exception is missing");
  }
  const finish: ModelOp = { kind: "finish", end: "end_turn" };
  for (const minimal of [LATE_STEER_OPS, joined.minimal]) {
    const run = await runModel([...minimal, finish, { kind: "user" }, finish], joined.flags);
    expect(unexcused(run)).toEqual([]);
    const last = run.trace.findLast(
      (event): event is Extract<TraceEvent, { readonly kind: "user" }> => event.kind === "user",
    )?.uuid;
    if (last === undefined) {
      throw new Error("the run sent no following message");
    }
    const withoutResult = run.trace.filter(
      (event) => event.kind !== "frame" || resultOf(event.line)?.uuid !== last,
    );
    const violations = violationsOf(withoutResult, { isEnd: true });
    expect(unexcused({ trace: withoutResult, violations }).some((name) => name.includes(`(${last})`))).toBe(
      true,
    );
  }
});

test("a message read after agy's own cancel is excused only when Desktop saw the read and the turn failed", async () => {
  const exception = GIVEN_BACK_EXCEPTIONS.find(
    (candidate) => candidate.holdsFor === isReadAfterOwnCancelThenFailed,
  );
  if (exception === undefined) {
    throw new Error("the own-cancel failed-turn exception is missing");
  }
  const found = await runModel(exception.minimal, exception.flags);
  expect(unexcused(found)).toEqual([]);
  const lost =
    "a message agy let go of unread is given to agy again: a message agy held only as the copy it kept, which it reads and does not act on (user-2)";
  const succeeded = found.trace.map((event) => {
    if (event.kind === "frame" && resultOf(event.line)?.uuid === "user-1") {
      return result("user-1");
    }
    return event;
  });
  const neverRead = found.trace.filter((event) => !(event.kind === "read" && event.prompt === 2));
  const neverShown = found.trace.filter(
    (event) => !(event.kind === "frame" && echoedOf(event.line) === "user-2"),
  );
  for (const trace of [succeeded, neverRead, neverShown]) {
    expect(unexcused({ violations: violationsOf(trace, { isEnd: true }), trace })).toContain(lost);
  }
});
