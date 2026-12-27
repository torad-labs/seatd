import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { type Expr, MAX_ARRAY, validateExpr } from "./expr.policy.ts";

const list: Expr = { op: "event", path: ["items"] };
const append: Expr = { op: "append", list, value: { op: "lit", value: "last" } };
const fullList = Array.from({ length: MAX_ARRAY }, (_, index) => index);

test("a spread takes a snapshot, appends up to the bound and rejects the next item", () => {
  const initial = fullList.slice(1);
  const snapshot = compile("expression", append, { event: { items: initial }, state: {} });
  expect(snapshot.value).toEqual([...initial, "last"]);
  expect(snapshot.event.items).toEqual(fullList.slice(1));
  expect(initial).toEqual(fullList.slice(1));
  expect(() => compile("expression", append, { state: {}, event: { items: fullList } })).toThrow("bound");
  expect(() => compile("expression", append, { state: {}, event: { items: null } })).toThrow("array");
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
  expect(() => compile("expression", outer, { state: {}, event: { items: fullList } })).toThrow(
    "operation bound",
  );
  const negative = [-1, ...fullList.slice(1)];
  expect(compile("expression", outer, { state: {}, event: { items: negative } }).value).toBe(false);
  expect(compile("expression", outer, { state: {}, event: { items: [] } }).value).toBe(true);
});
