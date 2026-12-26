import { isControlKind } from "@seatd/protocol/pipe-actions";
import { requests } from "./batch.policy.ts";
import { endpointFor } from "./endpoint.policy.ts";
import { vocabulary } from "./program.policy.ts";
import type { CheckObjective, Controller, Exit, Extension, ExtensionPort, Reducer } from "./program.types.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { isRecord, json, positive } from "./schema.policy.ts";

const role = /^[a-z][a-z0-9-]{0,31}$/u;

function fields(value: unknown, names: readonly string[]): void {
  if (!isRecord(value) || Object.keys(value).some((key) => !names.includes(key))) {
    throw new Error(`Expected attachment fields from: ${names.join(", ")}`);
  }
}

function declaration(objective: CheckObjective): void {
  fields(objective, [
    "action",
    "timeoutMs",
    "endpoint",
    "contract",
    "criterion",
    "duties",
    "requires",
    "extension",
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
    fields(objective.contract, ["scope", "limit", "effects", "proof"]);
    for (const effect of Object.values(objective.contract.effects)) {
      fields(effect, ["input", "outcomes"]);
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

function pinChild(goal: CheckObjective, port: ExtensionPort, deadline: number): CheckObjective {
  declaration(goal);
  const pinned = checker(goal);
  const actions = new Set(Object.keys(goal.contract?.effects ?? {}));
  actions.add(goal.action);
  const endpoint = endpointFor(goal, actions);
  if (!endpoint || endpoint.actions.some((action) => !port.actions.includes(action))) {
    throw new Error(`${port.id}: child needs a managed endpoint within its action grant`);
  }
  if (goal.timeoutMs + endpoint.cleanupMs + port.reserveMs > deadline) {
    throw new Error(`${port.id}: child exceeds parent deadline including cleanup and reserve`);
  }
  let child: CheckObjective = { ...pinned, endpoint };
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
  fields(port, ["id", "child", "actions", "reserveMs", "successor"]);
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
    actions: actions.toSorted(),
    reserveMs,
    ...(successor !== undefined && { successor }),
  };
}

// Every wait is run-local and points strictly down the tree. evidence() already checks sibling cycles.
function portsFor(parent: CheckObjective, limits: Extension, inherited?: readonly string[]): Extension {
  fields(limits, ["maxProposals", "maxActions", "maxChildren", "maxDepth", "ports"]);
  const { maxProposals, maxActions, maxChildren, maxDepth, ports } = limits;
  if (![maxProposals, maxActions, maxChildren, maxDepth].every(positive)) {
    throw new Error("Expected finite attachment budgets");
  }
  const waits = parent.requires ?? [];
  if (!(Array.isArray(ports) && ports.length > 0) || ports.length !== waits.length) {
    throw new Error("Every attachment requires a matching evidence port");
  }
  const byId = new Map<string, ExtensionPort>();
  for (const port of ports) {
    byId.set(port.id, port);
  }
  const pinned = waits.map(({ id, producer, generation }): ExtensionPort => {
    const original = byId.get(id);
    if (!original || producer !== id || generation !== 1) {
      throw new Error(`${id}: missing or mismatched attachment producer`);
    }
    const port = grant(original, inherited);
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
  return portsFor(parent, original.extension);
}

function exitFields(exit: Exit): void {
  if (exit.kind === "request") {
    fields(exit, ["kind", "action", "reads"]);
  } else {
    fields(exit, ["kind", "disposition"]);
  }
}

function controlFields(rules: readonly Controller[], reducers: readonly Reducer[]): void {
  for (const rule of rules) {
    fields(rule, ["id", "when", "intent"]);
    const { intent } = rule;
    if (intent.kind === "choose") {
      fields(intent, ["kind", "field", "yes", "no"]);
      exitFields(intent.yes);
      exitFields(intent.no);
    } else {
      exitFields(intent);
    }
  }
  for (const reducer of reducers) {
    fields(reducer, ["id", "when", "patch"]);
  }
}

export { controlFields, cost, extensionFor };
