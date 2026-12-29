import { describe, expect, test } from "bun:test";
import {
  absolute,
  DAEMON_PID,
  DEFAULT_SEATS,
  type EnvEntry,
  load,
  loadWith,
  SEATS_CEILING,
} from "./_daemon-config-rig.ts";
import { droppedEnvironmentDenylistDefaultsOf } from "./runtime-settings.ts";

const home: EnvEntry = ["HOME", "/home/tester"];
const stateHome: EnvEntry = ["XDG_STATE_HOME", "/var/state/tester"];
const standard = "/home/tester/.local/state/seatd";
const stateRoot = "/var/state/tester/seatd";
const legacy = "/home/tester/.torad";

/** An environment, what `~/.torad/host.token` is, and the daemon's root and default root there. */
type Placement = readonly [
  label: string,
  env: readonly EnvEntry[],
  token: "none" | "file",
  root: string,
  defaultRoot: string,
];

/** The placements an operator's own root decides, set under one of its two names. */
function namedPlacements(name: string): readonly Placement[] {
  const override = [name, "/srv/seatd"] as const;
  return [
    [`${name} blank`, [home, [name, "  "]], "none", standard, standard],
    [`${name} alone`, [home, override], "none", "/srv/seatd", standard],
    [`${name} over state home`, [home, stateHome, override], "none", "/srv/seatd", stateRoot],
    [`${name} over token`, [home, override], "file", "/srv/seatd", standard],
    [`${name} over token and state home`, [home, stateHome, override], "file", "/srv/seatd", stateRoot],
  ];
}

test("all daemon files follow the chosen root, but unnamed seat scopes always follow the state home", () => {
  const shortHome = ["HOME", "/h"] as const;
  const shortRoot = "/h/.local/state/seatd";
  const placements: readonly Placement[] = [
    ["home", [home], "none", standard, standard],
    ["state home", [home, stateHome], "none", stateRoot, stateRoot],
    ["legacy token", [home], "file", legacy, standard],
    ["token before state home", [home, stateHome], "file", legacy, stateRoot],
    ["short home", [shortHome], "none", shortRoot, shortRoot],
    ...namedPlacements("SEATD_ROOT"),
    ...namedPlacements("TORAD_FLEET_ROOT"),
  ];
  for (const [label, env, token, root, defaultRoot] of placements) {
    const config = loadWith({ finding: { kind: token } }, env);
    expect<unknown>(config.seatEnv, label).toEqual(Object.fromEntries(env));
    expect(config, label).toMatchObject({
      rootDir: absolute(root),
      defaultRootDir: absolute(defaultRoot),
      socketPath: absolute(`${root}/seatd.sock`),
      databasePath: absolute(`${root}/seatd.db`),
      hostTokenPath: absolute(`${root}/host.token`),
      harnessProfilesPath: absolute(`${root}/harness-profiles.json`),
    });
  }
});

test("a blank isolation configuration path is absent, and a named one is read without the space around it", () => {
  for (const [value, path] of [
    [undefined, undefined],
    ["", undefined],
    ["  ", undefined],
    [" /etc/seatd/isolation.json", "/etc/seatd/isolation.json"],
  ] as const) {
    expect(load(home, ["SEATD_ISOLATION_CONFIG", value]).isolationConfigPath, value).toBe(path);
  }
});

describe("what stops the daemon from placing its root", () => {
  test("a host token that cannot be looked at stops the daemon, naming the path and the reason", () => {
    expect(() =>
      loadWith({ finding: { kind: "unreadable", reason: "EACCES: permission denied" } }, [
        ["HOME", "/home/tester"],
      ]),
    ).toThrow(
      "the daemon root cannot be placed: /home/tester/.torad/host.token cannot be looked at (EACCES: permission denied)",
    );
  });

  test("refuses to start without HOME, with a relative root, or with two roots", () => {
    expect(() => load(["PATH", "/bin"])).toThrow("HOME is not set");
    expect(() => load(["SEATD_ROOT", "/srv/seatd"])).toThrow("HOME is not set");
    expect(() => load(["HOME", "/home/tester"], ["TORAD_FLEET_ROOT", "relative/root"])).toThrow(
      "TORAD_FLEET_ROOT must be an absolute path (got 'relative/root')",
    );
    expect(() => load(["HOME", "home/tester"])).toThrow("HOME must be an absolute path");
    expect(() => load(["HOME", "/home/tester"], ["SEATD_ROOT", "/a"], ["TORAD_FLEET_ROOT", "/b"])).toThrow(
      "SEATD_ROOT and TORAD_FLEET_ROOT name one setting and hold different values: unset one, or set both alike",
    );
  });
});

