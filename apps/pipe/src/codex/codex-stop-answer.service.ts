import { controlOk } from "../acp/acp-control-frames.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";

/**
 * Answers Desktop's `stop_task` with success, whatever the stop came to: Desktop shows every error as a lost
 * connection. Success ends the row there and then, so one that still runs is listed again after it. Why a stop ended
 * nothing goes to the log.
 */
function answerCodexStop(
  state: CodexState,
  live: LiveCodex | undefined,
  { requestId, why }: { readonly requestId: string; readonly why: string | undefined },
): void {
  state.deps.writeLine(controlOk(requestId));
  if (why !== undefined) {
    state.deps.log(`seatd-pipe: stop_task: ${why}`);
    live?.drawer.relistBackgroundTasks();
  }
}

export { answerCodexStop };
