import { effectiveSandboxNetwork } from "./agent-prompts.policy.ts";
import { canonicalRoutes } from "./authority.policy.ts";
import { cost } from "./extension.policy.ts";
import { canonicalPolicies, declaredPolicies } from "./pin-policy.policy.ts";
import type { CheckObjective, Endpoint, ExtensionPort, Policy, Route, ScopeSpec } from "./program.types.ts";

function areSamePolicies(
  left: { readonly policy?: Policy; readonly policies?: readonly Policy[] },
  right: { readonly policy?: Policy; readonly policies?: readonly Policy[] },
): boolean {
  const actual = canonicalPolicies(declaredPolicies(left));
  const expected = canonicalPolicies(declaredPolicies(right));
  return actual.length === expected.length && JSON.stringify(actual) === JSON.stringify(expected);
}

function areSameRoutes(left: readonly Route[] | undefined, right: readonly Route[]): boolean {
  return (
    left !== undefined && JSON.stringify(canonicalRoutes(left)) === JSON.stringify(canonicalRoutes(right))
  );
}

function assertModeAndPolicyEnvelope(
  goal: CheckObjective,
  grant: ExtensionPort,
  options: { readonly parentMode: CheckObjective["mode"] },
): void {
  if ((options.parentMode ?? "autonomous") === "autonomous" && (goal.mode ?? "autonomous") !== "autonomous") {
    throw new Error(`${grant.id}: UNBOUNDED_PARK: cannot await ${goal.mode} termination`);
  }
  if (
    (grant.child.policy !== undefined || grant.child.policies !== undefined) &&
    !areSamePolicies(goal, grant.child)
  ) {
    throw new Error("Open child cannot alter pinned port policy");
  }
  if (grant.child.routes !== undefined && !areSameRoutes(goal.routes, grant.child.routes)) {
    throw new Error("Open child cannot alter pinned port routes");
  }
}

function assertBudgetAndDepthEnvelope(goal: CheckObjective, grant: ExtensionPort): void {
  const totalCost = cost(goal) + (goal.extension?.maxActions ?? 0);
  const ceilingCost = cost(grant.child) + (grant.child.extension?.maxActions ?? 0);
  if (goal.timeoutMs > grant.child.timeoutMs || totalCost > ceilingCost) {
    throw new Error("Open child exceeds port action or time budget envelope");
  }
  if ((goal.extension?.maxDepth ?? 0) > (grant.child.extension?.maxDepth ?? 0)) {
    throw new Error("Open child exceeds port extension depth envelope");
  }
  if ((goal.extension?.maxChildren ?? 0) > (grant.child.extension?.maxChildren ?? 0)) {
    throw new Error("Open child exceeds port maxChildren envelope");
  }
  if ((goal.extension?.maxProposals ?? 0) > (grant.child.extension?.maxProposals ?? 0)) {
    throw new Error("Open child exceeds port maxProposals envelope");
  }
}

function assertResourcesWithinEnvelope(
  actual: CheckObjective["resources"],
  expected: CheckObjective["resources"],
): void {
  for (const req of actual ?? []) {
    const cap = (expected ?? []).find((entry) => entry.id === req.id);
    if (!cap || req.capacity > cap.capacity || (req.held === true && cap.held !== true)) {
      throw new Error(`Resource ${req.id} exceeds port resource envelope`);
    }
  }
}

function assertPinnedScopesIntact(
  actual: readonly ScopeSpec[] | undefined,
  expected: readonly ScopeSpec[] | undefined,
): void {
  for (const required of expected ?? []) {
    const found = (actual ?? []).find((entry) => entry.id === required.id);
    if (!found || JSON.stringify(found) !== JSON.stringify(required)) {
      throw new Error(`Pinned scope ${required.id} cannot be omitted or altered`);
    }
  }
}

function assertClustersWithinEnvelope(goal: CheckObjective, grant: ExtensionPort): void {
  const ceilingCost = cost(grant.child) + (grant.child.extension?.maxActions ?? 0);
  for (const cluster of goal.clusters ?? []) {
    if (cluster.budget.timeoutMs > grant.child.timeoutMs || cluster.budget.maxActions > ceilingCost) {
      throw new Error(`Cluster ${cluster.name} exceeds port budget envelope`);
    }
    const pinned = (grant.child.clusters ?? []).find((entry) => entry.name === cluster.name);
    if (
      pinned &&
      (cluster.budget.timeoutMs > pinned.budget.timeoutMs ||
        cluster.budget.maxActions > pinned.budget.maxActions ||
        cluster.caps.some((capId) => !pinned.caps.includes(capId)))
    ) {
      throw new Error(`Cluster ${cluster.name} widens pinned port cluster`);
    }
  }
}

function assertOpenTopologyBounds(
  goal: CheckObjective,
  grant: ExtensionPort,
  options: { readonly parentMode: CheckObjective["mode"] },
): void {
  assertModeAndPolicyEnvelope(goal, grant, options);
  assertBudgetAndDepthEnvelope(goal, grant);
  assertResourcesWithinEnvelope(goal.resources, grant.child.resources);
  assertPinnedScopesIntact(goal.scopes, grant.child.scopes);
  assertClustersWithinEnvelope(goal, grant);
}

function isConfinementWithinEnvelope(actual: Endpoint, expected: Endpoint): boolean {
  const actualConf = actual.confinement;
  const expectedConf = expected.confinement;
  if (actualConf?.provider !== "isolate" || expectedConf?.provider !== "isolate") {
    return JSON.stringify(actualConf) === JSON.stringify(expectedConf);
  }
  if (effectiveSandboxNetwork(expected) === "none" && effectiveSandboxNetwork(actual) === "inherit") {
    throw new Error(`Endpoint ${actual.template.id} cannot escalate sandbox network from none to inherit`);
  }
  return (
    actualConf.profile === expectedConf.profile &&
    actualConf.hasBrokerFd === expectedConf.hasBrokerFd &&
    JSON.stringify(actualConf.readOnlyPaths) === JSON.stringify(expectedConf.readOnlyPaths) &&
    (expectedConf.deniedPaths ?? []).every((path) => actualConf.deniedPaths?.includes(path) === true)
  );
}

export { assertOpenTopologyBounds, isConfinementWithinEnvelope };
