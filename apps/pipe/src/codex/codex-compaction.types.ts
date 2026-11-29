/*
 * A Codex compaction as the bridge reads it, and the record that keeps one compaction from being written twice.
 */

/** What can be read of one Codex compaction: the user's messages it kept, the reply before it, and when it was. */
interface CodexCompactionSource {
  readonly userMessages: readonly string[];
  readonly lastReply: string | undefined;
  /** When the rollout recorded the compaction, by Codex's clock; undefined when it was not read from the rollout. */
  readonly createdAtMs: number | undefined;
}

/** The last compaction written, and whether this server reports compactions as `contextCompaction` items. */
interface CodexCompactionLog {
  readonly hasItems: boolean;
  readonly lastVia: "item" | "notice" | undefined;
  readonly lastTurnId: string | undefined;
}

export type { CodexCompactionLog, CodexCompactionSource };
