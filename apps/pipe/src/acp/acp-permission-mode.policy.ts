/*
 * Claude Code's permission modes as `agy`'s own session modes. `agy` names its modes as Claude's, in kebab case
 * (`default`, `accept-edits`, `auto`, `plan`; agy 1.5.15, November 24, 2026), and sets one with `session/set_mode`.
 * `bypassPermissions` has no `agy` mode: the bridge allows each request itself (`acp-session-live.service.ts`).
 * `dontAsk`, which refuses whatever is not already allowed, has none either: the bridge rejects each request itself.
 * `agy` is never started with its own approve-everything flag, so either answer stops when the mode changes.
 */

const BRIDGE_ONLY_MODES: ReadonlySet<string> = new Set(["bypassPermissions", "dontAsk"]);
const CAPITAL = /[A-Z]/gu;

/** The `agy` mode id for a Claude permission mode, or undefined when `agy` has none. */
function agyModeOf(claudeMode: string | undefined): string | undefined {
  if (claudeMode === undefined || claudeMode.length === 0 || BRIDGE_ONLY_MODES.has(claudeMode)) {
    return undefined;
  }
  return claudeMode.replace(CAPITAL, (letter) => `-${letter.toLowerCase()}`);
}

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

export { agyModeOf, unpromptedAnswerOf };
