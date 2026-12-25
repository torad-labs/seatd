import type { PipeWrite } from "./pipe-session.port.ts";
import type { SessionState } from "./pipe-session-memory.types.ts";

/* What the memory Claude Code session's launcher answers a line seatd hands it (`pipe-session.memory.ts`). */

const MEMORY_SETTLE_MS = 2000;
const MEMORY_QUEUED_AFTER_MS = 500;

function wrote(state: SessionState): Exclude<PipeWrite, { readonly settleMs: number }> | undefined {
  if (!state.hasLines) {
    return { kind: "noLine" };
  }
  if (state.mode === "notTaken") {
    return { kind: "notTaken", reason: "the seat's launcher has never asked for input, so it carries none" };
  }
  return undefined;
}

function answerOf(state: SessionState): Extract<PipeWrite, { readonly settleMs: number }> {
  if (state.mode === "written") {
    return { kind: "written", settleMs: MEMORY_SETTLE_MS, queuedAfterMs: MEMORY_QUEUED_AFTER_MS };
  }
  return { kind: "unconfirmed", settleMs: MEMORY_SETTLE_MS, queuedAfterMs: MEMORY_QUEUED_AFTER_MS };
}

export { answerOf, MEMORY_SETTLE_MS, wrote };
