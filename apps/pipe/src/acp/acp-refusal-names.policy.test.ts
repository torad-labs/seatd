import { expect, test } from "bun:test";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { launchRulesOf, permissionScopeOf, permissionsRefusalOf } from "./acp-permission-scope.policy.ts";
import { namesListOf, settingsRefusalOf } from "./acp-refusal-names.policy.ts";

const CUT_AT = 40;
const TOO_LONG = 100;

test("names are sorted, stripped to a plain name and cut", () => {
  expect(namesListOf(["zeta", "alpha", "a b\u0000c", "***"])).toBe("(unnamed), abc, alpha, zeta");
  expect(namesListOf(["x".repeat(TOO_LONG)])).toBe(`${"x".repeat(CUT_AT)}...`);
});

test("a list is capped and says how many it left out", () => {
  const names = Array.from({ length: 11 }, (_, index) => `n${String(index).padStart(2, "0")}`);
  expect(namesListOf(names.toReversed())).toBe(
    "n00, n01, n02, n03, n04, n05, n06, n07 and 3 more not listed",
  );
});

test("the same write reads the same whatever order its keys came in", () => {
  expect(settingsRefusalOf({ b: 1, a: 2 })).toBe(settingsRefusalOf({ a: 2, b: 1 }));
});

test("a settings refusal carries no value", () => {
  const refusal = settingsRefusalOf({ model: "private-value", effortLevel: "private-effort" });
  expect(refusal).not.toContain("private");
});

test("a permissions write the session takes sets its launch rules, and one it refuses names the kind", () => {
  const scope = permissionScopeOf({ permissions: { ask: [START_SESSION], deny: [] } }, undefined);
  expect(scope && launchRulesOf(scope)).toEqual({ shouldAsk: true, isDenied: false });
  expect(permissionScopeOf({ permissions: { mode: [] } }, undefined)).toBeUndefined();
  expect(permissionsRefusalOf({ permissions: { mode: [] } }, undefined)).toContain(
    "Permission kinds refused: mode.",
  );
});

test("each way a permissions write is not an object has its own sentence", () => {
  const ofSettings = permissionsRefusalOf("x", undefined);
  expect(ofSettings).toContain("The write's settings were not an object.");
  expect(ofSettings).not.toContain("permissions was not an object");
  const ofPermissions = permissionsRefusalOf({ permissions: "x" }, undefined);
  expect(ofPermissions).toContain("permissions was not an object.");
  expect(ofPermissions).not.toContain("settings were not an object");
});
