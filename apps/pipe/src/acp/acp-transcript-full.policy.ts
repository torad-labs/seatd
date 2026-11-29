import { numberField, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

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

export { fullStepContentOf };
