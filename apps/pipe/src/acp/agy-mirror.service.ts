import { describeError } from "./acp-error.policy.ts";
import { mirrorAgyChunkToClaudeLines } from "./agy-mirror.policy.ts";
import type {
  AgyConversationSummary,
  AgyMirrorCursor,
  AgyMirrorDeps,
  AgyMirrorStats,
} from "./agy-mirror.types.ts";
import { resolveBaseline, type SyncBaseline } from "./agy-mirror-baseline.service.ts";
import { cwdFromWorkspaceUris } from "./agy-mirror-metadata.policy.ts";

/*
 * Coordinates incremental, idempotent mirroring of `agy` CLI conversations into the shared Claude Code /
 * Claude Desktop / Splice transcript tree (`~/.claude/projects/<slug>/<id>.jsonl` and `acp-map-<id>.json`).
 * Treats the Claude transcript tail as the source of truth so turns written later by Desktop or Claude Code
 * (or after a mid-sync crash) are re-baselined rather than duplicated or forked.
 */

const MAX_CONCURRENT_SYNCS = 4;

interface ConvertedSlice {
  readonly lines: readonly string[];
  readonly lastUuid: string | null;
  readonly pendingToolIds: readonly string[];
  readonly nextByteOffset: number;
}

async function convertNewBytes(
  deps: AgyMirrorDeps,
  options: {
    readonly conversationId: string;
    readonly targetSessionId: string;
    readonly cwd: string;
    readonly baseline: SyncBaseline;
    readonly hasByteWork: boolean;
    readonly mcpServerNames: readonly string[];
  },
): Promise<ConvertedSlice> {
  const { startOffset } = options.baseline;
  const unchanged: ConvertedSlice = {
    lines: [],
    lastUuid: options.baseline.parentUuid,
    pendingToolIds: options.baseline.initialPendingToolIds,
    nextByteOffset: startOffset,
  };
  if (!options.hasByteWork) {
    return unchanged;
  }
  const read = await deps.readAgyTranscriptChunk(options.conversationId, startOffset);
  if (read === undefined) {
    return unchanged;
  }
  const { lines, lastUuid, pendingToolIds } = mirrorAgyChunkToClaudeLines(read.chunk, {
    owner: {
      sessionId: options.targetSessionId,
      cwd: options.cwd,
      version: deps.version,
      entrypoint: "agy-cli",
    },
    initialParentUuid: options.baseline.parentUuid,
    minStepTimestampMs: options.baseline.minStepTimestampMs,
    initialPendingToolIds: options.baseline.initialPendingToolIds,
    mcpServerNames: options.mcpServerNames,
    now: deps.now,
    uuid: () => deps.uuid(),
  });
  return { lines, lastUuid, pendingToolIds, nextByteOffset: read.nextByteOffset };
}

async function commitSyncedConversation(
  deps: AgyMirrorDeps,
  options: {
    readonly cwd: string;
    readonly conversationId: string;
    readonly targetSessionId: string;
    readonly title: string;
    readonly baseline: SyncBaseline;
    readonly cursor: AgyMirrorCursor | undefined;
    readonly converted: ConvertedSlice;
  },
): Promise<{ readonly hasMirrored: boolean; readonly appendedLines: number }> {
  const outLines = [...options.converted.lines];
  const hasChangedTitle =
    options.cursor !== undefined && options.title.length > 0 && options.title !== options.cursor.lastTitle;
  const shouldWriteInitialTitle =
    options.cursor === undefined &&
    options.title.length > 0 &&
    !options.baseline.hasTitleAlready &&
    outLines.length > 0;
  if (hasChangedTitle || shouldWriteInitialTitle) {
    outLines.push(
      JSON.stringify({
        type: "custom-title",
        customTitle: options.title,
        sessionId: options.targetSessionId,
      }),
    );
  }
  if (outLines.length > 0) {
    await deps.appendClaudeLines({ cwd: options.cwd, sessionId: options.targetSessionId }, outLines);
    await deps.writeSessionMap(options.targetSessionId, {
      agySessionId: options.conversationId,
      lastSyncedUuid: options.converted.lastUuid,
    });
  }
  let persistedTitle = options.cursor?.lastTitle ?? "";
  if (
    hasChangedTitle ||
    shouldWriteInitialTitle ||
    (options.cursor === undefined && options.baseline.hasTitleAlready)
  ) {
    persistedTitle = options.title;
  }
  await deps.writeMirrorCursor(options.conversationId, {
    byteOffset: options.converted.nextByteOffset,
    lastTitle: persistedTitle,
    lastSyncedUuid: options.converted.lastUuid,
    pendingToolIds: options.converted.pendingToolIds,
  });
  return { hasMirrored: outLines.length > 0, appendedLines: outLines.length };
}

