import { describe, expect, test } from "bun:test";
import { parsedOne } from "./_parsed-profile.ts";
import { profileWarnings } from "./profile-warnings.policy.ts";

/*
 * `pipeModelSwitch`: the prefix a translator serves, its absolute or `~/` path, and the
 * flag it takes the program it stands in for by, as a profile names them. A new provider's models need only this data.
 */

const SWITCH = {
  prefix: "claude-antigravity--",
  translator: "/home/user/.local/lib/splice/gemini/claude",
  standInFlag: "--stands-in-for",
};

describe("a pipe seat's model switch", () => {
  test("is read from the program's profile with its prefix, translator and flag", () => {
    const profile = parsedOne({ provider: "quill", executable: "quill", pipeModelSwitch: SWITCH });
    expect(profile.pipeModelSwitch).toEqual(SWITCH);
  });

  test("warns of a key it does not know, as it does for every profile section", () => {
    const warnings = profileWarnings({
      provider: "quill",
      executable: "quill",
      pipeModelSwitch: { ...SWITCH, translatorArg: "--stands-in-for" },
    });
    expect(warnings).toContain("pipeModelSwitch has an unknown key 'translatorArg'; ignored");
  });
});
