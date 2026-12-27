import type { JsonRecord } from "./acp.types.ts";
import { closeCard, hasBlockingCard } from "./acp-card-close.service.ts";
import {
  type CancelledBy,
  type CardOutcome,
  cardOutcomeOf,
  declinedResultOf,
} from "./acp-card-decision.policy.ts";
import { controlCancelRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { answersOf, settleElicitationCard, settleElicitationResponse } from "./acp-elicitation.service.ts";
import type { PromptOutcome } from "./acp-interaction.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";
import { isTypedTurn, queuedOriginOf } from "./acp-typed-turn.policy.ts";
import { UNANSWERED } from "./acp-waiting-asks.service.ts";

/*
 * The one way an open card is settled: Desktop answered it (`answerCard`), or the translator closed it first
 * (`withdrawCard`: its caller hung up, its turn or session ended, the person typed instead, `agy` withdrew it, or Desktop
 * switched to dontAsk). Either way the card leaves the open set through `closeCard` before anything is written, so a
 * card is settled once: a late, repeated or unknown answer finds no card and settles nothing. What closed it is a typed
 * outcome (`acp-card-decision.policy.ts`); this file alone encodes that outcome for whoever waits on the card.
 */

/** What `agy` reads as the result of a call the person refused. */
const REFUSED = "The user did not allow this call, so it was not run.";

type PermissionCard = Extract<PendingPermission, { readonly kind: "permission" }>;

/** Banks the approval of a call to a tool Desktop serves for the MCP call that follows (`acp-desktop-grants.service.ts`). */
function bankGrant(state: AcpSessionState, pending: PermissionCard, input: JsonRecord | undefined): void {
  const { desktopCallKey: callKey, callId, toolUseId, subagent } = pending;
  if (callKey !== undefined) {
    state.desktopGrants.bank({ callKey, toolUseId, callId, input, subagent });
  }
}

/** A subagent's call is over for the turn it was asked in: what it does next is its own conversation's. */
function endSubagentCall(state: AcpSessionState, pending: PermissionCard, isAllowed: boolean): void {
  let status = "completed";
  let said = "Allowed. The subagent runs it in its own conversation.";
  if (!isAllowed) {
    status = "failed";
    said = REFUSED;
  }
  state.live?.drawer.onUpdate(
    { sessionUpdate: "tool_call_update", toolCallId: pending.callId, status, rawOutput: said },
    "driver",
  );
}

/**
 * Lets `agy` run the call or refuses it: only an approval of the exact call, not forbidden by launch rules or by a
 * deny Desktop wrote while the card was open (`isDeniedNow`), allows it. True when `agy` was told it may run the call.
 */
function settlePermission(state: AcpSessionState, pending: PermissionCard, outcome: CardOutcome): boolean {
  const isAllowed = outcome.kind === "approved" && pending.isDeniedNow?.() !== true;
  if (isAllowed) {
    bankGrant(state, pending, outcome.input ?? pending.desktopInput);
    // `agy` is told it may run the call: from here the command may be running, whatever more is heard of it.
    state.live?.drawer.noteLeaveGiven(pending.toolUseId);
    state.live?.connection.allow(pending.callId);
  } else {
    state.live?.drawer.noteLeaveRefused(pending.toolUseId, declinedResultOf(outcome));
    let reason = REFUSED;
    // A card withdrawn without the person's word is unanswered; one they typed over is refused.
    if (outcome.kind === "cancelled" && outcome.by !== "typed-over") {
      reason = UNANSWERED;
    } else if (outcome.kind === "denied" && outcome.reason !== undefined) {
      reason = `${REFUSED} ${outcome.reason}`;
    }
    state.live?.connection.refuse(pending.callId, reason);
  }
  if (pending.subagent !== undefined) {
    endSubagentCall(state, pending, isAllowed);
  }
  return isAllowed;
}

/** Settles a card the translator closed for `by`, without an answer from Desktop. */
function settleWithdrawn(state: AcpSessionState, pending: PendingPermission, by: CancelledBy): void {
  const outcome: CardOutcome = { kind: "cancelled", by };
  if (pending.kind === "elicitation") {
    let note = UNANSWERED;
    if (by === "typed-over") {
      note = "Answered in chat.";
    }
    settleElicitationCard(state.live, pending, note);
    state.live?.connection.reply(pending.plan.toolCallId, note);
  } else if (pending.kind === "permission") {
    settlePermission(state, pending, outcome);
  } else if (pending.kind === "own_question") {
    pending.resolve(undefined);
  } else {
    pending.resolve(outcome);
  }
}

/**
 * Desktop's answer to the card `questionId`, settled if the card is still open. False when no card of that id is open
 * (it was answered or withdrawn already, or the id names no card), so nothing is settled.
 */
function answerCard(state: AcpSessionState, questionId: string, response: JsonRecord): boolean {
  const pending = closeCard(state, questionId);
  if (pending === undefined) {
    return false;
  }
  if (pending.kind === "elicitation") {
    settleElicitationResponse(state, questionId, { pending, response });
    // Questions no `agy` waits for any more are nobody's to answer.
    state.interaction.settlePrompt(questionId, "withdrawn");
  } else if (pending.kind === "permission") {
    let outcome: PromptOutcome = "denied";
    let owner: "desktop" | "other" = "other";
    if (pending.desktopCallKey !== undefined) {
      owner = "desktop";
    }
    if (settlePermission(state, pending, cardOutcomeOf(response, pending, owner))) {
      outcome = "allowed";
    }
    state.interaction.settlePrompt(questionId, outcome);
  } else if (pending.kind === "own_question") {
    const answer = answersOf(response, pending)?.[0]?.answer;
    let outcome: PromptOutcome = "denied";
    if (answer !== undefined) {
      outcome = "answered";
    }
    state.interaction.settlePrompt(questionId, outcome);
    pending.resolve(answer);
  } else {
    const decided = cardOutcomeOf(response, pending, "desktop");
    let outcome: PromptOutcome = "denied";
    if (decided.kind === "approved") {
      outcome = "allowed";
    }
    state.interaction.settlePrompt(questionId, outcome);
    pending.resolve(decided);
  }
  if (state.live !== undefined && !hasBlockingCard(state)) {
    tellSessionState(state);
  }
  return true;
}

/** Closes the card `questionId` for `by`, if it is still open, settles it so, and tells Desktop to drop it. */
function withdrawCard(state: AcpSessionState, questionId: string, by: CancelledBy): boolean {
  const pending = closeCard(state, questionId);
  if (pending === undefined) {
    return false;
  }
  settleWithdrawn(state, pending, by);
  state.interaction.settlePrompt(questionId, "withdrawn");
  state.deps.writeLine(controlCancelRequest(questionId));
  return true;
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

function canHumanAnswerOpenCard(line: JsonRecord): boolean {
  if (!isTypedByHuman(line)) {
    return false;
  }
  const priority = stringField(line, "priority");
  if (priority === "now") {
    return true;
  }
  return priority === undefined || priority === "next";
}

/**
 * The person typed instead of answering: every open card is closed so their message goes into the turn at once, as
 * `agy` takes no message while one is open. A question is cancelled ("Answered in chat."), a tool permission is
 * denied, and a card of the translator's own is refused. "later" leaves the cards open, and so does a message from an agent here.
 */
function closeOpenCardsForHuman(state: AcpSessionState, line: JsonRecord): void {
  if (!canHumanAnswerOpenCard(line) || state.pendingPermissions.size === 0) {
    return;
  }
  for (const [questionId, card] of [...state.pendingPermissions]) {
    // A settings choice belongs to the session. It never holds an agy call or consumes the user's steer.
    if (card.kind !== "own_question" || card.isPersistent !== true) {
      withdrawCard(state, questionId, "typed-over");
    }
  }
  tellSessionState(state);
}

export { answerCard, closeOpenCardsForHuman, withdrawCard };
