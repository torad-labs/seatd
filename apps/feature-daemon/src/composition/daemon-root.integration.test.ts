import { describe, expect, test } from "bun:test";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import { createJsonLogger } from "#adapters/json-logger/json-logger.adapter.ts";
import { ROOT_REFUSED_EXIT } from "#features/daemon/daemon.types.ts";
import { nextPumpLook, pumpFailureFields } from "#features/messaging/messaging-pump.service.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { buildBase } from "./daemon-base.ts";
import { type DaemonConfig, loadDaemonConfig } from "./daemon-config.ts";
import { refusedExitOf } from "./daemon-root.ts";
import { reloadWithMaps } from "./model-switch-wiring.ts";
import { platformHost } from "./platform.ts";

/** How many of a failed cycle's row errors its line names at most. */
const LOGGED_ROW_ERRORS = 5;
/** More row errors than a line names, so the cut shows. */
const ROW_ERRORS_IN_A_CYCLE = 8;
/** A count of cycles that failed in a row, one past the first two, and the count the next failure makes. */
const FAILURES_BEFORE_THE_THIRD = 2;
const THIRD_FAILURE_IN_A_ROW = 3;
/** The wait after each of the first failures in a row that could not read the outbox, and the ceiling it stops at. */
const WAIT_AFTER_FIRST_FAILURE_MS = 2000;
const WAIT_AFTER_SECOND_FAILURE_MS = 4000;
const WAIT_AFTER_THIRD_FAILURE_MS = 8000;
const BACKOFF_CEILING_MS = 10_000;
/** Cycles run in a row, enough for the wait to reach its ceiling and stay there. */
const CYCLES_TO_THE_CEILING = 5;

/** Each test owns its log file and removes it itself. */
async function withLogFile(run: (file: Bun.BunFile) => Promise<void>): Promise<void> {
  const file = Bun.file(`/tmp/seatd-daemon-root-${crypto.randomUUID()}.log`);
  try {
    await run(file);
  } finally {
    if (await file.exists()) {
      await file.delete();
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object a value is, or a failure naming what it was instead. */
function recordOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`expected a JSON object, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** The JSON objects a value is a list of, or a failure naming what it was instead. */
function recordsOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a list of JSON objects, got ${JSON.stringify(value)}`);
  }
  return value.map(recordOf);
}

/** Every line written, each parsed as the JSON object the logger writes. */
async function linesOf(file: Bun.BunFile): Promise<readonly Record<string, unknown>[]> {
  return (await file.text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => recordOf(JSON.parse(line)));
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

describe("the pump backs off only when a cycle could not read the outbox", () => {
  test("rows that could not advance keep the one-second cadence, however many cycles in a row", () => {
    const rows = new AggregateError(
      [new Error("modal probe failed on builder-a")],
      "1 deliveries could not advance",
    );

    expect(nextPumpLook(0, rows)).toEqual({ consecutiveFailures: 0, retryInMs: 1000 });
    expect(nextPumpLook(THIRD_FAILURE_IN_A_ROW, rows)).toEqual({ consecutiveFailures: 0, retryInMs: 1000 });
  });

  test("an outbox that cannot be read doubles the wait each cycle in a row, up to ten seconds", () => {
    const unreadable = new Error("no such table: message_outbox");

    const waits = Array.from(
      { length: CYCLES_TO_THE_CEILING },
      (_, previous) => nextPumpLook(previous, unreadable).retryInMs,
    );

    expect(waits).toEqual([
      WAIT_AFTER_FIRST_FAILURE_MS,
      WAIT_AFTER_SECOND_FAILURE_MS,
      WAIT_AFTER_THIRD_FAILURE_MS,
      BACKOFF_CEILING_MS,
      BACKOFF_CEILING_MS,
    ]);
    expect(nextPumpLook(FAILURES_BEFORE_THE_THIRD, unreadable).consecutiveFailures).toBe(
      THIRD_FAILURE_IN_A_ROW,
    );
  });
});

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`not absolute: ${raw}`);
  }
  return parsed.value;
}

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
    serviceManager: { isManaged: false, ownVariables: [] },
    socketPathBytes: 108,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => undefined,
  });
}

