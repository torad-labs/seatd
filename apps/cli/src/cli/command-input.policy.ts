import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/** JSON-stdin commands preserve values, and never quote possibly private input in a parsing error. */
export function commandInput(source: string): Result<JsonObject, string> {
  let value: JsonValue;
  try {
    value = JSON.parse(source);
  } catch {
    return err("standard input must contain a JSON object");
  }
  if (!isJsonObjectValue(value)) {
    return err("standard input must contain a JSON object");
  }
  return ok(value);
}
