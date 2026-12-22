import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { resultOf, type TraceEvent } from "./_acp-model-trace.ts";
import { result as resultFrame } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

test("seed 1122714166: withdrawing a card lets a refused steer finish the re-given opener's turn", async () => {
  const run = await runModel(
    [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
    ],
    { ...DEFAULT_FLAGS, effort: "low", agentVariant: "steer_done" },
  );
  const results = run.trace.flatMap((event) => {
    if (event.kind !== "frame") {
      return [];
    }
    const result = resultOf(event.line);
    if (result === undefined) {
      return [];
    }
    return [result.uuid];
  });
  expect(results).toEqual(["user-1", "user-2"]);
  expect(unexcused(run)).toEqual([]);
});

/** One `agy` cancels a message by itself, and cancels it again, given back, as a steer comes that a card then turns away. */
const GIVEN_BACK_TO_THE_SAME_AGY: readonly ModelOp[] = [
  { kind: "user", priority: "later" },
  { kind: "read", isCut: false },
  { kind: "user" },
  { kind: "finish", end: "cancelled" },
  { kind: "user" },
  { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
  { kind: "withdraw", pick: 0 },
  { kind: "finish", end: "failed" },
];

test("seed -21572919: a refused steer finishes the turn of an opener given back to the same agy", async () => {
  const run = await runModel(GIVEN_BACK_TO_THE_SAME_AGY, {
    ...DEFAULT_FLAGS,
    effort: "low",
    agentVariant: "steer_cancelled",
  });
  const results = run.trace.flatMap((event) => {
    if (event.kind !== "frame") {
      return [];
    }
    return resultOf(event.line)?.uuid ?? [];
  });
  expect(results).toEqual(["user-1", "user-2"]);
  expect(unexcused(run)).toEqual([]);
  // The turn's only result is the one it is excused by: told twice, or not at all, it is a fault.
  const last = run.trace.findLastIndex(
    (event) => event.kind === "frame" && resultOf(event.line) !== undefined,
  );
  const [told] = run.trace.slice(last);
  if (told === undefined) {
    throw new Error("the run wrote no result");
  }
  for (const trace of [run.trace.toSpliced(last, 0, told), run.trace.toSpliced(last, 1)]) {
    expect(unexcused({ trace, violations: violationsOf(trace, { isEnd: true }) })).not.toEqual([]);
  }
});

test("a late retry cannot take a result naming a re-given steer instead of its opener", () => {
  const trace: TraceEvent[] = [
    { kind: "user", uuid: "start" },
    { kind: "prompt", launch: 0, prompt: 1, message: "start" },
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    { kind: "user", uuid: "opener" },
    { kind: "prompt", launch: 0, prompt: 2, message: "opener" },
    { kind: "user", uuid: "steer" },
    { kind: "prompt", launch: 0, prompt: 3, message: "steer" },
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: "ended" },
    { kind: "prompt_end", prompt: 3, ending: "ended" },
    resultFrame("start", true),
    { kind: "prompt", launch: 1, prompt: 4, message: "opener" },
    { kind: "prompt", launch: 1, prompt: 5, message: "steer" },
    { kind: "user", uuid: "cancelled" },
    { kind: "prompt", launch: 1, prompt: 6, message: "cancelled" },
    { kind: "user", uuid: "late" },
    { kind: "prompt", launch: 1, prompt: 7, message: "late" },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    { kind: "prompt_end", prompt: 5, ending: "done" },
    { kind: "prompt_end", prompt: 7, ending: "refused", isAtDoor: true },
    { kind: "prompt_end", prompt: 6, ending: "cancelled" },
    { kind: "prompt", launch: 1, prompt: 8, message: "late" },
    { kind: "prompt_end", prompt: 8, ending: "done" },
    resultFrame("steer"),
  ];
  const wrong = expect.objectContaining({
    subject: "a result naming another message than the open turn's",
    about: "steer",
  });
  expect(violationsOf(trace, { isEnd: true })).toContainEqual(wrong);
  // A result for an agent's own work cannot split the open Desktop turn.
  const at = trace.findIndex(
    (event) => event.kind === "prompt" && event.message === "steer" && event.launch === 1,
  );
  expect(violationsOf(trace.toSpliced(at, 0, resultFrame(null)), { isEnd: true })).toContainEqual(wrong);
});

test("a retry from before an independent completed turn is not credited as a late steer", async () => {
  const flags = { ...DEFAULT_FLAGS, effort: undefined, agentVariant: "steer_cancelled" as const };
  const base: readonly ModelOp[] = [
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
  const finish: ModelOp = { kind: "finish", end: "end_turn" };
  const beforeExitIndex = 3;
  const inserted = await runModel(
    [...base.toSpliced(beforeExitIndex, 0, { kind: "user" }), finish, { kind: "user" }, finish],
    flags,
  );
  const last = inserted.trace.findLast(
    (event): event is Extract<TraceEvent, { readonly kind: "user" }> => event.kind === "user",
  )?.uuid;
  if (last === undefined) {
    throw new Error("the run sent no following message");
  }
  const next = inserted.trace.findIndex((event) => event.kind === "user" && event.uuid === last);
  const end =
    inserted.trace.findIndex((event) => event.kind === "frame" && resultOf(event.line)?.uuid === last) + 1;
  const prev = inserted.trace
    .slice(0, next)
    .findLast((event): event is Extract<TraceEvent, { readonly kind: "prompt" }> => event.kind === "prompt");
  if (prev === undefined || end <= next) {
    throw new Error("the following turn was not complete");
  }
  const start = inserted.trace.indexOf(prev);
  const renumber = (event: TraceEvent): TraceEvent => {
    if (
      (event.kind === "prompt" || event.kind === "prompt_end" || event.kind === "read") &&
      event.prompt >= prev.prompt
    ) {
      return { ...event, prompt: 2 * prev.prompt + 1 - event.prompt };
    }
    return event;
  };
  const moved = [
    ...inserted.trace.slice(0, start),
    ...inserted.trace.slice(next, end),
    ...inserted.trace.slice(start, next),
    ...inserted.trace.slice(end),
  ].map(renumber);
  const violations = violationsOf(moved, { isEnd: true });
  const names = unexcused({ trace: moved, violations });
  expect(names.some((name) => name.includes("user-2"))).toBe(true);
  expect(names.some((name) => name.includes("a turn that never ended"))).toBe(true);
});
