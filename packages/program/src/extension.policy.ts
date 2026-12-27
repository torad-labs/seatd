import { isControlKind } from "@seatd/protocol/pipe-actions";
import { requests } from "./batch.policy.ts";
import { capsFor } from "./capabilities.policy.ts";
import { fields } from "./control-fields.policy.ts";
import { endpointFor } from "./endpoint.policy.ts";
import { checkDelegation, requireSubset } from "./objective.policy.ts";
import type { Capability, CheckObjective, Endpoint, Extension, ExtensionPort } from "./program.types.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { json, positive } from "./schema.policy.ts";
import { matchesShape } from "./schema-match.policy.ts";
import { validateClusters } from "./scopes.policy.ts";
import { vocabulary } from "./vocabulary.policy.ts";
import { checkWorkspaceWaits } from "./wait.policy.ts";

const role = /^[a-z][a-z0-9-]{0,31}$/u;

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
    "routes",
  ]);
  for (const duty of objective.duties ?? []) {
    fields(duty, ["id", "action", "after"]);
  }
  for (const port of objective.requires ?? []) {
    fields(port, ["id", "producer", "generation", "after", "anyOf"]);
  }
  if (objective.criterion !== undefined) {
    fields(objective.criterion, ["fields", "limit"]);
  }
  if (objective.contract !== undefined) {
    fields(objective.contract, [
      "scope",
      "limit",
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
      fields(effect, ["input", "outcomes", "cap"]);
    }
  }
}

function cost(objective: CheckObjective): number {
  return requests(objective) + (objective.duties?.length ?? 0);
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

function operationsFor(cap: Capability): readonly string[] {
  if (cap.kind === "daemon-stream") {
    return [];
  }
  if (cap.kind === "service") {
    return cap.actions;
  }
  return cap.endpoint.actions;
}
function cleanupFor(
  port: ExtensionPort,
  { caps, endpoint }: { caps: readonly Capability[] | undefined; endpoint: Endpoint | undefined },
): number {
  const widened = caps?.some((cap) =>
    operationsFor(cap).some(
      (action) => !(port.actions.includes(`${cap.id}.${action}`) || port.actions.includes(action)),
    ),
  );
  if (
    (!endpoint && (caps?.length ?? 0) === 0) ||
    widened ||
    endpoint?.actions.some((action) => !port.actions.includes(action))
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
  const cleanup = cleanupFor(port, { endpoint, caps });
  if (goal.timeoutMs + cleanup + port.reserveMs > deadline) {
    throw new Error(`${port.id}: child exceeds parent deadline including cleanup and reserve`);
  }
  let child: CheckObjective = {
    ...pinned,
    ...(endpoint && { endpoint }),
    ...(caps && { caps }),
    ...(goal.clusters && { clusters: goal.clusters }),
    ...(goal.policy !== undefined && { policy: goal.policy }),
    ...(goal.routes !== undefined && { routes: goal.routes }),
    ...(goal.specs !== undefined && { specs: goal.specs }),
    ...(goal.scopes !== undefined && { scopes: goal.scopes }),
  };
  if (goal.requires !== undefined) {
    child = { ...child, requires: evidence(goal.requires) };
  }
  if (goal.extension !== undefined) {
    return { ...child, extension: portsFor(child, goal.extension, port.actions) };
  }
  if ((child.requires?.length ?? 0) > 0) {
    throw new Error(`${port.id}: child wait has no bounded producer`);
  }
  return child;
}

function grant(port: ExtensionPort, inherited?: readonly string[]): ExtensionPort {
  fields(port, ["id", "child", "actions", "reserveMs", "successor", "realmPolicy"]);
  const { id, successor, actions, reserveMs } = port;
  if (!(named(id) && positive(reserveMs))) {
    throw new Error("Expected a named attachment port and positive reserve");
  }
  if (
    successor !== undefined &&
    !(
      typeof successor === "string" &&
      role.test(successor) &&
      !["host", "seat", "attach"].includes(successor)
    )
  ) {
    throw new Error(`${id}: expected a daemon role as successor`);
  }
  if (
    !(Array.isArray(actions) && actions.every(named)) ||
    new Set(actions).size !== actions.length ||
    actions.some((action) => isControlKind(action) || (inherited && !inherited.includes(action)))
  ) {
    throw new Error(`${id}: invalid or widened action grant`);
  }
  return {
    id,
    child: port.child,
    ...(port.realmPolicy && { realmPolicy: port.realmPolicy }),
    actions: actions.toSorted(),
    reserveMs,
    ...(successor !== undefined && { successor }),
  };
}

function checkInheritedCaps(parent: CheckObjective, port: ExtensionPort): void {
  for (const cap of port.child.caps ?? []) {
    const ancestor = parent.caps?.find((candidate) => candidate.id === cap.id);
    if (ancestor && (ancestor.kind !== cap.kind || ancestor.mode !== cap.mode)) {
      throw new Error(`${port.id}: widened capability ${cap.id}`);
    }
  }
}

// Every wait is run-local and points strictly down the tree. evidence() already checks sibling cycles.
function portsFor(parent: CheckObjective, limits: Extension, inherited?: readonly string[]): Extension {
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
  // Preserve the original evidence order for replay. Dynamic grants follow by stable id.
  const evidencePorts = waits.map(({ id, producer, generation }) => {
    const original = byId.get(id);
    if (!original || producer !== id || generation !== 1) {
      throw new Error(`${id}: missing or mismatched attachment producer`);
    }
    byId.delete(id);
    return original;
  });
  const dynamic = [...byId.values()].toSorted((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
  const pinned = [...evidencePorts, ...dynamic].map((original, index): ExtensionPort => {
    const isWait = index < evidencePorts.length;
    const effect = parent.contract?.effects[original.id];
    if (!isWait && (!effect || Object.keys(effect.outcomes).length !== 2)) {
      throw new Error(`${original.id}: expected attachment success and refusal outcomes`);
    }
    if (!isWait && effect) {
      const [, refusal] = Object.keys(effect.outcomes);
      const shape = refusal && effect.outcomes[refusal];
      const cases = ["refused", "failure", "cancelled", "incomplete"];
      if (
        !shape ||
        cases.some((status) => {
          const available = { status, reason: status === "refused" ? "forbidden" : status };
          return !matchesShape(
            shape,
            Object.fromEntries(Object.entries(available).filter(([key]) => Object.hasOwn(shape, key))),
            parent.contract?.schemas,
          );
        }) ||
        (Object.hasOwn(shape, "reason") && shape.reason !== "string")
      ) {
        throw new Error(original.id + ": unsupported attachment refusal payload");
      }
    }
    const port = grant(original, inherited);
    requireSubset(port.realmPolicy, parent.realmPolicy, port.id);
    if (
      (parent.mode ?? "autonomous") === "autonomous" &&
      port.child.mode &&
      port.child.mode !== "autonomous"
    ) {
      throw new Error(`${port.id}: UNBOUNDED_PARK: cannot await ${port.child.mode} termination`);
    }
    checkInheritedCaps(parent, port);
    return { ...port, child: pinChild(port.child, port, parent.timeoutMs) };
  });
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
