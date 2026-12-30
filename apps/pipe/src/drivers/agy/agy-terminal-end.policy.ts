import { arrayField, isJsonRecord, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

// This address belongs to one dispatched root. No hook, output, or decision
// survives that address. AGY 1.6.5 does not always supply stepIdx on Stop.
interface EndAddress {
  step?: number;
  invocation?: number | undefined;
  naturalAfter?: number | undefined;
  stopIndex?: number | undefined;
}
function correlateHook(address: EndAddress | undefined, owner: string | undefined, run: AgyHookRun): void {
  if (!(address && owner !== undefined && owner !== "") || run.root !== owner || run.conversation !== owner) {
    return;
  }
  if (run.event === "PreInvocation") {
    address.invocation = address.step;
    address.naturalAfter = undefined;
    address.stopIndex = undefined;
  }
  if (run.event !== "Stop" || address.step === undefined || address.invocation !== address.step) {
    return;
  }
  if (run.step !== undefined && run.step <= address.step) {
    return;
  }
  if (run.isIdle && run.termination === "natural") {
    address.naturalAfter = address.step;
  } else {
    address.naturalAfter = undefined;
  }
  address.stopIndex = run.step;
}
function plannerEnd(
  rows: readonly JsonRecord[],
  address: EndAddress,
  isHooked: boolean,
  isIdle: boolean,
): { response: string; model: JsonRecord[string]; step: number; source: string } | undefined {
  const { step } = address;
  if (step === undefined) {
    return;
  }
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
  if (isHooked) {
    if (
      address.naturalAfter !== step ||
      (address.stopIndex !== undefined && address.stopIndex !== last.step_index)
    ) {
      return;
    }
  } else if (!isIdle) {
    return;
  }
  let selectedSource: "stop_and_planner" | "terminal_and_planner";
  if (isHooked) {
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

export { correlateHook, type EndAddress, plannerEnd };
