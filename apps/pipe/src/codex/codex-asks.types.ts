import type { JsonRecord, ToolCard } from "../acp/acp.types.ts";
import type { CardCall } from "../acp/acp-card-decision.policy.ts";
import type { Elicitation } from "../acp/acp-elicitation-frames.policy.ts";

/** How Desktop is asked: with a card for a call (or for questions with choices), or with a connector's own question. */
type AskShown =
  | {
      readonly kind: "card";
      readonly card: ToolCard;
      /** Codex tells of no step for it, so the session draws the card in the conversation and ends it. */
      readonly isDrawnHere: boolean;
    }
  | { readonly kind: "elicitation"; readonly elicitation: Elicitation };

/** What Desktop's answer comes to: what Codex is told, and what the card drawn for it says it came to. */
interface AskAnswer {
  readonly reply: JsonRecord;
  readonly text: string;
  readonly isError: boolean;
}

/** One request of Codex's that only the person can answer (`codex-asks.policy.ts`). */
interface CodexAsk {
  readonly shown: AskShown;
  /** What Codex is told when the permission mode approves for the person. A question has none: no mode answers it. */
  readonly accepted: JsonRecord | undefined;
  /** What Codex is told when nobody answers it: the mode declines it, its turn ended, or Desktop is gone. */
  readonly unanswered: JsonRecord;
  /** Reads Desktop's `control_response` to it, asked as `call`. */
  answerOf(response: JsonRecord, call: CardCall): AskAnswer;
}

export type { AskAnswer, CodexAsk };
