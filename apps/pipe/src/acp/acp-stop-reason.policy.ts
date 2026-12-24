/*
 * How a stopped turn ends, said once for every program that ends one: a turn `agy` or Codex stopped (`endPromptTurn`,
 * `resultFrame`), a message a Stop reached before any program ran it (`acp-stop-unsent.service.ts`,
 * `codex-stop.service.ts`), and a message the launcher holds while a model switch waits for its answer
 * (`pipe-held-stop.policy.ts`).
 *
 * Claude Code ends a turn the person stopped with an error result: subtype `error_during_execution`, `is_error` true,
 * `errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"]`, and `terminal_reason`
 * `aborted_tools` when a tool call was cut and `aborted_streaming` otherwise (recorded from Claude Code 2.1.355).
 * Claude Desktop reads both. By `terminal_reason`, a side session's ending is "stopped" rather than "finished", and the
 * messages queued behind a stopped turn are not held back as they are behind a failed one. By `errors`, the session is
 * not marked as failed: an error that starts with `[ede_diagnostic]` stands for the stop, and a program's own error
 * beside it still counts as a failure, but for a few texts Desktop knows to be harmless. A success result told Desktop
 * the stopped turn had finished (#90). `stop_reason` keeps `agy`'s own `cancelled`, which Desktop does not read and
 * which says, in the result itself, why the turn ended.
 */

/** `agy`'s stop reason for a turn it stopped, and the one a stopped turn's result carries. */
const STOPPED_REASON = "cancelled";

/** The error of a stopped turn's result, with the mark by which Desktop tells a stop from a failure. */
const STOPPED_ERROR = "[ede_diagnostic] interrupted";

/** What an earlier Claude Code named an interrupted turn's error (the recorded Desktop session's second turn). */
const INTERRUPTED_ERROR = "interrupted";

const STOPPED_TERMINAL_REASONS = ["aborted_tools", "aborted_streaming"] as const;

type StoppedTerminalReason = (typeof STOPPED_TERMINAL_REASONS)[number];

/** The same reasons, for telling whether a result read from the wire carries one. */
const STOPPED_TERMINAL_REASON_SET: ReadonlySet<unknown> = new Set(STOPPED_TERMINAL_REASONS);

interface StoppedResultFields {
  readonly subtype: "error_during_execution";
  readonly isError: true;
  readonly errors: readonly string[];
  readonly terminalReason: StoppedTerminalReason;
  readonly stopReason: typeof STOPPED_REASON;
}

/**
 * The fields of a stopped turn's result. `error`, when a program gave the stopped turn one, follows the interruption;
 * `isToolCut` is whether a tool call the turn started was still running when it stopped.
 */
function stoppedResultFieldsOf(options: {
  readonly error: string | undefined;
  readonly isToolCut: boolean;
}): StoppedResultFields {
  const errors = [STOPPED_ERROR];
  if (options.error !== undefined && options.error.length > 0) {
    errors.push(options.error);
  }
  let terminalReason: StoppedTerminalReason = "aborted_streaming";
  if (options.isToolCut) {
    terminalReason = "aborted_tools";
  }
  return {
    subtype: "error_during_execution",
    isError: true,
    errors,
    terminalReason,
    stopReason: STOPPED_REASON,
  };
}

/** Whether a `result` line says its turn was stopped, as `stoppedResultFieldsOf` ends one. */
function isStoppedResult(line: Readonly<Record<string, unknown>>): boolean {
  const { errors } = line;
  return (
    line.subtype === "error_during_execution" &&
    line.is_error === true &&
    line.stop_reason === STOPPED_REASON &&
    STOPPED_TERMINAL_REASON_SET.has(line.terminal_reason) &&
    Array.isArray(errors) &&
    errors[0] === STOPPED_ERROR
  );
}

/** Whether a `result` line ends a turn somebody stopped, whichever program wrote it: Claude Code's has no `stop_reason`. */
function isInterruptedResult(line: Readonly<Record<string, unknown>>): boolean {
  const { errors } = line;
  return (
    line.subtype === "error_during_execution" &&
    (STOPPED_TERMINAL_REASON_SET.has(line.terminal_reason) ||
      (Array.isArray(errors) && errors[0] === INTERRUPTED_ERROR))
  );
}

export { isInterruptedResult, isStoppedResult, STOPPED_REASON, stoppedResultFieldsOf };
