import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createCryptoIdSource } from "#adapters/crypto-id-source/crypto-id-source.adapter.ts";
import { installScript, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { probeSystemdScopes } from "#adapters/systemd/systemd-scopes-probe.adapter.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { containmentOf, planContainment, resolveContainmentHost } from "./containment.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";
import { platformHost, seatReaderHost } from "./platform.ts";

/*
 * Linux without systemd + SEATD_ALLOW_UNCAPPED=1 (issue #57): verifies startup probing, controlEnv propagation,
 * containment planning, host membership alignment, and seat-reader host selection across all container layouts.
 */

const TEST_TIMEOUT_MS = 30_000;
const SOCKET_PATH_BYTES = 108;
const NO_USER_BUS = { xdgRuntimeDir: undefined, dbusSessionBusAddress: undefined };
const BLANK_USER_BUS = { xdgRuntimeDir: "  ", dbusSessionBusAddress: "" };

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
let workingSystemdDir = "";
let envCheckingSystemdDir = "";
let brokenUserManagerDir = "";
let systemdRunOnlyDir = "";

beforeAll(async () => {
  workingSystemdDir = await scratch.folderWith(["systemd-run", "true"]);
  await installScript(`${workingSystemdDir}/systemctl`, "#!/bin/sh\nexit 0\n");

  envCheckingSystemdDir = await scratch.folderWith(["systemd-run", "true"]);
  await installScript(
    `${envCheckingSystemdDir}/systemctl`,
    '#!/bin/sh\n[ "$XDG_RUNTIME_DIR" = "/run/user/4242" ] && exit 0\necho "missing runtime dir" >&2\nexit 1\n',
  );

  systemdRunOnlyDir = await scratch.folderWith(["systemd-run", "true"]);

  brokenUserManagerDir = await scratch.folderWith(["systemd-run", "true"]);
  await installScript(
    `${brokenUserManagerDir}/systemctl`,
    "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n",
  );
});

afterAll(scratch.removeAll);

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`not absolute: ${raw}`);
  }
  return parsed.value;
}

function configOf(options: {
  readonly rootDir: AbsolutePath;
  readonly isUncappedAllowed: boolean;
  readonly xdgRuntimeDir?: string | undefined;
  readonly dbusSessionBusAddress?: string | undefined;
  readonly fallbackRuntimeDir?: string | undefined;
}): DaemonConfig {
  const entries: [string, string][] = [
    ["SEATD_ROOT", options.rootDir],
    ["HOME", options.rootDir],
    ["SEATD_TERMINAL_HOLDER", "off"],
  ];
  if (options.isUncappedAllowed) {
    entries.push(["SEATD_ALLOW_UNCAPPED", "1"]);
  }
  if (options.xdgRuntimeDir !== undefined) {
    entries.push(["XDG_RUNTIME_DIR", options.xdgRuntimeDir]);
  }
  if (options.dbusSessionBusAddress !== undefined) {
    entries.push(["DBUS_SESSION_BUS_ADDRESS", options.dbusSessionBusAddress]);
  }
  return loadDaemonConfig({
    env: Object.fromEntries(entries),
    pid: process.pid,
    cwd: options.rootDir,
    execPath: process.execPath,
    hostMemoryBytes: undefined,
    serviceManager: { isManaged: false, ownVariables: [] },
    socketPathBytes: SOCKET_PATH_BYTES,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => options.fallbackRuntimeDir,
  });
}

describe("probeSystemdScopes", () => {
  const userBus = { xdgRuntimeDir: "/run/user/1000", dbusSessionBusAddress: undefined };
  const dbusOnly = { xdgRuntimeDir: undefined, dbusSessionBusAddress: "unix:path=/run/user/1000/bus" };

  test("reports unavailable when systemd-run or systemctl is missing", async () => {
    expect(await probeSystemdScopes({ binaryDirectories: ["/nonexistent"], userBus })).toEqual({
      kind: "unavailable",
      reason: "systemd-run is not installed",
    });
    expect(await probeSystemdScopes({ binaryDirectories: [systemdRunOnlyDir], userBus })).toEqual({
      kind: "unavailable",
      reason: "systemctl is not installed beside systemd-run",
    });
  });

  test("reports unavailable when user bus is unnamed, blank, or systemctl --user fails", async () => {
    const unnamed = await probeSystemdScopes({
      binaryDirectories: [workingSystemdDir],
      userBus: NO_USER_BUS,
    });
    expect(unnamed).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS"),
    });
    const blank = await probeSystemdScopes({
      binaryDirectories: [workingSystemdDir],
      userBus: BLANK_USER_BUS,
    });
    expect(blank).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS"),
    });
    const unreachable = await probeSystemdScopes({ binaryDirectories: [brokenUserManagerDir], userBus });
    expect(unreachable).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("Failed to connect to bus"),
    });
  });

  test("reports available with XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS alone, or controlEnv", async () => {
    expect(await probeSystemdScopes({ binaryDirectories: [workingSystemdDir], userBus })).toEqual({
      kind: "available",
    });
    expect(await probeSystemdScopes({ binaryDirectories: [workingSystemdDir], userBus: dbusOnly })).toEqual({
      kind: "available",
    });
    const controlEnv = Object.fromEntries([["XDG_RUNTIME_DIR", "/run/user/4242"]]);
    expect(
      await probeSystemdScopes({ binaryDirectories: [envCheckingSystemdDir], userBus, controlEnv }),
    ).toEqual({ kind: "available" });
  });
});

