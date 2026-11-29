import { expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "./json-value.types.ts";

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
