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
    const blank = load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", "  "]);
    expect(blank.harnesses.profiles).toHaveLength(BUILT_IN_PROFILES);
    expect(config.trustSettings.allowlist).toEqual(["claude", "codex", "agy"]);
    expect(blank.trustSettings.allowlist).toEqual(config.trustSettings.allowlist);
    expect(config.harnesses.profiles.map((profile) => profile.provider)).toEqual([
      "claude",
      "codex",
      "openclaw",
      "agy",
    ]);
    expect(config.trustSettings.localHarnessBasename).toBe("openclaw");
  });

  test("adding a profile updates trust even with an unknown field, without losing built-in session data", () => {
    const raw = JSON.stringify([
      { provider: "quill", executable: "quill", endpointEnv: "QUILL_BASE_URL", shell: true },
      { provider: "codex", executable: "codex2" },
    ]);
    const { harnesses, trustSettings } = load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw]);
    const quill = harnesses.profileOf("quill");
    expect(quill?.endpointEnvKey).toBe("QUILL_BASE_URL");
    expect(quill?.warnings).toContain("the profile has an unknown key 'shell'; ignored");
    expect(trustSettings.allowlist).toEqual(["claude", "codex2", "agy", "quill"]);
    expect(harnesses.profileOf("codex")?.executable).toEqual({ kind: "bareName", name: "codex2" });
    expect(harnesses.profileOf("codex")?.sessions.resume).toBeDefined();
  });

  test("shell profiles can coexist with endpoints inherited from the caller's tooling", () => {
    const shells = ["bash", "sh", "zsh", "fish", "dash", "ksh"];
    const profiles = shells.map((shell) => ({ provider: `agent-${shell}`, executable: shell }));
    const raw = JSON.stringify([
      ...profiles,
      { provider: "quill", executable: "quill", endpointEnv: "NODE_OPTIONS" },
      { provider: "ink", executable: "ink", endpointEnv: "BASH_ENV" },
    ]);
    const { harnesses } = load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw]);
    expect(profiles.map(({ provider }) => harnesses.profileOf(provider)?.executable)).toEqual(
      shells.map((name) => ({ kind: "bareName", name })),
    );
    expect(harnesses.profileOf("quill")?.endpointEnvKey).toBe("NODE_OPTIONS");
    expect(harnesses.profileOf("ink")?.endpointEnvKey).toBe("BASH_ENV");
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

  test("an endpoint the seat cannot inherit is refused at the offending index even after a valid profile", () => {
    const allowed = { provider: "quill", executable: "quill", endpointEnv: "QUILL_BASE_URL" };
    for (const endpointEnv of UNDELIVERED_ENDPOINT_VARIABLES) {
      const raw = JSON.stringify([allowed, { provider: "ink", executable: "ink", endpointEnv }]);
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_HARNESS_PROFILES", raw])).toThrow(
        `TORAD_SEATD_HARNESS_PROFILES profile 2 (ink): endpointEnv '${endpointEnv}' is a variable a seat's start strips or sets itself, so it would never carry the endpoint`,
      );
    }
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
  const allowed = load(
    ["HOME", "/h"],
    ["SEATD_HARNESS_PROFILES", QUILL_PROFILE],
    ["SEATD_ENV_DENYLIST", JSON.stringify(["OTHER_*"])],
  );
  expect(allowed.harnesses.profileOf("quill")?.endpointEnvKey).toBe("QUILL_BASE_URL");
  expect(allowed.trustSettings.allowlist).toEqual(["claude", "codex", "agy", "quill"]);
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
