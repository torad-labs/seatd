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

test("a reply written once every call of the step before has a result, one of them gone to the background, keeps the law", () => {
  const tally = tallyOf([read, calls(2), backgrounded, result, reply]);
  expect(tally).toMatchObject({ replies: 1, calls: 2, backgrounded: 1, resultsInHoles: 0, breaches: [] });
});

test("a reply written while a call of the step before has no result breaks it", () => {
  const steps = [read, calls(2), result, reply];
  expect(tallyOf(steps).breaches).toEqual([{ stepIndex: steps.indexOf(reply), openCalls: 1, isReply: true }]);
});

test("a step with calls written while a call of the step before has no result breaks it too", () => {
  const early = calls(1);
  const steps = [read, calls(2), result, early, result, reply];
  expect(tallyOf(steps).breaches).toEqual([
    { stepIndex: steps.indexOf(early), openCalls: 1, isReply: false },
  ]);
});

test("a call still open when the person writes again is still open at agy's next step", () => {
  const steps = [read, calls(1), read, reply];
  expect(tallyOf(steps).breaches).toEqual([{ stepIndex: steps.indexOf(reply), openCalls: 1, isReply: true }]);
});

test("a step index agy's file skips while a call is open is taken for that call's result, and counted", () => {
  const tally = tallyOf([read, calls(2), result, hole, reply]);
  expect(tally).toMatchObject({ resultsInHoles: 1, breaches: [] });
});

test("an unreadable line among the results is such a hole", () => {
  const tally = tallyOf([read, calls(2), result, unreadable, reply]);
  expect(tally).toMatchObject({ resultsInHoles: 1, breaches: [] });
});

test("a step agy marked cancelled ends the calls open with it, as a Stop does", () => {
  const tally = tallyOf([read, calls(1), calls(1, "CANCELED"), read, reply]);
  expect(tally).toMatchObject({ cancellations: 1, breaches: [] });
});

test("an attempt agy threw away is no step: it neither breaks the law nor opens calls", () => {
  const tally = tallyOf([read, calls(1), calls(1, "ERROR"), result, reply]);
  expect(tally).toMatchObject({ calls: 1, replies: 1, breaches: [] });
});

/** A result `agy` writes later than the law allows, told apart from the others by where it stands. */
const late: Step = (index: number): string => result(index);

/** The reviewer's three: an allowance taken wrongly, then the call's real result after the reply it hid. */
const HIDDEN_BREACHES: readonly {
  readonly name: string;
  readonly allowance: Step;
  readonly isCancel: boolean;
}[] = [
  { name: "a skipped step index", allowance: hole, isCancel: false },
  { name: "an unreadable line", allowance: unreadable, isCancel: false },
  { name: "a cancelled step", allowance: calls(1, "CANCELED"), isCancel: true },
];

for (const { name, allowance, isCancel } of HIDDEN_BREACHES) {
  test(`${name} taken for a result is contradicted when the call's result comes after the reply: a breach`, () => {
    const steps = [read, calls(2), result, allowance, read, reply, late];
    if (isCancel) {
      steps.splice(steps.indexOf(result), 1);
    }
    const tally = tallyOf(steps);
    expect(tally).toMatchObject({ lateResults: 1, assumedContradicted: 1 });
    expect(tally.breaches).toEqual([
      { stepIndex: steps.indexOf(reply), openCalls: 1, isReply: true, resultIndex: steps.indexOf(late) },
    ]);
  });
}

test("a result that contradicts a skipped index before agy's next step is counted, and breaks nothing", () => {
  const tally = tallyOf([read, calls(2), result, hole, late, reply]);
  expect(tally).toMatchObject({ resultsInHoles: 1, lateResults: 1, assumedContradicted: 1, breaches: [] });
});
