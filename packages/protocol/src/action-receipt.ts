import { isJsonObjectValue } from "./field-readers.ts";
import { count } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ActionReceipt } from "./pipe-actions.types.ts";

/** Whether a value from the wire or a journal is the receipt of an action a pipe took. */

const MAX_NAME = 512;
function word(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= MAX_NAME && !value.includes("\u0000")
  );
}
const OUTCOMES = ["accepted", "entered", "applied", "refused", "uncertain"];
function barriers(value: JsonValue | undefined): boolean {
  return (
    value === undefined ||
    (isJsonObjectValue(value) &&
      typeof value.transport === "boolean" &&
      typeof value.settlement === "boolean" &&
      typeof value.handover === "boolean")
  );
}
function cancellation(value: JsonValue | undefined): boolean {
  return (
    value === undefined ||
    (isJsonObjectValue(value) &&
      word(value.workId) &&
      count(value.abandoned) &&
      (value.disposition === "abandoned" || value.disposition === "retire"))
  );
}
function isActionReceipt(value: JsonValue | undefined): value is JsonObject & ActionReceipt {
  return (
    isJsonObjectValue(value) &&
    word(value.sender) &&
    word(value.id) &&
    count(value.generation) &&
    count(value.seq) &&
    word(value.outcome) &&
    OUTCOMES.includes(value.outcome) &&
    barriers(value.drain) &&
    cancellation(value.cancellation) &&
    (value.reason === undefined || word(value.reason)) &&
    (value.detail === undefined || typeof value.detail === "string")
  );
}

export { isActionReceipt };
