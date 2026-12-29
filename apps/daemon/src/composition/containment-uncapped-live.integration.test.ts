import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import { createShutdownSignalsMemory } from "#features/daemon/shutdown-signals.memory.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import { absolute } from "#kernel/_seat-names.ts";
import { configOf } from "./_uncapped-config.ts";
import { createDaemonRoot } from "./daemon-root.ts";
import { platformHost } from "./platform.ts";

/*
 * Live Linux daemon tests for issue #57: proves `seatd start`, screen output capture, session usage reading, and
 * honest group-cap refusal on Linux without systemd when `SEATD_ALLOW_UNCAPPED=1` is set, and refusal when it is not.
 */

const TEST_TIMEOUT_MS = 30_000;
const SOCKET_WAIT_MS = 5000;
const SCREEN_WAIT_MS = 5000;
const POLL_MS = 25;

setDefaultTimeout(TEST_TIMEOUT_MS);

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await Bun.file(path).exists()) {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function waitForScreenText(client: SeatdClient, seat: string, expected: string): Promise<string> {
  const deadline = Date.now() + SCREEN_WAIT_MS;
  let last = "";
  while (Date.now() < deadline) {
    const read = await client.readScreen(seat);
    if (read.ok && "frame" in read.value) {
      last = read.value.frame;
      if (last.includes(expected)) {
        return last;
      }
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`screen for '${seat}' never showed '${expected}'; last screen: ${JSON.stringify(last)}`);
}

/** Runs a daemon on this host as one with no systemd-run installed. */
async function withDaemon(
  options: { readonly isUncappedAllowed: boolean },
  run: (client: SeatdClient) => Promise<void>,
): Promise<void> {
  const rootDir = absolute(`/tmp/seatd-uncapped-${crypto.randomUUID()}`);
  const host = platformHost();
  const config = configOf({ rootDir, isUncappedAllowed: options.isUncappedAllowed });
  const signals = createShutdownSignalsMemory();
  try {
    await using root = await createDaemonRoot(config, {
      host: { ...host, lease: createSocketLeaseMemory(), service: createHostServiceMemory() },
      screenEngines: createMemoryScreenEngineFactory(),
      storage: "memory",
      signals,
      logger: createMemoryLogger(),
      systemdBinaryDirectories: ["/nonexistent"],
    });
    const exited = root.run();
    await waitForFile(config.hostTokenPath, SOCKET_WAIT_MS);
    const token = (await Bun.file(config.hostTokenPath).text()).trim();
    const opened = await createSeatdClient({ socketPath: config.socketPath, token });
    if (!opened.ok) {
      signals.raise("SIGTERM");
      await exited;
      throw new Error(`client failed to connect: ${JSON.stringify(opened.error)}`);
    }
    try {
      await run(opened.value);
    } finally {
      opened.value.close();
      signals.raise("SIGTERM");
    }
    await exited;
  } finally {
    Bun.spawnSync(["rm", "-rf", rootDir]);
  }
}

testsOn("linux", () => {
  describe("live Linux daemon without systemd", () => {
    test("starts a seat with SEATD_ALLOW_UNCAPPED=1 when systemd-run is absent, reads output/usage, and refuses group caps", async () => {
      await withDaemon({ isUncappedAllowed: true }, async (client) => {
        const started = await client.start({
          seat: "t1",
          provider: "/bin/sh",
          workDir: "/tmp",
          extraArgs: ["-c", "echo UNCAPPED_OK; sleep 5"],
        });
        expect(started.ok).toBe(true);
        expect(await waitForScreenText(client, "t1", "UNCAPPED_OK")).toContain("UNCAPPED_OK");
        const usage = await client.seatUsage(["t1"]);
        expect(usage).toMatchObject({
          ok: true,
          value: { seats: [expect.objectContaining({ seat: "t1" })] },
        });
        const capped = await client.groupSet("g1", { memoryMax: "256M" });
        expect(capped).toMatchObject({ ok: false, error: { kind: "refused" } });
        expect((await client.kill("t1")).ok).toBe(true);
      });
    });

    test("refuses start without SEATD_ALLOW_UNCAPPED=1 when systemd-run is absent", async () => {
      await withDaemon({ isUncappedAllowed: false }, async (client) => {
        const refused = await client.start({
          seat: "t1",
          provider: "/bin/sh",
          workDir: "/tmp",
          extraArgs: ["-c", "echo NO"],
        });
        expect(refused).toMatchObject({
          ok: false,
          error: { kind: "refused", reason: expect.stringContaining("SEATD_ALLOW_UNCAPPED=1") },
        });
      });
    });
  });
});
