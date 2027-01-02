import { expect, test } from "bun:test";
import type { JsonValue } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { checkReplyLaw, createReplyLawTally, type ReplyLawTally } from "./agy-reply-law.policy.ts";

/*
 * The check of the law a turn on `agy` ends by: a transcript, in lines of the shape `agy` writes, is read as the
 * translator reads it, and every model step written while a call of an earlier step has no result is a breach. Each
 * case is a made-up conversation that keeps the law, or breaks it once. A conversation is a list of steps, each
 * written at its place in the list, which is its step index.
 */

/** A step as `agy` writes it at a given step index. */
type Step = (index: number) => string;

const BACKGROUNDED =
  "Tool is running as a background task with task id: conv/task-3\nTask Description: sleep 90\nTask logs are available at: task-3.log";

function line(index: number, fields: Readonly<Record<string, JsonValue>>): string {
  return JSON.stringify({
    ...wireObject([["step_index", index]]),
    source: "MODEL",
    status: "DONE",
    ...fields,
  });
}

const read: Step = (index: number): string =>
  line(index, {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    content: "<USER_REQUEST>\nGo\n</USER_REQUEST>",
  });
const result: Step = (index: number): string => line(index, { type: "GENERIC", content: "done" });
const backgrounded: Step = (index: number): string =>
  line(index, { type: "GENERIC", status: "RUNNING", content: BACKGROUNDED });
const reply: Step = (index: number): string => line(index, { type: "PLANNER_RESPONSE", content: "Done." });
/** A step index `agy`'s file skips. */
const hole: Step = (): string => "";
/** A line cut off where it was written, so it cannot be read. */
const unreadable: Step = (index: number): string => `{"step_index": ${index}, "type": "GENER`;

function calls(count: number, status = "DONE"): Step {
  const toolCalls = Array.from({ length: count }, (_, at) =>
    wireObject([
      ["name", "run_command"],
      ["args", wireObject([["CommandLine", `sleep ${at}`]])],
    ]),
  );
  return (index: number): string =>
    line(index, {
      type: "PLANNER_RESPONSE",
      status,
      thinking: "Running.",
      content: "",
      ...wireObject([["tool_calls", toolCalls]]),
    });
}

function tallyOf(steps: readonly Step[]): ReplyLawTally {
  const tally = createReplyLawTally();
  checkReplyLaw(steps.map((step, index) => step(index)).join("\n"), tally);
  return tally;
}

test("only a missing result at the next standing model step is a breach", () => {
  const early = calls(1);
  const totalCalls = 3;
  for (const [label, steps, count, background, breach] of [
    ["reply too soon", [read, calls(2), result, reply], 2, 0, reply],
    ["background result", [read, calls(2), backgrounded, result, reply], 2, 1, undefined],
    ["calls too soon", [read, calls(2), result, early, result, reply], totalCalls, 0, early],
    ["user input is not a result", [read, calls(1), read, reply], 1, 0, reply],
    ["discarded attempt", [read, calls(1), calls(1, "ERROR"), result, reply], 1, 0, undefined],
  ] as const) {
    const breaches: ReplyLawTally["breaches"] = [];
    if (breach !== undefined) {
      breaches.push({ stepIndex: steps.indexOf(breach), openCalls: 1, isReply: breach === reply });
    }
    expect(tallyOf(steps), label).toEqual({
      calls: count,
      replies: 1,
      modelSteps: 1 + Number(breach === early),
      backgrounded: background,
      cancellations: 0,
      resultsInHoles: 0,
      lateResults: 0,
      assumedContradicted: 0,
      breaches,
    });
  }
});

test("a hole or cancellation can stand for a result only until the real result arrives", () => {
  const cancelled = calls(1, "CANCELED");
  // All three allowances are harmless by themselves. A real result exposes a breach only after a reply.
  for (const [label, allowance] of [
    ["skipped index", hole],
    ["unreadable line", unreadable],
    ["cancelled step", cancelled],
  ] as const) {
    let timely = [read, calls(2), result, allowance, reply];
    let before = [read, calls(2), result, allowance];
    let later = [...before, read];
    let counts = { cancellations: 0, resultsInHoles: 1 };
    if (allowance === cancelled) {
      timely = [read, calls(1), allowance, read, reply];
      before = [read, calls(2), allowance, read];
      later = before;
      counts = { cancellations: 1, resultsInHoles: 0 };
    }
    const base = { ...counts, replies: 1, modelSteps: 1, backgrounded: 0 };
    expect(tallyOf(timely), label).toEqual({
      ...base,
      calls: 2 - counts.cancellations,
      lateResults: 0,
      assumedContradicted: 0,
      breaches: [],
    });
    const contradicted = { ...base, calls: 2, lateResults: 1, assumedContradicted: 1 };
    expect(tallyOf([...before, result, reply]), label).toEqual({ ...contradicted, breaches: [] });
    expect(tallyOf([...later, reply, result]), label).toEqual({
      ...contradicted,
      breaches: [{ stepIndex: later.length, openCalls: 1, isReply: true, resultIndex: later.length + 1 }],
    });
  }
});
