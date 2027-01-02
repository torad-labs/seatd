import type { HookVerdict } from "./acp-desktop-hooks.policy.ts";
import type { LaunchRules } from "./acp-launch-rules.policy.ts";
import type { RuleVerdict } from "./acp-permission-rules.policy.ts";

/* Who answers a call `agy` asks leave for: the rules, Desktop's check of its own tool, the permission mode, or a person. */

interface Ruling {
  /** What Desktop's rules say of the call; none when they say nothing. */
  readonly verdict: RuleVerdict | undefined;
  /** The launch rules; none when the call launches no session. */
  readonly rules: LaunchRules | undefined;
  /** What the permission mode, or where the call goes, answers with nobody asked. */
  readonly unprompted: "allow" | "reject" | undefined;
}

function isDenied(asked: Ruling): boolean {
  return asked.rules?.isDenied === true || asked.verdict === "deny";
}

/**
 * What `agy` is answered here, with no card drawn: a refusal of what the rules deny, or what Desktop's rules, Desktop's
 * check of its own tool, or the permission mode decides. Where a rule or that check asks, only the person can answer,
 * unless the mode asks nobody.
 */
function ownAnswerOf(asked: Ruling, checked: HookVerdict["decision"]): "allow" | "reject" | undefined {
  if (isDenied(asked)) {
    return "reject";
  }
  if (asked.verdict === "ask" || asked.rules?.shouldAsk === true || checked === "ask") {
    if (asked.unprompted === "reject") {
      return "reject";
    }
    return undefined;
  }
  if (asked.verdict === "allow" || checked === "allow") {
    return "allow";
  }
  return asked.unprompted;
}

export type { Ruling };
export { isDenied, ownAnswerOf };
