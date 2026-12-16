import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import { NOTHING_APPLIED, namesListOf } from "./acp-refusal-names.policy.ts";

const START_SESSION = "mcp__ccd_session__start_session";

interface LaunchRules {
  readonly shouldAsk: boolean;
  readonly isDenied: boolean;
}

const PERMISSIONS = "permissions";
const PERMISSIONS_REFUSAL = "Unsupported permissions; no settings changed.";

/** What a permissions write held that the session does not take. Names only; rules and folders never travel here. */
interface RuleRefusal {
  /** Where the write stopped being an object: the settings, or `permissions` inside them. Undefined when neither. */
  readonly notObject: "settings" | "permissions" | undefined;
  /** Top-level settings keys that came beside `permissions`. */
  readonly otherKeys: readonly string[];
  /** Permission kinds that are neither `ask` nor `deny`. */
  readonly refusedKinds: readonly string[];
  /** Accepted kinds whose rules are not the launch tool alone. */
  readonly refusedRuleKinds: readonly string[];
}

interface RuleInspection {
  readonly change: Partial<LaunchRules> | undefined;
  readonly refusal: RuleRefusal | undefined;
}

function isLaunchRuleList(list: unknown): list is readonly unknown[] {
  return Array.isArray(list) && list.every((rule: unknown) => rule === START_SESSION);
}

/** Only the launch tool is mediated on both ACP and loopback. No rule can grant a place. */
function inspectLaunchRules(settings: unknown): RuleInspection {
  if (!isJsonRecord(settings)) {
    return {
      change: undefined,
      refusal: { notObject: "settings", otherKeys: [], refusedKinds: [], refusedRuleKinds: [] },
    };
  }
  const otherKeys = Object.keys(settings).filter((key) => key !== PERMISSIONS);
  const rules = recordField(settings, PERMISSIONS);
  if (rules === undefined) {
    return {
      change: undefined,
      refusal: { notObject: "permissions", otherKeys, refusedKinds: [], refusedRuleKinds: [] },
    };
  }
  const change: { shouldAsk?: boolean; isDenied?: boolean } = {};
  const refusedKinds: string[] = [];
  const refusedRuleKinds: string[] = [];
  for (const [kind, list] of Object.entries(rules)) {
    if (kind !== "ask" && kind !== "deny") {
      refusedKinds.push(kind);
    } else if (!isLaunchRuleList(list)) {
      refusedRuleKinds.push(kind);
    } else if (kind === "ask") {
      change.shouldAsk = list.length > 0;
    } else {
      change.isDenied = list.length > 0;
    }
  }
  if (otherKeys.length > 0 || refusedKinds.length > 0 || refusedRuleKinds.length > 0) {
    return {
      change: undefined,
      refusal: { notObject: undefined, otherKeys, refusedKinds, refusedRuleKinds },
    };
  }
  return { change, refusal: undefined };
}

function launchRuleChange(settings: unknown): Partial<LaunchRules> | undefined {
  return inspectLaunchRules(settings).change;
}

/** The refusal of a permissions write the session does not take: which kinds and keys, and whether the kind or a
 * rule inside an accepted kind was the cause. Never a rule text or a folder. */
function launchRuleRefusalOf(settings: unknown): string {
  const { refusal } = inspectLaunchRules(settings);
  const parts = [PERMISSIONS_REFUSAL, `${NOTHING_APPLIED}.`];
  if (refusal === undefined) {
    return parts.join(" ");
  }
  if (refusal.notObject === "settings") {
    parts.push("The write's settings were not an object.");
  }
  if (refusal.notObject === "permissions") {
    parts.push("permissions was not an object.");
  }
  if (refusal.refusedKinds.length > 0) {
    parts.push(`Permission kinds refused: ${namesListOf(refusal.refusedKinds)}.`);
  }
  if (refusal.refusedRuleKinds.length > 0) {
    parts.push(`Rules refused inside an accepted kind: ${namesListOf(refusal.refusedRuleKinds)}.`);
  }
  if (refusal.otherKeys.length > 0) {
    parts.push(`Other settings keys in the write, none applied: ${namesListOf(refusal.otherKeys)}.`);
  }
  return parts.join(" ");
}

export type { LaunchRules };
export { launchRuleChange, launchRuleRefusalOf, START_SESSION };
