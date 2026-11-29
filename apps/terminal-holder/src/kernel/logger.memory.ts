import type { LogFields, Logger } from "./logger.port.ts";

/** One recorded line: its level, message and fields. */
export interface MemoryLogLine {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
  readonly fields: LogFields | undefined;
}

/** A logger that records lines in memory instead of writing them anywhere. */
export interface MemoryLogger extends Logger {
  /** Every recorded line, oldest first. */
  lines(): readonly MemoryLogLine[];
  /** Only the messages recorded at error level, oldest first. */
  errors(): readonly string[];
}

/** An in-memory log sink for tests: nothing reaches stderr. */
export function createMemoryLogger(): MemoryLogger {
  const recorded: MemoryLogLine[] = [];
  const record =
    (level: MemoryLogLine["level"]) =>
    (message: string, fields?: LogFields): void => {
      recorded.push({ level, message, fields });
    };
  return {
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    lines: () => recorded,
    errors: () => recorded.filter((line) => line.level === "error").map((line) => line.message),
  };
}
