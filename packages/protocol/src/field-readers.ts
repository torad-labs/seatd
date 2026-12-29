import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

const NO_ARGUMENTS: JsonObject = Object.freeze({});
/** The last C0 control character's code, U+001F. */
const LAST_C0_CONTROL_CODE = 0x1f;
/** DEL's code, U+007F. */
const DELETE_CODE = 0x7f;

/** A verb frame may omit `args` entirely; the readers below then find every field absent. */
export function argumentsOf(args: JsonObject | undefined): JsonObject {
  return args ?? NO_ARGUMENTS;
}

/**
 * `missing <key>` is the legacy's reason for every required string argument: seat, provider,
 * bytes, text and sig all follow it (`server/Dispatch.kt:133,622,723,983,1238`). An empty string
 * passes, as `as? String` accepts one.
 */
export function requireStringField(args: JsonObject, key: string): ParseResult<string> {
  const value = args[key];
  if (typeof value !== "string") {
    return malformed(`missing ${key}`);
  }
  return ok(value);
}

/**
 * A value of the wrong type reads as absent, never as an error, because the legacy reads these
 * with `as? String` (`server/Dispatch.kt:624,726,1001`). A numeric `enc` therefore selects the
 * default UTF-8 path rather than failing.
 */
export function optionalStringField(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

/**
 * A fleet verb's optional string (docs/cli-reference.md §3.4). Absent is not given, and so is `null`, as the
 * frame guard reads a key set to null. Any other value that is not a string is refused: a fleet field the
 * caller got wrong is never read as "keep what is stored". The legacy verbs keep `optionalStringField`.
 */
export function strictOptionalStringField(args: JsonObject, key: string): ParseResult<string | undefined> {
  const value = args[key];
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "string") {
    return malformed(`${key} must be a string`);
  }
  return ok(value);
}

/**
 * A fleet verb's optional boolean. An arbitrary value cannot become false, because that could turn a requested
 * guard into an unguarded state change.
 */
export function strictOptionalBooleanField(args: JsonObject, key: string): ParseResult<boolean | undefined> {
  const value = args[key];
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "boolean") {
    return malformed(`${key} must be a boolean`);
  }
  return ok(value);
}

/** Whether a text holds a C0 control character or DEL. */
export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= LAST_C0_CONTROL_CODE || code === DELETE_CODE) {
      return true;
    }
  }
  return false;
}

export function isJsonObjectValue(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Narrows an object of strings, which is what the spawn environment and the policy lineage are.
 * A value that is not a string fails, so nothing reaches a process launch unstringified.
 */
export function stringRecordField(
  args: JsonObject,
  key: string,
): ParseResult<Readonly<Record<string, string>>> {
  const value = args[key];
  if (!isJsonObjectValue(value)) {
    return ok({});
  }
  const narrowed: Record<string, string> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (typeof entryValue !== "string") {
      return malformed(`${key}.${entryKey} must be a string`);
    }
    narrowed[entryKey] = entryValue;
  }
  return ok(narrowed);
}

/**
 * Narrows an array of strings. A value that is not an array reads as empty, as the legacy's
 * `Array.isArray` check does (`server/Dispatch.kt:656-660`); a non-string element fails.
 */
export function stringArrayField(args: JsonObject, key: string): ParseResult<readonly string[]> {
  const value = args[key];
  if (!Array.isArray(value)) {
    return ok([]);
  }
  const narrowed: string[] = [];
  for (const element of value) {
    if (typeof element !== "string") {
      return malformed(`${key} must contain only strings`);
    }
    narrowed.push(element);
  }
  return ok(narrowed);
}

/**
 * A fleet verb's optional array of strings, which keeps absent apart from empty. Absent or `null` is not
 * given; a value that is not an array, or holds a non-string, is refused, where `stringArrayField` reads a
 * non-array as empty for the legacy's `spawn`.
 */
export function strictOptionalStringArrayField(
  args: JsonObject,
  key: string,
): ParseResult<readonly string[] | undefined> {
  const value = args[key];
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!Array.isArray(value)) {
    return malformed(`${key} must be an array of strings`);
  }
  return stringArrayField(args, key);
}
