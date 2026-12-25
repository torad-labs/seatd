import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import { recordedOriginOf } from "../acp/acp-transcript.policy.ts";
import type { CodexState, LiveCodex, QueuedCodexAction, StoppedUnrecorded } from "./codex.types.ts";
import { stoppedMarkMessage } from "./codex-owed.policy.ts";

/*
 * Recording the messages the person stopped before Codex was given them, for Codex's next turn to carry
 * (`codex-owed.policy.ts`): at once through the Codex the session has, or, with none open, through the next one.
 */

/**
 * Records a message the person stopped before Codex was given it, as Claude Code records one: the message, then its
 * stopped mark. Recorded so, it is the next turn's to carry (`codex-owed.policy.ts`), in this process or one that
 * resumes the conversation; with no Codex to record it through, it waits to be recorded until one opens.
 */
function recordStoppedLines(
  state: CodexState,
  live: LiveCodex,
  stopped: StoppedUnrecorded & { readonly isRecorded: boolean },
): void {
  if (!stopped.isRecorded) {
    live.drawer.recordUser(stopped.uuid, stopped.message, { origin: stopped.origin });
  }
  live.drawer.recordUser(state.deps.uuid(), stoppedMarkMessage());
  state.stoppedAhead.push(stopped.message);
}

async function recordStopped(
  state: CodexState,
  live: LiveCodex | undefined,
  stopped: StoppedUnrecorded & { readonly isRecorded: boolean },
): Promise<void> {
  if (live === undefined) {
    state.stoppedUnrecorded.push(stopped);
    return;
  }
  recordStoppedLines(state, live, stopped);
  // Written before anything else reads the transcript, such as the next Codex opening.
  await live.drawer.flushTranscript();
}

/** Messages stopped while the session had no Codex to record them through are recorded through `live`. */
async function recordUnrecordedStops(state: CodexState, live: LiveCodex): Promise<void> {
  for (const stopped of state.stoppedUnrecorded.splice(0)) {
    recordStoppedLines(state, live, { ...stopped, isRecorded: false });
  }
  await live.drawer.flushTranscript();
}

function stoppedOf(
  entry: Extract<QueuedCodexAction, { readonly kind: "user" }>,
  isRecorded: boolean,
): StoppedUnrecorded & { readonly isRecorded: boolean } {
  return {
    uuid: entry.uuid,
    message: messageOf(entry),
    origin: recordedOriginOf(entry.line),
    isRecorded,
  };
}

function messageOf(entry: Extract<QueuedCodexAction, { readonly kind: "user" }>): JsonRecord {
  return recordField(entry.line, "message") ?? { role: "user", content: "" };
}

export { messageOf, recordStopped, recordUnrecordedStops, stoppedOf };