async function syncOneConversation(
  deps: AgyMirrorDeps,
  summary: AgyConversationSummary,
  target: { readonly sessionId: string; readonly mcpServerNames: readonly string[] },
): Promise<{ readonly hasMirrored: boolean; readonly appendedLines: number }> {
  const targetSessionId = target.sessionId;
  const cwd = cwdFromWorkspaceUris(summary.workspaceUris);
  if (cwd === undefined) {
    return { hasMirrored: false, appendedLines: 0 };
  }
  const [agySize, cursor] = await Promise.all([
    deps.readAgyTranscriptSize(summary.conversationId),
    deps.readMirrorCursor(summary.conversationId),
  ]);
  if (agySize <= 0) {
    return { hasMirrored: false, appendedLines: 0 };
  }
  const title = summary.title.trim();
  const hasByteWork = cursor === undefined || agySize !== cursor.byteOffset;
  const hasNewTitle = title.length > 0 && cursor !== undefined && title !== cursor.lastTitle;
  if (!((hasByteWork || hasNewTitle) && (await deps.isWorkspaceDir(cwd)))) {
    return { hasMirrored: false, appendedLines: 0 };
  }
  const baseline = await resolveBaseline(deps, {
    cwd,
    conversationId: targetSessionId,
    cursor,
    agySize,
    hasByteWork,
  });
  const converted = await convertNewBytes(deps, {
    conversationId: summary.conversationId,
    targetSessionId,
    cwd,
    baseline,
    hasByteWork,
    mcpServerNames: target.mcpServerNames,
  });
  return await commitSyncedConversation(deps, {
    cwd,
    conversationId: summary.conversationId,
    targetSessionId,
    title,
    baseline,
    cursor,
    converted,
  });
}

/** How one conversation's sync went: what it appended, or that it failed and was left as it was. */
interface ConversationOutcome {
  readonly hasMirrored: boolean;
  readonly appendedLines: number;
  readonly hasFailed: boolean;
}

async function syncConversationSafely(
  deps: AgyMirrorDeps,
  summary: AgyConversationSummary,
  target: { readonly sessionId: string; readonly mcpServerNames: readonly string[] },
): Promise<ConversationOutcome> {
  try {
    return { ...(await syncOneConversation(deps, summary, target)), hasFailed: false };
  } catch (error: unknown) {
    deps.warn?.(`failed to mirror conversation ${summary.conversationId}: ${describeError(error)}`);
    return { hasMirrored: false, appendedLines: 0, hasFailed: true };
  }
}

/** Runs sequential, non-overlapping mirror passes until `shouldContinue()` returns false. */
async function runSequentialWatchLoop(options: {
  shouldContinue(): boolean;
  runPass(): Promise<void>;
  sleep(): Promise<void>;
  onError(error: unknown): void;
}): Promise<void> {
  while (options.shouldContinue()) {
    try {
      await options.runPass();
    } catch (error) {
      options.onError(error);
    }
    if (options.shouldContinue()) {
      await options.sleep();
    }
  }
}

/**
 * Runs one idempotent pass syncing the non-empty root `agy` sessions into the shared Claude folder: all of them, or
 * only those named in `only`, as listed in `conversations` and owned as `owned` says when the caller has just read them.
 * `onOutcome` hears how each conversation's sync went.
 */
async function syncAgySessionsOnce(
  deps: AgyMirrorDeps,
  scope: {
    readonly only?: ReadonlySet<string> | undefined;
    readonly conversations?: readonly AgyConversationSummary[];
    readonly owned?: ReadonlySet<string> | undefined;
    onOutcome?(conversationId: string, outcome: ConversationOutcome): void;
  } = {},
): Promise<AgyMirrorStats> {
  const [conversations, activeOwned, targetMap, mcpServerNames] = await Promise.all([
    scope.conversations ?? deps.listConversations(),
    scope.owned ?? deps.activeOwnedSessionIds(),
    deps.targetSessionIds?.() ?? Promise.resolve(new Map<string, string>()),
    deps.listMcpServerNames(),
  ]);
  const { only } = scope;
  const eligible = conversations.filter(
    (summary) =>
      !activeOwned.has(summary.conversationId) && (only === undefined || only.has(summary.conversationId)),
  );
  let mirrored = 0;
  let appendedLines = 0;
  for (let start = 0; start < eligible.length; start += MAX_CONCURRENT_SYNCS) {
    const batch = eligible.slice(start, start + MAX_CONCURRENT_SYNCS);
    const outcomes = await Promise.all(
      batch.map(async (summary) => {
        const outcome = await syncConversationSafely(deps, summary, {
          sessionId: targetMap.get(summary.conversationId) ?? summary.conversationId,
          mcpServerNames,
        });
        scope.onOutcome?.(summary.conversationId, outcome);
        return outcome;
      }),
    );
    for (const outcome of outcomes) {
      if (outcome.hasMirrored) {
        mirrored += 1;
        appendedLines += outcome.appendedLines;
      }
    }
  }
  return {
    scanned: conversations.length,
    mirrored,
    appendedLines,
    skippedActive: conversations.length - eligible.length,
  };
}

export type { ConversationOutcome };
export { runSequentialWatchLoop, syncAgySessionsOnce };
