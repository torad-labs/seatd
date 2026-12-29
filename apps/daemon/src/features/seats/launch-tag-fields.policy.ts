import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { HeldTag } from "./seat.types.ts";

/*
 * Readers for the fields of a seat's tag and of the launch it holds (`seat-tag.policy.ts`, `seat-launch-tag.policy.ts`):
 * each says what it found, or why the field is not what was written there, naming the field.
 */

export interface TagFields {
  readonly [field: string]: HeldTag;
}

export function isFields(value: HeldTag | undefined): value is TagFields {
  return isJsonRecord(value);
}

export function stringsOf(value: HeldTag | undefined, name: string): Result<readonly string[], string> {
  if (!Array.isArray(value)) {
    return err(`its ${name} are not a list`);
  }
  const strings: string[] = [];
  for (const argument of value) {
    if (typeof argument !== "string") {
      return err(`its ${name} are not all strings`);
    }
    strings.push(argument);
  }
  return ok(strings);
}

export function stringMapOf(
  value: HeldTag | undefined,
  name: string,
): Result<Readonly<Record<string, string>>, string> {
  if (!isFields(value)) {
    return err(`its ${name} is not a string map`);
  }
  const entries: [string, string][] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      return err(`its ${name} is not a string map`);
    }
    entries.push([key, entry]);
  }
  return ok(Object.fromEntries(entries));
}

export function optionalPath(fields: TagFields, name: string): Result<AbsolutePath | undefined, string> {
  const raw = fields[name];
  if (raw === undefined) {
    return ok(undefined);
  }
  if (typeof raw !== "string") {
    return err(`its launch ${name} is not a string`);
  }
  const path = parseAbsolutePath(raw);
  if (!path.ok) {
    return err(`its launch ${name} is not an absolute path`);
  }
  return ok(path.value);
}

/** The field `name` when the launch has it and it is of the kind `isKind` takes. */
export function optionalOf<T extends HeldTag>(
  fields: TagFields,
  field: { readonly name: string; isKind(value: HeldTag): value is T },
): Result<T | undefined, string> {
  const { name } = field;
  const raw = fields[name];
  if (raw === undefined) {
    return ok(undefined);
  }
  if (!field.isKind(raw)) {
    return err(`its launch ${name} has the wrong type`);
  }
  return ok(raw);
}

export function isString(value: HeldTag): value is string {
  return typeof value === "string";
}

export function isBoolean(value: HeldTag): value is boolean {
  return typeof value === "boolean";
}

export function isByteCount(value: HeldTag): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
