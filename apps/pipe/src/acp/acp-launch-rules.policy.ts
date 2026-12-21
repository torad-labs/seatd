/*
 * The launch rules: whether Desktop asks for, or denies, the launch tool that starts another session in a place. A
 * place is always Desktop's to approve, so no rule allows one; the rules come from the same `permissions` write as
 * every other rule (`launchRulesOf`, `acp-permission-rules.policy.ts`).
 */

const START_SESSION = "mcp__ccd_session__start_session";

interface LaunchRules {
  readonly shouldAsk: boolean;
  readonly isDenied: boolean;
}

export type { LaunchRules };
export { START_SESSION };
