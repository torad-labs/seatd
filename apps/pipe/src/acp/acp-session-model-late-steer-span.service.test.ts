import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { resultOf, type TraceEvent } from "./_acp-model-trace.ts";
import { result as resultFrame } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

test("seed 1122714166: withdrawing a card lets a steer finish the re-given opener's turn", async () => {
  const run = await runModel(
    [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit" },
      { kind: "user" },
      { kind: "ask", ask: "leave", isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
    ],
    { ...DEFAULT_FLAGS, effort: "low" },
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

/** One `agy` cancels a message by itself, then fails it, given back, with a steer over it. */
const GIVEN_BACK_TO_THE_SAME_AGY: readonly ModelOp[] = [
  { kind: "user", priority: "later" },
  { kind: "read", isCut: false },
  { kind: "user" },
  { kind: "finish", end: "cancelled" },
  { kind: "user" },
  { kind: "ask", ask: "leave", isUnread: true },
  { kind: "withdraw", pick: 0 },
  { kind: "finish", end: "failed" },
];

test("seed -21572919: a steer over an opener given back to the same agy opens the next turn when agy fails both", async () => {
  const run = await runModel(GIVEN_BACK_TO_THE_SAME_AGY, {
    ...DEFAULT_FLAGS,
    effort: "low",
  });
  const results = run.trace.flatMap((event) => {
    if (event.kind !== "frame") {
      return [];
    }
    return resultOf(event.line)?.uuid ?? [];
  });
  expect(results).toEqual(["user-1", "user-2", "user-3"]);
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

test("a result naming a re-given steer instead of its opener is reported", () => {
  const trace: TraceEvent[] = [
    { kind: "user", uuid: "start" },
    { kind: "prompt", launch: 0, prompt: 1, message: "start" },
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    { kind: "user", uuid: "opener" },
    { kind: "prompt", launch: 0, prompt: 2, message: "opener" },
    { kind: "user", uuid: "steer" },
    { kind: "prompt", launch: 0, prompt: 3, message: "steer" },
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    { kind: "prompt_end", prompt: 2, ending: "ended" },
    { kind: "prompt_end", prompt: 3, ending: "ended" },
    resultFrame("start", true),
    { kind: "prompt", launch: 1, prompt: 4, message: "opener" },
    { kind: "prompt", launch: 1, prompt: 5, message: "steer" },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    { kind: "prompt_end", prompt: 5, ending: "done" },
    resultFrame("steer"),
  ];
  const wrong = expect.objectContaining({
    subject: "a result naming another message than the open turn's",
    about: "steer",
  });
  expect(violationsOf(trace, { isEnd: true })).toContainEqual(wrong);
  // A result for an agent's own work cannot split the open Desktop turn.
  const at = trace.findIndex(
    (event) => event.kind === "prompt" && event.launch === 1 && event.message === "steer",
  );
  expect(violationsOf(trace.toSpliced(at, 0, resultFrame(null)), { isEnd: true })).toContainEqual(wrong);
});
