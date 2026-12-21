import type { AgyState, TranscriptWatch } from "../adapters/agy-state/agy-state.adapter.ts";
import type { SubagentWatcher, SubagentWatchPort } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { type DiscoveryState, discoverTranscript, promptKeyOf } from "./acp-subagent-discovery.adapter.ts";
import { idleWatcher, type SubagentWatchInput } from "./acp-subagent-idle-watch.adapter.ts";
import { subagentStepsFromChunk } from "./acp-subagent-transcript.policy.ts";
import type { WatchState } from "./acp-subagent-watch.types.ts";

/*
 * Bun-native file watcher for active `agy` subagents: locates the subagent's `transcript.jsonl` under
 * `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl` (by authoritative
 * conversation id or the one unclaimed prompt-head match), stops scanning after a bounded discovery timeout,
 * and tails newly appended `PLANNER_RESPONSE` lines without `node:*`.
 *
 * A prompt match is followed only when it can be no other spawn's (`acp-subagent-discovery.adapter.ts`).
 *
 * A transcript a watcher followed belongs to that watcher's spawn for as long as the process lives: once the watcher
 * stops, no later watcher discovers it, so a finished sibling's progress is not drawn again under another row.
 *
 * That memory cannot hold a child that finished before any scan named it, as one that ended while `agy` was being
 * replaced. When the conversation is one this process resumes (`canHoldUnseenSiblings`), a prompt match is therefore
 * never drawn, whatever its age or when its directory appeared: another process's child, or one of the replaced
 * connection, can write a same-prompt transcript at any time. The watcher follows only the conversation `agy` names for
 * its spawn, from the start, once it is named. The limit is deliberate: a resumed conversation that `agy` replaced with
 * a fresh session still draws nothing until named.
 * Discovery only chooses what to draw; it never gives a task a conversation to cancel (`acp-subagent-bindings.service.ts`).
 *
 * The discovery timeout ends the search and nothing else: it says that no conversation was found, so whatever waits for
 * one (a Desktop stop) is answered instead of waiting forever, but the subagent may still be running and `agy` may
 * name it later. The watcher therefore stays bound to its spawn, follows a name given after the timeout, and never
 * searches again. With reads off nothing can be scanned or tailed, and the timeout is the whole of what it does.
 *
 * The search looks every half second. Once a conversation is followed, a host whose watches tell of a write inside a
 * file (`canSeeWrites`, Linux's `inotify`) tails it when `agy` writes, and its clock stops; the watch goes on before
 * the tail that follows it, so nothing written between them goes unread. Where no watch holds, or one ends, the
 * half-second clock tails it as before. A missed event only delays a read; nothing is ever drawn twice.
 */

const POLL_INTERVAL_MS = 500;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
const NEWLINE_BYTE = 0x0a;
const decoder = new TextDecoder();

async function tailTranscript(
  state: WatchState,
  options: { readonly id: string; readonly epoch: number },
): Promise<void> {
  const { id, epoch } = options;
  const slice = await state.agy.readTranscript(id, { from: state.byteOffset });
  if (slice === undefined || state.isStopped || state.generation !== epoch) {
    return;
  }
  const { bytes } = slice;
  const lastNewline = bytes.lastIndexOf(NEWLINE_BYTE);
  if (lastNewline === -1) {
    return;
  }
  state.byteOffset += lastNewline + 1;
  const complete = decoder.decode(bytes.subarray(0, lastNewline));
  for (const step of subagentStepsFromChunk(complete, state.mcpServerNames())) {
    if (!state.isStopped && state.generation === epoch) {
      state.onStep(step);
    }
  }
}

