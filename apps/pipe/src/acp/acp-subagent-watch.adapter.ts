import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import type { SubagentStepEvent, SubagentWatcher, SubagentWatchPort } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { isTranscriptForPrompt, subagentStepsFromChunk } from "./acp-subagent-transcript.policy.ts";

/*
 * Bun-native file watcher for active `agy` subagents: locates the subagent's `transcript.jsonl` under
 * `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl` (by authoritative
 * conversation id or newest unclaimed prompt-head match), stops scanning after a bounded discovery timeout,
 * and tails newly appended `PLANNER_RESPONSE` lines without `node:*`.
 *
 * A transcript a watcher followed belongs to that watcher's spawn for as long as the process lives: once the watcher
 * stops, no later watcher discovers it, so a finished sibling's progress is not drawn again under another row.
 *
 * That memory cannot hold a child that finished before any scan named it, as one that ended while `agy` was being
 * replaced. When the conversation is one this process resumes (`isBindingRequired`), a prompt match is therefore
 * never drawn: the watcher follows only the conversation `agy` names for its spawn, from the start, once it is named.
 * Discovery only chooses what to draw; it never gives a task a conversation to cancel (`acp-subagent-bindings.service.ts`).
 *
 * With reads off nothing can be scanned or tailed: the watcher still says, at the discovery timeout, that no
 * conversation was found, so whatever waits for one (a Desktop stop) is answered instead of waiting forever.
 */

const POLL_INTERVAL_MS = 500;
const DISCOVERY_LOOKBACK_MS = 5000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
const HEAD_BYTES = 16_384;
const NEWLINE_BYTE = 0x0a;
const decoder = new TextDecoder();

interface DiscoveredTranscript {
  readonly conversationId: string;
  readonly lastModified: number;
}

interface WatchState {
  readonly agy: AgyState;
  readonly prompt: string;
  readonly parentSessionId: string;
  readonly startedAt: number;
  readonly discoveryTimeoutMs: number;
  /** The conversations earlier watchers of this process followed to their end. */
  readonly retired: Set<string>;
  readonly isBindingRequired: boolean;
  readonly isConversationClaimed: ((conversationId: string) => boolean) | undefined;
  readonly onConversationId: ((conversationId: string) => void) | undefined;
  readonly onDiscoveryTimeout: (() => void) | undefined;
  mcpServerNames(): readonly string[];
  stopTimer(): void;
  onStep(event: SubagentStepEvent): void;
  conversationId: string | undefined;
  byteOffset: number;
  isAuthoritative: boolean;
  isStopped: boolean;
  isPolling: boolean;
  hasPendingPoll: boolean;
  generation: number;
}

async function matchTranscript(state: WatchState, id: string): Promise<DiscoveredTranscript | undefined> {
  if (id === state.parentSessionId || state.retired.has(id) || state.isConversationClaimed?.(id) === true) {
    return undefined;
  }
  const stat = await state.agy.statTranscript(id);
  if (stat === undefined || stat.mtimeMs < state.startedAt - DISCOVERY_LOOKBACK_MS) {
    return undefined;
  }
  const slice = await state.agy.readTranscript(id, { head: HEAD_BYTES });
  if (
    slice !== undefined &&
    isTranscriptForPrompt(decoder.decode(slice.bytes), state.prompt, state.parentSessionId)
  ) {
    return { conversationId: id, lastModified: stat.mtimeMs };
  }
  return undefined;
}

async function discoverTranscript(state: WatchState): Promise<DiscoveredTranscript | undefined> {
  const ids = await state.agy.listTranscriptIds();
  const matches = await Promise.all(ids.map((id) => matchTranscript(state, id)));
  const found = matches.filter((entry) => entry !== undefined);
  found.sort((left, right) => right.lastModified - left.lastModified);
  return found[0];
}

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
  let discovered: DiscoveredTranscript | undefined;
  if (!state.isBindingRequired) {
    discovered = await discoverTranscript(state);
  }
  if (state.isStopped || state.generation !== epoch || state.isAuthoritative) {
    return;
  }
  if (discovered !== undefined && state.isConversationClaimed?.(discovered.conversationId) !== true) {
    state.conversationId = discovered.conversationId;
    state.onConversationId?.(discovered.conversationId);
    return;
  }
  if (Date.now() - state.startedAt >= state.discoveryTimeoutMs) {
    state.isStopped = true;
    state.stopTimer();
    state.onDiscoveryTimeout?.();
  }
}

