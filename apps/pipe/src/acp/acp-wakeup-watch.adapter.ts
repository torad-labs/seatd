import type { AgyState, TranscriptWatch } from "../adapters/agy-state/agy-state.adapter.ts";
import type { WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { fullStepContentOf } from "./acp-transcript-full.policy.ts";
import {
  fullCheckpointSummaryOf,
  isChatQuestionStep,
  parseWakeupStepsFromChunk,
} from "./acp-wakeup.policy.ts";

/*
 * Event-driven transcript watcher for an active `agy` session's reactive background wakeups: watches the
 * parent directory via `inotify`/`FSEvents` with a slow safety-net timer, tracks `(ino, dev, byteOffset)` to
 * handle rotation/truncation, seeks to EOF on attach, and fetches cut summaries/reads from `transcript_full.jsonl`.
 *
 * Every look reads on from the one offset, one look at a time on one chain, so a line written at any moment is read
 * once, by whichever look comes next. What a look keeps is fixed by who asks for it, never by a mode it reads on its
 * way: the look `resumeFromEnd` asks for at the end of the person's turn keeps only what the turn did not show
 * (`isKeptAfterTurn`), and every other look keeps every step. A mode set while a look is under way is not seen by it.
 */

const FALLBACK_POLL_MS = 2000;
const NEWLINE_BYTE = 0x0a;
const FULL_TRANSCRIPT_TAIL_BYTES = 4_194_304;
const decoder = new TextDecoder();

interface WakeupWatchState {
  readonly agy: AgyState;
  readonly sessionId: string;
  onStep(step: WakeupTranscriptStep): void;
  fsWatcher: TranscriptWatch | undefined;
  lastIno: number | undefined;
  lastDev: number | undefined;
  byteOffset: number;
  isInitialized: boolean;
  isStopped: boolean;
  isPolling: boolean;
  hasPendingEvent: boolean;
  pollChain: Promise<void>;
}

function logWatchError(sessionId: string, context: string, error: unknown): void {
  if (errorCode(error) !== "ENOENT") {
    process.stderr.write(`seatd-pipe: ${context} for ${sessionId}: ${describeError(error)}\n`);
  }
}

function enqueueRead(state: WakeupWatchState, task: () => Promise<void>): Promise<void> {
  const previous = state.pollChain;
  const done = Promise.withResolvers<void>();
  state.pollChain = done.promise;
  return previous.then(async () => {
    try {
      await task();
    } catch (error: unknown) {
      logWatchError(state.sessionId, "transcript watch error", error);
    } finally {
      done.resolve();
    }
  });
}

/** What the look at the end of the person's turn keeps: what the turn's own reply did not show. */
function isKeptAfterTurn(step: WakeupTranscriptStep): boolean {
  if (step.kind !== "tool_result") {
    return step.kind === "wakeup_message" || step.kind === "checkpoint" || step.kind === "user_input";
  }
  const isBg = step.status === "RUNNING" && step.backgroundTaskId !== undefined;
  return isBg || step.subagentConversationId !== undefined || isChatQuestionStep(step);
}

function wholeOf(step: WakeupTranscriptStep, fullTail: string): WakeupTranscriptStep {
  if (step.stepIndex === undefined) {
    return step;
  }
  if (step.kind === "checkpoint") {
    const summary = fullCheckpointSummaryOf(fullTail, step.stepIndex);
    if (summary !== undefined) {
      return { ...step, summary, isTruncated: false };
    }
  } else if (step.kind === "user_input") {
    const content = fullStepContentOf(fullTail, { kind: "USER_INPUT", stepIndex: step.stepIndex });
    if (content !== undefined) {
      return { ...step, content, isTruncated: false };
    }
  } else if (step.kind === "tool_result" && isChatQuestionStep(step)) {
    const content = fullStepContentOf(fullTail, { kind: "GENERIC", stepIndex: step.stepIndex });
    if (content !== undefined) {
      return { ...step, content, isTruncated: false };
    }
  }
  return step;
}

async function wholeStepOf(
  state: WakeupWatchState,
  step: WakeupTranscriptStep,
): Promise<WakeupTranscriptStep> {
  const isCut =
    (step.kind === "checkpoint" ||
      step.kind === "user_input" ||
      (step.kind === "tool_result" && isChatQuestionStep(step))) &&
    step.isTruncated === true;
  if (!isCut) {
    return step;
  }
  try {
    const slice = await state.agy.readFullTranscriptTail(state.sessionId, FULL_TRANSCRIPT_TAIL_BYTES);
    if (slice !== undefined) {
      return wholeOf(step, decoder.decode(slice.bytes));
    }
  } catch (error: unknown) {
    logWatchError(state.sessionId, "could not read full transcript tail", error);
  }
  return step;
}

function hasFileReplacedOrTruncated(
  state: WakeupWatchState,
  identity: { readonly size: number; readonly ino: number; readonly dev: number },
): boolean {
  const isNewInode =
    state.lastIno !== undefined && (identity.ino !== state.lastIno || identity.dev !== state.lastDev);
  return isNewInode || identity.size < state.byteOffset;
}

async function ensureFsWatch(state: WakeupWatchState, onTrigger: () => void): Promise<void> {
  if (state.isStopped || state.fsWatcher !== undefined) {
    return;
  }
  const watch = await state.agy.watchTranscript(state.sessionId, {
    onEvent: onTrigger,
    onError: (): void => {
      state.fsWatcher = undefined;
    },
  });
  if (state.isStopped) {
    watch?.close();
    return;
  }
  state.fsWatcher = watch;
}

async function readAndEmit(
  state: WakeupWatchState,
  isAfterTurn: boolean,
  onTrigger: () => void,
): Promise<void> {
  if (state.isStopped) {
    return;
  }
  try {
    await ensureFsWatch(state, onTrigger);
    const identity = await state.agy.statTranscript(state.sessionId);
    if (identity === undefined) {
      return;
    }
    if (hasFileReplacedOrTruncated(state, identity)) {
      state.byteOffset = 0;
    }
    state.lastIno = identity.ino;
    state.lastDev = identity.dev;
    if (identity.size <= state.byteOffset) {
      return;
    }
    const slice = await state.agy.readTranscript(state.sessionId, {
      from: state.byteOffset,
      to: identity.size,
    });
    if (state.isStopped || slice === undefined) {
      return;
    }
    const lastNewline = slice.bytes.lastIndexOf(NEWLINE_BYTE);
    if (lastNewline === -1) {
      return;
    }
    state.byteOffset += lastNewline + 1;
    const read = parseWakeupStepsFromChunk(decoder.decode(slice.bytes.subarray(0, lastNewline))).filter(
      (candidate) => !isAfterTurn || isKeptAfterTurn(candidate),
    );
    for (const step of await Promise.all(read.map((candidate) => wholeStepOf(state, candidate)))) {
      if (state.isStopped) {
        return;
      }
      state.onStep(step);
    }
  } catch (error: unknown) {
    logWatchError(state.sessionId, "transcript read error", error);
  }
}

async function pollOrInitialize(state: WakeupWatchState, trigger: () => void): Promise<void> {
  if (state.isStopped) {
    return;
  }
  if (!state.isInitialized) {
    await initializeBaseline(state, trigger);
    return;
  }
  await readAndEmit(state, false, trigger);
}

function schedulePoll(state: WakeupWatchState): void {
  if (state.isStopped || !state.isInitialized) {
    return;
  }
  if (state.isPolling) {
    state.hasPendingEvent = true;
    return;
  }
  state.isPolling = true;
  const trigger = (): void => schedulePoll(state);
  void enqueueRead(state, async () => {
    try {
      await pollOrInitialize(state, trigger);
    } finally {
      state.isPolling = false;
      if (state.hasPendingEvent && !state.isStopped) {
        state.hasPendingEvent = false;
        schedulePoll(state);
      }
    }
  }).catch((error: unknown) => logWatchError(state.sessionId, "transcript poll schedule error", error));
}

async function initializeBaseline(state: WakeupWatchState, onTrigger: () => void): Promise<void> {
  try {
    const identity = await state.agy.statTranscript(state.sessionId);
    if (identity !== undefined) {
      state.byteOffset = identity.size;
      state.lastIno = identity.ino;
      state.lastDev = identity.dev;
    }
  } catch (error: unknown) {
    logWatchError(state.sessionId, "transcript baseline stat error", error);
    return;
  }
  state.isInitialized = true;
  await ensureFsWatch(state, onTrigger).catch((error: unknown) => {
    logWatchError(state.sessionId, "transcript watch attach error", error);
  });
}

type WatchInput = Parameters<WakeupWatchPort["watch"]>[0];

const NOOP_WATCHER: WakeupWatcher = {
  resumeFromEnd: (): Promise<void> => Promise.resolve(),
  pollNow: (): Promise<void> => Promise.resolve(),
  stop: (): void => undefined,
};

function createWakeupWatchPort(agy: AgyState, options?: { readonly pollMs?: number }): WakeupWatchPort {
  const pollMs = options?.pollMs ?? FALLBACK_POLL_MS;
  return {
    watch: (input: WatchInput): WakeupWatcher => {
      if (!agy.canRead || input.agySessionId.length === 0) {
        return NOOP_WATCHER;
      }
      const state: WakeupWatchState = {
        agy,
        sessionId: input.agySessionId,
        onStep: input.onStep,
        fsWatcher: undefined,
        lastIno: undefined,
        lastDev: undefined,
        byteOffset: 0,
        isInitialized: false,
        isStopped: false,
        isPolling: false,
        hasPendingEvent: false,
        pollChain: Promise.resolve(),
      };
      const trigger = (): void => schedulePoll(state);
      const timer = setInterval(trigger, pollMs);
      return {
        resumeFromEnd: (): Promise<void> =>
          enqueueRead(state, async () => {
            if (state.isStopped) {
              return;
            }
            if (!state.isInitialized) {
              await initializeBaseline(state, trigger);
              return;
            }
            await readAndEmit(state, true, trigger);
          }),
        pollNow: (): Promise<void> => enqueueRead(state, () => pollOrInitialize(state, trigger)),
        stop: (): void => {
          state.isStopped = true;
          state.fsWatcher?.close();
          state.fsWatcher = undefined;
          clearInterval(timer);
        },
      };
    },
  };
}

export { createWakeupWatchPort };
