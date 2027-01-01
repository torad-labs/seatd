import { arrayField, isJsonRecord, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

/** Who an answer is for that AGY began by itself: nobody. */
const UNASKED = "";
/** What AGY answers: an input, or news of its own, as when a command it left running has ended. */
function opensAnswer(row: JsonRecord): boolean {
  return row.type === "USER_INPUT" || row.type === "SYSTEM_MESSAGE";
}

// Only the actual owner Stop observation can pair with a hooked planner.
// It may precede the transcript. PreInvocation supplies no completion evidence.
// The chat's own Stop ends its answer, also while a command or an agent it left running goes on.
type Stop = Pick<AgyHookRun, "step" | "termination">;
function terminalHook(
  run: AgyHookRun,
): run is AgyHookRun & { readonly termination: "natural" | "failed" | "cancelled" | "custom_hook" } {
  return (
    run.event === "Stop" &&
    (run.isIdle || run.root === run.conversation) &&
    run.termination !== undefined &&
    run.termination !== "other" &&
    run.termination !== "absent"
  );
}
function stopEvidence(run: AgyHookRun, owner: string | undefined): Stop | undefined {
  if (run.root === owner && run.conversation === owner && terminalHook(run)) {
    return { step: run.step, termination: run.termination };
  }
  return undefined;
}
// A failed invocation can end without a planner row. Require its exact
// index or the step immediately after the input. A gap could hide a new input.
function addressesFailure(rows: readonly JsonRecord[], input: number, end: number | undefined): boolean {
  return end === undefined || end === input + 1 || rows.some((r) => r.step_index === end);
}

const USER_REQUEST = /^<USER_REQUEST>\n(?<message>[\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/u;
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
/** What a Stop ends the answer to: the newest AGY has read. AGY waits for its Stop hook before it reads another. */
function replyStep(rows: readonly JsonRecord[], stop: Stop | undefined): number | undefined {
  const step = rows.findLast(opensAnswer)?.step_index;
  if (typeof step === "number" && (stop?.step === undefined || step < stop.step)) {
    return step;
  }
}
function plannerEnd(
  rows: readonly JsonRecord[],
  step: number,
  stop: Stop | undefined,
  isTerminalIdle: boolean,
): { response: string; model: JsonRecord[string]; step: number; source: string } | undefined {
  // Never walk backwards past a new user record, tool call or partial planner.
  const last = rows.findLast((row) => row.type === "USER_INPUT" || row.type === "PLANNER_RESPONSE");
  if (
    last?.type !== "PLANNER_RESPONSE" ||
    last.source !== "MODEL" ||
    last.status !== "DONE" ||
    typeof last.step_index !== "number" ||
    last.step_index <= step ||
    arrayField(last, "tool_calls").length > 0 ||
    (last.tool_calls !== undefined &&
      last.tool_calls !== null &&
      !(Array.isArray(last.tool_calls) && last.tool_calls.every(isJsonRecord)))
  ) {
    return;
  }
  const response = stringField(last, "content")?.trim();
  if (!response) {
    return;
  }
  if (stop) {
    if (stop.termination !== "natural" || (stop.step !== undefined && stop.step !== last.step_index)) {
      return;
    }
  } else if (!isTerminalIdle) {
    return;
  }
  let selectedSource: "stop_and_planner" | "terminal_and_planner";
  if (stop) {
    selectedSource = "stop_and_planner";
  } else {
    selectedSource = "terminal_and_planner";
  }
  return {
    response,
    model: last.model,
    step: last.step_index,
    source: selectedSource,
  };
}

export {
  addressesFailure,
  explicitInput,
  isShortened,
  opensAnswer,
  plannerEnd,
  replyStep,
  type Stop,
  stopEvidence,
  terminalHook,
  UNASKED,
};
