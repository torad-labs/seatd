import { requests } from "./batch.policy.ts";
import { capsFor } from "./capabilities.policy.ts";
import { actionsOf } from "./capability-actions.policy.ts";
import { fields } from "./control-fields.policy.ts";
import { endpointFor } from "./endpoint.policy.ts";
import { checkAttachmentOutcomes } from "./extension-outcomes.policy.ts";
import { grant } from "./extension-port-grant.policy.ts";
import { checkDelegation, requireSubset } from "./objective.policy.ts";
import { declaredPolicies } from "./pin-policy.policy.ts";
import type { Capability, CheckObjective, Endpoint, Extension, ExtensionPort } from "./program.types.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { json, positive } from "./schema.policy.ts";
import { validateClusters } from "./scopes.policy.ts";
import { isSubprogramCapability } from "./subprogram-binding.policy.ts";
import { vocabulary } from "./vocabulary.policy.ts";
import { checkWorkspaceWaits } from "./wait.policy.ts";

const cost = (objective: CheckObjective): number => requests(objective) + (objective.duties?.length ?? 0);

function declaration(objective: CheckObjective): void {
  fields(objective, [
    "action",
    "timeoutMs",
    "mode",
    "realmPolicy",
    "resources",
    "endpoint",
    "caps",
    "clusters",
    "specs",
    "scopes",
    "contract",
    "criterion",
    "duties",
    "requires",
    "extension",
    "policy",
    "policies",
    "routes",
  ]);
  for (const duty of objective.duties ?? []) {
    fields(duty, ["id", "action", "after"]);
  }
  for (const port of objective.requires ?? []) {
    fields(port, ["id", "producer", "generation", "after", "anyOf", "event"]);
  }
  if (objective.criterion !== undefined) {
    fields(objective.criterion, ["fields", "limit"]);
  }
  if (objective.contract !== undefined) {
    fields(objective.contract, [
      "scope",
      "limit",
      "input",
      "effects",
      "emits",
      "awakeables",
      "schemas",
      "proof",
      "proofAlternatives",
      "requiredReceipts",
      "members",
    ]);
    for (const effect of Object.values(objective.contract.effects)) {
      fields(effect, ["input", "outcomes", "cap", "caller", "retry", "onProviderLost"]);
    }
  }
}

/** Reserve the whole delegated allowance, not just one path through the proposed subtree. */
function budget(extension: Extension, ports: readonly ExtensionPort[]): void {
  let proposals = ports.length;
  let children = ports.length;
  let actions = 0;
  let depth = 1;
  for (const { child } of ports) {
    const nested = child.extension;
    proposals += nested?.maxProposals ?? 0;
    children += nested?.maxChildren ?? 0;
    actions += cost(child) + (nested?.maxActions ?? 0);
    depth = Math.max(depth, 1 + (nested?.maxDepth ?? 0));
  }
  if (
    proposals > extension.maxProposals ||
    children > extension.maxChildren ||
    actions > extension.maxActions ||
    depth > extension.maxDepth
  ) {
    throw new Error("Attachment budget exceeded across descendants");
  }
}

function checker(goal: CheckObjective): CheckObjective {
  const { action, timeoutMs, contract, criterion } = goal;
  if (!(named(action) && positive(timeoutMs))) {
    throw new Error("Expected a named child action and finite deadline");
  }
  const base = ordered(goal, new Set());
  if (contract !== undefined) {
    vocabulary(contract);
    if (criterion !== undefined || !Object.hasOwn(contract.effects, action)) {
      throw new Error("Invalid child proof contract or initial action");
    }
    return { ...base, contract: structuredClone(contract) };
  }
  if (criterion !== undefined) {
    return { ...base, criterion: certify(criterion) };
  }
  return base;
}

