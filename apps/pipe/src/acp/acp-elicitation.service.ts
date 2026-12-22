import type { AcpConnection, JsonRecord, JsonValue, ToolCard } from "./acp.types.ts";
import { openCard } from "./acp-card-close.service.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { elicitationPlanOf } from "./acp-elicitation.policy.ts";
import type {
  AnsweredQuestionSummary,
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

/*
 * Runtime bridge for `agy acp` `elicitation/create` requests:
 * - always prompts Desktop via `AskUserQuestion` `can_use_tool` (never bypassed in `bypassPermissions` mode);
 * - splits `> 4` questions into sequential `<= 4`-question batches;
 * - translates `allow`, `deny`, `interrupt`, and mid-question human chat messages into `accept`, `decline`, and
 *   `cancel` ACP elicitation results, and supplies Desktop's `AskUserQuestion` `tool_result` text;
 * - closes every open card, tool permissions included, when the person types instead of answering.
 */

const DECLINED_TEXT = "The user declined to answer these questions.";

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
    readonly agyRequestId: JsonValue;
    readonly plan: ElicitationPlan;
    readonly batchIndex: number;
    readonly content: Record<string, JsonValue>;
    readonly summaries: readonly AnsweredQuestionSummary[];
  },
): void {
  const card = batchCardOf(next.plan, next.batchIndex);
  if (card === undefined) {
    live.connection.respond(next.agyRequestId, { action: "cancel" });
    return;
  }
  const batchToolUseId = batchToolUseIdOf(next.plan, next.batchIndex);
  const toolUseId = live.drawer.presentToolCard(batchToolUseId, card);
  const questionId = state.deps.uuid();
  const pending: PendingElicitation = {
    kind: "elicitation",
    agyRequestId: next.agyRequestId,
    plan: next.plan,
    batchIndex: next.batchIndex,
    batchToolUseId,
    toolUseId,
    content: next.content,
    summaries: next.summaries,
  };
  openCard(state, questionId, pending);
  state.interaction.openPrompt(
    live.connection,
    promptAskedOf(card, {
      prompt: questionId,
      native: JSON.stringify(next.agyRequestId),
      ask: "question",
      call: toolUseId,
    }),
  );
  tellSessionState(state, live);
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card }));
}

/** Handles an incoming `elicitation/create` JSON-RPC request from `agy acp`. */
function handleElicitationRequest(
  state: AcpSessionState,
  connection: AcpConnection,
  request: { readonly id: JsonValue; readonly params: JsonRecord },
): void {
  const { live } = state;
  if (live === undefined || live.connection !== connection) {
    connection.respond(request.id, { action: "cancel" });
    return;
  }
  const plan = elicitationPlanOf(request.params, () => `ask_${state.deps.uuid()}`);
  if (plan === undefined) {
    live.connection.respond(request.id, { action: "decline" });
    return;
  }
  emitElicitationBatch(state, live, {
    agyRequestId: request.id,
    plan,
    batchIndex: 0,
    content: {},
    summaries: [],
  });
}

function settleElicitationCard(
  live: LiveSession | undefined,
  pending: PendingElicitation,
  text: string,
): void {
  if (pending.batchIndex > 0 || pending.plan.isSyntheticToolCall) {
    live?.drawer.completeSyntheticToolUse(pending.batchToolUseId, text);
  }
  if (!pending.plan.isSyntheticToolCall) {
    live?.drawer.setToolResultOverride(pending.plan.toolCallId, text);
  }
}

function declinePendingElicitation(live: LiveSession, pending: PendingElicitation): void {
  settleElicitationCard(live, pending, DECLINED_TEXT);
  live.connection.respond(pending.agyRequestId, { action: "decline" });
}

function finishElicitationAccept(
  live: LiveSession,
  pending: PendingElicitation,
  settled: {
    readonly finalResult: string;
    readonly batchResult: string;
    readonly mergedContent: Record<string, JsonValue>;
  },
): void {
  if (pending.batchIndex > 0) {
    live.drawer.completeSyntheticToolUse(pending.batchToolUseId, settled.batchResult);
  }
  if (pending.plan.isSyntheticToolCall) {
    live.drawer.completeSyntheticToolUse(pending.plan.toolCallId, settled.finalResult);
  } else {
    live.drawer.setToolResultOverride(pending.plan.toolCallId, settled.finalResult);
  }
  live.connection.respond(pending.agyRequestId, { action: "accept", content: settled.mergedContent });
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
  const body = recordField(response, "response");
  // An answer naming another question's card is not this one's.
  const answeredFor = stringField(body, "toolUseID");
  const isAllowed =
    stringField(response, "subtype") === "success" &&
    stringField(body, "behavior") === "allow" &&
    (answeredFor === undefined || answeredFor === pending.toolUseId);
  if (!isAllowed) {
    state.interaction.settlePrompt(questionId, "denied");
    declinePendingElicitation(live, pending);
    return;
  }
  const batch = pending.plan.batches[pending.batchIndex];
  if (batch === undefined) {
    live.connection.respond(pending.agyRequestId, { action: "cancel" });
    return;
  }
  const parsed = parseElicitationBatchAnswer(batch, recordField(body, "updatedInput"));
  if (!parsed.isComplete) {
    state.interaction.settlePrompt(questionId, "denied");
    declinePendingElicitation(live, pending);
    return;
  }
  // Before the next questions are asked: `agy` asked them all in one request.
  state.interaction.settlePrompt(questionId, "answered");
  const mergedContent: Record<string, JsonValue> = { ...pending.content, ...parsed.content };
  const mergedSummaries = [...pending.summaries, ...parsed.summaries];
  const batchResult = formatAskUserQuestionResult(parsed.summaries);
  const nextIndex = pending.batchIndex + 1;
  if (nextIndex < pending.plan.batches.length) {
    if (pending.batchIndex > 0 || pending.plan.isSyntheticToolCall) {
      live.drawer.completeSyntheticToolUse(pending.batchToolUseId, batchResult);
    }
    emitElicitationBatch(state, live, {
      agyRequestId: pending.agyRequestId,
      plan: pending.plan,
      batchIndex: nextIndex,
      content: mergedContent,
      summaries: mergedSummaries,
    });
    return;
  }
  finishElicitationAccept(live, pending, {
    finalResult: formatAskUserQuestionResult(mergedSummaries),
    batchResult,
    mergedContent,
  });
}

/**
 * Puts `entry` back first in the queue while a card is open, as `agy` would refuse it at the door: taken while it
 * waited for its hooks or a mode change, it waits for the card's answer as a message still queued does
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

export { handleElicitationRequest, settleElicitationCard, settleElicitationResponse, waitsForCard };
