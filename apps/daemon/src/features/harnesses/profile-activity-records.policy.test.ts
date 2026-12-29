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

test("malformed lifecycle configuration is refused by its own name, never read as an unconditional idle rule", () => {
  const usable = { timestamp: "at", rules: [{ state: "idle", match: { type: "end" } }] };
  for (const section of ["transcript", "record"]) {
    for (const [records, refused] of [
      ["at", " must be an object"],
      [{ ...usable, timestamp: 123 }, ".timestamp must be"],
      [{ ...usable, rules: "idle" }, ".rules must be a list"],
      [{ ...usable, rules: [{ state: "dead", match: { type: "end" } }] }, ".rules[].state must be"],
      [{ ...usable, rules: [{ state: "idle", match: {} }] }, ".rules[].match must name"],
      [{ ...usable, rules: [{ state: "idle", match: { type: 1 } }] }, ".rules[].match.type must be a string"],
    ] as const) {
      const status = { transcript: usable, record: usable, [section]: records };
      expect(
        parseConfiguredProfiles(JSON.stringify([{ provider: "quill", executable: "quill", status }])),
      ).toMatchObject({ ok: false, error: expect.stringContaining(`status.${section}${refused}`) });
    }
  }
});