async function pollOnce(state: WatchState): Promise<void> {
  if (state.isStopped || state.isPolling) {
    return;
  }
  state.isPolling = true;
  const epoch = state.generation;
  try {
    if (state.conversationId === undefined) {
      await resolveDiscoveredPath(state, epoch);
    }
    if (state.conversationId !== undefined && !state.isStopped && state.generation === epoch) {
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

function scheduleSubagentPoll(state: WatchState): void {
  void pollOnce(state).catch((error: unknown) => {
    process.stderr.write(
      `seatd-pipe: subagent transcript poll error for ${state.conversationId ?? state.parentSessionId}: ${describeError(error)}\n`,
    );
  });
}

type WatchInput = Parameters<SubagentWatchPort["watch"]>[0];

function watchStateOf(
  input: WatchInput,
  edges: {
    readonly agy: AgyState;
    readonly discoveryTimeoutMs: number;
    readonly retired: Set<string>;
    stopTimer(): void;
  },
): WatchState {
  return {
    agy: edges.agy,
    prompt: input.prompt,
    parentSessionId: input.parentSessionId,
    startedAt: Date.now(),
    discoveryTimeoutMs: edges.discoveryTimeoutMs,
    retired: edges.retired,
    isBindingRequired: input.isBindingRequired === true,
    isConversationClaimed: input.isConversationClaimed,
    onConversationId: input.onConversationId,
    onDiscoveryTimeout: input.onDiscoveryTimeout,
    mcpServerNames: input.mcpServerNames,
    stopTimer: edges.stopTimer,
    onStep: input.onStep,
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
  if (state.isStopped || conversationId === "") {
    return;
  }
  state.isAuthoritative = conversationId !== undefined;
  if (state.conversationId !== conversationId) {
    state.conversationId = conversationId;
    state.byteOffset = 0;
    state.generation += 1;
    if (state.isPolling) {
      state.hasPendingPoll = true;
    } else {
      scheduleSubagentPoll(state);
    }
  }
}

function startWatch(
  input: WatchInput,
  edges: {
    readonly agy: AgyState;
    readonly pollMs: number;
    readonly discoveryTimeoutMs: number;
    readonly retired: Set<string>;
  },
): SubagentWatcher {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const state = watchStateOf(input, { ...edges, stopTimer });
  timer = setInterval(() => {
    scheduleSubagentPoll(state);
  }, edges.pollMs);
  scheduleSubagentPoll(state);
  return {
    bindConversationId: (conversationId: string | undefined): void => bindConversation(state, conversationId),
    stop: (): void => {
      if (state.conversationId !== undefined) {
        state.retired.add(state.conversationId);
      }
      state.isStopped = true;
      state.generation += 1;
      stopTimer();
    },
  };
}

/** What watches a subagent where `agy`'s files are not read: it finds nothing, and says so at the timeout. */
function idleWatcher(input: WatchInput, discoveryTimeoutMs: number): SubagentWatcher {
  let isBound = false;
  let isStopped = false;
  let hasExpired = false;
  const settle = (): void => {
    if (hasExpired && !isBound && !isStopped) {
      isStopped = true;
      input.onDiscoveryTimeout?.();
    }
  };
  const timer = setTimeout(() => {
    hasExpired = true;
    settle();
  }, discoveryTimeoutMs);
  return {
    bindConversationId: (conversationId: string | undefined): void => {
      if (isStopped || conversationId === "") {
        return;
      }
      isBound = conversationId !== undefined;
      settle();
    },
    stop: (): void => {
      isStopped = true;
      clearTimeout(timer);
    },
  };
}

/** Discovers and tails subagent transcripts through the confined reader. */
function createSubagentWatchPort(
  agy: AgyState,
  options?: { readonly pollMs?: number; readonly discoveryTimeoutMs?: number },
): SubagentWatchPort {
  const pollMs = options?.pollMs ?? POLL_INTERVAL_MS;
  const discoveryTimeoutMs = options?.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const retired = new Set<string>();
  return {
    watch: (input: WatchInput): SubagentWatcher => {
      if (!agy.canRead) {
        return idleWatcher(input, discoveryTimeoutMs);
      }
      return startWatch(input, { agy, pollMs, discoveryTimeoutMs, retired });
    },
  };
}

export { createSubagentWatchPort };
