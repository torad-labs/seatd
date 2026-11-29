import { describe, expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";

describe("native messaging in reloadable profile data", () => {
  test("Claude's profile names the protocol its inbox speaks, for the pipe seats Desktop starts; Codex names none", () => {
    expect(builtInProfileOf("claude").messageChannel).toBe("claudePeer");
    expect(builtInProfileOf("codex").messageChannel).toBeUndefined();
  });

  test("a configured program can advertise the known peer protocol without a seatd release", () => {
    const parsed = parseConfiguredProfiles(
      JSON.stringify([
        {
          provider: "quill",
          executable: "quill",
          messageChannel: "claudePeer",
        },
      ]),
    );
    expect(parsed.ok && parsed.value[0]?.messageChannel).toBe("claudePeer");
    expect(parsed.ok && parsed.value[0]?.warnings).toEqual([]);
  });

  test("an explicit null selects terminal delivery instead", () => {
    const parsed = parseConfiguredProfiles('[{"provider":"claude","messageChannel":null}]');
    expect(parsed.ok && parsed.value[0]?.messageChannel).toBeUndefined();
  });

  test("an unknown channel refuses the reload instead of silently selecting typing", () => {
    const parsed = parseConfiguredProfiles('[{"provider":"claude","messageChannel":"future-protocol"}]');
    expect(parsed.ok).toBe(false);
  });
});
