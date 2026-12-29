import { isJsonObjectValue } from "./field-readers.ts";
import { count } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { word } from "./managed-launch-fields.ts";
import type { ActionReceipt } from "./pipe-actions.types.ts";

/** Whether a value from the wire or a journal is the receipt of an action a pipe took. */

const OUTCOMES = ["accepted", "entered", "applied", "refused", "uncertain"];
function barriers(value: JsonValue | undefined): boolean {
  return (
    value === undefined ||
    (isJsonObjectValue(value) &&
      typeof value.transport === "boolean" &&
      typeof value.settlement === "boolean" &&
      typeof value.handover === "boolean" &&
      (value.isTurnOpen === undefined || typeof value.isTurnOpen === "boolean"))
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
