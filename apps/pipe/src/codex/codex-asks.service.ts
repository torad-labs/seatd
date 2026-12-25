import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { permissionInputKey } from "../acp/acp-card-decision.policy.ts";
import {
  canUseToolRequest,
  controlCancelRequest,
  elicitationRequest,
} from "../acp/acp-control-frames.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexLineState, PendingCodexAsk } from "./codex.types.ts";
import type { CodexAsk } from "./codex-asks.types.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";

/*
 * What Codex asks the person, from its request until Codex is answered or no longer waits: put to Desktop as
 * `codex-asks.policy.ts` says, and answered once, to the Codex that asked. An ask leaves the open ones before anything
 * is written, so a late or repeated answer finds none and settles nothing.
 */

const NOT_ANSWERED = "Codex went on without an answer.";

/** The card is drawn in the conversation, and the id Desktop knows it by is asked with. */
function drawnAskOf(
  line: LiveLine,
  asked: { readonly id: JsonValue; readonly ask: CodexAsk; readonly questionId: string },
): PendingCodexAsk {
  const { drawer, connection } = line.live;
  const { ask, id, questionId } = asked;
  const callId = stringField(line.params, "itemId") ?? questionId;
  if (ask.shown.kind === "card" && ask.shown.isDrawnHere) {
    return {
      rpcId: id,
      connection,
      ask,
      toolUseId: drawer.presentToolCard(callId, ask.shown.card),
      closeCard: (text: string, isError: boolean): void =>
        drawer.completeSyntheticToolUse(callId, text, { isError }),
    };
  }
  return { rpcId: id, connection, ask, toolUseId: callId };
}

/**
 * Asks the person `ask`, unless the permission mode answers approvals for them. A question is the person's in every
 * mode, as Claude Code's own `AskUserQuestion` is.
 */
function askPerson(state: CodexLineState, line: LiveLine, id: JsonValue, ask: CodexAsk): void {
  const { connection } = line.live;
  if (state.isDesktopInputClosed) {
    connection.respond(id, ask.unanswered);
    return;
  }
  const decision = unpromptedDecisionOf(state.permissionMode);
  if (ask.accepted !== undefined && decision !== undefined) {
    let reply = ask.unanswered;
    if (decision === "accept") {
      reply = ask.accepted;
    }
    connection.respond(id, reply);
    return;
  }
  const questionId = state.deps.uuid();
  const pending = drawnAskOf(line, { id, ask, questionId });
  state.pendingAsks.set(questionId, pending);
  if (ask.shown.kind === "card") {
    state.deps.writeLine(
      canUseToolRequest(questionId, { toolUseId: pending.toolUseId, card: ask.shown.card }),
    );
  } else {
    state.deps.writeLine(elicitationRequest(questionId, ask.shown.elicitation));
  }
}

/** Desktop's answer to an open ask. False when none has the id, as one answered or withdrawn already has not. */
function settleAsk(state: CodexLineState, questionId: string, response: JsonRecord): boolean {
  const pending = state.pendingAsks.get(questionId);
  if (pending === undefined) {
    return false;
  }
  state.pendingAsks.delete(questionId);
  const { ask, toolUseId } = pending;
  let inputKey = "";
  if (ask.shown.kind === "card") {
    inputKey = permissionInputKey(ask.shown.card.input);
  }
  const { reply, text, isError } = ask.answerOf(response, { toolUseId, inputKey });
  pending.closeCard?.(text, isError);
  pending.connection.respond(pending.rpcId, reply);
  return true;
}

/** Tells Codex nobody answered the open ask `questionId`, and Desktop to drop it. */
function withdrawAsk(state: CodexLineState, questionId: string, pending: PendingCodexAsk): void {
  state.pendingAsks.delete(questionId);
  pending.connection.respond(pending.rpcId, pending.ask.unanswered);
  state.deps.writeLine(controlCancelRequest(questionId));
}

/** The turn is over, or Desktop is gone: nothing Codex asked is waited for any more. The turn's end closes its cards. */
function withdrawAsks(state: CodexLineState): void {
  for (const [questionId, pending] of [...state.pendingAsks]) {
    withdrawAsk(state, questionId, pending);
  }
}

/** The permission mode declines every approval from here on: the open ones too. What Codex asked otherwise stays open. */
function declineApprovals(state: CodexLineState): void {
  for (const [questionId, pending] of [...state.pendingAsks]) {
    if (pending.ask.accepted !== undefined) {
      pending.closeCard?.("Not allowed.", true);
      withdrawAsk(state, questionId, pending);
    }
  }
}

/**
 * Codex says its request `requestId` on `connection` was resolved without the session's answer: its card is let go and
 * Desktop told to drop it. Codex is not answered again, so an allow arriving later finds no card and accepts nothing.
 */
function retireResolvedAsk(state: CodexLineState, connection: CodexConnection, requestId: unknown): void {
  for (const [questionId, pending] of [...state.pendingAsks]) {
    if (pending.connection === connection && pending.rpcId === requestId) {
      state.pendingAsks.delete(questionId);
      pending.closeCard?.(NOT_ANSWERED, false);
      state.deps.writeLine(controlCancelRequest(questionId));
    }
  }
}

export { askPerson, declineApprovals, retireResolvedAsk, settleAsk, withdrawAsks };
