import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

/** A text field of a failure, or undefined when the failure carries none of that name. */
export function textFieldOf(failure: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const value = failure[name];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

/** A payload text read as the JSON object it must be, failing the test when it is anything else. */
export function objectOf(payload: string): JsonObject {
  const parsed: JsonValue = JSON.parse(payload);
  if (!isJsonObjectValue(parsed)) {
    throw new Error(`expected a JSON object, got: ${payload}`);
  }
  return parsed;
}
