import type { AcpConnection, JsonRecord, JsonValue, ToolCard } from "./acp.types.ts";
import { canUseToolRequest, controlCancelRequest } from "./acp-control-frames.policy.ts";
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
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Runtime bridge for `agy acp` `elicitation/create` requests:
 * - always prompts Desktop via `AskUserQuestion` `can_use_tool` (never bypassed in `bypassPermissions` mode);
 * - splits `> 4` questions into sequential `<= 4`-question batches;
 * - translates `allow`, `deny`, `interrupt`, and mid-question human chat messages into `accept`, `decline`, and
 *   `cancel` ACP elicitation results, and supplies Desktop's `AskUserQuestion` `tool_result` text.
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
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: () => state.deps.uuid() }, "requires_action"),
  );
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

function canHumanAnswerOpenElicitation(state: AcpSessionState, line: JsonRecord): boolean {
  const priority = stringField(line, "priority");
  if (priority === "now") {
    return true;
  }
  return (priority === undefined || priority === "next") && state.deps.canSteerTurns === true;
}

/** Cancels any open `AskUserQuestion` elicitations when a human sends an interrupting or steerable chat message. */
function cancelOpenElicitationsForHuman(state: AcpSessionState, line: JsonRecord, isBusy: boolean): void {
  if (!canHumanAnswerOpenElicitation(state, line)) {
    return;
  }
  let didCancel = false;
  for (const [questionId, pending] of [...state.pendingPermissions.entries()]) {
    if (pending.kind === "elicitation") {
      didCancel = true;
      state.pendingPermissions.delete(questionId);
      settleElicitationCard(state.live, pending, "Answered in chat.");
      state.live?.connection.respond(pending.agyRequestId, { action: "cancel" });
      state.deps.writeLine(controlCancelRequest(questionId));
    }
  }
  if (didCancel && state.live !== undefined && state.pendingPermissions.size === 0 && isBusy) {
    state.deps.writeLine(
      sessionStateChangedFrame({ sessionId: state.live.sessionId, uuid: () => state.deps.uuid() }, "running"),
    );
  }
}

export {
  cancelOpenElicitationsForHuman,
  handleElicitationRequest,
  settleElicitationCard,
  settleElicitationResponse,
};
