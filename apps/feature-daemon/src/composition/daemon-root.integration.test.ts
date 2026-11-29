import { describe, expect, test } from "bun:test";
import { createJsonLogger } from "#adapters/json-logger/json-logger.adapter.ts";
import { nextPumpLook, pumpFailureFields } from "#features/messaging/messaging-pump.service.ts";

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
