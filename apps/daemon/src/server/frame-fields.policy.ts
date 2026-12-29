import { isJsonRecord } from "#kernel/json-shape.ts";

/** The string a value holds under `key`, or undefined when the value is no object or the field no string. */
export function textFieldOf(value: unknown, key: string): string | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const field = value[key];
  if (typeof field === "string") {
    return field;
  }
  return undefined;
}
