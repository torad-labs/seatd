import { SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import type { CallApproval, ToolCard } from "./acp.types.ts";
import { openCard } from "./acp-card-close.service.ts";
import { type CardOutcome, refusalWordsOf } from "./acp-card-decision.policy.ts";
import { withdrawCard } from "./acp-card-settle.service.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import { promptAskedOf } from "./acp-prompt-asked.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * A card of the translator's own, put to Desktop for an MCP call `agy` made: a place to start a session in
 * (`acp-start-session-approval.service.ts`) or a change Desktop demands a fresh approval for
 * (`acp-change-approval.service.ts`). It resolves once with the card's own tool-use id, for an approval of exactly the
 * call shown, so the bridge can name that approval to Desktop when it forwards the call; any other outcome resolves the
 * refusal's words. It is settled through `acp-card-settle.service.ts` like every card, and a card
 * nobody answers in time, or whose caller gave up, is withdrawn there too.
 */

const SESSION_GONE = "Session approval cancelled: the requesting session is no longer active.";

interface OwnCard {
  readonly subject: "place" | "change";
  readonly card: ToolCard;
  readonly inputKey: string;
  readonly signal: AbortSignal;
  readonly fallbackTimeoutMs: number;
  /** Desktop's rule for the call asks, so the card says a rule asked. */
  readonly isRuleAsk?: boolean | undefined;
  /** Desktop's permissions forbid the call, so even an approval of it refuses. Read when the answer lands. */
  isForbidden(): boolean;
}

/**
 * Calls `cancel` once a card of the translator's own has waited for Desktop's answer as long as it may, on the session's
 * clock; the function it returns stops that wait.
 */
function afterCardWait(state: AcpSessionState, fallbackMs: number, cancel: () => void): () => void {
  return (state.deps.turnTimer ?? SYSTEM_TIMER).after(state.deps.mcpCallTimeoutMs ?? fallbackMs, cancel);
}

/** Puts `own` to Desktop and resolves the card's approval, or the words of whatever refused it. */
function askOwnCard(state: AcpSessionState, own: OwnCard): Promise<CallApproval> {
  const { live } = state;
  if (live === undefined || state.isClosed || own.signal.aborted) {
    return Promise.resolve(SESSION_GONE);
  }
  const requestId = state.deps.uuid();
  const toolUseId = `${own.subject}_${requestId}`;
  const deferred = Promise.withResolvers<CallApproval>();
  const resolve = (decided: CardOutcome): void => {
    let outcome = decided;
    if (own.signal.aborted || state.isClosed || state.live !== live) {
      outcome = { kind: "cancelled", by: "session-ended" };
    } else if (outcome.kind === "approved" && own.isForbidden()) {
      outcome = { kind: "prohibited" };
    }
    if (outcome.kind === "approved") {
      live.drawer.completeSyntheticToolUse(toolUseId, "Approved.");
      deferred.resolve({ approved: true, toolUseId });
      return;
    }
    const words = refusalWordsOf(outcome, own.subject);
    live.drawer.completeSyntheticToolUse(toolUseId, words, { isError: true });
    deferred.resolve(words);
  };
  openCard(state, requestId, { kind: own.subject, inputKey: own.inputKey, toolUseId, resolve });
  const expire = (): void => {
    if (withdrawCard(state, requestId, "expired") && !state.isClosed && state.live === live) {
      tellSessionState(state);
    }
  };
  const stopTimer = afterCardWait(state, own.fallbackTimeoutMs, expire);
  own.signal.addEventListener("abort", expire, { once: true });
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  live.drawer.presentToolCard(toolUseId, own.card);
  state.interaction.openPrompt(
    live.connection,
    promptAskedOf(own.card, {
      prompt: requestId,
      native: requestId,
      ask: "permission",
      call: toolUseId,
    }),
  );
  tellSessionState(state, live);
  state.deps.writeLine(
    canUseToolRequest(requestId, {
      toolUseId,
      card: own.card,
      ...canUseToolMcpMetadataOf(own.card.mcpServerName, state, "desktop"),
      isRuleAsk: own.isRuleAsk,
    }),
  );
  return deferred.promise.finally((): void => {
    stopTimer();
    own.signal.removeEventListener("abort", expire);
  });
}

export { askOwnCard };
