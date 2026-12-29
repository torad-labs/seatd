import { describe, expect, test } from "bun:test";
import { linesOf, withLogFile } from "@seatd/host/_log-file";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { createJsonLogger } from "@seatd/host/json-logger.adapter";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import { pumpFailureFields } from "#features/messaging/messaging-pump.service.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import { absolute } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import { buildBase } from "./daemon-base.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";
import { reloadWithMaps } from "./model-switch-wiring.ts";
import { platformHost } from "./platform.ts";

/** How many of a failed cycle's row errors its line names at most. */
const LOGGED_ROW_ERRORS = 5;
/** More row errors than a line names, so the cut shows. */
const ROW_ERRORS_IN_A_CYCLE = 8;

/** The JSON object a value is, or a failure naming what it was instead. */
function recordOf(value: unknown): Readonly<Record<string, unknown>> {
  if (!isJsonRecord(value)) {
    throw new Error(`expected a JSON object, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** The JSON objects a value is a list of, or a failure naming what it was instead. */
function recordsOf(value: unknown): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a list of JSON objects, got ${JSON.stringify(value)}`);
  }
  return value.map(recordOf);
}

describe("a failed messaging pump cycle is logged whole", () => {
  test("the aggregate and each row error keep their stacks and causes on the line", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      const rowError = new Error("outbox row 7 could not be written", { cause: new Error("SQLITE_BUSY") });
      const cycle = new AggregateError([rowError, new TypeError("bad row 9")], "2 rows failed");

      logger.error("messaging pump cycle failed; looking again later", pumpFailureFields(cycle));

      const lines = await linesOf(file);
      expect(lines).toHaveLength(1);
      const [line = {}] = lines;
      const error = recordOf(line.error);
      expect(error).toMatchObject({ name: "AggregateError", message: "2 rows failed" });
      expect(typeof error.stack).toBe("string");
      const causes = recordsOf(line.causes);
      expect(causes.map((cause) => cause.message)).toEqual([
        "outbox row 7 could not be written",
        "bad row 9",
      ]);
      expect(causes.every((cause) => typeof cause.stack === "string")).toBe(true);
      expect(causes[0]?.cause).toMatchObject({ name: "Error", message: "SQLITE_BUSY" });
    });
  });

  test("at most five row errors are written, and a plain error is written with its stack and no causes", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      const rows = Array.from(
        { length: ROW_ERRORS_IN_A_CYCLE },
        (_, index) => new Error(`row ${index} failed`),
      );

      logger.error(
        "messaging pump cycle failed; looking again later",
        pumpFailureFields(new AggregateError(rows, `${ROW_ERRORS_IN_A_CYCLE} rows failed`)),
      );
      logger.warn(
        "messaging pump ended with an error during teardown",
        pumpFailureFields(new Error("closed")),
      );

      const [cycle = {}, teardown = {}] = await linesOf(file);
      expect(cycle.causes).toHaveLength(LOGGED_ROW_ERRORS);
      const closed = recordOf(teardown.error);
      expect(closed).toMatchObject({ name: "Error", message: "closed" });
      expect(typeof closed.stack).toBe("string");
      expect(teardown.causes).toEqual([]);
    });
  });
});

function configAt(rootDir: AbsolutePath, host: ReturnType<typeof platformHost>): DaemonConfig {
  return loadDaemonConfig({
    env: Object.fromEntries([
      ["SEATD_ROOT", rootDir],
      ["HOME", rootDir],
    ]),
    pid: process.pid,
    cwd: rootDir,
    execPath: process.execPath,
    hostMemoryBytes: host.machine.memoryBytes(),
    socketPathBytes: 108,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => undefined,
  });
}

/** A folder anyone may read, as another program's root may be; the daemon makes its own owner-only. */
const OPEN_FOLDER_MODE = "755";
const PERMISSION_BITS = 0o777;
const OCTAL = 8;

/** The permission bits of the folder at `path`, in octal. */
async function folderModeOf(path: string): Promise<string> {
  return ((await Bun.file(path).stat()).mode % (PERMISSION_BITS + 1)).toString(OCTAL);
}

test("the lease guards SQLite creation and is reusable after startup teardown", async () => {
  const rootDir = absolute(`/tmp/seatd-lease-before-db-${crypto.randomUUID()}`);
  Bun.spawnSync(["mkdir", "-m", OPEN_FOLDER_MODE, rootDir]);
  const host = platformHost();
  const config = configAt(rootDir, host);
  const lease = createSocketLeaseMemory();
  const logger = createMemoryLogger();
  const edges = {
    host: { ...host, lease, service: createHostServiceMemory() },
    screenEngines: createMemoryScreenEngineFactory(),
    storage: "sqlite" as const,
    logger,
  };
  try {
    const first = await lease.acquire(config.socketPath);
    if (!first.ok) {
      throw new Error(first.error.detail);
    }
    try {
      await using stack = new AsyncDisposableStack();
      expect((await buildBase(config, { edges, stack })).ok).toBe(false);
      expect(await Bun.file(config.databasePath).exists()).toBe(false);
      expect(logger.errors()).toContain("socket lease refused");
      expect(await folderModeOf(rootDir)).toBe(OPEN_FOLDER_MODE);
    } finally {
      await first.value[Symbol.asyncDispose]();
    }

    await using stack = new AsyncDisposableStack();
    expect((await buildBase(config, { edges, stack })).ok).toBe(true);
    expect(lease.isHeld(config.socketPath)).toBe(true);
    expect(await Bun.file(config.databasePath).exists()).toBe(true);
    expect(await folderModeOf(rootDir)).toBe("700");
    await stack.disposeAsync();
    expect(lease.isHeld(config.socketPath)).toBe(false);
  } finally {
    Bun.spawnSync(["rm", "-rf", rootDir]);
  }
});

describe("SIGHUP model switch reload isolation", () => {
  test("reload and map refresh throws are caught and logged without rejecting", async () => {
    const logger = createMemoryLogger();
    await expect(
      reloadWithMaps(
        () => Promise.reject(new Error("profiles read failed")),
        {
          refresh: () => {
            throw new Error("harness map corrupt");
          },
          planSwitchesOf: () => ({ modelSwitch: undefined, modelSwitches: undefined }),
          describe: () => [],
        },
        logger,
      ),
    ).resolves.toBeUndefined();
    expect(logger.errors()).toEqual([
      "reloading harness profiles on SIGHUP failed",
      "refreshing model switch maps on SIGHUP failed",
    ]);
  });
});
