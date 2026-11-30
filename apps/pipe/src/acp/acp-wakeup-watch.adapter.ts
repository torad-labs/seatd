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
 * parent directory via `inotify`/`FSEvents` (surviving atomic rename/replace and waking in <1 ms) with a slow
 * safety-net timer for pre-creation or OS watch-limit fallback, tracks `(ino, dev, byteOffset)` to detect
 * rotation/truncation cleanly, seeks to EOF once on attach, and delivers `[Message]` + `RUNNING` background
 * registrations, `agy`'s compactions and its reads even while paused during user turns. A compaction's summary and a
 * long message's read are cut short in `transcript.jsonl`, so each is read whole from the end of
 * `transcript_full.jsonl` beside it.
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
  isPaused: boolean;
  isStopped: boolean;
  isPolling: boolean;
  hasPendingEvent: boolean;
  pollChain: Promise<void>;
}

function enqueueRead(state: WakeupWatchState, task: () => Promise<void>): Promise<void> {
  const next = state.pollChain.then(task, task);
  state.pollChain = next;
  return next;
}

/**
 * A look that passes over a turn's own replies and results still delivers what is nobody's to draw twice: a finished
 * background task, a compaction, a command sent to the background, and a read, which says `agy` holds a message
 * whenever it is seen.
 */
function isAllowedWhilePaused(step: WakeupTranscriptStep): boolean {
  return (
    step.kind === "wakeup_message" ||
    step.kind === "checkpoint" ||
    step.kind === "user_input" ||
    isChatQuestionStep(step) ||
    (step.kind === "tool_result" && step.status === "RUNNING" && step.backgroundTaskId !== undefined)
  );
}

/** The cut step with its whole content, when the end of the full transcript holds it. */
function wholeOf(step: WakeupTranscriptStep, fullTail: string): WakeupTranscriptStep {
  if (step.kind === "checkpoint" && step.stepIndex !== undefined) {
    const summary = fullCheckpointSummaryOf(fullTail, step.stepIndex);
    if (summary !== undefined) {
      return { ...step, summary, isTruncated: false };
    }
  }
  if (step.kind === "user_input" && step.stepIndex !== undefined) {
    const content = fullStepContentOf(fullTail, { kind: "USER_INPUT", stepIndex: step.stepIndex });
    if (content !== undefined) {
      return { ...step, content, isTruncated: false };
    }
  }
  if (step.kind === "tool_result" && isChatQuestionStep(step) && step.stepIndex !== undefined) {
    const content = fullStepContentOf(fullTail, { kind: "GENERIC", stepIndex: step.stepIndex });
    if (content !== undefined) {
      return { ...step, content, isTruncated: false };
    }
  }
  return step;
}

/** The step as read, or a compaction or a read with its whole content when `transcript.jsonl` cut it short. */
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
    // The cut step is delivered as it is: a cut summary still says what the conversation is about, and a cut read
    // is one no message is matched to.
    if (errorCode(error) !== "ENOENT") {
      process.stderr.write(
        `seatd-pipe: could not read full transcript tail for ${state.sessionId}: ${describeError(error)}\n`,
      );
    }
  }
  return step;
}

function hasFileReplacedOrTruncated(
  state: WakeupWatchState,
  identity: { readonly size: number; readonly ino: number; readonly dev: number },
): boolean {
  const isDifferentInode =
    state.lastIno !== undefined && (identity.ino !== state.lastIno || identity.dev !== state.lastDev);
  return isDifferentInode || identity.size < state.byteOffset;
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
  } else {
    state.fsWatcher = watch;
  }
}

async function readAndEmit(
  state: WakeupWatchState,
  isPausedRead: boolean,
  onTrigger: () => void,
): Promise<void> {
  if (state.isStopped) {
    return;
  }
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
  try {
    const slice = await state.agy.readTranscript(state.sessionId, {
      from: state.byteOffset,
      to: identity.size,
    });
    if (state.isStopped || slice === undefined) {
      return;
    }
    const { bytes } = slice;
    const lastNewline = bytes.lastIndexOf(NEWLINE_BYTE);
    if (lastNewline === -1) {
      return;
    }
    state.byteOffset += lastNewline + 1;
    const complete = decoder.decode(bytes.subarray(0, lastNewline));
    const read = parseWakeupStepsFromChunk(complete).filter(
      (candidate) => !isPausedRead || isAllowedWhilePaused(candidate),
    );
    for (const step of await Promise.all(read.map((candidate) => wholeStepOf(state, candidate)))) {
      if (state.isStopped) {
        return;
      }
      state.onStep(step);
    }
  } catch (error: unknown) {
    // Log unexpected transcript read errors while agy writes to its transcript.
    if (errorCode(error) !== "ENOENT") {
      process.stderr.write(
        `seatd-pipe: transcript read error for ${state.sessionId}: ${describeError(error)}\n`,
      );
    }
  }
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
      await readAndEmit(state, state.isPaused, trigger);
    } finally {
      state.isPolling = false;
      if (state.hasPendingEvent && !state.isStopped) {
        state.hasPendingEvent = false;
        schedulePoll(state);
      }
    }
  });
}

async function initializeBaseline(state: WakeupWatchState, onTrigger: () => void): Promise<void> {
  const identity = await state.agy.statTranscript(state.sessionId);
  if (identity !== undefined) {
    state.byteOffset = identity.size;
    state.lastIno = identity.ino;
    state.lastDev = identity.dev;
  }
  state.isInitialized = true;
  state.isPaused = false;
  await ensureFsWatch(state, onTrigger);
}

type WatchInput = Parameters<WakeupWatchPort["watch"]>[0];

function wakeupStateOf(agy: AgyState, input: WatchInput): WakeupWatchState {
  return {
    agy,
    sessionId: input.agySessionId,
    onStep: input.onStep,
    fsWatcher: undefined,
    lastIno: undefined,
    lastDev: undefined,
    byteOffset: 0,
    isInitialized: false,
    isPaused: true,
    isStopped: false,
    isPolling: false,
    hasPendingEvent: false,
    pollChain: Promise.resolve(),
  };
}

function startWatch(state: WakeupWatchState, pollMs: number): WakeupWatcher {
  const trigger = (): void => schedulePoll(state);
  const timer = setInterval(trigger, pollMs);
  return {
    pause: (): void => {
      state.isPaused = true;
    },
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
        if (!state.isStopped) {
          state.isPaused = false;
        }
      }),
    pollNow: (): Promise<void> =>
      enqueueRead(state, async () => {
        if (!state.isStopped && state.isInitialized) {
          await readAndEmit(state, state.isPaused, trigger);
        }
      }),
    stop: (): void => {
      state.isStopped = true;
      state.isPaused = true;
      state.fsWatcher?.close();
      state.fsWatcher = undefined;
      clearInterval(timer);
    },
  };
}

/** Creates an inotify/FSEvents-backed watcher over the confined transcript reader. */
function createWakeupWatchPort(agy: AgyState, options?: { readonly pollMs?: number }): WakeupWatchPort {
  const pollMs = options?.pollMs ?? FALLBACK_POLL_MS;
  return {
    watch: (input: WatchInput): WakeupWatcher => {
      if (!agy.canRead || input.agySessionId.length === 0) {
        return {
          pause: (): void => undefined,
          resumeFromEnd: (): Promise<void> => Promise.resolve(),
          pollNow: (): Promise<void> => Promise.resolve(),
          stop: (): void => undefined,
        };
      }
      return startWatch(wakeupStateOf(agy, input), pollMs);
    },
  };
}

export { createWakeupWatchPort };
