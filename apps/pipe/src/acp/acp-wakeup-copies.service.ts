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
 * A planner step read after turns ended, past what they already drew: none when it records the start of that, late or
 * again; its calls alone when it is a step of calls whose text they drew; else the step. What they drew past the step
 * is still awaited; a step that records none of it ends the wait.
 */
function pastRecentTurn(state: WakeupState, step: PlannerStep): PlannerStep | undefined {
  const drawn = state.recentTurnDedup?.trimStart() ?? "";
  const said = step.content.trim();
  state.recentTurnDedup = undefined;
  if (said.length === 0 || !drawn.startsWith(said)) {
    return step;
  }
  if (drawn.slice(said.length).trim().length > 0) {
    state.recentTurnDedup = drawn.slice(said.length);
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
