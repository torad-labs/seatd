import type { InteractionFact } from "./acp-interaction.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";

/** Whether the fact is of who said what to whom, and not of the work done beside it. */
function isInteractionFact(fact: SessionFact): fact is InteractionFact {
  return (
    fact.kind === "generation" || fact.kind === "input" || fact.kind === "turn" || fact.kind === "prompt"
  );
}

export { isInteractionFact };
