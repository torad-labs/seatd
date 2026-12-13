import type { JsonRecord, TurnUsage } from "./acp.types.ts";
import { DEFAULT_CONTEXT_WINDOW } from "./acp-args.policy.ts";
import type { ContextMcpTool, MemoryFileText } from "./acp-context.types.ts";
import {
  briefedToolsOf,
  contextBaselineOf,
  contextSizeOf,
  contextUsageResponse,
} from "./acp-context-usage.policy.ts";
import { controlError } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { readSessionMcpStatus } from "./acp-mcp-status.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * `agy`'s context as a `seatd-pipe --acp` session keeps it: the size `agy` reports, never a turn's spend; the
 * conversation's baseline, measured once from the head of `agy`'s transcript and kept by conversation id; the first
 * prompt's length, which the transcript cuts; and Desktop's `get_context_usage`, answered from them.
 */

const DETAIL_ERROR = "get_context_usage: detail must be 'summary' or 'full'";

function contextWindowOf(state: AcpSessionState): number {
  return state.contextWindowOverride ?? state.live?.roster.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

/** The context size `agy` reported, kept as the live conversation's. */
function noteContextSize(state: AcpSessionState, usage: TurnUsage): void {
  const { live } = state;
  if (live !== undefined) {
    state.context.contextUsed = { agySessionId: live.acpSessionId, tokens: contextSizeOf(usage) };
  }
}

/** A transcript planner step: the turn's spend so far is that call, and the context is what it held. */
function noteStepUsage(state: AcpSessionState, usage: TurnUsage): void {
  state.lastUsage = usage;
  noteContextSize(state, usage);
}

/** The size kept for the live conversation; with no `agy` live, the last conversation's. */
function contextUsedOf(state: AcpSessionState): number | undefined {
  const kept = state.context.contextUsed;
  if (state.live !== undefined && kept?.agySessionId !== state.live.acpSessionId) {
    return undefined;
  }
  return kept?.tokens;
}

/**
 * Whether `agy` compacts before it answers the next prompt: the context it last reported is at its compaction point.
 * In 250 real conversations (November 25, 2026) no model call that held 512,000 tokens or more was followed by
 * another with no compaction between, across 24,267 calls, and 108 of the 256 compactions followed such a call. The
 * rest followed a smaller one that the next input tipped over, which nothing says beforehand.
 */
function compactsBeforeAnswering(state: AcpSessionState): boolean {
  const { compactAt } = state.deps;
  const used = contextUsedOf(state);
  return compactAt !== undefined && used !== undefined && used >= compactAt;
}

/** `agy` compacted: what it held before is not what it holds now, which only its next call says. */
function forgetContextSize(state: AcpSessionState): void {
  state.context.contextUsed = undefined;
}

/** The first prompt the bridge sends in a conversation it opened, whose length the baseline leaves out. */
function noteFirstPrompt(state: AcpSessionState, live: LiveSession, blocks: readonly JsonRecord[]): void {
  if (!live.isFreshAgySession || state.context.firstPrompt?.agySessionId === live.acpSessionId) {
    return;
  }
  const chars = blocks.reduce((sum, block) => sum + (stringField(block, "text")?.length ?? 0), 0);
  state.context.firstPrompt = { agySessionId: live.acpSessionId, chars };
}

/** The baseline kept for this conversation, or one measured now from the head of `agy`'s transcript. */
async function ensureBaseline(state: AcpSessionState, live: LiveSession): Promise<void> {
  const { context, deps } = state;
  const agySessionId = live.acpSessionId;
  if (context.baseline?.agySessionId === agySessionId) {
    return;
  }
  const kept = await deps.contextBaselines?.read(agySessionId);
  if (kept !== undefined) {
    context.baseline = { agySessionId, tokens: kept };
    return;
  }
  const head = await deps.readAgyTranscriptHead?.(agySessionId);
  if (head === undefined) {
    return;
  }
  // A conversation opened before this bridge kept its first prompt's length is measured from the head as it is.
  let promptChars = head.firstInputChars ?? 0;
  if (context.firstPrompt?.agySessionId === agySessionId) {
    promptChars = context.firstPrompt.chars;
  }
  const tokens = contextBaselineOf(head, promptChars);
  context.baseline = { agySessionId, tokens };
  await deps.contextBaselines?.write(agySessionId, tokens);
}

/**
 * The tools of the servers this session handed the agent and it connected that are in its context, by size
 * (`briefedToolsOf`). Only a server sent over ACP that the bridge does not relay is sized from `agy`'s catalog, which
 * every `agy` on the machine shares. `agy`'s own servers stay inside the first row.
 */
async function contextMcpToolsOf(state: AcpSessionState): Promise<readonly ContextMcpTool[]> {
  const { rows, catalog } = await readSessionMcpStatus(state);
  const handed = rows.filter((row) => row.scope !== "user" && row.status === "connected");
  return handed.flatMap((row) => {
    if (row.transport === "sdk") {
      const listed =
        state.sdkManifests.get(row.name)?.toolsListResult ??
        state.relayedListings.get(row.name)?.toolsListResult;
      return briefedToolsOf(row.name, listed, { isFolderRead: state.deps.agyRegistration !== undefined });
    }
    if (state.deps.agyRegistration !== undefined) {
      // A server `agy` reads from its MCP folder is in its context by name alone.
      return [];
    }
    const folder = catalog.find((server) => server.name === row.name);
    return (folder?.tools ?? []).map((tool) => ({
      serverName: row.name,
      name: tool.name,
      bytes: tool.bytes,
    }));
  });
}

/**
 * Claude's memory files as part of what `agy` sent before any message: in its system prompt when `agy` takes an
 * appended one; without that they went with the first prompt, a message, and are counted there.
 */
function appendedFilesOf(state: AcpSessionState): readonly MemoryFileText[] {
  if (state.live?.hasNativeSystemPromptAppend !== true) {
    return [];
  }
  return state.context.claudeMemory ?? [];
}

async function ruleFilesOf(state: AcpSessionState): Promise<readonly MemoryFileText[]> {
  if (state.deps.readAgyRuleFiles === undefined) {
    return [];
  }
  return await state.deps.readAgyRuleFiles().catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not read agy rule files: ${describeError(error)}`);
    return [];
  });
}

/**
 * The first turn of a conversation this bridge opened has ended: its baseline is measured and kept now, while the
 * first prompt's length is known, so a bridge that exits before Desktop asks leaves no cut measure behind.
 */
async function keepFirstTurnBaseline(state: AcpSessionState, live: LiveSession): Promise<void> {
  if (state.context.firstPrompt?.agySessionId !== live.acpSessionId) {
    return;
  }
  await ensureBaseline(state, live).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not measure first-turn context baseline: ${describeError(error)}`);
  });
}

