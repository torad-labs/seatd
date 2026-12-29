import type { JsonObject } from "./json-value.types.ts";
import type { ParseResult } from "./protocol-result.ts";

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
