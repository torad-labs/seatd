import type { LogFields, Logger } from "#kernel/logger.port.ts";

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = { info: 0, warn: 1, error: 2 };

/** The keys every line carries, and the name a field that collides with one is written under. */
const RESERVED_KEY_RENAMES: ReadonlyMap<string, string> = new Map([
  ["time", "fieldTime"],
  ["level", "fieldLevel"],
  ["message", "fieldMessage"],
]);

/** Errors, bigints and causes would otherwise vanish from, or break, `JSON.stringify`. */
function describeValue(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack, cause: value.cause };
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

function entryOf(options: {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields: LogFields | undefined;
}): Record<string, unknown> {
  const entries: [string, unknown][] = [
    ["time", new Date().toISOString()],
    ["level", options.level],
    ["message", options.message],
  ];
  for (const [key, value] of Object.entries(options.fields ?? {})) {
    entries.push([RESERVED_KEY_RENAMES.get(key) ?? key, value]);
  }
  // fromEntries defines own properties, so a field named `__proto__` stays a plain key.
  return Object.fromEntries(entries);
}

function serialize(options: {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields: LogFields | undefined;
}): string {
  try {
    return JSON.stringify(entryOf(options), describeValue);
  } catch (error) {
    // A circular field must not cost the line. The message and level still say what happened.
    return JSON.stringify({
      time: new Date().toISOString(),
      level: options.level,
      message: options.message,
      loggingError: String(error),
    });
  }
}

const EXPECTED_CLOSED_SINK_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "EBADF",
  // A terminal whose other end closed, as a seat's does when the seat a daemon was started in ends.
  "EIO",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
]);

function isClosedSinkError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    EXPECTED_CLOSED_SINK_CODES.has(error.code)
  );
}

export type LogLevel = "info" | "warn" | "error";

export interface JsonLoggerDeps {
  /** Where the lines go. `Bun.stderr` in production. */
  readonly sink: Bun.BunFile;
  /** The lowest level written. */
  readonly level: LogLevel;
  /** Optional observer invoked when writing or flushing the sink fails. */
  onSinkError?(error: unknown): void;
}

/**
 * The real `Logger`: one JSON object per line, `{"time","level","message", ...fields}`, flushed
 * as it is written. A write that fails is dropped, because a daemon whose stderr has closed has no
 * other place to say so and must keep running.
 */
export function createJsonLogger(deps: JsonLoggerDeps): Logger {
  const writer = deps.sink.writer();
  const threshold = LEVEL_RANK[deps.level];
  let isSinkClosed = false;

  function onSinkFailure(error: unknown): void {
    // Lines already on their way when the sink closed each fail with it; the first said so.
    if (isSinkClosed) {
      return;
    }
    if (isClosedSinkError(error)) {
      isSinkClosed = true;
    }
    deps.onSinkError?.(error);
  }

  /**
   * Hears the failure of a write or a flush that answers later. Each has its own promise, and one left unheard is an
   * unhandled rejection, which the daemon logs: a line that fails would write another, without end.
   */
  function hear(answered: number | Promise<number>): void {
    if (answered instanceof Promise) {
      void answered.catch(onSinkFailure);
    }
  }

  function log(level: LogLevel, message: string, fields: LogFields | undefined): void {
    if (isSinkClosed || LEVEL_RANK[level] < threshold) {
      return;
    }
    try {
      hear(writer.write(`${serialize({ level, message, fields })}\n`));
      hear(writer.flush());
    } catch (error) {
      // See above: the sink is gone, and there is nowhere to report it unless an observer is attached.
      onSinkFailure(error);
    }
  }

  return {
    info(message: string, fields?: LogFields): void {
      log("info", message, fields);
    },
    warn(message: string, fields?: LogFields): void {
      log("warn", message, fields);
    },
    error(message: string, fields?: LogFields): void {
      log("error", message, fields);
    },
  };
}