function cleanupFor(
  port: ExtensionPort,
  {
    caps,
    endpoint,
    hasExtension,
  }: { caps: readonly Capability[] | undefined; endpoint: Endpoint | undefined; hasExtension: boolean },
): number {
  const widened = caps?.some((cap) =>
    actionsOf(cap).some(
      (action) => !(port.actions.includes(`${cap.id}.${action}`) || port.actions.includes(action)),
    ),
  );
  if (
    (endpoint === undefined && (caps?.length ?? 0) === 0 && !hasExtension) ||
    widened === true ||
    endpoint?.actions.some((action) => !port.actions.includes(action)) === true
  ) {
    throw new Error(`${port.id}: child needs a managed endpoint within its action grant`);
  }
  let cleanup = endpoint?.cleanupMs ?? 0;
  for (const cap of caps ?? []) {
    if (cap.kind !== "service" && cap.kind !== "daemon-stream") {
      cleanup += cap.endpoint.cleanupMs;
    }
  }
  return cleanup;
}
function childActions(goal: CheckObjective): Set<string> {
  const actions = new Set(Object.keys(goal.contract?.effects ?? {}));
  actions.add(goal.action);
  for (const nested of goal.extension?.ports ?? []) {
    if (!goal.requires?.some((wait) => wait.id === nested.id)) {
      actions.delete(nested.id);
    }
  }
  return actions;
}
function pinChild(goal: CheckObjective, port: ExtensionPort, deadline: number): CheckObjective {
  declaration(goal);
  const pinned = checker(goal);
  const actions = childActions(goal);
  const endpoint = endpointFor(goal, actions);
  const caps = capsFor(goal, actions);
  validateClusters(goal.clusters, caps);
  requireSubset(goal.realmPolicy, port.realmPolicy, port.id);
  checkDelegation(goal);
  const cleanup = cleanupFor(port, {
    endpoint,
    caps,
    hasExtension: (goal.extension?.ports.length ?? 0) > 0,
  });
  if (goal.timeoutMs + cleanup + port.reserveMs > deadline) {
    throw new Error(`${port.id}: child exceeds parent deadline including cleanup and reserve`);
  }
  declaredPolicies(goal);
  let child: CheckObjective = {
    ...pinned,
    ...(endpoint && { endpoint }),
    ...(caps && { caps }),
    ...(goal.clusters && { clusters: goal.clusters }),
    ...(goal.policy !== undefined && { policy: goal.policy }),
    ...(goal.policies !== undefined && { policies: goal.policies }),
    ...(goal.routes !== undefined && { routes: goal.routes }),
    ...(goal.specs !== undefined && { specs: goal.specs }),
    ...(goal.scopes !== undefined && { scopes: goal.scopes }),
  };
  if (goal.requires !== undefined) {
    child = { ...child, requires: evidence(goal.requires) };
  }
  if (goal.extension !== undefined) {
    return {
      ...child,
      extension: portsFor(child, goal.extension, {
        inherited: port.actions,
        inheritedDeniedPaths: port.deniedPaths,
      }),
    };
  }
  if ((child.requires?.length ?? 0) > 0) {
    throw new Error(`${port.id}: child wait has no bounded producer`);
  }
  return child;
}

function checkInheritedCaps(parent: CheckObjective, port: ExtensionPort): void {
  for (const cap of port.child.caps ?? []) {
    const ancestor = parent.caps?.find((candidate) => candidate.id === cap.id);
    if (ancestor && (ancestor.kind !== cap.kind || ancestor.mode !== cap.mode)) {
      throw new Error(`${port.id}: widened capability ${cap.id}`);
    }
  }
}

function pinOnePort(
  parent: CheckObjective,
  original: ExtensionPort,
  options: {
    readonly isWait: boolean;
    readonly inherited: readonly string[] | undefined;
    readonly inheritedDeniedPaths: readonly string[] | undefined;
  },
): ExtensionPort {
  const isSubprogramCap =
    parent.caps?.some((cap) => cap.id === original.id && isSubprogramCapability(cap)) === true;
  if (!(options.isWait || isSubprogramCap)) {
    checkAttachmentOutcomes(parent, original.id);
  }
  const port = grant(original, {
    inherited: options.inherited,
    inheritedDeniedPaths: options.inheritedDeniedPaths,
  });
  requireSubset(port.realmPolicy, parent.realmPolicy, port.id);
  if ((parent.mode ?? "autonomous") === "autonomous" && port.child.mode && port.child.mode !== "autonomous") {
    throw new Error(`${port.id}: UNBOUNDED_PARK: cannot await ${port.child.mode} termination`);
  }
  checkInheritedCaps(parent, port);
  return { ...port, child: pinChild(port.child, port, parent.timeoutMs) };
}

// Every wait is run-local and points strictly down the tree. evidence() already checks sibling cycles.
function portsFor(
  parent: CheckObjective,
  limits: Extension,
  options?: {
    readonly inherited?: readonly string[] | undefined;
    readonly inheritedDeniedPaths?: readonly string[] | undefined;
  },
): Extension {
  fields(limits, ["maxProposals", "maxActions", "maxChildren", "maxDepth", "ports"]);
  const { maxProposals, maxActions, maxChildren, maxDepth, ports } = limits;
  if (![maxProposals, maxActions, maxChildren, maxDepth].every(positive)) {
    throw new Error("Expected finite attachment budgets");
  }
  const waits = parent.requires ?? [];
  if (!(Array.isArray(ports) && ports.length > 0) || ports.length < waits.length) {
    throw new Error("Every attachment requires a matching evidence port");
  }
  const byId = new Map<string, ExtensionPort>();
  for (const port of ports) {
    if (byId.has(port.id)) {
      throw new Error(`${port.id}: duplicate extension port`);
    }
    byId.set(port.id, port);
  }
  const evidencePorts = waits.map(({ id, producer, generation }) => {
    const original = byId.get(id);
    if (!original || producer !== id || generation !== 1) {
      throw new Error(`${id}: missing or mismatched attachment producer`);
    }
    byId.delete(id);
    return original;
  });
  const dynamic = [...byId.values()].toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
  const pinned = [...evidencePorts, ...dynamic].map((original, index) =>
    pinOnePort(parent, original, {
      isWait: index < evidencePorts.length,
      inherited: options?.inherited,
      inheritedDeniedPaths: options?.inheritedDeniedPaths,
    }),
  );
  budget(limits, pinned);
  return { maxProposals, maxActions, maxChildren, maxDepth, ports: pinned };
}

function extensionFor(parent: CheckObjective, original: CheckObjective): Extension {
  if (!(original.extension && json(original, new Set()))) {
    throw new Error("Expected an acyclic managed attachment declaration");
  }
  declaration(original);
  const extension = portsFor(parent, original.extension);
  checkWorkspaceWaits({ ...parent, extension });
  return extension;
}

export { cost, extensionFor };
