import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { fullStepContentOf } from "./acp-transcript-full.policy.ts";

/*
 * `agy` cuts a long step short in `transcript.jsonl` and keeps the whole of it in `transcript_full.jsonl`. A read is
 * matched to a message by its whole text, so a cut one is looked up there, by its own step.
 */

const WHOLE = "<USER_REQUEST>\nA long brief, every word of it\n</USER_REQUEST>";
const READ_STEP = 12;
const UNWRITTEN_STEP = 99;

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
