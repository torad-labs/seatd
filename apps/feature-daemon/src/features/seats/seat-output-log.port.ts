import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Result } from "#kernel/result.ts";

/** Why an output log could not be opened or written: the file system's words. */
export interface OutputLogFailure {
  readonly reason: string;
}

/** One output log: append retains the permitted prefix of each next chunk, without stopping its PTY stream. */
export interface OutputLogSink {
  readonly path: AbsolutePath;
  append(chunk: Uint8Array): Result<void, OutputLogFailure>;
  close(): void;
}

/**
 * Where a seat's output is copied, as `tmux pipe-pane -O 'cat >> file'` copies a pane's: a file opened for
 * append, created owner-only when missing, and never truncated (05-ports.md, Seats).
 */
export interface SeatOutputLogs {
  open(path: AbsolutePath, maxBytes?: number): Result<OutputLogSink, OutputLogFailure>;
}
