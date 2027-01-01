import { aggregateBudget } from "./cluster-budget.policy.ts";
import { normalizeShape } from "./field-schema.policy.ts";
import { declaredPolicies } from "./pin-policy.policy.ts";
import { possibleFromIntent, withExpiryRoutes } from "./program-checks.policy.ts";
import type {
  AttachIntent,
  CheckObjective,
  Contract,
  Controller,
  ControllerIntent,
  Exit,
  RealmPolicy,
  Source,
} from "./program-data.types.ts";
import { exitsByEvent, firstActions, requireInitialEvidence, terminalProofs } from "./startup.policy.ts";
import { isSubprogramCapability } from "./subprogram-binding.policy.ts";

function cleanupsOf(exit: Exit): readonly string[] {
  if ("onExit" in exit) {
    return (exit.onExit ?? []).map(({ action }) => action);
  }
  return [];
}

function policyRunnerCapsOf(source: Source): Set<string> {
  const caps = new Set<string>();
  for (const policy of declaredPolicies(source)) {
    if (policy.runner?.kind === "capability") {
      caps.add(policy.runner.cap);
    }
    for (const override of policy.overrides ?? []) {
      if (override.runner?.kind === "capability") {
        caps.add(override.runner.cap);
      }
    }
  }
  return caps;
}

/** Finalizer and policy-runner receipts are consumed by the runtime, never by ordinary subscriptions. */
function operationalEffects(source: Source): Contract["effects"] {
  const exits = source.rules.flatMap((rule) => {
    const reducer = source.reducers.find((patch) => patch.when === rule.when);
    return possibleFromIntent(rule.intent, reducer, rule.id);
  });
  const requests = exits.flatMap(withExpiryRoutes).filter((exit) => exit.kind === "request");
  const runnerCaps = policyRunnerCapsOf(source);
  const nonOperational = new Set(exits.flatMap(cleanupsOf));
  for (const [name, effect] of Object.entries(source.effects ?? {})) {
    if (effect.cap !== undefined && runnerCaps.has(effect.cap)) {
      nonOperational.add(name);
    }
  }
  return filterEffects(source, {
    callers: new Set(requests.filter(({ caller }) => caller === true).map(({ action }) => action)),
    cleanups: nonOperational,
    actions: new Set(requests.map(({ action }) => action)),
  });
}

function filterEffects(
  source: Source,
  { callers, cleanups, actions }: { callers: Set<string>; cleanups: Set<string>; actions: Set<string> },
): Contract["effects"] {
  const effects: Record<string, Contract["effects"][string]> = {};
  for (const [name, effect] of Object.entries(source.effects ?? {})) {
    if (!cleanups.has(name) || actions.has(name)) {
      if (callers.has(name)) {
        effects[name] = { ...effect, caller: true };
      } else {
        effects[name] = effect;
      }
    }
  }
  return effects;
}

