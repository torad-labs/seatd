import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { PipeWrite } from "./pipe-session.port.ts";
import type { LauncherMode, PipeSessionMemoryControls, SessionState } from "./pipe-session-memory.types.ts";

/* What the memory Claude Code session's launcher answers a line seatd hands it (`pipe-session.memory.ts`). */

const MEMORY_SETTLE_MS = 2000;
const MEMORY_QUEUED_AFTER_MS = 500;
const NOT_ASKING = "the seat's launcher has never asked for input, so it carries none";

function wrote(state: SessionState): Exclude<PipeWrite, { readonly settleMs: number }> | undefined {
  if (!state.hasLines) {
    return { kind: "noLine" };
  }
  if (state.mode === "notTaken") {
    return { kind: "notTaken", reason: NOT_ASKING, wait: "launcher-not-asking" };
  }
  if (state.mode === "handedBack") {
    return {
      kind: "notTaken",
      reason: "the session is switching models",
      wait: "launcher-busy",
      isHandedBack: true,
    };
  }
  if (state.mode === "inputClosed") {
    return { kind: "notTaken", reason: "the program's input closed before the line went in" };
  }
  return undefined;
}

function answerOf(state: SessionState): Extract<PipeWrite, { readonly settleMs: number }> {
  if (state.mode === "written") {
    return { kind: "written", settleMs: MEMORY_SETTLE_MS, queuedAfterMs: MEMORY_QUEUED_AFTER_MS };
  }
  return { kind: "unconfirmed", settleMs: MEMORY_SETTLE_MS, queuedAfterMs: MEMORY_QUEUED_AFTER_MS };
}

/** Why the launcher takes no line at all, until it asks. */
function launcherRefusalOf(
  state: SessionState,
): { readonly reason: typeof NOT_ASKING; readonly failureKind: "launcher-not-asking" } | undefined {
  if (state.hasLauncherAsked) {
    return undefined;
  }
  return { reason: NOT_ASKING, failureKind: "launcher-not-asking" };
}

/** How the program's profile and launcher are set up, for a test. */
function setupOf(
  state: SessionState,
): Pick<
  PipeSessionMemoryControls,
  | "setLauncher"
  | "setHasLines"
  | "setTarget"
  | "setTargetPending"
  | "setLauncherAsked"
  | "setShowsDequeue"
  | "setShowsQueuedWords"
  | "setShowsCancelRemoval"
  | "setIgnoresCancel"
  | "setSilent"
  | "holdNextCancelAnswer"
> {
  return {
    setLauncher: (mode: LauncherMode): void => {
      state.mode = mode;
    },
    setHasLines: (hasLines: boolean): void => {
      state.hasLines = hasLines;
    },
    setTarget: (target: PipeTarget | undefined): void => {
      state.target = target;
    },
    setTargetPending: (isPending: boolean): void => {
      state.isTargetPending = isPending;
    },
    setLauncherAsked: (hasAsked: boolean): void => {
      state.hasLauncherAsked = hasAsked;
    },
    setShowsDequeue: (isShown: boolean): void => {
      state.isDequeueShown = isShown;
    },
    setShowsQueuedWords: (isShown: boolean): void => {
      state.isQueuedWordsShown = isShown;
    },
    setShowsCancelRemoval: (isShown: boolean): void => {
      state.isCancelRemovalShown = isShown;
    },
    setIgnoresCancel: (isIgnored: boolean): void => {
      state.isCancelIgnored = isIgnored;
    },
    setSilent: (isSilent: boolean): void => {
      state.isSilent = isSilent;
    },
    holdNextCancelAnswer: (): (() => void) => {
      const gate = Promise.withResolvers<void>();
      state.cancelAnswerHeld = gate.promise;
      return gate.resolve;
    },
  };
}

export { answerOf, launcherRefusalOf, MEMORY_QUEUED_AFTER_MS, MEMORY_SETTLE_MS, setupOf, wrote };
