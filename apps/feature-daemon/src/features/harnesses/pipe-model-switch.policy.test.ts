import { describe, expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import type { HarnessProfile } from "./harness.types.ts";
import { profileWarnings } from "./profile-warnings.policy.ts";

/*
 * `pipeModelSwitch` (32-pipe-seats.md section 2.1): the prefix a translator serves, its absolute or `~/` path, and the
 * flag it takes the program it stands in for by, as a profile names them. A new provider's models need only this data.
 */

const SWITCH = {
  prefix: "claude-antigravity--",
  translator: "/home/user/.local/lib/splice/gemini/claude",
  standInFlag: "--stands-in-for",
};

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

describe("a pipe seat's model switch", () => {
  test("is read from the program's profile with its prefix, translator and flag", () => {
    const profile = parsedOne({ provider: "quill", executable: "quill", pipeModelSwitch: SWITCH });
    expect(profile.pipeModelSwitch).toEqual(SWITCH);
    const homeProfile = parsedOne({
      provider: "quill",
      executable: "quill",
      pipeModelSwitch: { ...SWITCH, translator: "~/.local/lib/splice/gemini/claude" },
    });
    expect(homeProfile.pipeModelSwitch?.translator).toBe("~/.local/lib/splice/gemini/claude");
  });

  test("is absent from a profile that names none, as every program without a translator", () => {
    const profile = parsedOne({ provider: "quill", executable: "quill" });
    expect(profile.pipeModelSwitch).toBeUndefined();
  });

  test("warns of a key it does not know, as it does for every profile section", () => {
    const warnings = profileWarnings({
      provider: "quill",
      executable: "quill",
      pipeModelSwitch: { ...SWITCH, translatorArg: "--stands-in-for" },
    });
    expect(warnings).toContain("pipeModelSwitch has an unknown key 'translatorArg'; ignored");
  });

  test("reads the shipped Claude profile's switch to seatd-pipe --acp and leaves GPT models on Claude Code by default", () => {
    const claude = builtInProfileOf("claude");
    const antigravitySwitch = {
      prefix: "claude-antigravity--",
      translator: "~/.local/bin/seatd-pipe",
      translatorArgs: ["--acp"],
      standInFlag: "--stands-in-for",
    };
    expect(claude.pipeModelSwitch).toEqual(antigravitySwitch);
    expect(claude.pipeModelSwitches).toEqual([antigravitySwitch]);
  });
});
