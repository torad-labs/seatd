/*
 * `agy` compacts its own context each time it fills, and keeps a summary of what it dropped. These are that event
 * as the transcript watcher reads it and as the Claude transcript records it.
 */

/** One compaction read from `agy`'s transcript: `preTokens` is what `agy` held before it. */
interface CheckpointStep {
  readonly kind: "checkpoint";
  readonly stepIndex?: number | undefined;
  readonly summary: string;
  /** `transcript.jsonl` cut the summary short; the whole of it is in `transcript_full.jsonl`. */
  readonly isTruncated: boolean;
  readonly preTokens: number;
  /** When `agy` began compacting, by its own clock; what the bridge drew before it belongs before the boundary. */
  readonly createdAtMs: number | undefined;
}

interface Compaction {
  readonly summary: string;
  readonly preTokens: number;
  readonly createdAtMs: number | undefined;
}

export type { CheckpointStep, Compaction };
