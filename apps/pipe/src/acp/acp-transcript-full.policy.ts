import type { WakeupTranscriptStep } from "./acp.types.ts";
import { numberField, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import { resultTextOf } from "./acp-result-text.policy.ts";

/*
 * `agy` cuts a long step short in `transcript.jsonl` and keeps the whole of it in `transcript_full.jsonl` beside it,
 * under the same step number. Two readers need the whole: a compaction's summary, and a read's text, which is matched
 * to a message only when all of it is there.
 */

/** The whole content of the step of `kind` at `stepIndex`, read from the end of `transcript_full.jsonl`. */
function fullStepContentOf(
  jsonlTail: string,
  step: { readonly kind: "CHECKPOINT" | "USER_INPUT" | "GENERIC"; readonly stepIndex: number },
): string | undefined {
  const lines = jsonlTail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.includes(step.kind)) {
      const record = parseJsonRecordLine(line);
      const content = stringField(record, "content");
      const isTheStep =
        stringField(record, "type") === step.kind && numberField(record, "step_index") === step.stepIndex;
      if (isTheStep && content !== undefined && content.trim().length > 0) {
        return content;
      }
    }
  }
  return undefined;
}

/** Replaces a cut transcript step's summary or content with its whole text from `transcript_full.jsonl` when present. */
function wholeStepFromTail(step: WakeupTranscriptStep, fullTail: string): WakeupTranscriptStep {
  if (step.stepIndex === undefined) {
    return step;
  }
  if (step.kind === "checkpoint") {
    const summary = fullStepContentOf(fullTail, { kind: "CHECKPOINT", stepIndex: step.stepIndex });
    if (summary !== undefined) {
      return { ...step, summary, isTruncated: false };
    }
  } else if (step.kind === "user_input") {
    const content = fullStepContentOf(fullTail, { kind: "USER_INPUT", stepIndex: step.stepIndex });
    if (content !== undefined) {
      return { ...step, content, isTruncated: false };
    }
  } else if (step.kind === "tool_result") {
    const content = fullStepContentOf(fullTail, { kind: "GENERIC", stepIndex: step.stepIndex });
    if (content !== undefined) {
      return { ...step, content: resultTextOf(content, step.status === "RUNNING"), isTruncated: false };
    }
  }
  return step;
}

export { fullStepContentOf, wholeStepFromTail };
