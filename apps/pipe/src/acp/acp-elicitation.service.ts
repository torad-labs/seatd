import type { AcpConnection, JsonRecord, JsonValue, ToolCard } from "./acp.types.ts";
import { closeCard } from "./acp-card-close.service.ts";
import { permissionOutcomeOf, pickPermissionOption } from "./acp-control.policy.ts";
import { canUseToolRequest, controlCancelRequest } from "./acp-control-frames.policy.ts";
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
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";
import { isTypedTurn, queuedOriginOf } from "./acp-typed-turn.policy.ts";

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
  live.drawer.presentToolCard(batchToolUseId, card);
  const questionId = state.deps.uuid();
  const pending: PendingElicitation = {
    kind: "elicitation",
    agyRequestId: next.agyRequestId,
    plan: next.plan,
    batchIndex: next.batchIndex,
    batchToolUseId,
    content: next.content,
    summaries: next.summaries,
  };
  state.pendingPermissions.set(questionId, pending);
  tellSessionState(state, live);
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId: batchToolUseId, card }));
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
  pending: PendingElicitation,
  response: JsonRecord,
): void {
  const { live } = state;
  if (live === undefined) {
    return;
  }
  const body = recordField(response, "response");
  const isAllowed =
    stringField(response, "subtype") === "success" && stringField(body, "behavior") === "allow";
  if (!isAllowed) {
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
    declinePendingElicitation(live, pending);
    return;
  }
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

/** A message the person typed in Desktop, not one an agent sent through the `seatd` inbox or a peer socket. */
function isTypedByHuman(line: JsonRecord): boolean {
  return (
    line.seatdInbox !== true &&
    line.text_not_typed !== true &&
    line.isSynthetic !== true &&
    line.initiator !== "other" &&
    isTypedTurn({ origin: queuedOriginOf(line) })
  );
}

function canHumanAnswerOpenCard(state: AcpSessionState, line: JsonRecord): boolean {
  if (!isTypedByHuman(line)) {
    return false;
  }
  const priority = stringField(line, "priority");
  if (priority === "now") {
    return true;
  }
  return (priority === undefined || priority === "next") && state.deps.canSteerTurns === true;
}

/**
 * The person typed instead of answering: every open card is closed so their message goes into the turn at once, as
 * `agy` takes no message while one is open. A question is cancelled ("Answered in chat."), a tool permission is
 * denied, and a place approval is refused. "later" leaves the cards open, and so does a message from an agent here.
 */
function closeOpenCardsForHuman(state: AcpSessionState, line: JsonRecord): void {
  if (!canHumanAnswerOpenCard(state, line) || state.pendingPermissions.size === 0) {
    return;
  }
  for (const [questionId, pending] of [...state.pendingPermissions.entries()]) {
    closeCard(state, questionId);
    if (pending.kind === "elicitation") {
      settleElicitationCard(state.live, pending, "Answered in chat.");
      state.live?.connection.respond(pending.agyRequestId, { action: "cancel" });
    } else if (pending.kind === "place" || pending.kind === "change") {
      pending.resolve("Session approval cancelled by a new chat message.");
    } else {
      const denied = pickPermissionOption(pending.options, "reject");
      state.live?.drawer.noteLeaveRefused(pending.toolUseId);
      state.live?.connection.respond(pending.agyRequestId, permissionOutcomeOf(denied));
    }
    state.deps.writeLine(controlCancelRequest(questionId));
  }
  tellSessionState(state);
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
  state.queuedActions.unshift(entry);
  return true;
}

export {
  closeOpenCardsForHuman,
  handleElicitationRequest,
  settleElicitationCard,
  settleElicitationResponse,
  waitsForCard,
};
