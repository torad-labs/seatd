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

test("message pacing is optional validated profile data", () => {
  expect(parsedOne({ provider: "quill", executable: "quill" }).messagePacing).toBeUndefined();
  expect(
    parsedOne({
      provider: "quill",
      executable: "quill",
      messagePacing: { minIntervalMs: 0.5, duplicateWindowMs: 0, maxOutstanding: 3 },
    }).messagePacing,
  ).toEqual({ minIntervalMs: 0.5, duplicateWindowMs: 0, maxOutstanding: 3 });
});

const INVALID_MESSAGE_PACING = [
  { name: "zero minimum interval", field: "minIntervalMs", value: "0", expected: "positive finite" },
  { name: "negative minimum interval", field: "minIntervalMs", value: "-1", expected: "positive finite" },
  { name: "infinite minimum interval", field: "minIntervalMs", value: "1e400", expected: "positive finite" },
  {
    name: "negative duplicate window",
    field: "duplicateWindowMs",
    value: "-1",
    expected: "finite nonnegative",
  },
  {
    name: "infinite duplicate window",
    field: "duplicateWindowMs",
    value: "1e400",
    expected: "finite nonnegative",
  },
  { name: "zero outstanding limit", field: "maxOutstanding", value: "0", expected: "positive safe integer" },
  {
    name: "fractional outstanding limit",
    field: "maxOutstanding",
    value: "1.5",
    expected: "positive safe integer",
  },
  {
    name: "unsafe outstanding limit",
    field: "maxOutstanding",
    value: "9007199254740992",
    expected: "positive safe integer",
  },
] as const;

for (const row of INVALID_MESSAGE_PACING) {
  test(`message pacing rejects ${row.name}`, () => {
    const json = `[{"provider":"quill","executable":"quill","messagePacing":{"minIntervalMs":1,"duplicateWindowMs":0,"maxOutstanding":1,"${row.field}":${row.value}}}]`;
    const result = parseConfiguredProfiles(json);
    if (result.ok) {
      throw new Error("invalid message pacing was accepted");
    }
    expect(result.error).toContain(`messagePacing.${row.field} must be a ${row.expected}`);
  });
}

test("unknown message pacing keys warn and are ignored", () => {
  const profile = parsedOne({
    provider: "quill",
    executable: "quill",
    messagePacing: { minIntervalMs: 1, duplicateWindowMs: 0, maxOutstanding: 1, future: true },
  });
  expect(profile.messagePacing).toEqual({ minIntervalMs: 1, duplicateWindowMs: 0, maxOutstanding: 1 });
  expect(profile.warnings).toContain("messagePacing has an unknown key 'future'; ignored");
});

test("Claude pacing defaults merge field by field, with its inbox protocol kept", () => {
  const profile = parsedOne({ provider: "claude", messagePacing: { duplicateWindowMs: 45_000 } });
  expect(profile.messagePacing).toEqual({
    minIntervalMs: 2000,
    duplicateWindowMs: 45_000,
    maxOutstanding: 1,
  });
  expect(profile.messageChannel).toBe("claudePeer");
});
