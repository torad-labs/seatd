import { expect, test } from "bun:test";
import { parseConfiguredProfiles } from "./configured-profile.policy.ts";

test("profile lifecycle data accepts literal event fields and warns about unknown configuration", () => {
  const parsed = parseConfiguredProfiles(
    JSON.stringify([
      {
        provider: "quill",
        executable: "quill",
        status: {
          transcript: {
            timestamp: "at",
            future: true,
            rules: [{ state: "idle", match: { event: "finished" }, future: true }],
          },
        },
        inputBox: { rule: "=", prompt: ">", suggestion: { source: ".+", flags: "u" } },
      },
    ]),
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const [profile] = parsed.value;
  expect(profile?.status?.transcript).toEqual({
    timestamp: "at",
    rules: [{ state: "idle", match: { event: "finished" } }],
  });
  expect(profile?.inputBox?.suggestion?.test("next")).toBe(true);
  expect(profile?.warnings).toEqual([
    "status.transcript has an unknown key 'future'; ignored",
    "status.transcript.rules[] has an unknown key 'future'; ignored",
  ]);
});

test("malformed lifecycle configuration is refused instead of accepting an unconditional idle rule", () => {
  for (const transcript of [
    { timestamp: 123, rules: [] },
    { timestamp: "at", rules: "idle" },
    { timestamp: "at", rules: [{ state: "dead", match: { type: "end" } }] },
    { timestamp: "at", rules: [{ state: "idle", match: {} }] },
    { timestamp: "at", rules: [{ state: "idle", match: { type: 1 } }] },
  ]) {
    expect(
      parseConfiguredProfiles(
        JSON.stringify([
          {
            provider: "quill",
            executable: "quill",
            status: { transcript },
          },
        ]),
      ).ok,
    ).toBe(false);
  }
});

test("a malformed status.record is refused under its own name, beside a valid status.transcript", () => {
  const transcript = { timestamp: "at", rules: [{ state: "idle", match: { type: "end" } }] };
  for (const [record, refusal] of [
    ["at", "status.record must be"],
    [{ ...transcript, timestamp: 1 }, "status.record.timestamp"],
    [{ ...transcript, rules: "idle" }, "status.record.rules must be a list"],
    [{ ...transcript, rules: [{ state: "dead", match: { type: "end" } }] }, "status.record.rules[].state"],
    [{ ...transcript, rules: [{ state: "idle", match: {} }] }, "status.record.rules[].match"],
  ] as const) {
    expect(
      parseConfiguredProfiles(
        JSON.stringify([{ provider: "quill", executable: "quill", status: { transcript, record } }]),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining(refusal) });
  }
});