async function resolveDiscoveredPath(state: WatchState, epoch: number): Promise<void> {
  let discovered: string | undefined;
  if (!state.canHoldUnseenSiblings) {
    discovered = await discoverTranscript(state);
  }
  if (state.isStopped || state.generation !== epoch || state.isAuthoritative) {
    return;
  }
  if (discovered !== undefined && state.isConversationClaimed?.(discovered) !== true) {
    state.conversationId = discovered;
    state.onConversationId?.(discovered);
    return;
  }
  if (Date.now() - state.startedAt >= state.discoveryTimeoutMs) {
    state.isDiscoveryOver = true;
    state.stopTimer();
    state.onDiscoveryTimeout?.();
  }
}

function closeTranscriptWatch(state: WatchState): void {
  state.transcriptWatch?.close();
  state.transcriptWatch = undefined;
}

/** Tails the followed conversation when `agy` writes it, in place of the clock, where the host can tell of writes. */
async function watchFollowed(
  state: WatchState,
  options: { readonly id: string; readonly epoch: number },
): Promise<void> {
  if (!state.canSeeWrites || state.transcriptWatch !== undefined) {
    return;
  }
  let hasEnded = false;
  let transcriptWatch: TranscriptWatch | undefined;
  transcriptWatch = await state.agy.watchTranscript(options.id, {
    onEvent: (): void => requestPoll(state),
    // Only this watch's own end, while it is the one held, brings the clock back.
    onError: (): void => {
      hasEnded = true;
      if (state.transcriptWatch === transcriptWatch && transcriptWatch !== undefined) {
        closeTranscriptWatch(state);
        state.startTimer();
        requestPoll(state);
      }
    },
  });
  const isStale = hasEnded || state.isStopped || state.generation !== options.epoch;
  if (isStale || state.transcriptWatch !== undefined) {
    transcriptWatch?.close();
    return;
  }
  if (transcriptWatch !== undefined) {
    state.transcriptWatch = transcriptWatch;
    state.stopTimer();
  }
}

async function pollOnce(state: WatchState): Promise<void> {
  if (state.isStopped || state.isPolling) {
    return;
  }
  if (state.isDiscoveryOver && state.conversationId === undefined) {
    state.stopTimer();
    return;
  }
  state.isPolling = true;
  const epoch = state.generation;
  try {
    if (state.conversationId === undefined) {
      await resolveDiscoveredPath(state, epoch);
    }
    if (state.conversationId !== undefined && !state.isStopped && state.generation === epoch) {
      await watchFollowed(state, { id: state.conversationId, epoch });
      await tailTranscript(state, { id: state.conversationId, epoch });
    }
  } catch (error: unknown) {
    if (errorCode(error) !== "ENOENT") {
      process.stderr.write(
        `seatd-pipe: subagent transcript poll error for ${state.conversationId ?? state.parentSessionId}: ${describeError(error)}\n`,
      );
    }
  } finally {
    state.isPolling = false;
    if (state.hasPendingPoll && !state.isStopped) {
      state.hasPendingPoll = false;
      scheduleSubagentPoll(state);
    }
  }
}

/** A poll now, or right after the one that runs, so a write told of during a poll is read. */
function requestPoll(state: WatchState): void {
  if (state.isStopped) {
    return;
  }
  if (state.isPolling) {
    state.hasPendingPoll = true;
  } else {
    scheduleSubagentPoll(state);
  }
}

function scheduleSubagentPoll(state: WatchState): void {
  void pollOnce(state).catch((error: unknown) => {
    process.stderr.write(
      `seatd-pipe: subagent transcript poll error for ${state.conversationId ?? state.parentSessionId}: ${describeError(error)}\n`,
    );
  });
}

