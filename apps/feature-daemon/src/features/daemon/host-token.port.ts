import type { Result } from "#kernel/result.ts";

export interface HostTokenWriteFailure {
  /** Which file was not written, and why. */
  readonly reason: string;
}

/**
 * Mints this run's host token and writes it where the attach app reads it (`Main.kt:1360`), and
 * then each configured role's beside it (17-evaluation-layer.md section 2.3). The name is the
 * legacy's, kept because the daemon machine's table names the effect.
 */
export interface HostTokenWriter {
  write(): Result<void, HostTokenWriteFailure>;
}
