import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { openCard } from "./acp-card-close.service.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { elicitationPlanOf } from "./acp-elicitation.policy.ts";
import type {
  AnsweredQuestionSummary,
  ElicitationBatch,
  ElicitationPlan,
  PendingElicitation,
} from "./acp-elicitation.types.ts";
import {
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "./acp-elicitation-answers.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { promptAskedOf } from "./acp-prompt-asked.policy.ts";
import { putBackInQueue } from "./acp-scheduler.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";
import { holdAsk, UNANSWERED } from "./acp-waiting-asks.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * The questions `agy` asks the person (`ask_question`):
 * - always prompts Desktop via `AskUserQuestion` `can_use_tool` (never bypassed in `bypassPermissions` mode);
 * - splits `> 4` questions into sequential `<= 4`-question batches;
 * - answers `agy` with the text Desktop shows as the questions' result, which `agy` reads as the call's;
 * - closes every open card, tool permissions included, when the person types instead of answering.
 */

const DECLINED_TEXT = "The user declined to answer these questions.";
const UNREADABLE =
  "This call asked no question. Call ask_question again with the question as plain text, and its options if it has any.";

function batchToolUseIdOf(plan: ElicitationPlan, batchIndex: number): string {
  if (batchIndex === 0) {
    return plan.toolCallId;
  }
  return `${plan.toolCallId}-${batchIndex + 1}`;
}

function batchCardOf(plan: ElicitationPlan, batchIndex: number): ToolCard | undefined {
  const batch = plan.batches[batchIndex];
  if (batch === undefined) {
    return undefined;
  }
  return {
    name: "AskUserQuestion",
    input: batch.cardInput,
    title: "AskUserQuestion",
    trackedTask: undefined,
  };
}

function emitElicitationBatch(
  state: AcpSessionState,
  live: LiveSession,
  next: {
    readonly plan: ElicitationPlan;
    readonly batchIndex: number;
    readonly summaries: readonly AnsweredQuestionSummary[];
  },
): void {
  const card = batchCardOf(next.plan, next.batchIndex);
  if (card === undefined) {
    live.connection.reply(next.plan.toolCallId, UNREADABLE);
    return;
  }
  const batchToolUseId = batchToolUseIdOf(next.plan, next.batchIndex);
  const toolUseId = live.drawer.presentToolCard(batchToolUseId, card);
  const questionId = state.deps.uuid();
  const pending: PendingElicitation = {
    kind: "elicitation",
    plan: next.plan,
    batchIndex: next.batchIndex,
    batchToolUseId,
    toolUseId,
    summaries: next.summaries,
  };
  openCard(state, questionId, pending);
  state.interaction.openPrompt(
    live.connection,
    promptAskedOf(card, {
      prompt: questionId,
      native: next.plan.toolCallId,
      ask: "question",
      call: toolUseId,
    }),
  );
  tellSessionState(state, live);
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card }));
}

/** Asks the person `agy`'s questions, once the turn whose end is being written is over. */
function askQuestions(
  state: AcpSessionState,
  live: LiveSession,
  question: Extract<AgyNews, { readonly kind: "question" }>,
): void {
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  state.wakeup?.onAgentAsk();
  const plan = elicitationPlanOf(question.id, recordField(question.call, "rawInput") ?? {});
  if (plan === undefined) {
    live.connection.reply(question.id, UNREADABLE);
    return;
  }
  const ask = (): void => emitElicitationBatch(state, live, { plan, batchIndex: 0, summaries: [] });
  const refuse = (): void => live.connection.reply(question.id, UNANSWERED);
  if (!holdAsk(state, { callId: question.id, isSubagents: false, ask, refuse })) {
    ask();
  }
}

function settleElicitationCard(
  live: LiveSession | undefined,
  pending: PendingElicitation,
  text: string,
): void {
  if (pending.batchIndex > 0) {
    live?.drawer.completeSyntheticToolUse(pending.batchToolUseId, text);
  }
}

/** The questions are over: `agy` reads `text` as their result, and Desktop is shown it. */
function answerQuestions(
  live: LiveSession,
  pending: PendingElicitation,
  said: { readonly text: string; readonly batchText?: string },
): void {
  settleElicitationCard(live, pending, said.batchText ?? said.text);
  live.connection.reply(pending.plan.toolCallId, said.text);
}

/**
 * The person's answers to the card `toolUseId` of `batch`; nothing when they declined it, left one out, or the answer
 * names another question's card.
 */
function answersOf(
  response: JsonRecord,
  asked: { readonly toolUseId: string; readonly batch: ElicitationBatch },
): readonly AnsweredQuestionSummary[] | undefined {
  const body = recordField(response, "response");
  const answeredFor = stringField(body, "toolUseID");
  const isAllowed =
    stringField(response, "subtype") === "success" &&
    stringField(body, "behavior") === "allow" &&
    (answeredFor === undefined || answeredFor === asked.toolUseId);
  if (!isAllowed) {
    return undefined;
  }
  const parsed = parseElicitationBatchAnswer(asked.batch, recordField(body, "updatedInput"));
  if (!parsed.isComplete) {
    return undefined;
  }
  return parsed.summaries;
}

/** Settles one `AskUserQuestion` `control_response` batch, advancing to the next batch or answering `agy`. */
function settleElicitationResponse(
  state: AcpSessionState,
  questionId: string,
  answered: { readonly pending: PendingElicitation; readonly response: JsonRecord },
): void {
  const { live } = state;
  const { pending, response } = answered;
  if (live === undefined) {
    return;
  }
  const batch = pending.plan.batches[pending.batchIndex];
  if (batch === undefined) {
    live.connection.reply(pending.plan.toolCallId, UNREADABLE);
    return;
  }
  const answers = answersOf(response, { toolUseId: pending.toolUseId, batch });
  if (answers === undefined) {
    state.interaction.settlePrompt(questionId, "denied");
    answerQuestions(live, pending, { text: DECLINED_TEXT });
    return;
  }
  // Before the next questions are asked: `agy` asked them all in one call.
  state.interaction.settlePrompt(questionId, "answered");
  const mergedSummaries = [...pending.summaries, ...answers];
  const batchResult = formatAskUserQuestionResult(answers);
  const nextIndex = pending.batchIndex + 1;
  if (nextIndex < pending.plan.batches.length) {
    settleElicitationCard(live, pending, batchResult);
    emitElicitationBatch(state, live, {
      plan: pending.plan,
      batchIndex: nextIndex,
      summaries: mergedSummaries,
    });
    return;
  }
  answerQuestions(live, pending, {
    text: formatAskUserQuestionResult(mergedSummaries),
    batchText: batchResult,
  });
}

/**
 * Puts `entry` back first in the queue while a card is open: taken while it waited for its hooks or a mode change, it
 * waits for the card's answer as a message still queued does
 * (`nextRunnableActionIndex`).
 */
function waitsForCard(
  state: AcpSessionState,
  entry: QueuedUserAction,
  pending: InboxPrompt | undefined,
): boolean {
  if (state.pendingPermissions.size === 0) {
    return false;
  }
  if (pending !== undefined) {
    state.steer.inboxPrompts.delete(entry.uuid);
  }
  putBackInQueue(state, entry, { at: 0 });
  return true;
}

export { answersOf, askQuestions, settleElicitationCard, settleElicitationResponse, waitsForCard };
