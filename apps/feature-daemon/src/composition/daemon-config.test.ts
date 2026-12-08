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

describe("daemon config, where the root is", () => {
  test("with no host token in ~/.torad, places the root in the state home and the daemon's files inside it", () => {
    const config = load();
    expect(config.rootDir).toBe(absolute("/home/tester/.local/state/seatd"));
    expect(config.socketPath).toBe(absolute("/home/tester/.local/state/seatd/seatd.sock"));
    expect(config.databasePath).toBe(absolute("/home/tester/.local/state/seatd/seatd.db"));
    expect(config.hostTokenPath).toBe(absolute("/home/tester/.local/state/seatd/host.token"));
    expect(config.pid).toBe(DAEMON_PID);
    expect(config.logLevel).toBe("info");
    expect(config.isUncappedAllowed).toBe(false);
  });

  test("SEATD_ROOT or the old TORAD_FLEET_ROOT overrides the root, and a blank value counts as absent", () => {
    expect(load(["HOME", "/home/tester"], ["SEATD_ROOT", "/srv/seatd"]).rootDir).toBe(absolute("/srv/seatd"));
    expect(load(["HOME", "/home/tester"], ["TORAD_FLEET_ROOT", "/srv/fleet"]).rootDir).toBe(
      absolute("/srv/fleet"),
    );
    expect(load(["HOME", "/home/tester"], ["TORAD_FLEET_ROOT", "  "]).rootDir).toBe(
      absolute("/home/tester/.local/state/seatd"),
    );
  });

  test("a named root is not second-guessed: the legacy root's token is never looked at", () => {
    const asked: string[] = [];
    const config = loadWith({ finding: { kind: "file" }, asked }, [
      ["HOME", "/home/tester"],
      ["SEATD_ROOT", "/srv/seatd"],
    ]);
    expect(config.rootDir).toBe(absolute("/srv/seatd"));
    expect(asked).toEqual([]);
  });
});

