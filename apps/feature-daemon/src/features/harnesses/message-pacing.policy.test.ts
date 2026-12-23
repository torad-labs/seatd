import { expect, test } from "bun:test";
import { parseConfiguredProfiles } from "./configured-profile.policy.ts";
import type { HarnessProfile } from "./harness.types.ts";

function parsedOne(profile: unknown): HarnessProfile {
  const parsed = parseConfiguredProfiles(JSON.stringify([profile]));
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const [only] = parsed.value;
  if (only === undefined) {
    throw new Error("no profile parsed");
  }
  return only;
}

test("optional message pacing preserves fractional intervals and zero duplicate windows, ignoring future keys", () => {
  const tool = { provider: "quill", executable: "quill" };
  expect(parsedOne(tool).messagePacing).toBeUndefined();
  const pacing = { minIntervalMs: 0.5, duplicateWindowMs: 0, maxOutstanding: 3 };
  const profile = parsedOne({ ...tool, messagePacing: { ...pacing, future: true } });
  expect(profile.messagePacing).toEqual(pacing);
  expect(profile.warnings).toContain("messagePacing has an unknown key 'future'; ignored");
});

function refusal(field: string, value: string): string {
  // The overflow spelling must survive: JSON.stringify would turn Infinity into null.
  const pacing = { minIntervalMs: 1, duplicateWindowMs: 0, maxOutstanding: 1, [field]: "amount" };
  const json = JSON.stringify([{ provider: "quill", executable: "quill", messagePacing: pacing }]);
  const result = parseConfiguredProfiles(json.replace('"amount"', value));
  if (result.ok) {
    throw new Error(`messagePacing.${field} accepted ${value}`);
  }
  return result.error;
}

test("zero is legal only for a duplicate window, and neither timer accepts infinity", () => {
  const interval = "messagePacing.minIntervalMs must be a positive finite";
  expect(refusal("minIntervalMs", "-1")).toContain(interval);
  expect(refusal("minIntervalMs", "0")).toContain(interval);
  expect(refusal("minIntervalMs", "1e400")).toContain(interval);
  const window = "messagePacing.duplicateWindowMs must be a finite nonnegative";
  expect(refusal("duplicateWindowMs", "-1")).toContain(window);
  expect(refusal("duplicateWindowMs", "1e400")).toContain(window);
});

test("unlike a time interval, the outstanding count must be a positive safe integer", () => {
  const error = "messagePacing.maxOutstanding must be a positive safe integer";
  expect(refusal("maxOutstanding", "0")).toContain(error);
  expect(refusal("maxOutstanding", "1.5")).toContain(error);
  expect(refusal("maxOutstanding", "9007199254740992")).toContain(error);
});
