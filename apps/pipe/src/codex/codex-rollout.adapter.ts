import { isExpectedFsError } from "../acp/acp-error.policy.ts";

/*
 * Reads the end of a Codex rollout file (`~/.codex/sessions/.../rollout-*.jsonl`), where the compaction Codex just
 * wrote is. Rollouts grow to hundreds of megabytes, so only their end is read; a line it cuts is skipped.
 */

const ROLLOUT_TAIL_BYTES = 16_777_216;

/** The last 16 MiB of a rollout file, or undefined when it cannot be read. */
async function readCodexRolloutTail(path: string): Promise<string | undefined> {
  const file = Bun.file(path);
  try {
    if (!(await file.exists())) {
      return undefined;
    }
    return await file.slice(Math.max(0, file.size - ROLLOUT_TAIL_BYTES)).text();
  } catch (error: unknown) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

export { readCodexRolloutTail };
