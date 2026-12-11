import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import { createCryptoIdSource } from "#adapters/crypto-id-source/crypto-id-source.adapter.ts";
import { installScript, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { probeSystemdScopes } from "#adapters/systemd/systemd-scopes-probe.adapter.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { containmentOf, planContainment } from "./containment.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";
import { createDaemonRoot } from "./daemon-root.ts";
import { platformHost } from "./platform.ts";

/*
 * Linux without systemd + SEATD_ALLOW_UNCAPPED=1 (issue #57): verifies startup probing, containment planning, and a
 * live Linux daemon spawning seats under session containment when systemd-run or a systemd --user bus is unavailable.
 */

const TEST_TIMEOUT_MS = 30_000;
const SOCKET_WAIT_MS = 5000;
const SOCKET_POLL_MS = 25;
const SOCKET_PATH_BYTES = 108;
const NO_USER_BUS = { xdgRuntimeDir: undefined, dbusSessionBusAddress: undefined };

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
let workingSystemdDir = "";
let brokenUserManagerDir = "";
let systemdRunOnlyDir = "";

beforeAll(async () => {
  workingSystemdDir = await scratch.folderWith(["systemd-run", "true"], ["systemctl", "true"]);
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
  return loadDaemonConfig({
    env: Object.fromEntries(entries),
    pid: process.pid,
    cwd: options.rootDir,
    execPath: process.execPath,
    hostMemoryBytes: undefined,
    serviceManager: { isManaged: false, ownVariables: [] },
    socketPathBytes: SOCKET_PATH_BYTES,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => undefined,
  });
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await Bun.file(path).exists()) {
      return;
    }
    await Bun.sleep(SOCKET_POLL_MS);
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function withDaemonWithoutSystemd(
  isUncappedAllowed: boolean,
  run: (client: SeatdClient) => Promise<void>,
): Promise<void> {
  const rootDir = absolute(`/tmp/seatd-uncapped-${crypto.randomUUID()}`);
  const host = platformHost();
  const config = configOf({ rootDir, isUncappedAllowed });
  try {
    await using root = await createDaemonRoot(config, {
      host: { ...host, lease: createSocketLeaseMemory(), service: createHostServiceMemory() },
      screenEngines: createMemoryScreenEngineFactory(),
      storage: "memory",
      logger: createMemoryLogger(),
      systemdBinaryDirectories: ["/nonexistent"],
    });
    const exited = root.run();
    await waitForFile(config.hostTokenPath, SOCKET_WAIT_MS);
    const token = (await Bun.file(config.hostTokenPath).text()).trim();
    const opened = await createSeatdClient({ socketPath: config.socketPath, token });
    if (!opened.ok) {
      throw new Error(`client failed to connect: ${JSON.stringify(opened.error)}`);
    }
    try {
      await run(opened.value);
    } finally {
      await opened.value.quiesce();
      opened.value.close();
    }
    await exited;
  } finally {
    Bun.spawnSync(["rm", "-rf", rootDir]);
  }
}

describe("probeSystemdScopes", () => {
  const userBus = { xdgRuntimeDir: "/run/user/1000", dbusSessionBusAddress: undefined };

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

  test("reports unavailable when user bus is unnamed or systemctl --user fails", async () => {
    const unnamed = await probeSystemdScopes({
      binaryDirectories: [workingSystemdDir],
      userBus: NO_USER_BUS,
    });
    expect(unnamed).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS"),
    });
    const unreachable = await probeSystemdScopes({ binaryDirectories: [brokenUserManagerDir], userBus });
    expect(unreachable).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("Failed to connect to bus"),
    });
  });

  test("reports available when systemd-run, systemctl, and a user manager answer", async () => {
    expect(await probeSystemdScopes({ binaryDirectories: [workingSystemdDir], userBus })).toEqual({
      kind: "available",
    });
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

  test("keeps systemd containment when systemd works or when uncapped is not allowed", async () => {
    const uncappedConfig = configOf({ rootDir, isUncappedAllowed: true, xdgRuntimeDir: "/tmp/has-systemd" });
    expect(
      await planContainment(uncappedConfig, {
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

describe("containmentOf fallback reporting", () => {
  const rootDir = absolute("/tmp/seatd-plan-test");

  test("logs one security warning and reports uncapped capabilities on Linux fallback", () => {
    const host = platformHost();
    const config = configOf({ rootDir, isUncappedAllowed: true });
    const logger = createMemoryLogger();
    const containment = containmentOf(config, {
      host: { ...host, platform: "linux" },
      ids: createCryptoIdSource(),
      logger,
      parts: {},
      plan: { kind: "session", fallbackReason: "systemd-run is not installed" },
    });
    expect(containment.scopes.capabilities.enforcedCaps).toEqual([]);
    expect(containment.scopes.capabilities.canLeave).toBe(true);
    expect(logger.lines()).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("SECURITY WARNING: systemd user scopes are unavailable"),
      }),
    );
  });
});

testsOn("linux", () => {
  describe("live Linux daemon without systemd", () => {
    test("spawns a seat with SEATD_ALLOW_UNCAPPED=1 and honestly refuses per-seat memory caps", async () => {
      await withDaemonWithoutSystemd(true, async (client) => {
        const started = await client.spawn({
          seat: "t1",
          provider: "/bin/sh",
          workDir: "/tmp",
          extraArgs: ["-c", "echo UNCAPPED_OK; sleep 0.2"],
        });
        expect(started.ok).toBe(true);
        const capped = await client.groupSet("g1", { memoryMax: "256M" });
        expect(capped).toMatchObject({
          ok: false,
          error: { kind: "refused" },
        });
        await client.kill("t1");
      });
    });

    test("refuses spawn without SEATD_ALLOW_UNCAPPED=1 when systemd-run is absent", async () => {
      await withDaemonWithoutSystemd(false, async (client) => {
        const refused = await client.spawn({
          seat: "t1",
          provider: "/bin/sh",
          workDir: "/tmp",
          extraArgs: ["-c", "echo NO"],
        });
        expect(refused).toMatchObject({
          ok: false,
          error: { kind: "refused", reason: expect.stringContaining("SEAT_CAPACITY_EXHAUSTED") },
        });
      });
    });
  });
});
