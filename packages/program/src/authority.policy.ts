import type { CheckObjective, Contract, Effect, Fields, Policy, Route, Source } from "./program.types.ts";
import { isProofEvent } from "./proof-events.policy.ts";
import { named, reservedAction } from "./requirements.policy.ts";
import { isRecord, json, positive } from "./schema.policy.ts";
import { matchesShape, sameShape } from "./schema-match.policy.ts";

const maximum = 64;
const policyFields = new Set([
  "rule",
  "role",
  "checkpoint",
  "visible",
  "limit",
  "mode",
  "learning",
  "overrides",
]);
const overrideFields = new Set(["fromChoice", "mode", "checkpoint", "learning"]);
function validateOverrides(policy: Policy): void {
  if (policy.learning !== undefined && typeof policy.learning !== "boolean") {
    throw new Error("Expected boolean learning permission");
  }
  if (policy.overrides === undefined) {
    return;
  }
  if (!Array.isArray(policy.overrides) || policy.overrides.length > policy.limit) {
    throw new Error("Expected bounded policy overrides");
  }
  let last = 0;
  for (const override of policy.overrides) {
    if (
      !isRecord(override) ||
      Object.keys(override).some((key) => !overrideFields.has(key)) ||
      !positive(override.fromChoice) ||
      override.fromChoice <= last ||
      override.fromChoice > policy.limit ||
      typeof override.mode !== "string" ||
      !POLICY_MODES.has(override.mode) ||
      typeof override.checkpoint !== "string" ||
      !checkpointName.test(override.checkpoint) ||
      (override.learning !== undefined && typeof override.learning !== "boolean")
    ) {
      throw new Error("Expected ordered policy overrides with a pinned checkpoint and mode");
    }
    last = override.fromChoice;
  }
}
const roleName = /^(?=.{1,32}$)[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/u;
const checkpointName = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$/u;
const POLICY_MODES = new Set<string>(["rule", "control", "shadow", "human", "model"]);

function governed(objective: CheckObjective): boolean {
  return objective.policy !== undefined || objective.routes !== undefined;
}

/** A policy as every plan pins it, whatever order its author wrote it in. */
function canonicalPolicy(policy: Policy): Policy {
  const { rule, role, checkpoint, visible, limit, mode, learning, overrides } = policy;
  return {
    rule,
    role,
    checkpoint,
    visible: visible.toSorted(),
    limit,
    mode,
    ...(learning !== undefined && { learning }),
    ...(overrides && { overrides }),
  };
}

function policyFor(source: Source, policy: Policy): Policy {
  const { rule, role, checkpoint, visible, limit, mode } = policy;
  const choice = source.rules.find((controller) => controller.id === rule)?.intent;
  let menu = choice;
  if (choice?.kind === "match") {
    const guarded = choice.branches.filter(({ intent }) => intent.kind === "choose");
    if (guarded.length === 1) {
      menu = guarded[0]?.intent;
    }
  }
  if (menu?.kind !== "choose") {
    throw new Error("Policy needs a choice rule");
  }
  if ("options" in menu) {
    if (Object.keys(menu.options).length < 2) {
      throw new Error("Policy choice menu needs at least two options");
    }
  } else if (menu.yes.kind !== "request" || menu.no.kind !== "request") {
    throw new Error("Policy needs a choice between two requests");
  }
  if (
    !isRecord(policy) ||
    Object.keys(policy).some((key) => !policyFields.has(key)) ||
    typeof role !== "string" ||
    !roleName.test(role) ||
    ["host", "seat", "attach"].includes(role) ||
    typeof checkpoint !== "string" ||
    !checkpointName.test(checkpoint) ||
    !positive(limit) ||
    limit > maximum ||
    !POLICY_MODES.has(mode)
  ) {
    throw new Error("Expected a pinned policy role, checkpoint, mode and finite budget");
  }
  if (
    !Array.isArray(visible) ||
    visible.length > maximum ||
    ![...visible].every((key) => named(key) && Object.hasOwn(source.initial, key)) ||
    new Set(visible).size !== visible.length
  ) {
    throw new Error("Expected distinct visible state keys");
  }
  validateOverrides(policy);
  return canonicalPolicy(policy);
}

function compatible(left: Effect, right: Effect): boolean {
  if (!sameShape(left.input, right.input)) {
    return false;
  }
  const outcomes = Object.entries(left.outcomes);
  return (
    outcomes.length === Object.keys(right.outcomes).length &&
    outcomes.every(([event, shape]) => {
      const target = right.outcomes[event];
      return target !== undefined && sameShape(shape, target);
    })
  );
}

function redirectable(goal: CheckObjective, action: string): Effect {
  const { contract } = goal;
  const effect = contract?.effects[action];
  if (
    !(contract && effect && Object.hasOwn(contract.effects, action)) ||
    Object.keys(effect.outcomes).some((event) => isProofEvent(contract, event)) ||
    contract.requiredReceipts?.some((receipt) => receipt.action === action) ||
    goal.duties?.some((duty) => duty.action === action) ||
    !named(action) ||
    reservedAction(action)
  ) {
    throw new Error("Only declared non-proof requests may be redirected");
  }
  return effect;
}

function validateRoute(goal: CheckObjective, route: Route): void {
  const { action } = route;
  const forbid: unknown = route.forbid;
  const declared =
    action === goal.action ||
    Object.hasOwn(goal.contract?.effects ?? {}, action) ||
    goal.duties?.some((duty) => duty.action === action);
  if (
    !(declared && named(action)) ||
    reservedAction(action) ||
    !isRecord(route) ||
    Object.keys(route).some(
      (key) => !["action", "redirect", "intercept", "forbid", "refusal"].includes(key),
    ) ||
    (route.redirect !== undefined && route.intercept !== undefined) ||
    (forbid !== undefined && forbid !== true)
  ) {
    throw new Error("Invalid or undeclared action route");
  }
}

function canonicalRoute({ action, redirect, intercept, forbid, refusal }: Route): Route {
  const target = redirect ?? intercept;
  return {
    action,
    ...(target !== undefined && { redirect: target }),
    ...(forbid === true && { forbid }),
    ...(refusal !== undefined && { refusal }),
  };
}

/** Routes as every plan pins them, whatever order and form their author wrote them in. */
function canonicalRoutes(routes: readonly Route[]): Route[] {
  return routes.map(canonicalRoute).toSorted((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    if (left === right) {
      return 0;
    }
    if (left < right) {
      return -1;
    }
    return 1;
  });
}

function checkRoute(goal: CheckObjective, route: Route): void {
  validateRoute(goal, route);
  const { action, refusal, forbid } = route;
  if (forbid && goal.duties?.some((duty) => duty.action === action)) {
    throw new Error(`${action}: forbidden settlement duty cannot complete`);
  }
  const redirect = route.redirect ?? route.intercept;
  if (refusal !== undefined && (!named(refusal) || forbid !== true)) {
    throw new Error(`${action}: refusal requires a named event and forbid`);
  }
  if (redirect === undefined) {
    if (forbid !== true) {
      throw new Error("Expected a redirect or prohibition");
    }
    return;
  }
  if (!compatible(redirectable(goal, action), redirectable(goal, redirect))) {
    throw new Error("Incompatible redirect input or outcomes");
  }
}

/** Follow the full chain even behind a veto so a dormant cycle cannot be admitted. */
function routeAction(objective: CheckObjective, action: string): string | undefined {
  const routes = objective.routes ?? [];
  const visited = new Set<string>();
  let current = action;
  let forbidden = false;
  while (!visited.has(current)) {
    const proposed = current;
    visited.add(proposed);
    const matches = routes.filter((route) => route.action === proposed);
    forbidden ||= matches.some((route) => route.forbid);
    const redirects = matches.filter((route) => (route.redirect ?? route.intercept) !== undefined);
    if (redirects.length > 1) {
      throw new Error("Ambiguous action redirect");
    }
    const next = redirects[0]?.redirect ?? redirects[0]?.intercept;
    if (next === undefined) {
      if (forbidden) {
        return undefined;
      }
      return current;
    }
    current = next;
  }
  throw new Error("Cyclic action redirect");
}

function refusalEvent(objective: CheckObjective, proposed: string): string | undefined {
  const routes = objective.routes ?? [];
  const events = new Set<string>();
  let current: string | undefined = proposed;
  const visited = new Set<string>();
  while (current !== undefined && !visited.has(current)) {
    const action: string = current;
    visited.add(action);
    const matches: Route[] = routes.filter((route) => route.action === action);
    for (const route of matches) {
      if (route.forbid && route.refusal !== undefined) {
        events.add(route.refusal);
      }
    }
    const redirect: Route | undefined = matches.find(
      (route) => route.redirect !== undefined || route.intercept !== undefined,
    );
    current = redirect?.redirect ?? redirect?.intercept;
  }
  if (events.size > 1) {
    throw new Error(`${proposed}: ambiguous contracted refusal`);
  }
  const [event] = events;
  return event;
}

/** The veto has no application receipt. Only project declared, host-known fields. */
function refusalFor(
  objective: CheckObjective,
  proposed: string,
): { event: string; payload: Fields } | undefined {
  const event = refusalEvent(objective, proposed);
  if (event === undefined) {
    return;
  }
  const { contract } = objective;
  const shape = contract?.effects[proposed]?.outcomes[event];
  if (
    !(contract && shape) ||
    isProofEvent(contract, event) ||
    contract.requiredReceipts?.some((receipt) => receipt.action === proposed && receipt.outcome === event) ||
    objective.duties?.some((duty) => duty.action === proposed) ||
    objective.extension?.ports.some((port) => port.id === proposed)
  ) {
    throw new Error(`${proposed}: invalid contracted refusal ${event}`);
  }
  const available = { action: proposed, reason: "forbidden", status: "refused" };
  const payload = Object.fromEntries(Object.entries(available).filter(([key]) => Object.hasOwn(shape, key)));
  if (!matchesShape(shape, payload, contract.schemas)) {
    throw new Error(`${proposed}: unsupported refusal payload ${event}`);
  }
  return { event, payload };
}

function routesFor(goal: CheckObjective, routes: readonly Route[]): Route[] {
  if (!Array.isArray(routes) || routes.length > maximum || !json(routes, new Set())) {
    throw new Error("Expected bounded action routes");
  }
  for (const route of routes) {
    checkRoute(goal, route);
  }
  const pinned = canonicalRoutes(routes);
  for (const { action } of pinned) {
    const objective = { ...goal, routes: pinned };
    routeAction(objective, action);
    refusalFor(objective, action);
  }
  return pinned;
}

/** Redirect targets are binding aliases, not additional events or author-selectable effects. */
function authorContract(contract: Contract, routes: readonly Route[]): Contract {
  if (routes.length === 0) {
    return contract;
  }
  const aliases = new Set(routes.map((route) => route.redirect ?? route.intercept));
  const entries = Object.entries(contract.effects).filter(([action]) => !aliases.has(action));
  return { ...contract, effects: Object.fromEntries(entries) };
}

export {
  authorContract,
  canonicalPolicy,
  canonicalRoutes,
  governed,
  policyFor,
  refusalFor,
  routeAction,
  routesFor,
};
