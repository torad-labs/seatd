import { describe, expect, test } from "bun:test";
import { BUILT_IN_PROFILES, load } from "./_daemon-config-rig.ts";

const QUILL_PROFILE = JSON.stringify([
  { provider: "quill", executable: "quill", endpointEnv: "QUILL_BASE_URL" },
]);

/** The variables a seat's start strips, or sets itself, so a profile cannot read its endpoint from them. */
const UNDELIVERED_ENDPOINT_VARIABLES: readonly string[] = [
  "PATH",
  "TORAD_SEAT",
  "TORAD_SEAT_TOKEN",
  "TORAD_SEAT_MODEL",
  "SEATD_SEAT",
  "SEATD_SEAT_TOKEN",
  "SEATD_SEAT_MODEL",
  "SEATD_ROOT",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "TORAD_FLEET_DB",
];

describe("harness profiles", () => {
  test("with none configured, the built-in profiles give trust its allowlist and local harness", () => {
    const config = load();
    expect(config.harnesses.profiles.map((profile) => profile.provider)).toEqual([
      "claude",
      "codex",
      "openclaw",
    ]);
    expect(config.trustSettings.localHarnessBasename).toBe("openclaw");
  });

  test("TORAD_SEATD_HARNESS_PROFILES adds profiles, whose executables join trust's allowlist", () => {
    const config = load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", QUILL_PROFILE]);
    expect(config.harnesses.profileOf("quill")?.endpointEnvKey).toBe("QUILL_BASE_URL");
    expect(config.trustSettings.allowlist).toEqual(["claude", "codex", "quill"]);
  });

  test("a blank value adds none", () => {
    expect(load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", "  "]).harnesses.profiles).toHaveLength(
      BUILT_IN_PROFILES,
    );
  });
});

describe("harness profiles the daemon cannot use", () => {
  test("a value the daemon cannot use stops it, naming the variable and why", () => {
    const rows: readonly (readonly [string, string])[] = [
      ["[{", "TORAD_SEATD_HARNESS_PROFILES is not JSON"],
      ['{"provider":"quill"}', "TORAD_SEATD_HARNESS_PROFILES must be a JSON list of profiles"],
      ['[{"provider":"quill","executable":"quill","wakeText":true}]', "wakeText must be a non-empty string"],
    ];
    for (const [raw, refusal] of rows) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw])).toThrow(refusal);
    }
  });

  test("profiles may describe a shell executable", () => {
    for (const shell of ["bash", "sh", "zsh", "fish", "dash", "ksh"]) {
      const raw = JSON.stringify([{ provider: "shell-agent", executable: shell }]);
      const config = load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw]);
      expect(config.harnesses.profileOf("shell-agent")?.executable).toEqual({
        kind: "bareName",
        name: shell,
      });
    }
  });

  test("future fields warn and built-in profile fields can be replaced", () => {
    const raw = JSON.stringify([
      { provider: "quill", executable: "quill", shell: true },
      { provider: "codex", executable: "codex2" },
    ]);
    const { harnesses } = load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw]);
    expect(harnesses.profileOf("quill")?.warnings).toContain(
      "the profile has an unknown key 'shell'; ignored",
    );
    expect(harnesses.profileOf("codex")?.executable).toEqual({ kind: "bareName", name: "codex2" });
    expect(harnesses.profileOf("codex")?.sessions.resume).toBeDefined();
  });

  test("an endpoint may use an inherited tooling variable", () => {
    for (const endpointEnv of ["NODE_OPTIONS", "BASH_ENV"]) {
      const raw = JSON.stringify([{ provider: "quill", executable: "quill", endpointEnv }]);
      expect(
        load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw]).harnesses.profileOf("quill")
          ?.endpointEnvKey,
      ).toBe(endpointEnv);
    }
  });

  test("a profile whose endpoint variable a seat's start strips or sets itself stops the daemon", () => {
    for (const key of UNDELIVERED_ENDPOINT_VARIABLES) {
      const raw = JSON.stringify([{ provider: "quill", executable: "quill", endpointEnv: key }]);
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw])).toThrow(
        `TORAD_SEATD_HARNESS_PROFILES profile 1 (quill): endpointEnv '${key}' is a variable a seat's start strips or sets itself, so it would never carry the endpoint`,
      );
    }
  });

  test("a refusal names the profile's place in the list", () => {
    const raw = JSON.stringify([
      { provider: "quill", executable: "quill", endpointEnv: "QUILL_BASE_URL" },
      { provider: "ink", executable: "ink", endpointEnv: "PATH" },
    ]);
    expect(() => load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw])).toThrow(
      "TORAD_SEATD_HARNESS_PROFILES profile 2 (ink): endpointEnv 'PATH'",
    );
  });
});

test("endpoint validation uses the configured exact and prefix denylist", () => {
  for (const pattern of ["QUILL_BASE_URL", "QUILL_*"]) {
    expect(() =>
      load(
        ["HOME", "/h"],
        ["SEATD_HARNESS_PROFILES", QUILL_PROFILE],
        ["SEATD_ENV_DENYLIST", JSON.stringify([pattern])],
      ),
    ).toThrow("endpointEnv 'QUILL_BASE_URL'");
  }
  expect(
    load(
      ["HOME", "/h"],
      ["SEATD_HARNESS_PROFILES", QUILL_PROFILE],
      ["SEATD_ENV_DENYLIST", JSON.stringify(["OTHER_*"])],
    ).harnesses.profileOf("quill")?.endpointEnvKey,
  ).toBe("QUILL_BASE_URL");
});

describe("an environment denylist the daemon refuses", () => {
  test("a value that is no JSON list of strings stops the daemon naming the variable", () => {
    for (const raw of ["not json", "{}", '["LD_*", 1]']) {
      expect(() => load(["HOME", "/home/tester"], ["SEATD_ENV_DENYLIST", raw])).toThrow(
        "SEATD_ENV_DENYLIST must be a JSON array of variable names or prefix* patterns",
      );
    }
    expect(() => load(["HOME", "/home/tester"], ["SEATD_EXEC_POLICY", "strict"])).toThrow(
      "SEATD_EXEC_POLICY must be any or profiles",
    );
  });
});
