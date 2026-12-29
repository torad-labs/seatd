import type { ActiveTurn, Unbound } from "./claude-turn.types.ts";

interface Before {
  /** What was said before anything told which message it answers. */
  readonly reply: Unbound | undefined;
  readonly isAmbiguous: boolean;
  readonly isRobbed: boolean;
}

/** A turn that begins, with what was said before it was known to: its own, as far as anybody can say. */
function openedTurn(
  begun: Pick<ActiveTurn, "turn" | "opener" | "id" | "own">,
  { reply, isAmbiguous, isRobbed }: Before,
): ActiveTurn {
  const { opener } = begun;
  const candidates = reply?.candidates ?? new Set<string>();
  return {
    ...begun,
    contributors: [],
    stops: [],
    text: reply?.text ?? "",
    partial: reply?.partial ?? "",
    isAmbiguous: isAmbiguous || (reply !== undefined && opener !== null && !candidates.has(opener)),
    // Nobody's own turn took the words, and one of those that wait may have said them.
    isMixed: opener === null && candidates.size > 0,
    isRobbed,
  };
}

export { openedTurn };
