import { describe, expect, test } from "bun:test";
import { systemdManagerOf } from "@seatd/host/linux/sd-notify.adapter";
import { load, loadWith } from "./_daemon-config-rig.ts";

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
  test("memoryHigh accepts systemd sizes and rejects malformed or out-of-range values", () => {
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
      expect(
        load(["HOME", "/h"], ["TORAD_SEAT_MEMORY_HIGH", raw]).seatLimits.scopeLimits.memoryHigh,
        raw,
      ).toBe(raw.trim());
    }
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

test("the user's runtime folder is found only for a missing user bus, and only then given to systemd's commands", () => {
  const home = ["HOME", "/home/tester"] as const;
  const path = ["PATH", "/usr/bin"] as const;
  const found = "/run/user/1000";
  const supplied = "/run/user/7";
  const address = "unix:path=/run/user/7/bus";
  const recovered = Object.fromEntries([home, path, ["XDG_RUNTIME_DIR", found]]);
  for (const [label, env, folder, xdgRuntimeDir, dbusSessionBusAddress, commands] of [
    ["absent", [home, path], found, found, undefined, recovered],
    ["blank", [home, path, ["XDG_RUNTIME_DIR", " "]], found, found, undefined, recovered],
    ["not found", [home], undefined, undefined, undefined, undefined],
    ["runtime", [home, ["XDG_RUNTIME_DIR", supplied]], found, supplied, undefined, undefined],
    ["address", [home, ["DBUS_SESSION_BUS_ADDRESS", address]], found, undefined, address, undefined],
  ] as const) {
    const config = loadWith({ finding: { kind: "none" } }, env, { found: folder });
    expect(config.userBus, label).toEqual({ xdgRuntimeDir, dbusSessionBusAddress });
    expect(config.systemdCommandEnv, label).toEqual(commands);
  }
});

test("systemd commands omit the unit's own variables even for a hand-started daemon inside a unit", () => {
  const home = ["HOME", "/h"] as const;
  const notify = ["NOTIFY_SOCKET", "/run/user/7/systemd/notify"] as const;
  const runtime = ["XDG_RUNTIME_DIR", "/run/user/7"] as const;
  const path = ["PATH", "/usr/bin"] as const;
  for (const [label, env, found, managed, commands] of [
    [
      "managed",
      [home, path, notify, ["WATCHDOG_USEC", "60000000"], ["INVOCATION_ID", "0123"]],
      runtime[1],
      true,
      [home, path, runtime],
    ],
    ["nested", [home, runtime, notify], undefined, false, [home, runtime]],
  ] as const) {
    const serviceManager = systemdManagerOf(Object.fromEntries(env));
    const config = loadWith({ finding: { kind: "none" } }, env, { found, serviceManager });
    expect(serviceManager.isManaged, label).toBe(managed);
    expect(config.isManaged, label).toBe(managed);
    expect(config.userBus.xdgRuntimeDir, label).toBe(runtime[1]);
    expect(config.systemdCommandEnv, label).toEqual(Object.fromEntries(commands));
  }
});
