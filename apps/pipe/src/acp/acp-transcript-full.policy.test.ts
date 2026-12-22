import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { fullStepContentOf, wholeStepFromTail } from "./acp-transcript-full.policy.ts";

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

test("a cut read is read whole from the full transcript, by its own step and kind", () => {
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
  ].join("\n");

  expect(fullStepContentOf(full, { kind: "USER_INPUT", stepIndex: READ_STEP })).toBe(WHOLE);
  expect(fullStepContentOf(full, { kind: "USER_INPUT", stepIndex: UNWRITTEN_STEP })).toBeUndefined();
});

test("wholeStepFromTail resolves cut user_input and checkpoint steps and leaves missing ones cut", () => {
  const full = [
    lineOf([
      ["step_index", READ_STEP],
      ["type", "USER_INPUT"],
      ["content", WHOLE],
    ]),
    lineOf([
      ["step_index", READ_STEP + 1],
      ["type", "CHECKPOINT"],
      ["content", SUMMARY],
    ]),
  ].join("\n");

  expect(
    wholeStepFromTail(
      { kind: "user_input", stepIndex: READ_STEP, content: "cut short", isTruncated: true },
      full,
    ),
  ).toEqual({ kind: "user_input", stepIndex: READ_STEP, content: WHOLE, isTruncated: false });
  expect(
    wholeStepFromTail(
      {
        kind: "checkpoint",
        stepIndex: READ_STEP + 1,
        summary: "cut short",
        isTruncated: true,
        preTokens: PRE_TOKENS,
        createdAtMs: undefined,
      },
      full,
    ),
  ).toEqual({
    kind: "checkpoint",
    stepIndex: READ_STEP + 1,
    summary: SUMMARY,
    isTruncated: false,
    preTokens: PRE_TOKENS,
    createdAtMs: undefined,
  });
  expect(
    wholeStepFromTail(
      { kind: "user_input", stepIndex: UNWRITTEN_STEP, content: "cut short", isTruncated: true },
      full,
    ),
  ).toEqual({ kind: "user_input", stepIndex: UNWRITTEN_STEP, content: "cut short", isTruncated: true });
});

test("wholeStepFromTail resolves cut tool_result steps from GENERIC records", () => {
  const full = lineOf([
    ["step_index", READ_STEP],
    ["type", "GENERIC"],
    ["content", ANSWER],
  ]);

  expect(
    wholeStepFromTail(
      {
        kind: "tool_result",
        stepIndex: READ_STEP,
        status: "DONE",
        content: "cut short",
        isTruncated: true,
        backgroundTaskId: undefined,
        backgroundDescription: undefined,
      },
      full,
    ),
  ).toEqual({
    kind: "tool_result",
    stepIndex: READ_STEP,
    status: "DONE",
    content: ANSWER,
    isTruncated: false,
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  });
});
