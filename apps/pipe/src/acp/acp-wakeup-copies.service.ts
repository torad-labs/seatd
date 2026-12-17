import type { WakeupTranscriptStep } from "./acp.types.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import type { ActivePrompt } from "./acp-turn-steer.types.ts";
import type { WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * What a turn already drew that one of `agy`'s two channels may still send after it (`acp-wakeup.service.ts`): ACP's
 * copy of a reply, and the transcript's record of a reply ACP drew. Each is known for what it is and not drawn again.
 */

/**
 * ACP may still send `text`, which was drawn, after this: each copy is a repeat, until ACP says something else. Its
 * thought before it too, when `isThoughtDrawn`. `prompt` is the person's prompt it answers; none in `agy`'s own turn.
 */
function awaitReplyCopy(
  state: WakeupState,
  text: string,
  copy: { readonly prompt: ActivePrompt | undefined; readonly isThoughtDrawn: boolean },
): void {
  state.lateReplyTail = text;
  state.lateReplyWhole = text;
  state.hasReadLateReply = false;
  state.isLateThoughtRepeat = copy.isThoughtDrawn;
  state.lateReplyPrompt = copy.prompt;
}

type PlannerStep = Extract<WakeupTranscriptStep, { readonly kind: "planner" }>;

/**
 * The first planner step read after a turn ended, past what that turn already drew: none when it is the turn's reply,
 * recorded late or again; its calls alone when it is a step of calls whose text the turn drew; else the step.
 */
function pastRecentTurn(state: WakeupState, step: PlannerStep): PlannerStep | undefined {
  const dedup = state.recentTurnDedup;
  state.recentTurnDedup = undefined;
  if (dedup === undefined || step.content.trim() !== dedup) {
    return step;
  }
  if (step.toolCalls.length > 0) {
    return { ...step, content: "" };
  }
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  return undefined;
}

export { awaitReplyCopy, pastRecentTurn };