function watchStateOf(
  input: SubagentWatchInput,
  edges: {
    readonly agy: AgyState;
    readonly discoveryTimeoutMs: number;
    readonly canSeeWrites: boolean;
    readonly retired: Set<string>;
    readonly siblings: Set<DiscoveryState>;
    readonly orphanedPrompts: Set<string>;
    stopTimer(): void;
    startTimer(): void;
  },
): WatchState {
  return {
    agy: edges.agy,
    prompt: input.prompt,
    parentSessionId: input.parentSessionId,
    startedAt: Date.now(),
    discoveryTimeoutMs: edges.discoveryTimeoutMs,
    canSeeWrites: edges.canSeeWrites,
    transcriptWatch: undefined,
    retired: edges.retired,
    siblings: edges.siblings,
    orphanedPrompts: edges.orphanedPrompts,
    canHoldUnseenSiblings: input.canHoldUnseenSiblings === true,
    isConversationClaimed: input.isConversationClaimed,
    onConversationId: input.onConversationId,
    onDiscoveryTimeout: input.onDiscoveryTimeout,
    mcpServerNames: input.mcpServerNames,
    stopTimer: edges.stopTimer,
    startTimer: edges.startTimer,
    onStep: input.onStep,
    isDiscoveryOver: false,
    conversationId: undefined,
    byteOffset: 0,
    isAuthoritative: false,
    isStopped: false,
    isPolling: false,
    hasPendingPoll: false,
    generation: 0,
  };
}

/** Follow the named conversation, or rediscover when ACP assigned the tentative transcript to a sibling. */
function bindConversation(state: WatchState, conversationId: string | undefined): void {
  if (
    state.isStopped ||
    conversationId === "" ||
    (conversationId !== undefined && state.retired.has(conversationId))
  ) {
    return;
  }
  state.isAuthoritative = conversationId !== undefined;
  if (state.conversationId !== conversationId) {
    state.conversationId = conversationId;
    state.byteOffset = 0;
    state.generation += 1;
    closeTranscriptWatch(state);
    if (conversationId !== undefined) {
      state.startTimer();
    }
    requestPoll(state);
  }
}

function startWatch(
  input: SubagentWatchInput,
  edges: {
    readonly agy: AgyState;
    readonly pollMs: number;
    readonly discoveryTimeoutMs: number;
    readonly canSeeWrites: boolean;
    readonly retired: Set<string>;
    readonly siblings: Set<DiscoveryState>;
    readonly orphanedPrompts: Set<string>;
  },
): SubagentWatcher {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const startTimer = (): void => {
    if (timer === undefined) {
      timer = setInterval(() => {
        scheduleSubagentPoll(state);
      }, edges.pollMs);
    }
  };
  const state = watchStateOf(input, { ...edges, stopTimer, startTimer });
  edges.siblings.add(state);
  startTimer();
  scheduleSubagentPoll(state);
  return {
    bindConversationId: (conversationId: string | undefined): void => bindConversation(state, conversationId),
    stop: (): void => {
      if (state.conversationId === undefined) {
        state.orphanedPrompts.add(promptKeyOf(state));
      } else {
        state.retired.add(state.conversationId);
      }
      edges.siblings.delete(state);
      state.isStopped = true;
      state.generation += 1;
      closeTranscriptWatch(state);
      stopTimer();
    },
  };
}

/** Discovers and tails subagent transcripts through the confined reader. */
function createSubagentWatchPort(
  agy: AgyState,
  options?: {
    readonly pollMs?: number;
    readonly discoveryTimeoutMs?: number;
    /** Whether the host's watches tell of a write inside a file; without it, a followed transcript is tailed on the clock. */
    readonly canSeeWrites?: boolean;
  },
): SubagentWatchPort {
  const pollMs = options?.pollMs ?? POLL_INTERVAL_MS;
  const canSeeWrites = options?.canSeeWrites === true;
  const discoveryTimeoutMs = options?.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const retired = new Set<string>();
  const siblings = new Set<DiscoveryState>();
  const orphanedPrompts = new Set<string>();
  const edges = { agy, pollMs, discoveryTimeoutMs, canSeeWrites, retired, siblings, orphanedPrompts };
  return {
    watch: (input: SubagentWatchInput): SubagentWatcher => {
      if (!agy.canRead) {
        return idleWatcher(input, discoveryTimeoutMs);
      }
      return startWatch(input, edges);
    },
  };
}

export { createSubagentWatchPort };