describe("planContainment on Linux without systemd", () => {
  const rootDir = absolute("/tmp/seatd-plan-test");

  test("falls back to session containment when uncapped is allowed and systemd cannot run", async () => {
    const noBusConfig = configOf({ rootDir, isUncappedAllowed: true });
    expect(
      await planContainment(noBusConfig, {
        platform: "linux",
        hasGivenScopes: false,
        systemdBinaryDirectories: ["/nonexistent"],
      }),
    ).toEqual({ kind: "session", fallbackReason: "systemd-run is not installed" });

    expect(
      await planContainment(noBusConfig, {
        platform: "linux",
        hasGivenScopes: false,
        systemdBinaryDirectories: [workingSystemdDir],
      }),
    ).toMatchObject({
      kind: "session",
      fallbackReason: expect.stringContaining("XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS"),
    });

    const brokenBusConfig = configOf({ rootDir, isUncappedAllowed: true, xdgRuntimeDir: "/tmp/no-systemd" });
    expect(
      await planContainment(brokenBusConfig, {
        platform: "linux",
        hasGivenScopes: false,
        systemdBinaryDirectories: [brokenUserManagerDir],
      }),
    ).toMatchObject({ kind: "session", fallbackReason: expect.stringContaining("Failed to connect to bus") });
  });
});

describe("planContainment keeps systemd when available or uncapped is off", () => {
  const rootDir = absolute("/tmp/seatd-plan-test");

  test("keeps systemd containment when systemd works (including via fallback runtime dir or dbus) or uncapped is off", async () => {
    const synthesizedConfig = configOf({
      rootDir,
      isUncappedAllowed: true,
      fallbackRuntimeDir: "/run/user/4242",
    });
    expect(
      await planContainment(synthesizedConfig, {
        platform: "linux",
        hasGivenScopes: false,
        systemdBinaryDirectories: [envCheckingSystemdDir],
      }),
    ).toEqual({ kind: "systemd" });

    const dbusConfig = configOf({
      rootDir,
      isUncappedAllowed: true,
      dbusSessionBusAddress: "unix:path=/run/user/1000/bus",
    });
    expect(
      await planContainment(dbusConfig, {
        platform: "linux",
        hasGivenScopes: false,
        systemdBinaryDirectories: [workingSystemdDir],
      }),
    ).toEqual({ kind: "systemd" });

    const cappedConfig = configOf({ rootDir, isUncappedAllowed: false });
    expect(
      await planContainment(cappedConfig, {
        platform: "linux",
        hasGivenScopes: false,
        systemdBinaryDirectories: ["/nonexistent"],
      }),
    ).toEqual({ kind: "systemd" });
  });
});

describe("membership alignment and seat-reader host selection", () => {
  const rootDir = absolute("/tmp/seatd-plan-test");

  test("resolveContainmentHost and containmentOf align Linux session membership and log one warning", async () => {
    const baseHost = platformHost();
    const linuxHost = { ...baseHost, platform: "linux" as const };
    const config = configOf({ rootDir, isUncappedAllowed: true });
    const resolved = await resolveContainmentHost(config, {
      host: linuxHost,
      systemdBinaryDirectories: ["/nonexistent"],
    });
    expect(resolved.plan).toEqual({ kind: "session", fallbackReason: "systemd-run is not installed" });
    expect(resolved.host.membership.canLeave).toBe(true);

    const logger = createMemoryLogger();
    const containment = containmentOf(config, {
      host: linuxHost,
      ids: createCryptoIdSource(),
      logger,
      holding: undefined,
      parts: {},
      plan: resolved.plan,
    });
    expect(containment.membership.canLeave).toBe(true);
    expect(containment.scopes.capabilities.enforcedCaps).toEqual([]);
    expect(containment.scopes.capabilities.canLeave).toBe(true);
    expect(logger.lines()).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("SECURITY WARNING: systemd user scopes are unavailable"),
      }),
    );
  });

  test("seatReaderHost switches Linux to session membership when told session containment", () => {
    expect(seatReaderHost("session").membership.canLeave).toBe(true);
  });
});
