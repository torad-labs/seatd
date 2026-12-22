import type { PromptAsked } from "./acp-interaction.types.ts";
import type { ToolCard } from "./acp-subagent.types.ts";

/** A card put to the person, as the interaction trace is told it. */
function promptAskedOf(
  card: ToolCard,
  asked: Pick<PromptAsked, "prompt" | "native" | "ask" | "call">,
): PromptAsked {
  const { name: tool, title, input } = card;
  return { ...asked, tool, title, input };
}

export { promptAskedOf };
