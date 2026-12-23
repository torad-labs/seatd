import { expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ParseResult } from "./protocol-result.ts";

/** One reply and what the reader under test makes of it. */
export interface Row {
  readonly name: string;
  readonly result: JsonValue;
  readonly expected: unknown;
}

export function accepts(value: unknown): unknown {
  return { ok: true, value };
}

export function refusal(reason: string): unknown {
  return { ok: false, error: { code: "MALFORMED", reason } };
}

/** The same object with one key left out, which is how a reply that lacks a field looks. */
export function without(source: JsonObject, key: string): JsonObject {
  return Object.fromEntries(Object.entries(source).filter(([name]) => name !== key));
}

/** One test for each row: the reader's answer to the row's reply is the row's expected answer. */
export function runRows(read: (result: JsonValue) => unknown, rows: readonly Row[]): void {
  test.each(rows)("$name", (row) => {
    expect(read(row.result)).toEqual(row.expected);
  });
}

/** Report the intact reply if rejected, or any omission that did not fail with its own field name. */
export function requiredFieldViolations(
  read: (value: JsonObject) => ParseResult<unknown>,
  required: JsonObject,
  options: { readonly enumerated: readonly string[] } = { enumerated: [] },
): readonly unknown[] {
  const intact = read(required);
  if (!intact.ok) {
    return [{ intact }];
  }
  const violations: unknown[] = [];
  for (const key of Object.keys(required)) {
    let name = key;
    if (options.enumerated.includes(key)) {
      name = `valid ${key}`;
    }
    const result = read(without(required, key));
    const expected = `reply has no ${name}`;
    if (result.ok || result.error.code !== "MALFORMED" || result.error.reason !== expected) {
      violations.push({ omitted: key, expected, result });
    }
  }
  return violations;
}
