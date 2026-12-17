import { expect, test } from "bun:test";
import { launchRuleChange, launchRuleRefusalOf, START_SESSION } from "./acp-launch-rules.policy.ts";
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

test("a permissions write the session takes has no refusal to name, and one it refuses is the same verdict", () => {
  expect(launchRuleChange({ permissions: { ask: [START_SESSION], deny: [] } })).toEqual({
    shouldAsk: true,
    isDenied: false,
  });
  expect(launchRuleChange({ permissions: { allow: [] } })).toBeUndefined();
  expect(launchRuleRefusalOf({ permissions: { allow: [] } })).toContain("Permission kinds refused: allow.");
});

test("each way a permissions write is not an object has its own sentence", () => {
  const ofSettings = launchRuleRefusalOf("x");
  expect(ofSettings).toContain("The write's settings were not an object.");
  expect(ofSettings).not.toContain("permissions was not an object");
  const ofPermissions = launchRuleRefusalOf({ permissions: "x" });
  expect(ofPermissions).toContain("permissions was not an object.");
  expect(ofPermissions).not.toContain("settings were not an object");
});
