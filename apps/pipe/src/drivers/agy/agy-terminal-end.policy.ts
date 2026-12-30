import { arrayField, isJsonRecord, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

// Only the actual owner Stop observation can pair with a hooked planner.
// It may precede the transcript. PreInvocation supplies no completion evidence.
type Stop = Pick<AgyHookRun, "step" | "termination">;
function stopEvidence(run: AgyHookRun, owner: string | undefined): Stop | undefined {
  if (
    run.event !== "Stop" ||
    !run.isIdle ||
    run.root !== owner ||
    run.conversation !== owner ||
    !run.termination ||
    run.termination === "other" ||
    run.termination === "absent"
  ) {
    return;
  }
  return { step: run.step, termination: run.termination };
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

export { plannerEnd, type Stop, stopEvidence };
