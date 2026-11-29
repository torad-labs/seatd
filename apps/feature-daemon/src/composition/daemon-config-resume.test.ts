import { describe, expect, test } from "bun:test";
import { absolute, type EnvEntry, load, refusalOf } from "./_daemon-config-rig.ts";

/*
 * What the daemon reads for the profiles file and for the resume after a graceful drain
 * (16-provider-profiles.md section 3; 15-fleet-commands.md section 2.5).
 */

const HOME: EnvEntry = ["HOME", "/h"];

describe("SEATD_RESUME_AFTER_DRAIN", () => {
  test("the seats a graceful drain stopped stay stopped unless the setting turns the resume on", () => {
    expect(load().resumeAfterDrain).toBe("off");
    expect(load(HOME, ["SEATD_RESUME_AFTER_DRAIN", " on "]).resumeAfterDrain).toBe("on");
    expect(load(HOME, ["SEATD_RESUME_AFTER_DRAIN", "off"]).resumeAfterDrain).toBe("off");
    expect(load(HOME, ["SEATD_RESUME_AFTER_DRAIN", ""]).resumeAfterDrain).toBe("off");
  });

  test("any other value stops the daemon, naming the setting and what it got", () => {
    expect(refusalOf(HOME, ["SEATD_RESUME_AFTER_DRAIN", "yes"])).toBe(
      "SEATD_RESUME_AFTER_DRAIN must be on or off (got 'yes')",
    );
  });

  test("it is new, so no old name sets it", () => {
    expect(load(HOME, ["TORAD_SEATD_RESUME_AFTER_DRAIN", "on"]).resumeAfterDrain).toBe("off");
  });
});

describe("the harness profiles file", () => {
  test("is harness-profiles.json in the root, wherever the root is", () => {
    expect(load(HOME).harnessProfilesPath).toBe(absolute("/h/.local/state/seatd/harness-profiles.json"));
    expect(load(HOME, ["SEATD_ROOT", "/srv/seatd"]).harnessProfilesPath).toBe(
      absolute("/srv/seatd/harness-profiles.json"),
    );
  });

  test("the config says which name SEATD_HARNESS_PROFILES was set under, so the start can say it is read once", () => {
    expect(load(HOME).harnessProfilesVariable).toBeUndefined();
    expect(load(HOME, ["SEATD_HARNESS_PROFILES", "[]"]).harnessProfilesVariable).toBe(
      "SEATD_HARNESS_PROFILES",
    );
    expect(load(HOME, ["TORAD_SEATD_HARNESS_PROFILES", "[]"]).harnessProfilesVariable).toBe(
      "TORAD_SEATD_HARNESS_PROFILES",
    );
  });
});
