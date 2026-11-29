import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";

/** The string a payload holds under `key`, or undefined when the payload is no object or the field no string. */
export function textFieldOf(payload: JsonValue, key: string): string | undefined {
  if (!isJsonObjectValue(payload)) {
    return undefined;
  }
  const value = payload[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}
