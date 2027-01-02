import { arrayField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

/** Who an answer is for that AGY began by itself: nobody. */
const UNASKED = "";
/** What AGY answers: an input, or news of its own, as when a command it left running has ended. */
function opensAnswer(row: JsonRecord): boolean {
  return row.type === "USER_INPUT" || row.type === "SYSTEM_MESSAGE";
}

/**
 * Whether AGY is in the middle of an answer by the newest row of its record: it called a tool, or has the result. That
 * it made the chat shorter says nothing of it, which it also does before it starts an answer.
 */
function isMidAnswer(rows: readonly JsonRecord[]): boolean {
  const newest = rows.findLast((row) => row.type !== "CHECKPOINT");
  if (newest === undefined || opensAnswer(newest)) {
    return false;
  }
  return newest.type !== "PLANNER_RESPONSE" || arrayField(newest, "tool_calls").length > 0;
}

/** Whether AGY's Stop is the end of what it stops: the chat's own answer, also while work it left running goes on. */
function terminalHook(run: AgyHookRun): boolean {
  return (
    run.event === "Stop" &&
    (run.isIdle || run.root === run.conversation) &&
    run.termination !== undefined &&
    run.termination !== "continuing"
  );
}
// Up to the last end mark: the message may have one in it.
const USER_REQUEST = /^<USER_REQUEST>\n(?<message>[\s\S]*)\n<\/USER_REQUEST>(?:\n|$)/u;
/** What the person sent, without what AGY wrote around it. */
function explicitInput(row: JsonRecord): string | undefined {
  if (row.type !== "USER_INPUT" || row.source !== "USER_EXPLICIT" || row.status !== "DONE") {
    return;
  }
  return USER_REQUEST.exec(stringField(row, "content") ?? "")?.[1];
}
/** AGY made the chat's history shorter, as it was told to. Its Stop then names a reason of its own, and no answer. */
function isShortened(rows: readonly JsonRecord[], step: number, command: string): boolean {
  const input = rows.find((row) => row.step_index === step);
  return input !== undefined && explicitInput(input)?.split(" ")[0] === command;
}
/** What AGY said last in answer to the input at `step`: nothing while it still calls tools, or wrote no words. */
function plannerEnd(
  rows: readonly JsonRecord[],
  step: number,
): { response: string; model: JsonRecord[string]; step: number } | undefined {
  // Never walk backwards past a new user record, tool call or partial planner.
  const last = rows.findLast((row) => row.type === "USER_INPUT" || row.type === "PLANNER_RESPONSE");
  const response = stringField(last, "content")?.trim() ?? "";
  if (
    last?.type !== "PLANNER_RESPONSE" ||
    last.source !== "MODEL" ||
    last.status !== "DONE" ||
    typeof last.step_index !== "number" ||
    last.step_index <= step ||
    arrayField(last, "tool_calls").length > 0 ||
    response === ""
  ) {
    return undefined;
  }
  return { response, model: last.model, step: last.step_index };
}

/**
 * What a hook said when it refused the input at `step` and ended the turn: AGY records the words as an error of its own
 * hook runner's, which its notes on a failed try of its own are not.
 */
function hookRefusal(rows: readonly JsonRecord[], step: number): string | undefined {
  const refusal = rows.findLast(
    (row) =>
      row.type === "ERROR_MESSAGE" &&
      row.source === "SYSTEM_SDK" &&
      typeof row.step_index === "number" &&
      row.step_index > step,
  );
  return stringField(refusal, "error");
}

export {
  explicitInput,
  hookRefusal,
  isMidAnswer,
  isShortened,
  opensAnswer,
  plannerEnd,
  terminalHook,
  UNASKED,
};