describe("daemon config, the legacy root and what stops the daemon", () => {
  test("an existing ~/.torad, proved by its host token, stays the root", () => {
    const asked: string[] = [];
    const config = loadWith({ finding: { kind: "file" }, asked }, [["HOME", "/home/tester"]]);
    expect(asked).toEqual(["/home/tester/.torad/host.token"]);
    expect(config.rootDir).toBe(absolute("/home/tester/.torad"));
    expect(config.socketPath).toBe(absolute("/home/tester/.torad/seatd.sock"));
    expect(config.hostTokenPath).toBe(absolute("/home/tester/.torad/host.token"));
  });

  test("an absolute XDG_STATE_HOME holds the standard root, and ~/.torad still comes first", () => {
    const state: readonly EnvEntry[] = [
      ["HOME", "/home/tester"],
      ["XDG_STATE_HOME", "/var/state/tester"],
    ];
    expect(load(...state).rootDir).toBe(absolute("/var/state/tester/seatd"));
    expect(loadWith({ finding: { kind: "file" } }, state).rootDir).toBe(absolute("/home/tester/.torad"));
  });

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

describe("daemon config defaults", () => {
  test("seat limits carry the legacy defaults", () => {
    const config = load();
    expect(config.seatLimits.maxSeats).toBe(DEFAULT_SEATS);
    expect(config.seatLimits.scopeLimits).toMatchObject({
      memoryHigh: "4G",
      memoryMax: "6G",
      memorySwapMax: "1G",
    });
    expect(config.seatLimits.scopeStops).toEqual({ attemptLimit: 5, retryDelayMs: 2000 });
    expect(config.seatLimits.defaultWorkDir).toBe(absolute("/work"));
    expect(config.trustSettings.allowlist).toEqual(["claude", "codex"]);
    expect(config.trustSettings.homeDir).toBe("/home/tester");
  });

  test("hands declared seats XDG_STATE_HOME beside HOME, so their commands find the same root", () => {
    const home: readonly [string, string] = ["HOME", "/home/tester"];
    const stateHome: readonly [string, string] = ["XDG_STATE_HOME", "/var/state/tester"];
    expect(load(home, stateHome).seatEnv).toEqual(Object.fromEntries([home, stateHome]));
    expect(load(home).seatEnv).toEqual(Object.fromEntries([home]));
  });
});

describe("seat count", () => {
  test("accepts the ends of the range", () => {
    expect(load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", "1"]).seatLimits.maxSeats).toBe(1);
    expect(load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", String(SEATS_CEILING)]).seatLimits.maxSeats).toBe(
      SEATS_CEILING,
    );
  });

  test("throws outside the range and on non-integers", () => {
    for (const raw of ["0", "257", "12.5", "many", "-3"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", raw])).toThrow("TORAD_SEATD_MAX_SEATS");
    }
  });

  test("throws on spellings JavaScript would convert but an integer parser refuses", () => {
    for (const raw of ["1e2", "0x40", "64.0"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", raw])).toThrow("TORAD_SEATD_MAX_SEATS");
    }
  });
});

describe("uncapped seats", () => {
  test("all three spellings of the knob allow them, and only the value 1", () => {
    expect(load(["HOME", "/h"], ["SEATD_ALLOW_UNCAPPED", "1"]).isUncappedAllowed).toBe(true);
    expect(load(["HOME", "/h"], ["TORAD_SEATD_ALLOW_UNCAPPED", "1"]).isUncappedAllowed).toBe(true);
    expect(load(["HOME", "/h"], ["TORAD_SEATD_ALLOW_UNCAPED", "1"]).isUncappedAllowed).toBe(true);
    expect(load(["HOME", "/h"], ["TORAD_SEATD_ALLOW_UNCAPPED", "true"]).isUncappedAllowed).toBe(false);
    expect(load(["HOME", "/h"], ["TORAD_SEATD_ALLOW_UNCAPPED", "0"]).isUncappedAllowed).toBe(false);
  });

  // Rewritten in 10e: the legacy or-ed its two spellings, so 0 under one and 1 under the other
  // allowed uncapped seats. They are one setting now, and two values for it stop the daemon.
  test("two spellings that disagree stop the daemon instead of either one winning", () => {
    expect(() =>
      load(["HOME", "/h"], ["TORAD_SEATD_ALLOW_UNCAPPED", "0"], ["TORAD_SEATD_ALLOW_UNCAPED", "1"]),
    ).toThrow("TORAD_SEATD_ALLOW_UNCAPPED and TORAD_SEATD_ALLOW_UNCAPED name one setting");
    expect(
      load(["HOME", "/h"], ["SEATD_ALLOW_UNCAPPED", "1"], ["TORAD_SEATD_ALLOW_UNCAPED", "1"])
        .isUncappedAllowed,
    ).toBe(true);
  });
});

describe("provider trust overrides", () => {
  test("a canonical openclaw path is taken as the local harness", () => {
    const config = load(["HOME", "/h"], ["TORAD_SEATD_LOCAL_HARNESS_BIN", "/opt/harness/openclaw"]);
    expect(config.trustSettings.localHarnessOverride).toBe("/opt/harness/openclaw");
  });

  test("a local harness that is relative, non-canonical or another binary throws", () => {
    for (const raw of [
      "harness/openclaw",
      "/opt/../opt/openclaw",
      "/opt//openclaw",
      "/opt/other",
      "/openclaw/",
      "/openclaw",
      "/srv/a:b/openclaw",
    ]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_LOCAL_HARNESS_BIN", raw])).toThrow(
        "TORAD_SEATD_LOCAL_HARNESS_BIN",
      );
    }
  });

  test("the provider bin dir must be a canonical absolute directory", () => {
    expect(
      load(["HOME", "/h"], ["TORAD_SEATD_PROVIDER_BIN_DIR", "/srv/bin"]).trustSettings.providerBinDirOverride,
    ).toBe("/srv/bin");
    for (const raw of ["srv/bin", "/srv/./bin", "/srv/bin/", "/srv/providers:staging"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_PROVIDER_BIN_DIR", raw])).toThrow(
        "TORAD_SEATD_PROVIDER_BIN_DIR",
      );
    }
  });

  test("the daemon executable's directory is a provider source", () => {
    expect(load().trustSettings.daemonExecutableDir).toBe("/opt/seatd/bin");
  });
});

describe("log level", () => {
  test("takes the levels the logger has and refuses others", () => {
    expect(load(["HOME", "/h"], ["TORAD_SEATD_LOG_LEVEL", "warn"]).logLevel).toBe("warn");
    expect(() => load(["HOME", "/h"], ["TORAD_SEATD_LOG_LEVEL", "debug"])).toThrow("TORAD_SEATD_LOG_LEVEL");
  });
});

const CUSTOM_TIMINGS = {
  notificationTimeoutMs: 30_000,
  waitMs: 10_000,
  pasteConfirmWindowMs: 240_000,
  modalHoldWindowMs: 60_000,
  inputWaitWindowMs: 120_000,
  draftWaitWindowMs: 5000,
};

describe("generic PTY server configuration", () => {
  test("commands default to arbitrary execution and inherit caller tooling paths", () => {
    const config = load(
      ["HOME", "/home/tester"],
      ["PATH", "/home/tester/.local/bin:/usr/bin"],
      ["PYTHONPATH", "/work/modules"],
    );
    expect(config.trustSettings.execPolicy).toBe("any");
    expect(config.trustSettings.searchPath).toBe("/home/tester/.local/bin:/usr/bin");
    expect(config.seatEnv.PYTHONPATH).toBe("/work/modules");
    expect(config.seatLimits.envDenylist).toEqual(["LD_*", "DYLD_*", "BASH_FUNC_*"]);
    expect(droppedEnvironmentDenylistDefaultsOf(config.seatLimits.envDenylist)).toEqual([]);
  });
  test("operators can opt into profiles and replace the environment denylist", () => {
    const config = load(
      ["HOME", "/home/tester"],
      ["SEATD_EXEC_POLICY", "profiles"],
      ["SEATD_SEAT_PATH", "/opt/tools:/bin"],
      ["SEATD_ENV_DENYLIST", '["LD_*","CUSTOM_SECRET"]'],
    );
    expect(config.trustSettings.execPolicy).toBe("profiles");
    expect(config.trustSettings.seatPath).toBe("/opt/tools:/bin");
    expect(config.seatLimits.envDenylist).toEqual(["LD_*", "CUSTOM_SECRET"]);
    expect(droppedEnvironmentDenylistDefaultsOf(config.seatLimits.envDenylist)).toEqual([
      "DYLD_*",
      "BASH_FUNC_*",
    ]);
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
});

describe("profiles execution policy defaults", () => {
  test("extends the default denylist with interpreter preload variables", () => {
    const config = load(["HOME", "/home/tester"], ["SEATD_EXEC_POLICY", "profiles"]);
    expect(config.seatLimits.envDenylist).toEqual([
      "LD_*",
      "DYLD_*",
      "BASH_FUNC_*",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "PYTHONPATH",
      "PYTHONSTARTUP",
      "RUBYOPT",
      "PERL5OPT",
    ]);
  });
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