/** Claude's memory files, read before `agy` opens; a failed read leaves it unset so the next open retries. */
async function loadClaudeMemory(state: AcpSessionState): Promise<void> {
  if (state.context.claudeMemory !== undefined || state.deps.readClaudeMemory === undefined) {
    return;
  }
  try {
    state.context.claudeMemory = await state.deps.readClaudeMemory();
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: could not read Claude memory files: ${describeError(error)}`);
  }
}

/** Reads what the answer needs: the baseline, the size when no update gave it yet, the catalog and rule files. */
async function refreshContext(state: AcpSessionState, live: LiveSession): Promise<void> {
  await ensureBaseline(state, live).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not measure context baseline: ${describeError(error)}`);
  });
  if (contextUsedOf(state) === undefined) {
    const usage = await state.deps.readAgyUsage?.(live.acpSessionId).catch((error: unknown) => {
      state.deps.log(`seatd-pipe: could not read agy context usage: ${describeError(error)}`);
    });
    if (usage !== undefined) {
      noteContextSize(state, usage);
    }
  }
}

/** Answers `get_context_usage`, `detail` "full" or "summary" alike, as Claude Code answers both in one shape. */
async function writeContextUsage(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const { detail } = request;
  if (detail !== undefined && detail !== null && detail !== "summary" && detail !== "full") {
    state.deps.writeLine(controlError(requestId, DETAIL_ERROR));
    return;
  }
  // What agy has written of the transcript is read first, so the size answered is its latest.
  await state.wakeup?.reconcileNow().catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not reconcile before get_context_usage: ${describeError(error)}`);
  });
  if (state.isClosed) {
    return;
  }
  const { live } = state;
  if (live !== undefined) {
    await refreshContext(state, live);
  }
  if (state.isClosed) {
    return;
  }
  const [mcpTools, ruleFiles] = await Promise.all([contextMcpToolsOf(state), ruleFilesOf(state)]);
  if (state.isClosed) {
    return;
  }
  let baseline: number | undefined;
  if (live !== undefined && state.context.baseline?.agySessionId === live.acpSessionId) {
    baseline = state.context.baseline.tokens;
  }
  state.deps.writeLine(
    contextUsageResponse(requestId, {
      contextUsed: contextUsedOf(state),
      window: contextWindowOf(state),
      compactAt: state.deps.compactAt,
      model: state.currentModel,
      baseline,
      mcpTools,
      ruleFiles,
      appendedFiles: appendedFilesOf(state),
      skills: state.commands,
    }),
  );
}

export {
  compactsBeforeAnswering,
  contextUsedOf,
  contextWindowOf,
  forgetContextSize,
  keepFirstTurnBaseline,
  loadClaudeMemory,
  noteContextSize,
  noteFirstPrompt,
  noteStepUsage,
  writeContextUsage,
};
