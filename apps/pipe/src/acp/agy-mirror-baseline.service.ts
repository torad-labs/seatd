import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";
import { WATERMARK_GRACE_MS } from "./agy-mirror.policy.ts";
import type { AgyMirrorCursor, AgyMirrorDeps } from "./agy-mirror.types.ts";
import { lastTimestampOfTranscript } from "./agy-mirror-metadata.policy.ts";

/*
 * Baseline resolution for `agy-mirror.service.ts`: treats the Claude transcript tail as the source of truth,
 * growing the tail read past large lines so turns written later by Desktop or Claude Code (or after a shrink)
 * are re-baselined without duplicating or forking the `parentUuid` chain.
 */

const INITIAL_TAIL_BYTES = 65_536;
const TAIL_GROWTH_FACTOR = 4;
const MAX_TAIL_BYTES = 4_194_304;

interface SyncBaseline {
  readonly parentUuid: string | null;
  readonly minStepTimestampMs: number | undefined;
  readonly hasTitleAlready: boolean;
  readonly initialPendingToolIds: readonly string[];
  readonly startOffset: number;
}

function baselineFromTranscript(
  existing: string | undefined,
  startOffset: number,
  shouldCheckTitle: boolean,
): SyncBaseline {
  if (existing === undefined || existing.trim().length === 0) {
    return {
      parentUuid: null,
      minStepTimestampMs: undefined,
      hasTitleAlready: false,
      initialPendingToolIds: [],
      startOffset,
    };
  }
  const existingTs = lastTimestampOfTranscript(existing);
  let minStepTimestampMs: number | undefined;
  if (existingTs !== undefined) {
    minStepTimestampMs = existingTs + WATERMARK_GRACE_MS;
  }
  const hasTitle = existing.includes('"type":"custom-title"') || existing.includes('"type": "custom-title"');
  return {
    parentUuid: lastUuidOfTranscript(existing),
    minStepTimestampMs,
    hasTitleAlready: shouldCheckTitle && hasTitle,
    initialPendingToolIds: [],
    startOffset,
  };
}

function cursorBaselineOf(cursor: AgyMirrorCursor, startOffset: number): SyncBaseline {
  return {
    parentUuid: cursor.lastSyncedUuid,
    minStepTimestampMs: undefined,
    hasTitleAlready: cursor.lastTitle.length > 0,
    initialPendingToolIds: cursor.pendingToolIds,
    startOffset,
  };
}

async function readClaudeTailForBaseline(
  deps: AgyMirrorDeps,
  cwd: string,
  conversationId: string,
  tailBytes = INITIAL_TAIL_BYTES,
): Promise<string | undefined> {
  if (tailBytes > MAX_TAIL_BYTES) {
    return await deps.readClaudeTranscript(cwd, conversationId);
  }
  const text = await deps.readClaudeTranscript(cwd, conversationId, { tailBytes });
  if (text === undefined || lastUuidOfTranscript(text) !== null) {
    return text;
  }
  return await readClaudeTailForBaseline(deps, cwd, conversationId, tailBytes * TAIL_GROWTH_FACTOR);
}

async function resolveBaseline(
  deps: AgyMirrorDeps,
  options: {
    readonly cwd: string;
    readonly conversationId: string;
    readonly cursor: AgyMirrorCursor | undefined;
    readonly agySize: number;
    readonly hasByteWork: boolean;
  },
): Promise<SyncBaseline> {
  const { cursor } = options;
  if (cursor === undefined) {
    return baselineFromTranscript(
      await deps.readClaudeTranscript(options.cwd, options.conversationId),
      0,
      true,
    );
  }
  const isTruncated = options.agySize < cursor.byteOffset;
  let startOffset = cursor.byteOffset;
  if (isTruncated) {
    startOffset = 0;
    deps.warn?.(
      `agy transcript shrank for ${options.conversationId} (${options.agySize} < ${cursor.byteOffset}); re-baselining from tail`,
    );
  }
  if (!options.hasByteWork) {
    return cursorBaselineOf(cursor, startOffset);
  }
  const tail = await readClaudeTailForBaseline(deps, options.cwd, options.conversationId);
  if (!isTruncated && lastUuidOfTranscript(tail) === cursor.lastSyncedUuid) {
    return cursorBaselineOf(cursor, startOffset);
  }
  return baselineFromTranscript(tail, startOffset, false);
}

export type { SyncBaseline };
export { resolveBaseline };
