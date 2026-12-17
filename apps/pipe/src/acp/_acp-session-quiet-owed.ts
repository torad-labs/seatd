import type { Trace } from "./_acp-model-trace.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What still holds a turn open with nothing more to say, so its end is not owed after a quiet spell: a call ACP
 * announced that has no result yet, and a Stop `agy` has not answered.
 */

/**
 * Whether a call ACP announced has had no result: with no transcript read, the turn ACP opened stays open on it, as
 * `agy` may still be running the call (`armAcpIdleTimer`).
 */
function isAcpCallOpen(trace: Trace): boolean {
  let isOpen = false;
  for (const event of trace) {
    if (event.kind === "update" && event.update === "tool_call") {
      isOpen = true;
    } else if ((event.kind === "update" && event.update === "tool_call_update") || event.kind === "exited") {
      isOpen = false;
    }
  }
  return isOpen;
}

/**
 * Whether Desktop's last Stop came while `agy` held a prompt it has not answered yet: the turn ends at `agy`'s answer
 * to the cancel, which the real `agy` gives at once and the model's gives when it finishes the prompt.
 */
function isStopAwaited(trace: Trace): boolean {
  const stoppedAt = trace.findLastIndex(
    (event) => event.kind === "control" && stringField(event.request, "subtype") === "interrupt",
  );
  const answered = new Set<number>();
  for (const event of trace) {
    if (event.kind === "prompt_end") {
      answered.add(event.prompt);
    }
  }
  return trace
    .slice(0, Math.max(0, stoppedAt))
    .some((event) => event.kind === "prompt" && !answered.has(event.prompt));
}

export { isAcpCallOpen, isStopAwaited };
