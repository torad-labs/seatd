import { describe, expect, test } from "bun:test";
import { systemdManagerOf } from "@seatd/host/linux/sd-notify.adapter";
import { type EnvEntry, load, loadFinding, loadWith } from "./_daemon-config-rig.ts";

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
  test("passes systemd's accepted sizes and percentages through unchanged", () => {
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
      ...RECEIPTS_ACCEPTED,
    ]) {
      expect(load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_HIGH", raw]).seatLimits.scopeLimits.memoryHigh).toBe(
        raw,
      );
    }
  });

  test("throws on values systemd would refuse", () => {
    for (const raw of [
      "0",
      "0%",
      "abc",
      "6GB",
      "512M1G",
      "101%",
      "50.555%",
      "-4G",
      "G",
      "4.5.2G",
      ...RECEIPTS_REFUSED,
    ]) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_HIGH", raw]), raw).toThrow(
        "TORAD_SEAT_MEMORY_HIGH",
      );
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
});

describe("reaching the user's systemd, with neither variable set", () => {
  test("an unset or blank runtime directory gives seats and systemd the same discovered folder", () => {
    const home = ["HOME", "/home/tester"] as const;
    const path = ["PATH", "/usr/bin"] as const;
    const config = loadFinding("/run/user/1000", home, path);
    const blank = loadFinding("/run/user/1000", home, path, ["XDG_RUNTIME_DIR", " "]);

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
    expect(blank.userBus).toEqual(config.userBus);
    expect(blank.systemdCommandEnv).toEqual(config.systemdCommandEnv);
  });

  test("with no folder of the user's either, nothing is added", () => {
    const config = loadFinding(undefined, ["HOME", "/h"]);

    expect(config.userBus).toEqual({
      xdgRuntimeDir: undefined,
      dbusSessionBusAddress: undefined,
    });
    expect(config.systemdCommandEnv).toBeUndefined();
  });
});

describe("reaching the user's systemd, with a variable set", () => {
  test("the configured bus or runtime directory takes precedence over the discovered folder", () => {
    const runtimeDir = loadFinding("/run/user/1000", ["HOME", "/h"], ["XDG_RUNTIME_DIR", "/run/user/7"]);
    const busAddress = loadFinding(
      "/run/user/1000",
      ["HOME", "/h"],
      ["DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/7/bus"],
    );

    expect(runtimeDir.userBus).toEqual({
      xdgRuntimeDir: "/run/user/7",
      dbusSessionBusAddress: undefined,
    });
    expect(busAddress.userBus).toEqual({
      xdgRuntimeDir: undefined,
      dbusSessionBusAddress: "unix:path=/run/user/7/bus",
    });
    expect([runtimeDir.systemdCommandEnv, busAddress.systemdCommandEnv]).toEqual([undefined, undefined]);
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
    const config = loadWith({ finding: { kind: "none" } }, env, {
      found: "/run/user/7",
      serviceManager: systemd,
    });

    expect(systemd.isManaged).toBe(true);
    expect(config.userBus.xdgRuntimeDir).toBe("/run/user/7");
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
    const config = loadWith({ finding: { kind: "none" } }, env, {
      found: undefined,
      serviceManager: systemd,
    });

    expect(systemd.isManaged).toBe(false);
    expect(config.systemdCommandEnv).toEqual(
      Object.fromEntries([
        ["HOME", "/h"],
        ["XDG_RUNTIME_DIR", "/run/user/7"],
      ]),
    );
  });
});
