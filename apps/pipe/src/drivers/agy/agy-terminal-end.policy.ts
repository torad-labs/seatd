import { arrayField, isJsonRecord, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

// Only the actual owner Stop observation can pair with a hooked planner.
// It may precede the transcript. PreInvocation supplies no completion evidence.
type Stop = Pick<AgyHookRun, "step" | "termination"> & {
  readonly finalModelOutput?: string | undefined;
  readonly lastUserInput?: string | undefined;
};
function terminalHook(
  run: AgyHookRun,
): run is AgyHookRun & { readonly termination: "natural" | "failed" | "cancelled" | "custom_hook" } {
  return (
    run.event === "Stop" &&
    run.isIdle &&
    run.termination !== undefined &&
    run.termination !== "other" &&
    run.termination !== "absent"
  );
}
function stopEvidence(run: AgyHookRun, owner: string | undefined, native?: JsonRecord): Stop | undefined {
  if (run.root === owner && run.conversation === owner && terminalHook(run)) {
    return {
      step: run.step,
      termination: run.termination,
      finalModelOutput: stringField(native, "finalModelOutput"),
      lastUserInput: stringField(native, "lastUserInput"),
    };
  }
  return undefined;
}
// A Stop for a different native input cannot close an invocation or
// confirm its interrupt. An unindexed Stop needs the same input address.
function addressesStop(
  sent: number | undefined,
  end: number | undefined,
  input: number | undefined,
): boolean {
  if (sent === undefined) {
    return true;
  }
  if (end === undefined) {
    return input === sent;
  }
  return end >= sent && (input === undefined || input <= sent);
}
// A failed invocation can end without a planner row. Require its exact
// index or the step immediately after the input. A gap could hide a new input.
function addressesFailure(rows: readonly JsonRecord[], input: number, end: number | undefined): boolean {
  return end === undefined || end === input + 1 || rows.some((r) => r.step_index === end);
}

// A Stop without a step can also identify a reply by the owner's
// finalModelOutput or lastUserInput. Compare only within this observation.
function matchesLast(rows: readonly JsonRecord[], kind: string, text: string): boolean {
  const records = rows.filter((r) => r.type === kind);
  const matches = records.filter((r) => r.content === text);
  return matches.length === 1 && matches[0] === records.at(-1);
}
function identifiesInput(rows: readonly JsonRecord[], stop: Stop): boolean {
  const body = stop.lastUserInput;
  if (body !== undefined && body !== "") {
    return (
      matchesLast(rows, "USER_INPUT", body) ||
      matchesLast(rows, "USER_INPUT", `<USER_REQUEST>\n${body}\n</USER_REQUEST>`)
    );
  }
  return rows.filter((row) => row.type === "USER_INPUT").length === 1;
}
function replyStep(rows: readonly JsonRecord[], stop: Stop | undefined): number | undefined {
  if (stop && stop.step === undefined) {
    const output = stop.finalModelOutput;
    if (stop.termination === "natural" && output !== undefined && output !== "") {
      if (!matchesLast(rows, "PLANNER_RESPONSE", output)) {
        return;
      }
    } else if (!identifiesInput(rows, stop)) {
      return;
    }
  }
  const step = rows.findLast((r) => r.type === "USER_INPUT")?.step_index;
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

export { addressesFailure, addressesStop, plannerEnd, replyStep, type Stop, stopEvidence, terminalHook };
