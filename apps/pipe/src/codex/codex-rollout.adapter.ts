/*
 * Reads the end of a Codex rollout file (`~/.codex/sessions/.../rollout-*.jsonl`), where the compaction Codex just
 * wrote is. Rollouts grow to hundreds of megabytes, so only their end is read; a line it cuts is skipped.
 */

const ROLLOUT_TAIL_BYTES = 16_777_216;
const ABSENT_ROLLOUT_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EISDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
]);

/** The last 16 MiB of a rollout file, or undefined when it cannot be read. */
async function readCodexRolloutTail(path: string): Promise<string | undefined> {
  const file = Bun.file(path);
  try {
    if (!(await file.exists())) {
      return undefined;
    }
    return await file.slice(Math.max(0, file.size - ROLLOUT_TAIL_BYTES)).text();
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      ABSENT_ROLLOUT_CODES.has(error.code)
    ) {
      return undefined;
    }
    throw error;
  }
}

export { readCodexRolloutTail };