test("the daemon and its seats carry the legacy defaults", () => {
  const config = load();
  expect(config.pid).toBe(DAEMON_PID);
  expect(config.logLevel).toBe("info");
  expect(config.isUncappedAllowed).toBe(false);
  expect(config.seatLimits.maxSeats).toBe(DEFAULT_SEATS);
  expect(config.seatLimits.scopeLimits).toMatchObject({
    memoryHigh: "4G",
    memoryMax: "6G",
    memorySwapMax: "1G",
  });
  expect(config.seatLimits.scopeStops).toEqual({ attemptLimit: 5, retryDelayMs: 2000 });
  expect(config.seatLimits.defaultWorkDir).toBe(absolute("/work"));
  expect(config.trustSettings.homeDir).toBe("/home/tester");
  expect(config.trustSettings.daemonExecutableDir).toBe("/opt/seatd/bin");
});

describe("seat count", () => {
  test("the seat ceiling accepts exactly the in-range decimal counts without coercion", () => {
    for (let count = 1; count <= SEATS_CEILING; count += 1) {
      expect(load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", String(count)]).seatLimits.maxSeats).toBe(count);
    }
    for (const raw of ["0", "257", "12.5", "many", "-3", "1e2", "0x40", "64.0"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", raw]), raw).toThrow(
        "TORAD_SEATD_MAX_SEATS",
      );
    }
  });
});

test("the legacy typo grants uncapped seats only for 1 and cannot override a conflicting spelling", () => {
  const typo = ["TORAD_SEATD_ALLOW_UNCAPED", "1"] as const;
  const disabled = ["TORAD_SEATD_ALLOW_UNCAPPED", "0"] as const;
  for (const [entries, isAllowed] of [
    [[typo], true],
    [[["SEATD_ALLOW_UNCAPPED", "1"], typo], true],
    [[["SEATD_ALLOW_UNCAPPED", "true"]], false],
    [[["TORAD_SEATD_ALLOW_UNCAPPED", "true"]], false],
    [[disabled], false],
  ] as const) {
    expect(load(home, ...entries).isUncappedAllowed, JSON.stringify(entries)).toBe(isAllowed);
  }
  expect(() => load(home, disabled, typo)).toThrow(
    "TORAD_SEATD_ALLOW_UNCAPPED and TORAD_SEATD_ALLOW_UNCAPED name one setting",
  );
});

test("provider trust paths must be canonical, with openclaw required for the local harness", () => {
  for (const [setting, field, accepted, refused] of [
    [
      "TORAD_SEATD_LOCAL_HARNESS_BIN",
      "localHarnessOverride",
      "/opt/harness/openclaw",
      [
        "harness/openclaw",
        "/opt/../opt/openclaw",
        "/opt//openclaw",
        "/opt/other",
        "/openclaw/",
        "/openclaw",
        "/srv/a:b/openclaw",
      ],
    ],
    [
      "TORAD_SEATD_PROVIDER_BIN_DIR",
      "providerBinDirOverride",
      "/srv/bin",
      ["srv/bin", "/srv/./bin", "/srv/bin/", "/srv/providers:staging"],
    ],
  ] as const) {
    expect(load(["HOME", "/h"], [setting, accepted]).trustSettings[field], setting).toBe(accepted);
    for (const raw of refused) {
      expect(() => load(["HOME", "/h"], [setting, raw]), raw).toThrow(setting);
    }
  }
});

const CUSTOM_TIMINGS = {
  notificationTimeoutMs: 30_000,
  waitMs: 10_000,
  pasteConfirmWindowMs: 240_000,
  modalHoldWindowMs: 60_000,
  inputWaitWindowMs: 120_000,
  draftWaitWindowMs: 5000,
};

test("execution policy sets the default denylist, not the caller's tooling paths; explicit overrides win", () => {
  const path = "/home/tester/.local/bin:/usr/bin";
  const base = ["LD_*", "DYLD_*", "BASH_FUNC_*"];
  const profiles = ["SEATD_EXEC_POLICY", "profiles"] as const;
  const interpreters = ["NODE_OPTIONS", "BUN_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT"];
  for (const [policy, entries, denylist, seatPath, dropped] of [
    ["any", [], base, undefined, []],
    ["profiles", [profiles], [...base, ...interpreters], undefined, []],
    [
      "profiles",
      [profiles, ["SEATD_SEAT_PATH", "/opt/tools:/bin"], ["SEATD_ENV_DENYLIST", '["LD_*","CUSTOM_SECRET"]']],
      ["LD_*", "CUSTOM_SECRET"],
      "/opt/tools:/bin",
      ["DYLD_*", "BASH_FUNC_*"],
    ],
  ] as const) {
    const config = load(home, ["PATH", path], ["PYTHONPATH", "/work/modules"], ...entries);
    const label = JSON.stringify(entries);
    expect(config.trustSettings.execPolicy, label).toBe(policy);
    expect(config.trustSettings.searchPath, label).toBe(path);
    expect(config.trustSettings.seatPath, label).toBe(seatPath);
    expect(config.seatEnv.PYTHONPATH, label).toBe("/work/modules");
    expect(config.seatLimits.envDenylist, label).toEqual(denylist);
    expect(droppedEnvironmentDenylistDefaultsOf(config.seatLimits.envDenylist), label).toEqual(dropped);
  }
});
test("watchdog, submit and delivery windows are settings with a 15 second watchdog minimum", () => {
  const config = load(
    ["HOME", "/home/tester"],
    ["SEATD_WATCHDOG_TIMEOUT_MS", "30000"],
    ["SEATD_SUBMIT_WAIT_MS", "10000"],
    ["SEATD_PASTE_CONFIRM_WINDOW_MS", "240000"],
    ["SEATD_DIALOG_HOLD_WINDOW_MS", "60000"],
    ["SEATD_INPUT_WAIT_WINDOW_MS", "120000"],
    ["SEATD_DRAFT_WAIT_WINDOW_MS", "5000"],
  );
  expect(config.notificationTimeoutMs).toBe(CUSTOM_TIMINGS.notificationTimeoutMs);
  expect(config.submitLimits.waitMs).toBe(CUSTOM_TIMINGS.waitMs);
  expect(config.pasteConfirmWindowMs).toBe(CUSTOM_TIMINGS.pasteConfirmWindowMs);
  expect(config.modalHoldWindowMs).toBe(CUSTOM_TIMINGS.modalHoldWindowMs);
  expect(config.inputWaitWindowMs).toBe(CUSTOM_TIMINGS.inputWaitWindowMs);
  expect(config.draftWaitWindowMs).toBe(CUSTOM_TIMINGS.draftWaitWindowMs);
  expect(() => load(["HOME", "/h"], ["SEATD_WATCHDOG_TIMEOUT_MS", "4000"])).toThrow(
    "SEATD_WATCHDOG_TIMEOUT_MS",
  );
});

describe("the denylist defaults a custom list drops", () => {
  test("a custom denylist keeps a default only when one of its patterns refuses every key the default does", () => {
    const denylistOf = (configured: string): readonly string[] | undefined =>
      load(["HOME", "/home/tester"], ["SEATD_ENV_DENYLIST", configured]).seatLimits.envDenylist;
    expect(droppedEnvironmentDenylistDefaultsOf(denylistOf('["*"]'))).toEqual([]);
    expect(droppedEnvironmentDenylistDefaultsOf(denylistOf('["L*","DYLD_*","BASH_FUNC_*"]'))).toEqual([]);
    expect(
      droppedEnvironmentDenylistDefaultsOf(
        denylistOf('["LD_PRELOAD","DYLD_INSERT_LIBRARIES","BASH_FUNC_x%%"]'),
      ),
    ).toEqual(["LD_*", "DYLD_*", "BASH_FUNC_*"]);
    expect(droppedEnvironmentDenylistDefaultsOf(denylistOf('["LD_*","CUSTOM"]'))).toEqual([
      "DYLD_*",
      "BASH_FUNC_*",
    ]);
    expect(droppedEnvironmentDenylistDefaultsOf(denylistOf("[]"))).toEqual(["LD_*", "DYLD_*", "BASH_FUNC_*"]);
  });
});
