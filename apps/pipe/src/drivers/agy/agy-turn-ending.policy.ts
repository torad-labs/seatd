import type { TurnEndedFact } from "../../acp/acp-interaction.types.ts";

/* How a turn of agy's ended, beyond what the bridge can tell of it. */

const MAX_DETAIL = 2000;
/** A turn that used no more than its end: its message goes to another, or its connection was let go of. */
const ENDS_ALONE: ReadonlySet<TurnEndedFact["outcome"]> = new Set(["requeued", "replaced"]);

/** Whether the bridge says what the turn used once it knows. */
function isUsageDue({ outcome, opener }: TurnEndedFact): boolean {
  return !(ENDS_ALONE.has(outcome) || (outcome === "lost" && opener === null));
}

/** What went wrong with the turn, or else what it had said. */
function endDetailOf(heard: { readonly error: string | undefined; readonly said: string }): string {
  return (heard.error ?? heard.said).trim().slice(0, MAX_DETAIL);
}

export { endDetailOf, isUsageDue };