function objectiveContract(source: Source): { action: string; contract: Contract } {
  const effects = operationalEffects(source);
  const index = exitsByEvent(source);
  const [action] = firstActions(index);
  const [proof, ...proofAlternatives] = terminalProofs(index);
  if (action === undefined || proof === undefined || action === "" || proof === "") {
    throw new Error(`${source.name}: expected a declared action and reachable successful terminal proof`);
  }
  const { emits, awakeables, schemas, clusters, input } = source;
  return {
    action,
    contract: {
      scope: source.name,
      limit: source.limit ?? aggregateBudget(clusters).maxActions,
      ...(input !== undefined && { input: normalizeShape(input) }),
      effects,
      ...(source.requiredReceipts && { requiredReceipts: source.requiredReceipts }),
      ...(source.members && { members: source.members }),
      proof,
      ...(proofAlternatives.length > 0 && { proofAlternatives }),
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
    policies,
    extension,
    requires,
  } = source;
  declaredPolicies(source);
  return {
    ...objectiveContract(source),
    timeoutMs: source.timeoutMs ?? aggregateBudget(clusters).timeoutMs,
    mode: mode ?? "autonomous",
    ...(caps && { caps }),
    ...(clusters && { clusters }),
    ...(specs && { specs }),
    ...(scopes && { scopes }),
    ...(endpoint && { endpoint }),
    ...(policy && { policy }),
    ...(policies && { policies }),
    ...(source.routes && { routes: source.routes }),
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
    const policies = declaredPolicies(objective);
    const governedRules = new Set(policies.map((entry) => entry.rule));
    const manual = source.rules.find((rule) => isManual(rule.intent) && !governedRules.has(rule.id));
    const humanPolicy = policies.find(
      (entry) => entry.mode === "human" || entry.overrides?.some((override) => override.mode === "human"),
    );
    if (manual !== undefined || humanPolicy !== undefined) {
      throw new Error(
        `UNBOUNDED_PARK: autonomous → ${manual?.when ?? humanPolicy?.rule} → human choice; declare attended mode`,
      );
    }
  }
}
function checkPayload(rule: Controller, exit: AttachIntent, objective: CheckObjective): void {
  const input = objective.contract?.effects[exit.port]?.input;
  const keys = new Set([...Object.keys(exit.reads ?? {}), ...Object.keys(exit.payload ?? {})]);
  if (!input || keys.size !== Object.keys(input).length || Object.keys(input).some((key) => !keys.has(key))) {
    throw new Error(`${rule.id}: incompatible attachment payload`);
  }
}
function attachmentPortsOf(source: Source, objective: CheckObjective): Set<string> {
  const ports = new Set(objective.extension?.ports.map((port) => port.id));
  for (const wait of objective.requires ?? []) {
    ports.delete(wait.id);
  }
  for (const cap of [...(objective.caps ?? []), ...(source.caps ?? [])]) {
    if (isSubprogramCapability(cap)) {
      ports.delete(cap.id);
    }
  }
  return ports;
}

function checkAttachmentPorts(source: Source, objective: CheckObjective): void {
  const ports = attachmentPortsOf(source, objective);
  const used = new Set<string>();
  for (const rule of source.rules) {
    const reducer = source.reducers.find((patch) => patch.when === rule.when);
    const exits = possibleFromIntent(rule.intent, reducer, rule.id).flatMap(withExpiryRoutes);
    for (const exit of exits.filter((candidate) => candidate.kind === "attach")) {
      if (!(ports.has(exit.port) && rule.attaches?.includes(exit.port))) {
        throw new Error(`${rule.id}: undeclared attachment port ${exit.port}`);
      }
      checkPayload(rule, exit, objective);
      used.add(exit.port);
    }
  }
  for (const port of ports) {
    if (!used.has(port)) {
      throw new Error(`${port}: missing attachment producer`);
    }
  }
}

function checkStartup(
  source: Source,
  contract: Contract,
  options: { action: string; hasSpecs: boolean },
): void {
  const { action, hasSpecs } = options;
  const startup = exitsByEvent(source);
  if (!hasSpecs) {
    requireInitialEvidence(startup);
  }
  const entries = firstActions(startup);
  if (entries.some((entry) => Object.hasOwn(contract.effects, entry)) && !entries.includes(action)) {
    throw new Error(`Unexpected initial action: ${action}; expected ${entries.join(" or ")}`);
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

function checkStartIntent(start: Controller["intent"] | undefined, action: string): void {
  const isAllowed =
    start !== undefined &&
    ((start.kind === "request" && start.action === action) ||
      start.kind === "emit" ||
      start.kind === "match" ||
      start.kind === "choose" ||
      start.kind === "awakeable" ||
      (start.kind === "attach" && start.port === action));
  if (!isAllowed) {
    throw new Error("Unexpected initial action");
  }
}

export {
  checkAttachmentPorts,
  checkDelegation,
  checkMode,
  checkStartIntent,
  checkStartup,
  deriveObjective,
  requireSubset,
};
