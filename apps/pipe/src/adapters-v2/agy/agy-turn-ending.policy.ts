import type { TurnEndedFact } from "../../acp/acp-interaction.types.ts";

/* How a turn of agy's ended, beyond what the bridge can tell of it. */

const MAX_DETAIL = 2000;
/**
 * How `agy` says that it could not go on, as when its quota is spent: as text of the turn, which it then ends like
 * any other. No reply of a model begins with an empty line and this sign, and is that one line.
 */
const AGY_NOTICE = /^\n⚠ [^\n]+\n?$/u;

/** A turn that used no more than its end: its message goes to another, or its connection was let go of. */
const ENDS_ALONE: ReadonlySet<TurnEndedFact["outcome"]> = new Set(["requeued", "replaced"]);

/** Whether the bridge says what the turn used once it knows. */
function isUsageDue({ outcome, opener }: TurnEndedFact): boolean {
  return !(ENDS_ALONE.has(outcome) || (outcome === "lost" && opener === null));
}

/** The turn's end as it is told: a notice is no reply. `detail` is what went wrong, or else what the turn had said. */
function endingOf(
  end: TurnEndedFact,
  heard: { readonly error: string | undefined; readonly said: string },
): { readonly end: TurnEndedFact; readonly detail: string } {
  const reply = end.reply?.text ?? "";
  if (end.outcome === "succeeded" && AGY_NOTICE.test(reply)) {
    return { end: { ...end, outcome: "failed", reply: undefined }, detail: reply.trim() };
  }
  const detail = (heard.error ?? heard.said).trim().slice(0, MAX_DETAIL);
  return { end, detail };
}

export { endingOf, isUsageDue };
