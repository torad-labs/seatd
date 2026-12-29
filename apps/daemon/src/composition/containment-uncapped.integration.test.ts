import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createCryptoIdSource } from "@seatd/host/crypto-id-source.adapter";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { installScript, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { absolute } from "#kernel/_seat-names.ts";
import { configOf } from "./_uncapped-config.ts";
import {
  type ContainmentPlan,
  containmentOf,
  planContainment,
  resolveContainmentHost,
} from "./containment.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { platformHost, seatReaderHost } from "./platform.ts";

/*
 * Linux without systemd + SEATD_ALLOW_UNCAPPED=1 (issue #57): verifies startup probing, controlEnv propagation,
 * containment planning, host membership alignment, and seat-reader host selection across all container layouts.
 */

const TEST_TIMEOUT_MS = 30_000;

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

const rootDir = absolute("/tmp/seatd-plan-test");
function linuxPlan(config: DaemonConfig, directory: string): Promise<ContainmentPlan> {
  return planContainment(config, {
    platform: "linux",
    hasGivenScopes: false,
    systemdBinaryDirectories: [directory],
  });
}

test("uncapped Linux seats fall back to sessions with the failed systemd prerequisite named", async () => {
  const noBus = configOf({ rootDir, isUncappedAllowed: true });
  const runtime = configOf({ rootDir, isUncappedAllowed: true, xdgRuntimeDir: "/run/user/1000" });
  expect(await linuxPlan(noBus, "/nonexistent")).toEqual({
    kind: "session",
    fallbackReason: "systemd-run is not installed",
  });
  expect(await linuxPlan(runtime, "/nonexistent")).toEqual({
    kind: "session",
    fallbackReason: "systemd-run is not installed",
  });
  expect(await linuxPlan(runtime, systemdRunOnlyDir)).toEqual({
    kind: "session",
    fallbackReason: "systemctl is not installed beside systemd-run",
  });
  expect(await linuxPlan(noBus, workingSystemdDir)).toMatchObject({
    kind: "session",
    fallbackReason: expect.stringContaining("XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS"),
  });
  expect(await linuxPlan(runtime, brokenUserManagerDir)).toMatchObject({
    kind: "session",
    fallbackReason: expect.stringContaining("Failed to connect to bus"),
  });
});

test("a reachable user bus or mandatory caps keeps systemd containment", async () => {
  const runtime = configOf({ rootDir, isUncappedAllowed: true, xdgRuntimeDir: "/run/user/1000" });
  expect(await linuxPlan(runtime, workingSystemdDir)).toEqual({ kind: "systemd" });
  const systemdCommandEnv = Object.fromEntries([["XDG_RUNTIME_DIR", "/run/user/4242"]]);
  expect(await linuxPlan({ ...runtime, systemdCommandEnv }, envCheckingSystemdDir)).toEqual({
    kind: "systemd",
  });
  const synthesizedConfig = configOf({
    rootDir,
    isUncappedAllowed: true,
    fallbackRuntimeDir: "/run/user/4242",
  });
  expect(await linuxPlan(synthesizedConfig, envCheckingSystemdDir)).toEqual({ kind: "systemd" });
  const dbusConfig = configOf({
    rootDir,
    isUncappedAllowed: true,
    dbusSessionBusAddress: "unix:path=/run/user/1000/bus",
  });
  expect(await linuxPlan(dbusConfig, workingSystemdDir)).toEqual({ kind: "systemd" });
  const cappedConfig = configOf({ rootDir, isUncappedAllowed: false });
  expect(await linuxPlan(cappedConfig, "/nonexistent")).toEqual({ kind: "systemd" });
});

test("a Linux session fallback aligns containment and reader membership and warns about missing caps", async () => {
  const config = configOf({ rootDir, isUncappedAllowed: true });
  const resolved = await resolveContainmentHost(config, {
    host: { ...platformHost(), platform: "linux" as const },
    systemdBinaryDirectories: ["/nonexistent"],
  });
  expect(resolved.plan).toEqual({ kind: "session", fallbackReason: "systemd-run is not installed" });
  expect(resolved.host.membership.canLeave).toBe(true);

  const logger = createMemoryLogger();
  const containment = containmentOf(config, {
    host: resolved.host,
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
  expect(seatReaderHost("session").membership.canLeave).toBe(true);
});
