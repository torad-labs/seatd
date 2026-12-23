import { describe, expect, test } from "bun:test";
import { absolute, type EnvEntry, load, refusalOf } from "./_daemon-config-rig.ts";

/*
 * What the daemon reads for the profiles file and for the resume after a graceful drain
 * (16-provider-profiles.md section 3; 15-fleet-commands.md section 2.5).
 */

const HOME: EnvEntry = ["HOME", "/h"];

describe("SEATD_RESUME_AFTER_DRAIN", () => {
  test("only SEATD_RESUME_AFTER_DRAIN opts into resuming seats after a graceful drain", () => {
    const defaults = load().resumeAfterDrain;
    expect(defaults).toBe("off");
    expect(load(HOME, ["TORAD_SEATD_RESUME_AFTER_DRAIN", "on"]).resumeAfterDrain).toBe(defaults);
    expect(load(HOME, ["SEATD_RESUME_AFTER_DRAIN", " on "]).resumeAfterDrain).toBe("on");
    expect(load(HOME, ["SEATD_RESUME_AFTER_DRAIN", "off"]).resumeAfterDrain).toBe("off");
    expect(load(HOME, ["SEATD_RESUME_AFTER_DRAIN", ""]).resumeAfterDrain).toBe(defaults);
  });

  test("any other value stops the daemon, naming the setting and what it got", () => {
    expect(refusalOf(HOME, ["SEATD_RESUME_AFTER_DRAIN", "yes"])).toBe(
      "SEATD_RESUME_AFTER_DRAIN must be on or off (got 'yes')",
    );
  });
});

describe("the harness profiles file", () => {
  test("a one-time profile override records its spelling without changing the root's profiles path", () => {
    const defaults = load(HOME);
    expect(defaults.harnessProfilesPath).toBe(absolute("/h/.local/state/seatd/harness-profiles.json"));
    expect(defaults.harnessProfilesVariable).toBeUndefined();

    const root = ["SEATD_ROOT", "/srv/seatd"] as const;
    const current = load(HOME, root, ["SEATD_HARNESS_PROFILES", "[]"]);
    const former = load(HOME, root, ["TORAD_SEATD_HARNESS_PROFILES", "[]"]);
    expect(current.harnessProfilesPath).toBe(absolute("/srv/seatd/harness-profiles.json"));
    expect(current.harnessProfilesVariable).toBe("SEATD_HARNESS_PROFILES");
    expect(former.harnessProfilesPath).toBe(current.harnessProfilesPath);
    expect(former.harnessProfilesVariable).toBe("TORAD_SEATD_HARNESS_PROFILES");
  });
});
