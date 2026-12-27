import type { CheckObjective, Contract, ControllerIntent, RealmPolicy, Source } from "./program.types.ts";
import { possibleFromIntent } from "./program-checks.policy.ts";

const defaultTimeoutMs = 60_000;
const defaultLimit = 64;
/** Finalizer receipts are consumed by settlement, never by ordinary subscriptions. */
function operationalEffects(source: Source): Contract["effects"] {
  const cleanups = new Set<string>();
  const actions = new Set<string>();
  for (const rule of source.rules) {
    const reducer = source.reducers.find((patch) => patch.when === rule.when);
    for (const exit of possibleFromIntent(rule.intent, reducer, rule.id)) {
      if (exit.kind === "request") {
        actions.add(exit.action);
      }
      if ("onExit" in exit) {
        for (const cleanup of exit.onExit ?? []) {
          cleanups.add(cleanup.action);
        }
      }
    }
  }
  return Object.fromEntries(
    Object.entries(source.effects ?? {}).filter(([name]) => !cleanups.has(name) || actions.has(name)),
  );
}

function objectiveContract(source: Source): { action: string; contract: Contract } {
  const effects = operationalEffects(source);
  const start = source.rules.find((rule) => rule.when === "program.started")?.intent;
  let [action] = Object.keys(effects);
  if (start?.kind === "request") {
    ({ action } = start);
  }
  if (start?.kind === "attach") action = start.port;
  const proof = source.rules.find((rule) =>
    possibleFromIntent(
      rule.intent,
      source.reducers.find((reducer) => reducer.when === rule.when),
      rule.id,
    ).some(
      (exit) => exit.kind === "stop" && (exit.disposition === "success" || exit.disposition === "graduated"),
    ),
  )?.when;
  if (!(action && proof)) {
    throw new Error(`${source.name}: expected a declared action and reachable successful terminal proof`);
  }
  const { emits, awakeables, schemas, clusters } = source;
  return {
    action,
    contract: {
      scope: source.name,
      limit: source.limit ?? clusters?.[0]?.budget.maxActions ?? defaultLimit,
      effects,
      proof,
      ...(emits && { emits }),
      ...(awakeables && { awakeables }),
      ...(schemas && { schemas }),
    },
  };
}
function deriveObjective(source: Source): CheckObjective {
  const {
    caps,
    clusters,
    specs,
    scopes,
    endpoint,

    mode,
    resources,
    realmPolicy,
    policy,
    extension,
    requires,
  } = source;
  return {
    ...objectiveContract(source),
    timeoutMs: source.timeoutMs ?? clusters?.[0]?.budget.timeoutMs ?? defaultTimeoutMs,
    mode: mode ?? "autonomous",
    ...(caps && { caps }),
    ...(clusters && { clusters }),
    ...(specs && { specs }),
    ...(scopes && { scopes }),
    ...(endpoint && { endpoint }),
    ...(policy && { policy }),
    ...(resources && { resources }),
    ...(realmPolicy && { realmPolicy }),
    ...(extension && { extension }),
    ...(requires && { requires }),
  };
}

function isManual(intent: ControllerIntent): boolean {
  if (intent.kind === "match") {
    return intent.branches.some((branch) => isManual(branch.intent));
  }
  return intent.kind === "choose" && "options" in intent && intent.defaultOption === undefined;
}
function checkMode(source: Source, objective: CheckObjective): void {
  const mode = objective.mode ?? "autonomous";
  if (!["autonomous", "attended", "service"].includes(mode)) {
    throw new Error("Unknown execution mode");
  }
  if (source.mode && source.mode !== mode) {
    throw new Error("Execution mode differs from independent objective");
  }
  if (mode === "autonomous") {
    const manual = source.rules.find(
      (rule) => isManual(rule.intent) && (!objective.policy || objective.policy.mode === "human"),
    );
    if (manual || objective.policy?.mode === "human") {
      throw new Error(
        `UNBOUNDED_PARK: autonomous → ${manual?.when ?? objective.policy?.rule} → human choice; declare attended mode`,
      );
    }
  }
}
function requireSubset(
  request: RealmPolicy | undefined,
  authority: RealmPolicy | undefined,
  label: string,
): void {
  for (const grant of request?.grants ?? []) {
    if (
      grant.target === "*" ||
      !authority?.grants.some(
        (allowed) =>
          allowed.target === grant.target &&
          (allowed.mode === grant.mode ||
            allowed.mode === "admin" ||
            grant.mode === "observe" ||
            (allowed.mode === "exclusive" && grant.mode !== "admin")) &&
          (allowed.partition === undefined || allowed.partition === grant.partition),
      )
    ) {
      throw new Error(
        JSON.stringify({
          denial: "realmDenied",
          realmRefusal: {
            heldRealm: label,
            target: grant.target,
            requiredMode: grant.mode,
            howToGrant:
              "Delegate the target and mode at every enclosing objective and port, or narrow the request.",
          },
        }),
      );
    }
  }
}
function checkDelegation(goal: CheckObjective): void {
  requireSubset(goal.endpoint?.template.realmPolicy, goal.realmPolicy, goal.action);
  for (const cap of goal.caps ?? []) {
    if (cap.kind !== "daemon-stream") {
      requireSubset(cap.endpoint?.template.realmPolicy, goal.realmPolicy, cap.id);
    }
  }
}

export { checkDelegation, checkMode, deriveObjective, requireSubset };
