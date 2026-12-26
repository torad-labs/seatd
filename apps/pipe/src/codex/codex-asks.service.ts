import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { permissionInputKey } from "../acp/acp-card-decision.policy.ts";
import { canUseToolRequest, controlCancelRequest } from "../acp/acp-control-frames.policy.ts";
import { elicitationRequest } from "../acp/acp-elicitation-frames.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexLineState, LiveCodex, PendingCodexAsk } from "./codex.types.ts";
import type { CodexAsk } from "./codex-asks.types.ts";
import type { RequestLine } from "./codex-live-line.service.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";

/*
 * What Codex asks the person, from its request until Codex is answered or no longer waits: put to Desktop as
 * `codex-asks.policy.ts` says, and answered once, to the Codex that asked. An ask leaves the open ones before anything
 * is written, so a late or repeated answer finds none and settles nothing.
 *
 * A subagent goes on after the turn that started it, and so does what it asks: only what the turn's own thread asked
 * is withdrawn as the turn ends or is stopped. Codex says when a subagent no longer waits (`serverRequest/resolved`),
 * as it does when that subagent's own turn ends. A connector can also ask between turns, which is no turn's either.
 *
 * A connector can ask before Codex has opened the session's thread, which may wait for the answer: that is asked at
 * once, between turns too, and withdrawn if that Codex ends without opening.
 *
 * The session's own questions (`codex-own-questions.policy.ts`) are asked and answered the same way.
 */

const NOT_ANSWERED = "Codex went on without an answer.";

/** Who asks, and what is done with the answer. */
interface Asker extends Pick<PendingCodexAsk, "request" | "agent" | "isOfTurn" | "reply"> {
  /** The id of the step the question is about, if any: Desktop knows the question's call by it. */
  readonly callId?: string | undefined;
}

/**
 * Puts `ask` to Desktop, and answers the id it is asked by. The turn's own card is drawn in the conversation; any
 * other is not, since the turn's end would close it there while it is still asked.
 */
function putToPerson(
  state: CodexLineState,
  live: LiveCodex | undefined,
  ask: CodexAsk,
  asker: Asker,
): string {
  const { request, agent, isOfTurn, reply } = asker;
  const questionId = state.deps.uuid();
  const callId = asker.callId ?? questionId;
  const { shown } = ask;
  let isBetweenTurns: true | undefined;
  if (!isOfTurn && agent === undefined) {
    isBetweenTurns = true;
  }
  if (shown.kind === "elicitation") {
    state.pendingAsks.set(questionId, { request, agent, isOfTurn, ask, toolUseId: callId, reply });
    state.deps.writeLine(
      elicitationRequest(questionId, { ...shown.elicitation, agentId: agent, isBetweenTurns }),
    );
    return questionId;
  }
  let pending: PendingCodexAsk = { request, agent, isOfTurn, ask, toolUseId: callId, reply };
  if (shown.isDrawnHere && isOfTurn && live !== undefined) {
    const { drawer } = live;
    pending = {
      ...pending,
      toolUseId: drawer.presentToolCard(callId, shown.card),
      closeCard: (text: string, isError: boolean): void =>
        drawer.completeSyntheticToolUse(callId, text, { isError }),
    };
  }
  state.pendingAsks.set(questionId, pending);
  const { toolUseId } = pending;
  const shownAs = { toolUseId, card: shown.card, agentId: agent, isBetweenTurns };
  state.deps.writeLine(canUseToolRequest(questionId, shownAs));
  return questionId;
}

/**
 * Asks the person `ask`, unless the permission mode answers approvals for them. A question is the person's in every
 * mode, as Claude Code's own `AskUserQuestion` is. Once Desktop's input has closed nobody can answer, so what still
 * needs the person goes unanswered.
 */
function askPerson(state: CodexLineState, line: RequestLine, id: JsonValue, ask: CodexAsk): void {
  const { connection } = line;
  const decision = unpromptedDecisionOf(state.permissionMode);
  if (ask.accepted !== undefined && decision !== undefined) {
    let reply = ask.unanswered;
    if (decision === "accept") {
      reply = ask.accepted;
    }
    connection.respond(id, reply);
    return;
  }
  if (state.isDesktopInputClosed) {
    connection.respond(id, ask.unanswered);
    return;
  }
  putToPerson(state, line.live, ask, {
    request: { connection, rpcId: id },
    agent: line.agent,
    isOfTurn: line.agent === undefined && state.activeTurnDone !== undefined,
    callId: stringField(line.params, "itemId"),
    reply: (answer: JsonRecord | undefined): void => {
      connection.respond(id, answer ?? ask.unanswered);
    },
  });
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
  pending.reply(reply);
  return true;
}

/** Tells whoever asked that nobody answered the open ask `questionId`, and Desktop to drop it. */
function withdrawAsk(state: CodexLineState, questionId: string, pending: PendingCodexAsk): void {
  state.pendingAsks.delete(questionId);
  pending.reply(undefined);
  state.deps.writeLine(controlCancelRequest(questionId));
}

/** Codex or Desktop is gone: nothing anyone asked is waited for any more. */
function withdrawAsks(state: CodexLineState): void {
  for (const [questionId, pending] of [...state.pendingAsks]) {
    withdrawAsk(state, questionId, pending);
  }
}

/** The Codex on `connection` ended: nothing it asked is waited for any more. */
function withdrawAsksOf(state: CodexLineState, connection: CodexConnection): void {
  for (const [questionId, pending] of [...state.pendingAsks]) {
    if (pending.request?.connection === connection) {
      withdrawAsk(state, questionId, pending);
    }
  }
}

/** The turn is over or being stopped: nothing it asked is waited for any more. The turn's end closes its cards. */
function withdrawTurnAsks(state: CodexLineState): void {
  for (const [questionId, pending] of [...state.pendingAsks]) {
    if (pending.isOfTurn) {
      withdrawAsk(state, questionId, pending);
    }
  }
}

/** The session's own question `questionId` is asked no longer: what it was about is over. */
function withdrawQuestion(state: CodexLineState, questionId: string): void {
  const pending = state.pendingAsks.get(questionId);
  if (pending !== undefined) {
    pending.closeCard?.(NOT_ANSWERED, false);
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
    if (pending.request?.connection === connection && pending.request.rpcId === requestId) {
      state.pendingAsks.delete(questionId);
      pending.closeCard?.(NOT_ANSWERED, false);
      state.deps.writeLine(controlCancelRequest(questionId));
    }
  }
}

export {
  askPerson,
  declineApprovals,
  putToPerson,
  retireResolvedAsk,
  settleAsk,
  withdrawAsks,
  withdrawAsksOf,
  withdrawQuestion,
  withdrawTurnAsks,
};
