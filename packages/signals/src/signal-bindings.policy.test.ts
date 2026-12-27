import { expect, test } from "bun:test";
import { subscriptionsFor } from "./signal-bindings.policy.ts";
import type { Rule } from "./signals.types.ts";

const rule: Rule = {
  issuer: "formatter",
  on: "checked",
  suite: "format@1",
  label: "quality@1",
  translate: { good: "pass" },
  values: { pass: 1 },
  credit: { via: "operation.decision", role: "author", policy: "isolated@1" },
};
const endpoint = { template: { id: "formatter" }, signals: [rule] };

test("the projection uses the admitted binding and service client, never another provider's issuer", () => {
  expect(subscriptionsFor("sample", {})).toEqual([]);
  expect(subscriptionsFor("sample", { endpoint })).toMatchObject([
    { subscriber: "binding-formatter", signals: [{ profile: rule }] },
  ]);
  const caps = [{ id: "local", endpoint }];
  expect(subscriptionsFor("sample", { caps })).toMatchObject([
    { subscriber: "binding-local", signals: [{ profile: { ...rule, issuer: "local" } }] },
  ]);
  expect(() => subscriptionsFor("sample", { endpoint, caps })).toThrow();
  const foreign = { ...endpoint, template: { id: "unrelated" } };
  expect(() => subscriptionsFor("sample", { endpoint: foreign })).toThrow();
});
