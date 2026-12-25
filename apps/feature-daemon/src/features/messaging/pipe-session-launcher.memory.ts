import type { PipeWrite } from "./pipe-session.port.ts";
import type { SessionState } from "./pipe-session-memory.types.ts";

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

export { answerOf, launcherRefusalOf, MEMORY_SETTLE_MS, wrote };
