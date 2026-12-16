import { describe, expect, test } from "bun:test";
import type { ServiceManager } from "@seatd/host/host-service.port";
import { systemdManagerOf } from "@seatd/host/linux/sd-notify.adapter";
import { type EnvEntry, load, loadFinding, loadWith } from "./_daemon-config-rig.ts";
import type { DaemonConfig } from "./daemon-config.ts";

/** The width of the unsigned integer systemd's size parser wraps at. */
const SIZE_BITS = 64n;

/** The largest number that width holds, written out in digits. */
const UINT64_MAX_DIGITS = String(2n ** SIZE_BITS - 1n);

// The host receipts the legacy recorded at `Main.kt:409-446`: each value below was run through
// systemd itself there, and this table keeps the parser honest against them. Values the env
// layer trims or that contain inner whitespace are checked as written; a leading space inside
// a percent is trimmed away by the env layer before validation, as in the legacy.
const RECEIPTS_ACCEPTED: readonly string[] = [
  "4 G",
  "1G 500M",
  "2G 3",
  "1G 500M 100K 5B 3",
  "15E",
  "14.9E",
  "16382.9P",
  `${UINT64_MAX_DIGITS}.5K`,
  "0.009K",
  "0.000001M",
  "0.0010K",
  "0x10%",
  "010%",
  "+50%",
  "1.55%",
  "50‰",
  "50‱",
];

const RECEIPTS_REFUSED: readonly string[] = [
  "in finity",
  "15.1E",
  "15.9E",
  "16383.9P",
  "16E",
  "16384P",
  "17179869184G",
  "15E 4000P",
  "99999999999999999999",
  "512M 1G",
  "1G 2G",
  "1M 1M",
  "4G4G",
  "1E1E",
  "1 1",
  "0.0009K",
  "0.0000001M",
  "08%",
  "1.555%",
  "100.01%",
];

describe("systemd memory values", () => {
  test("accepts the forms systemd accepts", () => {
    for (const raw of [
      "512M",
      "1073741824",
      "4096B",
      "50%",
      "50.25%",
      "infinity",
      "1G512M",
      "1.5G",
      "2T",
      "100‰",
    ]) {
      expect(load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_HIGH", raw]).seatLimits.scopeLimits.memoryHigh).toBe(
        raw,
      );
    }
  });

  test("throws on values systemd would refuse", () => {
    for (const raw of ["0", "0%", "abc", "6GB", "512M1G", "101%", "50.555%", "-4G", "G", "4.5.2G"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_HIGH", raw])).toThrow("TORAD_SEAT_MEMORY_HIGH");
    }
  });
});

describe("systemd memory values, against systemd's own receipts", () => {
  test("accepts the non-obvious forms systemd accepted", () => {
    for (const raw of RECEIPTS_ACCEPTED) {
      expect(load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_HIGH", raw]).seatLimits.scopeLimits.memoryHigh).toBe(
        raw.trim(),
      );
    }
  });

  test("refuses the non-obvious forms systemd refused", () => {
    for (const raw of RECEIPTS_REFUSED) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_HIGH", raw])).toThrow("TORAD_SEAT_MEMORY_HIGH");
    }
  });

  test("a value of exactly zero is accepted for swap and refused elsewhere", () => {
    for (const raw of ["0", "0.0", "0K", "0.5", "0%"]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_MAX", raw])).toThrow("TORAD_SEAT_MEMORY_MAX");
      expect(
        load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_SWAP_MAX", raw]).seatLimits.scopeLimits.memorySwapMax,
      ).toBe(raw);
    }
  });

  test("swap alone may be zero", () => {
    expect(
      load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_SWAP_MAX", "0"]).seatLimits.scopeLimits.memorySwapMax,
    ).toBe("0");
    expect(
      load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_SWAP_MAX", "0%"]).seatLimits.scopeLimits.memorySwapMax,
    ).toBe("0%");
  });
});

