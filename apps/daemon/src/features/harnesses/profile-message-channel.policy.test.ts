import { describe, expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";

describe("native messaging in reloadable profile data", () => {
  test("a mixed override can move native delivery from a built-in to a new provider without changing defaults", () => {
    const parsed = parseConfiguredProfiles(
      JSON.stringify([
        { provider: "claude", messageChannel: null },
        { provider: "quill", executable: "quill", messageChannel: "claudePeer" },
      ]),
    );
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    expect(
      parsed.value.map((profile) => [profile.provider, profile.messageChannel, profile.warnings]),
    ).toEqual([
      ["claude", undefined, []],
      ["quill", "claudePeer", []],
    ]);
    expect(builtInProfileOf("claude").messageChannel).toBe("claudePeer");
    expect(builtInProfileOf("codex").messageChannel).toBeUndefined();
  });

  test("an unknown channel refuses the reload instead of silently selecting typing", () => {
    const parsed = parseConfiguredProfiles('[{"provider":"claude","messageChannel":"future-protocol"}]');
    expect(parsed.ok).toBe(false);
  });
});
