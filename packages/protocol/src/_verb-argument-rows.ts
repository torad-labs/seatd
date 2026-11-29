import { expect, test } from "bun:test";
import type { VERB_TABLE } from "./verbs.ts";

/** What a verb's parser is handed: the frame's `args`, which may be absent. */
export type Args = Parameters<(typeof VERB_TABLE)["write"]["parseArguments"]>[0];

/** One frame's arguments and what the verb's parser makes of them. */
export interface Row {
  readonly name: string;
  readonly args: Args;
  readonly expected: unknown;
}

/** Every argument failure is answered with MALFORMED, carrying the legacy's own reason. */
export function refusal(reason: string): unknown {
  return { ok: false, error: { code: "MALFORMED", reason } };
}

export function accepts(value: unknown): unknown {
  return { ok: true, value };
}

/** One test for each row: the parser's answer to the row's arguments is the row's expected answer. */
export function runRows(parse: (args: Args) => unknown, rows: readonly Row[]): void {
  test.each(rows)("$name", (row) => {
    expect(parse(row.args)).toEqual(row.expected);
  });
}
