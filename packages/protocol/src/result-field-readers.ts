import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

export function objectOf(result: JsonValue): ParseResult<JsonObject> {
  if (!isJsonObjectValue(result)) {
    return malformed("reply result is not an object");
  }
  return ok(result);
}

export function requireString(result: JsonObject, key: string): ParseResult<string> {
  const value = result[key];
  if (typeof value !== "string") {
    return malformed(`reply has no ${key}`);
  }
  return ok(value);
}

export function requireNumber(result: JsonObject, key: string): ParseResult<number> {
  const value = result[key];
  if (typeof value !== "number") {
    return malformed(`reply has no ${key}`);
  }
  return ok(value);
}

export function booleanOrUndefined(result: JsonObject, key: string): boolean | undefined {
  const value = result[key];
  if (typeof value === "boolean") {
    return value;
  }
  return undefined;
}

export function stringOrUndefined(result: JsonObject, key: string): string | undefined {
  const value = result[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

export function numberOrUndefined(result: JsonObject, key: string): number | undefined {
  const value = result[key];
  if (typeof value === "number") {
    return value;
  }
  return undefined;
}

export function requireBoolean(result: JsonObject, key: string): ParseResult<boolean> {
  const value = result[key];
  if (typeof value !== "boolean") {
    return malformed(`reply has no ${key}`);
  }
  return ok(value);
}

/**
 * What a reader makes of a string that is not in the closed set it reads: a value a newer peer may have added, which
 * this build cannot name.
 */
export const UNKNOWN_MEMBER = "unknown";

/** A closed set's members, and the one more a reader hands back for a value outside it. */
export type OrUnknown<Member extends string> = Member | typeof UNKNOWN_MEMBER;

/**
 * A field that is one of a closed set, named by `options.members`. A string outside it reads as `"unknown"`,
 * never as a failure, so a newer peer may add a member without breaking this build, and the caller meets the
 * unknown in its type. A field that is missing or not a string is a reply this build cannot read.
 */
export function requireMember<Member extends string>(
  result: JsonObject,
  key: string,
  options: { readonly members: readonly Member[] },
): ParseResult<OrUnknown<Member>> {
  if (typeof result[key] !== "string") {
    return malformed(`reply has no valid ${key}`);
  }
  return ok(memberOrUnknown(result, key, options));
}

/**
 * A field that is one of a closed set, read as the legacy readers read: a string outside the set, a value
 * that is not a string, or no field at all, as from a daemon built before the field, read as `"unknown"`.
 */
export function memberOrUnknown<Member extends string>(
  result: JsonObject,
  key: string,
  options: { readonly members: readonly Member[] },
): OrUnknown<Member> {
  const value = result[key];
  return options.members.find((candidate) => candidate === value) ?? UNKNOWN_MEMBER;
}

/*
 * The fleet readers hold every field the daemon always sends to that promise: left out, or of the wrong type, it is a
 * reply this build cannot read. A field the daemon sends as null when it has nothing for it must still be there. The
 * legacy readers keep their defaults.
 */

/** A field the daemon always sends, as null when it has nothing for it. */
export function requireNullable<Value extends JsonValue>(
  result: JsonObject,
  key: string,
  options: { isValue(value: JsonValue): value is Value },
): ParseResult<Value | undefined> {
  const value = result[key];
  if (value === null) {
    return ok(undefined);
  }
  if (value === undefined || !options.isValue(value)) {
    return malformed(`reply has no ${key}`);
  }
  return ok(value);
}

export function isString(value: JsonValue): value is string {
  return typeof value === "string";
}

export function isNumber(value: JsonValue): value is number {
  return typeof value === "number";
}

/** An array the daemon always sends, every element a string. */
export function requireStringArray(result: JsonObject, key: string): ParseResult<readonly string[]> {
  const value = result[key];
  if (!Array.isArray(value)) {
    return malformed(`reply has no ${key}`);
  }
  const strings: string[] = [];
  for (const element of value) {
    if (typeof element !== "string") {
      return malformed(`reply ${key} holds a non-string`);
    }
    strings.push(element);
  }
  return ok(strings);
}

/** Every element of an array the daemon always sends, each read by `options.read`. */
export function eachOf<Element>(
  result: JsonObject,
  key: string,
  options: { read(value: JsonValue): ParseResult<Element> },
): ParseResult<Element[]> {
  const value = result[key];
  if (!Array.isArray(value)) {
    return malformed(`reply has no ${key}`);
  }
  const elements: Element[] = [];
  for (const entry of value) {
    const element = options.read(entry);
    if (!element.ok) {
      return element;
    }
    elements.push(element.value);
  }
  return ok(elements);
}
