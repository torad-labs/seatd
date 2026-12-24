/*
 * What Claude Code's permission modes mean for the calls `agy` asks leave for. `bypassPermissions` allows each local
 * call without asking, while Desktop still decides approvals for sibling-session launches; `dontAsk` refuses whatever
 * is not already allowed.
 */

/** How the bridge answers a permission request without asking Desktop, or undefined when Desktop is asked. */
function unpromptedAnswerOf(claudeMode: string): "allow" | "reject" | undefined {
  if (claudeMode === "bypassPermissions") {
    return "allow";
  }
  if (claudeMode === "dontAsk") {
    return "reject";
  }
  return undefined;
}

export { unpromptedAnswerOf };
