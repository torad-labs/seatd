import { contextSizeOf } from "../acp/acp-control.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexLineState, LiveCodex } from "./codex.types.ts";
import {
  admitCompaction,
  codexCompactionSummaryOf,
  rolloutCompactionOf,
  transcriptCompactionOf,
} from "./codex-compaction.policy.ts";
import type { CodexCompactionSource } from "./codex-compaction.types.ts";

/*
 * Ends the Claude transcript where Codex compacted its thread, so it stays the size Codex holds and another model
 * can resume it. What Codex kept is read from its rollout file (`thread/read` names it); when the rollout has no
 * line for this compaction yet, the same user messages are read from the Claude transcript the bridge wrote.
 */

async function rolloutSourceOf(
  state: CodexLineState,
  live: LiveCodex,
  turnId: string | undefined,
): Promise<CodexCompactionSource | undefined> {
  if (turnId === undefined || state.deps.readRolloutTail === undefined) {
    return undefined;
  }
  const read = await live.connection.request("thread/read", { threadId: live.threadId });
  if (read.kind !== "result") {
    return undefined;
  }
  const path = stringField(recordField(read.result, "thread"), "path");
  if (path === undefined || path.length === 0) {
    return undefined;
  }
  const tail = await state.deps.readRolloutTail(path);
  if (tail === undefined) {
    return undefined;
  }
  return rolloutCompactionOf(tail, turnId);
}

async function compactionSourceOf(
  state: CodexLineState,
  live: LiveCodex,
  turnId: string | undefined,
): Promise<CodexCompactionSource> {
  const fromRollout = await rolloutSourceOf(state, live, turnId);
  if (
    fromRollout !== undefined &&
    fromRollout.userMessages.length > 0 &&
    fromRollout.lastReply !== undefined
  ) {
    return fromRollout;
  }
  await live.drawer.flushTranscript();
  const fromTranscript = transcriptCompactionOf(await live.transcript.readExisting());
  if (fromRollout === undefined) {
    return fromTranscript;
  }
  let source = fromTranscript;
  if (fromRollout.userMessages.length > 0) {
    source = fromRollout;
  }
  return {
    userMessages: source.userMessages,
    lastReply: fromRollout.lastReply ?? fromTranscript.lastReply,
    createdAtMs: fromRollout.createdAtMs,
  };
}

/**
 * Codex compacted its thread (a `contextCompaction` item, or `thread/compacted` from an older server): the
 * transcript ends there too. `preTokens` is what the thread held before, kept from the usage update that reported
 * it shrank, or the current usage when no such update came first.
 */
async function compactCodexThread(
  state: CodexLineState,
  live: LiveCodex,
  event: {
    readonly turnId: string | undefined;
    readonly via: "item" | "notice";
    /** Whether `live` is still the session's Codex, once the compaction's source is read. */
    isStillLive(): boolean;
  },
): Promise<void> {
  const admitted = admitCompaction(state.compactions, event);
  state.compactions = admitted.log;
  if (!admitted.isNew) {
    return;
  }
  const preTokens = state.preCompactionTokens ?? contextSizeOf(state.lastUsage);
  state.preCompactionTokens = undefined;
  const source = await compactionSourceOf(state, live, event.turnId);
  if (!event.isStillLive()) {
    return;
  }
  live.drawer.compact({
    summary: codexCompactionSummaryOf(source, state.deps.transcriptPathOf?.(live.sessionId)),
    preTokens,
    createdAtMs: source.createdAtMs,
  });
}

export { compactCodexThread };
