import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { wholeStepFromTail } from "./acp-transcript-full.policy.ts";

/*
 * `agy` cuts a long step short in `transcript.jsonl` and keeps the whole of it in `transcript_full.jsonl`. A read is
 * matched to a message by its whole text, so a cut one is looked up there, by its own step.
 */

const WHOLE = "<USER_REQUEST>\nA long brief, every word of it\n</USER_REQUEST>";
const SUMMARY = "Full checkpoint summary";
const ANSWER = "User responded to your questions:\nQ1: Ship?\nA1: Yes";
const READ_STEP = 12;
const UNWRITTEN_STEP = 99;
const PRE_TOKENS = 1000;

function lineOf(fields: Parameters<typeof wireObject>[0]): string {
  return JSON.stringify(wireObject(fields));
}

const full = [
  "ed line of an earlier step",
  lineOf([
    ["step_index", READ_STEP - 1],
    ["type", "USER_INPUT"],
    ["content", "<USER_REQUEST>\nan earlier message\n</USER_REQUEST>"],
  ]),
  lineOf([
    ["step_index", READ_STEP],
    ["type", "USER_INPUT"],
    ["content", WHOLE],
  ]),
  lineOf([
    ["step_index", READ_STEP + 1],
    ["type", "PLANNER_RESPONSE"],
    ["content", "mentions USER_INPUT"],
  ]),
  lineOf([
    ["step_index", READ_STEP],
    ["type", "CHECKPOINT"],
    ["content", "a summary at the same number, in another kind"],
  ]),
  lineOf([
    ["step_index", READ_STEP],
    ["type", "GENERIC"],
    ["content", ANSWER],
  ]),
  lineOf([
    ["step_index", READ_STEP + 1],
    ["type", "CHECKPOINT"],
    ["content", SUMMARY],
    ["truncated_fields", ["content"]],
  ]),
].join("\n");

test("a mixed tail restores only the matching step and kind without changing metadata", () => {
  const read = { kind: "user_input", stepIndex: READ_STEP, content: "cut short", isTruncated: true } as const;
  const result = {
    kind: "tool_result",
    stepIndex: READ_STEP,
    status: "DONE",
    content: "cut short",
    isTruncated: true,
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  } as const;
  const checkpoint = {
    kind: "checkpoint",
    stepIndex: READ_STEP + 1,
    summary: "cut short",
    isTruncated: true,
    preTokens: PRE_TOKENS,
    createdAtMs: undefined,
  } as const;
  const missing = { ...read, stepIndex: UNWRITTEN_STEP };
  const steps = [read, result, checkpoint, missing];
  const restored = [
    { ...read, content: WHOLE, isTruncated: false },
    { ...result, content: ANSWER, isTruncated: false },
    { ...checkpoint, summary: SUMMARY, isTruncated: false },
    { ...missing },
  ];
  expect(steps.map((step) => wholeStepFromTail(step, full))).toEqual(restored);
  const alone = lineOf([
    ["step_index", READ_STEP],
    ["type", "USER_INPUT"],
    ["content", WHOLE],
  ]);
  expect(wholeStepFromTail(read, alone)).toEqual({ ...read, content: WHOLE, isTruncated: false });
});
