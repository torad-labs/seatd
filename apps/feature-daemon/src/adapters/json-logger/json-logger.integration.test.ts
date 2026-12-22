import { describe, expect, test } from "bun:test";
import { createJsonLogger, type LogLevel } from "./json-logger.adapter.ts";

/** Three calls, one per level, in the first test. */
const CALLS = 3;
const ONE_MINUTE_MS = 60_000;

/** Tests in this file run concurrently, so each owns its file and removes it itself. */
async function withLogFile(run: (file: Bun.BunFile) => Promise<void>): Promise<void> {
  const file = Bun.file(`/tmp/seatd-json-logger-${crypto.randomUUID()}.log`);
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

function parseObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`not a JSON object: ${text}`);
  }
  return parsed;
}

async function linesOf(file: Bun.BunFile): Promise<readonly Record<string, unknown>[]> {
  const text = await file.text();
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map(parseObject);
}

async function firstLineOf(file: Bun.BunFile): Promise<Record<string, unknown>> {
  const [line] = await linesOf(file);
  if (line === undefined) {
    throw new Error("no line was written");
  }
  return line;
}

describe("json logger, the lines it writes", () => {
  test("writes one JSON object per line with time, level, message and the fields", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      logger.info("seat spawned", { seat: "eli-7", pid: 4242 });
      logger.warn("capacity near", { live: 48 });
      logger.error("scope stuck");

      const lines = await linesOf(file);
      expect(lines).toHaveLength(CALLS);
      expect(lines[0]).toMatchObject({ level: "info", message: "seat spawned", seat: "eli-7", pid: 4242 });
      expect(lines[1]).toMatchObject({ level: "warn", message: "capacity near", live: 48 });
      expect(lines[2]).toMatchObject({ level: "error", message: "scope stuck" });
      expect(new Date(String(lines[0]?.time)).getTime()).toBeGreaterThan(Date.now() - ONE_MINUTE_MS);
    });
  });

  test("a line is on disk as soon as the call returns", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      logger.info("first");
      expect(await linesOf(file)).toHaveLength(1);
      logger.info("second");
      expect(await linesOf(file)).toHaveLength(2);
    });
  });

  const thresholds: readonly { readonly level: LogLevel; readonly written: readonly string[] }[] = [
    { level: "info", written: ["info", "warn", "error"] },
    { level: "warn", written: ["warn", "error"] },
    { level: "error", written: ["error"] },
  ];
  for (const row of thresholds) {
    test(`at level ${row.level}, ${row.written.join(", ")} are written`, async () => {
      await withLogFile(async (file) => {
        const logger = createJsonLogger({ sink: file, level: row.level });
        logger.info("a");
        logger.warn("b");
        logger.error("c");
        expect((await linesOf(file)).map((line) => line.level)).toEqual([...row.written]);
      });
    });
  }
});

describe("json logger, what a line holds", () => {
  test("a message with a newline stays on one line", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      logger.info("two\nlines", { text: "a\r\nb" });
      const lines = await linesOf(file);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ message: "two\nlines", text: "a\r\nb" });
    });
  });

  test("an error field keeps its name, message and cause", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      logger.error("spawn failed", { error: new TypeError("no such file", { cause: "ENOENT" }) });
      const { error } = await firstLineOf(file);
      if (!isRecord(error)) {
        throw new Error("the line holds no error object");
      }
      expect(error).toMatchObject({ name: "TypeError", message: "no such file", cause: "ENOENT" });
      expect(typeof error.stack).toBe("string");
    });
  });

  test("a bigint field is written as its digits", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      logger.info("bytes", { total: 9_007_199_254_740_993n });
      expect((await linesOf(file))[0]).toMatchObject({ total: "9007199254740993" });
    });
  });

  test("a field cannot overwrite the time, level or message", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      logger.warn("real message", { level: "debug", message: "fake", time: "yesterday" });
      expect((await linesOf(file))[0]).toMatchObject({
        level: "warn",
        message: "real message",
        fieldLevel: "debug",
        fieldMessage: "fake",
        fieldTime: "yesterday",
      });
    });
  });
});

