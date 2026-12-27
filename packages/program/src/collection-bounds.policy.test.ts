import { expect, test } from "bun:test";
import { evalExpr } from "./expr-eval.policy.ts";
import { type Expr, MAX_ARRAY, validateExpr } from "./expr.policy.ts";

const list: Expr = { op: "event", path: ["items"] };
const append: Expr = { op: "append", list, value: { op: "lit", value: "last" } };
const items = Array.from({ length: MAX_ARRAY }, (_, index) => index);

test("a spread takes a snapshot, appends up to the bound and rejects the next item", () => {
  const initial = items.slice(1);
  expect(evalExpr(append, { event: { items: initial }, state: {} })).toEqual([...initial, "last"]);
  expect(initial).toEqual(items.slice(1));
  expect(() => evalExpr(append, { state: {}, event: { items } })).toThrow("bound");
  expect(() => evalExpr(append, { state: {}, event: { items: null } })).toThrow("array");
});

test("nested quantifiers share a finite operation budget and short-circuit deterministically", () => {
  const inner: Expr = {
    op: "every",
    list,
    binding: "y",
    predicate: { op: "gte", left: { op: "var", name: "y" }, right: { op: "lit", value: 0 } },
  };
  const outer: Expr = { op: "every", list, binding: "x", predicate: inner };
  validateExpr(outer);
  expect(() => evalExpr(outer, { state: {}, event: { items } })).toThrow("operation bound");
  expect(evalExpr(outer, { state: {}, event: { items: [-1, ...items.slice(1)] } })).toBe(false);
  expect(evalExpr(outer, { state: {}, event: { items: [] } })).toBe(true);
});
