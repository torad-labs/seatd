import { strictOptionalBooleanField, strictOptionalStringField } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/**
 * Offered when `declare`, `start` and `spawn` read `work`, `declare` and `start` read `clearWork`, and `list` and
 * `status` answer the seat's `work`. A daemon without it ignores the fields, so a client sends them only once the
 * hello lists this. The verb table lists it with `declare`, at the hello's place 32.
 */
export const WORK_LABEL_CAPABILITY = "work-label";

/**
 * A launch's work label as sent, and whether a declaration's label is taken off. Whether the label is one is the
 * daemon's to judge. Each is undefined when it was not sent, which keeps the stored label.
 */
export interface WorkLabelFields {
  readonly work: string | undefined;
  readonly clearWork: boolean | undefined;
}

/** `work` as sent: absent or null is not given, and anything but a string is refused. */
export function parseWorkField(args: JsonObject): ParseResult<string | undefined> {
  return strictOptionalStringField(args, "work");
}

/** `work` and `clearWork` as a declaration's change reads them. Both at once ask for two things, and are refused. */
export function parseWorkLabelFields(args: JsonObject): ParseResult<WorkLabelFields> {
  const work = parseWorkField(args);
  if (!work.ok) {
    return work;
  }
  const clearWork = strictOptionalBooleanField(args, "clearWork");
  if (!clearWork.ok) {
    return clearWork;
  }
  if (work.value !== undefined && clearWork.value === true) {
    return malformed("work and clearWork are not sent together");
  }
  return ok({ work: work.value, clearWork: clearWork.value });
}
