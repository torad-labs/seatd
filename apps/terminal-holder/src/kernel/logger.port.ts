/** The structured fields one log line carries beside its message. */
export type LogFields = Readonly<Record<string, unknown>>;

/** Structured logging. The json-logger adapter writes one JSON line per call to stderr. */
export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}
