import type { JsonRecord } from "./acp.types.ts";
import type { FrameContext } from "./acp-frames.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { TranscriptOwner } from "./acp-transcript.policy.ts";

/*
 * `agy` compacts its own context and keeps a summary; the Claude transcript of the same conversation has to end
 * there too, or it grows past what any other model can resume or summarize. These are the two lines Claude Code
 * itself writes for a compaction (a `compact_boundary` that starts a new chain, then the summary as the first
 * user message of it) and the frame that tells Claude Desktop the conversation was compacted.
 */

const SUMMARY_HEADER =
  "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n";

interface CompactionInput {
  readonly owner: TranscriptOwner;
  /** The last line before the compaction, which the boundary names without chaining to it. */
  readonly previousUuid: string | null;
  readonly boundaryUuid: string;
  readonly summaryUuid: string;
  readonly timestamp: string;
  readonly summary: string;
  readonly preTokens: number;
}

function ownerFieldsOf(owner: TranscriptOwner): JsonRecord {
  return {
    userType: "external",
    cwd: owner.cwd,
    sessionId: owner.sessionId,
    version: owner.version,
    entrypoint: owner.entrypoint,
  };
}

/** The boundary and summary lines of one compaction, in the order they are appended. */
function compactionLinesOf(input: CompactionInput): readonly [string, string] {
  const boundary = JSON.stringify({
    parentUuid: null,
    logicalParentUuid: input.previousUuid,
    isSidechain: false,
    type: "system",
    subtype: "compact_boundary",
    content: "Conversation compacted",
    isMeta: false,
    timestamp: input.timestamp,
    uuid: input.boundaryUuid,
    level: "info",
    compactMetadata: { trigger: "auto", preTokens: input.preTokens },
    ...ownerFieldsOf(input.owner),
  });
  const summary = JSON.stringify({
    parentUuid: input.boundaryUuid,
    isSidechain: false,
    type: "user",
    message: { role: "user", content: `${SUMMARY_HEADER}${input.summary}` },
    isVisibleInTranscriptOnly: true,
    isCompactSummary: true,
    uuid: input.summaryUuid,
    timestamp: input.timestamp,
    ...ownerFieldsOf(input.owner),
  });
  return [boundary, summary];
}

/** Tells Claude Desktop the conversation was compacted, as Claude Code's own `compact_boundary` message does. */
function compactBoundaryFrame(context: FrameContext, preTokens: number): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "compact_boundary"],
    [
      "compact_metadata",
      wireObject([
        ["trigger", "auto"],
        ["pre_tokens", preTokens],
      ]),
    ],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

/**
 * Tells Claude Desktop `agy` is compacting, and then that it no longer is, as Claude Code's own `status` message
 * does around a compaction: `compacted` says the compaction was made, `over` only that the wait ended.
 */
function compactingStatusFrame(
  context: FrameContext,
  state: "compacting" | "compacted" | "over",
): JsonRecord {
  let status: string | null = null;
  if (state === "compacting") {
    status = "compacting";
  }
  let result: string | undefined;
  if (state === "compacted") {
    result = "success";
  }
  return wireObject([
    ["type", "system"],
    ["subtype", "status"],
    ["status", status],
    ["compact_result", result],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

export { compactBoundaryFrame, compactingStatusFrame, compactionLinesOf };
