/*
 * The brief of a Desktop `agy` session: the one text that tells the agent what a Claude session in Claude Desktop
 * is told, built from Desktop's own material with nothing shortened. Desktop's system prompt is given whole; each MCP
 * server's `instructions` are given whole; a tool Desktop marks as always loaded (`_meta["anthropic/alwaysLoad"]`,
 * the tools a Claude session holds from its first message) is given with its whole description and input schema,
 * and every other tool by name, as a Claude session is given it, with where its whole definition is read. The model
 * ids Desktop accepts are listed, or the reason there are none is said. How the brief
 * reaches the agent is the session's to decide; nothing here knows.
 */

/** The strings of a prompt field of Desktop's `initialize`, one or a list, that hold more than blanks, each as sent. */
function textPartsOf(value: unknown): readonly string[] {
  if (typeof value === "string") {
    if (value.trim().length > 0) {
      return [value];
    }
    return [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

export { textPartsOf };
