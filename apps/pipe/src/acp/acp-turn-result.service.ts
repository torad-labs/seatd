import type { TurnEnd } from "./acp.types.ts";
import { resultFrame } from "./acp-frames.policy.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/** The one result of a turn that ended: what it used and what went wrong in it. */
function tellResult(state: DrawerState, end: TurnEnd): void {
  const { usage, model, window, durationMs, error } = end;
  state.deps.onTurnOutput?.({
    kind: "used",
    model,
    window,
    tokens: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadInputTokens,
      cacheWritten: usage.cacheCreationInputTokens,
    },
    billed: end.promptTokens,
    context: end.contextTokens,
    durationMs,
    error,
  });
  state.deps.writeLine(resultFrame(state.frameContext, end));
}

export { tellResult };