describe("json logger, fields that are not plain", () => {
  test("a field named __proto__ is an ordinary key", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      logger.info("proto", parseObject('{"__proto__": {"isAdmin": true}}'));
      const line = await firstLineOf(file);
      const plain: Record<string, unknown> = {};
      expect(Object.hasOwn(line, "__proto__")).toBe(true);
      expect(plain.isAdmin).toBeUndefined();
    });
  });

  test("a circular field still produces a line that says so", async () => {
    await withLogFile(async (file) => {
      const logger = createJsonLogger({ sink: file, level: "info" });
      const loop: Record<string, unknown> = {};
      loop.self = loop;
      logger.info("cyclic", { loop });
      const [line] = await linesOf(file);
      expect(line).toMatchObject({ level: "info", message: "cyclic" });
      expect(String(line?.loggingError)).toContain("cyclic");
    });
  });
});

/**
 * A sink whose every write fails with `code`, as stderr does once its reader has gone or the disk is full. `attempts`
 * holds each line the logger tried to write.
 */
function failingSink(code: string, attempts: string[]): Bun.BunFile {
  const failure = Object.assign(new Error(`write failed: ${code}`), { code });
  const writer = {
    write: (text: string): number => {
      attempts.push(text);
      throw failure;
    },
    flush: (): number => 0,
  };
  return Object.assign(Bun.file("/dev/null"), { writer: () => writer });
}

describe("json logger, a sink that fails", () => {
  for (const code of ["EPIPE", "EBADF", "EIO", "ECONNRESET", "ERR_STREAM_DESTROYED"]) {
    test(`a sink that is closed (${code}) is tried once: the observer is told, and no later line is written to it`, () => {
      const attempts: string[] = [];
      const told: unknown[] = [];
      const logger = createJsonLogger({
        sink: failingSink(code, attempts),
        level: "info",
        onSinkError: (error: unknown): void => {
          told.push(error);
        },
      });
      logger.info("first");
      logger.warn("second");
      logger.error("third");
      expect(attempts).toHaveLength(1);
      expect(told).toHaveLength(1);
    });
  }

  test("a write that fails for any other reason (a full disk) does not silence the logger: the next line is tried", () => {
    const attempts: string[] = [];
    const told: unknown[] = [];
    const logger = createJsonLogger({
      sink: failingSink("ENOSPC", attempts),
      level: "info",
      onSinkError: (error: unknown): void => {
        told.push(error);
      },
    });
    logger.info("first");
    logger.warn("second");
    expect(attempts).toHaveLength(2);
    expect(told).toHaveLength(2);
  });
});

/** Logs lines to its stderr, a terminal, once that terminal's end hangs it up, and leaves what came of them at argv's path. */
const LOGS_AFTER_HANG_UP = `
  const { createJsonLogger } = await import(process.argv[1]);
  const unhandled = [];
  const told = [];
  process.on("unhandledRejection", (error) => unhandled.push(String(error)));
  const logger = createJsonLogger({ sink: Bun.stderr, level: "info", onSinkError: (error) => told.push(error.code) });
  process.on("SIGHUP", async () => {
    for (const line of ["first", "second", "third"]) {
      logger.info(line);
    }
    await Bun.sleep(50);
    logger.info("later");
    await Bun.sleep(50);
    await Bun.write(process.argv[2], JSON.stringify({ unhandled, told }));
    process.exit(0);
  });
  logger.info("ready");
  setInterval(() => undefined, 1_000_000);
`;

test("lines logged once the terminal under stderr has closed leave no rejection unhandled, and the observer hears once", async () => {
  await withLogFile(async (report) => {
    const logger = Bun.fileURLToPath(new URL("./json-logger.adapter.ts", import.meta.url));
    const ready = Promise.withResolvers<void>();
    const child = Bun.spawn([process.execPath, "--eval", LOGS_AFTER_HANG_UP, logger, String(report.name)], {
      terminal: { cols: 200, rows: 24, data: (): void => ready.resolve() },
    });
    await ready.promise;
    child.terminal?.close();
    await child.exited;
    expect(await report.json()).toEqual({ unhandled: [], told: ["EIO"] });
  });
});
