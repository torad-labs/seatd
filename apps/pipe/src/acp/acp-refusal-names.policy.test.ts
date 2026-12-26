import { expect, test } from "bun:test";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { launchRulesOf, permissionScopeOf, permissionsReadOf } from "./acp-permission-scope.policy.ts";
import { appliedReplyOf, namesListOf, settingsRefusalOf } from "./acp-refusal-names.policy.ts";

const CUT_AT = 40;
const TOO_LONG = 100;

test("refusal names are sanitized and sorted before the per-name and list limits apply", () => {
  expect(namesListOf(["zeta", "alpha", "a b\u0000c", "***"])).toBe("(unnamed), abc, alpha, zeta");
  expect(namesListOf(["x".repeat(TOO_LONG)])).toBe(`${"x".repeat(CUT_AT)}...`);
  const names = Array.from({ length: 11 }, (_, index) => `n${String(index).padStart(2, "0")}`);
  expect(namesListOf(names.toReversed())).toBe(
    "n00, n01, n02, n03, n04, n05, n06, n07 and 3 more not listed",
  );
});

test("a settings refusal lists keys independently of their order and never includes values", () => {
  expect(settingsRefusalOf({ b: 1, a: 2 })).toBe(settingsRefusalOf({ a: 2, b: 1 }));
  const refusal = settingsRefusalOf({ model: "private-value", effortLevel: "private-effort" });
  expect(refusal).not.toContain("private");
});

test("a permissions write the session takes sets its launch rules, and one it refuses names the kind", () => {
  const scope = permissionScopeOf({ permissions: { ask: [START_SESSION], deny: [] } }, undefined);
  expect(scope && launchRulesOf(scope)).toEqual({ shouldAsk: true, isDenied: false });
  expect(permissionScopeOf({ permissions: { mode: [] } }, undefined)).toBeUndefined();
  expect(permissionsReadOf({ permissions: { mode: [] } }, undefined)).toEqual({
    kind: "refused",
    reason: "Permission kinds refused: mode.",
  });
  expect(permissionsReadOf({ permissions: "x" }, undefined)).toEqual({
    kind: "refused",
    reason: "permissions was not an object.",
  });
});

test("a write taken whole is answered with nothing more, and one taken in part names what was not applied", () => {
  expect(appliedReplyOf({ keys: [], permissionKinds: [] })).toEqual({});
  expect(
    appliedReplyOf({ keys: ["model"], permissionKinds: ["deny", "deny"], effortReason: "it has none" }),
  ).toEqual({
    message:
      "Keys not applied: model. Rules or folders not applied as written inside: deny. effortLevel not applied: it has none",
  });
});
