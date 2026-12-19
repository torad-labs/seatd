import { expect, test } from "bun:test";
import { DEFAULT_FLAGS, MODEL_WAIT_MS } from "./_acp-model-config.ts";
import { resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { answer, frame, result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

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

test("a mode agy reports from its opening handshake does not give a pending change Desktop asked for", () => {
  const plan: Trace = [
    { kind: "control", id: "d-1", request: { subtype: "set_permission_mode", mode: "plan" } },
    USER_1,
    { kind: "mode_set", launch: 0, mode: "default" },
    PROMPT_1,
    { kind: "mode_set", launch: 0, mode: "plan" },
    answer("d-1"),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect(brokenBy(plan)).toEqual([
    "a message sent after a change of model, effort or mode reaches agy only once agy was given that change",
  ]);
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