describe("reaching the user's systemd, with neither variable set", () => {
  test("the user's runtime folder goes to capped seats and to systemd's commands, beside the daemon's environment", () => {
    const { config } = loadFinding("/run/user/1000", ["HOME", "/home/tester"], ["PATH", "/usr/bin"]);

    expect(config.userBus).toEqual({
      xdgRuntimeDir: "/run/user/1000",
      dbusSessionBusAddress: undefined,
    });
    expect(config.systemdCommandEnv).toEqual(
      Object.fromEntries([
        ["HOME", "/home/tester"],
        ["PATH", "/usr/bin"],
        ["XDG_RUNTIME_DIR", "/run/user/1000"],
      ]),
    );
  });

  test("a blank XDG_RUNTIME_DIR counts as unset, so the folder takes its place", () => {
    const { config } = loadFinding("/run/user/1000", ["HOME", "/home/tester"], ["XDG_RUNTIME_DIR", " "]);

    expect(config.userBus.xdgRuntimeDir).toBe("/run/user/1000");
    expect(config.systemdCommandEnv?.XDG_RUNTIME_DIR).toBe("/run/user/1000");
  });

  test("with no folder of the user's either, nothing is added", () => {
    const { config, looks } = loadFinding(undefined, ["HOME", "/h"]);

    expect(looks).toBe(1);
    expect(config.userBus).toEqual({
      xdgRuntimeDir: undefined,
      dbusSessionBusAddress: undefined,
    });
    expect(config.systemdCommandEnv).toBeUndefined();
  });
});

describe("reaching the user's systemd, with a variable set", () => {
  test("no folder is looked for and systemd's commands inherit the daemon's environment", () => {
    const runtimeDir = loadFinding("/run/user/1000", ["HOME", "/h"], ["XDG_RUNTIME_DIR", "/run/user/7"]);
    const busAddress = loadFinding(
      "/run/user/1000",
      ["HOME", "/h"],
      ["DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/7/bus"],
    );

    expect([runtimeDir.looks, busAddress.looks]).toEqual([0, 0]);
    expect(runtimeDir.config.userBus).toEqual({
      xdgRuntimeDir: "/run/user/7",
      dbusSessionBusAddress: undefined,
    });
    expect(busAddress.config.userBus).toEqual({
      xdgRuntimeDir: undefined,
      dbusSessionBusAddress: "unix:path=/run/user/7/bus",
    });
    expect([runtimeDir.config.systemdCommandEnv, busAddress.config.systemdCommandEnv]).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe("what systemd's commands inherit from the daemon", () => {
  test("a daemon systemd runs gives them its environment without what systemd set for the daemon alone", () => {
    const env: readonly EnvEntry[] = [
      ["HOME", "/h"],
      ["PATH", "/usr/bin"],
      ["NOTIFY_SOCKET", "/run/user/7/systemd/notify"],
      ["WATCHDOG_USEC", "60000000"],
      ["INVOCATION_ID", "0123"],
    ];
    const systemd = systemdManagerOf(Object.fromEntries(env));
    const { config, looks } = withRuntime(env, { found: "/run/user/7", serviceManager: systemd });

    expect([systemd.isManaged, looks]).toEqual([true, 1]);
    expect(config.systemdCommandEnv).toEqual(
      Object.fromEntries([
        ["HOME", "/h"],
        ["PATH", "/usr/bin"],
        ["XDG_RUNTIME_DIR", "/run/user/7"],
      ]),
    );
  });

  test("a daemon started by hand inside another unit withholds that unit's variables too", () => {
    const env: readonly EnvEntry[] = [
      ["HOME", "/h"],
      ["XDG_RUNTIME_DIR", "/run/user/7"],
      ["NOTIFY_SOCKET", "/run/user/7/systemd/notify"],
    ];
    const systemd = systemdManagerOf(Object.fromEntries(env));
    const { config } = withRuntime(env, { found: undefined, serviceManager: systemd });

    expect(systemd.isManaged).toBe(false);
    expect(config.systemdCommandEnv).toEqual(
      Object.fromEntries([
        ["HOME", "/h"],
        ["XDG_RUNTIME_DIR", "/run/user/7"],
      ]),
    );
  });
});

/** The config over `env` with the runtime folder and manager given, and how often the folder was looked for. */
function withRuntime(
  env: readonly EnvEntry[],
  runtime: { readonly found: string | undefined; readonly serviceManager: ServiceManager },
): { readonly config: DaemonConfig; readonly looks: number } {
  const looks = { count: 0 };
  const config = loadWith({ finding: { kind: "none" } }, env, { ...runtime, looks });
  return { config, looks: looks.count };
}