describe("single-instance lease precedes SQLite migrations", () => {
  test("a held lease refuses startup before opening or creating seatd.db", async () => {
    const rootDir = absolute(`/tmp/seatd-lease-before-db-${crypto.randomUUID()}`);
    const host = platformHost();
    const config = configAt(rootDir, host);
    const lease = createSocketLeaseMemory();
    const first = await lease.acquire(config.socketPath);
    if (!first.ok) {
      throw new Error(first.error.detail);
    }
    const logger = createMemoryLogger();
    await using stack = new AsyncDisposableStack();
    try {
      const built = await buildBase(config, {
        edges: {
          host: { ...host, lease, service: createHostServiceMemory() },
          screenEngines: createMemoryScreenEngineFactory(),
          storage: "sqlite",
          logger,
        },
        stack,
      });
      expect(built.ok).toBe(false);
      expect(await Bun.file(config.databasePath).exists()).toBe(false);
      expect(logger.errors()).toContain("socket lease refused");
    } finally {
      await first.value[Symbol.asyncDispose]();
      Bun.spawnSync(["rm", "-rf", rootDir]);
    }
  });
});

/** A folder anyone may read, as another program's root may be; the daemon makes its own 0700. */
const OPEN_FOLDER_MODE = 0o755;
const OWNER_ONLY_FOLDER_MODE = 0o700;
const PERMISSION_BITS = 0o777;

/** The permission bits of the folder at `path`. */
async function folderModeOf(path: string): Promise<number> {
  return (await Bun.file(path).stat()).mode & PERMISSION_BITS;
}

describe("the root folder's mode follows the lease", () => {
  for (const { isAnswered, isBuilt, mode } of [
    { isAnswered: true, isBuilt: false, mode: OPEN_FOLDER_MODE },
    { isAnswered: false, isBuilt: true, mode: OWNER_ONLY_FOLDER_MODE },
  ]) {
    test(`a root folder that is there is made owner-only only once its lease is taken (another program answers: ${isAnswered})`, async () => {
      const rootDir = absolute(`/tmp/seatd-lease-before-mode-${crypto.randomUUID()}`);
      Bun.spawnSync(["mkdir", "-m", OPEN_FOLDER_MODE.toString(8), rootDir]);
      const host = platformHost();
      const config = configAt(rootDir, host);
      const lease = createSocketLeaseMemory();
      if (isAnswered) {
        lease.place(config.socketPath, "listening");
      }
      await using stack = new AsyncDisposableStack();
      try {
        const built = await buildBase(config, {
          edges: {
            host: { ...host, lease, service: createHostServiceMemory() },
            screenEngines: createMemoryScreenEngineFactory(),
            storage: "memory",
            logger: createMemoryLogger(),
          },
          stack,
        });

        expect(built.ok).toBe(isBuilt);
        expect(await folderModeOf(rootDir)).toBe(mode);
      } finally {
        Bun.spawnSync(["rm", "-rf", rootDir]);
      }
    });
  }
});

describe("the code a refused start exits with", () => {
  const unmanaged = { isManaged: false };
  const managed = { isManaged: true };
  test.each([
    ["held", "linux", managed, 1],
    ["held", "darwin", managed, 1],
    ["livePeer", "linux", unmanaged, ROOT_REFUSED_EXIT],
    ["livePeer", "linux", managed, ROOT_REFUSED_EXIT],
    ["foreignOwner", "darwin", unmanaged, ROOT_REFUSED_EXIT],
    ["notASocket", "darwin", managed, 0],
    ["livePeer", "darwin", managed, 0],
    ["tooLong", "linux", managed, 1],
    ["unreadable", "darwin", managed, 1],
  ] as const)("%s on %s (%o) exits %d", (reason, platform, service, code) => {
    expect(refusedExitOf({ reason, detail: "" }, { platform, service })).toBe(code);
  });
});

describe("single-instance lease release on startup teardown", () => {
  test("when startup holds the lease, disposing stack releases it so the next start succeeds", async () => {
    const rootDir = absolute(`/tmp/seatd-lease-release-${crypto.randomUUID()}`);
    const host = platformHost();
    const config = configAt(rootDir, host);
    const lease = createSocketLeaseMemory();
    const logger = createMemoryLogger();
    try {
      const stack = new AsyncDisposableStack();
      const built = await buildBase(config, {
        edges: {
          host: { ...host, lease, service: createHostServiceMemory() },
          screenEngines: createMemoryScreenEngineFactory(),
          storage: "sqlite",
          logger,
        },
        stack,
      });
      expect(built.ok).toBe(true);
      expect(lease.isHeld(config.socketPath)).toBe(true);
      await stack.disposeAsync();
      expect(lease.isHeld(config.socketPath)).toBe(false);
    } finally {
      Bun.spawnSync(["rm", "-rf", rootDir]);
    }
  });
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
        { logger },
      ),
    ).resolves.toBeUndefined();
    expect(logger.errors()).toEqual([
      "reloading harness profiles on SIGHUP failed",
      "refreshing model switch maps on SIGHUP failed",
    ]);
  });
});
