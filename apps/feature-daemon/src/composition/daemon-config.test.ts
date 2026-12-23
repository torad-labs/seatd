import { describe, expect, test } from "bun:test";
import { absolute, DAEMON_PID, type EnvEntry, load, loadWith, SEATS_CEILING } from "./_daemon-config-rig.ts";
import { droppedEnvironmentDenylistDefaultsOf } from "./runtime-settings.ts";

describe("daemon config, where the root is", () => {
  test("with no host token in ~/.torad, places the root in the state home and the daemon's files inside it", () => {
    const config = load();
    expect(config.rootDir).toBe(absolute("/home/tester/.local/state/seatd"));
    expect(config.defaultRootDir).toBe(config.rootDir);
    expect(config.socketPath).toBe(absolute("/home/tester/.local/state/seatd/seatd.sock"));
    expect(config.databasePath).toBe(absolute("/home/tester/.local/state/seatd/seatd.db"));
    expect(config.hostTokenPath).toBe(absolute("/home/tester/.local/state/seatd/host.token"));
    expect(config.seatEnv).toEqual(Object.fromEntries([["HOME", "/home/tester"]]));
    expect(config.trustSettings.homeDir).toBe("/home/tester");
    expect(config.trustSettings.daemonExecutableDir).toBe("/opt/seatd/bin");
    expect(config.pid).toBe(DAEMON_PID);
    expect(config.logLevel).toBe("info");
    expect(config.isUncappedAllowed).toBe(false);
  });

  test("explicit placement changes neither the default scope root nor the declared seat environment", () => {
    const home = ["HOME", "/home/tester"] as const;
    const state = ["XDG_STATE_HOME", "/var/state/tester"] as const;
    const ordinary = absolute("/home/tester/.local/state/seatd");
    const alternate = absolute("/var/state/tester/seatd");
    const legacy = absolute("/home/tester/.torad");
    expect(load(home, state)).toMatchObject({
      rootDir: alternate,
      seatEnv: Object.fromEntries([home, state]),
    });
    for (const key of ["SEATD_ROOT", "TORAD_FLEET_ROOT"]) {
      const override: EnvEntry = [key, "/srv/seatd"];
      const rootDir = absolute("/srv/seatd");
      expect(load(home, [key, "  "]).rootDir).toBe(ordinary);
      expect(load(home, override)).toMatchObject({ rootDir, defaultRootDir: ordinary });
      expect(load(home, state, override)).toMatchObject({ rootDir, defaultRootDir: alternate });
      expect(loadWith({ finding: { kind: "file" } }, [home, state, override]).rootDir).toBe(rootDir);
    }
    expect(loadWith({ finding: { kind: "file" } }, [home, state])).toMatchObject({
      rootDir: legacy,
      socketPath: absolute("/home/tester/.torad/seatd.sock"),
      hostTokenPath: absolute("/home/tester/.torad/host.token"),
    });
  });
});

describe("daemon config, what stops the daemon", () => {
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

describe("seat count", () => {
  test("the seat ceiling accepts exactly the in-range decimal counts without coercion", () => {
    for (let count = 1; count <= SEATS_CEILING; count += 1) {
      expect(load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", String(count)]).seatLimits.maxSeats).toBe(count);
    }
    for (const raw of ["0", "257", "12.5", "many", "-3", "1e2", "0x40", "64.0"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_MAX_SEATS", raw])).toThrow("TORAD_SEATD_MAX_SEATS");
    }
  });
});

describe("uncapped seats", () => {
  test("the legacy typo grants uncapped seats only for 1 and cannot override a conflicting spelling", () => {
    const legacy = ["TORAD_SEATD_ALLOW_UNCAPED", "1"] as const;
    const disabled = ["TORAD_SEATD_ALLOW_UNCAPPED", "0"] as const;
    expect(load(["HOME", "/h"], legacy).isUncappedAllowed).toBe(true);
    expect(load(["HOME", "/h"], ["SEATD_ALLOW_UNCAPPED", "1"], legacy).isUncappedAllowed).toBe(true);
    expect(load(["HOME", "/h"], ["TORAD_SEATD_ALLOW_UNCAPPED", "true"]).isUncappedAllowed).toBe(false);
    expect(load(["HOME", "/h"], disabled).isUncappedAllowed).toBe(false);
    expect(() => load(["HOME", "/h"], disabled, legacy)).toThrow(
      "TORAD_SEATD_ALLOW_UNCAPPED and TORAD_SEATD_ALLOW_UNCAPED name one setting",
    );
  });
});

describe("provider trust overrides", () => {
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
    for (const raw of ["srv/bin", "/srv/./bin", "/srv/bin/", "/srv/providers:staging"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_PROVIDER_BIN_DIR", raw])).toThrow(
        "TORAD_SEATD_PROVIDER_BIN_DIR",
      );
    }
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
  test("the profiles policy blocks interpreter preloads unless the operator replaces its denylist", () => {
    const home = ["HOME", "/home/tester"] as const;
    const policy = ["SEATD_EXEC_POLICY", "profiles"] as const;
    expect(load(home, policy).seatLimits.envDenylist).toEqual([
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

    const config = load(
      home,
      policy,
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
});

describe("daemon timing settings", () => {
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
