import { isJsonRecord, recordField } from "./acp-json.policy.ts";

const START_SESSION = "mcp__ccd_session__start_session";

interface LaunchRules {
  readonly shouldAsk: boolean;
  readonly isDenied: boolean;
}

/** Only the launch tool is mediated on both ACP and loopback. No rule can grant a place. */
function launchRuleChange(settings: unknown): Partial<LaunchRules> | undefined {
  if (!isJsonRecord(settings) || Object.keys(settings).length !== 1) {
    return undefined;
  }
  const rules = recordField(settings, "permissions");
  if (rules === undefined) {
    return undefined;
  }
  const change: { shouldAsk?: boolean; isDenied?: boolean } = {};
  for (const [kind, list] of Object.entries(rules)) {
    if (kind !== "ask" && kind !== "deny") {
      return undefined;
    }
    if (!(Array.isArray(list) && list.every((rule: unknown) => rule === START_SESSION))) {
      return undefined;
    }
    if (kind === "ask") {
      change.shouldAsk = list.length > 0;
    } else {
      change.isDenied = list.length > 0;
    }
  }
  return change;
}

export type { LaunchRules };
export { launchRuleChange, START_SESSION };
