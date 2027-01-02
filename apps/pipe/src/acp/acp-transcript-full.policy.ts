import { arrayField, numberField, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * `agy` cuts a long step short in `transcript.jsonl` and keeps the whole of it in `transcript_full.jsonl` beside it,
 * under the same step number. A reply needs its missing middle before it can be matched to the driver's chunks,
 * just as a read needs its whole text to match a message.
 */

/** The whole content of the step of `kind` at `stepIndex`, read from the end of `transcript_full.jsonl`. */
function fullStepContentOf(
  jsonlTail: string,
  step: {
    readonly kind: "CHECKPOINT" | "USER_INPUT" | "GENERIC" | "PLANNER_RESPONSE";
    readonly stepIndex: number;
  },
): string | undefined {
  const lines = jsonlTail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.includes(step.kind)) {
      const record = parseJsonRecordLine(line);
      const content = stringField(record, "content");
      const isTheStep =
        stringField(record, "type") === step.kind && numberField(record, "step_index") === step.stepIndex;
      // Full checkpoints can retain the short record's flag. Only a reply preview competes with a live stream.
      const isPreview =
        step.kind === "PLANNER_RESPONSE" && arrayField(record, "truncated_fields").includes("content");
      if (isTheStep && !isPreview && content !== undefined && content.trim().length > 0) {
        return content;
      }
    }
  }
  return undefined;
}

export { fullStepContentOf };
